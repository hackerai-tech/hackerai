jest.mock("server-only", () => ({}), { virtual: true });

jest.mock("@/convex/s3Utils", () => ({
  generateS3UploadUrl: jest.fn(),
}));

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: jest.fn(),
}));

import { ConvexError } from "convex/values";
import { generateS3UploadUrl } from "@/convex/s3Utils";
import { getConvexClient } from "@/lib/db/convex-client";
import {
  type AttachmentCommandReceiver,
  recordAttachmentCommandReceiver,
} from "../attachment-download-diagnostics";
import {
  LocalFileRequestError,
  markDesktopStopUnconfirmed,
} from "../local-sandbox-errors";
import {
  MAX_FILE_SIZE_BYTES,
  MAX_GENERATED_FILE_SIZE_BYTES,
} from "@/lib/constants/s3";
import {
  getSandboxUploadedFileUrl,
  uploadSandboxFileToConvex,
} from "../sandbox-file-uploader";

const mockGenerateS3UploadUrl = generateS3UploadUrl as jest.MockedFunction<
  typeof generateS3UploadUrl
>;
const mockGetConvexClient = getConvexClient as jest.MockedFunction<
  typeof getConvexClient
>;
let mockConvexAction: jest.Mock;
let consoleWarnSpy: jest.SpyInstance;
let consoleErrorSpy: jest.SpyInstance;

function makeSandbox(size: number, e2b = false, windows = false) {
  return {
    ...(e2b ? {} : { sandboxKind: "centrifugo" as const }),
    isWindows: jest.fn(() => windows),
    windowsUploadSnapshotSource: () => null,
    detectShell: jest.fn(async () => (windows ? "cmd" : "bash")),
    commands: {
      run: jest.fn(async (command: string) => {
        if (command.includes("stat -Lc%s")) {
          return { stdout: String(size), stderr: "", exitCode: 0 };
        }
        if (command.includes("for %I")) {
          return { stdout: String(size), stderr: "", exitCode: 0 };
        }
        if (command.includes("curl -fsSL -X PUT")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "unexpected command", exitCode: 1 };
      }),
    },
    files: {
      uploadToUrl: jest.fn(async () => undefined),
    },
    downloadUrl: jest.fn(async () => "https://sandbox.example/file"),
  };
}

describe("uploadSandboxFileToConvex", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    process.env.NEXT_PUBLIC_CONVEX_URL = "https://convex.example";
    process.env.CONVEX_SERVICE_ROLE_KEY = "service-key";
    mockGenerateS3UploadUrl.mockResolvedValue({
      uploadUrl: "https://s3.example/upload",
      s3Key: "users/u1/file.txt",
      storageLocation: {
        region: "us-west-2",
        bucket: "test-west-bucket",
      },
    });
    mockConvexAction = jest.fn(async () => ({
      url: "https://s3.example/download",
      fileId: "file_123",
      tokens: 0,
    }));
    mockGetConvexClient.mockReturnValue({
      action: mockConvexAction,
    } as any);
  });

  afterEach(() => {
    consoleWarnSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  test.each([
    "file_metadata",
    "upload_url",
    "transfer",
    "file_registration",
  ] as const)(
    "retains the failing %s phase without exporting the failure contents",
    async (phase) => {
      const error = Object.freeze(new Error("private-upload-error"));
      const sandbox = makeSandbox(10);
      if (phase === "file_metadata") {
        sandbox.commands.run.mockRejectedValueOnce(error);
      } else if (phase === "upload_url") {
        mockGenerateS3UploadUrl.mockRejectedValueOnce(error);
      } else if (phase === "transfer") {
        sandbox.files.uploadToUrl.mockRejectedValueOnce(error);
        const originalRun = sandbox.commands.run.getMockImplementation()!;
        sandbox.commands.run.mockImplementation(async (command) => {
          if (command.includes("curl -fsSL -X PUT")) throw error;
          return originalRun(command);
        });
      } else {
        mockConvexAction.mockRejectedValueOnce(error);
      }
      const onPhase = jest.fn();

      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "/private/report.txt",
          onPhase,
        }),
      ).rejects.toThrow("private-upload-error");
      expect(onPhase).toHaveBeenLastCalledWith(phase);
      expect(JSON.stringify(onPhase.mock.calls)).not.toMatch(/private|report/);
    },
  );

  describe("with validated in-memory content", () => {
    const originalFetch = globalThis.fetch;
    let fetchMock: jest.Mock;
    beforeEach(() => {
      fetchMock = jest.fn(async () => ({ ok: true, status: 200 }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
    });
    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    test("uploads the exact bytes without reading the sandbox path", async () => {
      const sandbox = makeSandbox(999);
      const content = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);

      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "/tmp/screenshot.png",
          content,
          mediaType: "image/png",
          name: "screenshot.png",
        }),
      ).resolves.toMatchObject({ fileId: "file_123", sizeBytes: 6 });

      // The path may have been replaced since validation; it is never touched.
      expect(sandbox.commands.run).not.toHaveBeenCalled();
      expect(sandbox.files.uploadToUrl).not.toHaveBeenCalled();
      expect(mockGenerateS3UploadUrl).toHaveBeenCalledWith(
        "screenshot.png",
        "image/png",
        "u1",
        6,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://s3.example/upload");
      expect(init).toMatchObject({
        method: "PUT",
        headers: { "Content-Type": "image/png" },
      });
      expect(Buffer.from(init.body)).toEqual(content);
      expect(mockConvexAction).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ size: 6, mediaType: "image/png" }),
      );
    });

    test("fails without registering a file when storage rejects the bytes", async () => {
      fetchMock.mockResolvedValueOnce({ ok: false, status: 403 });

      const result = uploadSandboxFileToConvex({
        sandbox: makeSandbox(999) as any,
        userId: "u1",
        fullPath: "/tmp/screenshot.png",
        content: Buffer.from([1, 2, 3]),
        mediaType: "image/png",
      });

      await expect(result).rejects.toThrow(
        "Failed to upload file content: HTTP 403",
      );
      expect(mockConvexAction).not.toHaveBeenCalled();
    });
  });

  test("a failing diagnostics observer cannot prevent a file upload", async () => {
    const sandbox = makeSandbox(10);
    await expect(
      uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/report.txt",
        onPhase: () => {
          throw new Error("observer unavailable");
        },
      }),
    ).resolves.toMatchObject({ fileId: "file_123", sizeBytes: 10 });
  });

  test.each([false, true])(
    "an async diagnostics rejection cannot change the upload outcome (upload fails: %s)",
    async (uploadFails) => {
      const sandbox = makeSandbox(10);
      const uploadError = Object.freeze(new Error("private-metadata-error"));
      if (uploadFails) sandbox.commands.run.mockRejectedValueOnce(uploadError);
      const result = uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/report.txt",
        onPhase: async () => {
          throw new Error("observer unavailable");
        },
      });

      if (uploadFails) await expect(result).rejects.toBe(uploadError);
      else await expect(result).resolves.toMatchObject({ fileId: "file_123" });
    },
  );

  test("mints a fresh user-scoped URL for an uploaded sandbox file", async () => {
    mockConvexAction.mockResolvedValueOnce([
      "https://s3.example/download?signature=fresh",
    ]);

    await expect(
      getSandboxUploadedFileUrl({
        fileId: "file_123" as never,
        userId: "u1",
      }),
    ).resolves.toBe("https://s3.example/download?signature=fresh");

    expect(mockConvexAction).toHaveBeenCalledWith(expect.anything(), {
      serviceKey: "service-key",
      userId: "u1",
      fileIds: ["file_123"],
    });
  });

  test("returns undefined when an uploaded sandbox file is unavailable", async () => {
    mockConvexAction.mockResolvedValueOnce([null]);

    await expect(
      getSandboxUploadedFileUrl({
        fileId: "missing_file" as never,
        userId: "u1",
      }),
    ).resolves.toBeUndefined();
  });

  test("rejects oversized Centrifugo files before uploading to S3", async () => {
    const sandbox = makeSandbox(MAX_GENERATED_FILE_SIZE_BYTES + 1);

    await expect(
      uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/home/user/large.tar.gz",
      }),
    ).rejects.toThrow(/exceeds the maximum generated file size limit/);

    expect(sandbox.files.uploadToUrl).not.toHaveBeenCalled();
    expect(mockGenerateS3UploadUrl).not.toHaveBeenCalled();
    expect(mockGetConvexClient).not.toHaveBeenCalled();
    expect(mockConvexAction).not.toHaveBeenCalled();
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"event":"sandbox_generated_file_too_large"'),
    );
  });

  test("rejects oversized E2B files before uploading to S3", async () => {
    const sandbox = makeSandbox(MAX_GENERATED_FILE_SIZE_BYTES + 1, true);

    await expect(
      uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/home/user/large.tar.gz",
      }),
    ).rejects.toThrow(/exceeds the maximum generated file size limit/);

    expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
    expect(sandbox.downloadUrl).not.toHaveBeenCalled();
    expect(mockGenerateS3UploadUrl).not.toHaveBeenCalled();
    expect(mockGetConvexClient).not.toHaveBeenCalled();
  });

  test("allows generated artifacts above the user upload limit", async () => {
    const sandbox = makeSandbox(MAX_FILE_SIZE_BYTES + 1);

    await uploadSandboxFileToConvex({
      sandbox: sandbox as any,
      userId: "u1",
      fullPath: "/home/user/archive.tar.gz",
    });

    expect(sandbox.files.uploadToUrl).toHaveBeenCalled();
    expect(mockConvexAction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: "archive.tar.gz",
        size: MAX_FILE_SIZE_BYTES + 1,
      }),
    );
  });

  test("uploads allowed Centrifugo files using the preflight size", async () => {
    const sandbox = makeSandbox(1234);

    const saved = await uploadSandboxFileToConvex({
      sandbox: sandbox as any,
      userId: "u1",
      fullPath: "/home/user/report.txt",
    });

    expect(sandbox.files.uploadToUrl).toHaveBeenCalledWith(
      "/home/user/report.txt",
      "https://s3.example/upload",
      "application/octet-stream",
      1234,
    );
    expect(mockConvexAction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: "report.txt",
        size: 1234,
        s3Key: "users/u1/file.txt",
        s3Region: "us-west-2",
        s3Bucket: "test-west-bucket",
      }),
    );
    expect(saved).toMatchObject({
      name: "report.txt",
      s3Key: "users/u1/file.txt",
    });
  });

  test.each([0, 4321])(
    "uses native Desktop metadata for a %s-byte file when shell size checks cannot run",
    async (size) => {
      const sandbox = {
        ...makeSandbox(size, false, true),
        supportsNativeFileRelay: () => true,
      };
      const stat = jest.fn().mockResolvedValue({
        kind: "file",
        path: "C:\\repo\\report & review!.zip",
        sizeBytes: size,
      });
      Object.assign(sandbox.files, { stat });
      sandbox.commands.run.mockResolvedValue({
        stdout: "ECHO is on.\r\n",
        stderr: "The syntax of the command is incorrect.",
        exitCode: 1,
      });

      const saved = await uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "C:\\repo\\report & review!.zip",
      });

      expect(saved.sizeBytes).toBe(size);
      expect(stat).toHaveBeenCalledWith("C:\\repo\\report & review!.zip");
      expect(sandbox.commands.run).not.toHaveBeenCalled();
      expect(consoleWarnSpy).not.toHaveBeenCalled();
      expect(mockGenerateS3UploadUrl).toHaveBeenCalledWith(
        "report & review!.zip",
        "application/octet-stream",
        "u1",
        size,
      );
    },
  );

  test.each([
    [
      { kind: "missing", path: "C:\\repo\\report.zip" },
      /File not found/,
      "file_missing",
    ],
    [
      { kind: "not_file", path: "C:\\repo\\report.zip" },
      /not a regular file/,
      "not_regular_file",
    ],
    [{ kind: "file", sizeBytes: -1 }, /invalid file size/, "invalid_file_size"],
    [
      { kind: "file", sizeBytes: NaN },
      /invalid file size/,
      "invalid_file_size",
    ],
    [
      { kind: "file", sizeBytes: 1.5 },
      /invalid file size/,
      "invalid_file_size",
    ],
    [
      { kind: "file", sizeBytes: undefined },
      /invalid file size/,
      "invalid_file_size",
    ],
    [
      { kind: "file", sizeBytes: MAX_GENERATED_FILE_SIZE_BYTES + 1 },
      /exceeds the maximum generated file size/,
      undefined,
    ],
  ])(
    "rejects native preflight %j before upload",
    async (metadata, message, reason) => {
      const observed = jest.fn();
      const sandbox = {
        ...makeSandbox(42, false, true),
        supportsNativeFileRelay: () => true,
      };
      Object.assign(sandbox.files, {
        stat: jest.fn().mockResolvedValue(metadata),
      });

      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "C:\\repo\\report.zip",
          onNativeStatFailure: observed,
        }),
      ).rejects.toThrow(message);
      if (reason) {
        expect(observed).toHaveBeenCalledTimes(1);
        expect(observed).toHaveBeenCalledWith(reason);
      } else {
        expect(observed).not.toHaveBeenCalled();
      }

      expect(sandbox.commands.run).not.toHaveBeenCalled();
      expect(sandbox.files.uploadToUrl).not.toHaveBeenCalled();
      expect(mockGenerateS3UploadUrl).not.toHaveBeenCalled();
      expect(mockConvexAction).not.toHaveBeenCalled();
      const diagnostics = consoleWarnSpy.mock.calls
        .map(([entry]) => JSON.parse(entry))
        .filter(
          (entry) =>
            entry.event === "sandbox_generated_file_native_stat_failed",
        );
      expect(diagnostics).toEqual(
        reason
          ? [
              {
                level: "warn",
                message: "sandbox_generated_file_native_stat_failed",
                timestamp: expect.any(String),
                event: "sandbox_generated_file_native_stat_failed",
                service: "chat-handler",
                sandbox_type: "desktop",
                failure_reason: reason,
              },
            ]
          : [],
      );
    },
  );

  test.each([false, true])(
    "preserves a native denial without shell fallback when logging fails: %s",
    async (loggingFails) => {
      const sandbox = {
        ...makeSandbox(42),
        supportsNativeFileRelay: () => true,
      };
      const error = Object.freeze(
        new Error("Metadata error: private permission denial"),
      );
      const stat = jest.fn().mockRejectedValue(error);
      Object.assign(sandbox.files, { stat });
      if (loggingFails) {
        consoleWarnSpy.mockImplementation(() => {
          throw new Error("logger unavailable");
        });
      }

      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "/protected/report.zip",
        }),
      ).rejects.toBe(error);
      expect(stat).toHaveBeenCalledTimes(1);
      expect(sandbox.commands.run).not.toHaveBeenCalled();
      expect(sandbox.files.uploadToUrl).not.toHaveBeenCalled();
      expect(mockGenerateS3UploadUrl).not.toHaveBeenCalled();
      expect(mockConvexAction).not.toHaveBeenCalled();
      if (!loggingFails) {
        expect(consoleWarnSpy).toHaveBeenCalledTimes(1);
        expect(JSON.parse(consoleWarnSpy.mock.calls[0][0])).toEqual({
          level: "warn",
          message: "sandbox_generated_file_native_stat_failed",
          timestamp: expect.any(String),
          event: "sandbox_generated_file_native_stat_failed",
          service: "chat-handler",
          sandbox_type: "desktop",
          failure_reason: "stat_failed",
          native_stat_error_category: "unknown",
        });
      }
    },
  );

  test.each([
    "unavailable",
    "aborted",
    "timeout",
    "native_error",
    "subscription_error",
    "relay_unsubscribed",
    "readiness_timeout",
    "dispatch_error",
    "PRIVATE-invalid-category",
  ] as const)(
    "records only a bounded native stat category (%s) and preserves the error",
    async (failure) => {
      const sandbox = {
        ...makeSandbox(42),
        supportsNativeFileRelay: () => true,
      };
      const error = Object.freeze(
        new LocalFileRequestError(
          failure as any,
          "PRIVATE-error-with-path-and-url",
        ),
      );
      Object.assign(sandbox.files, {
        stat: jest.fn().mockRejectedValue(error),
      });
      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "/PRIVATE-path/report.zip",
        }),
      ).rejects.toBe(error);
      const records = consoleWarnSpy.mock.calls.map(([entry]) =>
        JSON.parse(entry),
      );
      expect(records).toEqual([
        expect.objectContaining({
          failure_reason: "stat_failed",
          native_stat_error_category:
            failure === "PRIVATE-invalid-category" ? "unknown" : failure,
        }),
      ]);
      expect(JSON.stringify(records)).not.toContain("PRIVATE");
      expect(sandbox.commands.run).not.toHaveBeenCalled();
      expect(sandbox.files.uploadToUrl).not.toHaveBeenCalled();
      expect(mockGenerateS3UploadUrl).not.toHaveBeenCalled();
      expect(mockConvexAction).not.toHaveBeenCalled();
    },
  );

  test.each(["throw", "reject"])(
    "preserves a frozen native stat error when its observer fails (%s)",
    async (mode) => {
      const sandbox = {
        ...makeSandbox(42),
        supportsNativeFileRelay: () => true,
      };
      const original = Object.freeze(new Error("PRIVATE stat error"));
      Object.assign(sandbox.files, {
        stat: jest.fn().mockRejectedValue(original),
      });
      const observed = jest.fn(() => {
        if (mode === "throw") throw new Error("observer unavailable");
        return Promise.reject(new Error("observer unavailable"));
      });
      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "/private/report.zip",
          onNativeStatFailure: observed,
        }),
      ).rejects.toBe(original);
      await Promise.resolve();
      expect(observed).toHaveBeenCalledTimes(1);
      expect(observed).toHaveBeenCalledWith("stat_failed");
      expect(sandbox.commands.run).not.toHaveBeenCalled();
      expect(sandbox.files.uploadToUrl).not.toHaveBeenCalled();
      expect(mockGenerateS3UploadUrl).not.toHaveBeenCalled();
    },
  );

  test.each([true, false])(
    "preserves a Windows native upload failure without a POSIX fallback (fallback would succeed: %s)",
    async (fallbackWouldSucceed) => {
      const nativeError = new Error("Native upload connection closed");
      const sandbox = {
        ...makeSandbox(1234, false, true),
        supportsNativeFileRelay: () => true,
      };
      sandbox.files = {
        ...sandbox.files,
        stat: jest.fn(async () => ({ kind: "file", sizeBytes: 1234 })),
      } as typeof sandbox.files;
      sandbox.files.uploadToUrl.mockRejectedValueOnce(nativeError);
      sandbox.commands.run.mockResolvedValue({
        stdout: "",
        stderr: fallbackWouldSucceed ? "" : "curl is not recognized",
        exitCode: fallbackWouldSucceed ? 0 : 1,
      });
      const onPhase = jest.fn();

      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "C:\\project\\report.txt",
          onPhase,
        }),
      ).rejects.toBe(nativeError);
      expect(onPhase).toHaveBeenLastCalledWith("transfer");
      expect(sandbox.files.uploadToUrl).toHaveBeenCalledTimes(1);
      expect(sandbox.commands.run).not.toHaveBeenCalled();
      expect(mockConvexAction).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["SignatureDoesNotMatch", 22, 10, 2],
    ["SignatureDoesNotMatch", 22, new Error("metadata unavailable"), 2],
    ["AccessDenied", 22, 20, 1],
    ["ExpiredToken", 22, 20, 1],
    ["Unknown", 22, 20, 1],
    [null, 35, 20, 1],
    [null, 56, 20, 1],
  ])(
    "preserves %s / curl%s without re-signing when changed size is not established",
    async (storageCode, exitCode, latest, statCalls) => {
      const sandbox = {
        ...makeSandbox(10, false, true),
        supportsNativeFileRelay: () => true,
      };
      const stat = jest
        .fn()
        .mockResolvedValueOnce({ kind: "file", sizeBytes: 10 });
      if (latest instanceof Error) stat.mockRejectedValueOnce(latest);
      else stat.mockResolvedValueOnce({ kind: "file", sizeBytes: latest });
      Object.assign(sandbox.files, { stat });
      const original = Object.assign(
        new Error(
          storageCode
            ? `Failed to upload file: curl: (22) The requested URL returned error: 403\n__HACKERAI_UPLOAD_STORAGE_CODE__:${storageCode}`
            : `Failed to upload file: curl: (${exitCode}) connection reset`,
        ),
        { exitCode },
      );
      sandbox.files.uploadToUrl.mockRejectedValue(original);
      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "C:\\project\\report.txt",
        }),
      ).rejects.toBe(original);
      expect(stat).toHaveBeenCalledTimes(statCalls as number);
      expect(mockGenerateS3UploadUrl).toHaveBeenCalledTimes(1);
      expect(sandbox.files.uploadToUrl).toHaveBeenCalledTimes(1);
      expect(mockConvexAction).not.toHaveBeenCalled();
    },
  );

  test.each([false, true])(
    "bounds changed-size recovery and rejects growth past the size limit (oversized=%s)",
    async (oversized) => {
      const sandbox = {
        ...makeSandbox(10, false, true),
        supportsNativeFileRelay: () => true,
      };
      const stat = jest
        .fn()
        .mockResolvedValueOnce({ kind: "file", sizeBytes: 10 })
        .mockResolvedValue({
          kind: "file",
          sizeBytes: oversized ? MAX_GENERATED_FILE_SIZE_BYTES + 1 : 20,
        });
      Object.assign(sandbox.files, { stat });
      const rejected = Object.assign(
        new Error(
          "Failed to upload file: curl: (22) The requested URL returned error: 403\n__HACKERAI_UPLOAD_STORAGE_CODE__:SignatureDoesNotMatch",
        ),
        { exitCode: 22 },
      );
      sandbox.files.uploadToUrl.mockRejectedValue(rejected);
      const refreshes: unknown[] = [];
      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "C:\\project\\report.txt",
          onSizeRefresh: (refresh) => {
            refreshes.push(refresh);
          },
        }),
      ).rejects.toThrow(
        oversized ? "exceeds the maximum generated file size" : "403",
      );
      // One settle check before the bounded retry; none past the size limit.
      expect(stat).toHaveBeenCalledTimes(oversized ? 2 : 3);
      // cmd.exe may own this connection: never send it the POSIX snapshot.
      expect(sandbox.commands.run).not.toHaveBeenCalled();
      expect(refreshes).toEqual([
        expect.objectContaining(
          oversized
            ? { size_refresh_result: "grew" }
            : {
                size_refresh_result: "grew",
                size_refresh_retry: "failed",
                size_refresh_settled: true,
                size_refresh_snapshot: "unavailable",
              },
        ),
      ]);
      expect(mockGenerateS3UploadUrl).toHaveBeenCalledTimes(oversized ? 1 : 2);
      expect(sandbox.files.uploadToUrl).toHaveBeenCalledTimes(
        oversized ? 1 : 2,
      );
      expect(mockConvexAction).not.toHaveBeenCalled();
      if (oversized) {
        expect(
          consoleWarnSpy.mock.calls.map(([entry]) => JSON.parse(entry)),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              event: "sandbox_generated_file_too_large",
              size_bytes: MAX_GENERATED_FILE_SIZE_BYTES + 1,
              limit_bytes: MAX_GENERATED_FILE_SIZE_BYTES,
            }),
          ]),
        );
      }
    },
  );

  test("re-signs the live path and removes the named copy when the copy result is lost", async () => {
    const sandbox = makeSandbox(10, true);
    let statCalls = 0;
    let uploads = 0;
    sandbox.commands.run.mockImplementation(async (command: string) => {
      if (command.includes("stat -Lc%s"))
        return { stdout: statCalls++ ? "20" : "10", stderr: "", exitCode: 0 };
      // The relay dropped the reply: the host may or may not have copied.
      if (command.includes("mkdir -m 700"))
        throw new Error("sandbox connection lost");
      if (command.includes("rm -rf"))
        return { stdout: "", stderr: "", exitCode: 0 };
      if (command.includes("curl -fsSL -X PUT")) {
        if (uploads++) return { stdout: "", stderr: "", exitCode: 0 };
        return {
          stdout: "",
          stderr:
            "curl: (22) The requested URL returned error: 403\n__HACKERAI_UPLOAD_STORAGE_CODE__:SignatureDoesNotMatch\n__HACKERAI_UPLOAD_CANONICAL_LENGTH__:larger",
          exitCode: 22,
        };
      }
      return { stdout: "", stderr: "unexpected command", exitCode: 1 };
    });
    const refreshes: unknown[] = [];
    const saved = await uploadSandboxFileToConvex({
      sandbox: sandbox as any,
      userId: "u1",
      fullPath: "/home/user/report.txt",
      onSizeRefresh: (refresh) => {
        refreshes.push(refresh);
      },
    });
    const commands = sandbox.commands.run.mock.calls.map(
      ([command]) => command as string,
    );
    // Without a copy, delivery is no worse than the previous size refresh.
    const uploadCommands = commands.filter((command) =>
      command.includes("curl -fsSL -X PUT"),
    );
    expect(uploadCommands).toHaveLength(2);
    expect(uploadCommands[1]).toContain("'/home/user/report.txt'");
    expect(mockGenerateS3UploadUrl.mock.calls.map((call) => call[3])).toEqual([
      10, 20,
    ]);
    expect(saved.sizeBytes).toBe(20);
    expect(refreshes).toEqual([
      expect.objectContaining({
        size_refresh_result: "grew",
        size_refresh_retry: "succeeded",
        size_refresh_snapshot: "failed",
      }),
    ]);
    // Whatever the lost command created is removed by its server-chosen name.
    const named = commands
      .find((command) => command.includes("mkdir -m 700"))!
      .match(/hackerai-upload-snapshot\.[0-9a-f]{32}/)![0];
    const removals = commands.filter(
      (command) => command.includes("rm -rf") && !command.includes("mkdir"),
    );
    expect(removals).toHaveLength(1);
    expect(removals[0]).toContain(`"$snapshot_root"/${named}`);
  });

  test.each([false, true])(
    "does not re-sign after an uncertain native outcome followed by a rejected fallback (diagnostic getter fails=%s)",
    async (getterFails) => {
      const sandbox = makeSandbox(10);
      const nativeError = new Error(
        "Failed to upload file: curl: (56) connection reset",
      );
      let failGetter = getterFails;
      Object.defineProperty(nativeError, "exitCode", {
        get() {
          if (failGetter) {
            failGetter = false;
            throw new Error("native diagnostic unavailable");
          }
          return 56;
        },
      });
      sandbox.files.uploadToUrl.mockRejectedValue(nativeError);
      const run = sandbox.commands.run.getMockImplementation()!;
      let stats = 0;
      sandbox.commands.run.mockImplementation(async (command) => {
        if (command.includes("stat -Lc%s"))
          return { stdout: String(stats++ ? 20 : 10), stderr: "", exitCode: 0 };
        if (command.includes("curl -fsSL -X PUT"))
          return {
            stdout: "",
            stderr:
              "curl: (22) The requested URL returned error: 403\n__HACKERAI_UPLOAD_STORAGE_CODE__:SignatureDoesNotMatch",
            exitCode: 22,
          };
        return run(command);
      });
      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "/tmp/report.txt",
        }),
      ).rejects.toThrow("403");
      expect(mockGenerateS3UploadUrl).toHaveBeenCalledTimes(1);
      expect(sandbox.commands.run).toHaveBeenCalledTimes(2);
      expect(mockConvexAction).not.toHaveBeenCalled();
    },
  );

  test.each([35, 22, -1, 256])(
    "retains only a bounded native upload exit code: %s",
    async (exitCode) => {
      const sandbox = makeSandbox(1234, false, true);
      const error = Object.assign(new Error("private transfer failure"), {
        exitCode,
      });
      sandbox.files.uploadToUrl.mockRejectedValueOnce(error);
      const onTransferAttemptFailure = jest.fn();
      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "C:\\owned\\report.txt",
          onTransferAttemptFailure,
        }),
      ).rejects.toBe(error);
      expect(onTransferAttemptFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          transfer_attempt_kind: "native",
          transfer_exit_code:
            exitCode >= 0 && exitCode <= 255 ? exitCode : null,
          upload_reported_http_status: null,
        }),
      );
      expect(JSON.stringify(onTransferAttemptFailure.mock.calls)).not.toContain(
        "private",
      );
      expect(mockConvexAction).not.toHaveBeenCalled();
    },
  );

  test.each([false, true])(
    "retains the command fallback when native transfer diagnostics fail (async: %s)",
    async (asyncFailure) => {
      const sandbox = makeSandbox(1234);
      sandbox.files.uploadToUrl.mockRejectedValueOnce(
        new Error("exit status 1"),
      );
      const onTransferAttemptFailure = jest.fn(() => {
        if (asyncFailure) return Promise.reject(new Error("observer failed"));
        throw new Error("observer failed");
      });

      await uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/home/user/preview.png",
        mediaType: "image/png",
        onTransferAttemptFailure,
      });

      expect(sandbox.files.uploadToUrl).toHaveBeenCalledWith(
        "/home/user/preview.png",
        "https://s3.example/upload",
        "image/png",
        1234,
      );
      expect(sandbox.commands.run).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining(
          "curl -fsSL -X PUT -H 'Content-Type: image/png'",
        ),
        expect.objectContaining({
          timeoutMs: expect.any(Number),
        }),
      );
      expect(mockConvexAction).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          name: "preview.png",
          size: 1234,
        }),
      );
      expect(onTransferAttemptFailure).toHaveBeenCalledTimes(1);
      expect(onTransferAttemptFailure).toHaveBeenCalledWith(
        expect.objectContaining({ transfer_attempt_kind: "native" }),
      );
    },
  );

  test.each([true, false])(
    "adds numeric signing diagnostics while preserving the original upload failure (native Windows: %s)",
    async (nativeWindows) => {
      const clock = jest
        .spyOn(Date, "now")
        .mockReturnValue(Date.parse("2026-10-25T17:57:09Z"));
      const url =
        "https://s3.example/upload?X-Amz-Date=20261025T175700Z&X-Amz-Expires=60&X-Amz-Signature=fixture-signature";
      mockGenerateS3UploadUrl.mockResolvedValueOnce({
        uploadUrl: url,
        s3Key: "users/u1/file.txt",
        storageLocation: { region: "us-west-2", bucket: "test-west-bucket" },
      });
      const sandbox = {
        ...makeSandbox(1234, !nativeWindows, nativeWindows),
        ...(nativeWindows && { supportsNativeFileRelay: () => true }),
      };
      if (nativeWindows) {
        Object.assign(sandbox.files, {
          stat: jest.fn(async () => ({ kind: "file", sizeBytes: 1234 })),
        });
      }
      const error = new Error(
        "Failed to upload file: curl: (22) The requested URL returned error: 403",
      );
      const onTransferAttemptFailure = jest.fn();
      if (nativeWindows) {
        sandbox.files.uploadToUrl.mockRejectedValueOnce(error);
      } else {
        const run = sandbox.commands.run.getMockImplementation()!;
        sandbox.commands.run.mockImplementation(async (command) =>
          command.includes("curl -fsSL -X PUT")
            ? {
                stdout: "",
                stderr: "curl: (22) The requested URL returned error: 403",
                exitCode: 22,
              }
            : run(command),
        );
      }
      try {
        const result = uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "/report.txt",
          onTransferAttemptFailure,
        });
        if (nativeWindows) await expect(result).rejects.toBe(error);
        else
          await expect(result).rejects.toThrow(
            "The requested URL returned error: 403",
          );
        const calls = nativeWindows
          ? consoleWarnSpy.mock.calls
          : consoleErrorSpy.mock.calls;
        const event = calls
          .map(([line]) => JSON.parse(line))
          .find(
            (value) =>
              value.event ===
              (nativeWindows
                ? "sandbox_generated_file_native_upload_failed"
                : "sandbox_generated_file_upload_failed"),
          );
        expect(event).toMatchObject({
          upload_reported_http_status: 403,
          upload_signature_age_ms: 9_000,
          upload_signature_ttl_ms: 60_000,
          upload_signature_remaining_ms: 51_000,
        });
        expect(onTransferAttemptFailure).toHaveBeenCalledTimes(1);
        expect(onTransferAttemptFailure).toHaveBeenCalledWith({
          transfer_attempt_kind: nativeWindows ? "native" : "command",
          sandbox_type: nativeWindows ? "desktop" : "cloud",
          transfer_exit_code: nativeWindows ? null : 22,
          upload_reported_http_status: 403,
          upload_reported_storage_code: null,
          upload_storage_diagnostic_present: false,
          upload_signature_age_ms: 9_000,
          upload_signature_ttl_ms: 60_000,
          upload_signature_remaining_ms: 51_000,
        });
        expect(JSON.stringify(onTransferAttemptFailure.mock.calls)).not.toMatch(
          /fixture-signature|X-Amz|s3\.example|report\.txt|requested URL/,
        );
        expect(JSON.stringify(calls)).not.toMatch(/fixture-signature|X-Amz/);
        expect(mockConvexAction).not.toHaveBeenCalled();
        if (nativeWindows)
          expect(sandbox.files.uploadToUrl).toHaveBeenCalledTimes(1);
        else expect(sandbox.commands.run).toHaveBeenCalledTimes(2);
      } finally {
        clock.mockRestore();
      }
    },
  );

  describe("Cloud curl 35 hint", () => {
    const unversionedEof =
      "curl: (35) TLS connect error: error:0A000126:SSL routines::unexpected eof while reading";
    const wrongVersion =
      "curl: (35) TLS connect error: OpenSSL/3.5.1: error:0A00010B:SSL routines::wrong version number";

    async function failUpload(stderr: string, exitCode = 35, cloud = true) {
      const sandbox = makeSandbox(1234, cloud);
      if (!cloud)
        sandbox.files.uploadToUrl.mockRejectedValueOnce(new Error("native"));
      const run = sandbox.commands.run.getMockImplementation()!;
      sandbox.commands.run.mockImplementation(async (command) =>
        command.includes("curl -fsSL -X PUT")
          ? { stdout: "", stderr, exitCode }
          : run(command),
      );
      const onTransferAttemptFailure = jest.fn();
      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "/private/report.txt",
          onTransferAttemptFailure,
        }),
      ).rejects.toThrow(`Failed to upload file /private/report.txt: ${stderr}`);
      const log = consoleErrorSpy.mock.calls
        .map(([line]) => JSON.parse(line))
        .find(
          (value) => value.event === "sandbox_generated_file_upload_failed",
        );
      return { failure: onTransferAttemptFailure.mock.lastCall![0], log };
    }

    test.each([
      ["the unversioned EOF", `${unversionedEof}\n`, "openssl_unexpected_eof"],
      ["an existing versioned line", wrongVersion, "openssl_wrong_version"],
      ["conflicting", `${unversionedEof}\n${wrongVersion}`, "multiple"],
      ["a prefix", `private ${unversionedEof}`, "unclassified"],
      ["a suffix", `${unversionedEof} private`, "unclassified"],
      [
        "another reason code",
        unversionedEof.replace("0A000126", "0A00010B"),
        "unclassified",
      ],
      // The scanned prefix alone would look like a complete public error.
      [
        "truncated",
        `${"x".repeat(8191 - unversionedEof.length)}\n${unversionedEof} private`,
        "unclassified",
      ],
    ])("reports only a closed reason for %s", async (_, stderr, hint) => {
      const { failure, log } = await failUpload(stderr);
      expect(failure).toMatchObject({
        transfer_attempt_kind: "command",
        sandbox_type: "cloud",
        transfer_exit_code: 35,
        cloud_upload_curl35_hint_v1: hint,
      });
      expect(log).toMatchObject({ cloud_upload_curl35_hint_v1: hint });
      expect(JSON.stringify(failure)).not.toMatch(
        /private|report\.txt|example|curl:|0A00|SSL routines/,
      );
    });

    test.each([
      ["another Cloud exit", 28, true],
      ["a connected computer", 35, false],
    ])("adds no hint for %s", async (_, exitCode, cloud) => {
      const { failure, log } = await failUpload(
        unversionedEof,
        exitCode,
        cloud,
      );
      expect(failure).toMatchObject({
        transfer_attempt_kind: "command",
        transfer_exit_code: exitCode,
      });
      expect(failure).not.toHaveProperty("cloud_upload_curl35_hint_v1");
      expect(log).not.toHaveProperty("cloud_upload_curl35_hint_v1");
    });
  });

  test.each([false, true])(
    "a transfer diagnostics failure cannot replace the original error (async: %s)",
    async (asyncFailure) => {
      const sandbox = {
        ...makeSandbox(1234, false, true),
        supportsNativeFileRelay: () => true,
      };
      Object.assign(sandbox.files, {
        stat: jest.fn(async () => ({ kind: "file", sizeBytes: 1234 })),
      });
      const original = Object.freeze(
        new Error("private-native-transfer-error"),
      );
      sandbox.files.uploadToUrl.mockRejectedValueOnce(original);
      const onTransferAttemptFailure = jest.fn(() => {
        if (asyncFailure) return Promise.reject(new Error("observer failed"));
        throw new Error("observer failed");
      });
      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "/private/report.txt",
          onTransferAttemptFailure,
        }),
      ).rejects.toBe(original);
      expect(onTransferAttemptFailure).toHaveBeenCalledTimes(1);
      expect(sandbox.commands.run).not.toHaveBeenCalled();
      expect(mockConvexAction).not.toHaveBeenCalled();
    },
  );

  describe("Desktop native attempt publication at the receiver deadline", () => {
    const field = "desktop_native_attempt_publication_started_v1";
    const stageField = "dispatch_uncertain_stage_v1";
    const publishUncertainty = {
      [stageField]: "http_5xx",
      dispatch_uncertain_http_status_v1: 500,
    } as const;

    function receiverFailure(
      receiver: Partial<AttachmentCommandReceiver> = {},
      message = "private-receiver-failure",
    ) {
      const error = Object.freeze(new Error(message));
      recordAttachmentCommandReceiver(error, {
        reason: "deadline",
        connectedObserved: true,
        subscribedObserved: true,
        publicationStarted: true,
        publishCompleted: false,
        firstMessageObserved: false,
        ...receiver,
      });
      return error;
    }

    function startUpload(
      error: Error,
      {
        desktop = true,
        windows = true,
        fallbackError,
      }: { desktop?: boolean; windows?: boolean; fallbackError?: Error } = {},
    ) {
      const sandbox = {
        ...makeSandbox(1234, false, windows),
        supportsNativeFileRelay: () => desktop,
      };
      Object.assign(sandbox.files, {
        stat: jest.fn(async () => ({ kind: "file", sizeBytes: 1234 })),
      });
      sandbox.files.uploadToUrl.mockRejectedValueOnce(error);
      const run = sandbox.commands.run.getMockImplementation()!;
      sandbox.commands.run.mockImplementation(async (command) => {
        if (!command.includes("curl -fsSL -X PUT")) return run(command);
        if (fallbackError) throw fallbackError;
        return { stdout: "", stderr: "", exitCode: 0 };
      });
      const onTransferAttemptFailure = jest.fn();
      const result = uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/private/report.txt",
        onTransferAttemptFailure,
      });
      return { sandbox, onTransferAttemptFailure, result };
    }

    test.each([true, false])(
      "reports only whether publication had begun: %s",
      async (publicationStarted) => {
        const error = receiverFailure({ publicationStarted });
        const { sandbox, onTransferAttemptFailure, result } =
          startUpload(error);
        await expect(result).rejects.toBe(error);

        // Exact, so no other receiver evidence or error text can leak in.
        expect(onTransferAttemptFailure.mock.calls).toEqual([
          [
            {
              transfer_attempt_kind: "native",
              sandbox_type: "desktop",
              transfer_exit_code: null,
              upload_reported_http_status: null,
              upload_reported_storage_code: null,
              upload_storage_diagnostic_present: false,
              upload_signature_age_ms: null,
              upload_signature_ttl_ms: null,
              upload_signature_remaining_ms: null,
              [field]: publicationStarted,
            },
          ],
        ]);
        expect(
          JSON.stringify([
            consoleWarnSpy.mock.calls,
            consoleErrorSpy.mock.calls,
          ]),
        ).not.toContain(field);
        expect(sandbox.files.uploadToUrl).toHaveBeenCalledTimes(1);
        expect(sandbox.commands.run).not.toHaveBeenCalled();
        expect(mockConvexAction).not.toHaveBeenCalled();
      },
    );

    test.each<[string, () => Error]>([
      [
        "an unrecorded error with deadline wording",
        () => Object.freeze(new Error("Command timeout: deadline")),
      ],
      [
        "a wrapper around the recorded rejection",
        () => Object.freeze(new Error("wrapped", { cause: receiverFailure() })),
      ],
      [
        "another receiver reason",
        () => receiverFailure({ reason: "disconnected" }),
      ],
      [
        "a non-boolean observation",
        () => receiverFailure({ publicationStarted: "true" as any }),
      ],
    ])("adds nothing for %s", async (_, makeError) => {
      const error = makeError();
      const { onTransferAttemptFailure, result } = startUpload(error);
      await expect(result).rejects.toBe(error);
      expect(onTransferAttemptFailure).toHaveBeenCalledTimes(1);
      const [failure] = onTransferAttemptFailure.mock.lastCall!;
      expect(failure).toMatchObject({
        transfer_attempt_kind: "native",
        sandbox_type: "desktop",
      });
      expect(failure).not.toHaveProperty(field);
    });

    test.each<[string, boolean]>([
      ["desktop", true],
      ["remote-connection", false],
    ])(
      "keeps the successful command fallback on %s",
      async (sandboxType, desktop) => {
        const { sandbox, onTransferAttemptFailure, result } = startUpload(
          receiverFailure({ publicationStarted: false }),
          { desktop, windows: false },
        );
        await expect(result).resolves.toMatchObject({
          fileId: "file_123",
          sizeBytes: 1234,
        });
        expect(sandbox.commands.run).toHaveBeenLastCalledWith(
          expect.stringContaining("curl -fsSL -X PUT"),
          expect.anything(),
        );
        expect(onTransferAttemptFailure).toHaveBeenCalledTimes(1);
        const [failure] = onTransferAttemptFailure.mock.lastCall!;
        expect(failure).toMatchObject({
          transfer_attempt_kind: "native",
          sandbox_type: sandboxType,
        });
        if (desktop) expect(failure).toHaveProperty(field, false);
        else expect(failure).not.toHaveProperty(field);
      },
    );

    test.each<
      [string, Partial<AttachmentCommandReceiver>, boolean, object | undefined]
    >([
      ["a published Desktop deadline", {}, true, publishUncertainty],
      [
        "an unpublished deadline",
        { publicationStarted: false },
        true,
        undefined,
      ],
      ["another receiver reason", { reason: "disconnected" }, true, undefined],
      ["a remote connection", {}, false, undefined],
    ])(
      "scopes the publish uncertainty for %s",
      async (_, receiver, desktop, expected) => {
        const { onTransferAttemptFailure, result } = startUpload(
          receiverFailure({ publishUncertainty, ...receiver }),
          { desktop },
        );
        await expect(result).rejects.toThrow("private-receiver-failure");
        const [failure] = onTransferAttemptFailure.mock.lastCall!;
        if (expected) expect(failure).toMatchObject(expected);
        else
          for (const key of Object.keys(publishUncertainty))
            expect(failure).not.toHaveProperty(key);
      },
    );

    test("drops an earlier receiver's publish uncertainty from a reused rejection", async () => {
      const error = receiverFailure({ publishUncertainty });
      recordAttachmentCommandReceiver(error, {
        reason: "deadline",
        connectedObserved: true,
        subscribedObserved: true,
        publicationStarted: true,
        publishCompleted: true,
        firstMessageObserved: false,
      });
      const { onTransferAttemptFailure, result } = startUpload(error);
      await expect(result).rejects.toBe(error);
      const [failure] = onTransferAttemptFailure.mock.lastCall!;
      expect(failure).toHaveProperty(field, true);
      for (const key of Object.keys(publishUncertainty))
        expect(failure).not.toHaveProperty(key);
    });

    test("does not attribute a failed fallback command to the native attempt", async () => {
      const fallbackError = receiverFailure(
        { publishUncertainty },
        "private-fallback-failure",
      );
      const { onTransferAttemptFailure, result } = startUpload(
        receiverFailure({ publicationStarted: false }),
        { windows: false, fallbackError },
      );
      await expect(result).rejects.toBe(fallbackError);
      const failures = onTransferAttemptFailure.mock.calls.map(
        ([failure]) => failure,
      );
      expect(failures).toMatchObject([
        { transfer_attempt_kind: "native", [field]: false },
        { transfer_attempt_kind: "command", sandbox_type: "desktop" },
      ]);
      expect(failures[1]).not.toHaveProperty(field);
      for (const failure of failures)
        expect(failure).not.toHaveProperty(stageField);
    });
  });

  test("retains diagnostic status from a command error message when stderr is empty", async () => {
    const sandbox = makeSandbox(1234, true);
    const originalRun = sandbox.commands.run.getMockImplementation()!;
    const error = Object.assign(
      new Error("curl: (22) The requested URL returned error: 403"),
      { exitCode: 22, stderr: "" },
    );
    sandbox.commands.run.mockImplementation(async (command) => {
      if (command.includes("curl -fsSL -X PUT")) throw error;
      return originalRun(command);
    });
    const onTransferAttemptFailure = jest.fn();

    await expect(
      uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/report.txt",
        onTransferAttemptFailure,
      }),
    ).rejects.toThrow("curl: (22) The requested URL returned error: 403");
    const event = consoleErrorSpy.mock.calls
      .map(([line]) => JSON.parse(line))
      .find((value) => value.event === "sandbox_generated_file_upload_failed");
    expect(event).toMatchObject({
      upload_reported_http_status: 403,
      exit_code: 22,
    });
    expect(onTransferAttemptFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        transfer_attempt_kind: "command",
        transfer_exit_code: 22,
        upload_reported_http_status: 403,
      }),
    );
    expect(sandbox.commands.run).toHaveBeenCalledTimes(2);
    expect(mockConvexAction).not.toHaveBeenCalled();
  });

  test("reports command upload stderr instead of a bare exit status", async () => {
    const sandbox = makeSandbox(1234, true);
    (sandbox.commands.run as jest.Mock).mockImplementation(
      async (command: string) => {
        if (command.includes("stat -Lc%s")) {
          return { stdout: "1234", stderr: "", exitCode: 0 };
        }
        if (command.includes("curl -fsSL -X PUT")) {
          return {
            stdout: "\n__HACKERAI_UPLOAD_EXIT_CODE__:56\n",
            stderr: "curl: (56) response ended early",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected command", exitCode: 1 };
      },
    );

    await expect(
      uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/home/user/chart-page-1.png",
        mediaType: "image/png",
      }),
    ).rejects.toThrow(/curl: \(56\) response ended early/);
  });

  test("does not run Windows size fallback for E2B stat failures", async () => {
    const sandbox = makeSandbox(0, true);
    (sandbox.commands.run as jest.Mock).mockResolvedValueOnce({
      stdout: "",
      stderr: "File not found: /home/user/missing.zip\n",
      exitCode: 66,
    });

    await expect(
      uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/home/user/missing.zip",
      }),
    ).rejects.toThrow(/File not found: \/home\/user\/missing\.zip/);

    expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
    expect(mockGenerateS3UploadUrl).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('"event":"sandbox_generated_file_size_failed"'),
    );
    expect(consoleErrorSpy.mock.calls[0][0]).not.toContain("windows_exit_code");
  });

  test("uses Windows size fallback for Windows Centrifugo sandboxes", async () => {
    const sandbox = makeSandbox(0, false, true);
    (sandbox.commands.run as jest.Mock).mockImplementation(
      async (command: string) => {
        if (command.includes("stat -Lc%s")) {
          return {
            stdout: "",
            stderr: "'[' is not recognized as an internal or external command",
            exitCode: 1,
          };
        }
        if (
          command.startsWith('"%SystemRoot%\\System32\\cmd.exe" /d /v:on /s /c')
        ) {
          return { stdout: "4321", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "unexpected command", exitCode: 1 };
      },
    );

    await uploadSandboxFileToConvex({
      sandbox: sandbox as any,
      userId: "u1",
      fullPath: "C:\\Users\\user\\Research & Dev\\report.zip",
    });

    expect(sandbox.commands.run).toHaveBeenNthCalledWith(
      1,
      '"%SystemRoot%\\System32\\cmd.exe" /d /v:on /s /c "for %I in ("!HACKERAI_FILE_SIZE_PATH!") do @echo %~zI"',
      expect.objectContaining({
        displayName: "",
        envVars: expect.objectContaining({
          HACKERAI_FILE_SIZE_PATH:
            "C:\\Users\\user\\Research & Dev\\report.zip",
        }),
      }),
    );
    expect(mockGenerateS3UploadUrl).toHaveBeenCalledWith(
      "report.zip",
      "application/octet-stream",
      "u1",
      4321,
    );
  });

  test("detects cmd before choosing metadata for a relay without platform info", async () => {
    const sandbox = makeSandbox(0, false, false);
    sandbox.detectShell.mockImplementation(async () => {
      // The real adapter's cached cmd result also makes isWindows() true.
      sandbox.isWindows.mockReturnValue(true);
      return "cmd";
    });
    sandbox.commands.run.mockImplementation(async (command) =>
      command.startsWith('"%SystemRoot%\\System32\\cmd.exe" /d /v:on /s /c')
        ? { stdout: "4321", stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "POSIX syntax is unavailable", exitCode: 1 },
    );
    await uploadSandboxFileToConvex({
      sandbox: sandbox as any,
      userId: "u1",
      fullPath: "C:\\owned\\report.txt",
    });
    expect(mockGenerateS3UploadUrl).toHaveBeenCalledWith(
      "report.txt",
      "application/octet-stream",
      "u1",
      4321,
    );
  });

  test("keeps POSIX metadata commands for Git Bash on Windows", async () => {
    const sandbox = makeSandbox(321, false, true);
    sandbox.detectShell.mockResolvedValue("bash");
    await uploadSandboxFileToConvex({
      sandbox: sandbox as any,
      userId: "u1",
      fullPath: "/c/owned/report.txt",
    });
    expect(mockGenerateS3UploadUrl).toHaveBeenCalledWith(
      "report.txt",
      "application/octet-stream",
      "u1",
      321,
    );
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      expect.stringContaining("stat -Lc%s"),
      expect.any(Object),
    );
    expect(sandbox.commands.run).not.toHaveBeenCalledWith(
      expect.stringContaining('"%SystemRoot%\\System32\\cmd.exe" /d'),
      expect.any(Object),
    );
  });

  test("rejects POSIX non-regular files (directories/FIFOs) via exit 67 and checks broken symlinks via -e", async () => {
    const sandbox = makeSandbox(0);
    (sandbox.commands.run as jest.Mock).mockImplementation(
      async (command: string) => {
        if (command.includes("stat -Lc%s")) {
          expect(command).toContain("if [ ! -e ");
          expect(command).not.toContain("&& [ ! -L ");
          expect(command).toContain("if [ ! -f ");
          expect(command).toContain("exit 67");
          return { stdout: "", stderr: "", exitCode: 67 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    );

    await expect(
      uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/workspace/output-dir",
      }),
    ).rejects.toThrow(
      "Cannot upload /workspace/output-dir: not a regular file",
    );
    expect(mockGenerateS3UploadUrl).not.toHaveBeenCalled();
  });

  test("passes --connect-timeout 15 on POSIX curl uploads", async () => {
    const sandbox = makeSandbox(42, true);
    await uploadSandboxFileToConvex({
      sandbox: sandbox as any,
      userId: "u1",
      fullPath: "/workspace/report.txt",
    });
    const uploadCmd = (sandbox.commands.run as jest.Mock).mock.calls
      .map(([cmd]) => String(cmd))
      .find((cmd) => cmd.includes("curl -fsSL -X PUT"));
    expect(uploadCmd).toContain("--connect-timeout 15");
  });

  test("rejects unsafe Windows size fallback paths before running cmd.exe fallback", async () => {
    const sandbox = makeSandbox(0, false, true);
    (sandbox.commands.run as jest.Mock).mockImplementation(
      async (command: string) => {
        if (command.includes("stat -Lc%s")) {
          return {
            stdout: "",
            stderr: "'[' is not recognized as an internal or external command",
            exitCode: 1,
          };
        }
        return { stdout: "", stderr: "unexpected command", exitCode: 1 };
      },
    );

    await expect(
      uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath:
          'C:\\Users\\user\\report" & whoami > C:\\Users\\user\\poc.txt & ".zip',
      }),
    ).rejects.toThrow(/unsupported character/);

    expect(sandbox.commands.run).not.toHaveBeenCalled();
    expect(mockGenerateS3UploadUrl).not.toHaveBeenCalled();
  });

  test("keeps a Windows-looking filename intact on a POSIX sandbox", async () => {
    const sandbox = makeSandbox(1234);
    const name = "C:\\literal\\report.txt";
    const uploaded = await uploadSandboxFileToConvex({
      sandbox: sandbox as any,
      userId: "u1",
      fullPath: `/tmp/${name}`,
    });
    expect(uploaded.name).toBe(name);
    expect(mockConvexAction.mock.calls[0][1].name).toBe(name);
  });

  test.each([
    "C:\\Users\\user\\report.txt",
    "\\\\server\\share\\report.txt",
    "/c/Users/user/report.txt",
  ])("derives the file name on Windows: %s", async (fullPath) => {
    const sandbox = makeSandbox(1234, false, true);

    await uploadSandboxFileToConvex({
      sandbox: sandbox as any,
      userId: "u1",
      fullPath,
    });

    expect(mockGenerateS3UploadUrl).toHaveBeenCalledWith(
      "report.txt",
      "application/octet-stream",
      "u1",
      1234,
    );
    expect(mockConvexAction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: "report.txt",
      }),
    );
  });

  test("uploads allowed E2B files from the sandbox without downloading into memory", async () => {
    const sandbox = makeSandbox(4321, true);

    await uploadSandboxFileToConvex({
      sandbox: sandbox as any,
      userId: "u1",
      fullPath: "/home/user/archive.tar.gz",
    });

    expect(sandbox.downloadUrl).not.toHaveBeenCalled();
    expect(sandbox.files.uploadToUrl).not.toHaveBeenCalled();
    expect(sandbox.commands.run).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining(
        "curl -fsSL -X PUT -H 'Content-Type: application/octet-stream'",
      ),
      expect.objectContaining({
        timeoutMs: expect.any(Number),
      }),
    );
    const uploadCommand = (sandbox.commands.run as jest.Mock).mock.calls[1][0];
    expect(uploadCommand).toContain("'https://s3.example/upload'");
    expect(uploadCommand).not.toContain("UPLOAD_URL");
    expect(mockConvexAction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: "archive.tar.gz",
        size: 4321,
      }),
    );
  });

  describe("Desktop upload exit route on a registration failure", () => {
    const verificationFailure = (
      reason: string,
      httpStatus: number | null,
      code = "GENERATED_FILE_VERIFICATION_FAILED",
    ) =>
      new ConvexError({
        code,
        message: "The uploaded file could not be verified in storage.",
        generated_file_verification_diagnostic_version: 1,
        storage_failure_reason: reason,
        storage_http_status: httpStatus,
      });

    function makeDesktopSandbox(
      route: string | null,
      connection: { isDesktop?: boolean } = { isDesktop: true },
      httpClass?: string,
      // Response bytes, then redirected. Empty means the observer receives
      // neither argument at all.
      ...evidence: unknown[]
    ) {
      const sandbox = {
        ...makeSandbox(12),
        getConnectionInfo: () => ({
          connectionId: "private-connection",
          name: "private-host",
          ...connection,
        }),
      };
      sandbox.files.uploadToUrl.mockImplementation((async (
        ...args: unknown[]
      ) => {
        const observer = args[4] as
          | ((
              value: string,
              httpClass?: string,
              ...evidence: unknown[]
            ) => void)
          | undefined;
        if (!route) return;
        if (httpClass === undefined && evidence.length === 0) observer?.(route);
        else observer?.(route, httpClass, ...evidence);
      }) as any);
      return sandbox;
    }

    const saveFailureEvents = () =>
      consoleErrorSpy.mock.calls
        .map(([line]) => JSON.parse(line))
        .filter(
          (value) =>
            value.event === "sandbox_generated_file_metadata_save_failed",
        );

    async function registrationFailure(sandbox: unknown, error: unknown) {
      mockConvexAction.mockRejectedValueOnce(error);
      const outcome = await uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/private/project/report.txt",
      }).then(
        () => undefined,
        (rejection: Error) => rejection,
      );
      const events = saveFailureEvents();
      expect(events).toHaveLength(1);
      consoleErrorSpy.mockClear();
      return { event: events[0], outcome };
    }

    // Timestamps and error stacks differ per call; nothing else may.
    const withoutVolatile = ({
      timestamp: _timestamp,
      desktop_upload_exit_route_v1: _route,
      error: { stack: _stack, ...error },
      ...rest
    }: Record<string, any>) => ({ ...rest, error });

    test.each([
      "posix_curl",
      "windows_bash_curl",
      "windows_cmd_curl",
      "wget",
      "powershell",
    ])(
      "appends only the closed %s route to an access-denied verification failure",
      async (route) => {
        const silent = await registrationFailure(
          makeDesktopSandbox(null),
          verificationFailure("access_denied", 403),
        );
        const labeled = await registrationFailure(
          makeDesktopSandbox(route),
          verificationFailure("access_denied", 403),
        );

        expect(labeled.event.desktop_upload_exit_route_v1).toBe(route);
        expect(silent.event).not.toHaveProperty("desktop_upload_exit_route_v1");
        // One closed field is the only change to the existing record.
        expect(withoutVolatile(labeled.event)).toEqual(
          withoutVolatile(silent.event),
        );
        expect(labeled.outcome).toEqual(silent.outcome);
        expect(labeled.outcome).toBeInstanceOf(Error);
        expect(String(labeled.outcome)).not.toContain(route);
      },
    );

    test.each(["200", "other_2xx", "3xx", "other"])(
      "appends only the reported %s HTTP class to a posix_curl access-denied verification failure",
      async (httpClass) => {
        const unclassified = await registrationFailure(
          makeDesktopSandbox("posix_curl"),
          verificationFailure("access_denied", 403),
        );
        const classified = await registrationFailure(
          makeDesktopSandbox("posix_curl", undefined, httpClass),
          verificationFailure("access_denied", 403),
        );

        const { desktop_upload_http_v1: reported, ...rest } = classified.event;
        expect(reported).toBe(httpClass);
        expect(classified.event.desktop_upload_exit_route_v1).toBe(
          "posix_curl",
        );
        expect(unclassified.event).not.toHaveProperty("desktop_upload_http_v1");
        // One closed field is the only change to the existing record.
        expect(withoutVolatile(rest)).toEqual(
          withoutVolatile(unclassified.event),
        );
        expect(classified.outcome).toEqual(unclassified.outcome);
        expect(String(classified.outcome)).not.toContain(httpClass);
      },
    );

    test.each([
      ["an invalid class", "posix_curl", "201", "access_denied", 403],
      ["a private class", "posix_curl", "private-status", "access_denied", 403],
      [
        "the windows_bash_curl route",
        "windows_bash_curl",
        "200",
        "access_denied",
        403,
      ],
      [
        "the windows_cmd_curl route",
        "windows_cmd_curl",
        "3xx",
        "access_denied",
        403,
      ],
      ["the wget route", "wget", "other_2xx", "access_denied", 403],
      ["the powershell route", "powershell", "other", "access_denied", 403],
      [
        "an unrecognized route",
        "private-upload-path",
        "200",
        "access_denied",
        403,
      ],
      ["a different storage reason", "posix_curl", "200", "not_found", 404],
      ["access denied without 403", "posix_curl", "200", "access_denied", null],
    ] as const)(
      "omits the HTTP class for %s",
      async (_case, route, httpClass, reason, status) => {
        const { event } = await registrationFailure(
          makeDesktopSandbox(route, undefined, httpClass),
          verificationFailure(reason, status),
        );
        expect(event).not.toHaveProperty("desktop_upload_http_v1");
        expect(JSON.stringify(withoutVolatile(event))).not.toContain(httpClass);
      },
    );

    test.each([true, false])(
      "appends exactly the received response-bytes observation (%s) to a posix_curl 200 access-denied verification failure",
      async (observed) => {
        const unobserved = await registrationFailure(
          makeDesktopSandbox("posix_curl", undefined, "200"),
          verificationFailure("access_denied", 403),
        );
        const reported = await registrationFailure(
          makeDesktopSandbox("posix_curl", undefined, "200", observed),
          verificationFailure("access_denied", 403),
        );

        const { desktop_upload_response_bytes_observed_v1: logged, ...rest } =
          reported.event;
        expect(logged).toBe(observed);
        expect(rest.desktop_upload_exit_route_v1).toBe("posix_curl");
        expect(rest.desktop_upload_http_v1).toBe("200");
        expect(unobserved.event).not.toHaveProperty(
          "desktop_upload_response_bytes_observed_v1",
        );
        // One closed field is the only change to the existing record.
        expect(withoutVolatile(rest)).toEqual(
          withoutVolatile(unobserved.event),
        );
        expect(reported.outcome).toEqual(unobserved.outcome);
      },
    );

    test.each([true, false])(
      "appends exactly the received redirect observation (%s) to a posix_curl 200 access-denied verification failure",
      async (redirected) => {
        const unknown = await registrationFailure(
          makeDesktopSandbox("posix_curl", undefined, "200", true),
          verificationFailure("access_denied", 403),
        );
        const reported = await registrationFailure(
          makeDesktopSandbox("posix_curl", undefined, "200", true, redirected),
          verificationFailure("access_denied", 403),
        );

        const { desktop_upload_redirected_v1: logged, ...rest } =
          reported.event;
        expect(logged).toBe(redirected);
        expect(unknown.event).not.toHaveProperty(
          "desktop_upload_redirected_v1",
        );
        // One closed field is the only change to the existing record.
        expect(withoutVolatile(rest)).toEqual(withoutVolatile(unknown.event));
        expect(reported.outcome).toEqual(unknown.outcome);
      },
    );

    const denied = verificationFailure("access_denied", 403);
    const desktop = { isDesktop: true };
    test.each([
      ["the other_2xx class", "posix_curl", desktop, "other_2xx", true, denied],
      ["the 3xx class", "posix_curl", desktop, "3xx", true, denied],
      ["no HTTP class", "posix_curl", desktop, undefined, true, denied],
      [
        "the windows_bash_curl route",
        "windows_bash_curl",
        desktop,
        "200",
        true,
        denied,
      ],
      ["the wget route", "wget", desktop, "200", true, denied],
      ["a redirect count", "posix_curl", desktop, "200", 3, denied],
      ["a string value", "posix_curl", desktop, "200", "PRIVATE", denied],
      ["an undefined value", "posix_curl", desktop, "200", undefined, denied],
      [
        "a remote connection",
        "posix_curl",
        { isDesktop: false },
        "200",
        true,
        denied,
      ],
      [
        "a different storage reason",
        "posix_curl",
        desktop,
        "200",
        true,
        verificationFailure("not_found", 404),
      ],
      [
        "an untyped error",
        "posix_curl",
        desktop,
        "200",
        true,
        new Error("access_denied 403"),
      ],
    ])(
      "omits the redirect observation for %s",
      async (_case, route, connection, httpClass, redirected, error) => {
        const { event } = await registrationFailure(
          makeDesktopSandbox(route, connection, httpClass, true, redirected),
          error,
        );
        expect(event).not.toHaveProperty("desktop_upload_redirected_v1");
        expect(JSON.stringify(event)).not.toContain("PRIVATE");
      },
    );

    test.each(["apparent_200", "other_http", "empty", "unrecognized"])(
      "appends only the closed PowerShell status %s to an access-denied verification failure",
      async (status) => {
        const unknown = await registrationFailure(
          makeDesktopSandbox("powershell"),
          denied,
        );
        // POSIX evidence on this route must still be dropped.
        const reported = await registrationFailure(
          makeDesktopSandbox("powershell", desktop, "200", true, true, status),
          denied,
        );

        const { desktop_upload_powershell_status_v1: logged, ...rest } =
          reported.event;
        expect(logged).toBe(status);
        expect(rest.desktop_upload_exit_route_v1).toBe("powershell");
        expect(unknown.event).not.toHaveProperty(
          "desktop_upload_powershell_status_v1",
        );
        // One closed field is the only change to the existing record.
        expect(withoutVolatile(rest)).toEqual(withoutVolatile(unknown.event));
        expect(reported.outcome).toEqual(unknown.outcome);
      },
    );

    test.each([
      ["the posix_curl route", "posix_curl", desktop, "apparent_200", denied],
      [
        "the windows_cmd_curl route",
        "windows_cmd_curl",
        desktop,
        "apparent_200",
        denied,
      ],
      ["the wget route", "wget", desktop, "apparent_200", denied],
      ["an unrecognized label", "powershell", desktop, "PRIVATE", denied],
      ["a missing label", "powershell", desktop, undefined, denied],
      [
        "a remote connection",
        "powershell",
        { isDesktop: false },
        "apparent_200",
        denied,
      ],
      [
        "a different storage reason",
        "powershell",
        desktop,
        "apparent_200",
        verificationFailure("not_found", 404),
      ],
      [
        "access denied without 403",
        "powershell",
        desktop,
        "apparent_200",
        verificationFailure("access_denied", null),
      ],
      [
        "an untyped error",
        "powershell",
        desktop,
        "apparent_200",
        new Error("access_denied 403"),
      ],
    ])(
      "omits the PowerShell status for %s",
      async (_case, route, connection, status, error) => {
        const { event } = await registrationFailure(
          makeDesktopSandbox(
            route,
            connection,
            undefined,
            undefined,
            undefined,
            status,
          ),
          error,
        );
        expect(event).not.toHaveProperty("desktop_upload_powershell_status_v1");
        expect(JSON.stringify(event)).not.toContain("PRIVATE");
      },
    );

    test.each([
      ["the other_2xx class", "posix_curl", "other_2xx", true],
      ["the 3xx class", "posix_curl", "3xx", false],
      ["the other class", "posix_curl", "other", true],
      ["an invalid class", "posix_curl", "201", true],
      ["no HTTP class", "posix_curl", undefined, true],
      ["the windows_bash_curl route", "windows_bash_curl", "200", true],
      ["the windows_cmd_curl route", "windows_cmd_curl", "200", false],
      ["the wget route", "wget", "200", true],
      ["the powershell route", "powershell", "200", false],
      ["an unrecognized route", "private-upload-path", "200", true],
      ["a string value", "posix_curl", "200", "true"],
      ["a numeric value", "posix_curl", "200", 1],
      ["a null value", "posix_curl", "200", null],
      ["an explicit undefined value", "posix_curl", "200", undefined],
      ["an object value", "posix_curl", "200", { observed: true }],
    ] as const)(
      "omits the response-bytes observation for %s",
      async (_case, route, httpClass, observed) => {
        const { event } = await registrationFailure(
          makeDesktopSandbox(route, undefined, httpClass, observed),
          verificationFailure("access_denied", 403),
        );
        expect(event).not.toHaveProperty(
          "desktop_upload_response_bytes_observed_v1",
        );
      },
    );

    test.each([
      [
        "an unsupported diagnostic version",
        new ConvexError({
          ...verificationFailure("access_denied", 403).data,
          generated_file_verification_diagnostic_version: 2,
        }),
      ],
      ["a different storage reason", verificationFailure("not_found", 404)],
      ["access denied without 403", verificationFailure("access_denied", null)],
      [
        "another typed code",
        verificationFailure("access_denied", 403, "GENERATED_FILE_SAVE_FAILED"),
      ],
      ["an untyped error", new Error("access_denied 403")],
    ])("omits the response-bytes observation for %s", async (_case, error) => {
      const { event } = await registrationFailure(
        makeDesktopSandbox("posix_curl", undefined, "200", true),
        error,
      );
      expect(event).not.toHaveProperty(
        "desktop_upload_response_bytes_observed_v1",
      );
    });

    test.each([
      [
        "an unsupported diagnostic version",
        new ConvexError({
          ...verificationFailure("access_denied", 403).data,
          generated_file_verification_diagnostic_version: 2,
        }),
      ],
      [
        "another typed code",
        verificationFailure("access_denied", 403, "GENERATED_FILE_SAVE_FAILED"),
      ],
      ["an untyped error", new Error("access_denied 403")],
    ])("omits the HTTP class for %s", async (_case, error) => {
      const { event } = await registrationFailure(
        makeDesktopSandbox("posix_curl", undefined, "200"),
        error,
      );
      expect(event).not.toHaveProperty("desktop_upload_http_v1");
    });

    test("never logs an unrecognized upload route", async () => {
      const { event } = await registrationFailure(
        makeDesktopSandbox("private-upload-path"),
        verificationFailure("access_denied", 403),
      );
      expect(event).not.toHaveProperty("desktop_upload_exit_route_v1");
      expect(JSON.stringify(event)).not.toContain("private-upload-path");
    });

    test.each([
      [
        "an unsupported diagnostic version",
        new ConvexError({
          ...verificationFailure("access_denied", 403).data,
          generated_file_verification_diagnostic_version: 2,
        }),
      ],
      ["a different storage reason", verificationFailure("not_found", 404)],
      ["access denied without 403", verificationFailure("access_denied", null)],
      [
        "another typed code",
        verificationFailure("access_denied", 403, "GENERATED_FILE_SAVE_FAILED"),
      ],
      ["an untyped error", new Error("access_denied 403")],
      [
        "an untyped object",
        {
          code: "GENERATED_FILE_VERIFICATION_FAILED",
          storage_failure_reason: "access_denied",
          storage_http_status: 403,
        },
      ],
    ])("omits the route for %s", async (_case, error) => {
      const { event } = await registrationFailure(
        makeDesktopSandbox("posix_curl"),
        error,
      );
      expect(event).not.toHaveProperty("desktop_upload_exit_route_v1");
    });

    test.each([
      ["a remote connection", { isDesktop: false }],
      ["an unknown host without native relay", {}],
    ])("never offers an observer to %s", async (_case, connection) => {
      const sandbox = makeDesktopSandbox("posix_curl", connection);
      const { event } = await registrationFailure(
        sandbox,
        verificationFailure("access_denied", 403),
      );
      expect(sandbox.files.uploadToUrl).toHaveBeenCalledWith(
        "/private/project/report.txt",
        "https://s3.example/upload",
        "application/octet-stream",
        12,
      );
      expect(event.sandbox_type).toBe("remote-connection");
      expect(event).not.toHaveProperty("desktop_upload_exit_route_v1");
    });

    test("omits the route for an E2B sandbox", async () => {
      const { event } = await registrationFailure(
        makeSandbox(12, true),
        verificationFailure("access_denied", 403),
      );
      expect(event.sandbox_type).toBe("cloud");
      expect(event).not.toHaveProperty("desktop_upload_exit_route_v1");
    });

    test.each([true, false])(
      "POSIX upload skips the shell fallback only with a Desktop stop receipt (marked=%s)",
      async (marked) => {
        const sandbox = makeDesktopSandbox(null);
        const error = new Error("Desktop stop");
        if (marked) markDesktopStopUnconfirmed(error);
        sandbox.files.uploadToUrl.mockRejectedValueOnce(error);
        const pending = uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "/tmp/report.txt",
        });
        if (marked) await expect(pending).rejects.toBe(error);
        else await expect(pending).resolves.toBeDefined();
        expect(sandbox.files.uploadToUrl).toHaveBeenCalledTimes(1);
        const uploads = sandbox.commands.run.mock.calls.filter(([cmd]) =>
          cmd.includes("curl -fsSL -X PUT"),
        );
        expect(uploads).toHaveLength(marked ? 0 : 1);
        if (!marked) {
          expect(uploads[0][0]).toMatch(/^\/bin\/sh -c /);
          expect(uploads[0][0]).toContain("__HACKERAI_UPLOAD_EXIT_CODE__:");
        }
        expect(mockGenerateS3UploadUrl).toHaveBeenCalledTimes(1);
        expect(mockConvexAction).toHaveBeenCalledTimes(marked ? 0 : 1);
      },
    );

    test("does not keep a route from a native attempt that then failed", async () => {
      const sandbox = makeDesktopSandbox(null);
      sandbox.files.uploadToUrl.mockImplementationOnce((async (
        ...args: unknown[]
      ) => {
        (
          args[4] as (
            value: string,
            httpClass?: string,
            responseBytesObserved?: boolean,
            redirected?: boolean,
          ) => void
        )("posix_curl", "200", true, true);
        throw new Error("native upload failed");
      }) as any);

      const { event } = await registrationFailure(
        sandbox,
        verificationFailure("access_denied", 403),
      );

      // The POSIX fallback carried the transfer and has no route receipt.
      expect(sandbox.commands.run).toHaveBeenCalledWith(
        expect.stringContaining("curl -fsSL -X PUT"),
        expect.anything(),
      );
      expect(event).not.toHaveProperty("desktop_upload_exit_route_v1");
      expect(event).not.toHaveProperty("desktop_upload_http_v1");
      expect(event).not.toHaveProperty(
        "desktop_upload_response_bytes_observed_v1",
      );
      expect(event).not.toHaveProperty("desktop_upload_redirected_v1");
    });

    test("does not carry a route into a later upload", async () => {
      const sandbox = makeDesktopSandbox("windows_cmd_curl");
      await uploadSandboxFileToConvex({
        sandbox: sandbox as any,
        userId: "u1",
        fullPath: "/private/project/first.txt",
      });
      sandbox.files.uploadToUrl.mockImplementation(async () => undefined);

      const { event } = await registrationFailure(
        sandbox,
        verificationFailure("access_denied", 403),
      );

      expect(event).not.toHaveProperty("desktop_upload_exit_route_v1");
    });

    test("ignores an observer called after its upload returned", async () => {
      let late:
        | ((
            value: string,
            httpClass?: string,
            responseBytesObserved?: boolean,
            redirected?: boolean,
          ) => void)
        | undefined;
      const sandbox = makeDesktopSandbox(null);
      sandbox.files.uploadToUrl.mockImplementation((async (
        ...args: unknown[]
      ) => {
        late = args[4] as typeof late;
      }) as any);
      mockConvexAction.mockImplementationOnce(async () => {
        late?.("posix_curl", "200", true, true);
        throw verificationFailure("access_denied", 403);
      });

      await expect(
        uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "u1",
          fullPath: "/private/project/report.txt",
        }),
      ).rejects.toThrow("could not be verified");

      const [event] = saveFailureEvents();
      expect(event).not.toHaveProperty("desktop_upload_exit_route_v1");
      expect(event).not.toHaveProperty("desktop_upload_http_v1");
      expect(event).not.toHaveProperty(
        "desktop_upload_response_bytes_observed_v1",
      );
      expect(event).not.toHaveProperty("desktop_upload_redirected_v1");
    });
  });
});
