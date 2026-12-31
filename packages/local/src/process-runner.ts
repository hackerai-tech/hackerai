import * as os from "os";
import { commandProcessEnv } from "./command-environment";
import type { CommandIdentity } from "./command-identity";

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

export interface ProcessRunOptions {
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
}

export interface ProcessRunResult {
  pid: number;
}

export interface ProcessRunnerEvents {
  data: (sessionId: string, data: string) => void;
  exit: (sessionId: string, exitCode: number) => void;
  error: (sessionId: string, error: Error) => void;
}

interface PtyProcess {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: { exitCode?: number }) => void): void;
}

interface PtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name: string;
      cols: number;
      rows: number;
      cwd: string;
      env: Record<string, string>;
      uid?: number;
      gid?: number;
    },
  ): PtyProcess;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const FLUSH_INTERVAL_MS = 16;
// Stay comfortably under MAX_DIRECT_MESSAGE_BYTES (32 KiB) so bursts publish
// as direct unfragmented Centrifugo frames instead of base64 fragments (+33%).
const FLUSH_THRESHOLD_BYTES = 16 * 1024; // 16 KB
const MAX_PTY_DATA_JSON_BYTES = 28 * 1024; // Leaves 4 KiB envelope headroom under 32 KiB
const SIGTERM_GRACE_MS = 5_000;
const SHUTDOWN_TIMEOUT_MS = SIGTERM_GRACE_MS + 2_000;

/**
 * Splits a PTY output burst on UTF-16 surrogate boundaries so each emitted
 * `pty_data` message fits under `MAX_DIRECT_MESSAGE_BYTES` (32 KiB) even with
 * heavy ANSI escape (`\u001b`) or UTF-8 expansion.
 */
export function splitPtyOutput(data: string): string[] {
  if (
    data.length * 6 <= MAX_PTY_DATA_JSON_BYTES ||
    Buffer.byteLength(JSON.stringify(data), "utf8") <= MAX_PTY_DATA_JSON_BYTES
  ) {
    return [data];
  }
  let middle = data.length >> 1;
  const code = data.charCodeAt(middle);
  if (code >= 0xdc00 && code <= 0xdfff) {
    middle = middle + 1 < data.length ? middle + 1 : middle - 1;
  }
  if (middle <= 0 || middle >= data.length) {
    return [data];
  }
  return [
    ...splitPtyOutput(data.slice(0, middle)),
    ...splitPtyOutput(data.slice(middle)),
  ];
}
export const NODE_PTY_UNAVAILABLE_MESSAGE =
  "Interactive terminal sessions are unavailable because node-pty could not be loaded. Non-interactive commands still work.";

const isExpectedAlreadyStoppedKillError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const record = error as Record<string, unknown>;
  const text = [record.name, record.message, record.code]
    .filter((value) => typeof value === "string" || typeof value === "number")
    .join(" ");
  return /\b(?:ESRCH|already (?:exited|gone|killed|stopped)|no such process|not[_\s-]?found)\b/i.test(
    text,
  );
};

export function isPtyAvailable(): boolean {
  try {
    require("node-pty");
    return true;
  } catch {
    return false;
  }
}

function loadPty(): PtyModule {
  try {
    return require("node-pty") as PtyModule;
  } catch (error: unknown) {
    const cause = error instanceof Error ? ` ${error.message}` : "";
    throw new Error(`${NODE_PTY_UNAVAILABLE_MESSAGE}${cause}`);
  }
}

// ---------------------------------------------------------------------------
// ProcessRunner
// ---------------------------------------------------------------------------

export class ProcessRunner {
  constructor(private readonly commandIdentity?: CommandIdentity) {}
  private readonly activeProcesses: Map<string, PtyProcess> = new Map();
  private readonly outputBuffers: Map<string, string> = new Map();
  private readonly pendingOutput = new Set<string>();
  private readonly killTimers: Map<string, NodeJS.Timeout> = new Map();
  private readonly listeners: Map<
    keyof ProcessRunnerEvents,
    ProcessRunnerEvents[keyof ProcessRunnerEvents]
  > = new Map();
  private flushTimer: NodeJS.Timeout | undefined;
  private flushSchedulingStopped = false;

  // -----------------------------------------------------------------------
  // Event registration
  // -----------------------------------------------------------------------

  on<K extends keyof ProcessRunnerEvents>(
    event: K,
    listener: ProcessRunnerEvents[K],
  ): void {
    this.listeners.set(event, listener);
  }

  // -----------------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------------

  run(
    sessionId: string,
    command: string,
    opts: ProcessRunOptions = {},
  ): ProcessRunResult {
    const cwd = opts.cwd ?? process.cwd();
    const cols = opts.cols ?? 120;
    const rows = opts.rows ?? 40;

    const shell = os.platform() === "darwin" ? "/bin/zsh" : "/bin/bash";

    const env: Record<string, string> = {
      ...((commandProcessEnv(process.env, undefined, undefined) ??
        process.env) as Record<string, string>),
      TERM: "xterm-256color",
    };

    if (opts.env) {
      Object.assign(env, opts.env);
    }
    if (this.commandIdentity) env.HOME = this.commandIdentity.home;

    const pty = loadPty();
    const proc = pty.spawn(shell, ["-l", "-c", command], {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env,
      ...(this.commandIdentity && {
        uid: this.commandIdentity.uid,
        gid: this.commandIdentity.gid,
      }),
    });

    this.activeProcesses.set(sessionId, proc);
    this.outputBuffers.set(sessionId, "");

    proc.onData((data: string) => {
      if (!data) return;
      const current = this.outputBuffers.get(sessionId) ?? "";
      const updated = current + data;
      this.outputBuffers.set(sessionId, updated);
      this.pendingOutput.add(sessionId);

      if (updated.length >= FLUSH_THRESHOLD_BYTES) {
        this.flush(sessionId);
      } else {
        this.scheduleFlush();
      }
    });

    proc.onExit(({ exitCode }) => {
      this.flush(sessionId);
      this.activeProcesses.delete(sessionId);
      this.outputBuffers.delete(sessionId);
      this.clearKillTimer(sessionId);
      this.emit("exit", sessionId, exitCode ?? -1);
    });

    return { pid: proc.pid };
  }

  write(sessionId: string, data: string): boolean {
    const proc = this.activeProcesses.get(sessionId);
    if (!proc) {
      return false;
    }
    proc.write(data);
    return true;
  }

  resize(sessionId: string, cols: number, rows: number): boolean {
    const proc = this.activeProcesses.get(sessionId);
    if (!proc) {
      return false;
    }
    proc.resize(cols, rows);
    return true;
  }

  stop(sessionId: string, _signal?: string): boolean {
    const proc = this.activeProcesses.get(sessionId);
    if (!proc) {
      return false;
    }

    if (!this.killProcess(sessionId, proc, "SIGTERM")) {
      return false;
    }

    // A failed lifecycle cleanup can be retried while the original SIGKILL
    // escalation is still pending. Preserve the earlier (sooner) timer rather
    // than orphaning it by overwriting the map entry with a later timer.
    if (this.killTimers.has(sessionId)) {
      return true;
    }

    const timer = setTimeout(() => {
      if (!this.activeProcesses.has(sessionId)) {
        this.clearKillTimer(sessionId);
        return;
      }

      try {
        // Keep tracking until node-pty confirms exit. Signal delivery is not
        // proof that the PTY process tree is gone.
        this.killProcess(sessionId, proc, "SIGKILL");
      } catch {
        // killProcess already emitted the error event.
      } finally {
        this.clearKillTimer(sessionId);
      }
    }, SIGTERM_GRACE_MS);
    this.killTimers.set(sessionId, timer);

    return true;
  }

  stopAll(): void {
    for (const sessionId of this.activeProcesses.keys()) {
      this.stop(sessionId);
    }
  }

  isRunning(sessionId: string): boolean {
    return this.activeProcesses.has(sessionId);
  }

  hasActiveSessions(): boolean {
    return this.activeProcesses.size > 0;
  }

  dispose(): void {
    this.stopAll();
    this.disposeTimers(false);
  }

  async shutdown(timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<void> {
    this.stopAll();
    const deadline = Date.now() + timeoutMs;
    while (this.activeProcesses.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (this.activeProcesses.size > 0) {
      throw new Error(
        `Timed out terminating ${this.activeProcesses.size} PTY process(es)`,
      );
    }
    this.disposeTimers(true);
  }

  private disposeTimers(clearKillTimers: boolean): void {
    this.flushSchedulingStopped = true;
    this.clearFlushTimer();
    if (clearKillTimers) {
      for (const timer of this.killTimers.values()) {
        clearTimeout(timer);
      }
      this.killTimers.clear();
    }
  }

  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

  private emit<K extends keyof ProcessRunnerEvents>(
    event: K,
    ...args: Parameters<ProcessRunnerEvents[K]>
  ): void {
    const listener = this.listeners.get(event) as
      ProcessRunnerEvents[K] | undefined;
    if (listener) {
      (listener as (...a: Parameters<ProcessRunnerEvents[K]>) => void)(...args);
    }
  }

  private flush(sessionId: string): void {
    this.pendingOutput.delete(sessionId);
    if (this.pendingOutput.size === 0) this.clearFlushTimer();
    const buffer = this.outputBuffers.get(sessionId);
    if (!buffer || buffer.length === 0) {
      return;
    }
    this.outputBuffers.set(sessionId, "");
    for (const chunk of splitPtyOutput(buffer)) {
      this.emit("data", sessionId, chunk);
    }
  }

  private flushAll(): void {
    for (const sessionId of [...this.pendingOutput]) {
      this.flush(sessionId);
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.flushSchedulingStopped) return;
    // Start the batch deadline with the first chunk; later chunks must not
    // postpone delivery. Quiet PTYs and idle clients need no flush timer.
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushAll();
    }, FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  private killProcess(
    sessionId: string,
    proc: PtyProcess,
    signal: string,
  ): boolean {
    try {
      proc.kill(signal);
      return true;
    } catch (error) {
      if (!isExpectedAlreadyStoppedKillError(error)) {
        this.emit(
          "error",
          sessionId,
          error instanceof Error ? error : new Error(String(error)),
        );
        throw error;
      }

      this.flush(sessionId);
      this.activeProcesses.delete(sessionId);
      this.outputBuffers.delete(sessionId);
      this.clearKillTimer(sessionId);
      return false;
    }
  }

  private clearKillTimer(sessionId: string): void {
    const timer = this.killTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.killTimers.delete(sessionId);
    }
  }
}
