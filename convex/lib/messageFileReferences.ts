import { getDocumentSize } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "./serviceFunctions";

// Keep legacy fallback scans well within Convex's 16 MiB transaction read limit
// even when deleting a batch of near-limit messages in one mutation.
export const MAX_LEGACY_REF_SCAN_DOCS = 25;
export const MAX_LEGACY_REF_SCAN_BYTES = 2 * 1024 * 1024;
const LEGACY_REF_SCAN_PAGE_SIZE = 4;

export type LegacyFileRefScanBudget = {
  remainingDocs: number;
  remainingBytes: number;
};

export function createLegacyFileRefScanBudget(): LegacyFileRefScanBudget {
  return {
    remainingDocs: MAX_LEGACY_REF_SCAN_DOCS,
    remainingBytes: MAX_LEGACY_REF_SCAN_BYTES,
  };
}

/**
 * Record compact `message_file_refs` rows for each file attached to `messageId`.
 * Idempotent on retries: existing `(messageId, fileId)` pairs are skipped.
 */
export async function recordMessageFileRefs(
  ctx: MutationCtx,
  args: {
    userId: string;
    chatId: string;
    messageId: string;
    fileIds: readonly Id<"files">[];
  },
): Promise<void> {
  if (args.fileIds.length === 0) return;
  const uniqueFileIds = [...new Set(args.fileIds)];
  const existingRefs = await ctx.db
    .query("message_file_refs")
    .withIndex("by_message_id", (q) => q.eq("message_id", args.messageId))
    .collect();
  const existingFileIds = new Set(existingRefs.map((ref) => ref.file_id));
  for (const fileId of uniqueFileIds) {
    if (existingFileIds.has(fileId)) continue;
    await ctx.db.insert("message_file_refs", {
      user_id: args.userId,
      file_id: fileId,
      message_id: args.messageId,
      chat_id: args.chatId,
    });
  }
}

/**
 * Remove all `message_file_refs` rows belonging to `message` (even for
 * protected files excluded from physical deletion) and return only the files
 * in `candidateFileIds` that are provably unreferenced by every surviving
 * message.
 *
 * - Files marked `ref_tracked: true` have complete `message_file_refs` coverage
 *   from creation, so checking `by_file_id` is O(1) (~120 bytes) and works for
 *   any branch depth, edit/delete order, and message size.
 * - Legacy files (without `ref_tracked: true`) first check `message_file_refs`
 *   (catching any branch created after this rollout in O(1)). If none remain:
 *   - Legacy copied messages (`source_message_id` set) retain the file, matching
 *     pre-rollout safety so broken legacy chains never lose an ancestor's file.
 *   - Legacy root messages run a byte- and row-bounded BFS over
 *     `by_user_source_message_id` (visiting descendants even if an intermediate
 *     branch dropped the file) and fail safe (retaining the file) whenever the
 *     scan hits the doc or byte budget.
 */
export async function filterUnreferencedMessageFileIds(
  ctx: MutationCtx,
  message: Doc<"messages">,
  candidateFileIds: Id<"files">[] = message.file_ids ?? [],
  scanBudget?: LegacyFileRefScanBudget,
  options?: { deletingMessage?: boolean },
): Promise<Id<"files">[]> {
  const deletingMessage = options?.deletingMessage !== false;
  if (deletingMessage) {
    // Skip the reference-table read when the deleted message has no attached
    // files and no explicit candidates; otherwise drop every reference row
    // owned by the deleted message so protected files do not keep stale rows.
    if (!message.file_ids?.length && candidateFileIds.length === 0) return [];
    const ownRefs = await ctx.db
      .query("message_file_refs")
      .withIndex("by_message_id", (q) => q.eq("message_id", message.id))
      .collect();
    for (const ref of ownRefs) {
      await ctx.db.delete(ref._id);
    }
    if (candidateFileIds.length === 0) return [];
  } else {
    // Editing a surviving message: remove reference rows ONLY for detached files.
    if (candidateFileIds.length === 0) return [];
    const candidateSet = new Set<Id<"files">>(candidateFileIds);
    const ownRefs = await ctx.db
      .query("message_file_refs")
      .withIndex("by_message_id", (q) => q.eq("message_id", message.id))
      .collect();
    for (const ref of ownRefs) {
      if (candidateSet.has(ref.file_id)) {
        await ctx.db.delete(ref._id);
      }
    }
  }

  const uniqueFileIds = [...new Set(candidateFileIds)];

  const trackedUnreferenced: Id<"files">[] = [];
  const legacyCandidates = new Set<Id<"files">>();

  for (const fileId of uniqueFileIds) {
    const survivingRef = await ctx.db
      .query("message_file_refs")
      .withIndex("by_file_id", (q) => q.eq("file_id", fileId))
      .first();
    if (survivingRef) continue;

    const file = await ctx.db.get(fileId);
    if (!file) continue;

    if (file.ref_tracked) {
      trackedUnreferenced.push(fileId);
      continue;
    }

    // Legacy untracked file: a copied message cannot safely prove no legacy
    // ancestor or detached sibling still references the file, so keep it.
    if (message.source_message_id) continue;

    legacyCandidates.add(fileId);
  }

  if (legacyCandidates.size === 0) {
    return trackedUnreferenced;
  }

  // Byte- and row-bounded BFS over legacy descendants from this root message.
  // Enqueue every visited child even if it dropped the file so grandchildren
  // in legacy `M0 -> M1 -> M2` chains are still discovered.
  const budget = scanBudget ?? createLegacyFileRefScanBudget();
  const queue: string[] = [message.id];
  const visited = new Set<string>([message.id]);
  let incomplete = false;

  while (queue.length > 0 && legacyCandidates.size > 0 && !incomplete) {
    const parentId = queue.shift()!;
    let cursor: string | null = null;
    for (;;) {
      if (budget.remainingDocs <= 0 || budget.remainingBytes <= 0) {
        incomplete = true;
        break;
      }
      const limit = Math.min(LEGACY_REF_SCAN_PAGE_SIZE, budget.remainingDocs);
      const page: {
        page: Doc<"messages">[];
        isDone: boolean;
        continueCursor?: string | null;
        pageStatus?: string | null;
      } = await (
        ctx.db
          .query("messages")
          .withIndex("by_user_source_message_id", (q) =>
            q.eq("user_id", message.user_id).eq("source_message_id", parentId),
          ) as any
      ).paginate({
        cursor,
        numItems: limit,
        maximumRowsRead: limit,
        maximumBytesRead: budget.remainingBytes,
      });

      for (const candidate of page.page) {
        budget.remainingDocs -= 1;
        budget.remainingBytes -= getDocumentSize(candidate);

        if (candidate._id !== message._id && candidate.file_ids?.length) {
          for (const fileId of candidate.file_ids) {
            legacyCandidates.delete(fileId);
          }
          if (legacyCandidates.size === 0) break;
        }
        if (!visited.has(candidate.id)) {
          visited.add(candidate.id);
          queue.push(candidate.id);
        }
        if (budget.remainingDocs <= 0 || budget.remainingBytes <= 0) {
          if (!page.isDone || queue.length > 0) incomplete = true;
          break;
        }
      }

      if (legacyCandidates.size === 0 || incomplete) break;
      if (page.pageStatus === "SplitRequired") {
        incomplete = true;
        break;
      }
      if (page.isDone) break;
      cursor = page.continueCursor ?? null;
      if (!cursor) {
        incomplete = true;
        break;
      }
    }
  }

  if (incomplete) {
    // Fail safe: retain any legacy files whose descendant tree was not fully scanned.
    return trackedUnreferenced;
  }

  return [...trackedUnreferenced, ...legacyCandidates];
}
