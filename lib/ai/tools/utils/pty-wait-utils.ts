import { sliceHead, sliceTail } from "@/lib/utils/terminal-executor";
import type { PtySession } from "./pty-session-manager";
import type { PtyExitResult } from "./pty-exited-promise";

/** The Ask-mode unknown-outcome wording, for a terminal the run continues past. */
export const TERMINAL_OUTCOME_UNKNOWN_ERROR =
  "Terminal outcome is unknown: the connection to this terminal was interrupted and its output could not be recovered. It may still be running, and it no longer accepts input. Do not rerun this command automatically; it may already have executed.";

/** An exit observed while the connection was being re-verified. */
export const TERMINAL_OUTPUT_INCOMPLETE_ERROR =
  "Terminal output may be incomplete: this process exited while the connection to it was interrupted, so some of its output may be missing. It already ran; rerunning it would run it again.";

/** A live terminal whose connection was interrupted, for example by a pause. */
export const TERMINAL_OUTPUT_GAP_WARNING =
  "The connection to this terminal was interrupted. Anything it printed during the interruption is missing here.";

/**
 * Model-facing exit fields. A terminal whose outcome is unknown never reads
 * as exited: it carries the unknown outcome and its do-not-rerun guidance.
 * An exit whose output may be missing still reads as exited, with a warning.
 */
export function terminalExitFields(exit: PtyExitResult | null | undefined) {
  if (!exit) return {};
  if (exit.outcomeUnknown)
    return {
      executionOutcome: "unknown" as const,
      error: TERMINAL_OUTCOME_UNKNOWN_ERROR,
    };
  if (exit.outputIncomplete)
    return {
      exited: { exitCode: exit.exitCode },
      outputIncomplete: true as const,
      error: TERMINAL_OUTPUT_INCOMPLETE_ERROR,
    };
  return { exited: { exitCode: exit.exitCode } };
}

/**
 * Strip CSI + OSC ANSI escape sequences from model-facing output. Keeping a
 * small inline helper avoids pulling in `strip-ansi` which isn't currently a
 * dep. UI-side consumers still get the raw bytes via `data-terminal` events.
 *
 * Mirrors what a terminal displays for 7-bit ESC controls:
 * - OSC ends at BEL or ESC \, and CAN or SUB cancels it. For an unterminated
 *   OSC, recover only within the same line so later output is kept, and leave
 *   any new ESC for the next match.
 * - ESC + intermediate bytes (e.g. charset `ESC ( B`) is one sequence.
 * - An ESC directly followed by another ESC is discarded, and a sequence cut
 *   off at the end of the text (chunk or excerpt boundary) is dropped.
 * Decoded C1 code points (U+0080-U+009F) are left as text.
 */
export const ANSI_REGEX =
  /\x1B(?:\[[0-?]*[ -/]*(?:[@-~]|$)|\](?:[^\x07\x18\x1A\x1B]*(?:[\x07\x18\x1A]|\x1B\\)|[^\x07\x18\x1A\x1B\n]*(?=\x1B|$))|[ -/]+(?:[0-~]|$)|[@-Z\\-_]|(?=\x1B)|$)/g;

export const stripAnsi = (text: string): string => text.replace(ANSI_REGEX, "");

/**
 * DCS, SOS, PM and APC strings, e.g. Sixel or Kitty images. They end at ESC \
 * or U+009C, and CAN or SUB cancels them. An unterminated string follows the
 * OSC rule above.
 */
const DEVICE_STRING =
  /\x1B[PX^_](?:[^\x18\x1A\x1B\x9C]*(?:[\x18\x1A\x9C]|\x1B\\)|[^\x18\x1A\x1B\x9C\n]*(?=\x1B|$))/;
const TERMINAL_CONTROLS = new RegExp(
  `${DEVICE_STRING.source}|${ANSI_REGEX.source}`,
  "g",
);

/**
 * `stripAnsi` that also drops device strings, for output the agent reads.
 * Approval checks must keep using `stripAnsi`: text hidden here could
 * otherwise skip a question to the user.
 */
export const stripTerminalControls = (text: string): string =>
  text.replace(TERMINAL_CONTROLS, "");

/**
 * Text fields of a terminal result. `output` is saved and is later evidence
 * for the approval reviewer, so it keeps device strings. `agentOutput` is set
 * only when the agent should read something shorter; see `terminalModelResult`.
 */
export const terminalOutputFields = (
  text: string,
  redact: (text: string) => string = (value) => value,
): { output: string; agentOutput?: string } => {
  const output = capOutput(redact(stripAnsi(text)));
  const agentOutput = capOutput(redact(stripTerminalControls(text)));
  return agentOutput === output ? { output } : { output, agentOutput };
};

/** A saved terminal result as the model reads it, without UI-only fields. */
export const terminalModelResult = ({
  rawSnapshot: _rawSnapshot,
  sessionSnapshot: _sessionSnapshot,
  callTiming: _callTiming,
  agentOutput,
  ...result
}: Record<string, unknown>): Record<string, unknown> =>
  typeof agentOutput === "string" ? { ...result, output: agentOutput } : result;

/**
 * Collect output for up to `timeoutMs`, then resolve. Aborts early on `signal`
 * or when the underlying process exits.
 *
 * Streams every raw chunk through `onChunk` for the UI writer before
 * consuming the session delta and returning.
 *
 * If `quietMs` is set, also resolves once `quietMs` of silence elapses *after*
 * the first chunk arrives — useful for "wait until the shell prompt redraws"
 * semantics where the full `timeoutMs` is only a hard ceiling. The quiet timer
 * is intentionally NOT armed pre-first-chunk so a slow shell startup (cold
 * `.zshrc`) doesn't return an empty result.
 */
export async function waitForOutput(
  session: PtySession,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onChunk: (chunk: Uint8Array) => void,
  consume: (s: PtySession) => Uint8Array,
  options?: { quietMs?: number },
): Promise<Uint8Array> {
  const quietMs = options?.quietMs;
  return new Promise<Uint8Array>((resolve) => {
    let settled = false;
    let quietTimer: ReturnType<typeof setTimeout> | null = null;

    const armQuietTimer = () => {
      if (!quietMs) return;
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish(), quietMs);
    };

    // Capture any bytes already buffered before subscription (e.g. data that
    // arrived during await sendInput's network RTT on E2B). Without this,
    // pre-subscription bytes reach only the buffer listener and are never
    // streamed to the UI.
    const preBuffered = consume(session);
    if (preBuffered.byteLength > 0) {
      try {
        onChunk(preBuffered);
      } catch (err) {
        console.error("[pty-wait-utils] onChunk failed:", err);
      }
      armQuietTimer();
    }

    const hardTimer = setTimeout(() => finish(), timeoutMs);

    const unsubscribe = session.handle.onData((bytes) => {
      if (settled) return;
      try {
        onChunk(bytes);
      } catch (err) {
        console.error("[pty-wait-utils] onChunk failed:", err);
      }
      armQuietTimer();
    });

    const onAbort = () => finish();
    signal?.addEventListener("abort", onAbort, { once: true });
    void session.handle.exited.then(finish, finish);
    // Stop can arrive while the caller awaits PTY creation or input delivery.
    if (signal?.aborted) finish();

    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (quietTimer) clearTimeout(quietTimer);
      try {
        unsubscribe();
      } catch (err) {
        console.error("[pty-wait-utils] unsubscribe failed:", err);
      }
      signal?.removeEventListener("abort", onAbort);
      const finalDelta = consume(session);
      const combined = new Uint8Array(
        preBuffered.byteLength + finalDelta.byteLength,
      );
      combined.set(preBuffered, 0);
      combined.set(finalDelta, preBuffered.byteLength);
      resolve(combined);
    }
  });
}

/**
 * Truncate model-visible output with a head/tail marker.
 * @param text - The text to potentially truncate
 * @param maxBytes - Maximum allowed bytes (default: 8192)
 */
export function capOutput(text: string, maxBytes: number = 8 * 1024): string {
  if (text.length <= maxBytes) return text;
  const head = Math.floor(maxBytes * 0.7);
  const tail = maxBytes - head - 64;
  // Surrogate-safe cuts: a lone surrogate makes OpenRouter reject the request.
  const start = sliceHead(text, head);
  const end = sliceTail(text, tail);
  const dropped = text.length - start.length - end.length;
  return start + `\n...[truncated ${dropped} bytes]...\n` + end;
}

/**
 * Peek at `session.handle.exited` without blocking. Returns the resolved
 * value if already settled, otherwise `null`.
 */
export async function peekExited(
  session: PtySession,
): Promise<PtyExitResult | null> {
  const sentinel: PtyExitResult = { exitCode: -0xdeadbeef };
  const result = await Promise.race([
    session.handle.exited,
    new Promise<typeof sentinel>((r) => {
      // Queue a microtask - if `exited` is already settled it'll win the race.
      Promise.resolve().then(() => r(sentinel));
    }),
  ]);
  if (result === sentinel) return null;
  return result;
}
