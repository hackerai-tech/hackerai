import { getDocumentSize } from "convex/values";
import type { QueryCtx } from "./serviceFunctions";
import { extractMessageTextWithCoverage } from "./messageText";
import {
  readArchivedReviewMessages,
  type RecoveredMessage,
} from "./reviewMessageArchive";

/** Text messages returned for one review. */
const MAX_REVIEW_MESSAGES = 120;
/**
 * Stops the scan well inside Convex's per-query read limit. Agent messages can
 * carry large tool output, so the budget counts whole stored documents.
 */
const REVIEW_READ_BYTES = 6 * 1024 * 1024;
/**
 * Distinct chats checked for deletion. Each check is one index read, so this
 * keeps the query far below Convex's per-query index range limit.
 */
const MAX_REVIEW_CHAT_LOOKUPS = 500;

export type ReviewExcerptMessage = {
  role: "user" | "assistant";
  text: string;
};

/**
 * What the read left out of the messages eligible for review, least to most
 * uncertain; the read reports the last one that applies.
 * `incomplete_read` covers every stop at a limit and any archive recovery or
 * gap, where user messages may be missing without being seen. Messages
 * excluded by design, such as copies and hidden messages, do not count.
 */
const REVIEW_READ_CONTEXTS = [
  "complete",
  "assistant_only",
  "user_clipped",
  "user_omitted",
  "incomplete_read",
] as const;
export type ReviewReadContext = (typeof REVIEW_READ_CONTEXTS)[number];

/**
 * Visible text of one account's messages created in [from, to), returned
 * oldest first. `newest` keeps the messages closest to `to` when the read
 * stops early; otherwise the oldest are kept. Copied and hidden messages,
 * tool, reasoning and file parts, and chats being deleted or owned by
 * another account are left out. Callers redact the text before any model
 * sees it and store only closed labels.
 *
 * With `archiveSince`, deleted copies archived since then for this account
 * (see readArchivedReviewMessages) fill in messages missing from the live
 * read; a gone chat is allowed for them. Live rows win, results stay in
 * creation order under the same caps, and any recovery or incomplete archive
 * read sets `truncated`, so the result never supports automatic enforcement.
 *
 * `truncated` is set exactly when the read context is not `complete`. The
 * context itself is returned only with `includeContext`, so callers with a
 * strict return validator keep their shape.
 */
export async function readReviewMessageExcerpt(
  ctx: QueryCtx,
  args: {
    userId: string;
    from: number;
    to: number;
    keep: "oldest" | "newest";
    asOfCutoff?: boolean;
    messageChars: number;
    totalChars: number;
    archiveSince?: number;
    includeContext?: boolean;
  },
): Promise<{
  messages: ReviewExcerptMessage[];
  truncated: boolean;
  recoveredCount?: number;
  context?: ReviewReadContext;
}> {
  const messages: RecoveredMessage[] = [];
  const chatStatus = new Map<string, "owned" | "excluded" | "missing">();
  const liveIds = new Set<string>();
  // Creation time of the first live row not read, when the read stopped early.
  let frontier: number | undefined;
  let bytesRead = 0;
  let charsReturned = 0;
  let context: ReviewReadContext = "complete";
  const limitedBy = (next: ReviewReadContext) => {
    if (
      REVIEW_READ_CONTEXTS.indexOf(next) > REVIEW_READ_CONTEXTS.indexOf(context)
    )
      context = next;
  };
  for await (const message of ctx.db
    .query("messages")
    .withIndex("by_user_id", (q) =>
      q
        .eq("user_id", args.userId)
        .gte("_creationTime", args.from)
        .lt("_creationTime", args.to),
    )
    .order(args.keep === "newest" ? "desc" : "asc")) {
    if (
      messages.length >= MAX_REVIEW_MESSAGES ||
      bytesRead >= REVIEW_READ_BYTES
    ) {
      limitedBy("incomplete_read");
      frontier = message._creationTime;
      break;
    }
    bytesRead += getDocumentSize(message);
    liveIds.add(message._id);
    liveIds.add(message.id);
    // Forks and branches assign copies to the new chat owner while keeping
    // the original text and role. Exclude those copies from review evidence.
    if (
      message.source_message_id !== undefined ||
      message.is_hidden === true ||
      (args.asOfCutoff && message.is_browser_handoff === true) ||
      (message.role !== "user" && message.role !== "assistant")
    ) {
      continue;
    }
    const status = await lookupChat(message.chat_id);
    if (status === undefined) {
      limitedBy("incomplete_read");
      frontier = message._creationTime;
      break;
    }
    if (status !== "owned") continue;
    if (args.asOfCutoff && message.update_time >= args.to) {
      // The original text at payment time is unavailable after an edit.
      limitedBy(message.role === "user" ? "user_omitted" : "assistant_only");
      continue;
    }
    const { text, truncated: clipped } = extractMessageTextWithCoverage(
      message.parts,
      args.messageChars,
    );
    if (clipped)
      limitedBy(message.role === "user" ? "user_clipped" : "assistant_only");
    if (!text) continue;
    if (charsReturned + text.length > args.totalChars) {
      limitedBy("incomplete_read");
      frontier = message._creationTime;
      break;
    }
    charsReturned += text.length;
    messages.push({ at: message._creationTime, role: message.role, text });
  }
  if (args.archiveSince === undefined) return finish(messages);

  const archived = await readArchivedReviewMessages(ctx, {
    userId: args.userId,
    from: args.from,
    to: args.to,
    since: args.archiveSince,
    messageChars: args.messageChars,
    liveIds,
    chatUsable: async (chatId) => {
      const status = await lookupChat(chatId);
      return status === undefined ? undefined : status !== "excluded";
    },
  });
  // Past the live frontier, unread live rows could precede a recovered one.
  const newest = args.keep === "newest";
  const recovered = archived.messages.filter(
    (message) =>
      frontier === undefined ||
      (newest ? message.at > frontier : message.at < frontier),
  );
  if (archived.incomplete || archived.messages.length > 0)
    limitedBy("incomplete_read");
  if (recovered.length === 0) return finish(messages);

  const merged = [...messages, ...recovered].sort((a, b) =>
    newest ? b.at - a.at : a.at - b.at,
  );
  const kept: RecoveredMessage[] = [];
  let chars = 0;
  for (const message of merged) {
    if (
      kept.length >= MAX_REVIEW_MESSAGES ||
      chars + message.text.length > args.totalChars
    )
      break;
    chars += message.text.length;
    kept.push(message);
  }
  const recoveredCount = kept.filter((message) =>
    recovered.includes(message),
  ).length;
  return {
    ...finish(kept),
    ...(recoveredCount > 0 ? { recoveredCount } : {}),
  };

  /** "missing" when no live chat exists; undefined when out of lookups. */
  async function lookupChat(chatId: string) {
    let status = chatStatus.get(chatId);
    if (status === undefined) {
      if (chatStatus.size >= MAX_REVIEW_CHAT_LOOKUPS) return undefined;
      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", chatId))
        .unique();
      status = !chat
        ? "missing"
        : chat.user_id !== args.userId || !!chat.deletion_started_at
          ? "excluded"
          : "owned";
      chatStatus.set(chatId, status);
    }
    return status;
  }

  function finish(entries: RecoveredMessage[]) {
    if (args.keep === "newest") entries.reverse();
    return {
      messages: entries.map(({ role, text }) => ({ role, text })),
      truncated: context !== "complete",
      ...(args.includeContext ? { context } : {}),
    };
  }
}
