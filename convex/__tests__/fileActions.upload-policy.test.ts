import {
  describe,
  it,
  expect,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  action: jest.fn((config: any) => config),
}));

jest.mock("convex/values", () => ({
  v: {
    id: jest.fn(() => "id"),
    string: jest.fn(() => "string"),
    number: jest.fn(() => "number"),
    boolean: jest.fn(() => "boolean"),
    optional: jest.fn(() => "optional"),
    object: jest.fn(() => "object"),
    union: jest.fn(() => "union"),
    literal: jest.fn(() => "literal"),
    null: jest.fn(() => "null"),
  },
  ConvexError: class ConvexError extends Error {
    data: unknown;
    constructor(data: unknown) {
      super(
        typeof data === "string" ? data : (data as { message: string }).message,
      );
      this.data = data;
      this.name = "ConvexError";
    }
  },
}));

jest.mock("../_generated/api", () => ({
  internal: {
    fileStorage: {
      saveFileToDb: "internal.fileStorage.saveFileToDb",
      getFileByS3Key: "internal.fileStorage.getFileByS3Key",
      getPendingUpload: "internal.fileStorage.getPendingUpload",
      discardPendingUpload: "internal.fileStorage.discardPendingUpload",
    },
    s3Cleanup: {
      deleteS3ObjectAction: "internal.s3Cleanup.deleteS3ObjectAction",
    },
  },
}));

jest.mock("../s3Utils", () => ({
  generateS3DownloadUrl: jest.fn(),
  getS3ObjectMetadataFailure: (
    jest.requireActual("../s3Utils") as typeof import("../s3Utils")
  ).getS3ObjectMetadataFailure,
  getS3ObjectSizeBytes: jest.fn(),
  getStoredS3Location: jest.fn(),
}));

jest.mock("pdfjs-serverless", () => ({
  getDocument: jest.fn(),
}));

jest.mock("isbinaryfile", () => ({
  isBinaryFile: jest.fn(),
}));

jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));

// Upstash Redis holds both the billing recovery record and upload limits.
const mockRedisGet = jest.fn<(key: string) => Promise<unknown>>();
jest.mock("@upstash/redis", () => ({
  Redis: jest.fn(() => ({ get: (key: string) => mockRedisGet(key) })),
}));
const mockGetRemaining = jest.fn<(key: string) => Promise<unknown>>();
jest.mock("@upstash/ratelimit", () => {
  class Ratelimit {
    static slidingWindow = jest.fn(() => "sliding-window");
    getRemaining = (key: string) => mockGetRemaining(key);
  }
  return { default: { Ratelimit }, Ratelimit };
});

// 1x1 PNG that passes the structural PNG checks (chunk CRCs, IDAT inflate).
const VALID_PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
    "base64",
  ),
);

describe("file upload rate limit config", () => {
  it("uses a generous Pro default for cloud uploads", async () => {
    const { getFileUploadRateLimitConfig } = await import("../fileActions");

    expect(getFileUploadRateLimitConfig([])).toEqual({
      tier: "pro",
      limit: 400,
      window: "5 h",
    });
  });

  it("scales cloud upload quotas by paid entitlement", async () => {
    const { getFileUploadRateLimitConfig } = await import("../fileActions");

    expect(getFileUploadRateLimitConfig(["pro-monthly-plan"])).toEqual({
      tier: "pro",
      limit: 400,
      window: "5 h",
    });
    expect(getFileUploadRateLimitConfig(["pro-plus-plan"])).toEqual({
      tier: "pro-plus",
      limit: 800,
      window: "5 h",
    });
    expect(getFileUploadRateLimitConfig(["team-plan"])).toEqual({
      tier: "team",
      limit: 800,
      window: "5 h",
    });
    expect(getFileUploadRateLimitConfig(["ultra-yearly-plan"])).toEqual({
      tier: "ultra",
      limit: 1600,
      window: "5 h",
    });
  });

  it("does not tier up on partial entitlement matches", async () => {
    const { getFileUploadRateLimitConfig } = await import("../fileActions");

    expect(
      getFileUploadRateLimitConfig([
        "not-ultra-plan",
        "team-preview-feature",
        "pro-plus-trial-expired",
      ]),
    ).toEqual({
      tier: "pro",
      limit: 400,
      window: "5 h",
    });
  });
});

describe("fileActions saveFile upload policy", () => {
  const originalFetch = global.fetch;
  const makeCtx = () =>
    ({
      auth: {
        getUserIdentity: jest.fn().mockResolvedValue({
          subject: "user123",
          entitlements: ["pro-plan"],
        }),
      },
      scheduler: {
        runAfter: jest.fn().mockResolvedValue(undefined),
      },
      runQuery: jest.fn().mockResolvedValue({ user_id: "user123" }),
      runMutation: jest.fn().mockResolvedValue("file_123"),
    }) as any;

  it("rejects metadata finalization from a different signed organization before side effects", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();
    ctx.auth.getUserIdentity.mockResolvedValueOnce({
      subject: "user123",
      org_id: "org_current",
      entitlements: ["pro-plan"],
    });

    await expect(
      saveFile.handler(ctx, {
        s3Key: "users/user123/test.txt",
        name: "test.txt",
        mediaType: "text/plain",
        size: 20,
        mode: "agent",
        expectedUploadScope: {
          userId: "user123",
          organizationId: "org_original",
        },
      }),
    ).rejects.toMatchObject({ data: { code: "UPLOAD_CONTEXT_CHANGED" } });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(ctx.runQuery).not.toHaveBeenCalled();
    expect(ctx.runMutation).not.toHaveBeenCalled();
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    global.fetch = jest.fn() as any;

    const { generateS3DownloadUrl, getS3ObjectSizeBytes, getStoredS3Location } =
      await import("../s3Utils");
    (getStoredS3Location as jest.Mock).mockReturnValue(undefined);
    (generateS3DownloadUrl as jest.Mock).mockResolvedValue(
      "https://s3.example/download",
    );
    (getS3ObjectSizeBytes as jest.Mock).mockImplementation(
      async (s3Key: string) => {
        if (s3Key.includes("large.bin")) return 21 * 1024 * 1024;
        if (s3Key.includes("large.png")) return 8 * 1024 * 1024;
        if (s3Key.includes("archive.zip")) return 25 * 1024 * 1024;
        if (s3Key.includes("huge.bin")) return 251 * 1024 * 1024;
        return 1024;
      },
    );
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("rejects Ask files above the backend file cap and cleans up S3", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();

    await expect(
      saveFile.handler(ctx, {
        s3Key: "users/user123/large.bin",
        name: "large.bin",
        mediaType: "application/octet-stream",
        size: 21 * 1024 * 1024,
        mode: "ask",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "FILE_SIZE_EXCEEDED" }),
    });

    expect(ctx.runMutation).toHaveBeenCalledWith(
      "internal.fileStorage.discardPendingUpload",
      { s3Key: "users/user123/large.bin", userId: "user123" },
    );
    expect(global.fetch).not.toHaveBeenCalled();
    expect(ctx.runMutation).not.toHaveBeenCalledWith(
      "internal.fileStorage.saveFileToDb",
      expect.anything(),
    );
  });

  it("cleans up S3 when final reservation mutation detects a size mismatch", async () => {
    const { saveFile } = await import("../fileActions");
    const { ConvexError } = await import("convex/values");
    const ctx = makeCtx();
    ctx.runMutation.mockRejectedValueOnce(
      new ConvexError({
        code: "FILE_SIZE_MISMATCH",
        message: "Uploaded file size does not match reserved size.",
      }),
    );

    await expect(
      saveFile.handler(ctx, {
        s3Key: "users/user123/notes.txt",
        name: "notes.txt",
        mediaType: "text/plain",
        size: 512,
        mode: "agent",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "FILE_SIZE_MISMATCH" }),
    });

    expect(ctx.runMutation).toHaveBeenCalledWith(
      "internal.fileStorage.discardPendingUpload",
      { s3Key: "users/user123/notes.txt", userId: "user123" },
    );
    expect(global.fetch).not.toHaveBeenCalled();
    expect(ctx.runQuery).toHaveBeenCalledWith(
      "internal.fileStorage.getPendingUpload",
      { s3Key: "users/user123/notes.txt", userId: "user123" },
    );
    expect(ctx.runMutation).toHaveBeenCalledWith(
      "internal.fileStorage.saveFileToDb",
      expect.objectContaining({
        s3Key: "users/user123/notes.txt",
        size: 1024,
      }),
    );
  });

  it("rejects cross-user S3 keys without deleting the object", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();

    await expect(
      saveFile.handler(ctx, {
        s3Key: "users/victim/notes.txt",
        name: "notes.txt",
        mediaType: "text/plain",
        size: 1024,
        mode: "ask",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        code: "UNAUTHORIZED_UPLOAD_RESERVATION",
      }),
    });

    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(ctx.runQuery).not.toHaveBeenCalled();
    expect(ctx.runMutation).not.toHaveBeenCalled();
  });

  it("cleans up user-scoped S3 objects when final reservation is missing", async () => {
    const { saveFile } = await import("../fileActions");
    const { ConvexError } = await import("convex/values");
    const ctx = makeCtx();
    ctx.runMutation.mockRejectedValueOnce(
      new ConvexError({
        code: "MISSING_UPLOAD_RESERVATION",
        message: "S3 uploads must have an existing upload reservation.",
      }),
    );

    await expect(
      saveFile.handler(ctx, {
        s3Key: "users/user123/orphan.txt",
        name: "orphan.txt",
        mediaType: "text/plain",
        size: 1024,
        mode: "agent",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "MISSING_UPLOAD_RESERVATION" }),
    });

    expect(ctx.runMutation).toHaveBeenCalledWith(
      "internal.fileStorage.discardPendingUpload",
      { s3Key: "users/user123/orphan.txt", userId: "user123" },
    );
    expect(global.fetch).not.toHaveBeenCalled();
    expect(ctx.runQuery).toHaveBeenCalledWith(
      "internal.fileStorage.getPendingUpload",
      { s3Key: "users/user123/orphan.txt", userId: "user123" },
    );
    expect(ctx.runMutation).toHaveBeenCalledWith(
      "internal.fileStorage.saveFileToDb",
      expect.objectContaining({ s3Key: "users/user123/orphan.txt" }),
    );
  });

  it("rejects uploads without an S3 key", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();

    await expect(
      saveFile.handler(ctx, {
        name: "large.bin",
        mediaType: "application/octet-stream",
        size: 1024,
        mode: "ask",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        code: "INVALID_STORAGE_ARGS",
      }),
    });

    expect(ctx.runQuery).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(ctx.runMutation).not.toHaveBeenCalled();
  });

  it("rejects Ask images above the provider image cap", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();

    await expect(
      saveFile.handler(ctx, {
        s3Key: "users/user123/large.png",
        name: "large.png",
        mediaType: "image/png",
        size: 6 * 1024 * 1024,
        mode: "ask",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "IMAGE_SIZE_EXCEEDED" }),
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(ctx.runMutation).not.toHaveBeenCalledWith(
      "internal.fileStorage.saveFileToDb",
      expect.anything(),
    );
  });

  it("rejects invalid Ask image uploads declared with a media-type alias", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();
    global.fetch = jest.fn(async () => ({
      ok: true,
      blob: async () => ({
        arrayBuffer: async () => new TextEncoder().encode("not a jpeg").buffer,
      }),
    })) as any;

    await expect(
      saveFile.handler(ctx, {
        s3Key: "users/user123/broken.jpg",
        name: "broken.jpg",
        mediaType: "image/jpg",
        size: 1024,
        mode: "ask",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "INVALID_IMAGE_BYTES" }),
    });

    expect(global.fetch).toHaveBeenCalledWith("https://s3.example/download");
    expect(ctx.runMutation).not.toHaveBeenCalledWith(
      "internal.fileStorage.saveFileToDb",
      expect.anything(),
    );
  });

  const fetchReturningBytes = (bytes: Uint8Array) =>
    jest.fn(async () => ({
      ok: true,
      blob: async () => ({
        arrayBuffer: async () => bytes.slice().buffer,
      }),
    })) as any;

  it("accepts a valid PNG uploaded with a .jpg name and image/jpeg type", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();
    global.fetch = fetchReturningBytes(VALID_PNG_BYTES);

    await expect(
      saveFile.handler(ctx, {
        s3Key: "users/user123/photo.jpg",
        name: "photo.jpg",
        mediaType: "image/jpeg",
        size: 1024,
        mode: "ask",
      }),
    ).resolves.toMatchObject({ fileId: "file_123" });

    expect(ctx.runMutation).toHaveBeenCalledWith(
      "internal.fileStorage.saveFileToDb",
      expect.objectContaining({
        s3Key: "users/user123/photo.jpg",
        imageValidated: true,
        validatedMediaType: "image/png",
      }),
    );
  });

  it("rejects a corrupt PNG uploaded as image/jpeg", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();
    const corruptPng = VALID_PNG_BYTES.slice();
    // Flip a byte in the IDAT payload so its CRC no longer matches.
    corruptPng[corruptPng.length - 20] ^= 0xff;
    global.fetch = fetchReturningBytes(corruptPng);

    await expect(
      saveFile.handler(ctx, {
        s3Key: "users/user123/photo.jpg",
        name: "photo.jpg",
        mediaType: "image/jpeg",
        size: 1024,
        mode: "ask",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "INVALID_IMAGE_BYTES" }),
    });

    expect(ctx.runMutation).not.toHaveBeenCalledWith(
      "internal.fileStorage.saveFileToDb",
      expect.anything(),
    );
  });

  it("accepts oversized Agent files as sandbox-only metadata without parsing", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();

    const result = await saveFile.handler(ctx, {
      s3Key: "users/user123/archive.zip",
      name: "archive.zip",
      mediaType: "application/zip",
      size: 25 * 1024 * 1024,
      mode: "agent",
    });

    expect(result).toEqual({
      url: "https://s3.example/download",
      fileId: "file_123",
      tokens: 0,
    });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(ctx.runMutation).toHaveBeenCalledWith(
      "internal.fileStorage.saveFileToDb",
      expect.objectContaining({
        s3Key: "users/user123/archive.zip",
        size: 25 * 1024 * 1024,
        fileTokenSize: 0,
        content: undefined,
      }),
    );
  });

  it("saves small Agent files as metadata-only attachments too", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();

    await saveFile.handler(ctx, {
      s3Key: "users/user123/notes.txt",
      name: "notes.txt",
      mediaType: "text/plain",
      size: 1024,
      mode: "agent",
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(ctx.runMutation).toHaveBeenCalledWith(
      "internal.fileStorage.saveFileToDb",
      expect.objectContaining({
        name: "notes.txt",
        fileTokenSize: 0,
        content: undefined,
      }),
    );
  });

  it("accepts oversized Agent images as sandbox-only metadata without parsing", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();

    await saveFile.handler(ctx, {
      s3Key: "users/user123/large.png",
      name: "large.png",
      mediaType: "image/png",
      size: 8 * 1024 * 1024,
      mode: "agent",
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(ctx.runMutation).toHaveBeenCalledWith(
      "internal.fileStorage.saveFileToDb",
      expect.objectContaining({
        name: "large.png",
        fileTokenSize: 0,
        content: undefined,
      }),
    );
  });

  describe("stale Free token with a verified billing recovery", () => {
    const recordKey = "auth:billing-entitlement:v1:user123:org-a";
    const agentUpload = {
      s3Key: "users/user123/notes.txt",
      name: "notes.txt",
      mediaType: "text/plain",
      size: 1024,
      mode: "agent" as const,
    };
    const freeOrgCtx = () => {
      const ctx = makeCtx();
      ctx.auth.getUserIdentity.mockResolvedValue({
        subject: "user123",
        org_id: "org-a",
        entitlements: [],
      });
      return ctx;
    };
    const storeRecord = (record: Record<string, unknown>) =>
      mockRedisGet.mockImplementation(async (key) =>
        key === recordKey
          ? {
              tier: "pro-plus",
              checkedAt: Date.now() - 1_000,
              outcome: "verified",
              ...record,
            }
          : null,
      );

    beforeEach(() => {
      process.env.UPSTASH_REDIS_REST_URL = "https://redis.example";
      process.env.UPSTASH_REDIS_REST_TOKEN = "synthetic-token";
      mockRedisGet.mockReset();
      mockGetRemaining.mockResolvedValue({
        remaining: 10,
        limit: 800,
        reset: Date.now() + 60_000,
      });
    });

    it("finalizes the upload against the recovered Pro+ upload limit", async () => {
      storeRecord({});
      const { saveFile } = await import("../fileActions");
      const ctx = freeOrgCtx();

      await expect(saveFile.handler(ctx, agentUpload)).resolves.toMatchObject({
        fileId: "file_123",
      });
      expect(mockRedisGet).toHaveBeenCalledWith(recordKey);
      expect(mockGetRemaining).toHaveBeenCalledWith(
        "user123:pro-plus:s3_upload",
      );
    });

    it.each([
      [
        "a failed billing lookup",
        () => storeRecord({ outcome: "lookup_failed" }),
      ],
      ["no record", () => mockRedisGet.mockResolvedValue(null)],
      [
        "an expired record",
        () => storeRecord({ checkedAt: Date.now() - 11 * 60_000 }),
      ],
      [
        "a Redis read failure",
        () => mockRedisGet.mockRejectedValue(new Error("Redis down")),
      ],
    ])("keeps finalization paid-only after %s", async (_, arrange) => {
      arrange();
      const { saveFile } = await import("../fileActions");
      const ctx = freeOrgCtx();

      await expect(saveFile.handler(ctx, agentUpload)).rejects.toMatchObject({
        data: expect.objectContaining({ code: "PAID_PLAN_REQUIRED" }),
      });
      expect(ctx.runQuery).not.toHaveBeenCalled();
      expect(ctx.runMutation).not.toHaveBeenCalled();
    });
  });

  it("rejects Agent files above the sandbox staging cap", async () => {
    const { saveFile } = await import("../fileActions");
    const ctx = makeCtx();

    await expect(
      saveFile.handler(ctx, {
        s3Key: "users/user123/huge.bin",
        name: "huge.bin",
        mediaType: "application/octet-stream",
        size: 251 * 1024 * 1024,
        mode: "agent",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "FILE_SIZE_EXCEEDED" }),
    });

    expect(global.fetch).not.toHaveBeenCalled();
    expect(ctx.runMutation).not.toHaveBeenCalledWith(
      "internal.fileStorage.saveFileToDb",
      expect.anything(),
    );
  });
});

describe("saveSandboxGeneratedFile storage verification", () => {
  const args = {
    serviceKey: "test-service-key",
    userId: "user123",
    s3Key: "users/user123/report.zip",
    name: "report.zip",
    mediaType: "application/zip",
    size: 1024,
    s3Region: "eu-central-1",
    s3Bucket: "test-eu-bucket",
  };
  const makeCtx = () => ({
    runMutation: jest.fn().mockResolvedValue("file_123"),
    runQuery: jest.fn().mockResolvedValue(null),
    scheduler: { runAfter: jest.fn().mockResolvedValue(undefined) },
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    const { getS3ObjectSizeBytes, getStoredS3Location, generateS3DownloadUrl } =
      await import("../s3Utils");
    jest.mocked(getS3ObjectSizeBytes).mockResolvedValue(args.size);
    jest.mocked(getStoredS3Location).mockReturnValue({
      region: args.s3Region,
      bucket: args.s3Bucket,
    });
    jest
      .mocked(generateS3DownloadUrl)
      .mockResolvedValue("https://s3.example/download");
  });

  it.each([0, 1024, 100 * 1024 * 1024])(
    "publishes only after the stored size matches %i bytes without fetching the body",
    async (size) => {
      const { saveSandboxGeneratedFile } = await import("../fileActions");
      const { getS3ObjectSizeBytes, generateS3DownloadUrl } =
        await import("../s3Utils");
      const ctx = makeCtx();
      let finishVerification!: (size: number) => void;
      jest.mocked(getS3ObjectSizeBytes).mockReturnValueOnce(
        new Promise((resolve) => {
          finishVerification = resolve;
        }),
      );
      const pending = saveSandboxGeneratedFile.handler(ctx as any, {
        ...args,
        size,
      });
      // Let the action reach the pending HEAD request.
      await Promise.resolve();
      await Promise.resolve();
      expect(getS3ObjectSizeBytes).toHaveBeenCalledWith(args.s3Key, {
        region: args.s3Region,
        bucket: args.s3Bucket,
      });
      expect(ctx.runMutation).not.toHaveBeenCalled();
      expect(generateS3DownloadUrl).not.toHaveBeenCalled();
      finishVerification(size);
      await expect(pending).resolves.toMatchObject({ fileId: "file_123" });
      expect(ctx.runMutation).toHaveBeenCalledWith(
        "internal.fileStorage.saveFileToDb",
        expect.objectContaining({
          size,
          s3Region: args.s3Region,
          s3Bucket: args.s3Bucket,
        }),
      );
      expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
    },
  );

  it.each([0, 1023, 1025])(
    "rejects a truncated or changed object (%i bytes)",
    async (size) => {
      const { saveSandboxGeneratedFile } = await import("../fileActions");
      const { getS3ObjectSizeBytes, generateS3DownloadUrl } =
        await import("../s3Utils");
      jest.mocked(getS3ObjectSizeBytes).mockResolvedValueOnce(size);
      const ctx = makeCtx();
      await expect(
        saveSandboxGeneratedFile.handler(ctx as any, args),
      ).rejects.toMatchObject({
        data: expect.objectContaining({ code: "GENERATED_FILE_SIZE_MISMATCH" }),
      });
      expect(ctx.runMutation).not.toHaveBeenCalled();
      expect(generateS3DownloadUrl).not.toHaveBeenCalled();
      expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
        0,
        "internal.s3Cleanup.deleteS3ObjectAction",
        { s3Key: args.s3Key, s3Region: args.s3Region, s3Bucket: args.s3Bucket },
      );
    },
  );

  it("does not publish when storage verification fails: NotFound", async () => {
    const message = "NotFound";

    const { saveSandboxGeneratedFile } = await import("../fileActions");
    const { getS3ObjectSizeBytes, generateS3DownloadUrl } =
      await import("../s3Utils");
    jest.mocked(getS3ObjectSizeBytes).mockRejectedValueOnce(new Error(message));
    const ctx = makeCtx();
    // Errors not produced by the S3 wrapper carry no storage diagnostic.
    await expect(
      saveSandboxGeneratedFile.handler(ctx as any, args),
    ).rejects.toMatchObject({
      data: {
        code: "GENERATED_FILE_VERIFICATION_FAILED",
        message:
          "The uploaded file could not be verified in storage. Retry delivery before sharing it.",
        generated_file_verification_diagnostic_version: 1,
        storage_failure_reason: "unknown",
        storage_http_status: null,
      },
    });
    expect(ctx.runMutation).not.toHaveBeenCalled();
    expect(generateS3DownloadUrl).not.toHaveBeenCalled();
  });

  it("preserves an already-published file when a retry cannot verify storage", async () => {
    const { saveSandboxGeneratedFile } = await import("../fileActions");
    const { getS3ObjectSizeBytes } = await import("../s3Utils");
    jest
      .mocked(getS3ObjectSizeBytes)
      .mockRejectedValueOnce(new Error("temporary outage"));
    const ctx = makeCtx();
    ctx.runQuery.mockResolvedValueOnce({ user_id: args.userId });
    await expect(
      saveSandboxGeneratedFile.handler(ctx as any, args),
    ).rejects.toThrow();
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
    expect(ctx.runMutation).not.toHaveBeenCalled();
  });

  it.each([-1, 0.5, NaN, Infinity])(
    "rejects invalid source size %s before storage access",
    async (size) => {
      const { saveSandboxGeneratedFile } = await import("../fileActions");
      const { getS3ObjectSizeBytes } = await import("../s3Utils");
      const ctx = makeCtx();
      await expect(
        saveSandboxGeneratedFile.handler(ctx as any, { ...args, size }),
      ).rejects.toMatchObject({
        data: expect.objectContaining({ code: "INVALID_FILE_SIZE" }),
      });
      expect(getS3ObjectSizeBytes).not.toHaveBeenCalled();
      expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
    },
  );

  it("rejects another user's object without reading or deleting it", async () => {
    const { saveSandboxGeneratedFile } = await import("../fileActions");
    const { getS3ObjectSizeBytes } = await import("../s3Utils");
    const ctx = makeCtx();
    await expect(
      saveSandboxGeneratedFile.handler(ctx as any, {
        ...args,
        s3Key: "users/another-user/report.zip",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        code: "UNAUTHORIZED_UPLOAD_RESERVATION",
      }),
    });
    expect(getS3ObjectSizeBytes).not.toHaveBeenCalled();
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  });
});
