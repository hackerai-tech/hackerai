import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "./serviceFunctions";

// Keep per-message reference checks well within Convex's transaction read budget.
// If a message has more branched copies than this cap and none of the scanned
// copies already accounted for a file, fail safe and keep the file rather than
// risking deleting an object still referenced by an unscanned branch.
export const MAX_BRANCH_FILE_REFERENCE_SCAN = 25;

function excludeFileIdsFromMessage(
  remaining: Set<Id<"files">>,
  candidate: Doc<"messages"> | null,
  excludingMessageDocId: Id<"messages">,
) {
  if (
    !candidate ||
    candidate._id === excludingMessageDocId ||
    !candidate.file_ids?.length
  ) {
    return;
  }
  for (const fileId of candidate.file_ids) {
    remaining.delete(fileId);
  }
}

/**
 * Returns the subset of `candidateFileIds` that are no longer referenced by any
 * surviving message in the same branch family (the original root message or any
 * branched copy owned by the same user).
 */
export async function filterUnreferencedMessageFileIds(
  ctx: MutationCtx,
  message: Doc<"messages">,
  candidateFileIds: Id<"files">[] = message.file_ids ?? [],
): Promise<Id<"files">[]> {
  if (candidateFileIds.length === 0) return [];
  const remaining = new Set<Id<"files">>(candidateFileIds);
  const rootMessageId = message.source_message_id ?? message.id;

  // When deleting or editing a branched copy, check whether the original root
  // message still survives and references any of these files.
  if (message.source_message_id) {
    const rootMessage = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("id", rootMessageId))
      .first();
    if (rootMessage && rootMessage.user_id === message.user_id) {
      excludeFileIdsFromMessage(remaining, rootMessage, message._id);
      if (remaining.size === 0) return [];
    }
  }

  // Check branched copies pointing to the root message, plus any legacy
  // chained branches that still point directly to `message.id`.
  const sourceIdsToScan = message.source_message_id
    ? [rootMessageId, message.id]
    : [message.id];

  for (const sourceId of sourceIdsToScan) {
    const candidates = await ctx.db
      .query("messages")
      .withIndex("by_user_source_message_id", (q) =>
        q.eq("user_id", message.user_id).eq("source_message_id", sourceId),
      )
      .take(MAX_BRANCH_FILE_REFERENCE_SCAN + 1);
    for (const candidate of candidates.slice(
      0,
      MAX_BRANCH_FILE_REFERENCE_SCAN,
    )) {
      excludeFileIdsFromMessage(remaining, candidate, message._id);
      if (remaining.size === 0) return [];
    }
    if (candidates.length > MAX_BRANCH_FILE_REFERENCE_SCAN) {
      // Fail safe: unscanned copies may still reference the remaining files.
      return [];
    }
  }

  return [...remaining];
}

/**
 * When deleting a legacy intermediate branched message (`M0 -> M1 -> M2`),
 * reparent direct children (`M2.source_message_id = M1.id`) to the root
 * (`M0.id`) so deleting `M0` later still discovers `M2`.
 */
export async function reparentBranchedChildrenOnDelete(
  ctx: MutationCtx,
  message: Doc<"messages">,
): Promise<void> {
  if (!message.source_message_id) return;
  const directChildren = await ctx.db
    .query("messages")
    .withIndex("by_user_source_message_id", (q) =>
      q.eq("user_id", message.user_id).eq("source_message_id", message.id),
    )
    .take(MAX_BRANCH_FILE_REFERENCE_SCAN);
  for (const child of directChildren) {
    if (child._id === message._id) continue;
    await ctx.db.patch(child._id, {
      source_message_id: message.source_message_id,
    });
  }
}
