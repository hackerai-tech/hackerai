import { createHash } from "node:crypto";

/** A repeated result is evidence to inspect, not proof of failure. */
export type AgentGuardrailObservation = {
  reason: string;
  action: "observe" | "nudge" | "exclude" | "halt";
  tool_names: string[];
  repeat_count: number;
  cycle_length?: number;
  step_count: number;
  configured_max_steps: number;
  run_cost_dollars?: number;
};

export type ToolResultCycle = {
  toolNames: string[];
  repeatCount: number;
  cycleLength: number;
  /** Every result in the cycle explicitly confirms no operation was executed. */
  confirmedNonExecution?: true;
  /** Present for confirmed non-execution cycles. */
  toolCallCount?: number;
};

type ToolCall = { toolCallId: string; toolName: string; input: unknown };
type ToolResult = { toolCallId: string; output: unknown };
type Step = {
  fingerprint: string;
  toolNames: string[];
  confirmedNonExecution: boolean;
  toolCallCount: number;
};
const MAX_PERIOD = 4;
const REPORT_LAPS = [3, 5] as const;
const POLLING_TOOLS = new Set(["interact_terminal_session", "wait_for_agents"]);
const TERMINAL_BOOKKEEPING_FIELDS = new Set([
  "session",
  "recordPath",
  "recordPersistenceStatus",
  "recordPersistenceFailed",
  "pid",
  "rawSnapshot",
  "callTiming",
]);

// New handles and replay bytes are not new command evidence. Preserve stdout,
// errors, exit status and provenance so real output or environment changes
// still break the cycle. Other tools keep their complete result fingerprint.
function comparisonOutput(toolName: string, output: unknown): unknown {
  try {
    if (
      (toolName !== "run_terminal_cmd" &&
        toolName !== "interact_terminal_session") ||
      !output ||
      typeof output !== "object" ||
      Object.getPrototypeOf(output) !== Object.prototype
    )
      return output;
    const result = (output as Record<string, unknown>).result;
    if (
      !result ||
      typeof result !== "object" ||
      Object.getPrototypeOf(result) !== Object.prototype
    )
      return output;
    return {
      ...output,
      result: Object.fromEntries(
        Object.entries(result).filter(
          ([key]) => !TERMINAL_BOOKKEEPING_FIELDS.has(key),
        ),
      ),
    };
  } catch {
    return output; // The bounded fingerprint rejects unsupported values.
  }
}

// Never retain inputs/results or emit their hashes. Oversized, cyclic, or exotic
// values break observation rather than adding work to an already expensive run.
function fingerprint(value: unknown): string | undefined {
  let remaining = 65_536;
  let nodes = 0;
  const seen = new WeakSet<object>();
  const normalize = (item: unknown, depth = 0): unknown => {
    if (++nodes > 2_048 || depth > 20) throw new Error("Observation limit");
    if (typeof item === "string") {
      remaining -= item.length;
      if (remaining < 0) throw new Error("Observation limit");
      return item;
    }
    if (item === null || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item !== "object" || seen.has(item))
      throw new Error("Unsupported observation");
    seen.add(item);
    if (Array.isArray(item)) {
      if (item.length > 2_048) throw new Error("Observation limit");
      return ["array", item.map((entry) => normalize(entry, depth + 1))];
    }
    if (Object.getPrototypeOf(item) !== Object.prototype)
      throw new Error("Unsupported observation");
    const keys = Object.keys(item);
    if (keys.length > 2_048) throw new Error("Observation limit");
    return [
      "object",
      keys
        .sort()
        .map((key) => [
          normalize(key, depth + 1),
          normalize((item as Record<string, unknown>)[key], depth + 1),
        ]),
    ];
  };
  try {
    return createHash("sha256")
      .update(JSON.stringify(normalize(value)))
      .digest("hex");
  } catch {
    return undefined;
  }
}

/** Bounded request-lifetime history, shared by replacement provider streams. */
export class ToolLoopObserver {
  private history: Step[] = [];
  private currentCycle: ToolResultCycle | undefined;
  private reported = new Set<string>();

  /** Latest completed-step cycle, including laps that do not emit a nudge. */
  getCurrentCycle(): ToolResultCycle | undefined {
    return this.currentCycle;
  }

  /** Break evidence continuity while retaining per-request telemetry limits. */
  reset(): void {
    this.history = [];
    this.currentCycle = undefined;
  }

  /** Share report suppression across fallback streams to bound per-request log volume. */
  shouldReport(reason: string, action: string, repeatCount: number): boolean {
    const key = `${reason}:${action}:${repeatCount}`;
    if (this.reported.size >= 16 || this.reported.has(key)) return false;
    this.reported.add(key);
    return true;
  }

  /** Incomplete or unsupported steps break the chain; never infer progress across a gap. */
  observe(
    calls: readonly ToolCall[],
    results: readonly ToolResult[],
    allowedTools: ReadonlySet<string>,
  ): ToolResultCycle | undefined {
    const previousCycle = this.currentCycle;
    this.currentCycle = undefined;
    const clear = () => {
      this.reset();
      return undefined;
    };
    if (!calls.length || calls.length > 64 || results.length > 64)
      return clear();
    // Waiting is expected to return unchanged output. Do not remove these steps
    // and accidentally join otherwise unrelated calls into a repeating cycle.
    if (calls.every((call) => POLLING_TOOLS.has(call.toolName))) return clear();
    const signatures: string[] = [];
    let confirmedNonExecution = true;
    for (const call of calls) {
      if (!allowedTools.has(call.toolName)) return clear();
      const result = results.find(
        (entry) => entry.toolCallId === call.toolCallId,
      );
      if (!result) return clear();
      const output = result.output;
      confirmedNonExecution &&=
        (call.toolName === "file" ||
          call.toolName === "file_edit" ||
          call.toolName === "file_write") &&
        output !== null &&
        typeof output === "object" &&
        Object.getPrototypeOf(output) === Object.prototype &&
        (output as Record<string, unknown>).executionOutcome === "not_executed";
      const input =
        call.input &&
        typeof call.input === "object" &&
        Object.getPrototypeOf(call.input) === Object.prototype
          ? Object.fromEntries(
              Object.entries(call.input).filter(
                ([key]) => key !== "brief" && key !== "explanation",
              ),
            )
          : call.input;
      const signature = fingerprint([
        call.toolName,
        input,
        comparisonOutput(call.toolName, result.output),
      ]);
      if (!signature) return clear();
      signatures.push(signature);
    }
    this.history.push({
      fingerprint: signatures.sort().join(":"),
      toolNames: [...new Set(calls.map((call) => call.toolName))],
      confirmedNonExecution,
      toolCallCount: calls.length,
    });
    this.history = this.history.slice(-MAX_PERIOD * REPORT_LAPS[1]);
    for (let period = 1; period <= MAX_PERIOD; period++) {
      let laps = 1;
      const end = this.history.length;
      while (
        end >= (laps + 1) * period &&
        this.history
          .slice(end - (laps + 1) * period, end - laps * period)
          .every(
            (step, index) =>
              step.fingerprint ===
              this.history[end - period + index].fingerprint,
          )
      )
        laps++;
      if (laps >= REPORT_LAPS[0]) {
        const cycleSteps = this.history.slice(-period);
        this.currentCycle = {
          toolNames: [...new Set(cycleSteps.flatMap((step) => step.toolNames))],
          repeatCount: laps,
          cycleLength: period,
          ...(cycleSteps.every((step) => step.confirmedNonExecution)
            ? {
                confirmedNonExecution: true as const,
                toolCallCount: cycleSteps[0].toolCallCount,
              }
            : {}),
        };
        // Rotating ABABAB into BABABA is still the same lap. Expose current
        // state to the hard stop, but only emit a nudge when a threshold is
        // first reached. A gap or changed result clears previousCycle.
        const reachedThreshold =
          (REPORT_LAPS as readonly number[]).includes(laps) &&
          (previousCycle?.repeatCount !== laps ||
            previousCycle.cycleLength !== period);
        return reachedThreshold ? this.currentCycle : undefined;
      }
    }
    return undefined;
  }
}

export type RepeatedToolOutputNotice = {
  toolName: "run_terminal_cmd";
  repeatCount: number;
};

/** Consecutive varied terminal commands returning identical non-empty output. */
export const REPEATED_TOOL_OUTPUT_THRESHOLD = 4;
/** Bounded actual exposures per request, shared across fallback streams. */
export const MAX_REPEATED_TOOL_OUTPUT_NOTICES = 2;
const MIN_REPEATED_OUTPUT_CHARS = 16;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  Object.getPrototypeOf(value) === Object.prototype;

/**
 * Detects varied `run_terminal_cmd` commands returning the exact same non-empty
 * normalized output across consecutive steps (e.g. WAF/403 blocks, rate limits,
 * or auth redirects with exitCode 0 that escape exact-cycle and non-zero failure
 * detectors). Retains only a SHA-256 digest and streak count; never raw output.
 */
export class RepeatedToolOutputRecovery {
  private lastOutputDigest: string | undefined;
  private streak = 0;
  private pending: RepeatedToolOutputNotice | undefined;
  private exposures = 0;

  getPendingNotice(): RepeatedToolOutputNotice | undefined {
    return this.exposures < MAX_REPEATED_TOOL_OUTPUT_NOTICES
      ? this.pending
      : undefined;
  }

  /** Call only when the notice reached an actual provider request. */
  recordExposure(notice: RepeatedToolOutputNotice): void {
    this.exposures++;
    if (this.pending === notice) this.pending = undefined;
  }

  reset(): void {
    this.lastOutputDigest = undefined;
    this.streak = 0;
    this.pending = undefined;
  }

  observe(
    calls: readonly ToolCall[],
    results: readonly ToolResult[],
    { armNotice }: { armNotice: boolean },
  ): RepeatedToolOutputNotice | undefined {
    if (calls.length !== 1 || results.length > 64) {
      this.reset();
      return undefined;
    }
    const [call] = calls;
    if (call.toolName !== "run_terminal_cmd") {
      this.reset();
      return undefined;
    }
    const resultEntry = results.find(
      (entry) => entry.toolCallId === call.toolCallId,
    );
    if (!resultEntry || !isPlainRecord(resultEntry.output)) {
      this.reset();
      return undefined;
    }
    const inner = resultEntry.output.result;
    if (
      !isPlainRecord(inner) ||
      (inner.status !== "completed" && inner.status !== "failed") ||
      inner.approvalDenied === true ||
      inner.executionOutcome !== undefined ||
      typeof inner.output !== "string" ||
      inner.output.trim().length < MIN_REPEATED_OUTPUT_CHARS
    ) {
      this.reset();
      return undefined;
    }

    const digest = fingerprint([
      call.toolName,
      comparisonOutput(call.toolName, resultEntry.output),
    ]);
    if (!digest) {
      this.reset();
      return undefined;
    }

    if (digest === this.lastOutputDigest) {
      this.streak++;
    } else {
      this.lastOutputDigest = digest;
      this.streak = 1;
      this.pending = undefined;
    }

    if (!armNotice) {
      this.pending = undefined;
      return undefined;
    }
    if (
      this.streak >= REPEATED_TOOL_OUTPUT_THRESHOLD &&
      this.streak % REPEATED_TOOL_OUTPUT_THRESHOLD === 0
    ) {
      const notice: RepeatedToolOutputNotice = {
        toolName: "run_terminal_cmd",
        repeatCount: this.streak,
      };
      if (this.exposures < MAX_REPEATED_TOOL_OUTPUT_NOTICES) {
        this.pending = notice;
      }
      return notice;
    }
    return undefined;
  }
}

export function buildRepeatedToolOutputNotice({
  toolName,
  repeatCount,
}: RepeatedToolOutputNotice): string {
  return (
    `[REPEATED IDENTICAL OUTPUT] ${toolName} returned the exact same output across ${repeatCount} consecutive commands. ` +
    "This usually indicates a shared blocker (such as a WAF/403 block, auth redirect, rate limit, or unchanged target state). " +
    "Stop varying minor parameters; inspect the response or prerequisite directly, pivot to a materially different approach, or explain the blocker and what remains unverified."
  );
}
