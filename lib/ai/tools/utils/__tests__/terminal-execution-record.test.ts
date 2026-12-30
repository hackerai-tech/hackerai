import crypto from "node:crypto";
import {
  createTerminalRecordStore,
  terminalSandboxInstance,
  TERMINAL_RECORD_RETENTION_MS,
  type TerminalExecutionRecord,
} from "../terminal-execution-record";
import {
  PtySessionManager,
  MAX_BUFFER_BYTES,
  START_CHECKPOINT_DELAY_MS,
} from "../pty-session-manager";
import { createCommandSessionHandle } from "../command-session-handle";
import {
  markDesktopStopUnconfirmed,
  NativePathResolutionError,
  type NativePathReceiverMode,
  type NativePathResolutionFailure,
} from "../local-sandbox-errors";
import { phLogger } from "@/lib/posthog/server";

const FOLLOW_UP_EVENT = "terminal_record_after_desktop_stop";
const PATH_FAILURE_EVENT = "terminal_retention_path_failures";
const REMOVE_STOP_EVENT = "terminal_retention_remove_stop";
const VALID_UUID = "3f2b8c1d-9a4e-4f6b-8c2d-1e5a7b9c0d4f";
const LATER_UUID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

const pathFailure = (
  commandId: string = VALID_UUID,
  receiverMode: NativePathReceiverMode = "desktop_isolated",
  failure: NativePathResolutionFailure = "command_failed",
) => new NativePathResolutionError(failure, { commandId, receiverMode });

const sessionId = (i: number) => i.toString(16).padStart(8, "0");

/** Fallback retention store whose per-record reads the test scripts by session. */
function retentionFixture(scope: string, windowsDesktop = true) {
  const { sandbox, data } = sandboxFixture();
  if (windowsDesktop)
    Object.assign(sandbox, {
      sandboxKind: "centrifugo",
      getConnectionId: () => "windows-path-retention",
      isWindows: () => true,
      getConnectionInfo: () => ({
        connectionId: "windows-path-retention",
        environmentId: "windows-installation",
        isDesktop: true,
      }),
    });
  const store = createTerminalRecordStore(sandbox, "u", scope);
  // "late" settles only after a macrotask, after any immediate rejection.
  const reads = new Map<string, unknown>();
  sandbox.files.read.mockImplementation(async (path: string) => {
    const plan = reads.get(path.split("/").pop()!.slice(0, 8));
    if (plan === "late") await new Promise((resolve) => setTimeout(resolve, 0));
    else if (plan !== undefined) throw plan;
    if (!data.has(path)) throw new Error("missing");
    return data.get(path)!;
  });
  const info = jest.spyOn(phLogger, "info").mockImplementation(() => {});
  const events = () =>
    info.mock.calls.filter(([message]) => message === PATH_FAILURE_EVENT);
  const save = (i: number, overrides: Partial<TerminalExecutionRecord> = {}) =>
    store.save(
      record({
        session: sessionId(i),
        sandboxInstance: terminalSandboxInstance(sandbox),
        ...overrides,
      }),
    );
  return { sandbox, data, store, reads, info, events, save };
}

/** Native-file Desktop store whose writes the test settles one at a time. */
function desktopStoreFixture(
  connectionInfo: () => unknown = () => ({
    connectionId: "desktop-relay",
    environmentId: "desktop-installation",
    isDesktop: true,
  }),
) {
  const { sandbox } = sandboxFixture();
  const writes: Array<{
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];
  sandbox.files.write.mockImplementation(
    () =>
      new Promise<void>((resolve, reject) => writes.push({ resolve, reject })),
  );
  const local = {
    ...sandbox,
    sandboxKind: "centrifugo" as const,
    getConnectionId: () => "desktop-relay",
    getWorkingDirectory: () => "/Users/test/project",
    isWindows: () => false,
    supportsNativeFileRelay: () => true,
    getConnectionInfo: connectionInfo,
  };
  const store = createTerminalRecordStore(local as any, "u", "stop-follow-up");
  const info = jest.spyOn(phLogger, "info").mockImplementation(() => {});
  const followUps = () =>
    info.mock.calls.filter(([message]) => message === FOLLOW_UP_EVENT);
  const reportedFailure = (session: string) => {
    info.mockClear();
    store.reportCheckpointIssue({
      terminalSessionId: session,
      sessionKind: "command",
      reason: "save_unacknowledged",
    });
    return info.mock.calls[0]?.[1];
  };
  return { store, writes, info, followUps, reportedFailure };
}

const stopUnconfirmed = () =>
  markDesktopStopUnconfirmed(new Error("Failed to write file"));

function sandboxFixture() {
  const data = new Map<string, string>();
  const sandbox = {
    sandboxId: "sandbox-one",
    files: {
      write: jest.fn(async (path: string, contents: string) => {
        data.set(path, contents);
      }),
      read: jest.fn(async (path: string) => {
        if (!data.has(path)) throw new Error("missing");
        return data.get(path)!;
      }),
      list: jest.fn(async (path: string) =>
        [...data.keys()]
          .filter((p) => p.startsWith(path + "/"))
          .map((p) => ({ name: p.split("/").pop()! })),
      ),
      remove: jest.fn(async (path: string) => {
        data.delete(path);
      }),
    },
  };
  return { sandbox: sandbox as any, data };
}

function record(
  overrides: Partial<TerminalExecutionRecord> = {},
): TerminalExecutionRecord {
  return {
    version: 1,
    session: "abcdef12",
    sandboxInstance: "e2b:sandbox-one",
    command: "bounded test",
    pid: 123,
    status: "completed",
    exitCode: 0,
    exitReason: "process_exit",
    createdAt: 1_700_000_000_000, // Fixed: a session keeps one creation time.
    updatedAt: Date.now(),
    output: "final result",
    outputTruncated: false,
    artifactPaths: ["/tmp/result.json"],
    ...overrides,
  };
}

describe("terminal execution records", () => {
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it("separates cloud from local and preserves local environment identity across relay reconnects", async () => {
    const { sandbox } = sandboxFixture();
    expect(terminalSandboxInstance(sandbox)).toBe("e2b:sandbox-one");
    const local = {
      ...sandbox,
      sandboxKind: "centrifugo",
      getConnectionId: () => "relay-one",
      isWindows: () => false,
      supportsNativeFileRelay: () => true,
      getConnectionInfo: () => ({
        connectionId: "relay-one",
        environmentId: "installation-one",
        isDesktop: true,
      }),
    };
    const localRecord = record({
      sandboxInstance: terminalSandboxInstance(local),
    });
    await createTerminalRecordStore(local, "u", "reconnect").save(localRecord);
    const reconnected = {
      ...local,
      getConnectionId: () => "relay-two",
      getConnectionInfo: () => ({
        connectionId: "relay-two",
        environmentId: "installation-one",
        isDesktop: true,
      }),
    };
    expect(
      await createTerminalRecordStore(reconnected, "u", "reconnect").read(
        "abcdef12",
      ),
    ).toMatchObject({ status: "completed" });
    expect(
      await createTerminalRecordStore(sandbox, "u", "reconnect").read(
        "abcdef12",
      ),
    ).toBeNull();
  });
  it.each([
    ["/Users/test/Selected project", false],
    ["C:/Users/test/Selected project", true],
  ])(
    "persists and recovers Desktop records inside %s",
    async (project, windows) => {
      const { sandbox, data } = sandboxFixture();
      const local = {
        ...sandbox,
        sandboxKind: "centrifugo" as const,
        getConnectionId: () => "desktop-scoped",
        getWorkingDirectory: () => project,
        isWindows: () => windows,
        supportsNativeFileRelay: () => true,
      };
      // Model the native file API's selected-project boundary, not a permissive map.
      sandbox.files.write.mockImplementation(
        async (path: string, content: string) => {
          if (!path.startsWith(project + "/"))
            throw new Error("outside allowed root");
          data.set(path, content);
        },
      );
      const store = createTerminalRecordStore(local, "u", "scoped-project");
      const saved = await store.save(
        record({ sandboxInstance: terminalSandboxInstance(local) }),
      );
      expect(saved).not.toBeNull();
      expect(
        await createTerminalRecordStore(local, "u", "scoped-project").read(
          "abcdef12",
        ),
      ).toMatchObject({ output: "final result", status: "completed" });
      expect([...data.keys()][0]).toContain(
        `${project}/.hackerai/terminal_execution_records/`,
      );
    },
  );

  it("does not retransmit unchanged output when polling, but persists changes and retries failures", async () => {
    const { sandbox } = sandboxFixture();
    const store = createTerminalRecordStore(sandbox, "u", "polling");
    const handle = createCommandSessionHandle({ kill: async () => true });
    const manager = new PtySessionManager();
    const session = await manager.create("polling", {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "bounded test",
      executionRecord: {
        ...store,
        checkpointOnStart: false,
        pruneOnStart: false,
        sandboxInstance: "e2b:sandbox-one",
        artifactPaths: [],
      },
    });
    try {
      handle.emitText("x".repeat(MAX_BUFFER_BYTES));
      await manager.checkpoint(session);
      const initialBytes = sandbox.files.write.mock.calls.reduce(
        (bytes: number, call: [string, string]) =>
          bytes + Buffer.byteLength(call[1]),
        0,
      );
      for (let i = 0; i < 10; i++) await manager.checkpoint(session);
      expect(
        sandbox.files.write.mock.calls.reduce(
          (bytes: number, call: [string, string]) =>
            bytes + Buffer.byteLength(call[1]),
          0,
        ),
      ).toBe(initialBytes);
      handle.emitText("new evidence");
      sandbox.files.write.mockRejectedValueOnce(new Error("offline"));
      await manager.checkpoint(session);
      expect(session.recordPersistenceFailed).toBe(true);
      await manager.checkpoint(session);
      expect(session.recordPersistenceFailed).toBe(false);
      expect(
        (await store.read(session.sessionId))?.output.endsWith("new evidence"),
      ).toBe(true);
      session.outputPath = "/tmp/new-artifact.txt";
      await manager.checkpoint(session);
      expect((await store.read(session.sessionId))?.artifactPaths).toContain(
        "/tmp/new-artifact.txt",
      );
      await manager.close("polling", session.sessionId);
      expect(await store.read(session.sessionId)).toMatchObject({
        status: "stopped",
        exitReason: "user_cancelled",
      });
    } finally {
      await manager.closeAll("polling");
    }
  });

  it("recovers in a fresh store and isolates user, scope, and sandbox instance", async () => {
    const { sandbox } = sandboxFixture();
    const store = createTerminalRecordStore(sandbox, "user-one", "chat-one");
    await store.save(record());
    expect(
      await createTerminalRecordStore(sandbox, "user-one", "chat-one").read(
        "abcdef12",
      ),
    ).toMatchObject({ output: "final result", exitCode: 0 });
    expect(
      await createTerminalRecordStore(sandbox, "user-two", "chat-one").read(
        "abcdef12",
      ),
    ).toBeNull();
    expect(
      await createTerminalRecordStore(sandbox, "user-one", "chat-two").read(
        "abcdef12",
      ),
    ).toBeNull();
    expect(
      await createTerminalRecordStore(
        { ...sandbox, sandboxId: "sandbox-two" },
        "user-one",
        "chat-one",
      ).read("abcdef12"),
    ).toBeNull();
    expect(await store.read("../../other")).toBeNull();
  });

  it("rejects torn, expired, and mismatched records", async () => {
    const { sandbox, data } = sandboxFixture();
    const store = createTerminalRecordStore(sandbox, "u", "c");
    data.set(store.pathFor("abcdef12"), "{");
    expect(await store.read("abcdef12")).toBeNull();
    await store.save(
      record({ updatedAt: Date.now() - TERMINAL_RECORD_RETENTION_MS - 1 }),
    );
    expect(await store.read("abcdef12")).toBeNull();
    await store.save(record({ sandboxInstance: "e2b:another" }));
    expect(await store.read("abcdef12")).toBeNull();
  });

  it("stops queued retention at shutdown while letting the active batch settle", async () => {
    const { sandbox, data } = sandboxFixture();
    const store = createTerminalRecordStore(sandbox, "u", "shutdown-retention");
    for (let i = 0; i < 12; i++)
      await store.save(
        record({
          session: i.toString(16).padStart(8, "0"),
          updatedAt: 0,
        }),
      );
    let release!: () => void;
    const receipts = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const batchStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    sandbox.files.read.mockImplementation(async (path: string) => {
      started();
      await receipts;
      return data.get(path)!;
    });
    const controller = new AbortController();
    let completed = false;
    const prune = store.prune(controller.signal).then(() => {
      completed = true;
    });
    await batchStarted;
    controller.abort();
    await Promise.resolve();
    expect(completed).toBe(false);
    release();
    await prune;
    expect(sandbox.files.read).toHaveBeenCalledTimes(4);
    expect(sandbox.files.remove).not.toHaveBeenCalled();
    expect(data.size).toBe(12);
    // Aborted work releases the global I/O slots for an unrelated scope.
    const other = createTerminalRecordStore(sandbox, "u", "after-shutdown");
    await other.prune();
  });

  it("cancels a queued prune without waiting for another chat's active I/O", async () => {
    const { sandbox } = sandboxFixture();
    const busy = createTerminalRecordStore(
      sandbox,
      "u",
      "busy-retention-slots",
    );
    for (let i = 0; i < 4; i++)
      await busy.save(record({ session: i.toString(16).padStart(8, "0") }));
    let release!: () => void;
    const receipts = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const allStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let count = 0;
    sandbox.files.read.mockImplementation(async () => {
      if (++count === 4) started();
      await receipts;
      throw new Error("unavailable");
    });
    const active = busy.prune();
    await allStarted;
    const controller = new AbortController();
    const queued = createTerminalRecordStore(
      sandbox,
      "u",
      "queued-shutdown",
    ).prune(controller.signal);
    controller.abort();
    await queued;
    expect(sandbox.files.list).toHaveBeenCalledTimes(1);
    release();
    await active;
    await createTerminalRecordStore(sandbox, "u", "slots-still-usable").prune();
  });

  it("bounds retained records and ignores foreign files", async () => {
    const { sandbox, data } = sandboxFixture();
    const store = createTerminalRecordStore(sandbox, "u", "c");
    for (let i = 0; i < 70; i++)
      await store.save(
        record({
          session: i.toString(16).padStart(8, "0"),
          updatedAt: Date.now() - i,
        }),
      );
    const foreign = store
      .pathFor("abcdef12")
      .replace("abcdef12.json", "user-file.txt");
    data.set(foreign, "keep me");
    await store.prune();
    expect([...data.keys()].filter((p) => p.endsWith(".json"))).toHaveLength(
      64,
    );
    expect(data.get(foreign)).toBe("keep me");
  });

  it.each([false, true])(
    "bounds Windows retention I/O and preserves the retained set (timestamp ties: %s)",
    async (tied) => {
      const { sandbox, data } = sandboxFixture();
      Object.assign(sandbox, {
        sandboxKind: "centrifugo",
        getConnectionId: () => "windows-retention",
        isWindows: () => true,
      });
      const store = createTerminalRecordStore(
        sandbox,
        "u",
        `bounded-retention-${tied}`,
      );
      const now = Date.now();
      for (let i = 0; i < 80; i++) {
        await store.save(
          record({
            session: i.toString(16).padStart(8, "0"),
            sandboxInstance: terminalSandboxInstance(sandbox),
            updatedAt: tied ? now + (i === 79 ? 1 : 0) : now + i,
          }),
        );
      }
      let releaseReads!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseReads = resolve;
      });
      let firstRead!: () => void;
      const readStarted = new Promise<void>((resolve) => {
        firstRead = resolve;
      });
      let activeReads = 0;
      let peakReads = 0;
      sandbox.files.read.mockImplementation(async (path: string) => {
        peakReads = Math.max(peakReads, ++activeReads);
        firstRead();
        await readGate;
        if (Number.parseInt(path.split("/").pop()!, 16) % 4 === 0)
          await Promise.resolve();
        try {
          return data.get(path)!;
        } finally {
          activeReads--;
        }
      });
      let activeRemovals = 0;
      let peakRemovals = 0;
      sandbox.files.remove.mockImplementation(async (path: string) => {
        peakRemovals = Math.max(peakRemovals, ++activeRemovals);
        await Promise.resolve();
        data.delete(path);
        activeRemovals--;
      });

      const pruning = store.prune();
      await readStarted;
      releaseReads();
      await pruning;

      expect(peakReads).toBeLessThanOrEqual(4);
      expect(peakRemovals).toBeLessThanOrEqual(4);
      expect(sandbox.files.read).toHaveBeenCalledTimes(80);
      expect([...data.keys()].sort()).toEqual(
        Array.from({ length: 64 }, (_, i) =>
          store.pathFor(
            (tied ? (i === 63 ? 79 : i) : i + 16).toString(16).padStart(8, "0"),
          ),
        ).sort(),
      );
    },
  );

  it("shares the retention I/O budget across different record directories", async () => {
    const { sandbox, data } = sandboxFixture();
    Object.assign(sandbox, {
      sandboxKind: "centrifugo",
      getConnectionId: () => "shared-windows-retention",
      isWindows: () => true,
    });
    const stores = ["first-retention", "second-retention"].map((scope) =>
      createTerminalRecordStore(sandbox, "u", scope),
    );
    for (const store of stores) {
      for (let i = 0; i < 12; i++) {
        await store.save(
          record({
            session: i.toString(16).padStart(8, "0"),
            sandboxInstance: terminalSandboxInstance(sandbox),
          }),
        );
      }
    }
    let releaseReads!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    let firstRead!: () => void;
    const started = new Promise<void>((resolve) => {
      firstRead = resolve;
    });
    let active = 0;
    let peak = 0;
    sandbox.files.read.mockImplementation(async (path: string) => {
      peak = Math.max(peak, ++active);
      firstRead();
      await gate;
      try {
        return data.get(path)!;
      } finally {
        active--;
      }
    });
    const passes = stores.map((store) => store.prune());
    await started;
    releaseReads();
    await Promise.all(passes);
    expect(peak).toBeLessThanOrEqual(4);
    expect(sandbox.files.read).toHaveBeenCalledTimes(24);
    expect(data.size).toBe(24);
  });

  it("keeps the directory guarded until a failed removal batch has fully settled", async () => {
    jest.useFakeTimers();
    const { sandbox, data } = sandboxFixture();
    Object.assign(sandbox, {
      sandboxKind: "centrifugo",
      getConnectionId: () => "failed-removal-retention",
      isWindows: () => true,
    });
    const store = createTerminalRecordStore(
      sandbox,
      "u",
      "failed-removal-retention",
    );
    for (let i = 0; i < 70; i++) {
      await store.save(
        record({
          session: i.toString(16).padStart(8, "0"),
          sandboxInstance: terminalSandboxInstance(sandbox),
          updatedAt: Date.now() + i,
        }),
      );
    }
    let releaseRemovals!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRemovals = resolve;
    });
    let pendingRemoval!: () => void;
    const started = new Promise<void>((resolve) => {
      pendingRemoval = resolve;
    });
    let removalCalls = 0;
    sandbox.files.remove.mockImplementation(async (path: string) => {
      if (++removalCalls === 1) throw new Error("temporary removal failure");
      pendingRemoval();
      await gate;
      data.delete(path);
    });
    let settled = false;
    const first = store.prune().then(() => {
      settled = true;
    });
    await started;
    await jest.advanceTimersByTimeAsync(61_000);
    const settledBeforeRelease = settled;
    const second = createTerminalRecordStore(
      sandbox,
      "u",
      "failed-removal-retention",
    ).prune();
    await jest.advanceTimersByTimeAsync(0);
    const listingsBeforeRelease = sandbox.files.list.mock.calls.length;
    releaseRemovals();
    await Promise.all([first, second]);
    expect(settledBeforeRelease).toBe(false);
    expect(listingsBeforeRelease).toBe(1);
    expect(sandbox.files.remove).toHaveBeenCalledTimes(6);
    expect(data.size).toBe(65); // Only the locked record remains above retention.
  });

  it("does not overlap a slow retention pass across stores and releases the guard after failure", async () => {
    jest.useFakeTimers();
    const { sandbox, data } = sandboxFixture();
    Object.assign(sandbox, {
      sandboxKind: "centrifugo",
      getConnectionId: () => "slow-windows-retention",
      isWindows: () => true,
    });
    const store = createTerminalRecordStore(sandbox, "u", "slow-retention");
    await store.save(
      record({ sandboxInstance: terminalSandboxInstance(sandbox) }),
    );
    const originalList = sandbox.files.list.getMockImplementation()!;
    let releaseListing!: () => void;
    const listingGate = new Promise<void>((resolve) => {
      releaseListing = resolve;
    });
    let firstList!: () => void;
    const listingStarted = new Promise<void>((resolve) => {
      firstList = resolve;
    });
    sandbox.files.list.mockImplementation(async () => {
      firstList();
      await listingGate;
      throw new Error("temporary listing failure");
    });
    const first = store.prune();
    await listingStarted;
    jest.setSystemTime(Date.now() + 61_000);
    const second = createTerminalRecordStore(
      sandbox,
      "u",
      "slow-retention",
    ).prune();
    await Promise.resolve();
    releaseListing();
    await Promise.all([first, second]);
    expect(sandbox.files.list).toHaveBeenCalledTimes(1);
    expect(data.size).toBe(1);

    sandbox.files.list.mockImplementation(originalList);
    jest.setSystemTime(Date.now() + 61_000);
    await store.prune();
    expect(sandbox.files.list).toHaveBeenCalledTimes(2);
    expect(data.size).toBe(1);
  });

  describe("cleanup interval", () => {
    const MINUTE_MS = 60_000;
    const NODE_SCAN = { stdout: '{"complete":true}', exitCode: 0 };
    const NODE_MISSING = { stdout: '{"unavailable":true}', exitCode: 0 };
    const CMD_REJECTS_SCRIPT = { stdout: "", exitCode: 255 };

    function localFixture(isWindows: () => boolean, scan = NODE_SCAN) {
      const { sandbox, data } = sandboxFixture();
      Object.assign(sandbox, {
        sandboxKind: "centrifugo",
        getConnectionId: () => "cleanup-interval",
        supportsNativeFileRelay: () => true,
        isWindows,
        commands: { run: jest.fn().mockResolvedValue(scan) },
      });
      return { sandbox, data };
    }

    /** One command a minute, each with its own store as the terminal tool does. */
    async function commandEachMinute(
      sandbox: any,
      scope: string,
      minutes: number,
    ) {
      for (let i = 0; i < minutes; i++) {
        await createTerminalRecordStore(sandbox, "u", scope).prune();
        jest.setSystemTime(Date.now() + MINUTE_MS);
      }
    }

    it("downloads Windows records once per 30 minutes and decides removal on that download", async () => {
      jest.useFakeTimers();
      const { sandbox, data } = localFixture(() => true);
      const scope = "windows-interval";
      const store = createTerminalRecordStore(sandbox, "u", scope);
      const save = (i: number, updatedAt: number) =>
        store.save(
          record({
            session: sessionId(i),
            sandboxInstance: terminalSandboxInstance(sandbox),
            updatedAt,
          }),
        );
      // Records 0 and 1 pass seven days between the first and second scan.
      const expiring =
        Date.now() - TERMINAL_RECORD_RETENTION_MS + 20 * MINUTE_MS;
      for (let i = 0; i < 55; i++) await save(i, i < 2 ? expiring : Date.now());

      await commandEachMinute(sandbox, scope, 10);
      expect(sandbox.files.list).toHaveBeenCalledTimes(1);
      expect(sandbox.files.read).toHaveBeenCalledTimes(55);

      await save(1, Date.now()); // Another run is still using this record.
      await commandEachMinute(sandbox, scope, 20);
      expect(sandbox.files.list).toHaveBeenCalledTimes(1);
      expect(sandbox.files.remove).not.toHaveBeenCalled();

      await commandEachMinute(sandbox, scope, 1);
      expect(sandbox.files.list).toHaveBeenCalledTimes(2);
      expect(sandbox.files.read).toHaveBeenCalledTimes(110);
      expect(sandbox.files.remove.mock.calls).toEqual([
        [store.pathFor(sessionId(0))],
      ]);
      expect(data.size).toBe(54);
    });

    it.each([
      ["a Mac or Linux computer", () => localFixture(() => false), 0],
      [
        "a Linux computer without Node",
        () => localFixture(() => false, NODE_MISSING),
        10,
      ],
      [
        "Cloud",
        () => {
          const { sandbox, data } = sandboxFixture();
          sandbox.commands = { run: jest.fn().mockResolvedValue(NODE_SCAN) };
          return { sandbox, data };
        },
        0,
      ],
    ])("still cleans up every minute on %s", async (label, create, reads) => {
      jest.useFakeTimers();
      const { sandbox } = create();
      const scope = `other-interval-${label}`;
      await createTerminalRecordStore(sandbox, "u", scope).save(
        record({ sandboxInstance: terminalSandboxInstance(sandbox) }),
      );
      await commandEachMinute(sandbox, scope, 10);
      expect(sandbox.commands.run).toHaveBeenCalledTimes(10);
      expect(sandbox.files.read).toHaveBeenCalledTimes(reads);

      // The clock now sits on the next deadline; one millisecond earlier waits.
      jest.setSystemTime(Date.now() - 1);
      await createTerminalRecordStore(sandbox, "u", scope).prune();
      expect(sandbox.commands.run).toHaveBeenCalledTimes(10);
      expect(sandbox.files.read).toHaveBeenCalledTimes(reads);
    });

    it("does not wait 30 minutes for the first Windows scan when the platform is detected late", async () => {
      jest.useFakeTimers();
      // Without a declared platform, isWindows() turns true only after a
      // shell probe, which can settle after the first command's cleanup.
      let detected = false;
      const { sandbox } = localFixture(() => detected, CMD_REJECTS_SCRIPT);
      const scope = "late-platform";
      await createTerminalRecordStore(sandbox, "u", scope).save(
        record({ sandboxInstance: terminalSandboxInstance(sandbox) }),
      );
      await commandEachMinute(sandbox, scope, 1);
      expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
      expect(sandbox.files.list).not.toHaveBeenCalled();

      detected = true;
      await commandEachMinute(sandbox, scope, 10);
      expect(sandbox.files.list).toHaveBeenCalledTimes(1);
      expect(sandbox.files.read).toHaveBeenCalledTimes(1);
      expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
    });
  });

  it("retains the tail of an oversized chunk and the final exit after handle removal", async () => {
    const { sandbox } = sandboxFixture();
    const store = createTerminalRecordStore(sandbox, "u", "c");
    const manager = new PtySessionManager();
    const handle = createCommandSessionHandle({ kill: async () => true });
    const session = await manager.create("c", {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "bounded test",
      executionRecord: {
        ...store,
        sandboxInstance: "e2b:sandbox-one",
        artifactPaths: ["/tmp/partial.json"],
      },
    });
    handle.setPid(123);
    handle.emitText("x".repeat(MAX_BUFFER_BYTES + 100) + "FINAL_EVIDENCE");
    handle.resolveExit(0);
    await Promise.resolve();
    await manager.forget("c", session.sessionId);
    expect(manager.get("c", session.sessionId)).toBeUndefined();
    const saved = await store.read(session.sessionId);
    expect(saved).toMatchObject({
      status: "completed",
      exitCode: 0,
      pid: 123,
      outputTruncated: true,
      artifactPaths: ["/tmp/partial.json"],
    });
    expect(saved?.output).toHaveLength(MAX_BUFFER_BYTES);
    expect(saved?.output.endsWith("FINAL_EVIDENCE")).toBe(true);
  });

  it("periodically restores a quiet record removed by retention", async () => {
    jest.useFakeTimers();
    const { sandbox, data } = sandboxFixture();
    const store = createTerminalRecordStore(sandbox, "u", "quiet-record");
    const handle = createCommandSessionHandle({ kill: async () => true });
    const manager = new PtySessionManager();
    const session = await manager.create("quiet-record", {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "bounded test",
      executionRecord: {
        ...store,
        checkpointOnStart: false,
        pruneOnStart: false,
        sandboxInstance: "e2b:sandbox-one",
        artifactPaths: [],
      },
    });
    try {
      await manager.checkpoint(session);
      data.delete(store.pathFor(session.sessionId));
      await jest.advanceTimersByTimeAsync(60_000);
      await manager.checkpoint(session);
      expect(await store.read(session.sessionId)).toMatchObject({
        status: "running",
        updatedAt: Date.now(),
      });
    } finally {
      await manager.closeAll("quiet-record");
    }
  });

  it("distinguishes cancellation from completion while retaining partial evidence", async () => {
    const { sandbox } = sandboxFixture();
    const store = createTerminalRecordStore(sandbox, "u", "c");
    const kill = jest.fn(async () => true);
    const handle = createCommandSessionHandle({ kill });
    const manager = new PtySessionManager();
    const session = await manager.create("c", {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "bounded test",
      executionRecord: {
        ...store,
        sandboxInstance: "e2b:sandbox-one",
        artifactPaths: [],
      },
    });
    handle.emitText("partial evidence");
    await manager.close("c", session.sessionId);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(await store.read(session.sessionId)).toMatchObject({
      status: "stopped",
      exitReason: "user_cancelled",
      output: "partial evidence",
    });
  });

  it("reports persistence failure without failing command execution", async () => {
    const { sandbox } = sandboxFixture();
    sandbox.files.write.mockRejectedValue(new Error("offline"));
    expect(
      await createTerminalRecordStore(sandbox, "u", "c").save(record()),
    ).toBeNull();
  });

  describe("after a Desktop stop-unconfirmed checkpoint", () => {
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    const completedSnapshot = {
      diagnostic_version: 1,
      snapshot_status_v1: "completed",
      started_within_60s_v1: true,
      snapshot_changed_since_stop_v1: false,
    };

    it.each<[string, Partial<TerminalExecutionRecord>, boolean]>([
      ["only the timestamp", {}, false],
      ["output under the same status", { output: "more output" }, true],
      ["status", { status: "completed" }, true],
    ])(
      "compares follow-ups with the refused snapshot when %s changes",
      async (_label, change, changed) => {
        const { store, writes, followUps } = desktopStoreFixture();
        const refused = record({ status: "running", updatedAt: 1 });
        const first = store.save(refused);
        writes.shift()!.reject(stopUnconfirmed());
        expect(await first).toBeNull();
        const blocked = store.save({ ...refused, updatedAt: 2, ...change });
        writes.shift()!.reject(stopUnconfirmed());
        expect(await blocked).toBeNull();
        const saved = store.save({ ...refused, updatedAt: 3, ...change });
        writes.shift()!.resolve();
        expect(await saved).toMatch(/\/abcdef12\.json$/);
        expect(followUps().map(([, fields]) => fields)).toEqual(
          ["blocked_again", "saved"].map((outcome) => ({
            diagnostic_version: 1,
            outcome,
            snapshot_status_v1: change.status ?? "running",
            started_within_60s_v1: true,
            snapshot_changed_since_stop_v1: changed,
          })),
        );
      },
    );

    it("compares with the first refused snapshot, not an intermediate one", async () => {
      const { store, writes, followUps } = desktopStoreFixture();
      for (const output of ["original", "intermediate"]) {
        const blocked = store.save(record({ output }));
        writes.shift()!.reject(stopUnconfirmed());
        expect(await blocked).toBeNull();
      }
      const saved = store.save(record({ output: "original" }));
      writes.shift()!.resolve();
      expect(await saved).toMatch(/\/abcdef12\.json$/);
      expect(followUps().map(([, fields]) => fields)).toEqual([
        {
          ...completedSnapshot,
          outcome: "blocked_again",
          snapshot_changed_since_stop_v1: true,
        },
        { ...completedSnapshot, outcome: "saved" },
      ]);
    });

    it("hashes only the first refusal and reported follow-ups", async () => {
      const { store, writes, followUps } = desktopStoreFixture();
      const hash = jest.spyOn(crypto, "createHash");
      const save = async (blocked: boolean, session = "abcdef12") => {
        const pending = store.save(record({ session }));
        if (blocked) writes.shift()!.reject(stopUnconfirmed());
        else writes.shift()!.resolve();
        await pending;
        return hash.mock.calls.length;
      };
      expect(await save(false)).toBe(0); // Ordinary save.
      expect(await save(true)).toBe(1); // First refusal.
      expect(await save(true, "12345678")).toBe(1); // Another session.
      expect(await save(false, "12345678")).toBe(1);
      expect(await save(true)).toBe(2); // Reported blocked_again.
      expect(await save(true)).toBe(2);
      expect(await save(false)).toBe(3); // Reported saved.
      expect(await save(true)).toBe(3);
      expect(await save(false)).toBe(3);
      expect(followUps()).toHaveLength(2);
    });

    it.each([
      ["the first refusal", 1],
      ["a follow-up", 2],
    ])(
      "omits the comparison and keeps the save when hashing fails for %s",
      async (_label, failingCall) => {
        const { store, writes, followUps } = desktopStoreFixture();
        const createHash = crypto.createHash;
        let calls = 0;
        jest.spyOn(crypto, "createHash").mockImplementation((...args) => {
          if (++calls === failingCall) throw new Error("hash unavailable");
          return createHash(...args);
        });
        const first = store.save(record());
        writes.shift()!.reject(stopUnconfirmed());
        expect(await first).toBeNull();
        const saved = store.save(record());
        writes.shift()!.resolve();
        expect(await saved).toMatch(/\/abcdef12\.json$/);
        expect(followUps()).toStrictEqual([
          [
            FOLLOW_UP_EVENT,
            {
              diagnostic_version: 1,
              outcome: "saved",
              snapshot_status_v1: "completed",
              started_within_60s_v1: true,
            },
          ],
        ]);
      },
    );

    it("measures the validated snapshot at save start relative to the first refusal", async () => {
      jest.useFakeTimers();
      const { store, writes, followUps } = desktopStoreFixture();
      const first = store.save(record());
      jest.advanceTimersByTime(10_000);
      writes.shift()!.reject(stopUnconfirmed());
      expect(await first).toBeNull();

      jest.advanceTimersByTime(59_999);
      const snapshot = record({
        status: "running",
        exitCode: null,
        exitReason: null,
      });
      const blocked = store.save(snapshot);
      snapshot.status = "failed";
      jest.advanceTimersByTime(1);
      writes.shift()!.reject(stopUnconfirmed());
      expect(await blocked).toBeNull();

      const saved = store.save(record({ status: "stopped" }));
      writes.shift()!.resolve();
      expect(await saved).toMatch(/abcdef12\.json$/);
      expect(followUps()).toEqual([
        [
          FOLLOW_UP_EVENT,
          {
            diagnostic_version: 1,
            outcome: "blocked_again",
            snapshot_status_v1: "running",
            started_within_60s_v1: true,
            snapshot_changed_since_stop_v1: true,
          },
        ],
        [
          FOLLOW_UP_EVENT,
          {
            diagnostic_version: 1,
            outcome: "saved",
            snapshot_status_v1: "stopped",
            started_within_60s_v1: false,
            snapshot_changed_since_stop_v1: true,
          },
        ],
      ]);
    });

    it("marks the failure and reports each later outcome of that session once", async () => {
      const { store, writes, followUps, reportedFailure } =
        desktopStoreFixture();
      const first = store.save(record());
      writes.shift()!.reject(stopUnconfirmed());
      expect(await first).toBeNull();
      expect(reportedFailure("abcdef12")).toMatchObject({
        desktop_stop_unconfirmed: true,
      });

      for (let attempt = 0; attempt < 2; attempt++) {
        const blocked = store.save(record());
        writes.shift()!.reject(stopUnconfirmed());
        expect(await blocked).toBeNull();
      }
      // Another session's success is not evidence about the marked one.
      const other = store.save(record({ session: "12345678" }));
      writes.shift()!.resolve();
      expect(await other).toMatch(/\/12345678\.json$/);
      expect(followUps()).toEqual([
        [FOLLOW_UP_EVENT, { ...completedSnapshot, outcome: "blocked_again" }],
      ]);

      const saved = store.save(record());
      writes.shift()!.resolve();
      expect(await saved).toMatch(/\/abcdef12\.json$/);
      // Measurement ends at the first success; later outcomes add nothing.
      const blockedLater = store.save(record());
      writes.shift()!.reject(stopUnconfirmed());
      expect(await blockedLater).toBeNull();
      const savedLater = store.save(record());
      writes.shift()!.resolve();
      expect(await savedLater).toMatch(/\/abcdef12\.json$/);
      expect(followUps()).toEqual([
        [FOLLOW_UP_EVENT, { ...completedSnapshot, outcome: "blocked_again" }],
        [FOLLOW_UP_EVENT, { ...completedSnapshot, outcome: "saved" }],
      ]);
    });

    it.each([
      [
        "an unmarked error with the same text",
        () => ({ isDesktop: true }),
        () =>
          Object.assign(new Error("desktop_stop_unconfirmed"), {
            desktopStopUnconfirmed: true,
          }),
      ],
      [
        "a non-Desktop local host",
        () => ({ isDesktop: false }),
        stopUnconfirmed,
      ],
      ["an unknown host kind", () => ({}), stopUnconfirmed],
      [
        "connection metadata that becomes unreadable",
        (() => {
          let reads = 0;
          // The store reads identity once at creation, then disconnects.
          return () => {
            if (reads++ > 0) throw new Error("disconnected");
            return { isDesktop: true };
          };
        })(),
        stopUnconfirmed,
      ],
    ])("ignores %s", async (_label, connectionInfo, failure) => {
      const { store, writes, followUps, reportedFailure } =
        desktopStoreFixture(connectionInfo);
      const first = store.save(record());
      writes.shift()!.reject(failure());
      expect(await first).toBeNull();
      expect(reportedFailure("abcdef12")).not.toHaveProperty(
        "desktop_stop_unconfirmed",
      );
      const saved = store.save(record());
      writes.shift()!.resolve();
      expect(await saved).toMatch(/\/abcdef12\.json$/);
      expect(followUps()).toEqual([]);
    });

    it("ignores a cloud failure carrying the marker", async () => {
      const { sandbox } = sandboxFixture();
      const info = jest.spyOn(phLogger, "info").mockImplementation(() => {});
      const store = createTerminalRecordStore(sandbox, "u", "cloud");
      sandbox.files.write.mockRejectedValueOnce(stopUnconfirmed());
      expect(await store.save(record())).toBeNull();
      store.reportCheckpointIssue({
        terminalSessionId: "abcdef12",
        sessionKind: "command",
        reason: "save_unacknowledged",
      });
      expect(info.mock.calls[0][1]).not.toHaveProperty(
        "desktop_stop_unconfirmed",
      );
      expect(await store.save(record())).toMatch(/\/abcdef12\.json$/);
      expect(
        info.mock.calls.filter(([message]) => message === FOLLOW_UP_EVENT),
      ).toEqual([]);
    });

    it("counts only saves begun after the mark, for the first marked session", async () => {
      const { store, writes, followUps } = desktopStoreFixture();
      const marking = store.save(record());
      const overlappingBlocked = store.save(record());
      const overlappingSaved = store.save(record());
      writes.shift()!.reject(stopUnconfirmed());
      expect(await marking).toBeNull();
      writes.shift()!.reject(stopUnconfirmed());
      expect(await overlappingBlocked).toBeNull();
      writes.shift()!.resolve();
      expect(await overlappingSaved).toMatch(/\/abcdef12\.json$/);
      expect(followUps()).toEqual([]);

      // A second marked session does not take over the slot.
      const otherMarked = store.save(record({ session: "12345678" }));
      writes.shift()!.reject(stopUnconfirmed());
      expect(await otherMarked).toBeNull();
      const otherSaved = store.save(record({ session: "12345678" }));
      writes.shift()!.resolve();
      expect(await otherSaved).toMatch(/\/12345678\.json$/);
      expect(followUps()).toEqual([]);

      const saved = store.save(record());
      writes.shift()!.resolve();
      expect(await saved).toMatch(/\/abcdef12\.json$/);
      expect(followUps()).toEqual([
        [FOLLOW_UP_EVENT, { ...completedSnapshot, outcome: "saved" }],
      ]);
    });

    it("keeps save results when the logger throws", async () => {
      const { store, writes, info } = desktopStoreFixture();
      info.mockImplementation(() => {
        throw new Error("logger offline");
      });
      const first = store.save(record());
      writes.shift()!.reject(stopUnconfirmed());
      expect(await first).toBeNull();
      const blocked = store.save(record());
      writes.shift()!.reject(stopUnconfirmed());
      expect(await blocked).toBeNull();
      const saved = store.save(record());
      writes.shift()!.resolve();
      expect(await saved).toMatch(/\/abcdef12\.json$/);
      expect(
        info.mock.calls.filter(([message]) => message === FOLLOW_UP_EVENT),
      ).toHaveLength(2);
    });
  });

  describe("retention path-conversion failures", () => {
    afterEach(() => jest.restoreAllMocks());

    it("reports once, counting only reads begun after the first failure was observed", async () => {
      const { sandbox, data, store, reads, events, save } =
        retentionFixture("path-failure-mixed");
      const expired = { updatedAt: 0 };
      // Listing order fixes the batches of four: [0-3] [4-7] [notes,9-11] [12].
      await save(0);
      await save(1, expired);
      await save(2);
      await save(3, expired);
      for (const i of [4, 5, 6, 7]) await save(i, i === 4 ? {} : expired);
      const notes = store.pathFor(sessionId(0)).replace(/[^/]+$/, "notes.txt");
      data.set(notes, "user file");
      await save(9);
      await save(10, { sandboxInstance: "e2b:another" });
      await save(11);
      await save(12);
      data.set(store.pathFor(sessionId(6)), "{");
      // First batch: reads already begun when 1 fails must not count later.
      for (const i of [0, 2, 3]) reads.set(sessionId(i), "late");
      reads.set(sessionId(1), pathFailure(VALID_UUID));
      reads.set(sessionId(5), pathFailure(LATER_UUID, "desktop_shared"));
      reads.set(sessionId(7), pathFailure(VALID_UUID, "local_shared"));
      reads.set(sessionId(11), new Error("offline"));

      await store.prune();

      expect(events()).toEqual([
        [
          PATH_FAILURE_EVENT,
          {
            diagnostic_version: 1,
            first_command_id: VALID_UUID,
            path_failures: 2,
            later_reads: 8, // 4-7, 9-12; never the foreign file.
            later_valid_records: 3, // 4, 9, 12
          },
        ],
      ]);
      // Failed reads are not expiry evidence; the readable expired record goes.
      expect(sandbox.files.remove.mock.calls).toEqual([
        [store.pathFor(sessionId(3))],
      ]);
      expect(data.has(store.pathFor(sessionId(1)))).toBe(true);
      expect(data.has(store.pathFor(sessionId(5)))).toBe(true);
      expect(data.get(notes)).toBe("user file");
    });

    it("reports zero later reads when the failure is in the final batch", async () => {
      const { data, store, reads, events, save } =
        retentionFixture("path-failure-final");
      for (let i = 0; i < 3; i++) await save(i);
      reads.set(sessionId(1), pathFailure());
      for (const i of [0, 2]) reads.set(sessionId(i), "late");
      await store.prune();
      expect(events()).toEqual([
        [
          PATH_FAILURE_EVENT,
          {
            diagnostic_version: 1,
            first_command_id: VALID_UUID,
            path_failures: 1,
            later_reads: 0,
            later_valid_records: 0,
          },
        ],
      ]);
      expect(data.size).toBe(3);
    });

    it("defers only this prune after the first Desktop stop-refused path failure", async () => {
      const { sandbox, data, store, reads, info, events, save } =
        retentionFixture("path-failure-stop-refusal");
      const refused = (commandId: string) =>
        markDesktopStopUnconfirmed(pathFailure(commandId));
      // Listing order fixes the batches of four: [0-3] [4-7] [8-11] [12].
      for (let i = 0; i < 13; i++)
        await save(i, [3, 5, 11].includes(i) ? { updatedAt: 0 } : {});
      data.set(store.pathFor(sessionId(9)), "{");
      // Marked errors that are not path failures do not start the count.
      reads.set(sessionId(0), markDesktopStopUnconfirmed(new Error("offline")));
      reads.set(sessionId(1), pathFailure(VALID_UUID));
      reads.set(
        sessionId(2),
        markDesktopStopUnconfirmed(pathFailure(VALID_UUID, "local_shared")),
      );
      // Peers already in flight when 5 is refused finish after it.
      for (const i of [4, 6, 7]) reads.set(sessionId(i), "late");
      reads.set(sessionId(5), refused(LATER_UUID));
      reads.set(sessionId(10), refused(LATER_UUID)); // Never read.
      const paths = (from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, i) => [
          store.pathFor(sessionId(from + i)),
        ]);

      await store.prune();

      // No read starts after the refusal, but begun peers settle before the
      // summary: 4, 6 and 7 finish after 5 and still count as valid.
      expect(sandbox.files.read.mock.calls).toEqual(paths(0, 7));
      expect(events()).toEqual([
        [
          PATH_FAILURE_EVENT,
          {
            diagnostic_version: 1,
            first_command_id: VALID_UUID,
            path_failures: 2, // 1, 5
            later_reads: 4, // 4-7
            later_valid_records: 3, // 4, 6, 7
            reads_after_stop_refusal_v1: 0,
            valid_records_after_stop_refusal_v1: 0,
          },
        ],
      ]);
      // Even the readable expired record 3 waits for a later pass.
      expect(sandbox.files.remove).not.toHaveBeenCalled();
      expect(data.size).toBe(13);

      // Recovery reads are not deferred, including a refused one.
      await expect(store.read(sessionId(8))).resolves.toMatchObject({
        session: sessionId(8),
      });
      await expect(store.read(sessionId(5))).resolves.toBeNull();
      await store.prune(); // Throttled: the deferral does not retry at once.
      expect(sandbox.files.list).toHaveBeenCalledTimes(1);

      // The next pass after the throttle is not latched by the deferral.
      jest.useFakeTimers();
      jest.setSystemTime(Date.now() + 61_000);
      reads.clear();
      sandbox.files.read.mockClear();
      await store.prune();
      expect(sandbox.files.read.mock.calls).toEqual(paths(0, 12));
      expect(sandbox.files.remove.mock.calls).toEqual([
        [store.pathFor(sessionId(3))],
        [store.pathFor(sessionId(5))],
        [store.pathFor(sessionId(11))],
      ]);
      expect(data.size).toBe(10);
      expect(info.mock.calls.map(([message]) => message)).toEqual([
        PATH_FAILURE_EVENT,
      ]);
    });

    it("reports zero reads and skips removal after a stop refusal in the final batch", async () => {
      const { sandbox, data, store, reads, events, save } = retentionFixture(
        "path-failure-stop-refusal-final",
      );
      for (let i = 0; i < 3; i++)
        await save(i, i === 2 ? { updatedAt: 0 } : {});
      reads.set(sessionId(1), markDesktopStopUnconfirmed(pathFailure()));
      for (const i of [0, 2]) reads.set(sessionId(i), "late");
      await store.prune();
      expect(events()).toEqual([
        [
          PATH_FAILURE_EVENT,
          {
            diagnostic_version: 1,
            first_command_id: VALID_UUID,
            path_failures: 1,
            later_reads: 0,
            later_valid_records: 0,
            reads_after_stop_refusal_v1: 0,
            valid_records_after_stop_refusal_v1: 0,
          },
        ],
      ]);
      // The readable expired record 2 settled after the refusal; keep it.
      expect(sandbox.files.read).toHaveBeenCalledTimes(3);
      expect(sandbox.files.remove).not.toHaveBeenCalled();
      expect(data.size).toBe(3);
    });

    it("omits stop-refusal counts outside a Desktop connection", async () => {
      const { sandbox, store, reads, events, save } = retentionFixture(
        "path-failure-stop-refusal-relay",
      );
      sandbox.getConnectionInfo = () => ({
        connectionId: "windows-path-retention",
        isDesktop: false,
      });
      for (let i = 0; i < 6; i++)
        await save(i, i === 5 ? { updatedAt: 0 } : {});
      reads.set(sessionId(0), markDesktopStopUnconfirmed(pathFailure()));
      await store.prune();
      // Without a Desktop connection the marker does not defer retention.
      expect(sandbox.files.remove.mock.calls).toEqual([
        [store.pathFor(sessionId(5))],
      ]);
      expect(events()).toEqual([
        [
          PATH_FAILURE_EVENT,
          {
            diagnostic_version: 1,
            first_command_id: VALID_UUID,
            path_failures: 1,
            later_reads: 2,
            later_valid_records: 2,
          },
        ],
      ]);
    });

    it("reports only observed failures when cancellation cuts the scan short", async () => {
      const { sandbox, store, events, save } =
        retentionFixture("path-failure-abort");
      for (let i = 0; i < 9; i++) await save(i, { updatedAt: 0 });
      const controller = new AbortController();
      sandbox.files.read.mockImplementationOnce(async () => {
        await Promise.resolve();
        controller.abort();
        throw pathFailure();
      });
      await store.prune(controller.signal);
      expect(sandbox.files.read).toHaveBeenCalledTimes(4);
      expect(sandbox.files.remove).not.toHaveBeenCalled();
      expect(events()).toEqual([
        [
          PATH_FAILURE_EVENT,
          {
            diagnostic_version: 1,
            first_command_id: VALID_UUID,
            path_failures: 1,
            later_reads: 0,
            later_valid_records: 0,
          },
        ],
      ]);
    });

    it.each<[string, () => Error]>([
      [
        "a missing command ID",
        () =>
          new NativePathResolutionError("command_failed", {
            receiverMode: "desktop_isolated",
          }),
      ],
      ["an invalid command ID", () => pathFailure("not-a-command-id")],
      [
        "a local shared receiver",
        () => pathFailure(VALID_UUID, "local_shared"),
      ],
      [
        "another conversion failure",
        () => pathFailure(VALID_UUID, "desktop_isolated", "empty_output"),
      ],
      [
        "an ordinary error with the same message",
        () =>
          new Error("Failed to resolve the Windows file path through Git Bash"),
      ],
      // Stop-refusal markers on non-qualifying failures must not defer.
      [
        "a marked failure without a command ID",
        () =>
          markDesktopStopUnconfirmed(
            new NativePathResolutionError("command_failed", {
              receiverMode: "desktop_isolated",
            }),
          ),
      ],
      [
        "a marked invalid command ID",
        () => markDesktopStopUnconfirmed(pathFailure("not-a-command-id")),
      ],
      [
        "a marked other conversion failure",
        () =>
          markDesktopStopUnconfirmed(
            pathFailure(VALID_UUID, "desktop_isolated", "empty_output"),
          ),
      ],
    ])("does not report %s", async (label, failure) => {
      const { sandbox, data, store, reads, events, save } = retentionFixture(
        `path-failure-ignored-${label}`,
      );
      for (let i = 0; i < 6; i++)
        await save(i, i === 0 || i === 5 ? { updatedAt: 0 } : {});
      reads.set(sessionId(0), failure());
      await store.prune();
      expect(sandbox.files.read).toHaveBeenCalledTimes(6);
      expect(events()).toEqual([]);
      // The failed read is not expiry evidence; the readable expired one goes.
      expect(sandbox.files.remove.mock.calls).toEqual([
        [store.pathFor(sessionId(5))],
      ]);
      expect(data.size).toBe(5);
    });

    it("does not report a cloud failure", async () => {
      const { sandbox, store, reads, events, save } = retentionFixture(
        "path-failure-cloud",
        false,
      );
      for (let i = 0; i < 6; i++) await save(i);
      reads.set(sessionId(0), pathFailure());
      await store.prune();
      expect(sandbox.files.read).toHaveBeenCalledTimes(6);
      expect(events()).toEqual([]);
    });

    it("does not report a recovery read or carry it into retention", async () => {
      const { sandbox, store, reads, events, save } = retentionFixture(
        "path-failure-recovery",
      );
      for (let i = 0; i < 6; i++) await save(i);
      reads.set(sessionId(0), pathFailure());
      expect(await store.read(sessionId(0))).toBeNull();
      reads.clear();
      await store.prune();
      expect(sandbox.files.read).toHaveBeenCalledTimes(7);
      expect(events()).toEqual([]);
    });

    it("keeps cleanup when the logger throws", async () => {
      jest.useFakeTimers();
      const { sandbox, data, store, reads, info, events, save } =
        retentionFixture("path-failure-logger");
      info.mockImplementation(() => {
        throw new Error("logger offline");
      });
      for (let i = 0; i < 6; i++)
        await save(i, i === 5 ? { updatedAt: 0 } : {});
      reads.set(sessionId(0), pathFailure());
      await expect(store.prune()).resolves.toBeUndefined();
      expect(events()).toHaveLength(1);
      expect(sandbox.files.remove.mock.calls).toEqual([
        [store.pathFor(sessionId(5))],
      ]);
      expect(data.size).toBe(5);
      // The directory guard was released: a later pass runs again.
      jest.setSystemTime(Date.now() + 30 * 60_000);
      await createTerminalRecordStore(
        sandbox,
        "u",
        "path-failure-logger",
      ).prune();
      expect(sandbox.files.list).toHaveBeenCalledTimes(2);
    });
  });

  describe("retention removals after a Desktop stop refusal", () => {
    afterEach(() => jest.restoreAllMocks());

    const refused = (commandId?: string) =>
      markDesktopStopUnconfirmed(pathFailure(commandId));

    it("counts later starts and resolutions without counting in-flight siblings", async () => {
      const { sandbox, store, info, save } =
        retentionFixture("remove-stop-later");
      for (let i = 0; i < 7; i++) await save(i, { updatedAt: 0 });
      // Four removals start together. Only the last three start after the refusal.
      sandbox.files.remove
        .mockRejectedValueOnce(new Error("offline"))
        .mockRejectedValueOnce(refused())
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(refused(LATER_UUID))
        .mockRejectedValueOnce(refused(LATER_UUID))
        .mockRejectedValueOnce(new Error("offline"));

      await store.prune();

      expect(sandbox.files.remove.mock.calls).toEqual(
        Array.from({ length: 7 }, (_, i) => [store.pathFor(sessionId(i))]),
      );
      expect(info.mock.calls).toEqual([
        [
          REMOVE_STOP_EVENT,
          {
            diagnostic_version: 1,
            first_command_id: VALID_UUID,
            later_removals: 3,
            later_resolved: 1,
          },
        ],
      ]);
    });

    it("reports zero later starts on cancellation even when logging fails", async () => {
      const { sandbox, store, info, save } =
        retentionFixture("remove-stop-abort");
      for (let i = 0; i < 6; i++) await save(i, { updatedAt: 0 });
      const controller = new AbortController();
      info.mockImplementation(() => {
        throw new Error("logger offline");
      });
      sandbox.files.remove
        .mockRejectedValueOnce(refused())
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => {
          controller.abort();
        });

      await expect(store.prune(controller.signal)).resolves.toBeUndefined();

      expect(sandbox.files.remove).toHaveBeenCalledTimes(4);
      expect(info.mock.calls).toEqual([
        [
          REMOVE_STOP_EVENT,
          {
            diagnostic_version: 1,
            first_command_id: VALID_UUID,
            later_removals: 0,
            later_resolved: 0,
          },
        ],
      ]);
    });

    it.each<[string, () => Error, boolean]>([
      ["an ordinary removal error", () => new Error("offline"), true],
      ["an unmarked path failure", () => pathFailure(), true],
      [
        "a marked error that is not a path failure",
        () => markDesktopStopUnconfirmed(new Error("offline")),
        true,
      ],
      ["a marked invalid command ID", () => refused("not-a-command-id"), true],
      [
        "a marked local receiver",
        () =>
          markDesktopStopUnconfirmed(pathFailure(VALID_UUID, "local_shared")),
        true,
      ],
      ["a connection that is not Desktop", () => refused(), false],
    ])("does not report %s", async (label, failure, isDesktop) => {
      const { sandbox, data, store, info, save } = retentionFixture(
        `remove-stop-ignored-${label}`,
      );
      sandbox.getConnectionInfo = () => ({
        connectionId: "windows-path-retention",
        isDesktop,
      });
      for (let i = 0; i < 6; i++) await save(i, { updatedAt: 0 });
      sandbox.files.remove.mockRejectedValueOnce(failure());
      await store.prune();
      expect(sandbox.files.remove).toHaveBeenCalledTimes(6);
      expect(data.size).toBe(1); // Only the failed removal remains.
      expect(info).not.toHaveBeenCalled();
    });
  });

  it("does not delay cancellation on slow persistence and coalesces the final state", async () => {
    jest.useFakeTimers();
    let release!: () => void;
    const slowWrite = new Promise<void>((resolve) => {
      release = resolve;
    });
    const saved: TerminalExecutionRecord[] = [];
    const save = jest.fn(async (value: TerminalExecutionRecord) => {
      saved.push(value);
      if (saved.length === 1) await slowWrite;
      return "/tmp/receipt.json";
    });
    const kill = jest.fn(async () => true);
    const handle = createCommandSessionHandle({ kill });
    const manager = new PtySessionManager();
    try {
      const session = await manager.create("c", {
        createHandle: async () => handle,
        cols: 120,
        rows: 30,
        kind: "command",
        sandboxIdentity: "e2b",
        originalCommand: "test",
        executionRecord: {
          sandboxInstance: "e2b:one",
          artifactPaths: [],
          save,
          prune: async () => {},
        },
      });
      handle.emitText("partial evidence");
      const closing = manager.close("c", session.sessionId);
      expect(kill).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(2100);
      await closing;
      expect(session.recordPersistenceFailed).toBe(false);
      expect(session.recordPersistenceStatus).toBe("pending");
      release();
      await jest.advanceTimersByTimeAsync(0);
      expect(saved.at(-1)).toMatchObject({
        status: "stopped",
        exitReason: "user_cancelled",
        output: "partial evidence",
      });
      expect(save.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      release();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it("defers the start checkpoint for fast commands and persists running state after the delay", async () => {
    jest.useFakeTimers();
    const { sandbox } = sandboxFixture();
    const store = createTerminalRecordStore(sandbox, "u", "deferred-start");
    const manager = new PtySessionManager();
    try {
      // Fast command completes before START_CHECKPOINT_DELAY_MS: only one write.
      const fastHandle = createCommandSessionHandle({ kill: async () => true });
      const fastSession = await manager.create("deferred-start", {
        createHandle: async () => fastHandle,
        cols: 120,
        rows: 30,
        kind: "command",
        sandboxIdentity: "e2b",
        originalCommand: "echo fast",
        executionRecord: {
          ...store,
          pruneOnStart: false,
          sandboxInstance: "e2b:sandbox-one",
          artifactPaths: [],
        },
      });
      await jest.advanceTimersByTimeAsync(100);
      expect(sandbox.files.write).not.toHaveBeenCalled();
      fastHandle.emitText("fast\n");
      fastHandle.resolveExit(0);
      await jest.advanceTimersByTimeAsync(0);
      await manager.forget("deferred-start", fastSession.sessionId);
      expect(sandbox.files.write).toHaveBeenCalledTimes(1);
      expect(await store.read(fastSession.sessionId)).toMatchObject({
        status: "completed",
        exitCode: 0,
        output: "fast\n",
      });

      // Slow command persists a running checkpoint once the delay elapses.
      sandbox.files.write.mockClear();
      const slowHandle = createCommandSessionHandle({ kill: async () => true });
      const slowSession = await manager.create("deferred-start", {
        createHandle: async () => slowHandle,
        cols: 120,
        rows: 30,
        kind: "command",
        sandboxIdentity: "e2b",
        originalCommand: "sleep 10",
        executionRecord: {
          ...store,
          pruneOnStart: false,
          sandboxInstance: "e2b:sandbox-one",
          artifactPaths: [],
        },
      });
      await jest.advanceTimersByTimeAsync(START_CHECKPOINT_DELAY_MS);
      expect(sandbox.files.write).toHaveBeenCalledTimes(1);
      expect(await store.read(slowSession.sessionId)).toMatchObject({
        status: "running",
        exitCode: null,
      });
      slowHandle.resolveExit(0);
      await jest.advanceTimersByTimeAsync(0);
      await manager.forget("deferred-start", slowSession.sessionId);
      expect(sandbox.files.write).toHaveBeenCalledTimes(2);
      expect(await store.read(slowSession.sessionId)).toMatchObject({
        status: "completed",
        exitCode: 0,
      });
    } finally {
      await manager.closeAll("deferred-start");
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it("compresses >=1 KiB E2B terminal checkpoint writes with gzip", async () => {
    const { sandbox } = sandboxFixture();
    const store = createTerminalRecordStore(sandbox, "u", "e2b-gzip-scope");
    const savedPath = await store.save(
      record({
        session: "deadbeef",
        output: "nmap scan output line 192.168.1.1 open tcp/443\n".repeat(120),
      }),
    );
    expect(savedPath).toBeTruthy();
    expect(sandbox.files.write).toHaveBeenCalledWith(
      savedPath,
      expect.any(String),
      expect.objectContaining({
        gzip: true,
        signal: expect.any(AbortSignal),
      }),
    );
  });
});
