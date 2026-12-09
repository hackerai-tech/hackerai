/**
 * @jest-environment node
 */
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn() },
}));

import { createHash } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { Sandbox } from "e2b";
import { E2B_GZIP_MIN_BYTES, writeE2BTextFile } from "../e2b-file-transfer";
import { saveFullOutputToFile } from "../terminal-output-saver";

type CapturedUpload = {
  path: string;
  contentType: string;
  contentEncoding: string | undefined;
  wireBytes: number;
  rawBody: Buffer;
  decodedBody: Buffer;
};

function buildRealisticToolOutput(targetBytes: number): string {
  const lines: string[] = [
    "# Nmap 7.95 scan initiated against 10.10.0.0/24",
    "Host is up (0.0042s latency).",
    "PORT      STATE SERVICE       VERSION",
  ];
  let total = lines.join("\n").length;
  let i = 0;
  while (total < targetBytes) {
    const port = 1000 + (i % 60000);
    const hostOctet = (i % 254) + 1;
    const status = i % 7 === 0 ? 200 : i % 5 === 0 ? 302 : 403;
    const line =
      i % 2 === 0
        ? `10.10.0.${hostOctet}:${port}/tcp open  http          nginx 1.24.0 (Ubuntu) [Size: ${1024 + (i % 8192)}, Words: ${42 + (i % 500)}]`
        : `[ffuf] /api/v1/internal/resource-${i.toString(16).padStart(6, "0")} [Status: ${status}, Size: ${480 + (i % 4096)}, Lines: ${12 + (i % 80)}, Duration: ${3 + (i % 40)}ms]`;
    lines.push(line);
    total += line.length + 1;
    i += 1;
  }
  return lines.join("\n").slice(0, targetBytes);
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function createMockEnvdServer(opts?: {
  onRequest?: (
    req: IncomingMessage,
    res: ServerResponse,
    rawBody: Buffer,
  ) => boolean | void;
}) {
  const uploads: CapturedUpload[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks);
      if (opts?.onRequest?.(req, res, rawBody) === true) {
        return;
      }

      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/files") {
        const contentType = String(req.headers["content-type"] ?? "");
        const contentEncoding = req.headers["content-encoding"]
          ? String(req.headers["content-encoding"])
          : undefined;
        const filePath = url.searchParams.get("path") ?? "";
        const decodedBody =
          contentEncoding === "gzip" ? gunzipSync(rawBody) : rawBody;

        uploads.push({
          path: filePath,
          contentType,
          contentEncoding,
          wireBytes: rawBody.byteLength,
          rawBody,
          decodedBody,
        });

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            {
              name: filePath.split("/").pop() || "file",
              path: filePath,
              type: "file",
            },
          ]),
        );
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });
  });

  return {
    uploads,
    start: async () => {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const { port } = server.address() as AddressInfo;
      return `http://127.0.0.1:${port}`;
    },
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

function makeRealE2BSandbox(sandboxUrl: string, envdVersion = "0.10.0") {
  const sandbox = new Sandbox({
    sandboxId: "sbx-wire-test",
    sandboxUrl,
    envdVersion,
    apiKey: "test-api-key",
  });
  // Override command runner and list/remove so saveFullOutputToFile exercises
  // the real E2B SDK `sandbox.files.write` over HTTP without needing a live VM.
  (sandbox as unknown as { commands: unknown }).commands = {
    run: jest.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
  };
  const realFiles = sandbox.files;
  (sandbox as unknown as { files: unknown }).files = {
    write: realFiles.write.bind(realFiles),
    read: realFiles.read.bind(realFiles),
    list: jest.fn(async () => []),
    remove: jest.fn(async () => undefined),
  };
  return sandbox;
}

describe("writeE2BTextFile and saveFullOutputToFile over real E2B SDK HTTP", () => {
  it("cuts HTTP wire bytes by >=85% on 1 MiB and 5 MiB realistic tool output with exact byte fidelity", async () => {
    const envd = createMockEnvdServer();
    const sandboxUrl = await envd.start();
    try {
      const sandbox = makeRealE2BSandbox(sandboxUrl, "0.10.0");

      for (const sizeBytes of [1 * 1024 * 1024, 5 * 1024 * 1024]) {
        envd.uploads.length = 0;
        const output = buildRealisticToolOutput(sizeBytes);
        const expectedHash = sha256(output);

        // Baseline: raw uncompressed E2B SDK write
        await sandbox.files.write("/home/user/baseline.txt", output);
        const baselineUpload = envd.uploads[0];
        expect(baselineUpload.contentEncoding).toBeUndefined();
        expect(baselineUpload.wireBytes).toBeGreaterThanOrEqual(sizeBytes);

        // Optimized: saveFullOutputToFile using writeE2BTextFile (gzip: true)
        const savedPath = await saveFullOutputToFile(
          sandbox as any,
          output,
          "chat-wire-bench",
        );
        expect(savedPath).toMatch(/^\/home\/user\/terminal_full_output\/chat-/);

        const gzipUpload = envd.uploads[1];
        expect(gzipUpload.contentEncoding).toBe("gzip");
        expect(gzipUpload.contentType).toBe("application/octet-stream");
        expect(gzipUpload.decodedBody.byteLength).toBe(
          Buffer.byteLength(output, "utf8"),
        );
        expect(sha256(gzipUpload.decodedBody)).toBe(expectedHash);

        const reductionRatio =
          1 - gzipUpload.wireBytes / baselineUpload.wireBytes;
        expect(reductionRatio).toBeGreaterThanOrEqual(0.85);
      }
    } finally {
      await envd.close();
    }
  });

  it("falls back automatically to uncompressed multipart upload on older envd < 0.5.7", async () => {
    const envd = createMockEnvdServer();
    const sandboxUrl = await envd.start();
    try {
      const sandbox = makeRealE2BSandbox(sandboxUrl, "0.5.0");
      const output = buildRealisticToolOutput(8192);

      const savedPath = await saveFullOutputToFile(
        sandbox as any,
        output,
        "chat-legacy-envd",
      );
      expect(savedPath).not.toBeNull();
      expect(envd.uploads).toHaveLength(1);
      expect(envd.uploads[0].contentEncoding).toBeUndefined();
      expect(envd.uploads[0].contentType).toContain("multipart/form-data");
      expect(envd.uploads[0].rawBody.toString("utf8")).toContain(output);
    } finally {
      await envd.close();
    }
  });

  it("falls back once to uncompressed upload when endpoint rejects gzip with HTTP 415", async () => {
    let attempts = 0;
    const envd = createMockEnvdServer({
      onRequest: (req, res) => {
        attempts += 1;
        if (req.headers["content-encoding"] === "gzip") {
          res.writeHead(415, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "Unsupported Media Type" }));
          return true;
        }
        return false;
      },
    });
    const sandboxUrl = await envd.start();
    try {
      const sandbox = makeRealE2BSandbox(sandboxUrl, "0.10.0");
      const output = "x".repeat(E2B_GZIP_MIN_BYTES * 2);

      await writeE2BTextFile(sandbox as any, "/home/user/out.txt", output);
      expect(attempts).toBe(2);
      expect(envd.uploads).toHaveLength(1);
      expect(envd.uploads[0].contentEncoding).toBeUndefined();
      expect(envd.uploads[0].rawBody.toString("utf8")).toContain(output);
    } finally {
      await envd.close();
    }
  });

  it("cancels stalled streamed gzip uploads when the caller aborts without hanging teardown", async () => {
    const pendingResponses: ServerResponse[] = [];
    let resolveServerPending!: () => void;
    const serverPending = new Promise<void>((resolve) => {
      resolveServerPending = resolve;
    });
    let resolveResponseAborted!: (aborted: boolean) => void;
    const responseAborted = new Promise<boolean>((resolve) => {
      resolveResponseAborted = resolve;
    });
    const envd = createMockEnvdServer({
      onRequest: (_req, res) => {
        pendingResponses.push(res);
        res.once("close", () => {
          resolveResponseAborted(!res.writableFinished);
        });
        resolveServerPending();
        // Intentionally never respond so cancellation must abort the connection.
        return true;
      },
    });
    const sandboxUrl = await envd.start();
    try {
      const sandbox = makeRealE2BSandbox(sandboxUrl, "0.10.0");
      const output = "z".repeat(E2B_GZIP_MIN_BYTES * 4);
      const caller = new AbortController();

      const uploadPromise = writeE2BTextFile(
        sandbox as any,
        "/home/user/stalled.txt",
        output,
        { timeoutMs: 10_000, signal: caller.signal },
      );
      // Observe rejection immediately so early upload failures cannot trigger
      // unhandledRejection or deadlock while awaiting serverPending.
      const uploadSettled = uploadPromise.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );

      let pendingTimer: ReturnType<typeof setTimeout> | undefined;
      const reachedServer = await Promise.race([
        serverPending.then(() => true),
        uploadSettled.then(() => false),
        new Promise<boolean>((resolve) => {
          pendingTimer = setTimeout(() => resolve(false), 2000);
          pendingTimer.unref();
        }),
      ]);
      clearTimeout(pendingTimer);
      expect(reachedServer).toBe(true);

      caller.abort(new Error("stalled write cancelled"));

      const outcome = await uploadSettled;
      expect(outcome.ok).toBe(false);

      // Bound the wait so teardown in `finally` always runs even on failure.
      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      const abortedBeforeFinish = await Promise.race([
        responseAborted,
        new Promise<boolean>((resolve) => {
          abortTimer = setTimeout(() => resolve(false), 1000);
          abortTimer.unref();
        }),
      ]);
      clearTimeout(abortTimer);
      expect(abortedBeforeFinish).toBe(true);
    } finally {
      for (const res of pendingResponses) {
        res.destroy();
      }
      await envd.close();
    }
  });

  it("aborts the request signal and rejects with TimeoutError when timeoutMs expires without caller abort", async () => {
    jest.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      const mockE2B = {
        files: {
          write: jest.fn(
            (
              _path: string,
              _content: string,
              opts?: { signal?: AbortSignal },
            ) =>
              new Promise<void>((_resolve, reject) => {
                capturedSignal = opts?.signal;
                opts?.signal?.addEventListener(
                  "abort",
                  () => reject(opts.signal?.reason ?? new Error("aborted")),
                  { once: true },
                );
              }),
          ),
        },
      };

      const output = "z".repeat(E2B_GZIP_MIN_BYTES * 2);
      const writePromise = writeE2BTextFile(
        mockE2B as any,
        "/home/user/timed-out.txt",
        output,
        { timeoutMs: 250 },
      );

      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);

      const assertion = expect(writePromise).rejects.toMatchObject({
        name: "TimeoutError",
        message: expect.stringContaining("250ms"),
      });
      await jest.advanceTimersByTimeAsync(250);
      await assertion;
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not retry generic HTTP 400 InvalidArgumentError even when the message mentions a /gzip/ path", async () => {
    let attempts = 0;
    const envd = createMockEnvdServer({
      onRequest: (_req, res) => {
        attempts += 1;
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ message: "invalid file path: /tmp/gzip/out.txt" }),
        );
        return true;
      },
    });
    const sandboxUrl = await envd.start();
    try {
      const sandbox = makeRealE2BSandbox(sandboxUrl, "0.10.0");
      const output = "x".repeat(E2B_GZIP_MIN_BYTES * 2);

      await expect(
        writeE2BTextFile(sandbox as any, "/tmp/gzip/out.txt", output),
      ).rejects.toMatchObject({
        name: "InvalidArgumentError",
      });
      expect(attempts).toBe(1);
    } finally {
      await envd.close();
    }
  });

  it("forwards caller abort signal on plain E2B writes and HTTP 415 fallbacks", async () => {
    const controller = new AbortController();
    const write = jest.fn(async () => undefined);
    const mockE2B = { files: { write } };

    // Active signal is forwarded on small (<1 KiB) E2B writes.
    await writeE2BTextFile(mockE2B as any, "/home/user/small.txt", "tiny", {
      user: "user",
      signal: controller.signal,
    });
    expect(write).toHaveBeenCalledWith("/home/user/small.txt", "tiny", {
      user: "user",
      signal: controller.signal,
    });

    // HTTP 415 fallback also receives the caller's signal.
    write.mockReset();
    const err415 = new Error("415: Unsupported Media Type");
    err415.name = "SandboxError";
    write.mockRejectedValueOnce(err415).mockResolvedValueOnce(undefined);
    const large = "y".repeat(E2B_GZIP_MIN_BYTES * 2);
    await writeE2BTextFile(mockE2B as any, "/home/user/fallback.txt", large, {
      user: "user",
      signal: controller.signal,
    });
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenNthCalledWith(2, "/home/user/fallback.txt", large, {
      user: "user",
      signal: controller.signal,
    });

    // Pre-aborted signal rejects before invoking sandbox.files.write.
    write.mockReset();
    const aborted = new AbortController();
    aborted.abort(new Error("caller cancelled"));
    await expect(
      writeE2BTextFile(mockE2B as any, "/home/user/small.txt", "tiny", {
        signal: aborted.signal,
      }),
    ).rejects.toThrow("caller cancelled");
    expect(write).not.toHaveBeenCalled();
  });
});
