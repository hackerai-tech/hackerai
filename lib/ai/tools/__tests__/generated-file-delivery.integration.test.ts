/** Real local file/HTTP transfers; Convex persistence and URL signing are in-memory fixtures. */
jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/convex/lib/serviceFunctions", () => ({
  action: (config: unknown) => config,
}));
jest.mock("@/convex/s3Utils", () => ({
  generateS3UploadUrl: jest.fn(),
  generateS3DownloadUrl: jest.fn(),
  getS3ObjectMetadataFailure:
    jest.requireActual("@/convex/s3Utils").getS3ObjectMetadataFailure,
  getS3ObjectSizeBytes: jest.fn(),
  getStoredS3Location: jest.fn(),
}));
jest.mock("@/convex/lib/utils", () => ({ validateServiceKey: jest.fn() }));
jest.mock("@/lib/db/convex-client", () => ({ getConvexClient: jest.fn() }));
jest.mock("@/lib/posthog/server", () => ({ phLogger: { event: jest.fn() } }));
jest.mock("pdfjs-serverless", () => ({ getDocument: jest.fn() }));
jest.mock("isbinaryfile", () => ({ isBinaryFile: jest.fn() }));

import { ConvexError } from "convex/values";
import { createServer, request, type Server } from "node:http";
import {
  mkdtemp,
  mkdir,
  chmod,
  readFile,
  writeFile,
  rm,
  symlink,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FileAccumulator } from "../utils/file-accumulator";
import { PtySessionManager } from "../utils/pty-session-manager";
import { createGetTerminalFiles } from "../get-terminal-files";
import { phLogger } from "@/lib/posthog/server";
import { STOP_UNCONFIRMED_MESSAGE } from "@/lib/analytics/desktop-invocation-rejection-diagnostics";
import { SandboxFileNotFoundError } from "../utils/sandbox-file-errors";
import {
  uploadSandboxFileToConvex,
  getSandboxUploadedFileUrl,
} from "../utils/sandbox-file-uploader";
import {
  LocalCommandRelayUnsubscribedError,
  LocalFileRequestError,
  markDesktopStopUnconfirmed,
} from "../utils/local-sandbox-errors";
import { saveSandboxGeneratedFile } from "@/convex/fileActions";
import { getConvexClient } from "@/lib/db/convex-client";
import { saveMessage } from "@/lib/db/actions";
import {
  parseSandboxLinkPath,
  resolveSandboxAttachments,
} from "@/lib/chat/sandbox-attachment-links";
import * as storage from "@/convex/s3Utils";
import type { ToolContext } from "@/types";

const exec = promisify(execFile);
function transfer(url: string, method = "GET", body?: Buffer) {
  return new Promise<{ status: number; body: Buffer; size: number }>(
    (resolve, reject) => {
      const req = request(url, { method }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks),
            size: Number(res.headers["content-length"]),
          }),
        );
      });
      req.on("error", reject);
      req.end(body);
    },
  );
}

describe("generated artifact delivery over HTTP", () => {
  let server: Server;
  let baseUrl: string;
  let directory: string;
  let object: Buffer | undefined;
  let file: { s3Key: string } | undefined;
  let generation: number;
  let dropUpload: boolean;
  let rejectNextUpload: boolean;
  let uploadAttempts: Buffer[];
  const key = "users/test-user/report.txt";
  const location = { region: "us-west-2", bucket: "fixture-bucket" };
  const contents = "File delivery acceptance: café, evidence retained.\n";
  let runMutation: jest.Mock;
  let cleanup: jest.Mock;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "generated-delivery-"));
    server = createServer((req, res) => {
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          const uploaded = Buffer.concat(chunks);
          uploadAttempts.push(uploaded);
          if (rejectNextUpload) {
            rejectNextUpload = false;
            res.writeHead(403).end("AccessDenied");
            return;
          }
          if (!dropUpload) object = uploaded;
          res.writeHead(200).end();
        });
        return;
      }
      if (req.url?.includes("expired")) {
        res.writeHead(403).end();
        return;
      }
      if (!object) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        "Content-Length": object.length,
        "Content-Type": "text/plain",
      });
      res.end(req.method === "HEAD" ? undefined : object);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing server address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => {
    object = undefined;
    file = undefined;
    generation = 0;
    dropUpload = false;
    rejectNextUpload = false;
    uploadAttempts = [];
    process.env.NEXT_PUBLIC_CONVEX_URL = "https://test.convex.cloud";
    process.env.CONVEX_SERVICE_ROLE_KEY = "test-service-key";
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    jest.mocked(storage.getStoredS3Location).mockReturnValue(location);
    jest.mocked(storage.generateS3UploadUrl).mockResolvedValue({
      uploadUrl: `${baseUrl}/object`,
      s3Key: key,
      storageLocation: location,
    });
    jest
      .mocked(storage.generateS3DownloadUrl)
      .mockImplementation(
        async () => `${baseUrl}/object?generation=${++generation}`,
      );
    jest.mocked(storage.getS3ObjectSizeBytes).mockImplementation(async () => {
      const result = await transfer(`${baseUrl}/object`, "HEAD");
      if (result.status !== 200) throw new Error("Object missing");
      return result.size;
    });
    runMutation = jest.fn(async (_reference, args) => {
      file = args;
      return "file-fixture";
    });
    cleanup = jest.fn();
    const ctx = {
      runMutation,
      runQuery: jest.fn(async () => file ?? null),
      scheduler: { runAfter: cleanup },
    };
    jest.mocked(getConvexClient).mockReturnValue({
      action: jest.fn(async (_reference, args) => {
        if (args.fileIds) {
          // Rehydrate the stable file ID, as after a saved chat is reopened.
          if (
            !file ||
            args.userId !== "test-user" ||
            args.fileIds[0] !== "file-fixture"
          )
            return [null];
          return [await storage.generateS3DownloadUrl(file.s3Key, location)];
        }
        return (saveSandboxGeneratedFile as any).handler(ctx, args);
      }),
    } as any);
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  });

  function cloudContext(preferred: string) {
    const sandbox = {
      sandboxKind: "e2b",
      commands: {
        run: async (command: string) => ({
          ...(await exec(
            "/bin/sh",
            ["-c", command.replaceAll("/home/user/report.txt", preferred)],
            { cwd: directory },
          )),
          exitCode: 0,
        }),
      },
    };
    return {
      userID: "test-user",
      chatId: "chat-fixture",
      sandboxManager: {
        getSandbox: async () => ({ sandbox }),
        getSandboxInfo: () => ({ type: "cloud" }),
      },
      backgroundProcessTracker: {
        hasActiveProcessesForFiles: async () => ({
          active: false,
          processes: [],
        }),
      },
      fileAccumulator: new FileAccumulator(),
      writer: { write: jest.fn() },
      ptySessionManager: new PtySessionManager(),
    } as unknown as ToolContext;
  }

  it("distinguishes a storage limit from another registration failure and preserves delivered files", async () => {
    const preferred = join(directory, "quota-report.txt");
    const other = join(directory, "other.txt");
    const smaller = join(directory, "small.txt");
    await writeFile(preferred, contents);
    await writeFile(other, contents);
    await writeFile(smaller, "ok");
    const context = cloudContext(preferred);
    runMutation
      .mockRejectedValueOnce(
        new ConvexError({
          code: "STORAGE_LIMIT_EXCEEDED",
          message: "PRIVATE usage details",
        }),
      )
      .mockRejectedValueOnce(
        new ConvexError({
          code: "GENERATED_FILE_SAVE_FAILED",
          message: "STORAGE_LIMIT_EXCEEDED",
        }),
      );

    const result = await (createGetTerminalFiles(context).execute as any)(
      { files: ["report.txt", other, smaller] },
      { toolCallId: "partial-registration" },
    );

    expect(result.failedFiles).toEqual([
      {
        path: "report.txt",
        reason: expect.stringMatching(/storage limit.*free up space/i),
      },
      {
        path: other,
        reason: "File not found or upload failed: STORAGE_LIMIT_EXCEEDED",
      },
    ]);
    expect(result.result).not.toContain("PRIVATE");
    expect(result.files).toEqual([{ path: smaller }]);
    expect(result.deliveryReceipts).toMatchObject([{ sourcePath: smaller }]);
    expect(context.fileAccumulator.getAll()).toHaveLength(1);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(uploadAttempts).toHaveLength(3);
    expect(phLogger.event).toHaveBeenCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        delivered_file_count: 1,
        failure_phase_counts: { file_registration: 2 },
        storage_limit_exceeded_count: 1,
      }),
    );
  });

  it.each(["cloud", "desktop"] as const)(
    "separates upload command time from the other steps of a %s delivery",
    async (type) => {
      let now = 0;
      const requests: string[] = [];
      const step = (name: string, ms: number) => {
        requests.push(name);
        now += ms;
      };
      const sizeBytes = 700 * 1024;
      const sandbox =
        type === "cloud"
          ? {
              sandboxKind: "e2b",
              commands: {
                run: async (command: string) => {
                  if (command.includes("curl")) step("upload", 1_800);
                  else step("size", 1_200);
                  return { stdout: `${sizeBytes}`, stderr: "", exitCode: 0 };
                },
              },
            }
          : {
              sandboxKind: "centrifugo",
              getConnectionInfo: () => ({ isDesktop: true }),
              isWindows: () => false,
              supportsNativeFileRelay: () => true,
              files: {
                stat: async (path: string) => {
                  step("size", 1_200);
                  return { kind: "file", path, sizeBytes };
                },
                uploadToUrl: async () => step("upload", 1_800),
              },
            };
      const context = cloudContext("");
      context.sandboxManager.getSandbox = async () => {
        now += 5_000;
        return { sandbox: sandbox as any };
      };
      context.sandboxManager.getSandboxInfo = () => ({ type });
      jest.mocked(storage.getS3ObjectSizeBytes).mockImplementation(async () => {
        step("registration", 250);
        return sizeBytes;
      });
      jest.mocked(phLogger.event).mockClear();
      const clock = jest
        .spyOn(performance, "now")
        .mockImplementation(() => now);
      try {
        const result = await (createGetTerminalFiles(context).execute as any)(
          { files: ["/work/first-secret.txt", "/work/second-secret.txt"] },
          { toolCallId: "timed-delivery" },
        );
        expect(result.failedFiles).toEqual([]);
      } finally {
        clock.mockRestore();
      }

      // Measuring sends nothing extra to the computer or to storage.
      const perFile = ["size", "upload", "registration"];
      expect(requests).toEqual([...perFile, ...perFile]);
      expect(phLogger.event).toHaveBeenCalledTimes(1);
      const [event, fields] = jest.mocked(phLogger.event).mock.calls[0];
      expect(event).toBe("agent_file_delivery_completed");
      expect(fields).toMatchObject({
        observed_sandbox_types: [type],
        duration_ms: 5_000 + 2 * (1_200 + 1_800 + 250),
        upload_duration_ms: 2 * 1_800,
        file_overhead_duration_ms: 2 * (1_200 + 250),
        largest_delivered_size_group: "gt_100_kib_lte_1_mib",
        total_delivered_size_group: "gt_1_mib_lte_10_mib",
      });
      expect(JSON.stringify(fields)).not.toMatch(
        new RegExp(`secret|work|${sizeBytes}|${2 * sizeBytes}`),
      );
    },
  );

  it("does not send a different same-named source after a real HTTP rejection", async () => {
    // The command adapter maps the conventional Cloud home into the isolated
    // fixture filesystem; both candidates exist with deliberately different bytes.
    const preferred = join(directory, "preferred-report.txt");
    await writeFile(preferred, "REQUESTED_REPORT\n");
    await writeFile(join(directory, "report.txt"), "UNRELATED_REPORT\n");
    rejectNextUpload = true;
    const context = cloudContext(preferred);
    const result = await (createGetTerminalFiles(context).execute as any)(
      { files: ["report.txt"] },
      { toolCallId: "rejected-report" },
    );
    expect(result).toMatchObject({
      files: [],
      deliveryReceipts: [],
      failedFiles: [{ path: "report.txt" }],
    });
    expect(uploadAttempts.map((body) => body.toString())).toEqual([
      "REQUESTED_REPORT\n",
    ]);
    expect(runMutation).not.toHaveBeenCalled();
    expect(context.fileAccumulator.getAll()).toEqual([]);
  });

  it("sends one closed TLS reason when a Cloud upload's curl exits 35, without another attempt", async () => {
    const source = join(directory, "tls-report.txt");
    const bin = join(directory, "tls-bin");
    const curlCalls = join(directory, "tls-curl-calls");
    const stderr =
      "curl: (35) TLS connect error: error:0A000126:SSL routines::unexpected eof while reading";
    await writeFile(source, contents);
    await mkdir(bin);
    // The real upload command runs; only curl itself is replaced.
    await writeFile(
      join(bin, "curl"),
      `#!/bin/sh\necho call >> '${curlCalls}'\necho '${stderr}' >&2\nexit 35\n`,
      { mode: 0o755 },
    );
    const context = cloudContext(source);
    const { sandbox } = await context.sandboxManager.getSandbox();
    const run = sandbox.commands.run as (command: string) => Promise<unknown>;
    sandbox.commands.run = ((command: string) =>
      run(`PATH='${bin}':"$PATH"\n${command}`)) as any;
    jest.mocked(phLogger.event).mockClear();

    const result = await (createGetTerminalFiles(context).execute as any)(
      { files: [source] },
      { toolCallId: "tls-report" },
    );

    expect(result).toMatchObject({
      files: [],
      deliveryReceipts: [],
      failedFiles: [{ path: source, reason: expect.stringContaining(stderr) }],
    });
    expect(await readFile(curlCalls, "utf8")).toBe("call\n");
    expect(uploadAttempts).toEqual([]);
    expect(runMutation).not.toHaveBeenCalled();
    const attempts = jest
      .mocked(phLogger.event)
      .mock.calls.filter(
        ([event]) => event === "agent_file_transfer_attempt_failed",
      );
    expect(attempts).toEqual([
      [
        "agent_file_transfer_attempt_failed",
        expect.objectContaining({
          transfer_attempt_kind: "command",
          sandbox_type: "cloud",
          transfer_exit_code: 35,
          cloud_upload_curl35_hint_v1: "openssl_unexpected_eof",
        }),
      ],
    ]);
    expect(JSON.stringify(attempts)).not.toMatch(
      /tls-report|127\.0\.0\.1|curl:|0A000126|SSL routines/,
    );
  });

  const permissionTest =
    process.platform === "win32" || process.getuid?.() === 0 ? it.skip : it;
  permissionTest(
    "does not classify an inaccessible source as absent",
    async () => {
      const protectedDirectory = join(directory, "protected-source");
      const source = join(protectedDirectory, "report.txt");
      await mkdir(protectedDirectory);
      await writeFile(source, "REQUESTED_PRIVATE_REPORT\n");
      const sandbox = {
        sandboxKind: "e2b",
        commands: {
          run: async (command: string) => {
            try {
              return {
                ...(await exec("/bin/sh", ["-c", command])),
                exitCode: 0,
              };
            } catch (error) {
              const failure = error as {
                stdout?: string;
                stderr?: string;
                code?: number;
              };
              return {
                stdout: failure.stdout ?? "",
                stderr: failure.stderr ?? "",
                exitCode: failure.code ?? 1,
              };
            }
          },
        },
      };
      await chmod(protectedDirectory, 0);
      try {
        const error = await uploadSandboxFileToConvex({
          sandbox: sandbox as any,
          userId: "test-user",
          fullPath: source,
        }).then(
          () => undefined,
          (error) => error,
        );
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(SandboxFileNotFoundError);
        expect(error.message).toMatch(/Permission denied/);
        expect(uploadAttempts).toEqual([]);
        expect(runMutation).not.toHaveBeenCalled();
      } finally {
        await chmod(protectedDirectory, 0o700);
      }
    },
  );

  async function deliverAfterReconnect(
    useSymlink = false,
    disconnectStream = false,
    nativeMetadata = false,
    nativeMissing = false,
    options: { windows?: boolean; nativeUploadError?: Error } = {},
  ) {
    const source = join(
      directory,
      nativeMetadata ? "report & review!.txt" : "report.txt",
    );
    await rm(source, { force: true });
    if (useSymlink) {
      const target = join(directory, "original-report.txt");
      await writeFile(target, contents);
      await symlink(target, source);
    } else {
      await writeFile(source, contents);
    }
    const connected = {
      sandboxKind: "centrifugo",
      getConnectionId: () => "reconnected-same-machine",
      isWindows: () => options.windows ?? false,
      detectShell: async () => (options.windows ? "cmd" : "bash"),
      supportsNativeFileRelay: () => nativeMetadata,
      commands: {
        run: jest.fn(async (command: string) => {
          if (nativeMetadata) throw new Error("Shell metadata is unavailable");
          return {
            ...(await exec("/bin/sh", ["-c", command])),
            exitCode: 0,
          };
        }),
      },
      files: {
        stat: async (path: string) =>
          nativeMissing
            ? { kind: "missing", path }
            : { kind: "file", path, sizeBytes: (await stat(path)).size },
        uploadToUrl: async (path: string, url: string) => {
          if (options.nativeUploadError) throw options.nativeUploadError;
          const response = await transfer(url, "PUT", await readFile(path));
          if (response.status !== 200) throw new Error("Upload failed");
        },
      },
    };
    const stale = {
      ...connected,
      getConnectionId: () => "stale",
      files: {
        ...connected.files,
        stat: async () => {
          throw new LocalFileRequestError(
            "relay_unsubscribed",
            "Native relay absent",
          );
        },
      },
      commands: {
        run: async () => {
          throw new LocalCommandRelayUnsubscribedError("stale");
        },
      },
    };
    const context = {
      userID: "test-user",
      chatId: "chat-fixture",
      assistantMessageId: "message-fixture",
      sandboxManager: {
        getSandbox: jest
          .fn()
          .mockResolvedValueOnce({ sandbox: stale })
          .mockResolvedValue({ sandbox: connected }),
        getSandboxInfo: () => ({ type: "desktop" }),
        recoverLocalConnection: jest.fn(async () => ({ sandbox: connected })),
      },
      backgroundProcessTracker: {
        hasActiveProcessesForFiles: async () => ({
          active: false,
          processes: [],
        }),
      },
      fileAccumulator: Object.assign(new FileAccumulator(), {
        add: jest.fn(FileAccumulator.prototype.add),
      }),
      writer: {
        write: jest.fn(() => {
          if (disconnectStream) throw new Error("Stream closed");
        }),
      },
      ptySessionManager: new PtySessionManager(),
    } as unknown as ToolContext;
    const tool = createGetTerminalFiles(context);
    const result = await (tool.execute as any)(
      { files: [source] },
      { toolCallId: "delivery-fixture" },
    );
    return { source, context, result, sandbox: connected };
  }

  it("counts a Desktop stop refusal after reconnect without sending another upload", async () => {
    const { source, result, sandbox } = await deliverAfterReconnect(
      false,
      false,
      true,
      false,
      { nativeUploadError: markDesktopStopUnconfirmed(new Error("refused")) },
    );
    expect(result.failedFiles).toEqual([
      { path: source, reason: STOP_UNCONFIRMED_MESSAGE },
    ]);
    expect(result.result).toContain(STOP_UNCONFIRMED_MESSAGE);
    expect(result.result).toMatch(
      /Do not tell the user failed files were sent.*do not retry those files until Desktop is reopened/,
    );
    expect(result.result).not.toMatch(/refused|not found|verify the paths/);
    expect(sandbox.commands.run).not.toHaveBeenCalled();
    expect(uploadAttempts).toEqual([]);
    expect(runMutation).not.toHaveBeenCalled();
    expect(result.deliveryReceipts).toEqual([]);
    expect(phLogger.event).toHaveBeenLastCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        failed_file_count: 1,
        relay_recovery_attempted: true,
        desktop_stop_unconfirmed_metadata_count_v1: 0,
        desktop_stop_unconfirmed_transfer_count_v1: 1,
      }),
    );
  });

  it("retains a Windows native transfer failure after reconnect without a shell retry or stored receipt", async () => {
    const { context, result, sandbox } = await deliverAfterReconnect(
      false,
      false,
      true,
      false,
      {
        windows: true,
        nativeUploadError: new Error("Native upload connection closed"),
      },
    );
    expect(context.sandboxManager.recoverLocalConnection).toHaveBeenCalledTimes(
      1,
    );
    expect(result.files).toEqual([]);
    expect(result.deliveryReceipts).toEqual([]);
    expect(result.failedFiles).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("Native upload connection closed"),
      }),
    ]);
    expect(sandbox.commands.run).not.toHaveBeenCalled();
    expect(runMutation).not.toHaveBeenCalled();
    expect(context.fileAccumulator.add).not.toHaveBeenCalled();
    expect(phLogger.event).toHaveBeenCalledWith(
      "agent_file_transfer_attempt_failed",
      {
        userId: "test-user",
        chat_id: "chat-fixture",
        trigger_run_id: null,
        transfer_attempt_diagnostic_version: 3,
        transfer_attempt_kind: "native",
        sandbox_type: "desktop",
        transfer_exit_code: null,
        upload_reported_http_status: null,
        upload_reported_storage_code: null,
        upload_storage_diagnostic_present: false,
        upload_signature_age_ms: null,
        upload_signature_ttl_ms: null,
        upload_signature_remaining_ms: null,
      },
    );
    expect(phLogger.event).toHaveBeenLastCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        delivered_file_count: 0,
        failed_file_count: 1,
        failure_phase_counts: { transfer: 1 },
      }),
    );
  });

  it("delivers a Windows native artifact after reconnect and reopens the stored bytes", async () => {
    const { source, result, sandbox } = await deliverAfterReconnect(
      false,
      false,
      true,
      false,
      { windows: true },
    );
    expect(result.failedFiles).toEqual([]);
    expect(result.deliveryReceipts[0]).toMatchObject({
      fileId: "file-fixture",
      storageStatus: "stored",
    });
    expect(sandbox.commands.run).not.toHaveBeenCalled();
    expect(runMutation).toHaveBeenCalledTimes(1);
    await rm(source);
    const url = await getSandboxUploadedFileUrl({
      fileId: "file-fixture" as never,
      userId: "test-user",
    });
    expect((await transfer(url!)).body.toString("utf8")).toBe(contents);
  });

  it("delivers native metadata files after reconnect without a shell size check", async () => {
    const { source, context, result } = await deliverAfterReconnect(
      false,
      false,
      true,
    );
    expect(context.sandboxManager.recoverLocalConnection).toHaveBeenCalledWith(
      "stale",
      "command_relay_unsubscribed",
    );
    expect(result.failedFiles).toEqual([]);
    expect(result.deliveryReceipts[0]).toMatchObject({
      fileId: "file-fixture",
      sizeBytes: Buffer.byteLength(contents),
      storageStatus: "stored",
    });
    expect(runMutation).toHaveBeenCalledTimes(1);
    await rm(source);
    const url = await getSandboxUploadedFileUrl({
      fileId: "file-fixture" as never,
      userId: "test-user",
    });
    expect((await transfer(url!)).body.toString("utf8")).toBe(contents);
  });

  it("records the terminal bridge metadata reason after reconnect without uploading", async () => {
    const { source, context, result } = await deliverAfterReconnect(
      false,
      false,
      true,
      true,
    );
    expect(context.sandboxManager.recoverLocalConnection).toHaveBeenCalledTimes(
      1,
    );
    expect(result.files).toEqual([]);
    expect(result.deliveryReceipts).toEqual([]);
    expect(result.failedFiles).toHaveLength(1);
    expect(runMutation).not.toHaveBeenCalled();
    expect(storage.generateS3UploadUrl).not.toHaveBeenCalled();
    expect(phLogger.event).toHaveBeenLastCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        delivered_file_count: 0,
        failed_file_count: 1,
        failure_phase_counts: { file_metadata: 1 },
        metadata_failure_diagnostic_version: 1,
        metadata_failure_reason_counts: { native_file_missing: 1 },
      }),
    );
    expect(
      JSON.stringify(jest.mocked(phLogger.event).mock.calls),
    ).not.toContain(source);
    expect(
      JSON.stringify(jest.mocked(phLogger.event).mock.calls),
    ).not.toContain(contents);
  });

  it.each([false, true])(
    "reconnects and opens the stored bytes without the source (symlink: %s)",
    async (useSymlink) => {
      const { source, context, result } =
        await deliverAfterReconnect(useSymlink);
      expect(
        context.sandboxManager.recoverLocalConnection,
      ).toHaveBeenCalledWith("stale", "command_relay_unsubscribed");
      expect(result.failedFiles).toEqual([]);
      expect(result.deliveryReceipts[0]).toMatchObject({
        fileId: "file-fixture",
        storageStatus: "stored",
      });
      expect(context.writer.write).toHaveBeenCalledTimes(1);
      expect(storage.getS3ObjectSizeBytes).toHaveBeenCalledWith(key, location);
      expect(runMutation).toHaveBeenCalledTimes(1);
      await rm(source);
      expect((await transfer(`${baseUrl}/object?expired`)).status).toBe(403);
      const url = await getSandboxUploadedFileUrl({
        fileId: "file-fixture" as never,
        userId: "test-user",
      });
      expect(url).toContain("generation=2");
      const downloaded = await transfer(url!);
      expect(downloaded.status).toBe(200);
      const destination = join(directory, "downloaded-report.txt");
      await writeFile(destination, downloaded.body);
      expect(await readFile(destination, "utf8")).toBe(contents);
    },
  );

  it("reopens a delivered link after saving a near-limit turn with a later tool failure", async () => {
    const path = "/home/user/report.txt";
    const source = join(directory, "near-limit.txt");
    await writeFile(source, contents);
    const context = cloudContext(source);
    const input = { files: [path] };
    const output = await (createGetTerminalFiles(context).execute as any)(
      input,
      { toolCallId: "delivery" },
    );
    const client = getConvexClient();
    let serialized = "";
    client.mutation = jest.fn(async (_reference, { parts, fileIds }) => {
      serialized = JSON.stringify({ parts, fileIds });
      return null;
    });
    await saveMessage({
      chatId: context.chatId,
      userId: context.userID,
      extraFileIds: context.fileAccumulator.getAllIds(),
      message: {
        id: "report",
        role: "assistant",
        parts: [
          {
            type: "tool-get_terminal_files",
            state: "output-available",
            toolCallId: "delivery",
            input,
            output,
          },
          { type: "step-start" },
          {
            type: "tool-shell",
            state: "output-error",
            toolCallId: "later",
            input: { command: "false" },
            errorText: "Failed: " + "é".repeat(510_000) + " (exit 1)",
          },
          { type: "step-start" },
          { type: "text", text: `[Download](sandbox:${path})` },
        ],
      },
    });
    await rm(source);
    const { parts, fileIds } = JSON.parse(serialized);
    expect(Buffer.byteLength(JSON.stringify(parts))).toBeLessThanOrEqual(
      850 * 1024,
    );
    const href = parts.at(-1).text.match(/\]\((sandbox:[^)]+)\)/)?.[1];
    const target = parseSandboxLinkPath(href);
    expect(target).toBe(path);
    const details = context.fileAccumulator
      .getAll()
      .filter(({ fileId }) => fileIds.includes(fileId));
    const attachment = resolveSandboxAttachments(parts, details).get(target!);
    expect(attachment?.fileId).toBe("file-fixture");
    expect(parts).toContainEqual(
      expect.objectContaining({
        state: "output-error",
        errorText: expect.stringMatching(/^Failed: .*\(exit 1\)$/),
      }),
    );
    const url = await getSandboxUploadedFileUrl({
      fileId: attachment!.fileId,
      userId: context.userID,
    });
    const downloaded = await transfer(url!);
    expect(downloaded.status).toBe(200);
    expect(downloaded.body).toEqual(Buffer.from(contents));
  });

  it("downloads the original persisted bytes after the live notification fails", async () => {
    const { source, context, result } = await deliverAfterReconnect(
      false,
      true,
    );
    expect(result.failedFiles).toEqual([]);
    expect(context.fileAccumulator.getAll()).toMatchObject([
      {
        fileId: "file-fixture",
        name: "report.txt",
        sizeBytes: Buffer.byteLength(contents),
      },
    ]);
    expect(runMutation).toHaveBeenCalledTimes(1);
    await rm(source);
    const url = await getSandboxUploadedFileUrl({
      fileId: "file-fixture" as never,
      userId: "test-user",
    });
    const downloaded = await transfer(url!);
    expect(downloaded.status).toBe(200);
    expect(downloaded.body.toString("utf8")).toBe(contents);
  });

  it("does not emit a file card or receipt when an upload reports success but stores no object", async () => {
    dropUpload = true;
    const { context, result } = await deliverAfterReconnect();
    expect(result.files).toEqual([]);
    expect(result.deliveryReceipts).toEqual([]);
    expect(result.failedFiles[0].reason).toContain(
      "could not be verified in storage",
    );
    expect(context.writer.write).not.toHaveBeenCalled();
    expect(context.fileAccumulator.add).not.toHaveBeenCalled();
    expect(runMutation).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});
