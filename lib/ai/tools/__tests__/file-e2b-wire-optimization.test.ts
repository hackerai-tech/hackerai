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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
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
    ptySessionManager: {} as never,
    mode: "agent",
    modelName: "model-kimi-k3",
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
      format: "bytes",
      user: "root",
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

    // SVG, text, broken symlink, and directory must fail BEFORE sandbox.files.read.
    const svgPath = join(workDir, "vector.svg");
    const txtPath = join(workDir, "notes.txt");
    const brokenLink = join(workDir, "broken.png");
    writeFileSync(svgPath, "<svg xmlns='http://www.w3.org/2000/svg'/>");
    writeFileSync(txtPath, "hello plain text");
    symlinkSync(join(workDir, "does-not-exist.png"), brokenLink);

    for (const [badPath, expectedError] of [
      [svgPath, "SVG files"],
      [txtPath, "Unsupported media type"],
      [brokenLink, "File not found or is not a regular file"],
      [realDir, "File not found or is not a regular file"],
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

  test("rejects TOCTOU growth above 10 MiB and NotFoundError during binary read cleanly", async () => {
    const pngBytes = makeValidPng(4, 4);
    const imgPath = join(workDir, "toctou.png");
    writeFileSync(imgPath, pngBytes);

    const { sandbox, read } = makeRealBashE2BSandbox(workDir);
    read.mockResolvedValueOnce(new Uint8Array(10 * 1024 * 1024 + 1));

    const tool = createFile(makeContext(sandbox));
    const oversizeResult = (await runFileTool(tool, {
      action: "view",
      path: imgPath,
      brief: "Detect TOCTOU growth",
    })) as { error?: string };
    expect(oversizeResult.error).toContain("Image is too large for view");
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

  test("stages >16 KiB append payloads via compressed temp file and cleans up afterward", async () => {
    const baseText = "existing_line\n".repeat(500);
    const largeAppend = "extra_chunk_data_line\n".repeat(1200); // > 25 KiB
    const targetPath = join(workDir, "staged-append.log");
    writeFileSync(targetPath, baseText, "utf8");

    const { sandbox, wire } = makeRealBashE2BSandbox(workDir);
    const tool = createFile(makeContext(sandbox));
    const result = (await runFileTool(tool, {
      action: "append",
      path: targetPath,
      brief: "Append 26 KiB payload",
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

    // Exact byte-for-byte parity on content (with line numbers), originalContent, and modifiedContent
    expect(result.content).toBe(
      truncateOutput({
        content: `Multi-edit completed: 2 edits applied, 2 total replacements made\nLatest content with line numbers:\n${expectedNumbered}`,
        mode: "read-file",
      }),
    );
    expect(result.originalContent).toBe(
      truncateOutput({ content: original, mode: "read-file" }),
    );
    expect(result.modifiedContent).toBe(
      truncateOutput({ content: expectedAfter, mode: "read-file" }),
    );

    const oldWireBytes =
      Buffer.byteLength(original, "utf8") +
      Buffer.byteLength(expectedAfter, "utf8");
    const savingsRatio = 1 - wire.totalBytes() / oldWireBytes;
    expect(savingsRatio).toBeGreaterThan(0.94);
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
});
