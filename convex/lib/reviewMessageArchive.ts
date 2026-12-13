import { getDocumentSize, jsonToConvex } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "./serviceFunctions";
import { extractMessageTextWithCoverage } from "./messageText";

import { ARCHIVE_PART_BYTES } from "./evidenceHolds";
/** A message is below Convex's 1 MiB document limit, so its JSON fits in 3. */
const MAX_ARCHIVE_PARTS = 3;
/** Archive rows read, continuation parts and dedup lookups included. */
// Live reads use 6 MiB; dedup lookups may overshoot by two documents, so the
// total stays well inside Convex's 16 MiB per-query read limit.
const ARCHIVE_READ_BYTES = 3 * 1024 * 1024;
const MAX_ARCHIVE_ROWS = 600;
const MAX_ARCHIVE_COPIES = 200;

export type RecoveredMessage = {
  at: number;
  role: "user" | "assistant";
  text: string;
};

type ArchiveRow = Doc<"data_hold_archive">;

const isArrayBuffer = (value: unknown): value is ArrayBuffer =>
  Object.prototype.toString.call(value) === "[object ArrayBuffer]";

/**
 * Deleted copies of an account's messages, archived at or after `since`
 * while the account was held. Only first parts of active copies whose
 * original belongs to this account, was created in [from, to) and is
 * visible, uncopied user or assistant text are returned. Originals that
 * still exist live (by `_id` or message `id`) are skipped so live rows win.
 * `incomplete` is set when a copy could not be fully read or validated or a
 * budget stopped the read.
 */
export async function readArchivedReviewMessages(
  ctx: QueryCtx,
  args: {
    userId: string;
    from: number;
    to: number;
    since: number;
    messageChars: number;
    liveIds: ReadonlySet<string>;
    chatUsable: (chatId: string) => Promise<boolean | undefined>;
  },
): Promise<{ messages: RecoveredMessage[]; incomplete: boolean }> {
  const now = Date.now();
  const messages: RecoveredMessage[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  let rows = 0;
  let copies = 0;
  let incomplete = false;
  const spend = (doc: ArchiveRow | Doc<"messages"> | null) => {
    if (doc) bytes += getDocumentSize(doc);
  };
  for await (const first of ctx.db
    .query("data_hold_archive")
    .withIndex("by_user_table_change_archived_at", (q) =>
      q
        .eq("user_id", args.userId)
        .eq("table", "messages")
        .eq("change", "deleted")
        .gte("archived_at", args.since),
    )) {
    if (
      rows >= MAX_ARCHIVE_ROWS ||
      copies >= MAX_ARCHIVE_COPIES ||
      bytes >= ARCHIVE_READ_BYTES
    ) {
      incomplete = true;
      break;
    }
    rows++;
    spend(first);
    // Later parts are read with their first part.
    if (first.first_part !== undefined) continue;
    copies++;
    if (first.preserve_until <= now) continue;
    const parts = await readParts(ctx, first, ARCHIVE_READ_BYTES - bytes);
    if (parts === "budget") {
      incomplete = true;
      break;
    }
    if (!parts) {
      incomplete = true;
      continue;
    }
    rows += parts.length - 1;
    for (const part of parts.slice(1)) spend(part);
    const message = decodeMessage(parts);
    if (
      !message ||
      message._id !== first.document_id ||
      message.user_id !== args.userId ||
      message._creationTime < args.from ||
      message._creationTime >= args.to
    ) {
      // An original outside the window is expected; anything else is not.
      if (
        !message ||
        message._id !== first.document_id ||
        message.user_id !== args.userId
      )
        incomplete = true;
      continue;
    }
    if (
      message.source_message_id !== undefined ||
      message.is_hidden === true ||
      message.is_browser_handoff === true ||
      (message.role !== "user" && message.role !== "assistant")
    )
      continue;
    if (message.update_time >= args.to) {
      // The text inside the window is unavailable after a later edit.
      incomplete = true;
      continue;
    }
    if (
      args.liveIds.has(message._id) ||
      args.liveIds.has(message.id) ||
      seen.has(message._id) ||
      seen.has(message.id)
    )
      continue;
    seen.add(message._id);
    seen.add(message.id);
    const liveId = ctx.db.normalizeId("messages", message._id);
    if (!liveId) {
      incomplete = true;
      continue;
    }
    const liveById = await ctx.db.get(liveId);
    const liveByMessageId = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("id", message.id))
      .first();
    spend(liveById);
    spend(liveByMessageId);
    if (liveById || liveByMessageId) continue;
    const usable = await args.chatUsable(message.chat_id);
    if (usable === undefined) {
      incomplete = true;
      break;
    }
    if (!usable) continue;
    const { text, truncated } = extractMessageTextWithCoverage(
      message.parts,
      args.messageChars,
    );
    incomplete ||= truncated;
    if (text)
      messages.push({ at: message._creationTime, role: message.role, text });
  }
  return { messages, incomplete };
}

/** All parts in order, null when malformed, "budget" when too large to read. */
async function readParts(
  ctx: QueryCtx,
  first: ArchiveRow,
  bytesLeft: number,
): Promise<ArchiveRow[] | null | "budget"> {
  const { parts } = first;
  if (
    first.part !== 0 ||
    !Number.isInteger(parts) ||
    parts < 1 ||
    parts > MAX_ARCHIVE_PARTS
  )
    return null;
  if (parts === 1) return [first];
  if ((parts - 1) * (ARCHIVE_PART_BYTES + 1024) > bytesLeft) return "budget";
  const rest = await ctx.db
    .query("data_hold_archive")
    .withIndex("by_first_part", (q) => q.eq("first_part", first._id))
    .take(parts);
  const all = [first, ...rest];
  if (all.length !== parts) return null;
  for (const [index, part] of all.entries()) {
    if (
      part.part !== index ||
      part.parts !== parts ||
      part.user_id !== first.user_id ||
      part.table !== first.table ||
      part.change !== first.change ||
      part.document_id !== first.document_id ||
      part.preserve_until <= Date.now() ||
      part.archived_by !== first.archived_by ||
      part.archived_at !== first.archived_at
    )
      return null;
  }
  return all;
}

function decodeMessage(parts: ArchiveRow[]): Doc<"messages"> | null {
  let total = 0;
  for (const [index, part] of parts.entries()) {
    if (!isArrayBuffer(part.data)) return null;
    const size = part.data.byteLength;
    const last = index === parts.length - 1;
    if (
      last ? size < 1 || size > ARCHIVE_PART_BYTES : size !== ARCHIVE_PART_BYTES
    )
      return null;
    total += size;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(new Uint8Array(part.data), offset);
    offset += part.data.byteLength;
  }
  let doc: unknown;
  try {
    doc = jsonToConvex(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const m = doc as Record<string, unknown>;
  if (
    typeof m._id !== "string" ||
    typeof m._creationTime !== "number" ||
    !Number.isFinite(m._creationTime) ||
    typeof m.id !== "string" ||
    !m.id ||
    typeof m.chat_id !== "string" ||
    !m.chat_id ||
    typeof m.user_id !== "string" ||
    typeof m.role !== "string" ||
    typeof m.update_time !== "number" ||
    !Number.isFinite(m.update_time) ||
    !Array.isArray(m.parts)
  )
    return null;
  return m as unknown as Doc<"messages">;
}
