/**
 * Tests for PtySessionManager — the per-chat PTY session store for interactive
 * shells.
 */

import {
  MAX_BUFFER_BYTES,
  MAX_CONCURRENT_PTYS_PER_CHAT,
  PtySessionManager,
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_MAX_LIFETIME_MS,
} from "../pty-session-manager";

import type { PtyHandle } from "../e2b-pty-adapter";

interface FakeHandle extends PtyHandle {
  /** Test helper to drive onData callbacks. */
  __emit: (bytes: Uint8Array) => void;
  /** Test helper to resolve the exited promise. */
  __exit: (exitCode: number | null) => void;
  kill: jest.Mock<Promise<void>, []>;
  sendInput: jest.Mock<Promise<void>, [Uint8Array]>;
  resize: jest.Mock<Promise<void>, [number, number]>;
}

let nextPid = 1000;

function makeFakeHandle(overrides?: { pid?: number }): FakeHandle {
  const listeners = new Set<(bytes: Uint8Array) => void>();
  let resolveExited!: (value: { exitCode: number | null }) => void;
  const exited = new Promise<{ exitCode: number | null }>((r) => {
    resolveExited = r;
  });
  const handle: FakeHandle = {
    pid: overrides?.pid ?? nextPid++,
    sendInput: jest
      .fn<Promise<void>, [Uint8Array]>()
      .mockResolvedValue(undefined),
    resize: jest
      .fn<Promise<void>, [number, number]>()
      .mockResolvedValue(undefined),
    kill: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
    onData: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    exited,
    __emit: (bytes) => listeners.forEach((l) => l(bytes)),
    __exit: (code) => resolveExited({ exitCode: code }),
  };
  return handle;
}

function makeCreateHandleFactory(handle: PtyHandle) {
  return jest.fn().mockResolvedValue(handle);
}

describe("PtySessionManager", () => {
  let manager: PtySessionManager;

  beforeEach(() => {
    jest.useFakeTimers();
    manager = new PtySessionManager();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  describe("create", () => {
    it("returns a session with sessionId, pid, cols, rows and handle", async () => {
      const handle = makeFakeHandle({ pid: 4242 });
      const session = await manager.create("chat-1", {
        sandboxIdentity: "e2b",
        createHandle: makeCreateHandleFactory(handle),
        cols: 120,
        rows: 30,
      });

      expect(session.sessionId.length).toBeGreaterThan(0);
      expect(session.chatId).toBe("chat-1");
      expect(session.sandboxIdentity).toBe("e2b");
      expect(session.pid).toBe(4242);
      expect(session.cols).toBe(120);
      expect(session.rows).toBe(30);
      expect(session.handle).toBe(handle);
      expect(session.readCursor).toBe(0);
      expect(session.bufferTruncated).toBe(false);
    });

    it("invokes the provided createHandle factory exactly once", async () => {
      const handle = makeFakeHandle();
      const factory = makeCreateHandleFactory(handle);
      await manager.create("chat-1", {
        createHandle: factory,
        cols: 80,
        rows: 24,
      });
      expect(factory).toHaveBeenCalledTimes(1);
    });

    it("rejects sessions beyond MAX_CONCURRENT_PTYS_PER_CHAT in the same chat", async () => {
      for (let i = 0; i < MAX_CONCURRENT_PTYS_PER_CHAT; i++) {
        await manager.create("chat-1", {
          createHandle: makeCreateHandleFactory(makeFakeHandle()),
          cols: 80,
          rows: 24,
        });
      }

      const overflow = makeFakeHandle();
      await expect(
        manager.create("chat-1", {
          createHandle: makeCreateHandleFactory(overflow),
          cols: 80,
          rows: 24,
        }),
      ).rejects.toThrow(/MAX_CONCURRENT_PTYS_PER_CHAT|concurrent|limit/i);

      // overflow handle must NOT have been created
      expect(overflow.kill).not.toHaveBeenCalled();
    });

    it("allows two sessions in different chatIds", async () => {
      const h1 = makeFakeHandle();
      const h2 = makeFakeHandle();

      const s1 = await manager.create("chat-a", {
        createHandle: makeCreateHandleFactory(h1),
        cols: 80,
        rows: 24,
      });
      const s2 = await manager.create("chat-b", {
        createHandle: makeCreateHandleFactory(h2),
        cols: 80,
        rows: 24,
      });

      expect(manager.list("chat-a")).toEqual([s1]);
      expect(manager.list("chat-b")).toEqual([s2]);
    });
  });

  describe("data ingestion", () => {
    it("appends small chunks without rescanning retained bytes before eviction", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });
      handle.__emit(new Uint8Array([1, 2, 3]));
      const oldest = session.buffer[0];
      const size = oldest.byteLength;
      const readSize = jest.fn(() => size);
      Object.defineProperty(oldest, "byteLength", { get: readSize });

      for (let i = 0; i < 128; i++) handle.__emit(new Uint8Array(64));
      expect(readSize).not.toHaveBeenCalled();

      handle.__emit(new Uint8Array(MAX_BUFFER_BYTES - 128 * 64 - 1));
      expect(session.droppedBytes).toBe(2);
      expect(Array.from(session.buffer[0])).toEqual([3]);
      handle.__emit(new Uint8Array([4]));
      expect(session.droppedBytes).toBe(3);
      expect(session.receivedBytes).toBe(MAX_BUFFER_BYTES + 3);
    });

    it("appends onData chunks to buffer and updates lastActivityAt", async () => {
      const baseNow = 1_700_000_000_000;
      jest.setSystemTime(baseNow);
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });
      const createdAt = session.lastActivityAt;

      jest.setSystemTime(baseNow + 50);
      handle.__emit(new Uint8Array([1, 2, 3]));
      jest.setSystemTime(baseNow + 100);
      handle.__emit(new Uint8Array([4, 5]));

      expect(session.buffer.length).toBe(2);
      expect(Array.from(session.buffer[0])).toEqual([1, 2, 3]);
      expect(Array.from(session.buffer[1])).toEqual([4, 5]);
      expect(session.lastActivityAt).toBeGreaterThan(createdAt);
    });

    it("resets the idle timer on each onData chunk", async () => {
      const handle = makeFakeHandle();
      await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });

      // Advance almost to idle timeout
      jest.advanceTimersByTime(SESSION_IDLE_TIMEOUT_MS - 1000);
      expect(handle.kill).not.toHaveBeenCalled();

      // Data arrives — resets idle timer
      handle.__emit(new Uint8Array([1]));

      // Advance again almost to idle timeout — still alive
      jest.advanceTimersByTime(SESSION_IDLE_TIMEOUT_MS - 1000);
      expect(handle.kill).not.toHaveBeenCalled();

      // Push it over
      jest.advanceTimersByTime(2000);
      // kill is async, but it should have been called (promise pending ok)
      expect(handle.kill).toHaveBeenCalled();
    });
  });

  describe("timers", () => {
    it("fires idle timer after SESSION_IDLE_TIMEOUT_MS and removes the session", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });

      jest.advanceTimersByTime(SESSION_IDLE_TIMEOUT_MS + 1);
      // Let microtasks (the async kill/exited chain) resolve
      handle.__exit(null);
      for (let i = 0; i < 10; i++) await Promise.resolve();

      expect(handle.kill).toHaveBeenCalled();
      expect(manager.get("chat-1", session.sessionId)).toBeUndefined();
    });

    it("fires lifetime timer after SESSION_MAX_LIFETIME_MS and removes the session", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });

      // Keep pushing data so idle never triggers
      const pulse = SESSION_IDLE_TIMEOUT_MS / 2;
      let elapsed = 0;
      while (elapsed < SESSION_MAX_LIFETIME_MS - pulse) {
        jest.advanceTimersByTime(pulse);
        handle.__emit(new Uint8Array([0]));
        elapsed += pulse;
      }
      // Now cross lifetime cap
      jest.advanceTimersByTime(SESSION_MAX_LIFETIME_MS - elapsed + 1);
      handle.__exit(null);
      for (let i = 0; i < 10; i++) await Promise.resolve();

      expect(handle.kill).toHaveBeenCalled();
      expect(manager.get("chat-1", session.sessionId)).toBeUndefined();
    });
  });

  describe("exited", () => {
    it("marks session as exited but keeps it around for view/wait", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });
      expect(manager.get("chat-1", session.sessionId)).toBe(session);

      handle.__exit(0);
      await Promise.resolve();
      await Promise.resolve();

      // Session still accessible — not removed
      expect(manager.get("chat-1", session.sessionId)).toBe(session);
      // But marked as exited
      expect((session as any).exitedNaturally).toEqual({ exitCode: 0 });
    });
  });

  describe("consumeDelta / snapshot", () => {
    it("consumeDelta returns bytes since readCursor and advances cursor", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });
      handle.__emit(new Uint8Array([1, 2, 3]));
      handle.__emit(new Uint8Array([4, 5]));

      const delta1 = manager.consumeDelta(session);
      expect(Array.from(delta1)).toEqual([1, 2, 3, 4, 5]);
      expect(session.readCursor).toBe(5);

      // Nothing new — returns empty
      const delta2 = manager.consumeDelta(session);
      expect(delta2.byteLength).toBe(0);

      handle.__emit(new Uint8Array([6, 7]));
      const delta3 = manager.consumeDelta(session);
      expect(Array.from(delta3)).toEqual([6, 7]);
      expect(session.readCursor).toBe(7);
    });

    it("snapshot returns the full buffer and does not advance the cursor", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });
      handle.__emit(new Uint8Array([10, 20]));
      handle.__emit(new Uint8Array([30]));

      const snap = manager.snapshot(session);
      expect(Array.from(snap)).toEqual([10, 20, 30]);
      expect(session.readCursor).toBe(0);

      // snapshot again — same result, still no advance
      const snap2 = manager.snapshot(session);
      expect(Array.from(snap2)).toEqual([10, 20, 30]);
      expect(session.readCursor).toBe(0);
    });

    it("peekBufferSize returns bytes available since readCursor without advancing", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });
      handle.__emit(new Uint8Array([1, 2, 3, 4]));
      expect(manager.peekBufferSize(session)).toBe(4);
      manager.consumeDelta(session);
      expect(manager.peekBufferSize(session)).toBe(0);
      handle.__emit(new Uint8Array([5]));
      expect(manager.peekBufferSize(session)).toBe(1);
    });
  });

  describe("ring buffer", () => {
    it("drops oldest chunks when total size exceeds MAX_BUFFER_BYTES and flips bufferTruncated", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });

      // Emit MAX_BUFFER_BYTES in 3 chunks then one more chunk to force a drop
      const chunkSize = MAX_BUFFER_BYTES / 4;
      const makeChunk = (fill: number) => new Uint8Array(chunkSize).fill(fill);

      handle.__emit(makeChunk(1));
      handle.__emit(makeChunk(2));
      handle.__emit(makeChunk(3));
      handle.__emit(makeChunk(4));

      expect(session.bufferTruncated).toBe(false);

      // This puts us over the limit — oldest chunk must be dropped
      handle.__emit(makeChunk(5));

      const totalBytes = session.buffer.reduce(
        (sum, chunk) => sum + chunk.byteLength,
        0,
      );
      expect(totalBytes).toBeLessThanOrEqual(MAX_BUFFER_BYTES);
      expect(session.bufferTruncated).toBe(true);
      // First chunk (fill=1) must be gone
      expect(session.buffer[0][0]).not.toBe(1);
    });
  });

  describe("close", () => {
    it("kills the handle, clears timers and removes the session", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });

      const closePromise = manager.close("chat-1", session.sessionId);
      // Simulate handle finishing exit
      handle.__exit(0);
      await closePromise;

      expect(handle.kill).toHaveBeenCalled();
      expect(manager.get("chat-1", session.sessionId)).toBeUndefined();

      // No leaking timers: advancing past both caps should be a no-op
      jest.advanceTimersByTime(SESSION_MAX_LIFETIME_MS + 1);
      // kill was only called once from close
      expect(handle.kill).toHaveBeenCalledTimes(1);
    });

    it("close returns even if exited never resolves within 2s (timeout fallback)", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });

      const closePromise = manager.close("chat-1", session.sessionId);
      // Yield so `kill()` resolves and we actually reach the Promise.race
      // against the 2s fallback timer.
      await Promise.resolve();
      await Promise.resolve();
      // Do not resolve handle.__exit — let the 2s fallback timer fire.
      jest.advanceTimersByTime(2100);
      await closePromise;

      expect(handle.kill).toHaveBeenCalled();
      expect(manager.get("chat-1", session.sessionId)).toBeUndefined();
    });

    it("close on unknown session is a no-op", async () => {
      await expect(manager.close("chat-1", "missing")).resolves.toBeUndefined();
    });

    it("bounds timer-driven command cleanup retries and releases the session slot", async () => {
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      try {
        const handle = makeFakeHandle();
        handle.kill.mockRejectedValue(new Error("transport unavailable"));
        const session = await manager.create("chat-1", {
          createHandle: makeCreateHandleFactory(handle),
          cols: 80,
          rows: 24,
          kind: "command",
        });

        // The idle cleanup and five bounded backoff retries all fail. Timer
        // callers catch those rejections, and the sixth failure releases local
        // bookkeeping so the per-chat capacity cannot remain exhausted forever.
        await jest.advanceTimersByTimeAsync(SESSION_IDLE_TIMEOUT_MS);
        expect(manager.get("chat-1", session.sessionId)).toBe(session);
        for (const retryDelay of [5_000, 10_000, 20_000, 30_000, 30_000]) {
          await jest.advanceTimersByTimeAsync(retryDelay);
        }

        expect(handle.kill).toHaveBeenCalledTimes(6);
        expect(manager.get("chat-1", session.sessionId)).toBeUndefined();
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe("closeAll", () => {
    it("closes every session for the given chat in parallel and leaves other chats untouched", async () => {
      const h1 = makeFakeHandle();
      const h2 = makeFakeHandle();
      const h3 = makeFakeHandle();

      const s1 = await manager.create("chat-a", {
        createHandle: makeCreateHandleFactory(h1),
        cols: 80,
        rows: 24,
      });
      const s2 = await manager.create("chat-a", {
        createHandle: makeCreateHandleFactory(h2),
        cols: 80,
        rows: 24,
      });
      const s3 = await manager.create("chat-b", {
        createHandle: makeCreateHandleFactory(h3),
        cols: 80,
        rows: 24,
      });

      const closeAllPromise = manager.closeAll("chat-a");
      // Resolve all pending exits
      h1.__exit(0);
      h2.__exit(0);
      await closeAllPromise;

      expect(h1.kill).toHaveBeenCalled();
      expect(h2.kill).toHaveBeenCalled();
      expect(h3.kill).not.toHaveBeenCalled();
      expect(manager.get("chat-a", s1.sessionId)).toBeUndefined();
      expect(manager.get("chat-a", s2.sessionId)).toBeUndefined();
      expect(manager.get("chat-b", s3.sessionId)).toBe(s3);
    });

    it("treats already-gone kill failures as successful cleanup", async () => {
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const debugSpy = jest
        .spyOn(console, "debug")
        .mockImplementation(() => {});
      const handle = makeFakeHandle();
      handle.kill.mockRejectedValueOnce(
        Object.assign(new Error("no such process"), { code: "ESRCH" }),
      );
      const session = await manager.create("chat-a", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });

      const closeAllPromise = manager.closeAll("chat-a");
      await Promise.resolve();
      await Promise.resolve();
      jest.advanceTimersByTime(2100);
      await closeAllPromise;

      expect(handle.kill).toHaveBeenCalled();
      expect(manager.get("chat-a", session.sessionId)).toBeUndefined();
      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining("session already gone"),
        expect.any(Error),
      );
      expect(errorSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("[pty-session-manager] kill failed"),
        expect.anything(),
      );

      debugSpy.mockRestore();
      errorSpy.mockRestore();
    });
  });

  describe("constants", () => {
    it("exposes the documented limits", () => {
      expect(MAX_CONCURRENT_PTYS_PER_CHAT).toBe(10);
      expect(SESSION_IDLE_TIMEOUT_MS).toBe(10 * 60_000);
      expect(SESSION_MAX_LIFETIME_MS).toBe(60 * 60_000);
      expect(MAX_BUFFER_BYTES).toBe(256 * 1024);
    });
  });

  describe("list / get", () => {
    it("list returns empty array for unknown chat", () => {
      expect(manager.list("nope")).toEqual([]);
    });

    it("get returns undefined for unknown session", () => {
      expect(manager.get("chat-1", "missing")).toBeUndefined();
    });
  });

  describe("readCursor clamping on ring eviction", () => {
    it("clamps readCursor when chunks before cursor are evicted, and consumeDelta returns valid bytes", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });

      // Fill buffer with 4 chunks of size MAX_BUFFER_BYTES/4 each
      const chunkSize = MAX_BUFFER_BYTES / 4;
      const makeChunk = (fill: number) => new Uint8Array(chunkSize).fill(fill);

      handle.__emit(makeChunk(0x01));
      handle.__emit(makeChunk(0x02));
      handle.__emit(makeChunk(0x03));
      handle.__emit(makeChunk(0x04));

      // Consume all — readCursor now equals total buffer size
      const delta1 = manager.consumeDelta(session);
      expect(delta1.byteLength).toBe(chunkSize * 4);
      expect(session.readCursor).toBe(chunkSize * 4);

      // Push two more chunks to force eviction of chunks before readCursor
      handle.__emit(makeChunk(0x05));
      handle.__emit(makeChunk(0x06));

      // Ring should have dropped at least the first two chunks.
      // readCursor must have been clamped (not pointing at garbage offsets).
      const totalNow = session.buffer.reduce((sum, c) => sum + c.byteLength, 0);
      expect(session.readCursor).toBeLessThanOrEqual(totalNow);
      expect(session.readCursor).toBeGreaterThanOrEqual(0);
      expect(session.bufferTruncated).toBe(true);

      // consumeDelta after eviction must return valid bytes (the new chunks
      // that arrived after the cursor was clamped), NOT garbage.
      const delta2 = manager.consumeDelta(session);
      expect(delta2.byteLength).toBeGreaterThan(0);
      // Verify the returned bytes are valid (should contain 0x05 and/or 0x06)
      const allValues = new Set(Array.from(delta2));
      expect(allValues.has(0x05) || allValues.has(0x06)).toBe(true);
      // readCursor should now equal the total buffer size
      expect(session.readCursor).toBe(totalNow);
    });
  });

  describe("terminalOutputStats", () => {
    const options = {
      sandboxIdentity: "e2b",
      originalCommand: "echo example",
      cols: 80,
      rows: 24,
    } as const;
    const zero = {
      command_sessions: 0,
      pty_sessions: 0,
      received_bytes: 0,
      received_chunks: 0,
      buffered_chunks: 0,
      dropped_bytes: 0,
    };

    it("returns all zeros for a chat with no registered sessions", () => {
      expect(manager.terminalOutputStats("nope")).toEqual(zero);
    });

    it("sums mixed kinds in one chat, separates chats, and ignores pending creates", async () => {
      const pty = makeFakeHandle();
      const command = makeFakeHandle();
      const other = makeFakeHandle();
      await manager.create("chat-a", {
        createHandle: makeCreateHandleFactory(pty),
        ...options,
      });
      await manager.create("chat-a", {
        createHandle: makeCreateHandleFactory(command),
        ...options,
        kind: "command",
      });
      await manager.create("chat-b", {
        createHandle: makeCreateHandleFactory(other),
        ...options,
      });
      // An admitted creation whose factory never settles is not registered.
      void manager.create("chat-a", {
        createHandle: () => new Promise<PtyHandle>(() => {}),
        ...options,
        kind: "command",
      });
      await Promise.resolve();

      pty.__emit(new Uint8Array(3));
      pty.__emit(new Uint8Array(0));
      command.__emit(new Uint8Array(5));
      other.__emit(new Uint8Array(7));

      expect(manager.terminalOutputStats("chat-a")).toEqual({
        command_sessions: 1,
        pty_sessions: 1,
        received_bytes: 8,
        received_chunks: 3,
        buffered_chunks: 3,
        dropped_bytes: 0,
      });
      expect(manager.terminalOutputStats("chat-b")).toEqual({
        ...zero,
        pty_sessions: 1,
        received_bytes: 7,
        received_chunks: 1,
        buffered_chunks: 1,
      });
    });

    it("keeps cumulative ingress through ring eviction while reporting retained chunks and dropped bytes", async () => {
      const handle = makeFakeHandle();
      await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        ...options,
      });
      const quarter = MAX_BUFFER_BYTES / 4;
      for (let i = 0; i < 5; i++) handle.__emit(new Uint8Array(quarter));
      // Partial front-chunk trim keeps the chunk count unchanged.
      handle.__emit(new Uint8Array(quarter / 2));

      expect(manager.terminalOutputStats("chat-1")).toEqual({
        ...zero,
        pty_sessions: 1,
        received_bytes: quarter * 5 + quarter / 2,
        received_chunks: 6,
        buffered_chunks: 5,
        dropped_bytes: quarter + quarter / 2,
      });
    });

    it("is unaffected by consumeDelta, snapshot, and peekBufferSize", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        ...options,
      });
      handle.__emit(new Uint8Array([1, 2, 3]));
      handle.__emit(new Uint8Array([4]));
      const before = manager.terminalOutputStats("chat-1");

      manager.consumeDelta(session);
      manager.snapshot(session);
      manager.peekBufferSize(session);

      expect(manager.terminalOutputStats("chat-1")).toEqual(before);
      expect(before).toEqual({
        ...zero,
        pty_sessions: 1,
        received_bytes: 4,
        received_chunks: 2,
        buffered_chunks: 2,
      });
    });

    it("counts exited sessions that are still retained and excludes removed ones", async () => {
      const retained = makeFakeHandle();
      const removed = makeFakeHandle();
      await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(retained),
        ...options,
        kind: "command",
      });
      const closing = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(removed),
        ...options,
      });
      retained.__emit(new Uint8Array(2));
      removed.__emit(new Uint8Array(9));

      retained.__exit(0);
      await Promise.resolve();
      await Promise.resolve();
      const closePromise = manager.close("chat-1", closing.sessionId);
      removed.__exit(0);
      await closePromise;

      expect(manager.terminalOutputStats("chat-1")).toEqual({
        ...zero,
        command_sessions: 1,
        received_bytes: 2,
        received_chunks: 1,
        buffered_chunks: 1,
      });
    });
  });

  describe("concurrent killAndRemove re-entry guard", () => {
    it("calling close() twice concurrently invokes handle.kill exactly once and removes the session", async () => {
      const handle = makeFakeHandle();
      const session = await manager.create("chat-1", {
        createHandle: makeCreateHandleFactory(handle),
        cols: 80,
        rows: 24,
      });

      // Start two concurrent close() calls before the first resolves
      const p1 = manager.close("chat-1", session.sessionId);
      const p2 = manager.close("chat-1", session.sessionId);

      // Resolve the handle exit so both close paths can complete
      handle.__exit(0);

      // Let the 2s fallback fire if needed
      jest.advanceTimersByTime(2500);

      await p1;
      await p2;

      // kill must have been called exactly once — the re-entry guard prevents the second call
      expect(handle.kill).toHaveBeenCalledTimes(1);
      // Session must be removed after both resolve
      expect(manager.get("chat-1", session.sessionId)).toBeUndefined();
    });
  });
});
