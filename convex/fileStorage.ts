import {
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./lib/serviceFunctions";
import { v, ConvexError, getDocumentSize } from "convex/values";
import { validateServiceKey } from "./lib/utils";
import type { Doc } from "./_generated/dataModel";
import { isSupportedImageMediaType } from "../lib/utils/file-utils";
import { fileCountAggregate } from "./fileAggregate";
import { convexLogger } from "./lib/logger";
import {
  scheduleFileDeletion,
  scheduleUntrackedFileObjectDeletion,
} from "./lib/fileDeletion";
import { deleteLoadedDocument } from "./lib/contentDeletionGuard";
import {
  assertUserCanAccessChatHistory,
  isUserBlockedFromChatHistory,
} from "./lib/suspensionGuards";

// Maximum storage per user: 10 GB
const MAX_STORAGE_BYTES = 10 * 1024 * 1024 * 1024; // 10737418240 bytes
// Unconfirmed upload reservations per account: five full Agent messages of
// attachments. Abandoned reservations are purged after a day.
export const MAX_PENDING_UPLOAD_RESERVATIONS = 100;
// Leave room for deletion reads, hold lookups and copies to the archive.
const MAX_UPLOAD_BYTES_PER_PURGE = 4 * 1024 * 1024;
const MAX_AUXILIARY_VISION_DESCRIPTION_CHARS = 12_000;

/** Cache an owned image description so later turns do not rebill vision. */
export const saveAuxiliaryVisionDescription = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    fileId: v.id("files"),
    description: v.string(),
    model: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const file = await ctx.db.get(args.fileId);
    if (!file || file.user_id !== args.userId) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "File does not belong to user",
      });
    }
    if (!isSupportedImageMediaType(file.media_type)) {
      throw new ConvexError({
        code: "INVALID_FILE_TYPE",
        message: "Auxiliary vision descriptions are only valid for images",
      });
    }

    const description = args.description.trim();
    if (
      !description ||
      description.length > MAX_AUXILIARY_VISION_DESCRIPTION_CHARS
    ) {
      throw new ConvexError({
        code: "INVALID_DESCRIPTION",
        message: "Auxiliary vision description has an invalid length",
      });
    }

    await ctx.db.patch(file._id, {
      auxiliary_vision_description: description,
      auxiliary_vision_model: args.model,
    });
    return null;
  },
});

/** Mark an owned S3 image as validated so later turns skip re-downloading S3 bytes. */
export const markImageValidated = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    fileId: v.id("files"),
    validatedMediaType: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const file = await ctx.db.get(args.fileId);
    if (!file || file.user_id !== args.userId) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "File does not belong to user",
      });
    }
    if (!file.s3_key) {
      throw new ConvexError({
        code: "INVALID_REQUEST",
        message: "Only S3-backed files can be marked image-validated",
      });
    }
    const lower = args.validatedMediaType.trim().toLowerCase();
    const canonicalMediaType = lower === "image/jpg" ? "image/jpeg" : lower;
    if (!isSupportedImageMediaType(canonicalMediaType)) {
      throw new ConvexError({
        code: "INVALID_FILE_TYPE",
        message: "Validated media type must be a supported image format",
      });
    }

    await ctx.db.patch(file._id, {
      image_validated: true,
      validated_media_type: canonicalMediaType,
    });
    return null;
  },
});

/**
 * Delete file from storage by file ID
 */
export const deleteFile = mutation({
  args: {
    fileId: v.id("files"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }

    const file = await ctx.db.get(args.fileId);

    if (!file) {
      convexLogger.warn("file_delete_missing_file", {
        user_id: user.subject,
        file_id: args.fileId,
      });
      return null;
    }

    if (file.user_id !== user.subject) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: File does not belong to user",
      });
    }

    // Another tab can still show an attachment that was already sent. Removing
    // it there must not take the file out of the sent message.
    if (file.is_attached) return null;

    if (!file.s3_key)
      console.warn(
        `File ${args.fileId} has no s3_key, skipping storage deletion`,
      );
    await scheduleFileDeletion(ctx, file);

    await fileCountAggregate.deleteIfExists(ctx, file);

    await ctx.db.delete(args.fileId);

    return null;
  },
});

/**
 * Get file token sizes by file IDs using service key (for backend processing)
 */
export const getFileTokensByFileIds = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    fileIds: v.array(v.id("files")),
  },
  returns: v.array(v.number()),
  handler: async (ctx, args) => {
    // Verify service role key
    validateServiceKey(args.serviceKey);

    // Get file records from database to extract token sizes
    const files = await Promise.all(
      args.fileIds.map((fileId) => ctx.db.get(fileId)),
    );

    // Return token sizes only for files owned by the requester.
    return files.map((file) =>
      file && file.user_id === args.userId ? file.file_token_size : 0,
    );
  },
});

/**
 * Get file content and metadata by file IDs using service key (for backend processing)
 * Only returns content for non-image, non-PDF files
 */
export const getFileContentByFileIds = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    fileIds: v.array(v.id("files")),
  },
  returns: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      mediaType: v.string(),
      content: v.union(v.string(), v.null()),
      tokenSize: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    // Verify service role key
    validateServiceKey(args.serviceKey);

    // Get file records from database
    const files = await Promise.all(
      args.fileIds.map((fileId) => ctx.db.get(fileId)),
    );

    // Return file content and metadata
    return files.map((file, index) => {
      if (!file || file.user_id !== args.userId) {
        return {
          id: args.fileIds[index],
          name: "Unknown",
          mediaType: "unknown",
          content: null,
          tokenSize: 0,
        };
      }

      // Only return content for non-image, non-PDF files
      // Note: Supported image formats don't have content, unsupported images may have extracted content
      const isSupportedImage = isSupportedImageMediaType(file.media_type);
      const isPdf = file.media_type === "application/pdf";

      return {
        id: args.fileIds[index],
        name: file.name,
        mediaType: file.media_type,
        content: isSupportedImage || isPdf ? null : (file.content ?? null),
        tokenSize: file.file_token_size,
      };
    });
  },
});

/**
 * Get file content for the authenticated user.
 * Used by the client to hydrate editable draft text attachments after reload
 * without persisting their content in browser storage.
 */
export const getTextFileContentForCurrentUser = query({
  args: {
    fileIds: v.array(v.id("files")),
  },
  returns: v.array(
    v.union(
      v.object({
        id: v.id("files"),
        name: v.string(),
        mediaType: v.string(),
        content: v.union(v.string(), v.null()),
        tokenSize: v.number(),
      }),
      v.null(),
    ),
  ),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user || (await isUserBlockedFromChatHistory(ctx, user.subject))) {
      return args.fileIds.map(() => null);
    }

    const files = await Promise.all(
      args.fileIds.map((fileId) => ctx.db.get(fileId)),
    );

    return files.map((file, index) => {
      if (!file || file.user_id !== user.subject) {
        return null;
      }

      const isSupportedImage = isSupportedImageMediaType(file.media_type);
      const isPdf = file.media_type === "application/pdf";

      return {
        id: args.fileIds[index],
        name: file.name,
        mediaType: file.media_type,
        content: isSupportedImage || isPdf ? null : (file.content ?? null),
        tokenSize: file.file_token_size,
      };
    });
  },
});

/**
 * Purge unattached files older than the cutoff. A held account's file leaves
 * the scan too: its row is copied to data_hold_archive as it is deleted (see
 * contentDeletionGuard.ts) and its stored object is kept by a held receipt,
 * so later runs do not read it again and both are deleted once the hold ends.
 * A full batch, or one that reached the copy budget, returns `resumeAfter`.
 */
export const purgeExpiredUnattachedFiles = internalMutation({
  args: {
    cutoffTimeMs: v.number(),
    limit: v.optional(v.number()),
    after: v.optional(v.number()),
  },
  returns: v.object({
    deletedCount: v.number(),
    resumeAfter: v.union(v.number(), v.null()),
  }),
  handler: async (ctx, args) => {
    const limit = args.limit ?? 100;
    const after = args.after;

    const candidates = ctx.db
      .query("files")
      .withIndex("by_is_attached", (q) =>
        after === undefined
          ? q.eq("is_attached", false).lt("_creationTime", args.cutoffTimeMs)
          : q
              .eq("is_attached", false)
              .gt("_creationTime", after)
              .lt("_creationTime", args.cutoffTimeMs),
      )
      .order("asc");

    let deletedCount = 0;
    let bytes = 0;
    // Stream rows so large file contents cannot exhaust the read budget
    // before the first deletion. Only advance after preservation succeeds.
    for await (const file of candidates) {
      bytes += getDocumentSize(file);
      await scheduleUntrackedFileObjectDeletion(ctx, file);
      await fileCountAggregate.deleteIfExists(ctx, file);
      await deleteLoadedDocument(ctx.db, "files", file);
      deletedCount++;
      if (deletedCount >= limit || bytes >= MAX_UPLOAD_BYTES_PER_PURGE)
        return { deletedCount, resumeAfter: file._creationTime };
    }
    return { deletedCount, resumeAfter: null };
  },
});

const fileForStorageLookupValidator = v.union(
  v.object({
    s3_key: v.optional(v.string()),
    s3_region: v.optional(v.string()),
    s3_bucket: v.optional(v.string()),
    user_id: v.string(),
    name: v.string(),
    media_type: v.string(),
    size: v.number(),
    auxiliary_vision_description: v.optional(v.string()),
    auxiliary_vision_model: v.optional(v.string()),
    image_validated: v.optional(v.boolean()),
    validated_media_type: v.optional(v.string()),
  }),
  v.null(),
);

const toFileForStorageLookup = (file: Doc<"files"> | null) => {
  if (!file) return null;

  // Return only the metadata consumed by the URL actions. Returning the raw
  // document lets future schema fields reach Convex return-validation errors,
  // whose diagnostic values can include user-authored file content.
  return {
    ...(file.s3_key !== undefined ? { s3_key: file.s3_key } : {}),
    ...(file.s3_region !== undefined ? { s3_region: file.s3_region } : {}),
    ...(file.s3_bucket !== undefined ? { s3_bucket: file.s3_bucket } : {}),
    user_id: file.user_id,
    name: file.name,
    media_type: file.media_type,
    size: file.size,
    ...(file.auxiliary_vision_description !== undefined
      ? { auxiliary_vision_description: file.auxiliary_vision_description }
      : {}),
    ...(file.auxiliary_vision_model !== undefined
      ? { auxiliary_vision_model: file.auxiliary_vision_model }
      : {}),
    ...(file.image_validated !== undefined
      ? { image_validated: file.image_validated }
      : {}),
    ...(file.validated_media_type !== undefined
      ? { validated_media_type: file.validated_media_type }
      : {}),
  };
};

/**
 * Internal query to get a file by ID
 * Used by actions that need to verify file existence and ownership.
 * Pass `readerId` when a signed-in user asks, so history access is checked in
 * the same read.
 */
export const getFileById = internalQuery({
  args: {
    fileId: v.id("files"),
    readerId: v.optional(v.string()),
  },
  returns: fileForStorageLookupValidator,
  handler: async (ctx, args) => {
    if (
      args.readerId !== undefined &&
      (await isUserBlockedFromChatHistory(ctx, args.readerId))
    ) {
      return null;
    }
    const file = await ctx.db.get(args.fileId);
    return toFileForStorageLookup(file);
  },
});

/**
 * Internal query to get files by ID in one action system call.
 * Used by URL-generation actions to avoid one ctx.runQuery per file.
 * `readerId` works as in getFileById.
 */
export const getFilesByIds = internalQuery({
  args: {
    fileIds: v.array(v.id("files")),
    readerId: v.optional(v.string()),
  },
  returns: v.array(fileForStorageLookupValidator),
  handler: async (ctx, args) => {
    if (
      args.readerId !== undefined &&
      (await isUserBlockedFromChatHistory(ctx, args.readerId))
    ) {
      return args.fileIds.map(() => null);
    }
    const files = await Promise.all(
      args.fileIds.map((fileId) => ctx.db.get(fileId)),
    );
    return files.map(toFileForStorageLookup);
  },
});

/** Resolve an upload reservation by its opaque S3 key. */
export const getFileByS3Key = internalQuery({
  args: {
    s3Key: v.string(),
  },
  returns: fileForStorageLookupValidator,
  handler: async (ctx, args) => {
    const file = await ctx.db
      .query("files")
      .withIndex("by_s3_key", (q) => q.eq("s3_key", args.s3Key))
      .unique();
    return toFileForStorageLookup(file);
  },
});

/** An upload is pending from its reservation until it is saved or discarded. */
const isPendingUpload = (file: Doc<"files">) =>
  file.upload_reservation_id !== undefined && !file.is_attached;

/** Resolve the user's pending upload by its S3 key. */
export const getPendingUpload = internalQuery({
  args: {
    s3Key: v.string(),
    userId: v.string(),
  },
  returns: fileForStorageLookupValidator,
  handler: async (ctx, args) => {
    await assertUserCanAccessChatHistory(ctx, args.userId);
    const file = await ctx.db
      .query("files")
      .withIndex("by_s3_key", (q) => q.eq("s3_key", args.s3Key))
      .unique();
    return file && file.user_id === args.userId && isPendingUpload(file)
      ? toFileForStorageLookup(file)
      : null;
  },
});

/**
 * Discard a pending upload that failed its checks. Another request may have
 * saved it since those checks began, so each transaction rereads the row: an
 * upload is saved or discarded, never both. The unattached row stays for the
 * purge, which deletes an object uploaded again before its URL expired.
 */
export const discardPendingUpload = internalMutation({
  args: {
    s3Key: v.string(),
    userId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const file = await ctx.db
      .query("files")
      .withIndex("by_s3_key", (q) => q.eq("s3_key", args.s3Key))
      .unique();
    if (!file || file.user_id !== args.userId || !isPendingUpload(file))
      return null;

    await scheduleUntrackedFileObjectDeletion(ctx, file);
    if (file.upload_reservation_id)
      await ctx.db.delete(file.upload_reservation_id);
    await ctx.db.patch(file._id, { upload_reservation_id: undefined });
    return null;
  },
});

export const createPendingS3File = internalMutation({
  args: {
    s3Key: v.string(),
    userId: v.string(),
    name: v.string(),
    mediaType: v.string(),
    size: v.number(),
    s3Region: v.optional(v.string()),
    s3Bucket: v.optional(v.string()),
  },
  returns: v.id("files"),
  handler: async (ctx, args) => {
    // Checked in the reserving transaction, so a ban or a burst of requests
    // racing the upload action's earlier checks cannot add reservations.
    // A hold does not refuse uploads, which would reveal it; the cap bounds
    // a held account's reservations, which purges keep until the hold ends.
    await assertUserCanAccessChatHistory(ctx, args.userId);
    const pending = await ctx.db
      .query("file_upload_reservations")
      .withIndex("by_user_id", (q) => q.eq("user_id", args.userId))
      .take(MAX_PENDING_UPLOAD_RESERVATIONS);
    if (pending.length >= MAX_PENDING_UPLOAD_RESERVATIONS) {
      throw new ConvexError({
        code: "TOO_MANY_PENDING_UPLOADS",
        message:
          "Too many uploads are still in progress. Wait for them to finish or try again later.",
      });
    }

    const existing = await ctx.db
      .query("files")
      .withIndex("by_s3_key", (q) => q.eq("s3_key", args.s3Key))
      .unique();
    if (existing) {
      throw new ConvexError({
        code: "DUPLICATE_S3_KEY",
        message: "An upload reservation already exists for this S3 key",
      });
    }

    const currentStorageBytes = await fileCountAggregate.sum(ctx, {
      namespace: args.userId,
    });
    if (currentStorageBytes + args.size > MAX_STORAGE_BYTES) {
      const usedGB = (currentStorageBytes / (1024 * 1024 * 1024)).toFixed(2);
      throw new ConvexError({
        code: "STORAGE_LIMIT_EXCEEDED",
        message: `Storage limit exceeded. You are using ${usedGB} GB of 10 GB.`,
      });
    }

    const fileId = await ctx.db.insert("files", {
      s3_key: args.s3Key,
      s3_region: args.s3Region,
      s3_bucket: args.s3Bucket,
      user_id: args.userId,
      name: args.name,
      media_type: args.mediaType,
      size: args.size,
      file_token_size: 0,
      is_attached: false,
      ref_tracked: true,
      upload_reservation_id: await ctx.db.insert("file_upload_reservations", {
        user_id: args.userId,
      }),
    });

    const doc = await ctx.db.get(fileId);
    if (doc) {
      await fileCountAggregate.insertIfDoesNotExist(ctx, doc);
    }

    return fileId;
  },
});

/**
 * Internal mutation to save file metadata to database
 * This is separated from the action to handle database operations
 */
export const saveFileToDb = internalMutation({
  args: {
    s3Key: v.string(),
    userId: v.string(),
    name: v.string(),
    mediaType: v.string(),
    size: v.number(),
    fileTokenSize: v.number(),
    content: v.optional(v.string()),
    trustedServiceGenerated: v.optional(v.boolean()),
    s3Region: v.optional(v.string()),
    s3Bucket: v.optional(v.string()),
    imageValidated: v.optional(v.boolean()),
    validatedMediaType: v.optional(v.string()),
  },
  returns: v.id("files"),
  handler: async (ctx, args) => {
    if (!args.s3Key) {
      throw new ConvexError({
        code: "S3_KEY_REQUIRED",
        message: "S3 key is required to save file metadata.",
      });
    }

    const existing = await ctx.db
      .query("files")
      .withIndex("by_s3_key", (q) => q.eq("s3_key", args.s3Key))
      .unique();
    if (existing) {
      if (existing.user_id !== args.userId) {
        throw new ConvexError({
          code: "UNAUTHORIZED",
          message: "Upload reservation does not belong to this user.",
        });
      }
      if (existing.size !== args.size) {
        throw new ConvexError({
          code: "FILE_SIZE_MISMATCH",
          message: "Uploaded file size does not match reserved size.",
        });
      }
      if (!isPendingUpload(existing)) {
        // Saving a generated file again, after a lost reply, changes nothing.
        if (args.trustedServiceGenerated) return existing._id;
        throw new ConvexError({
          code: "MISSING_UPLOAD_RESERVATION",
          message: "This upload is no longer pending.",
        });
      }

      if (existing.upload_reservation_id)
        await ctx.db.delete(existing.upload_reservation_id);
      await ctx.db.patch(existing._id, {
        name: args.name,
        media_type: args.mediaType,
        file_token_size: args.fileTokenSize,
        content: args.content,
        is_attached: false,
        upload_reservation_id: undefined,
        ...(args.imageValidated !== undefined
          ? { image_validated: args.imageValidated }
          : {}),
        ...(args.validatedMediaType !== undefined
          ? { validated_media_type: args.validatedMediaType }
          : {}),
      });
      return existing._id;
    }
    if (!args.trustedServiceGenerated) {
      throw new ConvexError({
        code: "MISSING_UPLOAD_RESERVATION",
        message: "S3 uploads must have an existing upload reservation.",
      });
    }

    // Check storage limit
    const currentStorageBytes = await fileCountAggregate.sum(ctx, {
      namespace: args.userId,
    });
    if (currentStorageBytes + args.size > MAX_STORAGE_BYTES) {
      const usedGB = (currentStorageBytes / (1024 * 1024 * 1024)).toFixed(2);
      throw new ConvexError({
        code: "STORAGE_LIMIT_EXCEEDED",
        message: `Storage limit exceeded. You are using ${usedGB} GB of 10 GB.`,
      });
    }

    const fileId = await ctx.db.insert("files", {
      s3_key: args.s3Key,
      s3_region: args.s3Region,
      s3_bucket: args.s3Bucket,
      user_id: args.userId,
      name: args.name,
      media_type: args.mediaType,
      size: args.size,
      file_token_size: args.fileTokenSize,
      content: args.content,
      is_attached: false,
      ref_tracked: true,
      ...(args.imageValidated !== undefined
        ? { image_validated: args.imageValidated }
        : {}),
      ...(args.validatedMediaType !== undefined
        ? { validated_media_type: args.validatedMediaType }
        : {}),
    });

    const doc = await ctx.db.get(fileId);
    if (doc) {
      await fileCountAggregate.insertIfDoesNotExist(ctx, doc);
    }

    return fileId;
  },
});

/**
 * Internal query to get user's current storage usage in bytes.
 */
export const getUserStorageUsage = internalQuery({
  args: {
    userId: v.string(),
  },
  returns: v.object({
    usedBytes: v.number(),
    maxBytes: v.number(),
    availableBytes: v.number(),
  }),
  handler: async (ctx, args) => {
    const usedBytes = await fileCountAggregate.sum(ctx, {
      namespace: args.userId,
    });

    return {
      usedBytes,
      maxBytes: MAX_STORAGE_BYTES,
      availableBytes: Math.max(0, MAX_STORAGE_BYTES - usedBytes),
    };
  },
});
