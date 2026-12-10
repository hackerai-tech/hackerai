import { internal } from "../_generated/api";
import type { MutationCtx } from "./serviceFunctions";
import type { Doc } from "../_generated/dataModel";
import { evidenceHoldLookup } from "./evidenceHolds";

async function insertReceipt(
  ctx: MutationCtx,
  file: Doc<"files"> & { s3_key: string },
  chatId: string | undefined,
  heldUntil?: number,
) {
  return await ctx.db.insert("pendingFileDeletions", {
    user_id: file.user_id,
    chat_id: chatId,
    file_id: file._id,
    s3_key: file.s3_key,
    s3_region: file.s3_region,
    s3_bucket: file.s3_bucket,
    ...(heldUntil === undefined ? {} : { held_until: heldUntil }),
  });
}

// Keep a receipt until object storage confirms deletion. Removing a file row
// or scheduling a job alone is not evidence that its content has been deleted.
// A held account's object is kept: its receipt waits, unscheduled, until
// evidenceHolds.releaseHeldFileDeletions confirms the hold has ended.
export async function scheduleFileDeletion(
  ctx: MutationCtx,
  file: Doc<"files">,
  chatId?: string,
  options: {
    /** The caller already refused a held account, as account deletion does. */
    notHeld?: boolean;
  } = {},
) {
  const s3Key = file.s3_key;
  if (!s3Key) return;
  const stored = { ...file, s3_key: s3Key };
  const hold = options.notHeld
    ? null
    : await evidenceHoldLookup(ctx.db)(file.user_id);
  if (hold) {
    await insertReceipt(ctx, stored, chatId, hold.preserveUntil);
    return;
  }
  const id = await insertReceipt(ctx, stored, chatId);
  const scheduledFunctionId = await ctx.scheduler.runAfter(
    0,
    internal.s3Cleanup.deleteTrackedS3Object,
    { deletionId: id },
  );
  await ctx.db.patch(id, { scheduled_function_id: scheduledFunctionId });
}

/**
 * Best-effort object deletion for paths that keep no receipt, such as
 * replacing a message's attachments. A held account's object is kept with a
 * held receipt instead, exactly as scheduleFileDeletion does.
 */
export async function scheduleUntrackedFileObjectDeletion(
  ctx: MutationCtx,
  file: Doc<"files">,
) {
  const s3Key = file.s3_key;
  if (!s3Key) return;
  const hold = await evidenceHoldLookup(ctx.db)(file.user_id);
  if (hold) {
    await insertReceipt(
      ctx,
      { ...file, s3_key: s3Key },
      undefined,
      hold.preserveUntil,
    );
    return;
  }
  await ctx.scheduler.runAfter(0, internal.s3Cleanup.deleteS3ObjectAction, {
    s3Key,
    ...(file.s3_region ? { s3Region: file.s3_region } : {}),
    ...(file.s3_bucket ? { s3Bucket: file.s3_bucket } : {}),
  });
}

/**
 * Schedule objects an ended hold left behind, before account deletion checks
 * that every receipt completed. Returns true when more remain.
 */
export async function releaseHeldFileDeletionsForUser(
  ctx: MutationCtx,
  userId: string,
  limit: number,
  countReads: (documents: number) => void = () => {},
): Promise<boolean> {
  const held = await ctx.db
    .query("pendingFileDeletions")
    .withIndex("by_user_and_held_until", (q) =>
      q.eq("user_id", userId).gte("held_until", 0),
    )
    .take(limit + 1);
  countReads(held.length);
  for (const receipt of held.slice(0, limit)) {
    const scheduledFunctionId = await ctx.scheduler.runAfter(
      0,
      internal.s3Cleanup.deleteTrackedS3Object,
      { deletionId: receipt._id },
    );
    await ctx.db.patch(receipt._id, {
      held_until: undefined,
      scheduled_function_id: scheduledFunctionId,
    });
  }
  return held.length > limit;
}
