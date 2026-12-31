/**
 * @jest-environment node
 */

jest.mock("@/convex/s3Utils", () => ({
  generateS3UploadUrl: jest.fn(),
}));

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: jest.fn(),
}));

jest.mock("@/lib/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import http from "node:http";
import type { AddressInfo } from "node:net";
import { generateS3UploadUrl } from "@/convex/s3Utils";
import { getConvexClient } from "@/lib/db/convex-client";
import { uploadSandboxFileToConvex } from "../sandbox-file-uploader";
import { markE2BSandboxRequiresWorkerFileRelay } from "../sandbox-types";
import { uploadSandboxFiles } from "@/lib/utils/sandbox-file-utils";

describe("Worker-side file relay for Offline and Restricted isolated Cloud sandboxes (HAC-361)", () => {
  const originalFetch = global.fetch;
  const originalConvexUrl = process.env.NEXT_PUBLIC_CONVEX_URL;
  const originalServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NEXT_PUBLIC_CONVEX_URL = "https://convex.example.test";
    process.env.CONVEX_SERVICE_ROLE_KEY = "test-service-key";
  });

  afterAll(() => {
    global.fetch = originalFetch;
    process.env.NEXT_PUBLIC_CONVEX_URL = originalConvexUrl;
    process.env.CONVEX_SERVICE_ROLE_KEY = originalServiceKey;
  });

  test("uploads generated files from an Offline/Restricted E2B sandbox via sandbox.files.read + worker PUT without in-VM curl", async () => {
    const payload = new TextEncoder().encode("offline report ok\n");
    const commandsRun = jest.fn(async (cmd: string) => {
      if (cmd.includes("stat")) {
        return {
          stdout: `${payload.byteLength}\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      throw new Error(`Unexpected in-VM command: ${cmd}`);
    });
    const filesRead = jest.fn(async () => payload);
    const sandbox = {
      sandboxId: "sbx-offline-upload",
      commands: { run: commandsRun },
      files: { read: filesRead, write: jest.fn() },
    } as any;
    markE2BSandboxRequiresWorkerFileRelay(sandbox, true);

    (generateS3UploadUrl as jest.Mock).mockResolvedValueOnce({
      uploadUrl:
        "https://s3.example.test/generated/report.txt?X-Amz-Signature=abc",
      s3Key: "generated/report.txt",
      storageLocation: { region: "us-east-1", bucket: "test-bucket" },
    });
    const putBodies: Uint8Array[] = [];
    global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      expect(init?.method).toBe("PUT");
      putBodies.push(init?.body as Uint8Array);
      return { ok: true, status: 200 } as Response;
    }) as unknown as typeof fetch;

    (getConvexClient as jest.Mock).mockReturnValue({
      action: jest.fn(async () => ({
        url: "https://files.example.test/report.txt",
        fileId: "file_123",
        tokens: 10,
      })),
    });

    const uploaded = await uploadSandboxFileToConvex({
      sandbox,
      userId: "user-offline-1",
      fullPath: "/home/user/report.txt",
      mediaType: "text/plain",
    });

    expect(filesRead).toHaveBeenCalledWith(
      "/home/user/report.txt",
      expect.objectContaining({ format: "stream" }),
    );
    expect(putBodies).toHaveLength(1);
    expect(new TextDecoder().decode(putBodies[0])).toBe("offline report ok\n");
    // Ensure curl was NEVER invoked inside the offline sandbox.
    expect(
      commandsRun.mock.calls.some(([cmd]) => String(cmd).includes("curl")),
    ).toBe(false);
    expect(uploaded).toMatchObject({
      fileId: "file_123",
      name: "report.txt",
      sizeBytes: payload.byteLength,
    });
  });

  test("streams large generated files via format: stream with duplex: half and Content-Length without buffering twice", async () => {
    const chunkA = new TextEncoder().encode("chunk-one-");
    const chunkB = new TextEncoder().encode("chunk-two-ok");
    const totalLength = chunkA.byteLength + chunkB.byteLength;
    const sourceStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunkA);
        controller.enqueue(chunkB);
        controller.close();
      },
    });
    const commandsRun = jest.fn(async (cmd: string) => {
      if (cmd.includes("stat")) {
        return { stdout: `${totalLength}\n`, stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });
    const filesRead = jest.fn(async () => sourceStream);
    const sandbox = {
      sandboxId: "sbx-offline-large-stream",
      commands: { run: commandsRun },
      files: { read: filesRead, write: jest.fn() },
    } as any;
    markE2BSandboxRequiresWorkerFileRelay(sandbox, true);

    (generateS3UploadUrl as jest.Mock).mockResolvedValueOnce({
      uploadUrl:
        "https://s3.example.test/generated/large.bin?X-Amz-Signature=1",
      s3Key: "generated/large.bin",
      storageLocation: { region: "us-east-1", bucket: "test-bucket" },
    });

    let seenDuplex: unknown;
    let seenContentLength: string | null = null;
    let collected = "";
    global.fetch = jest.fn(
      async (_url: unknown, init?: RequestInit & { duplex?: string }) => {
        seenDuplex = init?.duplex;
        seenContentLength = new Headers(init?.headers).get("content-length");
        const stream = init?.body as ReadableStream<Uint8Array>;
        expect(typeof stream?.getReader).toBe("function");
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          collected += decoder.decode(value, { stream: true });
        }
        return { ok: true, status: 200 } as Response;
      },
    ) as unknown as typeof fetch;

    (getConvexClient as jest.Mock).mockReturnValue({
      action: jest.fn(async () => ({
        url: "https://files.example.test/large.bin",
        fileId: "file_large",
        tokens: 0,
      })),
    });

    const uploaded = await uploadSandboxFileToConvex({
      sandbox,
      userId: "user-offline-stream",
      fullPath: "/home/user/large.bin",
      mediaType: "application/octet-stream",
    });

    expect(filesRead).toHaveBeenCalledWith(
      "/home/user/large.bin",
      expect.objectContaining({ format: "stream" }),
    );
    expect(seenDuplex).toBe("half");
    expect(seenContentLength).toBe(String(totalLength));
    expect(collected).toBe("chunk-one-chunk-two-ok");
    expect(uploaded.fileId).toBe("file_large");
  });

  test("stages input URL attachments into an Offline/Restricted E2B sandbox via worker fetch + sandbox.files.write without in-VM curl", async () => {
    const attachmentBytes = new TextEncoder().encode("attached-secret-notes");
    const written: Array<{ path: string; bytes: Uint8Array }> = [];
    const commandsRun = jest.fn(async (cmd: string) => {
      if (cmd.includes("curl")) {
        throw new Error("curl must not run inside an offline sandbox");
      }
      return { stdout: "ok\n", stderr: "", exitCode: 0 };
    });
    const sandbox = {
      sandboxId: "sbx-offline-attach",
      commands: { run: commandsRun },
      files: {
        read: jest.fn(),
        write: jest.fn(async (targetPath: string, data: ArrayBuffer) => {
          written.push({ path: targetPath, bytes: new Uint8Array(data) });
          return { path: targetPath };
        }),
      },
    } as any;
    markE2BSandboxRequiresWorkerFileRelay(sandbox, true);

    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () =>
        attachmentBytes.buffer.slice(
          attachmentBytes.byteOffset,
          attachmentBytes.byteOffset + attachmentBytes.byteLength,
        ),
    })) as unknown as typeof fetch;

    const result = await uploadSandboxFiles(
      [
        {
          kind: "url",
          url: "https://s3.example.test/uploads/notes.txt?X-Amz-Signature=xyz",
          localPath: "/home/user/uploads/notes.txt",
        },
      ],
      async () => sandbox,
    );

    expect(result.failedCount).toBe(0);
    expect(written).toHaveLength(1);
    expect(written[0].path).toBe("/home/user/uploads/notes.txt");
    expect(new TextDecoder().decode(written[0].bytes)).toBe(
      "attached-secret-notes",
    );
    expect(
      commandsRun.mock.calls.some(([cmd]) => String(cmd).includes("curl")),
    ).toBe(false);
  });

  test("rejects redirects to internal addresses during worker attachment relay", async () => {
    const sandbox = {
      sandboxId: "sbx-offline-ssrf",
      commands: {
        run: jest.fn(async () => ({ stdout: "ok\n", stderr: "", exitCode: 0 })),
      },
      files: { read: jest.fn(), write: jest.fn() },
    } as any;
    markE2BSandboxRequiresWorkerFileRelay(sandbox, true);

    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 302,
      headers: new Headers({
        location: "http://169.254.169.254/latest/meta-data",
      }),
      body: { cancel: jest.fn(async () => {}) },
    })) as unknown as typeof fetch;

    const result = await uploadSandboxFiles(
      [
        {
          kind: "url",
          url: "https://s3.example.test/uploads/redirect.txt?X-Amz-Signature=xyz",
          localPath: "/home/user/uploads/redirect.txt",
        },
      ],
      async () => sandbox,
    );

    expect(result.failedCount).toBe(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(sandbox.files.write).not.toHaveBeenCalled();
  });

  test("streams response.body directly to sandbox.files.write and forwards abort signal", async () => {
    const chunks = [new TextEncoder().encode("streamed-offline-body")];
    const bodyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    let receivedPayload: unknown;
    let receivedOpts: Record<string, unknown> | undefined;
    const sandbox = {
      sandboxId: "sbx-offline-stream",
      commands: {
        run: jest.fn(async (_cmd: string, opts?: { background?: boolean }) =>
          opts?.background
            ? {
                wait: async () => ({ stdout: "ok\n", stderr: "", exitCode: 0 }),
                kill: async () => {},
                disconnect: async () => {},
              }
            : { stdout: "ok\n", stderr: "", exitCode: 0 },
        ),
      },
      files: {
        read: jest.fn(),
        write: jest.fn(
          async (
            _path: string,
            data: unknown,
            opts?: Record<string, unknown>,
          ) => {
            receivedPayload = data;
            receivedOpts = opts;
            return { path: _path };
          },
        ),
      },
    } as any;
    markE2BSandboxRequiresWorkerFileRelay(sandbox, true);

    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: bodyStream,
    })) as unknown as typeof fetch;

    const controller = new AbortController();
    const result = await uploadSandboxFiles(
      [
        {
          kind: "url",
          url: "https://s3.example.test/uploads/large.bin?X-Amz-Signature=sig",
          localPath: "/home/user/uploads/large.bin",
        },
      ],
      async () => sandbox,
      { signal: controller.signal },
    );

    expect(result.failedCount).toBe(0);
    expect(receivedPayload).toBe(bodyStream);
    expect(receivedOpts?.signal).toBeInstanceOf(AbortSignal);
  });

  test("fails fast on a growing file during streaming worker relay and retries from a private snapshot over real HTTP", async () => {
    const receivedBodies: Buffer[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        receivedBodies.push(Buffer.concat(chunks));
        res.statusCode = 200;
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const uploadUrl = `http://127.0.0.1:${port}/put-object`;

    const initialPayload = "initial-16-bytes";
    const finalSnapshotPayload =
      "initial-16-bytes-plus-more-scan-output-lines\n";
    let statCalls = 0;
    let snapshotCleanedUp = false;
    const snapshotDir = "/tmp/hackerai-upload-snapshot.abcdef1234567890";
    const snapshotPath = `${snapshotDir}/scan.log`;

    const commandsRun = jest.fn(async (cmd: string) => {
      if (cmd.includes("stat")) {
        statCalls += 1;
        // First stat sees the smaller initial size; subsequent stats see the
        // grown file and then settle so waitForSettledFileSize finishes quickly.
        const size =
          statCalls === 1 ? initialPayload.length : finalSnapshotPayload.length;
        return { stdout: `${size}\n`, stderr: "", exitCode: 0 };
      }
      if (cmd.includes("hackerai-upload-snapshot.")) {
        if (!cmd.includes("mkdir") && cmd.includes("rm -rf")) {
          snapshotCleanedUp = true;
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        const dirMatch = cmd.match(/(hackerai-upload-snapshot\.[a-f0-9]+)/);
        const dirName = dirMatch?.[1] ?? "hackerai-upload-snapshot.abcdef";
        return {
          stdout: `__HACKERAI_UPLOAD_SNAPSHOT__:${finalSnapshotPayload.length} /tmp/${dirName}\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const filesRead = jest.fn(async (path: string) => {
      if (path.includes("hackerai-upload-snapshot.")) {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(finalSnapshotPayload));
            controller.close();
          },
        });
      }
      // First read: file grew past the 16-byte signed Content-Length while streaming.
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("initial-16-b"));
          controller.enqueue(
            new TextEncoder().encode("ytes-and-extra-growing-bytes-past-limit"),
          );
          controller.close();
        },
      });
    });

    const sandbox = {
      sandboxId: "sbx-offline-growing",
      commands: { run: commandsRun },
      files: { read: filesRead, write: jest.fn() },
    } as any;
    markE2BSandboxRequiresWorkerFileRelay(sandbox, true);

    (generateS3UploadUrl as jest.Mock)
      .mockResolvedValueOnce({
        uploadUrl,
        s3Key: "generated/scan-1.log",
        storageLocation: { region: "us-east-1", bucket: "test-bucket" },
      })
      .mockResolvedValueOnce({
        uploadUrl,
        s3Key: "generated/scan-2.log",
        storageLocation: { region: "us-east-1", bucket: "test-bucket" },
      });

    (getConvexClient as jest.Mock).mockReturnValue({
      action: jest.fn(async () => ({
        url: "https://files.example.test/scan.log",
        fileId: "file_growing_ok",
        tokens: 5,
      })),
    });

    global.fetch = originalFetch;
    const startedAt = Date.now();
    try {
      const uploaded = await uploadSandboxFileToConvex({
        sandbox,
        userId: "user-offline-growing",
        fullPath: "/home/user/scan.log",
        mediaType: "text/plain",
      });

      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(uploaded).toMatchObject({
        fileId: "file_growing_ok",
        name: "scan.log",
        sizeBytes: finalSnapshotPayload.length,
      });
      expect(filesRead).toHaveBeenCalledTimes(2);
      expect(filesRead.mock.calls[1][0]).toContain("hackerai-upload-snapshot.");
      expect(receivedBodies.at(-1)?.toString("utf8")).toBe(
        finalSnapshotPayload,
      );
      expect(snapshotCleanedUp).toBe(true);
      expect(snapshotPath).toContain("scan.log");
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("fails fast on a shrinking file during streaming worker relay and retries from a private snapshot over real HTTP", async () => {
    const receivedBodies: Buffer[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        receivedBodies.push(Buffer.concat(chunks));
        res.statusCode = 200;
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const uploadUrl = `http://127.0.0.1:${port}/put-shrink`;

    const shrunkPayload = "short-final\n";
    let statCalls = 0;

    const commandsRun = jest.fn(async (cmd: string) => {
      if (cmd.includes("stat")) {
        statCalls += 1;
        return {
          stdout: `${statCalls === 1 ? 64 : shrunkPayload.length}\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      if (cmd.includes("hackerai-upload-snapshot.")) {
        if (!cmd.includes("mkdir") && cmd.includes("rm -rf")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        const dirMatch = cmd.match(/(hackerai-upload-snapshot\.[a-f0-9]+)/);
        const dirName = dirMatch?.[1] ?? "hackerai-upload-snapshot.abcdef";
        return {
          stdout: `__HACKERAI_UPLOAD_SNAPSHOT__:${shrunkPayload.length} /tmp/${dirName}\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const filesRead = jest.fn(async (path: string) => {
      const text = path.includes("hackerai-upload-snapshot.")
        ? shrunkPayload
        : "short-body";
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
    });

    const sandbox = {
      sandboxId: "sbx-offline-shrinking",
      commands: { run: commandsRun },
      files: { read: filesRead, write: jest.fn() },
    } as any;
    markE2BSandboxRequiresWorkerFileRelay(sandbox, true);

    (generateS3UploadUrl as jest.Mock)
      .mockResolvedValueOnce({
        uploadUrl,
        s3Key: "generated/shrink-1.log",
        storageLocation: { region: "us-east-1", bucket: "test-bucket" },
      })
      .mockResolvedValueOnce({
        uploadUrl,
        s3Key: "generated/shrink-2.log",
        storageLocation: { region: "us-east-1", bucket: "test-bucket" },
      });

    (getConvexClient as jest.Mock).mockReturnValue({
      action: jest.fn(async () => ({
        url: "https://files.example.test/shrink.log",
        fileId: "file_shrinking_ok",
        tokens: 2,
      })),
    });

    global.fetch = originalFetch;
    const startedAt = Date.now();
    try {
      const uploaded = await uploadSandboxFileToConvex({
        sandbox,
        userId: "user-offline-shrinking",
        fullPath: "/home/user/shrink.log",
        mediaType: "text/plain",
      });

      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(uploaded).toMatchObject({
        fileId: "file_shrinking_ok",
        sizeBytes: shrunkPayload.length,
      });
      expect(receivedBodies.at(-1)?.toString("utf8")).toBe(shrunkPayload);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
