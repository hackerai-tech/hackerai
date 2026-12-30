/**
 * @jest-environment node
 */
jest.mock("../utils/sandbox-file-uploader", () => ({
  getSandboxUploadedFileUrl: jest.fn(),
  uploadSandboxFileToConvex: jest.fn(),
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn() },
}));

jest.mock("@/lib/logger", () => ({
  logger: { error: jest.fn() },
}));

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
  FileNotFoundError,
  SandboxNotRunningError,
  SandboxUnreachableError,
  TimeoutError,
} from "@e2b/code-interpreter";
import { createFile } from "../file";
import { uploadSandboxFileToConvex } from "../utils/sandbox-file-uploader";
import { truncateOutput } from "@/lib/token-utils";
import { phLogger } from "@/lib/posthog/server";
import type { ToolContext } from "@/types";

const mockUploadSandboxFileToConvex =
  uploadSandboxFileToConvex as jest.MockedFunction<
    typeof uploadSandboxFileToConvex
  >;
const mockPhEvent = phLogger.event as jest.MockedFunction<
  typeof phLogger.event
>;

let workDir: string;

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), "hackerai-e2b-wire-opt-"));
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  mockUploadSandboxFileToConvex.mockReset();
  mockPhEvent.mockReset();
});

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Builds a structurally valid PNG of roughly `width * height * 3` raw pixels with non-trivial IDAT bytes. */
function makeValidPng(width: number, height: number): Buffer {
  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Deterministic pseudo-random pixels so deflate produces ~256 KiB of real PNG data.
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  let state = 0x12345678;
  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0; // filter none
    for (let x = 1; x < stride; x++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      raw[rowOffset + x] = (state >>> 24) & 0xff;
    }
  }

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 1 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

type WireAccounting = {
  commandTxBytes: number;
  commandRxBytes: number;
  fileReadRxBytes: number;
  fileWriteTxBytes: number;
  fileReadCalls: Array<{ path: string; opts?: Record<string, unknown> }>;
  fileWriteCalls: Array<{
    path: string;
    bytes: number;
    opts?: Record<string, unknown>;
  }>;
  commandUsers: Array<string | undefined>;
  totalBytes: () => number;
};

function makeRealBashE2BSandbox(cwd: string) {
  const wire: WireAccounting = {
    commandTxBytes: 0,
    commandRxBytes: 0,
    fileReadRxBytes: 0,
    fileWriteTxBytes: 0,
    fileReadCalls: [],
    fileWriteCalls: [],
    commandUsers: [],
    totalBytes: () =>
      wire.commandTxBytes +
      wire.commandRxBytes +
      wire.fileReadRxBytes +
      wire.fileWriteTxBytes,
  };

  const run = jest.fn(
    async (
      command: string,
      opts?: { envs?: Record<string, string>; user?: string },
    ) => {
      wire.commandUsers.push(opts?.user);
      wire.commandTxBytes += Buffer.byteLength(command, "utf8");
      if (opts?.envs) {
        wire.commandTxBytes += Buffer.byteLength(
          JSON.stringify(opts.envs),
          "utf8",
        );
      }
      const result = spawnSync("bash", ["-c", command], {
        cwd,
        env: { ...process.env, ...opts?.envs },
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      const stdout = result.stdout ?? "";
      const stderr = result.stderr ?? "";
      wire.commandRxBytes +=
        Buffer.byteLength(stdout, "utf8") + Buffer.byteLength(stderr, "utf8");
      return {
        stdout,
        stderr,
        exitCode: result.status ?? 1,
      };
    },
  );

  const read = jest.fn(async (path: string, opts?: Record<string, unknown>) => {
    wire.fileReadCalls.push({ path, opts });
    const buf = readFileSync(path);
    if (opts?.format === "stream") {
      const chunkSize = 64 * 1024;
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= buf.byteLength) {
            controller.close();
            return;
          }
          const next = buf.subarray(
            offset,
            Math.min(offset + chunkSize, buf.byteLength),
          );
          offset += next.byteLength;
          wire.fileReadRxBytes += next.byteLength;
          controller.enqueue(
            new Uint8Array(next.buffer, next.byteOffset, next.byteLength),
          );
        },
      });
    }
    wire.fileReadRxBytes += buf.byteLength;
    if (opts?.format === "bytes") {
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    return buf.toString("utf8");
  });

  const write = jest.fn(
    async (path: string, content: string, opts?: Record<string, unknown>) => {
      const buf = Buffer.from(content, "utf8");
      wire.fileWriteCalls.push({ path, bytes: buf.byteLength, opts });
      wire.fileWriteTxBytes += buf.byteLength;
      writeFileSync(path, buf);
    },
  );

  const remove = jest.fn(async (path: string) => {
    rmSync(path, { force: true });
  });

  const sandbox = {
    sandboxId: "sbx-real-python",
    commands: { run },
    files: { read, write, remove, list: jest.fn(async () => []) },
  };

  return { sandbox, wire, run, read, write, remove };
}

function makeContext(sandbox: unknown): ToolContext {
  return {
    sandboxManager: {
      getSandbox: jest.fn(async () => ({ sandbox })),
      setSandbox: jest.fn(),
      getSandboxType: jest.fn(),
      getSandboxInfo: jest.fn(() => null),
      getEffectivePreference: jest.fn(() => "e2b"),
      recordHealthFailure: jest.fn(() => false),
      resetHealthFailures: jest.fn(),
      isSandboxUnavailable: jest.fn(() => false),
    },
    writer: { write: jest.fn() } as never,
    userLocation: {} as never,
    todoManager: {} as never,
    userID: "user-1",
    chatId: "chat-1",
    fileAccumulator: {} as never,
    backgroundProcessTracker: {} as never,
    ptySessionManager: { waitForLateSaves: async () => {} } as never,
    mode: "agent",
    modelName: "model-grok-4.6",
    subscription: "pro",
    isE2BSandbox: (() => true) as never,
  };
}

async function runFileTool(
  tool: ReturnType<typeof createFile>,
  input: Record<string, unknown>,
) {
  const execute = (
    tool as unknown as {
      execute: (i: unknown, o: unknown) => Promise<unknown>;
    }
  ).execute;
  return execute(input, { toolCallId: "call-1", messages: [] });
}

describe("Cloud E2B binary image view wire optimization", () => {
  test("reads raw PNG bytes via sandbox.files.read without base64 stdout inflation (-25% wire bytes)", async () => {
    const pngBytes = makeValidPng(320, 260);
    expect(pngBytes.byteLength).toBeGreaterThan(200 * 1024);

    const imgPath = join(workDir, "capture.png");
    writeFileSync(imgPath, pngBytes);

    mockUploadSandboxFileToConvex.mockResolvedValue({
      url: "https://s3.example/capture.png?sig=ok",
      fileId: "file-img-1" as never,
      name: "capture.png",
      mediaType: "image/png",
      sizeBytes: pngBytes.byteLength,
      tokens: 0,
    });

    const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "view",
      path: imgPath,
      brief: "View PNG capture",
    })) as { action?: string; sizeBytes?: number; mediaType?: string };

    expect(result).toMatchObject({
      action: "view",
      mediaType: "image/png",
      sizeBytes: pngBytes.byteLength,
    });
    expect(wire.fileReadCalls).toHaveLength(1);
    expect(wire.fileReadCalls[0].opts).toEqual({
      format: "stream",
      user: "root",
      signal: expect.any(AbortSignal),
    });
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledWith(
      expect.objectContaining({
        content: pngBytes,
        mediaType: "image/png",
      }),
    );

    // Baseline base64-in-JSON stdout size vs new metadata JSON + raw binary bytes
    const base64BaselineRxBytes = Buffer.byteLength(
      JSON.stringify({
        path: imgPath,
        mediaType: "image/png",
        sizeBytes: pngBytes.byteLength,
        kind: "image",
        data: pngBytes.toString("base64"),
      }),
      "utf8",
    );
    const actualRxBytes = wire.commandRxBytes + wire.fileReadRxBytes;
    const savingsRatio = 1 - actualRxBytes / base64BaselineRxBytes;

    expect(wire.commandRxBytes).toBeLessThan(512);
    expect(savingsRatio).toBeGreaterThan(0.245);
    expect(savingsRatio).toBeLessThan(0.255);
  });

  test("resolves relative symlink paths safely and rejects SVG, non-images, and oversized files before files.read", async () => {
    const pngBytes = makeValidPng(4, 4);
    const realDir = join(workDir, "real");
    const linkDir = join(workDir, "nested");
    mkdirSync(realDir, { recursive: true });
    mkdirSync(linkDir, { recursive: true });

    const realPng = join(realDir, "target.png");
    const relLink = "nested/relative-link.png";
    const absLink = join(workDir, relLink);
    writeFileSync(realPng, pngBytes);
    symlinkSync(realPng, absLink);

    mockUploadSandboxFileToConvex.mockResolvedValue({
      url: "https://s3.example/relative-link.png?sig=ok",
      fileId: "file-img-2" as never,
      name: "relative-link.png",
      mediaType: "image/png",
      sizeBytes: pngBytes.byteLength,
      tokens: 0,
    });

    const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const linkResult = await runFileTool(tool, {
      action: "view",
      path: relLink,
      brief: "View relative symlinked PNG",
    });
    expect(linkResult).toMatchObject({
      action: "view",
      mediaType: "image/png",
      sizeBytes: pngBytes.byteLength,
    });
    expect(wire.fileReadCalls[0].path).toBe(
      require("node:fs").realpathSync(realPng),
    );

    // SVG, text, broken symlink, directory, and >10 MiB PNG must fail BEFORE sandbox.files.read.
    const svgPath = join(workDir, "vector.svg");
    const txtPath = join(workDir, "notes.txt");
    const brokenLink = join(workDir, "broken.png");
    const oversizedPng = join(workDir, "oversized.png");
    writeFileSync(svgPath, "<svg xmlns='http://www.w3.org/2000/svg'/>");
    writeFileSync(txtPath, "hello plain text");
    symlinkSync(join(workDir, "does-not-exist.png"), brokenLink);
    writeFileSync(oversizedPng, pngBytes);
    truncateSync(oversizedPng, 10 * 1024 * 1024 + 1);

    for (const [badPath, expectedError] of [
      [svgPath, "SVG files"],
      [txtPath, "Unsupported media type"],
      [brokenLink, "File not found or is not a regular file"],
      [realDir, "File not found or is not a regular file"],
      [oversizedPng, "Image is too large for view"],
    ] as const) {
      const countBefore = wire.fileReadCalls.length;
      const errRes = (await runFileTool(tool, {
        action: "view",
        path: badPath,
        brief: "Reject invalid target",
      })) as { error?: string };
      expect(errRes.error).toContain(expectedError);
      expect(wire.fileReadCalls.length).toBe(countBefore);
    }
  });

  test("aborts and cancels stream mid-flight on TOCTOU growth above 10 MiB without buffering the full response", async () => {
    const pngBytes = makeValidPng(4, 4);
    const imgPath = join(workDir, "toctou.png");
    writeFileSync(imgPath, pngBytes);

    const { sandbox, read } = makeRealBashE2BSandbox(workDir);
    let chunksPulled = 0;
    let streamCancelled = false;
    let signalAborted = false;
    read.mockImplementationOnce(async (_path, opts) => {
      const signal = opts?.signal as AbortSignal | undefined;
      signal?.addEventListener("abort", () => {
        signalAborted = true;
      });
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          // Would emit 20 x 2 MiB (40 MiB) if not cancelled at >10 MiB.
          if (chunksPulled > 20) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(2 * 1024 * 1024));
        },
        cancel() {
          streamCancelled = true;
        },
      });
    });

    const tool = createFile(makeContext(sandbox));
    const oversizeResult = (await runFileTool(tool, {
      action: "view",
      path: imgPath,
      brief: "Detect TOCTOU growth",
    })) as { error?: string };
    expect(oversizeResult.error).toContain("Image is too large for view");
    expect(streamCancelled).toBe(true);
    expect(signalAborted).toBe(true);
    // Stopped immediately on chunk #6 (12 MiB > 10 MiB), well before chunk #20.
    expect(chunksPulled).toBeLessThanOrEqual(7);
    expect(mockUploadSandboxFileToConvex).not.toHaveBeenCalled();
    expect(mockPhEvent).toHaveBeenCalledWith(
      "file_view_image_used",
      expect.objectContaining({
        failure_reason: "file_too_large",
      }),
    );

    mockPhEvent.mockReset();
    const notFound = new Error("file disappeared");
    notFound.name = "NotFoundError";
    read.mockRejectedValueOnce(notFound);

    const missingResult = (await runFileTool(tool, {
      action: "view",
      path: imgPath,
      brief: "Detect TOCTOU unlink",
    })) as { error?: string };
    expect(missingResult.error).toContain("File not found");
    expect(mockPhEvent).toHaveBeenCalledWith(
      "file_view_image_used",
      expect.objectContaining({
        failure_reason: "file_not_found",
      }),
    );
  });

  test("enforces an overall 60s deadline on streaming E2B image reads and classifies timeout", async () => {
    const pngBytes = makeValidPng(4, 4);
    const imgPath = join(workDir, "stalled.png");
    writeFileSync(imgPath, pngBytes);

    jest.useFakeTimers();
    try {
      const { sandbox, read } = makeRealBashE2BSandbox(workDir);
      let aborted = false;
      read.mockImplementationOnce(async (_path, opts) => {
        const signal = opts?.signal as AbortSignal | undefined;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            return new Promise<void>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  const err = signal.reason ?? new Error("aborted");
                  controller.error(err);
                  reject(err);
                },
                { once: true },
              );
            });
          },
        });
      });

      const tool = createFile(makeContext(sandbox));
      const viewPromise = runFileTool(tool, {
        action: "view",
        path: imgPath,
        brief: "View stalled PNG stream",
      });

      await jest.advanceTimersByTimeAsync(60_000);
      const result = (await viewPromise) as { error?: string };
      expect(aborted).toBe(true);
      expect(result.error).toMatch(/timed out/i);
      expect(mockPhEvent).toHaveBeenCalledWith(
        "file_view_image_used",
        expect.objectContaining({
          failure_reason: "sandbox_timeout",
        }),
      );
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("Cloud E2B in-sandbox append wire optimization", () => {
  test("appends to a 1 MiB BOM+CRLF file in-sandbox, cutting wire bytes >95% with exact UI preview parity", async () => {
    const lines: string[] = [];
    for (let i = 1; i <= 18_000; i++) {
      lines.push(
        `entry_${String(i).padStart(5, "0")}=value_${(i * 17).toString(36).padStart(6, "0")}_payload_data_segment`,
      );
    }
    const baseText = ("\uFEFF" + lines.join("\r\n") + "\r\n").slice(
      0,
      980 * 1024,
    );
    const appendInput = "appended_line_1\nappended_line_2\n";
    const expectedAppended = "appended_line_1\r\nappended_line_2\r\n";
    const expectedFullAfter = baseText + expectedAppended;

    const targetPath = join(workDir, "large-bom-crlf.cfg");
    writeFileSync(targetPath, baseText, "utf8");

    const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "append",
      path: targetPath,
      brief: "Append to 1 MiB BOM+CRLF config",
      text: appendInput,
    })) as {
      content: string;
      originalContent: string;
      modifiedContent: string;
    };

    // Exact bytes on disk including leading UTF-8 BOM (0xEF 0xBB 0xBF) & CRLF
    const diskBytes = readFileSync(targetPath);
    expect(diskBytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(diskBytes.toString("utf8")).toBe(expectedFullAfter);

    // Neither full-file read nor full-file write crossed the wire
    expect(wire.fileReadCalls).toHaveLength(0);
    expect(wire.fileWriteCalls).toHaveLength(0);
    expect(wire.commandUsers).toContain("user");

    // Exact parity with reference truncateOutput on the full original & modified text
    expect(result.content).toBe(`File appended: ${targetPath}`);
    expect(result.originalContent).toBe(
      truncateOutput({ content: baseText, mode: "read-file" }),
    );
    expect(result.modifiedContent).toBe(
      truncateOutput({ content: expectedFullAfter, mode: "read-file" }),
    );

    // Wire-byte reduction vs old full read + full rewrite (~1.96 MiB)
    const oldWireBytes =
      Buffer.byteLength(baseText, "utf8") +
      Buffer.byteLength(expectedFullAfter, "utf8");
    const savingsRatio = 1 - wire.totalBytes() / oldWireBytes;
    expect(savingsRatio).toBeGreaterThan(0.95);
  });

  test("stages >16 KiB append payloads via compressed temp file, preserves standalone \\r, and cleans up afterward", async () => {
    const baseText = "existing_line\n".repeat(500);
    const largeAppend =
      "progress\r100%\n" + "extra_chunk_data_line\n".repeat(1200); // > 25 KiB
    const targetPath = join(workDir, "staged-append.log");
    writeFileSync(targetPath, baseText, "utf8");

    const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "append",
      path: targetPath,
      brief: "Append 26 KiB payload with standalone CR",
      text: largeAppend,
    })) as { content: string };

    expect(result.content).toBe(`File appended: ${targetPath}`);
    expect(readFileSync(targetPath, "utf8")).toBe(baseText + largeAppend);
    expect(wire.fileReadCalls).toHaveLength(0);
    expect(wire.fileWriteCalls).toHaveLength(1);
    expect(wire.fileWriteCalls[0].path).toContain(
      "/tmp/hackerai_append_payload_",
    );
    expect(wire.fileWriteCalls[0].opts).toMatchObject({
      user: "user",
      gzip: true,
    });
    expect(existsSync(wire.fileWriteCalls[0].path)).toBe(false);
  });

  test("removes staged temp file even when writeE2BTextFile fails mid-upload without masking the original error", async () => {
    const baseText = "existing_line\n".repeat(500);
    const largeAppend = "chunk\n".repeat(4000);
    const targetPath = join(workDir, "staged-upload-fail.log");
    writeFileSync(targetPath, baseText, "utf8");

    const { sandbox, write, remove } = makeRealBashE2BSandbox(workDir);
    write.mockImplementationOnce(async (path, content) => {
      writeFileSync(path, content, "utf8");
      throw new Error("upload ack timed out");
    });

    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "append",
      path: targetPath,
      brief: "Fail during staging upload",
      text: largeAppend,
    })) as { error?: string };

    expect(result.error).toContain("upload ack timed out");
    expect(remove).toHaveBeenCalledWith(
      expect.stringContaining("/tmp/hackerai_append_payload_"),
    );
    const stagedPath = remove.mock.calls[0][0];
    expect(existsSync(stagedPath)).toBe(false);
    expect(readFileSync(targetPath, "utf8")).toBe(baseText);
  });

  test("fails closed with not_executed when an existing >4 KiB file cannot be read", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return; // Root bypasses chmod 000 on POSIX.
    }
    const baseText = "keep_me_intact\n".repeat(400);
    const targetPath = join(workDir, "unreadable.txt");
    writeFileSync(targetPath, baseText, "utf8");
    chmodSync(targetPath, 0o000);
    try {
      const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
      const tool = createFile(makeContext(sandbox));
      const result = (await runFileTool(tool, {
        action: "append",
        path: targetPath,
        brief: "Attempt unreadable append",
        text: "should_not_write\n",
      })) as { error?: string; executionOutcome?: string };

      expect(result.executionOutcome).toBe("not_executed");
      expect(result.error).toContain("No write was attempted");
      expect(wire.fileWriteCalls).toHaveLength(0);
    } finally {
      chmodSync(targetPath, 0o600);
      expect(readFileSync(targetPath, "utf8")).toBe(baseText);
    }
  });
});

describe("Cloud E2B in-sandbox edit wire optimization", () => {
  test("edits a 1 MiB BOM+CRLF file in-sandbox with literal $, multi-edit, exact UI/model parity, and >94% wire savings", async () => {
    const lines: string[] = [];
    for (let i = 1; i <= 18_000; i++) {
      lines.push(
        `const item_${String(i).padStart(5, "0")} = "payload_${i}_TOKEN_${i % 100 === 0 ? "SHARED" : "UNIQUE"}";`,
      );
    }
    const original = "\uFEFF" + lines.join("\r\n") + "\r\n";
    expect(Buffer.byteLength(original, "utf8")).toBeGreaterThan(800 * 1024);
    expect(Buffer.byteLength(original, "utf8")).toBeLessThan(1024 * 1024);

    const targetPath = join(workDir, "large-edit-bom-crlf.ts");
    writeFileSync(targetPath, original, "utf8");

    const edits = [
      {
        find: 'const item_09000 = "payload_9000_TOKEN_SHARED";',
        replace: 'const item_09000 = "echo $$ $& $\' $`";',
      },
      {
        find: 'const item_17999 = "payload_17999_TOKEN_UNIQUE";\nconst item_18000 = "payload_18000_TOKEN_SHARED";',
        replace:
          'const item_17999 = "updated_tail_1";\nconst item_18000 = "updated_tail_2";',
      },
    ];

    const expectedAfter = original
      .replace(
        'const item_09000 = "payload_9000_TOKEN_SHARED";',
        () => 'const item_09000 = "echo $$ $& $\' $`";',
      )
      .replace(
        'const item_17999 = "payload_17999_TOKEN_UNIQUE";\r\nconst item_18000 = "payload_18000_TOKEN_SHARED";',
        () =>
          'const item_17999 = "updated_tail_1";\r\nconst item_18000 = "updated_tail_2";',
      );

    const expectedNumbered = expectedAfter
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line, index) => `${(index + 1).toString().padStart(6)}|${line}`)
      .join("\n");

    const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Patch middle and tail of 1 MiB BOM+CRLF file",
      edits,
    })) as {
      content: string;
      originalContent: string;
      modifiedContent: string;
    };

    const diskBytes = readFileSync(targetPath);
    expect(diskBytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(diskBytes.toString("utf8")).toBe(expectedAfter);

    expect(wire.fileReadCalls).toHaveLength(0);
    expect(wire.fileWriteCalls).toHaveLength(0);
    expect(wire.commandUsers).toContain("user");

    // Exact byte-for-byte parity on content (with line numbers), and both the
    // middle edit (item_09000) and tail edit (item_18000) appear in UI diffs.
    expect(result.content).toBe(
      truncateOutput({
        content: `Multi-edit completed: 2 edits applied, 2 total replacements made\nLatest content with line numbers:\n${expectedNumbered}`,
        mode: "read-file",
      }),
    );
    expect(result.originalContent).toContain("payload_9000_TOKEN_SHARED");
    expect(result.modifiedContent).toContain("echo $$ $& $' $`");
    expect(result.originalContent).toContain("payload_18000_TOKEN_SHARED");
    expect(result.modifiedContent).toContain("updated_tail_2");

    const oldWireBytes =
      Buffer.byteLength(original, "utf8") +
      Buffer.byteLength(expectedAfter, "utf8");
    const savingsRatio = 1 - wire.totalBytes() / oldWireBytes;
    expect(savingsRatio).toBeGreaterThan(0.93);
  });

  test("preserves atomic validation and leaves disk untouched when any find string is missing", async () => {
    const content = "const alpha = 1;\n".repeat(400);
    const targetPath = join(workDir, "atomic-edit.ts");
    writeFileSync(targetPath, content, "utf8");
    const beforeHash = createHash("sha256").update(content).digest("hex");

    const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const missingWithEmoji = "x".repeat(49) + "😀trailing";
    const result = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Attempt partial edit",
      edits: [
        { find: "const alpha = 1;", replace: "const alpha = 2;", all: true },
        { find: missingWithEmoji, replace: "never" },
      ],
    })) as { error?: string };

    expect(result.error).toContain("Atomic edit failed");
    expect(result.error).toContain(`Edit #2: "${"x".repeat(49)}..."`);
    expect(result.error).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(
      createHash("sha256").update(readFileSync(targetPath)).digest("hex"),
    ).toBe(beforeHash);
    expect(wire.fileReadCalls).toHaveLength(0);
    expect(wire.fileWriteCalls).toHaveLength(0);
  });

  test("avoids sending duplicate modifiedContent on 16 KiB files by deriving it from originalFull", async () => {
    const lines = Array.from(
      { length: 400 },
      (_, i) => `row_${i}: status=pending`,
    );
    const original = lines.join("\n") + "\n"; // ~10 KiB (> 4 KiB, < 48 KiB)
    const targetPath = join(workDir, "medium-edit.txt");
    writeFileSync(targetPath, original, "utf8");

    const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Replace all pending rows",
      edits: [{ find: "status=pending", replace: "status=done", all: true }],
    })) as {
      content: string;
      originalContent: string;
      modifiedContent: string;
    };

    const expectedAfter = original.replaceAll("status=pending", "status=done");
    expect(readFileSync(targetPath, "utf8")).toBe(expectedAfter);
    expect(result.content).toContain("1 edits applied, 400 total replacements");
    expect(result.originalContent).toBe(original);
    expect(result.modifiedContent).toBe(expectedAfter);
    // Only one copy of the file (originalFull) crossed stdout (not 2x).
    expect(wire.commandRxBytes).toBeLessThan(
      Buffer.byteLength(original, "utf8") * 1.15,
    );
    expect(wire.fileReadCalls).toHaveLength(0);
    expect(wire.fileWriteCalls).toHaveLength(0);
  });

  test("handles an edit that grows a medium file past the 48 KiB preview threshold with exact line numbers", async () => {
    const original =
      Array.from({ length: 200 }, (_, i) => `header_${i}`).join("\n") +
      "\nREPLACE_ME\n" +
      Array.from({ length: 200 }, (_, i) => `footer_${i}`).join("\n") +
      "\n";
    const expansion = Array.from(
      { length: 2500 },
      (_, i) => `expanded_line_${String(i).padStart(4, "0")}_payload_segment`,
    ).join("\n");
    const targetPath = join(workDir, "growing-edit.txt");
    writeFileSync(targetPath, original, "utf8");

    const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Expand medium file past 48 KiB",
      edits: [{ find: "REPLACE_ME", replace: expansion }],
    })) as {
      content: string;
      originalContent: string;
      modifiedContent: string;
    };

    const expectedAfter = original.replace("REPLACE_ME", () => expansion);
    const expectedNumbered = expectedAfter
      .split("\n")
      .map((line, index) => `${(index + 1).toString().padStart(6)}|${line}`)
      .join("\n");

    expect(readFileSync(targetPath, "utf8")).toBe(expectedAfter);
    expect(result.originalContent).toBe(
      truncateOutput({ content: original, mode: "read-file" }),
    );
    expect(result.modifiedContent).toBe(
      truncateOutput({ content: expectedAfter, mode: "read-file" }),
    );
    expect(result.content).toBe(
      truncateOutput({
        content: `Multi-edit completed: 1 edits applied, 1 total replacements made\nLatest content with line numbers:\n${expectedNumbered}`,
        mode: "read-file",
      }),
    );
    expect(wire.fileReadCalls).toHaveLength(0);
    // Edit spec > 16 KiB staged via compressed temp file and cleaned up
    expect(wire.fileWriteCalls).toHaveLength(1);
    expect(wire.fileWriteCalls[0].opts).toMatchObject({
      user: "user",
      gzip: true,
    });
    expect(existsSync(wire.fileWriteCalls[0].path)).toBe(false);
  });

  test("enables gzip upload on Cloud E2B file write >= 1 KiB", async () => {
    const payload = "export const entry = 'payload';\n".repeat(100);
    const targetPath = join(workDir, "gzip-write.ts");
    const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));

    const result = await runFileTool(tool, {
      action: "write",
      path: targetPath,
      brief: "Write large TypeScript file",
      text: payload,
    });
    expect(result).toMatchObject({ content: `File written: ${targetPath}` });
    expect(readFileSync(targetPath, "utf8")).toBe(payload);
    expect(wire.fileWriteCalls).toHaveLength(1);
    expect(wire.fileWriteCalls[0].opts).toMatchObject({
      user: "user",
      gzip: true,
      signal: expect.any(AbortSignal),
    });
  });

  test("includes changed middle context in originalContent and modifiedContent when an edit falls between head and tail windows", async () => {
    const lines = Array.from(
      { length: 18_000 },
      (_, i) =>
        `const entry_${String(i + 1).padStart(5, "0")} = "steady_value_${i + 1}_padding";`,
    );
    const original = lines.join("\n") + "\n";
    const targetPath = join(workDir, "middle-only-edit.ts");
    writeFileSync(targetPath, original, "utf8");

    const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Edit strictly in the middle of a large file",
      edits: [
        {
          find: 'const entry_09000 = "steady_value_9000_padding";',
          replace: 'const entry_09000 = "CHANGED_MIDDLE_MARKER";',
        },
      ],
    })) as {
      content: string;
      originalContent: string;
      modifiedContent: string;
    };

    expect(result.originalContent).not.toBe(result.modifiedContent);
    expect(result.originalContent).toContain("steady_value_9000_padding");
    expect(result.modifiedContent).toContain("CHANGED_MIDDLE_MARKER");
    expect(result.modifiedContent).toContain("entry_08999");
    expect(result.modifiedContent).toContain("entry_09001");
    expect(result.originalContent).toContain("entry_00001");
    expect(result.modifiedContent).toContain("entry_18000");
    expect(wire.fileReadCalls).toHaveLength(0);
    expect(wire.fileWriteCalls).toHaveLength(0);
    const oldWireBytes = Buffer.byteLength(original, "utf8") * 2;
    expect(1 - wire.totalBytes() / oldWireBytes).toBeGreaterThan(0.9);
  });

  test("keeps the original file when the edited one does not fit, and shortens it on a later edit", async () => {
    // Emoji and CRLF: a text round trip through the preview could alter these.
    const original = "value = 'old' 😀\r\n".repeat(20_000);
    const targetPath = join(workDir, "full-disk-edit.py");
    writeFileSync(targetPath, original, "utf8");
    chmodSync(targetPath, 0o600);
    // Writing a new file and renaming it would change the file's identity.
    const identity = () => {
      const { ino, uid, mode } = statSync(targetPath);
      return { ino, uid, mode };
    };
    const before = identity();

    const { sandbox, run } = makeRealBashE2BSandbox(workDir);
    const realRun = run.getMockImplementation()!;
    // A file size limit fails the write partway through, as a full disk does.
    run.mockImplementation((command, opts) =>
      realRun(`ulimit -f 512; ${command}`, opts),
    );
    const tool = createFile(makeContext(sandbox));
    const edit = async (replace: string) =>
      (await runFileTool(tool, {
        action: "edit",
        path: targetPath,
        brief: "Rename every value",
        edits: [{ find: "'old'", replace, all: true }],
      })) as { error?: string };

    expect((await edit("'a much longer value'")).error).toBeTruthy();
    expect(readFileSync(targetPath, "utf8")).toBe(original);
    expect(identity()).toEqual(before);

    expect((await edit("1")).error).toBeUndefined();
    expect(readFileSync(targetPath, "utf8")).toBe(
      original.replaceAll("'old'", "1"),
    );
    expect(identity()).toEqual(before);
  });

  test("encodes unpaired UTF-16 surrogates safely before opening target file for write (never truncating file)", async () => {
    const original =
      "const header = 1;\n".repeat(300) +
      'const target = "OLD";\n' +
      "const footer = 2;\n".repeat(100);
    const targetPath = join(workDir, "lone-surrogate-edit.ts");
    writeFileSync(targetPath, original, "utf8");

    const { sandbox } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Replace with unpaired surrogate",
      edits: [
        {
          find: 'const target = "OLD";',
          replace: 'const target = "A\uD800B";',
        },
      ],
    })) as { error?: string; content?: string };

    expect(result.error).toBeUndefined();
    const written = readFileSync(targetPath);
    expect(written.byteLength).toBeGreaterThan(original.length - 10);
    expect(written.toString("utf8")).toContain('const target = "A\uFFFDB";');
  });

  test("combines adjacent valid high-low UTF-16 surrogate pairs formed across separate edits into valid UTF-8", async () => {
    const original =
      "const header = 1;\n".repeat(300) +
      'const pair = "HI_LO";\n' +
      "const footer = 2;\n".repeat(100);
    const targetPath = join(workDir, "combined-surrogate-edit.ts");
    writeFileSync(targetPath, original, "utf8");

    const { sandbox } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Form a valid surrogate pair across two edits",
      edits: [
        { find: "HI_", replace: "\uD83D" },
        { find: "LO", replace: "\uDE00" },
      ],
    })) as { error?: string };

    expect(result.error).toBeUndefined();
    const written = readFileSync(targetPath);
    expect(written.toString("utf8")).toContain('const pair = "😀";');
    // Valid 4-byte UTF-8 encoding of U+1F600 (F0 9F 98 80)
    expect(written.includes(Buffer.from([0xf0, 0x9f, 0x98, 0x80]))).toBe(true);
  });

  test("allocates per-region context for multiple separate middle edits and adds omission marker if regions exceed budget", async () => {
    const lines = Array.from(
      { length: 18_000 },
      (_, i) =>
        `const entry_${String(i + 1).padStart(5, "0")} = "steady_value_${i + 1}_padding";`,
    );
    const original = lines.join("\n") + "\n";
    const targetPath = join(workDir, "multi-middle-edit.ts");
    writeFileSync(targetPath, original, "utf8");

    const { sandbox } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));

    // Two distant middle edits (lines 4,000 and 14,000) must BOTH appear.
    const twoRegionResult = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Two separate middle edits",
      edits: [
        {
          find: 'const entry_04000 = "steady_value_4000_padding";',
          replace: 'const entry_04000 = "REGION_ALPHA_CHANGED";',
        },
        {
          find: 'const entry_14000 = "steady_value_14000_padding";',
          replace: 'const entry_14000 = "REGION_BETA_CHANGED";',
        },
      ],
    })) as { originalContent: string; modifiedContent: string };

    expect(twoRegionResult.modifiedContent).toContain("REGION_ALPHA_CHANGED");
    expect(twoRegionResult.modifiedContent).toContain("REGION_BETA_CHANGED");
    expect(twoRegionResult.originalContent).toContain(
      "steady_value_4000_padding",
    );
    expect(twoRegionResult.originalContent).toContain(
      "steady_value_14000_padding",
    );

    // 30 separate middle edits exceed the 6 KiB context cap -> omission note appears.
    const manyPath = join(workDir, "many-middle-edit.ts");
    writeFileSync(manyPath, original, "utf8");
    const manyEdits = Array.from({ length: 30 }, (_, idx) => {
      const n = 2000 + idx * 400;
      const padded = String(n).padStart(5, "0");
      return {
        find: `const entry_${padded} = "steady_value_${n}_padding";`,
        replace: `const entry_${padded} = "BATCH_${idx}";`,
      };
    });
    const manyResult = (await runFileTool(tool, {
      action: "edit",
      path: manyPath,
      brief: "Many separate middle edits",
      edits: manyEdits,
    })) as { originalContent: string; modifiedContent: string };

    expect(manyResult.modifiedContent).toContain("BATCH_0");
    expect(manyResult.modifiedContent).toContain("additional edited region");
  });

  test("handles sequential UTF-16 surrogate pair formation and subsequent emoji replacement identically to JS", async () => {
    const original =
      "const header = 1;\n".repeat(300) +
      'const sample = "HI_LO 😀";\n' +
      "const footer = 2;\n".repeat(100);
    const targetPath = join(workDir, "surrogate-seq-edit.ts");
    writeFileSync(targetPath, original, "utf8");

    const { sandbox } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Form surrogate pair then replace first emoji",
      edits: [
        { find: "HI_", replace: "\uD83D" },
        { find: "LO", replace: "\uDE00" },
        { find: "😀", replace: "X" },
      ],
    })) as { error?: string; modifiedContent?: string };

    expect(result.error).toBeUndefined();
    const written = readFileSync(targetPath, "utf8");
    // JS string semantics: HI_ -> \uD83D, LO -> \uDE00 forms 😀 before the original 😀,
    // so replacing the first 😀 produces "X 😀" (not "😀 X").
    expect(written).toContain('const sample = "X 😀";');
  });

  test("preserves multiple distinct edited regions in a 100 KiB single-line file without quadratic matching", async () => {
    const pad = (len: number, ch: string) => ch.repeat(len);
    const original =
      pad(24_000, "a") +
      "TOKEN_ONE" +
      pad(12_000, "b") +
      "TOKEN_TWO" +
      pad(12_000, "c") +
      "TOKEN_THREE" +
      pad(52_000, "d");
    const targetPath = join(workDir, "single-line-multi-edit.txt");
    writeFileSync(targetPath, original, "utf8");

    const { sandbox } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Edit three separate positions in a single-line file",
      edits: [
        { find: "TOKEN_ONE", replace: "EDITED_111" },
        { find: "TOKEN_TWO", replace: "EDITED_222" },
        { find: "TOKEN_THREE", replace: "EDITED_333" },
      ],
    })) as { originalContent: string; modifiedContent: string };

    expect(result.modifiedContent).toContain("EDITED_111");
    expect(result.modifiedContent).toContain("EDITED_222");
    expect(result.modifiedContent).toContain("EDITED_333");
    expect(result.originalContent).toContain("TOKEN_ONE");
    expect(result.originalContent).toContain("TOKEN_TWO");
    expect(result.originalContent).toContain("TOKEN_THREE");
  });

  test("centers each hunk budget on the changed text for long-line middle edits", async () => {
    const longLine1 = `${"p".repeat(4000)}MID_ALPHA_OLD${"q".repeat(4000)}\n`;
    const longLine2 = `${"r".repeat(4000)}MID_BETA_OLD${"s".repeat(4000)}\n`;
    const original =
      `${"h".repeat(14_000)}\n` +
      longLine1 +
      `${"m".repeat(4000)}\n` +
      longLine2 +
      `${"t".repeat(40_000)}\n`;
    const targetPath = join(workDir, "long-line-hunks.txt");
    writeFileSync(targetPath, original, "utf8");

    const { sandbox } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Change center of two 8 KiB lines",
      edits: [
        { find: "MID_ALPHA_OLD", replace: "MID_ALPHA_NEW" },
        { find: "MID_BETA_OLD", replace: "MID_BETA_NEW" },
      ],
    })) as { originalContent: string; modifiedContent: string };

    expect(result.originalContent).toContain("MID_ALPHA_OLD");
    expect(result.modifiedContent).toContain("MID_ALPHA_NEW");
    expect(result.originalContent).toContain("MID_BETA_OLD");
    expect(result.modifiedContent).toContain("MID_BETA_NEW");
  });

  test("edits a 320 KiB repeated-line file in linear time without quadratic difflib blowup", async () => {
    const repeated = "const same = 1234567890;\n".repeat(13_000);
    const original =
      repeated.slice(0, 160_000) +
      "const unique_target = 'OLD';\n" +
      repeated.slice(160_000);
    const targetPath = join(workDir, "repeated-lines-320k.ts");
    writeFileSync(targetPath, original, "utf8");

    const { sandbox } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const startedAt = Date.now();
    const result = (await runFileTool(tool, {
      action: "edit",
      path: targetPath,
      brief: "Single edit inside 320 KiB of repeated lines",
      edits: [
        {
          find: "const unique_target = 'OLD';",
          replace: "const unique_target = 'NEW';",
        },
      ],
    })) as { originalContent: string; modifiedContent: string };
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(5000);
    expect(result.modifiedContent).toContain("const unique_target = 'NEW';");
    expect(readFileSync(targetPath, "utf8")).toContain(
      "const unique_target = 'NEW';",
    );
  });

  test("append atomically creates missing E2B files and preserves concurrent creation without clobbering", async () => {
    const newPath = join(workDir, "newly-created.txt");
    const { sandbox } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));

    // Fresh missing file is created via O_CREAT|O_EXCL in-sandbox.
    const created = (await runFileTool(tool, {
      action: "append",
      path: newPath,
      brief: "Create missing file via append",
      text: "first line\n",
    })) as { content?: string; error?: string };
    expect(created.error).toBeUndefined();
    expect(readFileSync(newPath, "utf8")).toBe("first line\n");

    // Simulate concurrent creation between probe (missing) and append execution:
    // wrap sandbox.commands.run so the second command (append script) sees a
    // file created by another writer right after the probe returned missing.
    const racedPath = join(workDir, "raced-append.txt");
    const realRun = sandbox.commands.run.bind(sandbox.commands);
    let commandCall = 0;
    sandbox.commands.run = async (cmd: string, opts?: any) => {
      commandCall += 1;
      const res = await realRun(cmd, opts);
      if (commandCall === 1) {
        writeFileSync(racedPath, "concurrent writer\n", "utf8");
      }
      return res;
    };

    const raced = (await runFileTool(tool, {
      action: "append",
      path: racedPath,
      brief: "Append while another writer creates the file",
      text: "our appended line\n",
    })) as {
      content?: string;
      originalContent?: string;
      modifiedContent?: string;
    };
    expect(raced.content).toBe(`File appended: ${racedPath}`);
    expect(readFileSync(racedPath, "utf8")).toBe(
      "concurrent writer\nour appended line\n",
    );
    expect(raced.originalContent).toContain("concurrent writer");
    expect(raced.modifiedContent).toContain("our appended line");
  });

  test("rejects non-ENOENT read errors on fallback append after a missing probe without overwriting", async () => {
    const write = jest.fn(async () => undefined);
    const read = jest.fn(async () => {
      const err = new Error(
        "EACCES: permission denied",
      ) as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    });
    const localLikeSandbox = {
      sandboxKind: "centrifugo" as const,
      isWindows: () => false,
      getConnectionId: () => "conn-local-1",
      getConnectionInfo: () => ({}),
      commands: {
        run: jest.fn(async () => ({
          stdout: JSON.stringify({
            kind: "missing",
            path: "/tmp/protected.txt",
          }),
          stderr: "",
          exitCode: 0,
        })),
      },
      files: { read, write },
    };
    const tool = createFile(makeContext(localLikeSandbox as any));
    const result = (await runFileTool(tool, {
      action: "append",
      path: "/tmp/protected.txt",
      brief: "Append to file whose read fails with EACCES",
      text: "should not overwrite\n",
    })) as { error?: string; executionOutcome?: string };

    expect(result.error).toContain("could not be read");
    expect(result.executionOutcome).toBe("not_executed");
    expect(write).not.toHaveBeenCalled();
  });

  test("uses native E2B files.getInfo for small file edits without spawning python FILE_STATE_SCRIPT", async () => {
    const filePath = join(workDir, "small-getinfo.txt");
    writeFileSync(filePath, "alpha\nbeta\ngamma\n", "utf8");

    const { sandbox } = makeRealBashE2BSandbox(workDir);
    const runSpy = jest.spyOn(sandbox.commands, "run");
    const getInfo = jest.fn(async () => ({
      name: "small-getinfo.txt",
      type: "file" as const,
      path: filePath,
      size: Buffer.byteLength("alpha\nbeta\ngamma\n", "utf8"),
      mode: 0o644,
      permissions: "-rw-r--r--",
      owner: "user",
      group: "user",
    }));
    (sandbox.files as Record<string, unknown>).getInfo = getInfo;

    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "edit",
      path: filePath,
      brief: "Replace beta with delta",
      edits: [{ find: "beta", replace: "delta" }],
    })) as { content?: string };

    expect(result.content).toContain("Multi-edit completed");
    expect(getInfo).toHaveBeenCalledTimes(1);
    expect(getInfo).toHaveBeenCalledWith(filePath, {
      user: "user",
      requestTimeoutMs: 30_000,
    });
    // Small edit uses files.getInfo + files.read + files.write with 0 subprocess forks.
    expect(runSpy).not.toHaveBeenCalled();
    expect(readFileSync(filePath, "utf8")).toBe("alpha\ndelta\ngamma\n");
  });

  test("edits the target of a symlink instead of reporting it as not a file", async () => {
    const targetPath = join(workDir, "symlink-target.txt");
    const linkPath = join(workDir, "symlink.txt");
    writeFileSync(targetPath, "hello world\n", "utf8");
    symlinkSync(targetPath, linkPath);

    const { sandbox, run } = makeRealBashE2BSandbox(workDir);
    (sandbox.files as Record<string, unknown>).getInfo = jest.fn(async () => ({
      name: "symlink.txt",
      type: "symlink" as const,
      path: linkPath,
      size: Buffer.byteLength(targetPath, "utf8"),
      mode: 0o777,
      permissions: "lrwxrwxrwx",
      owner: "user",
      group: "user",
      symlinkTarget: targetPath,
    }));

    const result = (await runFileTool(createFile(makeContext(sandbox)), {
      action: "edit",
      path: linkPath,
      brief: "Edit through symlink",
      edits: [{ find: "hello", replace: "hi" }],
    })) as { content?: string };

    expect(result.content).toContain("Multi-edit completed");
    // The link's own size is not the file's size, so the script resolves it.
    expect(run).toHaveBeenCalledTimes(1);
    expect(readFileSync(targetPath, "utf8")).toBe("hi world\n");
  });

  test("reports a missing file when E2B says the path does not exist", async () => {
    const { sandbox, run } = makeRealBashE2BSandbox(workDir);
    (sandbox.files as Record<string, unknown>).getInfo = jest.fn(async () => {
      throw new FileNotFoundError("path not found: /tmp/none.txt");
    });

    const result = (await runFileTool(createFile(makeContext(sandbox)), {
      action: "edit",
      path: "/tmp/none.txt",
      brief: "Edit a missing file",
      edits: [{ find: "a", replace: "b" }],
    })) as { error?: string };

    expect(result.error).toContain("does not exist");
    expect(run).not.toHaveBeenCalled();
  });

  test.each([
    {
      state: "stopped",
      error: new SandboxNotRunningError("The sandbox was not found"),
      message: "Sandbox has expired.",
    },
    {
      state: "hung",
      error: new TimeoutError("[canceled] This operation was aborted"),
      message: "Sandbox operation timed out.",
    },
    {
      state: "unreachable",
      error: new SandboxUnreachableError("The sandbox could not be reached", {
        cause: new Error("read ECONNRESET"),
      }),
      message: "Sandbox could not be reached.",
    },
  ])(
    "reports a $state sandbox instead of a missing file, after one attempt",
    async ({ error, message }) => {
      const { sandbox, run, write } = makeRealBashE2BSandbox(workDir);
      (sandbox.files as Record<string, unknown>).getInfo = jest.fn(async () => {
        throw error;
      });

      const result = (await runFileTool(createFile(makeContext(sandbox)), {
        action: "edit",
        path: "/tmp/report.md",
        brief: "Edit in an unavailable sandbox",
        edits: [{ find: "a", replace: "b" }],
      })) as { error?: string };

      expect(result.error).toContain(message);
      expect(result.error).not.toContain("does not exist");
      // The script fallback would wait through its own 30 seconds.
      expect(run).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    },
  );

  it("caps file(action=read) wire transfer at 128 KiB and guards truncated leading-whitespace files", async () => {
    const largePath = join(workDir, "large-log.txt");
    const lines = Array.from(
      { length: 4_000 },
      (_, idx) => `line-${idx + 1}: ${"x".repeat(90)}`,
    );
    writeFileSync(largePath, lines.join("\n"), "utf8"); // ~400 KiB

    const { sandbox, run } = makeRealBashE2BSandbox(workDir);
    const result = (await runFileTool(createFile(makeContext(sandbox)), {
      action: "read",
      path: largePath,
      brief: "Read large log file",
    })) as { content?: string; originalContent?: string; error?: string };

    expect(result.error).toBeUndefined();
    expect(result.content).toContain("line-1:");
    expect(result.content).toContain("of 4000. To continue, read range [");
    expect(result.originalContent).toBeUndefined();
    const stdout = (await run.mock.results[0].value).stdout as string;
    expect(Buffer.byteLength(stdout, "utf8")).toBeLessThan(145 * 1024);

    // Leading 140 KiB of spaces followed by real text must NOT be misreported as empty.
    const paddedPath = join(workDir, "padded.txt");
    writeFileSync(
      paddedPath,
      `${" ".repeat(140 * 1024)}\nactual payload\n`,
      "utf8",
    );
    const paddedResult = (await runFileTool(createFile(makeContext(sandbox)), {
      action: "read",
      path: paddedPath,
      brief: "Read leading-whitespace file",
    })) as { content?: string; error?: string };
    expect(paddedResult.error).toBeUndefined();
    expect(paddedResult.content).toContain("Showing only the start of line 1");
  });
});
