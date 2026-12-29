import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import type { Id } from "../_generated/dataModel";

// Mock dependencies
// Hold lookups need tables this mock DB doesn't model; evidenceHolds.test.ts covers them.
jest.mock("../lib/evidenceHolds", () => ({
  evidenceHoldLookup: () => async () => null,
  preserveBeforeOverwrite: async () => undefined,
}));
jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
  internalQuery: jest.fn((config: any) => config),
}));
jest.mock("convex/values", () => ({
  v: {
    id: jest.fn(() => "id"),
    null: jest.fn(() => "null"),
    string: jest.fn(() => "string"),
    number: jest.fn(() => "number"),
    optional: jest.fn(() => "optional"),
    object: jest.fn(() => "object"),
    union: jest.fn(() => "union"),
    literal: jest.fn(() => "literal"),
    array: jest.fn(() => "array"),
    boolean: jest.fn(() => "boolean"),
  },
  ConvexError: class ConvexError extends Error {
    data: any;
    constructor(data: any) {
      super(typeof data === "string" ? data : data.message);
      this.data = data;
      this.name = "ConvexError";
    }
  },
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));
jest.mock("../../lib/utils/file-utils", () => ({
  isSupportedImageMediaType: jest.fn(),
}));
jest.mock("../_generated/api", () => ({
  internal: {
    fileStorage: {
      purgeExpiredUnattachedFiles:
        "internal.fileStorage.purgeExpiredUnattachedFiles",
      getFileById: "internal.fileStorage.getFileById",
      saveFileToDb: "internal.fileStorage.saveFileToDb",
    },
    s3Cleanup: {
      deleteTrackedS3Object: "internal.s3Cleanup.deleteTrackedS3Object",
      deleteS3ObjectAction: "internal.s3Cleanup.deleteS3ObjectAction",
    },
  },
}));

const mockFileCountAggregate = {
  count: jest.fn<any>().mockResolvedValue(0),
  sum: jest.fn<any>().mockResolvedValue(0),
  insert: jest.fn<any>().mockResolvedValue(undefined),
  insertIfDoesNotExist: jest.fn<any>().mockResolvedValue(undefined),
  delete: jest.fn<any>().mockResolvedValue(undefined),
  deleteIfExists: jest.fn<any>().mockResolvedValue(undefined),
};

jest.mock("../fileAggregate", () => ({
  fileCountAggregate: mockFileCountAggregate,
}));
describe("fileStorage - deleteFile", () => {
  let mockCtx: any;
  let mockFile: any;
  const testFileId = "test-file-id" as Id<"files">;
  const testUserId = "test-user-123";

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});

    mockFile = {
      _id: testFileId,
      user_id: testUserId,
      name: "test-file.pdf",
      media_type: "application/pdf",
      size: 1024,
      file_token_size: 100,
      is_attached: false,
      _creationTime: Date.now(),
    };

    mockCtx = {
      auth: {
        getUserIdentity: jest.fn().mockResolvedValue({
          subject: testUserId,
        }),
      },
      db: {
        insert: jest.fn().mockResolvedValue("receipt-1"),
        get: jest.fn().mockResolvedValue(mockFile),
        delete: jest.fn().mockResolvedValue(undefined),
        patch: jest.fn().mockResolvedValue(undefined),
      },
      scheduler: {
        runAfter: jest.fn().mockResolvedValue(undefined),
      },
    };
  });

  describe("auxiliary vision cache", () => {
    it("stores a bounded description only on an owned image", async () => {
      const { isSupportedImageMediaType } =
        await import("../../lib/utils/file-utils");
      (isSupportedImageMediaType as jest.Mock).mockReturnValue(true);
      mockFile.media_type = "image/png";
      const { saveAuxiliaryVisionDescription } = await import("../fileStorage");

      await expect(
        saveAuxiliaryVisionDescription.handler(mockCtx, {
          serviceKey: "service-key",
          userId: testUserId,
          fileId: testFileId,
          description: "  A terminal shows a 403 error.  ",
          model: "google/gemini-3.6-flash",
        }),
      ).resolves.toBeNull();

      expect(mockCtx.db.patch).toHaveBeenCalledWith(testFileId, {
        auxiliary_vision_description: "A terminal shows a 403 error.",
        auxiliary_vision_model: "google/gemini-3.6-flash",
      });
    });

    it("rejects cache writes for another user's file", async () => {
      const { saveAuxiliaryVisionDescription } = await import("../fileStorage");

      await expect(
        saveAuxiliaryVisionDescription.handler(mockCtx, {
          serviceKey: "service-key",
          userId: "other-user",
          fileId: testFileId,
          description: "Description",
          model: "google/gemini-3.6-flash",
        }),
      ).rejects.toThrow("File does not belong to user");
      expect(mockCtx.db.patch).not.toHaveBeenCalled();
    });

    it("rejects cache writes for non-image files", async () => {
      const { isSupportedImageMediaType } =
        await import("../../lib/utils/file-utils");
      (isSupportedImageMediaType as jest.Mock).mockReturnValue(false);
      const { saveAuxiliaryVisionDescription } = await import("../fileStorage");

      await expect(
        saveAuxiliaryVisionDescription.handler(mockCtx, {
          serviceKey: "service-key",
          userId: testUserId,
          fileId: testFileId,
          description: "Description",
          model: "google/gemini-3.6-flash",
        }),
      ).rejects.toThrow(
        "Auxiliary vision descriptions are only valid for images",
      );
      expect(mockCtx.db.patch).not.toHaveBeenCalled();
    });

    it.each([
      ["empty", "   "],
      ["overlong", "x".repeat(12_001)],
    ])("rejects %s cache descriptions", async (_label, description) => {
      const { isSupportedImageMediaType } =
        await import("../../lib/utils/file-utils");
      (isSupportedImageMediaType as jest.Mock).mockReturnValue(true);
      mockFile.media_type = "image/png";
      const { saveAuxiliaryVisionDescription } = await import("../fileStorage");

      await expect(
        saveAuxiliaryVisionDescription.handler(mockCtx, {
          serviceKey: "service-key",
          userId: testUserId,
          fileId: testFileId,
          description,
          model: "google/gemini-3.6-flash",
        }),
      ).rejects.toThrow("Auxiliary vision description has an invalid length");
      expect(mockCtx.db.patch).not.toHaveBeenCalled();
    });
  });

  describe("Authentication and Authorization", () => {
    it("should throw error if user is not authenticated", async () => {
      mockCtx.auth.getUserIdentity.mockResolvedValue(null);

      const { deleteFile } = await import("../fileStorage");

      await expect(
        deleteFile.handler(mockCtx, { fileId: testFileId }),
      ).rejects.toThrow("Unauthorized: User not authenticated");

      expect(mockCtx.db.get).not.toHaveBeenCalled();
      expect(mockCtx.db.delete).not.toHaveBeenCalled();
    });

    it("should no-op if file not found", async () => {
      mockCtx.db.get.mockResolvedValue(null);

      const { deleteFile } = await import("../fileStorage");

      await expect(
        deleteFile.handler(mockCtx, { fileId: testFileId }),
      ).resolves.toBeNull();

      expect(mockCtx.db.delete).not.toHaveBeenCalled();
    });

    it("should throw error if file does not belong to user", async () => {
      mockFile.user_id = "different-user-id";
      mockCtx.db.get.mockResolvedValue(mockFile);

      const { deleteFile } = await import("../fileStorage");

      await expect(
        deleteFile.handler(mockCtx, { fileId: testFileId }),
      ).rejects.toThrow("Unauthorized: File does not belong to user");

      expect(mockCtx.db.delete).not.toHaveBeenCalled();
    });
  });

  it("keeps a file that a sent message uses", async () => {
    mockFile.is_attached = true;
    mockFile.s3_key = "users/test-user-123/test-file.pdf";
    const { deleteFile } = await import("../fileStorage");

    await expect(
      deleteFile.handler(mockCtx, { fileId: testFileId }),
    ).resolves.toBeNull();

    expect(mockCtx.scheduler.runAfter).not.toHaveBeenCalled();
    expect(mockFileCountAggregate.deleteIfExists).not.toHaveBeenCalled();
    expect(mockCtx.db.delete).not.toHaveBeenCalled();
  });

  describe("S3 File Deletion", () => {
    it("should schedule S3 deletion for S3 files", async () => {
      mockFile.s3_key = "users/test-user-123/test-file.pdf";
      mockCtx.db.get.mockResolvedValue(mockFile);

      const { deleteFile } = await import("../fileStorage");

      await deleteFile.handler(mockCtx, { fileId: testFileId });

      // Verify S3 deletion was scheduled
      expect(mockCtx.scheduler.runAfter).toHaveBeenCalledWith(
        0,
        "internal.s3Cleanup.deleteTrackedS3Object",
        { deletionId: "receipt-1" },
      );

      // Verify aggregate was updated
      expect(mockFileCountAggregate.deleteIfExists).toHaveBeenCalledWith(
        mockCtx,
        mockFile,
      );

      // Verify database record was deleted
      expect(mockCtx.db.delete).toHaveBeenCalledWith(testFileId);
    });

    it("preserves the regional storage location in the cleanup receipt", async () => {
      mockFile.s3_key = "users/test-user-123/regional.pdf";
      mockFile.s3_region = "us-west-2";
      mockFile.s3_bucket = "test-west-bucket";
      const { deleteFile } = await import("../fileStorage");
      await deleteFile.handler(mockCtx, { fileId: testFileId });
      expect(mockCtx.db.insert).toHaveBeenCalledWith(
        "pendingFileDeletions",
        expect.objectContaining({
          s3_key: mockFile.s3_key,
          s3_region: "us-west-2",
          s3_bucket: "test-west-bucket",
          user_id: testUserId,
        }),
      );
    });

    it("keeps the DB record when S3 scheduling fails", async () => {
      mockFile.s3_key = "users/test-user-123/test-file.pdf";
      mockCtx.db.get.mockResolvedValue(mockFile);
      mockCtx.scheduler.runAfter.mockRejectedValue(
        new Error("Scheduler error"),
      );

      const { deleteFile } = await import("../fileStorage");

      await expect(
        deleteFile.handler(mockCtx, { fileId: testFileId }),
      ).rejects.toThrow("Scheduler error");

      // DB delete should not be called if scheduler fails
      expect(mockCtx.db.delete).not.toHaveBeenCalled();
    });
  });

  describe("Edge Cases", () => {
    it("should warn and still delete DB record if file has no s3_key", async () => {
      mockFile.s3_key = undefined;
      mockCtx.db.get.mockResolvedValue(mockFile);

      const { deleteFile } = await import("../fileStorage");

      await deleteFile.handler(mockCtx, { fileId: testFileId });

      // Should warn about missing S3 object reference
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining("has no s3_key"),
      );

      // S3 cleanup should not be scheduled (aggregate delete attempts are okay)
      expect(mockCtx.scheduler.runAfter).not.toHaveBeenCalledWith(
        expect.anything(),
        "internal.s3Cleanup.deleteS3ObjectAction",
        expect.anything(),
      );

      // Verify aggregate was still updated
      expect(mockFileCountAggregate.deleteIfExists).toHaveBeenCalledWith(
        mockCtx,
        mockFile,
      );

      // Should still delete database record
      expect(mockCtx.db.delete).toHaveBeenCalledWith(testFileId);
    });

    it("should return null on successful deletion", async () => {
      mockFile.s3_key = "users/test-user-123/test-file.pdf";
      mockCtx.db.get.mockResolvedValue(mockFile);

      const { deleteFile } = await import("../fileStorage");

      const result = await deleteFile.handler(mockCtx, { fileId: testFileId });

      expect(result).toBeNull();
    });
  });
});
