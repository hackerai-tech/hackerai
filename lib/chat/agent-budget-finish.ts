/**
 * Planned finish for ordinary Agent runs near a step or usage stop.
 *
 * While another working step and a final report still fit, the run continues
 * unchanged. Otherwise it may spend one delivery step limited to the
 * already-permitted get_terminal_files tool, then one final step with no
 * tools and a bounded output. The step and usage stops themselves, and what
 * they charge, are unchanged: this only decides how the remaining steps are
 * used before them.
 */

import type { BudgetMonitor } from "@/lib/chat/budget-monitor";

export type AgentBudgetFinishPhase = "delivery" | "final";
export type AgentBudgetFinishReason = "step" | "usage";

export type AgentBudgetFinishExposure = {
  phase: AgentBudgetFinishPhase;
  reason: AgentBudgetFinishReason;
};

/** Present only for runs in the eligible treatment. */
export type AgentBudgetFinishOptions = {
  /** Called at most once per run, when the first finish step is dispatched. */
  onExposed: (event: AgentBudgetFinishExposure) => void;
};

/** Finish reason for a run that ended with its planned usage final report. */
export const USAGE_BUDGET_FINISH_REASON = "budget-wrapup";

/** The only tool a delivery step may keep, and only if already permitted. */
export const BUDGET_FINISH_DELIVERY_TOOL = "get_terminal_files";

/** Output bound for finish steps; reasoning counts toward it. */
export const BUDGET_FINISH_MAX_OUTPUT_TOKENS = 8_000;
/** Below this, use the local handoff instead of starting another request. */
const MIN_REPORT_TOKENS = 256;

/** Estimates miss sandbox time and provider variance; keep a 25% cushion. */
const USAGE_SAFETY_FACTOR = 1.25;

/** Usage inputs, all in the budget points `BudgetMonitor` charges. */
export type BudgetFinishUsage = {
  /** Points left before the usage stop. */
  remainingPoints: number;
  /** Next ordinary step, from the actual recent cost trend. */
  workStepPoints: number;
  /**
   * Input of a step whose tool list changes. That change breaks the provider
   * prompt cache, so price the current context as uncached input.
   */
  restrictedInputPoints: number;
  /** Selected model's output price per token, in points. */
  outputPointsPerToken: number;
};

/**
 * Usage inputs for the next request, or undefined before the first checked
 * step and when no usage stop applies.
 */
export function getBudgetFinishUsage(
  monitor:
    | Pick<BudgetMonitor, "getStopHeadroom" | "estimateModelRequestPoints">
    | null
    | undefined,
  request: { modelName: string; inputTokens: number },
  additionalCostDollars = 0,
): BudgetFinishUsage | undefined {
  const headroom = monitor?.getStopHeadroom(additionalCostDollars);
  if (!monitor || !headroom) return undefined;
  const priced = monitor.estimateModelRequestPoints(request);
  return {
    remainingPoints: headroom.remainingPoints,
    workStepPoints:
      headroom.nextStepCostPoints ?? headroom.recentStepCostPoints,
    restrictedInputPoints: priced.inputPoints,
    outputPointsPerToken: priced.outputPointsPerToken,
  };
}

export type BudgetFinishDecision = {
  phase: AgentBudgetFinishPhase;
  reason: AgentBudgetFinishReason;
  maxOutputTokens: number;
};

const finite = (value: number) => (Number.isFinite(value) ? value : 0);

const restrictedStepPoints = (usage: BudgetFinishUsage, outputTokens: number) =>
  Math.max(
    finite(usage.workStepPoints),
    finite(usage.restrictedInputPoints) +
      outputTokens * Math.max(0, finite(usage.outputPointsPerToken)),
  );

/** A delivery must still leave room for a report after any compaction. */
export function affordableFinishTokens(
  usage: BudgetFinishUsage,
  phase: AgentBudgetFinishPhase,
) {
  const points = finite(usage.remainingPoints) / (phase === "delivery" ? 2 : 1);
  const perToken = finite(usage.outputPointsPerToken);
  const available =
    points / USAGE_SAFETY_FACTOR - finite(usage.restrictedInputPoints);
  if (available <= 0) return 0;
  if (perToken <= 0) return BUDGET_FINISH_MAX_OUTPUT_TOKENS;
  const tokens = Math.floor(available / perToken);
  return tokens < MIN_REPORT_TOKENS
    ? 0
    : Math.min(BUDGET_FINISH_MAX_OUTPUT_TOKENS, tokens);
}

const usagePhase = (
  usage: BudgetFinishUsage,
  deliveryPossible: boolean,
): AgentBudgetFinishPhase | undefined => {
  const remaining = finite(usage.remainingPoints);
  const finishStep = restrictedStepPoints(
    usage,
    BUDGET_FINISH_MAX_OUTPUT_TOKENS,
  );
  const finish = (deliveryPossible ? finishStep : 0) + finishStep;
  const work = Math.max(0, finite(usage.workStepPoints));
  if (remaining >= (work + finish) * USAGE_SAFETY_FACTOR) return undefined;
  if (deliveryPossible && remaining >= finish * USAGE_SAFETY_FACTOR)
    return "delivery";
  return "final";
};

const stepPhase = (
  completedSteps: number,
  maxSteps: number,
  deliveryPossible: boolean,
): AgentBudgetFinishPhase | undefined => {
  if (!Number.isFinite(completedSteps) || !(maxSteps > 0)) return undefined;
  const stepsLeft = maxSteps - completedSteps;
  if (stepsLeft <= 1) return "final";
  if (stepsLeft === 2 && deliveryPossible) return "delivery";
  return undefined;
};

const PHASE_RANK = { delivery: 1, final: 2 } as const;

/**
 * Chooses the finish phase for the next model step, or undefined to keep
 * working. A latched reason keeps every later step, including steps of a
 * replacement stream, on the final report.
 */
export function decideBudgetFinish(args: {
  latchedReason?: AgentBudgetFinishReason;
  /** get_terminal_files is permitted for this step. */
  deliveryAvailable: boolean;
  completedSteps: number;
  maxSteps: number;
  /** Absent before the first checked step or without a usage stop. */
  usage?: BudgetFinishUsage;
}): BudgetFinishDecision | undefined {
  const { usage } = args;
  const finalOutputTokens = () =>
    usage
      ? affordableFinishTokens(usage, "final")
      : BUDGET_FINISH_MAX_OUTPUT_TOKENS;
  if (args.latchedReason) {
    return {
      phase: "final",
      reason: args.latchedReason,
      maxOutputTokens: finalOutputTokens(),
    };
  }
  const deliveryPossible = args.deliveryAvailable;
  const byStep = stepPhase(
    args.completedSteps,
    args.maxSteps,
    deliveryPossible,
  );
  const byUsage = usage ? usagePhase(usage, deliveryPossible) : undefined;
  if (!byStep && !byUsage) return undefined;
  // The stricter phase wins. On a tie the step limit, which stops the run
  // regardless of cost, names it.
  const reason: AgentBudgetFinishReason =
    byUsage && (!byStep || PHASE_RANK[byUsage] > PHASE_RANK[byStep])
      ? "usage"
      : "step";
  const phase = (reason === "usage" ? byUsage : byStep)!;
  return {
    phase,
    reason,
    // A usage-chosen delivery step already leaves room for a full
    // final report, so only the final step's bound depends on what is left.
    maxOutputTokens:
      phase === "final" ? finalOutputTokens() : BUDGET_FINISH_MAX_OUTPUT_TOKENS,
  };
}

/**
 * Per-request instruction for the current finish phase. It states no step or
 * cost estimate, so it never goes stale, and it is sent only as the request's
 * trailing message: never saved in history, replay or compaction checkpoints.
 */
export function budgetFinishNotice({
  phase,
  reason,
}: AgentBudgetFinishExposure): string {
  const limit = reason === "usage" ? "usage" : "step";
  const body =
    phase === "delivery"
      ? `This is the last opportunity to deliver files before the ${limit} limit. Use get_terminal_files only for requested files that are ready and have not already been delivered. Do not start new work. If no delivery is needed, give the final report now. Otherwise the next step is a tool-free final report.`
      : `This is the last request before the ${limit} limit. Tools are disabled. Give the user the most useful result first. Separate completed, blocked, and unverified work. List unfinished items and the next step if needed. Claim only what the tool results support. Keep it concise.`;
  return `<system-reminder>
<agent_budget_finish phase="${phase}">
${body}
</agent_budget_finish>
</system-reminder>`;
}

/**
 * Restricts a step's tools for its finish phase without granting any tool.
 * `activeTools` undefined means every tool in `allTools` is permitted.
 */
export function budgetFinishActiveTools<T extends string | number | symbol>(
  phase: AgentBudgetFinishPhase,
  activeTools: readonly T[] | undefined,
  allTools: readonly T[],
): T[] {
  if (phase === "final") return [];
  const permitted = activeTools ?? allTools;
  return permitted.filter(
    (name) => String(name) === BUDGET_FINISH_DELIVERY_TOOL,
  );
}
