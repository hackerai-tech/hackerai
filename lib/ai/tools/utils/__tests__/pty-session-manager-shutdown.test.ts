import { createCommandSessionHandle } from "../command-session-handle";
import {
  PtySessionManager,
  type PtyCloseWaitPhase,
  type PtyRecordDrainCounts,
} from "../pty-session-manager";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe("terminal record work at response shutdown", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it("does not abort or wait for a later response on the same chat", async () => {
    const manager = new PtySessionManager();
    const firstReceipt = deferred();
    const laterReceipt = deferred();
    let laterSignal: AbortSignal | undefined;
    const create = (prune: (signal?: AbortSignal) => Promise<void>) =>
      manager.create("same-chat", {
        createHandle: async () => ({
          pid: 123,
          onData: () => () => {},
          exited: Promise.resolve({ exitCode: 0 }),
          kill: async () => {},
          sendInput: async () => {},
          resize: async () => {},
        }),
        cols: 120,
        rows: 30,
        kind: "command",
        sandboxIdentity: "e2b",
        originalCommand: "printf QA",
        executionRecord: {
          sandboxInstance: "qa",
          artifactPaths: [],
          save: async () => "/qa/record.json",
          prune,
        },
      });
    const first = await create(async () => firstReceipt.promise);
    await manager.forget("same-chat", first.sessionId);
    let done = false;
    const shutdown = manager.closeAll("same-chat").then(() => {
      done = true;
    });
    const duplicateShutdown = manager.closeAll("same-chat");
    const later = await create(async (signal) => {
      laterSignal = signal;
      await laterReceipt.promise;
    });
    firstReceipt.resolve();
    await jest.advanceTimersByTimeAsync(10);
    expect(done).toBe(true);
    expect(laterSignal?.aborted).toBe(false);
    await shutdown;
    await duplicateShutdown;
    laterReceipt.resolve();
    await manager.forget("same-chat", later.sessionId);
    await manager.closeAll("same-chat");
  });

  it("keeps the receiver alive for retention started by an already forgotten command", async () => {
    const manager = new PtySessionManager();
    const retentionReceipt = deferred();
    const dispatch = jest.fn();
    const createHandle = jest.fn(async () => ({
      pid: 123,
      onData: () => () => {},
      exited: Promise.resolve({ exitCode: 0 }),
      kill: jest.fn(async () => {}),
      sendInput: jest.fn(async () => {}),
      resize: jest.fn(async () => {}),
    }));
    const session = await manager.create("shutdown", {
      createHandle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "printf QA",
      executionRecord: {
        sandboxInstance: "qa",
        artifactPaths: [],
        save: async () => "/qa/record.json",
        prune: async () => {
          dispatch();
          await retentionReceipt.promise;
        },
      },
    });
    await manager.forget("shutdown", session.sessionId);
    expect(manager.list("shutdown")).toHaveLength(0);
    // Retention owns separate transport work, not a pending record checkpoint.
    expect(
      await manager.waitForPendingRecord("shutdown", session.sessionId),
    ).toBe(false);
    let workerFinished = false;
    const shutdown = manager.closeAll("shutdown").then(() => {
      workerFinished = true;
    });
    await jest.advanceTimersByTimeAsync(10);
    expect(workerFinished).toBe(false);
    retentionReceipt.resolve();
    await shutdown;
    expect(workerFinished).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(createHandle).toHaveBeenCalledTimes(1);
  });

  it("drains a checkpoint after the short tool wait has expired and the session was forgotten", async () => {
    const manager = new PtySessionManager();
    const receipt = deferred();
    const save = jest.fn(async () => {
      await receipt.promise;
      return "/qa/record.json";
    });
    const session = await manager.create("checkpoint", {
      createHandle: async () => ({
        pid: 456,
        onData: () => () => {},
        exited: Promise.resolve({ exitCode: 0 }),
        kill: async () => {},
        sendInput: async () => {},
        resize: async () => {},
      }),
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "printf QA",
      executionRecord: {
        sandboxInstance: "qa",
        artifactPaths: [],
        save,
        prune: async () => {},
        checkpointOnStart: false,
      },
    });
    const forget = manager.forget("checkpoint", session.sessionId);
    await jest.advanceTimersByTimeAsync(2001);
    await forget;
    let workerFinished = false;
    const shutdown = manager.closeAll("checkpoint").then(() => {
      workerFinished = true;
    });
    await jest.advanceTimersByTimeAsync(10);
    expect(workerFinished).toBe(false);
    receipt.resolve();
    await shutdown;
    expect(workerFinished).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
  });

  /** One command whose creation, kill and save each block until released. */
  const startBlockedShutdown = async (
    onWait: (phase: PtyCloseWaitPhase) => void,
  ) => {
    const manager = new PtySessionManager();
    const creation = deferred();
    const kill = deferred();
    const save = deferred();
    const saved: string[] = [];
    const created = manager.create("blocked", {
      createHandle: async () => {
        await creation.promise;
        const handle = createCommandSessionHandle({
          kill: async () => {
            await kill.promise;
            handle.resolveExit(130);
            return true;
          },
        });
        return handle;
      },
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "printf QA",
      executionRecord: {
        sandboxInstance: "qa",
        artifactPaths: [],
        save: async (record) => {
          await save.promise;
          saved.push(record.status);
          return "/qa/record.json";
        },
        prune: async () => {},
        checkpointOnStart: false,
      },
    });
    const state = { closed: false };
    const shutdown = manager.closeAll("blocked", { onWait }).then(() => {
      state.closed = true;
    });
    return { manager, creation, kill, save, saved, created, state, shutdown };
  };

  it("names the one wait that blocks shutdown: creation, then session close, then record drain", async () => {
    let phase: PtyCloseWaitPhase | undefined;
    const run = await startBlockedShutdown((next) => {
      phase = next;
    });

    await jest.advanceTimersByTimeAsync(60_000);
    expect([phase, run.state.closed]).toEqual(["pending_creations", false]);

    run.creation.resolve();
    await jest.advanceTimersByTimeAsync(60_000);
    expect([phase, run.state.closed]).toEqual(["session_close", false]);

    // Closing the session waits only briefly for its save; the drain does not.
    // Stay below 60 s, after which an unchanged record is saved once more.
    run.kill.resolve();
    await jest.advanceTimersByTimeAsync(30_000);
    expect([phase, run.state.closed]).toEqual(["record_drain", false]);

    run.save.resolve();
    await run.shutdown;
    expect(run.saved).toEqual(["stopped"]);
    await run.created;
  });

  it("shuts down completely when the observer throws at every wait", async () => {
    const onWait = jest.fn(() => {
      throw new Error("observer failed");
    });
    const run = await startBlockedShutdown(onWait);
    run.creation.resolve();
    run.kill.resolve();
    run.save.resolve();
    await jest.advanceTimersByTimeAsync(10);

    await expect(run.shutdown).resolves.toBeUndefined();
    expect(onWait).toHaveBeenCalledTimes(3);
    expect(run.saved).toEqual(["stopped"]);
    expect(run.manager.list("blocked")).toEqual([]);
    await run.created;
  });

  /** A finished, removed command whose save and prune block until released. */
  const finishBlockedCommand = async (
    manager: PtySessionManager,
    saveRecord?: () => Promise<string>,
  ) => {
    const save = deferred();
    const prune = deferred();
    const handle = createCommandSessionHandle({ kill: async () => true });
    const session = await manager.create("drain", {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "printf QA",
      executionRecord: {
        sandboxInstance: "qa",
        artifactPaths: [],
        save:
          saveRecord ??
          (async () => {
            await save.promise;
            return "/qa/record.json";
          }),
        // Like an already sent request, it does not settle when canceled.
        prune: () => prune.promise,
      },
    });
    handle.resolveExit(0);
    await manager.forget("drain", session.sessionId, { waitForRecord: false });
    return { save, prune };
  };

  it("counts the saves and prunes its own record drain still waits for, as they settle", async () => {
    const manager = new PtySessionManager();
    // Left open: the drain does not wait for a computer that is gone.
    await finishBlockedCommand(manager);
    manager.stopWaitingForRecords("drain");
    const first = await finishBlockedCommand(manager);
    await jest.advanceTimersByTimeAsync(4_000);
    const second = await finishBlockedCommand(manager);

    let read: (() => PtyRecordDrainCounts) | undefined;
    let closed = false;
    const shutdown = manager
      .closeAll("drain", {
        onWait: (_phase, readRecordDrain) => {
          read = readRecordDrain;
        },
      })
      .then(() => {
        closed = true;
      });
    await jest.advanceTimersByTimeAsync(10);
    // Left open: work of a later response is not part of this drain.
    await finishBlockedCommand(manager);
    const observe = async () => {
      await jest.advanceTimersByTimeAsync(10);
      return { ...read?.(), closed };
    };

    expect(await observe()).toMatchObject({
      pendingCheckpoints: 2,
      pendingPrunes: 2,
      openSaves: 2,
      oldestOpenSaveAgeMs: 4_020,
      drainElapsedMs: 20,
      closed: false,
    });
    // The drain awaits the first command first; the second still counts.
    second.save.resolve();
    expect(await observe()).toMatchObject({
      pendingCheckpoints: 1,
      pendingPrunes: 2,
      openSaves: 1,
      closed: false,
    });
    first.save.resolve();
    second.prune.resolve();
    expect(await observe()).toMatchObject({
      pendingCheckpoints: 0,
      pendingPrunes: 1,
      openSaves: 0,
      closed: false,
    });
    first.prune.resolve();
    expect(await observe()).toEqual({
      pendingCheckpoints: 0,
      pendingPrunes: 0,
      closed: true,
    });
    await shutdown;
  });

  it("does not count late saves that this close leaves open", async () => {
    const manager = new PtySessionManager();
    await finishBlockedCommand(manager);

    const counts: Array<PtyRecordDrainCounts | undefined> = [];
    await manager.closeAll("drain", {
      waitForLateSaves: false,
      onWait: (_phase, readRecordDrain) => {
        counts.push(readRecordDrain?.());
      },
    });

    // Only the record drain, the last of the three waits, has a reader.
    expect(counts).toEqual([
      undefined,
      undefined,
      {
        pendingCheckpoints: 0,
        pendingPrunes: 0,
        openSaves: 0,
        openSavesWithQueuedCheckpoint: 0,
        drainElapsedMs: 0,
      },
    ]);
  });

  type BlockedSave = {
    status: string;
    finish: (path?: string | null) => void;
    fail: () => void;
  };

  /** A running command with one blocked save, opened 5 s before shutdown. */
  const closeDuringSave = async ({
    manager = new PtySessionManager(),
    finishSaveBeforeDrain = false,
  } = {}) => {
    const saves: BlockedSave[] = [];
    const handle = createCommandSessionHandle({
      kill: async () => {
        handle.resolveExit(130);
        return true;
      },
    });
    const session = await manager.create("drain", {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "printf QA",
      executionRecord: {
        sandboxInstance: "qa",
        artifactPaths: [],
        save: ({ status }) =>
          new Promise<string | null>((resolve, reject) => {
            saves.push({
              status,
              finish: (path = "/qa/record.json") => resolve(path),
              fail: () => reject(new Error("save failed")),
            });
          }),
        prune: async () => {},
        checkpointOnStart: false,
      },
    });
    void manager.checkpoint(session);
    await jest.advanceTimersByTimeAsync(5_000);
    const drain: { read?: () => PtyRecordDrainCounts; closed: boolean } = {
      closed: false,
    };
    const shutdown = manager
      .closeAll("drain", {
        onWait: (_phase, readRecordDrain) => {
          drain.read = readRecordDrain;
        },
      })
      .then(() => {
        drain.closed = true;
      });
    // Closing the session waits 2 s for the save, then the drain begins.
    if (finishSaveBeforeDrain) setTimeout(() => saves[0].finish(), 1_000);
    await jest.advanceTimersByTimeAsync(10_000);
    return { manager, session, saves, drain, shutdown };
  };

  it("resets the save age when a queued final write starts during the drain", async () => {
    const { saves, drain, shutdown } = await closeDuringSave();
    // A wall clock correction must not distort the ages.
    jest.setSystemTime(Date.now() - 3_600_000);

    expect(saves.map((save) => save.status)).toEqual(["running"]);
    expect(drain.read?.()).toEqual({
      pendingCheckpoints: 1,
      pendingPrunes: 0,
      openSaves: 1,
      openSavesWithQueuedCheckpoint: 1,
      oldestOpenSaveAgeMs: 15_000,
      drainElapsedMs: 8_000,
    });

    saves[0].finish();
    await jest.advanceTimersByTimeAsync(3_000);
    expect(saves.map((save) => save.status)).toEqual(["running", "stopped"]);
    expect(drain.read?.()).toEqual({
      pendingCheckpoints: 1,
      pendingPrunes: 0,
      openSaves: 1,
      openSavesWithQueuedCheckpoint: 0,
      oldestOpenSaveAgeMs: 3_000,
      drainElapsedMs: 11_000,
      // The first save took 15 s, of which the drain saw only the last 8 s.
      precedingSaveDrainOverlapMs: 8_000,
      precedingSaveOutcome: "acknowledged",
    });

    saves[1].finish();
    await shutdown;
    expect(drain.read?.()).toEqual({ pendingCheckpoints: 0, pendingPrunes: 0 });
  });

  const expectNoPrecedingSave = (counts: PtyRecordDrainCounts | undefined) => {
    expect(counts).not.toHaveProperty("precedingSaveDrainOverlapMs");
    expect(counts).not.toHaveProperty("precedingSaveOutcome");
  };

  it.each([
    ["unacknowledged", (save: BlockedSave) => save.finish(null)],
    ["thrown", (save: BlockedSave) => save.fail()],
  ] as const)(
    "describes only the latest settled save, here %s, before the one still open",
    async (outcome, settle) => {
      const { manager, session, saves, drain, shutdown } =
        await closeDuringSave();
      saves[0].finish();
      await jest.advanceTimersByTimeAsync(3_000);
      void manager.checkpoint(session);
      settle(saves[1]);
      await jest.advanceTimersByTimeAsync(1_000);

      expect(saves).toHaveLength(3);
      // The second save both opened and settled during the drain.
      expect(drain.read?.()).toMatchObject({
        openSaves: 1,
        oldestOpenSaveAgeMs: 1_000,
        drainElapsedMs: 12_000,
        precedingSaveDrainOverlapMs: 3_000,
        precedingSaveOutcome: outcome,
      });

      manager.stopWaitingForRecords("drain");
      expect(drain.read?.()).toMatchObject({ openSaves: 0 });
      expectNoPrecedingSave(drain.read?.());
      saves[2].finish();
      await shutdown;
    },
  );

  it("omits a preceding save that settled before the drain began", async () => {
    const { saves, drain, shutdown } = await closeDuringSave({
      finishSaveBeforeDrain: true,
    });

    expect(saves.map((save) => save.status)).toEqual(["running", "stopped"]);
    expect(drain.read?.()).toMatchObject({
      openSaves: 1,
      oldestOpenSaveAgeMs: 9_000,
      drainElapsedMs: 8_000,
    });
    expectNoPrecedingSave(drain.read?.());
    saves[1].finish();
    await shutdown;
  });

  it("omits the preceding save while another command's save is open too, and never reports it for that command", async () => {
    const closeBesideAnotherSave = async () => {
      const manager = new PtySessionManager();
      const other = await finishBlockedCommand(manager);
      const run = await closeDuringSave({ manager });
      run.saves[0].finish();
      await jest.advanceTimersByTimeAsync(3_000);
      expect(run.drain.read?.()).toMatchObject({ openSaves: 2 });
      expectNoPrecedingSave(run.drain.read?.());
      return { ...run, other };
    };

    const sameWork = await closeBesideAnotherSave();
    sameWork.other.save.resolve();
    await jest.advanceTimersByTimeAsync(0);
    expect(sameWork.drain.read?.()).toMatchObject({
      openSaves: 1,
      precedingSaveDrainOverlapMs: 8_000,
      precedingSaveOutcome: "acknowledged",
    });
    sameWork.saves[1].finish();
    sameWork.other.prune.resolve();
    await sameWork.shutdown;

    const unrelated = await closeBesideAnotherSave();
    unrelated.saves[1].finish();
    await jest.advanceTimersByTimeAsync(0);
    expect(unrelated.drain.read?.()).toMatchObject({ openSaves: 1 });
    expectNoPrecedingSave(unrelated.drain.read?.());
    unrelated.other.save.resolve();
    unrelated.other.prune.resolve();
    await unrelated.shutdown;
  });

  it("stops reporting an open save once its computer is gone and the drain ends", async () => {
    const { manager, saves, drain } = await closeDuringSave();
    expect(drain.read?.()).toMatchObject({ openSaves: 1 });

    manager.stopWaitingForRecords("drain");
    expect(drain.read?.()).toMatchObject({
      openSaves: 0,
      openSavesWithQueuedCheckpoint: 0,
    });
    await jest.advanceTimersByTimeAsync(0);

    expect(drain.closed).toBe(true);
    expect(drain.read?.()).toEqual({ pendingCheckpoints: 0, pendingPrunes: 0 });
    saves[0].finish();
    await jest.advanceTimersByTimeAsync(0);
    saves[1]?.finish();
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("save failed");
      },
    ],
    ["rejects", () => Promise.reject(new Error("save failed"))],
  ])("does not report a save that %s as open", async (_how, save) => {
    const manager = new PtySessionManager();
    const { prune } = await finishBlockedCommand(manager, save);
    let read: (() => PtyRecordDrainCounts) | undefined;
    const shutdown = manager.closeAll("drain", {
      onWait: (_phase, readRecordDrain) => {
        read = readRecordDrain;
      },
    });
    await jest.advanceTimersByTimeAsync(10);

    // The open prune keeps the drain, and so its reader, alive.
    expect(read?.()).toEqual({
      pendingCheckpoints: 0,
      pendingPrunes: 1,
      openSaves: 0,
      openSavesWithQueuedCheckpoint: 0,
      drainElapsedMs: 10,
    });
    prune.resolve();
    await shutdown;
  });

  it("reports a queued checkpoint even if the unchanged record then needs no second save", async () => {
    const manager = new PtySessionManager();
    const receipt = deferred();
    const prune = deferred();
    const save = jest.fn(async () => {
      await receipt.promise;
      return "/qa/record.json";
    });
    const handle = createCommandSessionHandle({ kill: async () => true });
    const session = await manager.create("drain", {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "printf QA",
      executionRecord: {
        sandboxInstance: "qa",
        artifactPaths: [],
        save,
        prune: () => prune.promise,
      },
    });
    handle.resolveExit(0);
    await jest.advanceTimersByTimeAsync(10);
    await manager.forget("drain", session.sessionId, { waitForRecord: false });
    let read: (() => PtyRecordDrainCounts) | undefined;
    const shutdown = manager.closeAll("drain", {
      onWait: (_phase, readRecordDrain) => {
        read = readRecordDrain;
      },
    });
    await jest.advanceTimersByTimeAsync(10);
    expect(read?.()).toMatchObject({
      openSaves: 1,
      openSavesWithQueuedCheckpoint: 1,
    });

    receipt.resolve();
    await jest.advanceTimersByTimeAsync(10);
    expect(read?.()).toMatchObject({
      pendingCheckpoints: 0,
      openSaves: 0,
      openSavesWithQueuedCheckpoint: 0,
    });
    expect(save).toHaveBeenCalledTimes(1);
    prune.resolve();
    await shutdown;
  });
});

describe("terminal record work before the run suspends", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  /** A finished command whose result did not wait for its `saveMs` save. */
  const finishCommand = async (
    manager: PtySessionManager,
    saveMs: number,
    saved: string[],
    chatId = "chat",
  ) => {
    const handle = createCommandSessionHandle({ kill: async () => true });
    const session = await manager.create(chatId, {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "printf QA",
      executionRecord: {
        sandboxInstance: "qa",
        artifactPaths: [],
        save: async (record) => {
          await new Promise((resolve) => setTimeout(resolve, saveMs));
          saved.push(`${chatId}:${record.status}`);
          return "/qa/record.json";
        },
        prune: async () => {},
      },
    });
    handle.resolveExit(0);
    await manager.forget(chatId, session.sessionId, { waitForRecord: false });
  };

  const suspend = (manager: PtySessionManager, signal?: AbortSignal) => {
    const startedAt = Date.now();
    const wait = { afterMs: -1 };
    void manager.finishRecordsBeforeSuspend("chat", signal).then(() => {
      wait.afterMs = Date.now() - startedAt;
    });
    return wait;
  };

  it("waits for every open save of this chat and for no other chat", async () => {
    const manager = new PtySessionManager();
    const saved: string[] = [];
    await finishCommand(manager, 500, saved);
    await finishCommand(manager, 1_500, saved);
    await finishCommand(manager, 3_000, saved, "other");

    const wait = suspend(manager);
    await jest.advanceTimersByTimeAsync(1_499);
    expect(wait.afterMs).toBe(-1);
    await jest.advanceTimersByTimeAsync(1);

    expect(wait.afterMs).toBe(1_500);
    expect(saved).toEqual(["chat:completed", "chat:completed"]);
  });

  it.each([
    // Its save opens 1 s into the wait and lands before the limit, or not.
    [1_500, 2_500],
    [9_000, 4_000],
  ])(
    "also waits, within the same limit, for a parallel command's %d ms save that opens meanwhile",
    async (saveMs, expectedMs) => {
      const manager = new PtySessionManager();
      await finishCommand(manager, 2_000, []);

      const wait = suspend(manager);
      await jest.advanceTimersByTimeAsync(1_000);
      await finishCommand(manager, saveMs, []);
      await jest.advanceTimersByTimeAsync(9_000);

      expect(wait.afterMs).toBe(expectedMs);
    },
  );

  it("does not hold up the user when nothing is being saved", async () => {
    const manager = new PtySessionManager();
    await finishCommand(manager, 100, []);
    await jest.advanceTimersByTimeAsync(100);

    const wait = suspend(manager);
    await jest.advanceTimersByTimeAsync(0);

    expect(wait.afterMs).toBe(0);
  });

  it("gives up after 4 s, and the end of the run still waits for the save", async () => {
    const manager = new PtySessionManager();
    const saved: string[] = [];
    await finishCommand(manager, 9_000, saved);

    const wait = suspend(manager);
    await jest.advanceTimersByTimeAsync(4_000);
    expect(wait.afterMs).toBe(4_000);
    expect(saved).toEqual([]);

    const closing = manager.closeAll("chat");
    await jest.advanceTimersByTimeAsync(5_000);
    await closing;
    expect(saved).toEqual(["chat:completed"]);
  });

  it.each([0, 1_000])(
    "ends at once when Stop comes after %d ms",
    async (ms) => {
      const manager = new PtySessionManager();
      const stop = new AbortController();
      await finishCommand(manager, 3_000, []);
      if (ms === 0) stop.abort();
      else setTimeout(() => stop.abort(), ms);

      const wait = suspend(manager, stop.signal);
      await jest.advanceTimersByTimeAsync(ms);

      expect(wait.afterMs).toBe(ms);
    },
  );

  it.each([
    ["before the run closes", 0],
    ["while the run is closing", 1_000],
  ])(
    "does not hold the run open for a save to a computer that is gone %s",
    async (_when, goneAfterMs) => {
      const manager = new PtySessionManager();
      const saved: string[] = [];
      await finishCommand(manager, 60_000, saved);
      await finishCommand(manager, 3_000, saved, "other");
      if (goneAfterMs === 0) manager.stopWaitingForRecords("chat");
      else setTimeout(() => manager.stopWaitingForRecords("chat"), goneAfterMs);

      const closed: Record<string, number> = {};
      const startedAt = Date.now();
      for (const chat of ["chat", "other"])
        void manager.closeAll(chat).then(() => {
          closed[chat] = Date.now() - startedAt;
        });
      await jest.advanceTimersByTimeAsync(10_000);

      // The other chat's computer is still there, so its record is kept.
      expect(closed).toEqual({ chat: goneAfterMs, other: 3_000 });
      expect(saved).toEqual(["other:completed"]);
    },
  );

  it("can close without the late save only: a running command is still ended and recorded first, and the next close finds the late save", async () => {
    const manager = new PtySessionManager();
    const saved: string[] = [];
    await finishCommand(manager, 9_000, saved);
    const handle = createCommandSessionHandle({
      kill: async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        handle.resolveExit(130);
        return true;
      },
    });
    await manager.create("chat", {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "sleep 60",
      executionRecord: {
        sandboxInstance: "qa",
        artifactPaths: [],
        save: async (record) => {
          // Longer than ending the command waits for it.
          await new Promise((resolve) => setTimeout(resolve, 6_000));
          saved.push(`running command:${record.status}`);
          return "/qa/record.json";
        },
        prune: async () => {},
        checkpointOnStart: false,
      },
    });

    const startedAt = Date.now();
    const closed: Array<{ afterMs: number; saved: string[] }> = [];
    const close = (options?: { waitForLateSaves: boolean }) =>
      manager.closeAll("chat", options).then(() => {
        closed.push({ afterMs: Date.now() - startedAt, saved: [...saved] });
      });
    void close({ waitForLateSaves: false }).then(() => close());
    await jest.advanceTimersByTimeAsync(9_000);

    expect(manager.list("chat")).toEqual([]);
    expect(closed).toEqual([
      { afterMs: 6_200, saved: ["running command:stopped"] },
      {
        afterMs: 9_000,
        saved: ["running command:stopped", "chat:completed"],
      },
    ]);
  });
});
