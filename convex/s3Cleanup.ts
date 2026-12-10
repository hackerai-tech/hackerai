"use node";

import { internalAction } from "./lib/serviceFunctions";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { deleteS3Object, getStoredS3Location } from "./s3Utils";
import { convexLogger } from "./lib/logger";

const deleteStoredS3Object = (
  s3Key: string,
  s3Region?: string,
  s3Bucket?: string,
) => {
  const storageLocation = getStoredS3Location(s3Region, s3Bucket);
  return storageLocation
    ? deleteS3Object(s3Key, storageLocation)
    : deleteS3Object(s3Key);
};

/**
 * Delete a single S3 object by key
 *
 * This internal action:
 * - Accepts an S3 key to delete
 * - Calls the deleteS3Object utility function
 * - Logs success or failure
 * - Does NOT throw errors to avoid blocking other operations
 */
export const deleteS3ObjectAction = internalAction({
  args: {
    s3Key: v.string(),
    s3Region: v.optional(v.string()),
    s3Bucket: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    try {
      await deleteStoredS3Object(args.s3Key, args.s3Region, args.s3Bucket);
      // console.log(`Successfully deleted S3 object: ${args.s3Key}`);
    } catch (error) {
      convexLogger.error("s3_object_delete_failed", {
        s3Key: args.s3Key,
        error:
          error instanceof Error
            ? { name: error.name, message: error.message, stack: error.stack }
            : String(error),
      });
      // Don't throw - we don't want to block other operations
    }
    return null;
  },
});

// Failed jobs retain their receipt and fail visibly instead of claiming success.
export const deleteTrackedS3Object = internalAction({
  args: { deletionId: v.id("pendingFileDeletions") },
  returns: v.null(),
  handler: async (ctx, { deletionId }) => {
    const deletion = await ctx.runQuery(internal.deletions.getPendingFile, {
      deletionId,
    });
    if (!deletion) return null;
    await deleteStoredS3Object(
      deletion.s3Key,
      deletion.s3Region,
      deletion.s3Bucket,
    );
    await ctx.runMutation(internal.deletions.completeFile, { deletionId });
    return null;
  },
});
