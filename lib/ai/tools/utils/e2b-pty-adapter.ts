/**
 * E2B PTY adapter.
 *
 * Wraps E2B's callback-style `sandbox.pty.create({onData, cols, rows, ...})`
 * into a listener-set based handle that higher-level code (PtySessionManager,
 * run_terminal_cmd action dispatch) can consume without thinking about E2B
 * internals. Every byte chunk emitted by E2B fans out to all subscribed
 * listeners; `exited` is a single memoized promise resolved from the E2B
 * handle's `wait()`, across reconnects to the same terminal.
 */

import {
  CommandExitError,
  NotFoundError,
  type Sandbox,
} from "@e2b/code-interpreter";
import {
  createResolvableExited,
  TerminalInputCanceledError,
  TerminalInputRefusedError,
  waitForTerminalReadiness,
  type PtyExitResult,
} from "./pty-exited-promise";

// ── Narrow structural types over the E2B SDK surface we actually touch ─
// Prevents `any` leakage and keeps the adapter resilient to SDK churn.

type PtyDataCb = (data: Uint8Array) => void | Promise<void>;

interface E2BPtyCreateOpts {
  cols: number;
  rows: number;
  onData: PtyDataCb;
  user: "root";
  cwd?: string;
  envs?: Record<string, string>;
  timeoutMs?: number;
}

interface E2BCommandHandle {
  readonly pid: number;
  wait(opts?: {
    timeoutMs?: number;
  }): Promise<{ exitCode: number | null | undefined }>;
}

interface E2BPtyModule {
  create(opts: E2BPtyCreateOpts): Promise<E2BCommandHandle>;
  connect(
    pid: number,
    opts: Pick<E2BPtyCreateOpts, "onData" | "timeoutMs">,
  ): Promise<E2BCommandHandle>;
  sendInput(pid: number, data: Uint8Array): Promise<void>;
  resize(pid: number, size: { cols: number; rows: number }): Promise<void>;
  kill(pid: number): Promise<boolean>;
}

interface SandboxWithPty {
  pty: E2BPtyModule;
}

// ── Public contract ─────────────────────────────────────────────────

export interface PtyHandle {
  readonly pid: number;
  sendInput(bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  kill(): Promise<void>;
  /** Returns an unsubscribe function. */
  onData(cb: (bytes: Uint8Array) => void): () => void;
  /**
   * The connection to a live terminal was interrupted, so output it prints
   * until the connection returns is lost. Only for transports that keep the
   * terminal across an interruption. Returns an unsubscribe function.
   */
  onOutputMissed?(cb: () => void): () => void;
  readonly exited: Promise<PtyExitResult>;
}

export interface CreatePtyOptions {
  cols: number;
  rows: number;
  cwd?: string;
  envs?: Record<string, string>;
  /**
   * Allows reconnecting to a terminal whose output stream broke, which any
   * pause of the worker or the sandbox does. Settles when the sandbox may be
   * reached: `needed` resolves as soon as input is waiting for the terminal.
   * Without it, a broken stream ends the terminal.
   */
  beforeReconnect?: (needed: Promise<void>) => Promise<void>;
}

// ── Implementation ──────────────────────────────────────────────────

const LOG_PREFIX = "[e2b-pty-adapter]";

// Disable the SDK's per-RPC deadline. Lifetime is owned by PtySessionManager
// (idle + max-lifetime timers). Without this, the default RPC timeout (~60s)
// rejects pty.create / handle.wait while the process is still healthy in the
// sandbox, leaving the manager to mark the session as exitedNaturally.
const PTY_NO_TIMEOUT_MS = 0;

const RECONNECT_ATTEMPTS = 3;
const RECONNECT_RETRY_MS = 1_000;
// A stream that lasted this long worked: its break starts a new count.
const STREAM_STABLE_MS = 30_000;

export async function createE2BPtyHandle(
  sandbox: Sandbox,
  opts: CreatePtyOptions,
): Promise<PtyHandle> {
  const pty = (sandbox as unknown as SandboxWithPty).pty;

  const listeners = new Set<(bytes: Uint8Array) => void>();

  const onData: PtyDataCb = (data) => {
    // Snapshot to tolerate listener churn (unsubscribe during iteration).
    const snapshot = Array.from(listeners);
    for (const listener of snapshot) {
      try {
        listener(data);
      } catch (err) {
        console.error(`${LOG_PREFIX} listener threw:`, err);
      }
    }
  };

  const handle = await pty.create({
    cols: opts.cols,
    rows: opts.rows,
    // Match commands.run: managed browser directories are private to root.
    // E2B's default PTY user cannot access them and may launch an untracked browser.
    user: "root",
    cwd: opts.cwd ?? "/home/user",
    envs: opts.envs,
    onData,
    timeoutMs: PTY_NO_TIMEOUT_MS,
  });

  const pid = handle.pid;

  const missedListeners = new Set<() => void>();
  const { exited, resolveOnce: resolveExitedOnce } = createResolvableExited();
  // Pending while the output stream is down and may still come back.
  let reconnecting: Promise<void> | undefined;
  let terminalNeeded: () => void = () => {};
  // The terminal can no longer be observed, although it may still run.
  let lost = false;
  let killed = false;

  const loseObservation = () => {
    lost = true;
    resolveExitedOnce({ exitCode: null, observationFailed: true });
  };

  const reconnect = async (
    failures: number,
    needed: Promise<void>,
  ): Promise<void> => {
    for (
      let attempt = failures;
      attempt < RECONNECT_ATTEMPTS && !killed;
      attempt++
    ) {
      if (attempt > 0)
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_RETRY_MS));
      try {
        await opts.beforeReconnect!(needed);
        if (killed) break;
        const next = await pty.connect(pid, {
          onData,
          timeoutMs: PTY_NO_TIMEOUT_MS,
        });
        void observe(next, attempt + 1);
        return;
      } catch (err) {
        // The sandbox answered that it no longer runs this terminal.
        if (err instanceof NotFoundError)
          return resolveExitedOnce({ exitCode: null });
        console.error(`${LOG_PREFIX} reconnect failed for pid=${pid}:`, err);
      }
    }
    loseObservation();
  };

  // Settles `exited` once: with the shell's own exit, or once its broken
  // output stream cannot be restored.
  const observe = async (
    stream: E2BCommandHandle,
    failures = 0,
  ): Promise<void> => {
    const connectedAt = Date.now();
    try {
      const { exitCode } = await stream.wait({ timeoutMs: PTY_NO_TIMEOUT_MS });
      resolveExitedOnce({ exitCode: exitCode ?? null });
    } catch (err) {
      // The SDK also rejects for any non-zero exit. A signal reads as -1.
      if (err instanceof CommandExitError)
        return resolveExitedOnce({
          exitCode: err.exitCode >= 0 ? err.exitCode : null,
        });
      if (!opts.beforeReconnect || killed) {
        console.error(`${LOG_PREFIX} pty wait() rejected for pid=${pid}:`, err);
        return loseObservation();
      }
      console.warn(`${LOG_PREFIX} output stream broke for pid=${pid}:`, err);
      const needed = new Promise<void>((resolve) => {
        terminalNeeded = resolve;
      });
      const stable = Date.now() - connectedAt >= STREAM_STABLE_MS;
      const attempt = reconnect(stable ? 0 : failures, needed).finally(() => {
        if (reconnecting === attempt) reconnecting = undefined;
      });
      reconnecting = attempt;
      for (const listener of Array.from(missedListeners)) listener();
    }
  };
  // Eagerly, so all consumers share the one resolution.
  void observe(handle);

  return {
    pid,
    async sendInput(bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
      // Sent only once its output can be seen again, and never twice.
      if (signal?.aborted) throw new TerminalInputCanceledError();
      while (reconnecting) {
        terminalNeeded();
        await waitForTerminalReadiness(reconnecting, signal);
      }
      if (signal?.aborted) throw new TerminalInputCanceledError();
      if (lost || killed) throw new TerminalInputRefusedError();
      await pty.sendInput(pid, bytes);
    },
    async resize(cols: number, rows: number): Promise<void> {
      await pty.resize(pid, { cols, rows });
    },
    async kill(): Promise<void> {
      killed = true;
      try {
        // E2B's `pty.kill` returns a boolean — `false` when the PTY was not
        // found (already exited, wrong pid, torn-down sandbox). Surface that
        // as an error so callers don't see a silent success.
        if (!(await pty.kill(pid)))
          throw new Error(`Failed to kill PTY process: pid=${pid}`);
      } finally {
        // No stream is left to report the exit, and none will be opened.
        if (reconnecting) loseObservation();
      }
    },
    onData(cb: (bytes: Uint8Array) => void): () => void {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    onOutputMissed(cb: () => void): () => void {
      missedListeners.add(cb);
      return () => {
        missedListeners.delete(cb);
      };
    },
    get exited() {
      return exited;
    },
  };
}
