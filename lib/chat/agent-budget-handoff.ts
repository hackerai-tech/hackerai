import type { UIMessage, UIMessageStreamWriter } from "ai";
import type { AgentStreamState } from "@/lib/api/agent-stream-runner";
import type { AgentStopSignalSource } from "./agent-stop-signal";
import { USAGE_BUDGET_FINISH_REASON } from "./agent-budget-finish";
import { appendAgentInterruption } from "./agent-long-provider-retry";
import {
  BUDGET_EXHAUSTION_FINISH_REASON,
  STEP_LIMIT_FINISH_REASON,
} from "./stop-conditions";

export const AGENT_BUDGET_FINISH_FLAG = "agent-budget-finish-v1";

type FinishState = Pick<
  AgentStreamState,
  | "budgetFinishReason"
  | "budgetStepFinish"
  | "stoppedDueToBudgetExhaustion"
  | "stoppedDueToStepLimit"
  | "stoppedDueToElapsedTimeout"
  | "stoppedDueToAgentRunSpendCap"
  | "streamFinishReason"
  | "lastStepHasText"
>;

/** A budget abort can arrive before the first final step, or during settlement.
 * A previously completed tool step with commentary is not a final report. */
export function finishAgentBudgetTurn({
  state,
  messages,
  messageId,
  writer,
  stopSource,
  canceled,
  providerFailed,
  savedFiles,
  unfinishedTodos,
}: {
  state: FinishState;
  messages: UIMessage[];
  messageId: string;
  writer: UIMessageStreamWriter;
  stopSource?: AgentStopSignalSource;
  canceled: boolean;
  providerFailed: boolean;
  savedFiles: number;
  unfinishedTodos: number;
}): "model" | "fallback" | undefined {
  if (
    canceled ||
    state.stoppedDueToElapsedTimeout ||
    state.stoppedDueToAgentRunSpendCap ||
    (stopSource &&
      stopSource !== "budget_monitor" &&
      stopSource !== "usage_settlement_uncovered")
  )
    return;

  const exhausted = state.stoppedDueToBudgetExhaustion;
  const reason = exhausted
    ? "exhausted"
    : (state.budgetFinishReason ??
      (state.stoppedDueToStepLimit ? "step" : undefined));
  if (!reason) return;
  // Forecasts do not prove an empty balance. Keep errors as errors and never
  // attribute a shortened report to a natural finish or a billing stop.
  const earlyStepAnswer =
    reason === "step" &&
    !state.stoppedDueToStepLimit &&
    state.budgetStepFinish === "stop" &&
    state.lastStepHasText;
  if (!providerFailed && !earlyStepAnswer) {
    state.streamFinishReason =
      reason === "exhausted"
        ? BUDGET_EXHAUSTION_FINISH_REASON
        : reason === "step"
          ? STEP_LIMIT_FINISH_REASON
          : USAGE_BUDGET_FINISH_REASON;
  }

  const assistant = messages.findLast(
    (m) => m.role === "assistant" && m.id === messageId,
  );
  const last = assistant?.parts.findLast(
    (part) =>
      part.type === "text" ||
      part.type.startsWith("tool-") ||
      part.type === "dynamic-tool" ||
      part.type === "step-start",
  );
  if (
    !providerFailed &&
    state.budgetStepFinish === "stop" &&
    state.lastStepHasText &&
    last?.type === "text" &&
    last.text.trim()
  )
    return "model";

  const notice = [
    reason === "exhausted"
      ? "Agent reached the usage limit before finishing the report."
      : reason === "step"
        ? "Agent reached the step limit before finishing the report."
        : "Agent paused near the usage limit before finishing the report.",
    savedFiles > 0 &&
      (savedFiles === 1
        ? "One file was saved."
        : `${savedFiles} files were saved.`),
    unfinishedTodos > 0 &&
      (unfinishedTodos === 1
        ? "One checklist item from this run remains open."
        : `${unfinishedTodos} checklist items from this run remain open.`),
    "Review the results above before repeating any action.",
    reason === "exhausted"
      ? "Continue in this chat when usage is available."
      : "Continue in this chat to pick up where you left off.",
  ]
    .filter(Boolean)
    .join(" ");
  appendAgentInterruption(messages, messageId, writer, {
    text: last?.type === "text" ? "\n\n" + notice : notice,
    kind: "budget",
  });
  return "fallback";
}
