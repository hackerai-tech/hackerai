/** @jest-environment node */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CommandExitError, type Sandbox } from "@e2b/code-interpreter";
import { browserBridgeCommand } from "../bridge-program";
import { browserDaemonCommand } from "../daemon-program";
import {
  BROWSER_BRIDGE_SCRIPT_HASH,
  BROWSER_DAEMON_SCRIPT_HASH,
  captureBrowserFrame,
  clearStagedBrowserScriptsForTesting,
  getPrivateStreamPort,
  resizeBrowserViewport,
  sendBrowserInput,
} from "../server";

jest.mock("server-only", () => ({}));
jest.mock("@e2b/code-interpreter", () => ({
  Sandbox: {},
  CommandExitError: class extends Error {
    constructor(
      readonly result: { exitCode: number; stdout: string; stderr: string },
    ) {
      super("CommandExitError");
    }
  },
  TimeoutError: class extends Error {},
}));
jest.mock("@/lib/ai/tools/utils/e2b-cluster", () => ({
  getE2BClusterRouting: jest.fn(),
}));
jest.mock("@/lib/ai/tools/utils/sandbox-command-options", () => ({
  buildSandboxCommandOptions: () => ({ user: "root" }),
}));

const execFileAsync = promisify(execFile);

const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
const location = (sandboxId: string) => ({
  userId: "owner",
  sandboxId,
  triggerRegion: null,
  directory: "/dev/shm/hackerai-browser-0123456789abcdef01234567",
  expiresAt: Number.MAX_SAFE_INTEGER,
});

function createStagingSandbox(options?: {
  failDevShm?: boolean;
  failAllWrites?: boolean;
}) {
  const files = new Map<string, string>();
  const write = jest.fn(async (path: string, content: string) => {
    if (options?.failAllWrites) throw new Error("EROFS");
    if (options?.failDevShm && path.startsWith("/dev/shm/")) {
      throw new Error("ENOSPC /dev/shm");
    }
    files.set(path, content);
    return { path };
  });

  const execute = async (command: string) => {
    const match = /^f='([^']+)'/.exec(command);
    if (match && !files.has(match[1])) {
      return { exitCode: 86, stdout: "", stderr: "" };
    }
    if (command.includes('"action":"stream_status"')) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ data: { port: 1234 } }),
        stderr: "",
      };
    }
    if (
      command.includes('"action":"screenshot"') ||
      command.includes('"action":"viewport"')
    ) {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        data: jpeg.toString("base64"),
        width: 800,
        height: 600,
        capturedAt: 0,
      }),
      stderr: "",
    };
  };

  const run = jest.fn(
    async (
      command: string,
      opts?: { background?: boolean; stdin?: boolean },
    ) => {
      if (opts?.background) {
        return {
          pid: 1,
          stderr: "",
          sendStdin: jest.fn(async () => undefined),
          closeStdin: jest.fn(async () => undefined),
          wait: jest.fn(async () => execute(command)),
        };
      }
      return execute(command);
    },
  );

  return {
    filesMap: files,
    sandbox: {
      commands: { run },
      files: {
        write,
        getInfo: jest.fn(async () => ({ size: jpeg.length })),
        read: jest.fn(async () => jpeg),
        remove: jest.fn(async () => undefined),
      },
    } as unknown as Sandbox,
    run,
    write,
  };
}

beforeEach(() => {
  clearStagedBrowserScriptsForTesting();
});

it("stages daemon and bridge scripts once per sandbox and slashes per-poll command bytes from ~53.6 KB to <200 B each", async () => {
  const { sandbox, run, write } = createStagingSandbox();
  const session = location("sbx-stage-once");

  // First passive poll: stages both scripts once into /dev/shm
  await captureBrowserFrame(sandbox, session, "default", false);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[0][0]).toBe(
    `/dev/shm/hackerai-bh-daemon-${BROWSER_DAEMON_SCRIPT_HASH}.js`,
  );
  expect(write.mock.calls[1][0]).toBe(
    `/dev/shm/hackerai-bh-bridge-${BROWSER_BRIDGE_SCRIPT_HASH}.js`,
  );

  // Subsequent polls reuse staged paths with 0 file writes
  await captureBrowserFrame(sandbox, session, "default", false);
  await captureBrowserFrame(sandbox, session, "default", false);
  expect(write).toHaveBeenCalledTimes(2);

  // Compare inline vs staged command byte sizes
  const inlineStatusBytes = Buffer.byteLength(
    browserDaemonCommand(session.directory, "default", {
      action: "stream_status",
      owned_port: true,
    }),
  );
  const inlineBridgeBytes = Buffer.byteLength(
    browserBridgeCommand(1234, "frame"),
  );
  expect(inlineStatusBytes + inlineBridgeBytes).toBeGreaterThan(53_000);

  const [stagedStatusCmd] = run.mock.calls[2];
  const [stagedBridgeCmd] = run.mock.calls[3];
  expect(Buffer.byteLength(stagedStatusCmd)).toBeLessThan(200);
  expect(Buffer.byteLength(stagedBridgeCmd)).toBeLessThan(120);
  expect(
    Buffer.byteLength(stagedStatusCmd) + Buffer.byteLength(stagedBridgeCmd),
  ).toBeLessThan(320);
});

it("falls back to /tmp when /dev/shm staging fails, and to inline execution when both fail", async () => {
  const tmpFallback = createStagingSandbox({ failDevShm: true });
  await captureBrowserFrame(
    tmpFallback.sandbox,
    location("sbx-tmp"),
    "default",
    false,
  );
  expect(tmpFallback.run.mock.calls[0][0]).toContain(
    `/tmp/hackerai-bh-daemon-${BROWSER_DAEMON_SCRIPT_HASH}.js`,
  );
  expect(tmpFallback.run.mock.calls[1][0]).toContain(
    `/tmp/hackerai-bh-bridge-${BROWSER_BRIDGE_SCRIPT_HASH}.js`,
  );

  const inlineFallback = createStagingSandbox({ failAllWrites: true });
  await captureBrowserFrame(
    inlineFallback.sandbox,
    location("sbx-inline"),
    "default",
    false,
  );
  expect(inlineFallback.run.mock.calls[0][0]).toBe(
    browserDaemonCommand(location("sbx-inline").directory, "default", {
      action: "stream_status",
      owned_port: true,
    }),
  );
  expect(inlineFallback.run.mock.calls[1][0]).toBe(
    browserBridgeCommand(1234, "frame"),
  );
});

it("self-heals seamlessly when staged scripts vanish after a sandbox reset (exit 86 and ENOENT)", async () => {
  const { sandbox, filesMap, write, run } = createStagingSandbox();
  const session = location("sbx-reset");
  const onRejected = jest.fn();

  // Warm cache
  await getPrivateStreamPort(sandbox, session, "default", true, onRejected);
  await captureBrowserFrame(sandbox, session, "default", false);
  expect(write).toHaveBeenCalledTimes(2);
  expect(onRejected).not.toHaveBeenCalled();

  // Simulate sandbox restart wiping /dev/shm while in-process cache still thinks files exist
  filesMap.clear();

  // Background status lookup + frame bridge both self-heal via exit 86 without failing or reporting rejection
  const frame = await captureBrowserFrame(
    sandbox,
    session,
    "default",
    false,
    undefined,
    onRejected,
    { observeFrameBridgeSdkPhase: true },
  );
  expect(frame.width).toBe(800);
  expect(onRejected).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledTimes(4);

  // Simulate Node throwing CommandExitError(1, ENOENT) mid-race on viewport and input
  const daemonPath = `/dev/shm/hackerai-bh-daemon-${BROWSER_DAEMON_SCRIPT_HASH}.js`;
  const bridgePath = `/dev/shm/hackerai-bh-bridge-${BROWSER_BRIDGE_SCRIPT_HASH}.js`;
  const defaultImpl = run.getMockImplementation()!;
  let daemonThrown = false;
  let bridgeThrown = false;
  run.mockImplementation(async (command, opts) => {
    if (!daemonThrown && command.includes('"action":"viewport"')) {
      daemonThrown = true;
      throw new CommandExitError({
        exitCode: 1,
        stdout: "",
        stderr: `Error: Cannot find module '${daemonPath}' (MODULE_NOT_FOUND)`,
      });
    }
    if (!bridgeThrown && command.includes("1234 input")) {
      bridgeThrown = true;
      return {
        pid: 1,
        sendStdin: jest.fn(async () => undefined),
        closeStdin: jest.fn(async () => undefined),
        wait: jest.fn(async () => {
          throw new CommandExitError({
            exitCode: 1,
            stdout: "",
            stderr: `Error: ENOENT: no such file or directory '${bridgePath}'`,
          });
        }),
      };
    }
    return defaultImpl(command, opts);
  });

  await expect(
    resizeBrowserViewport(sandbox, session, "default", 800, 600),
  ).resolves.toMatchObject({ width: 800, height: 600 });
  await expect(
    sendBrowserInput(
      sandbox,
      session,
      "default",
      [{ type: "input_text", text: "ok" }],
      1234,
    ),
  ).resolves.toBeUndefined();
  expect(write).toHaveBeenCalledTimes(6);
});

it("executes the actual staged daemon and bridge files on disk with identical process.argv indexing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bh-staged-exec-"));
  try {
    const { sandbox, write } = createStagingSandbox();
    const session = location("sbx-real-exec");
    await captureBrowserFrame(sandbox, session, "default", false);

    const daemonSource = write.mock.calls[0][1] as string;
    const bridgeSource = write.mock.calls[1][1] as string;
    const daemonFile = join(dir, "daemon.js");
    const bridgeFile = join(dir, "bridge.js");
    await writeFile(daemonFile, daemonSource, "utf8");
    await writeFile(bridgeFile, bridgeSource, "utf8");

    // Passing invalid port 0 to staged bridge must hit the exact argv[1]/argv[2] validation (exit 2)
    await expect(
      execFileAsync(process.execPath, [bridgeFile, "0", "frame"]),
    ).rejects.toMatchObject({ code: 2 });

    // Passing a valid-pattern nonexistent handoff directory to staged daemon must pass
    // argument validation (proving argv[1..3] align) and reach root_stat (exit 2 + JSON).
    const daemonErr = await execFileAsync(process.execPath, [
      daemonFile,
      "/dev/shm/hackerai-browser-000000000000000000000000",
      "default",
      JSON.stringify({ action: "stream_status" }),
    ]).catch((error) => error);
    expect(daemonErr.code).toBe(2);
    expect(JSON.parse(daemonErr.stdout)).toMatchObject({
      diagnostic_reason: "root_stat",
      diagnostic_error: "missing",
    });

    // Missing file shell guard exits cleanly with code 86 and empty stderr
    const missingScript = join(dir, "does-not-exist.js");
    const shellErr = await execFileAsync("/bin/sh", [
      "-c",
      `f='${missingScript}';[ -f "$f" ]||exit 86;exec node "$f" 1234 frame`,
    ]).catch((error) => error);
    expect(shellErr.code).toBe(86);
    expect(shellErr.stderr).toBe("");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("caps combined staging upload time well below the 8s preview deadline and caches failures for 60s", async () => {
  jest.useFakeTimers();
  try {
    const { sandbox, run, write } = createStagingSandbox();
    const session = location("sbx-slow-staging");
    // Simulate hanging uploads that ignore requestTimeoutMs.
    write.mockImplementation(() => new Promise(() => {}));

    const capturePromise = captureBrowserFrame(
      sandbox,
      session,
      "default",
      false,
    );
    // Advance 1,600 ms: both /dev/shm (1,000 ms cap) and /tmp (500 ms remaining)
    // must time out within the 1,500 ms total budget and immediately run inline.
    await jest.advanceTimersByTimeAsync(1_600);
    const frame = await capturePromise;
    expect(frame.width).toBe(800);
    // Only daemon attempted /dev/shm + /tmp; bridge in the same poll skipped staging immediately!
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[0][2]).toMatchObject({ requestTimeoutMs: 1_000 });
    expect(write.mock.calls[1][2].requestTimeoutMs).toBeLessThanOrEqual(500);
    expect(run.mock.calls[0][0]).toBe(
      browserDaemonCommand(session.directory, "default", {
        action: "stream_status",
        owned_port: true,
      }),
    );
    expect(run.mock.calls[1][0]).toBe(browserBridgeCommand(1234, "frame"));

    // Subsequent poll within 60s cooldown skips staging with 0 write calls.
    await captureBrowserFrame(sandbox, session, "default", false);
    expect(write).toHaveBeenCalledTimes(2);

    // After 60s cooldown expires, staging recovers cleanly when writes succeed again.
    await jest.advanceTimersByTimeAsync(60_001);
    const recovered = createStagingSandbox();
    write.mockImplementation(recovered.write);
    run.mockImplementation(recovered.run);
    await captureBrowserFrame(sandbox, session, "default", false);
    expect(write).toHaveBeenCalledTimes(4);
    expect(run.mock.calls[4][0]).toContain(
      `/dev/shm/hackerai-bh-daemon-${BROWSER_DAEMON_SCRIPT_HASH}.js`,
    );
    expect(run.mock.calls[5][0]).toContain(
      `/dev/shm/hackerai-bh-bridge-${BROWSER_BRIDGE_SCRIPT_HASH}.js`,
    );
  } finally {
    jest.useRealTimers();
  }
});
