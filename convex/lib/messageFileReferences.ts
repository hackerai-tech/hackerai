import { getDocumentSize } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "./serviceFunctions";

// Keep legacy fallback scans well within Convex's 16 MiB transaction read limit
// even when deleting a batch of near-limit messages in one mutation, while
// covering typical multi-branch legacy trees (e.g. 30+ normal-sized branches).
export const MAX_LEGACY_REF_SCAN_DOCS = 200;
export const MAX_LEGACY_REF_SCAN_BYTES = 2 * 1024 * 1024;
const LEGACY_REF_SCAN_PAGE_SIZE = 16;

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
 * Reparent direct child messages pointing at `oldParentMessageId` so they point
 * at `newParentMessageId` instead. Keeping `source_message_id` linked across
 * intermediate deletions preserves one connected tree per original root message
 * (even after the original root itself is deleted).
 *
 * Returns `hasMore: true` when the per-mutation scan budget was reached before
 * all direct children were reparented so callers can continue in a follow-up batch.
 */
export async function reparentBranchedChildrenByParentId(
  ctx: MutationCtx,
  args: {
    userId: string;
    oldParentMessageId: string;
    newParentMessageId: string;
  },
  scanBudget?: LegacyFileRefScanBudget,
): Promise<{ reparentedCount: number; hasMore: boolean }> {
  const { userId, oldParentMessageId, newParentMessageId } = args;
  if (
    !oldParentMessageId ||
    !newParentMessageId ||
    oldParentMessageId === newParentMessageId
  ) {
    return { reparentedCount: 0, hasMore: false };
  }

  const budget = scanBudget ?? createLegacyFileRefScanBudget();
  let reparentedCount = 0;

  for (;;) {
    if (budget.remainingDocs <= 0 || budget.remainingBytes <= 0) {
      return { reparentedCount, hasMore: true };
    }
    const limit = Math.min(LEGACY_REF_SCAN_PAGE_SIZE, budget.remainingDocs);
    const page: {
      page: Doc<"messages">[];
      isDone: boolean;
      pageStatus?: string | null;
    } = await (
      ctx.db
        .query("messages")
        .withIndex("by_user_source_message_id", (q) =>
          q.eq("user_id", userId).eq("source_message_id", oldParentMessageId),
        ) as any
    ).paginate({
      cursor: null,
      numItems: limit,
      maximumRowsRead: limit,
      maximumBytesRead: budget.remainingBytes,
    });

    let patchedAnyInPage = false;
    for (const child of page.page) {
      budget.remainingDocs -= 1;
      budget.remainingBytes -= getDocumentSize(child);
      if (child.id !== newParentMessageId) {
        await ctx.db.patch(child._id, {
          source_message_id: newParentMessageId,
        });
        reparentedCount += 1;
        patchedAnyInPage = true;
      }
    }

    if (page.pageStatus === "SplitRequired") {
      return { reparentedCount, hasMore: true };
    }
    if (page.isDone) {
      return { reparentedCount, hasMore: false };
    }
    if (!patchedAnyInPage) {
      return { reparentedCount, hasMore: false };
    }
  }
}

/**
 * Reparent direct children of a copied message being deleted (`M1` pointing to
 * `M0`) onto `M1.source_message_id` (`M0`). Root messages (`source_message_id`
 * unset) do not need reparenting: their children stay linked under `M0`'s ID
 * as a shared virtual root.
 */
export async function reparentBranchedChildrenOnDelete(
  ctx: MutationCtx,
  message: Doc<"messages">,
  scanBudget?: LegacyFileRefScanBudget,
): Promise<{ reparentedCount: number; hasMore: boolean }> {
  if (!message.source_message_id) {
    return { reparentedCount: 0, hasMore: false };
  }
  return reparentBranchedChildrenByParentId(
    ctx,
    {
      userId: message.user_id,
      oldParentMessageId: message.id,
      newParentMessageId: message.source_message_id,
    },
    scanBudget,
  );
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
 *   (catching any branch created after this rollout in O(1)). If none remain,
 *   we walk up `source_message_id` via `by_message_id` to find the tree's root
 *   ID (live or deleted virtual root) and run a byte- and row-bounded BFS over
 *   `by_user_source_message_id` from that root. This proves whether any live
 *   ancestor, sibling, or descendant still references the file so the last
 *   surviving branch cleans it up while failing safe on budget exhaustion.
 */
export async function filterUnreferencedMessageFileIds(
  ctx: MutationCtx,
  message: Doc<"messages">,
  candidateFileIds: Id<"files">[] = message.file_ids ?? [],
  scanBudget?: LegacyFileRefScanBudget,
  options?: { deletingMessage?: boolean; reparentIncomplete?: boolean },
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
  const legacyFilesById = new Map<Id<"files">, Doc<"files">>();
  const retainedLegacyRootFileIds: Id<"files">[] = [];

  const markLegacyRootDeleted = async (fileIds: Iterable<Id<"files">>) => {
    if (message.source_message_id) return;
    for (const fileId of fileIds) {
      const file = legacyFilesById.get(fileId);
      if (
        file &&
        !file.ref_tracked &&
        file.legacy_deleted_root_message_id !== message.id
      ) {
        await ctx.db.patch(fileId, {
          legacy_deleted_root_message_id: message.id,
        });
      }
    }
  };

  for (const fileId of uniqueFileIds) {
    const survivingRef = await ctx.db
      .query("message_file_refs")
      .withIndex("by_file_id", (q) => q.eq("file_id", fileId))
      .first();
    if (survivingRef) {
      // If a legacy file's original root message is deleted or detaches the
      // file while a post-release branch still holds a reference row, record
      // the root message ID so the last surviving branch can safely clean it up.
      if (!message.source_message_id) {
        const file = await ctx.db.get(fileId);
        if (file && !file.ref_tracked) {
          legacyFilesById.set(fileId, file);
          retainedLegacyRootFileIds.push(fileId);
        }
      }
      continue;
    }

    const file = await ctx.db.get(fileId);
    if (!file) continue;

    if (file.ref_tracked) {
      trackedUnreferenced.push(fileId);
      continue;
    }

    legacyFilesById.set(fileId, file);
    legacyCandidates.add(fileId);
  }

  if (retainedLegacyRootFileIds.length > 0) {
    await markLegacyRootDeleted(retainedLegacyRootFileIds);
  }

  if (legacyCandidates.size === 0 || options?.reparentIncomplete) {
    if (options?.reparentIncomplete && legacyCandidates.size > 0) {
      await markLegacyRootDeleted(legacyCandidates);
    }
    return trackedUnreferenced;
  }

  const initialLegacyCandidates = [...legacyCandidates];
  const budget = scanBudget ?? createLegacyFileRefScanBudget();
  let rootId = message.id;
  const ancestorSeen = new Set<string>([message.id]);
  let currentSourceId = message.source_message_id;
  let incomplete = false;

  // Walk upward to the original root ID. If an ancestor is missing, keep any
  // legacy file unless its `legacy_deleted_root_message_id` proves that exact
  // missing ID was the original root deleted/detached after release (protecting
  // pre-release broken chains where an intermediate branch was deleted earlier).
  while (currentSourceId && legacyCandidates.size > 0) {
    if (ancestorSeen.has(currentSourceId)) {
      incomplete = true;
      break;
    }
    ancestorSeen.add(currentSourceId);
    if (budget.remainingDocs <= 0 || budget.remainingBytes <= 0) {
      incomplete = true;
      break;
    }
    const ancestor = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("id", currentSourceId!))
      .first();
    if (!ancestor || ancestor.user_id !== message.user_id) {
      for (const fileId of [...legacyCandidates]) {
        if (
          legacyFilesById.get(fileId)?.legacy_deleted_root_message_id !==
          currentSourceId
        ) {
          legacyCandidates.delete(fileId);
        }
      }
      rootId = currentSourceId;
      break;
    }
    budget.remainingDocs -= 1;
    budget.remainingBytes -= getDocumentSize(ancestor);
    if (ancestor._id !== message._id && ancestor.file_ids?.length) {
      for (const fileId of ancestor.file_ids) {
        legacyCandidates.delete(fileId);
      }
      if (legacyCandidates.size === 0) break;
    }
    rootId = ancestor.id;
    currentSourceId = ancestor.source_message_id;
  }

  if (legacyCandidates.size === 0) {
    return trackedUnreferenced;
  }
  if (incomplete) {
    await markLegacyRootDeleted(initialLegacyCandidates);
    return trackedUnreferenced;
  }

  // Byte- and row-bounded BFS over legacy descendants from `rootId`.
  // Enqueue every visited child (including `message` itself when editing) even
  // if it dropped the file so grandchildren in legacy chains are discovered.
  const queue: string[] = [rootId];
  const visited = new Set<string>([rootId]);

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
    await markLegacyRootDeleted(initialLegacyCandidates);
    return trackedUnreferenced;
  }

  if (!message.source_message_id) {
    const retainedLegacy = initialLegacyCandidates.filter(
      (fileId) => !legacyCandidates.has(fileId),
    );
    if (retainedLegacy.length > 0) {
      await markLegacyRootDeleted(retainedLegacy);
    }
  }

  return [...trackedUnreferenced, ...legacyCandidates];
}
