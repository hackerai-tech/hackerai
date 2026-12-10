import {
  describe,
  it,
  expect,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";

// Mock dependencies
jest.mock("../s3Utils");
jest.mock("../lib/serviceFunctions", () => ({
  internalAction: jest.fn((config) => config),
}));
jest.mock("convex/values", () => ({
  v: {
    id: jest.fn(() => "id"),
    string: jest.fn(() => "string"),
    array: jest.fn(() => "array"),
    null: jest.fn(() => "null"),
    optional: jest.fn(() => "optional"),
    union: jest.fn(() => "union"),
    literal: jest.fn(() => "literal"),
    object: jest.fn(() => "object"),
  },
}));

describe("s3Cleanup", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Clear console spies
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("deleteS3ObjectAction", () => {
    it("should successfully delete S3 object and log success", async () => {
      const { deleteS3Object } = await import("../s3Utils");
      const mockDeleteS3Object = deleteS3Object as jest.MockedFunction<
        typeof deleteS3Object
      >;
      mockDeleteS3Object.mockResolvedValue(undefined);

      const { deleteS3ObjectAction } = await import("../s3Cleanup");

      const mockCtx = {};
      const args = { s3Key: "users/user123/test-file.pdf" };

      await deleteS3ObjectAction.handler(mockCtx, args);

      expect(mockDeleteS3Object).toHaveBeenCalledWith(args.s3Key);
      // expect(console.log).toHaveBeenCalledWith(
      //   `Successfully deleted S3 object: ${args.s3Key}`,
      // );
    });

    it("should log error but not throw when deletion fails", async () => {
      jest.resetModules();
      jest.mock("../s3Utils");
      jest.mock("../lib/serviceFunctions", () => ({
        internalAction: jest.fn((config) => config),
      }));
      jest.mock("convex/values", () => ({
        v: {
          id: jest.fn(() => "id"),
          string: jest.fn(() => "string"),
          array: jest.fn(() => "array"),
          null: jest.fn(() => "null"),
          optional: jest.fn(() => "optional"),
          union: jest.fn(() => "union"),
          literal: jest.fn(() => "literal"),
          object: jest.fn(() => "object"),
        },
      }));

      const { deleteS3Object } = await import("../s3Utils");
      const mockDeleteS3Object = deleteS3Object as jest.MockedFunction<
        typeof deleteS3Object
      >;
      const mockError = new Error("S3 deletion failed");
      mockDeleteS3Object.mockRejectedValue(mockError);

      const { deleteS3ObjectAction } = await import("../s3Cleanup");

      const mockCtx = {};
      const args = { s3Key: "users/user123/test-file.pdf" };

      // Should not throw
      await expect(
        deleteS3ObjectAction.handler(mockCtx, args),
      ).resolves.not.toThrow();

      expect(console.error).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(
        (console.error as jest.Mock).mock.calls[0][0] as string,
      );
      expect(logged).toMatchObject({
        level: "error",
        event: "s3_object_delete_failed",
        s3Key: args.s3Key,
        error: { name: "Error", message: mockError.message },
      });
    });
  });
});

describe("tracked S3 deletion", () => {
  it("acknowledges the receipt only after storage deletion succeeds", async () => {
    const { deleteS3Object } = await import("../s3Utils");
    const { deleteTrackedS3Object } = await import("../s3Cleanup");
    const runMutation = jest.fn();
    const runQuery = jest.fn().mockResolvedValue({ s3Key: "fixture/key" });
    let finish!: () => void;
    jest.mocked(deleteS3Object).mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const operation = deleteTrackedS3Object.handler(
      { runQuery, runMutation } as any,
      { deletionId: "receipt" as any },
    );
    await Promise.resolve();
    expect(runMutation).not.toHaveBeenCalled();
    finish();
    await operation;
    expect(runMutation).toHaveBeenCalledTimes(1);
  });
  it("uses the receipt's regional location before acknowledging deletion", async () => {
    const { deleteS3Object, getStoredS3Location } = await import("../s3Utils");
    const { deleteTrackedS3Object } = await import("../s3Cleanup");
    const location = {
      region: "us-west-2" as const,
      bucket: "test-west-bucket",
    };
    jest.mocked(getStoredS3Location).mockReturnValueOnce(location);
    jest.mocked(deleteS3Object).mockResolvedValueOnce(undefined);
    await deleteTrackedS3Object.handler(
      {
        runQuery: async () => ({
          s3Key: "fixture/key",
          s3Region: "us-west-2",
          s3Bucket: "test-west-bucket",
        }),
        runMutation: jest.fn(),
      } as any,
      { deletionId: "receipt" as any },
    );
    expect(getStoredS3Location).toHaveBeenLastCalledWith(
      "us-west-2",
      "test-west-bucket",
    );
    expect(deleteS3Object).toHaveBeenLastCalledWith("fixture/key", location);
  });

  it("retains the receipt and fails the job if storage rejects deletion", async () => {
    const { deleteS3Object } = await import("../s3Utils");
    const { deleteTrackedS3Object } = await import("../s3Cleanup");
    jest
      .mocked(deleteS3Object)
      .mockRejectedValue(new Error("Storage unavailable"));
    const runMutation = jest.fn();
    await expect(
      deleteTrackedS3Object.handler(
        {
          runQuery: async () => ({ s3Key: "fixture/key" }),
          runMutation,
        } as any,
        { deletionId: "receipt" as any },
      ),
    ).rejects.toThrow("Storage unavailable");
    expect(runMutation).not.toHaveBeenCalled();
  });
});
