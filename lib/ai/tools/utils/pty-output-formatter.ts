/**
 * PTY output formatting for model- and UI-facing text.
 *
 * `cleanPtyForUI` feeds raw PTY bytes through a headless xterm so cursor /
 * erase CSI sequences produce the same visible text xterm.js would render
 * in the browser. Falls back to regex ANSI stripping in environments that
 * don't have `@xterm/headless` (test / jsdom).
 */

import { DEFAULT_PTY_COLS } from "./pty-session-manager";

// The headless parser needs to see the SAME column count as the runtime PTY
// so ANSI line-wrapping/cursor math lines up. Rows + scrollback are
// intentionally much larger than runtime geometry — they're sizing the
// in-memory scrollback replay, not the live terminal.
const PARSER_ROWS = 500;
const PARSER_SCROLLBACK = 5000;
const MAX_REPORTED_XTERM_DIAGNOSTICS = 10_000;

export type PtyParserLogBudget = { remaining_logs: number };

export const createPtyParserLogBudget = (): PtyParserLogBudget => ({
  remaining_logs: 1,
});

type XtermLogger = {
  trace: (message: string, ...args: unknown[]) => void;
  debug: (message: string, ...args: unknown[]) => void;
  info: (message: string, ...args: unknown[]) => void;
  warn: (message: string, ...args: unknown[]) => void;
  error: (message: string | Error, ...args: unknown[]) => void;
};

export type PtyParserLogContext = {
  service: "agent-long" | "chat-handler";
  environment: string;
  request_id: string | null;
  trigger_run_id: string | null;
  chat_id: string;
  user_id: string;
  session_id: string;
  log_budget?: PtyParserLogBudget;
};

let TerminalCtor:
  | (new (opts: {
      cols: number;
      rows: number;
      scrollback: number;
      allowProposedApi?: boolean;
      logLevel?: "error";
      logger?: XtermLogger;
    }) => {
      write: (data: string, callback?: () => void) => void;
      buffer: {
        active: {
          length: number;
          getLine: (i: number) =>
            | {
                isWrapped?: boolean;
                translateToString: (trimRight: boolean) => string;
              }
            | undefined;
        };
      };
      dispose: () => void;
    })
  | null = null;

try {
  TerminalCtor = require("@xterm/headless").Terminal;
} catch (err) {
  console.warn(
    "[pty-output-formatter] xterm/headless not available, using regex fallback:",
    err,
  );
}

// Comprehensive ANSI/VT100 escape sequence patterns
const ANSI_PATTERNS = [
  /\x1B\[[0-9;]*[A-Za-z]/g, // CSI sequences: cursor, colors, clear
  /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, // OSC sequences
  /\x1B[PX^_][^\x1B]*\x1B\\/g, // DCS, SOS, PM, APC
  /\x1B[@-Z\\-_]/g, // Single-char escapes (Fe)
  /\x1B\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]/g, // Full CSI
  /\x9B[0-9;]*[A-Za-z]/g, // 8-bit CSI (C1)
];

function fallbackClean(text: string): string {
  let result = text;
  for (const pattern of ANSI_PATTERNS) {
    result = result.replace(pattern, "");
  }
  return result
    .replace(/\r\n/g, "\n")
    .replace(/\r(?!\n)/g, "") // CR without LF (overwrite mode)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ""); // Other control chars
}

function createXtermDiagnosticTracker(): {
  logger: XtermLogger;
  snapshot: () => {
    parserErrorCount: number;
    otherErrorCount: number;
    countCapped: boolean;
  };
} {
  let parserErrorCount = 0;
  let otherErrorCount = 0;
  let countCapped = false;
  const increment = (kind: "parser" | "other"): void => {
    const current = kind === "parser" ? parserErrorCount : otherErrorCount;
    if (current >= MAX_REPORTED_XTERM_DIAGNOSTICS) {
      countCapped = true;
      return;
    }
    if (kind === "parser") parserErrorCount += 1;
    else otherErrorCount += 1;
  };
  const noop = (): void => {};

  return {
    logger: {
      trace: noop,
      debug: noop,
      info: noop,
      warn: noop,
      error: (message) =>
        increment(
          typeof message === "string" && message.startsWith("Parsing error")
            ? "parser"
            : "other",
        ),
    },
    snapshot: () => ({ parserErrorCount, otherErrorCount, countCapped }),
  };
}

function logAggregatedXtermDiagnostics(
  text: string,
  cleaned: string,
  context: PtyParserLogContext | undefined,
  diagnostics: ReturnType<
    ReturnType<typeof createXtermDiagnosticTracker>["snapshot"]
  >,
): void {
  if (diagnostics.parserErrorCount === 0 && diagnostics.otherErrorCount === 0) {
    return;
  }
  if (context?.log_budget && context.log_budget.remaining_logs <= 0) return;
  if (context?.log_budget) context.log_budget.remaining_logs -= 1;

  console.warn(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "warn",
      event: "pty_xterm_diagnostics_aggregated",
      service: context?.service ?? "terminal-tools",
      environment:
        context?.environment ??
        process.env.TRIGGER_ENV ??
        process.env.VERCEL_ENV ??
        process.env.NODE_ENV ??
        "unknown",
      request_id: context?.request_id ?? null,
      trigger_run_id: context?.trigger_run_id ?? null,
      chat_id: context?.chat_id ?? null,
      user_id: context?.user_id ?? null,
      session_id: context?.session_id ?? null,
      reason:
        diagnostics.otherErrorCount > 0
          ? diagnostics.parserErrorCount > 0
            ? "mixed_xterm_errors"
            : "xterm_error"
          : "xterm_parser_error",
      parser_error_count: diagnostics.parserErrorCount,
      other_error_count: diagnostics.otherErrorCount,
      diagnostic_count_capped: diagnostics.countCapped,
      diagnostic_log_scope: context?.trigger_run_id ? "task_run" : "request",
      diagnostic_log_limit: context?.log_budget ? 1 : null,
      input_bytes: Buffer.byteLength(text, "utf8"),
      cleaned_output_chars: cleaned.length,
    }),
  );
}

export async function cleanPtyForUI(
  text: string,
  logContext?: PtyParserLogContext,
  redactText?: (text: string) => string,
): Promise<string> {
  const input = redactText ? redactText(text) : text;
  if (TerminalCtor) {
    const diagnostics = createXtermDiagnosticTracker();
    const term = new TerminalCtor({
      cols: DEFAULT_PTY_COLS,
      rows: PARSER_ROWS,
      scrollback: PARSER_SCROLLBACK,
      allowProposedApi: true,
      logLevel: "error",
      logger: diagnostics.logger,
    });
    try {
      // `@xterm/headless` Terminal.write is asynchronous — it enqueues into a
      // WriteBuffer and processes on a later tick. Without the callback, the
      // buffer we read below is still empty. Await parsing completion before
      // snapshotting buffer.active.
      await new Promise<void>((resolve) => term.write(input, resolve));
      const buf = term.buffer.active;
      const rows: Array<{
        trimmed: string;
        full: string;
        isWrapped: boolean;
      }> = [];
      let lastNonEmpty = -1;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        const trimmed = line ? line.translateToString(true) : "";
        const full = line ? line.translateToString(false) : "";
        rows.push({
          trimmed,
          full,
          isWrapped: line?.isWrapped ?? false,
        });
        if (trimmed.trim()) lastNonEmpty = i;
      }
      const activeRows = rows.slice(0, lastNonEmpty + 1);
      const lines: string[] = [];
      if (redactText) {
        // Re-check soft-wrapped logical lines after ANSI stripping so a value
        // broken by escape codes across DEFAULT_PTY_COLS still masks cleanly.
        for (let i = 0; i < activeRows.length;) {
          let end = i + 1;
          while (end < activeRows.length && activeRows[end].isWrapped) {
            end++;
          }
          if (end - i > 1) {
            const logical = activeRows
              .slice(i, end)
              .map((row, offset) =>
                offset < end - i - 1 ? row.full : row.trimmed,
              )
              .join("");
            const redacted = redactText(logical);
            if (redacted !== logical) {
              lines.push(redacted);
              i = end;
              continue;
            }
          }
          for (let k = i; k < end; k++) {
            lines.push(redactText(activeRows[k].trimmed));
          }
          i = end;
        }
      } else {
        for (const row of activeRows) lines.push(row.trimmed);
      }
      const cleaned = lines.join("\n");
      logAggregatedXtermDiagnostics(
        input,
        cleaned,
        logContext,
        diagnostics.snapshot(),
      );
      return cleaned;
    } catch (err) {
      console.warn(
        "[pty-output-formatter] xterm parsing failed, using fallback:",
        err,
      );
    } finally {
      term.dispose();
    }
  }
  const fallback = fallbackClean(input);
  return redactText ? redactText(fallback) : fallback;
}

export const MAX_PERSISTED_RAW_SNAPSHOT_BYTES = 32 * 1024;
const ANSI_ESCAPE_RE = /[\x1B\x9B]/;

/**
 * Returns the UTF-8-safe tail of `bytes`, bounded to at most `maxBytes`.
 */
export function slicePtyTailBytes(
  bytes: Uint8Array,
  maxBytes: number = MAX_PERSISTED_RAW_SNAPSHOT_BYTES,
): Uint8Array {
  if (bytes.byteLength <= maxBytes) return bytes;
  const tail = bytes.subarray(bytes.byteLength - maxBytes);
  let offset = 0;
  // Advance past any UTF-8 continuation bytes (10xxxxxx) so decoding stays valid.
  while (offset < tail.byteLength && (tail[offset] & 0xc0) === 0x80) {
    offset += 1;
  }
  return tail.subarray(offset);
}

/**
 * Shapes `rawSnapshot` for streaming/persistence:
 * - Omit when `raw` has no ANSI escape sequences (identical to `sessionSnapshot`).
 * - Cap to a clean UTF-8 tail <= `maxBytes` (default 32 KiB) when ANSI codes exist.
 */
export function formatPersistedRawSnapshot(
  raw: string,
  maxBytes: number = MAX_PERSISTED_RAW_SNAPSHOT_BYTES,
): string | undefined {
  if (!raw || !ANSI_ESCAPE_RE.test(raw)) return undefined;
  const encoded = new TextEncoder().encode(raw);
  if (encoded.byteLength <= maxBytes) return raw;
  let sliced = slicePtyTailBytes(encoded, maxBytes);
  const firstNewline = sliced.indexOf(0x0a);
  if (firstNewline >= 0 && firstNewline + 1 < sliced.byteLength) {
    sliced = sliced.subarray(firstNewline + 1);
  }
  return new TextDecoder().decode(sliced);
}

interface SnapshotSource {
  snapshot(session: { sessionId: string; chatId: string }): Uint8Array;
}

/** Returns cleaned snapshot and optional capped raw ANSI snapshot for persistence. */
export async function getSessionSnapshots(
  mgr: SnapshotSource,
  session: { sessionId: string; chatId: string },
  logContext?: PtyParserLogContext,
  redactText?: (text: string) => string,
): Promise<{ raw?: string; cleaned: string }> {
  const bytes = mgr.snapshot(session);
  const rawText = new TextDecoder().decode(bytes);
  const cleaned = await cleanPtyForUI(rawText, logContext, redactText);
  const raw = formatPersistedRawSnapshot(
    redactText ? redactText(rawText) : rawText,
  );
  return { ...(raw !== undefined ? { raw } : {}), cleaned };
}
