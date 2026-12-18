import type { PostHog } from "posthog-node";
import { createAgentRunReporting } from "@/lib/analytics/agent-run-reporting";
import type { AgentUsageCheckpoint } from "@/lib/analytics/agent-usage-checkpoint";
import type { AgentRunReportField } from "@/lib/analytics/agent-run-report-receipt";
import {
  AGENT_API_ENDPOINT,
  AGENT_TRIGGER_TASK_ID,
  LEGACY_AGENT_API_ENDPOINT,
} from "@/lib/api/agent-endpoints";

/** The fields of a Trigger run read here; never its payload or output. */
export type CanceledAgentRunSnapshot = {
  id: string;
  status: string;
  taskIdentifier: string;
  startedAt?: Date;
  updatedAt?: Date;
  finishedAt?: Date;
  attemptCount?: number;
  costInCents?: number;
  durationMs?: number;
  metadata?: Record<string, unknown>;
};

export type CanceledAgentRunReportOutcome =
  | "reported"
  | "nothing_missing"
  | "not_canceled_agent_run"
  | "identity_unavailable"
  | "other_outcome"
  | "receipts_unavailable";

const SUBSCRIPTIONS = ["free", "pro", "pro-plus", "ultra", "team"];
const ENDPOINTS: string[] = [AGENT_API_ENDPOINT, LEGACY_AGENT_API_ENDPOINT];
const IDENTIFIER = /^[A-Za-z0-9_|:.-]{1,256}$/;

const nonNegative = (value: number | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

/** Identity the creating server wrote into run metadata at trigger time. */
function runIdentity(metadata: Record<string, unknown> | undefined) {
  const userId = metadata?.userId;
  const chatId = metadata?.chatId;
  const subscription = metadata?.subscription;
  const endpoint = metadata?.endpoint ?? LEGACY_AGENT_API_ENDPOINT;
  if (
    typeof userId !== "string" ||
    !IDENTIFIER.test(userId) ||
    typeof chatId !== "string" ||
    !IDENTIFIER.test(chatId) ||
    typeof subscription !== "string" ||
    !SUBSCRIPTIONS.includes(subscription) ||
    typeof endpoint !== "string" ||
    !ENDPOINTS.includes(endpoint)
  )
    return undefined;
  return { userId, chatId, subscription, endpoint };
}

/**
 * Step settlements are known incurred work, billed as they happened. They are
 * a lower bound: the step in flight when the run stopped is not included.
 */
function checkpointMeasurement(checkpoint: AgentUsageCheckpoint) {
  return {
    usage_checkpoint_cost_dollars: checkpoint.costDollars,
    usage_checkpoint_model_cost_dollars: checkpoint.modelCostDollars,
    usage_checkpoint_non_model_cost_dollars: checkpoint.nonModelCostDollars,
    usage_checkpoint_input_tokens: checkpoint.inputTokens,
    usage_checkpoint_output_tokens: checkpoint.outputTokens,
    usage_known_incurred_cost_dollars: checkpoint.costDollars,
    ...(checkpoint.triggerRunCostDollars !== undefined && {
      usage_trigger_run_cost_dollars: checkpoint.triggerRunCostDollars,
    }),
  };
}

/**
 * Fill reports for an Agent run that Trigger canceled after it started but
 * whose worker never reported, for example while it was suspended in a
 * durable wait (no onCancel or finally runs then). Analytics only: it never
 * settles, refunds, debits or retries usage.
 *
 * A confirmed delivery or final settlement takes precedence. If both the Redis
 * and Trigger delivery receipts are lost, retry with the worker's event UUID
 * and the run's end time so PostHog can deduplicate the retransmission.
 */
export async function reportCanceledAgentRun({
  runId,
  run,
  posthog,
  readCheckpoint,
  claimReport,
}: {
  runId: string;
  run: CanceledAgentRunSnapshot;
  posthog: PostHog | null;
  readCheckpoint: (
    runId: string,
  ) => Promise<AgentUsageCheckpoint | null | undefined>;
  claimReport: (
    runId: string,
    field: AgentRunReportField,
  ) => Promise<boolean | undefined>;
}): Promise<{
  outcome: CanceledAgentRunReportOutcome;
  reports: AgentRunReportField[];
}> {
  const none = (outcome: CanceledAgentRunReportOutcome) => ({
    outcome,
    reports: [],
  });
  if (
    run.id !== runId ||
    run.taskIdentifier !== AGENT_TRIGGER_TASK_ID ||
    run.status !== "CANCELED" ||
    !run.startedAt ||
    !((run.attemptCount ?? 0) >= 1)
  )
    return none("not_canceled_agent_run");
  const identity = runIdentity(run.metadata);
  if (!identity || !posthog) return none("identity_unavailable");
  // A later cancellation cannot relabel a prior success or error. An aborted
  // outcome says what happened, not whether the report reached PostHog.
  const outcome = run.metadata?.agentOutcome;
  if (outcome === "success" || outcome === "error")
    return none("other_outcome");

  const checkpoint = await readCheckpoint(runId);
  if (checkpoint === undefined) return none("receipts_unavailable");
  const settled = checkpoint !== null && checkpoint.phase !== "step";
  const wanted: AgentRunReportField[] = settled
    ? // A final settlement already reported the authoritative cost.
      ["terminal"]
    : ["terminal", "cost"];
  const reports: AgentRunReportField[] = [];
  for (const field of wanted) {
    if (field === "terminal" && run.metadata?.agentAbortDelivered === true)
      continue;
    const claimed = await claimReport(runId, field);
    if (claimed === undefined) return none("receipts_unavailable");
    if (claimed) reports.push(field);
  }
  if (!reports.length) return none("nothing_missing");

  const reporting = createAgentRunReporting({
    posthog,
    runId,
    userId: identity.userId,
    chatId: identity.chatId,
    subscription: identity.subscription,
    endpoint: identity.endpoint,
  });
  const triggerCostDollars =
    run.costInCents === undefined ? undefined : run.costInCents / 100;
  reporting.finalize({
    canceled: true,
    cancelFallback: {
      reports,
      properties: {
        cancel_fallback_version: 1,
        usage_checkpoint_phase: checkpoint?.phase ?? "missing",
        usage_final_settlement_recorded: settled,
      },
      timestamp: run.finishedAt ?? run.updatedAt,
      abortSource: run.metadata?.agentAbortSource,
      finishReason: run.metadata?.agentFinishReason,
    },
    usageMeasurement: checkpoint ? checkpointMeasurement(checkpoint) : {},
    // Without the tracked Trigger share, adding the run's compute could count
    // it twice; the step total alone remains a valid lower bound.
    triggerCostDollars:
      !checkpoint || checkpoint.triggerRunCostDollars !== undefined
        ? nonNegative(triggerCostDollars)
        : undefined,
    triggerDurationMs: nonNegative(run.durationMs),
  });
  return { outcome: "reported", reports };
}
