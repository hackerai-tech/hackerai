import { captureGoalLifecycle } from "./analytics";
import { api } from "@/convex/_generated/api";
import { getConvexClient, type ConvexCallScope } from "@/lib/db/convex-client";
import PostHogClient from "@/app/posthog";
import { getCurrentAgentEntitlementContext } from "@/lib/db/actions";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import type { Doc } from "@/convex/_generated/dataModel";
import type { SubscriptionTier } from "@/types";
import type { GoalJudgment } from "./contracts";
import type { GoalReconciliationStep } from "./reconciliation-diagnostics";
type GoalExecutionContext = {
  chatId: string;
  userId: string;
  subscription: SubscriptionTier;
  organizationId?: string;
  convexUrl?: string;
  goalGeneration?: number;
};
import { ChatSDKError } from "@/lib/errors";
import { SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS } from "@/lib/api/trigger-run-retrieve";

export const goalServiceKey = () => {
  const value = process.env.CONVEX_SERVICE_ROLE_KEY;
  if (!value) throw new Error("Goal persistence unavailable");
  return value;
};
export async function getGoal(
  chatId: string,
  userId: string,
  scope?: ConvexCallScope,
): Promise<Doc<"agent_goals"> | null> {
  return (scope?.client ?? getConvexClient()).query(
    api.agentGoals.getForBackend,
    {
      serviceKey: goalServiceKey(),
      chatId,
      userId,
    },
  );
}
/**
 * How the submitted and refreshed organizations compare; never their IDs. This
 * is only what was observed, not why access changed. The current resolver
 * should not return `different` or `refreshed_only`, so they stay distinct.
 * An empty ID counts as absent, as it does in the entitlement lookup.
 */
const freeOrganizationRelation = (submitted?: string, refreshed?: string) => {
  if (!submitted) return refreshed ? "refreshed_only" : "absent_both";
  if (!refreshed) return "submitted_only";
  return submitted === refreshed ? "same" : "different";
};
export async function assertGoalExecutionAllowed(
  payload: GoalExecutionContext,
) {
  await assertUserCanMakeCostIncurringRequest(payload.userId);
  const fresh = await getCurrentAgentEntitlementContext({
    userId: payload.userId,
    organizationId: payload.organizationId,
  });
  if (
    fresh.subscription === "free" ||
    fresh.subscription !== payload.subscription ||
    fresh.organizationId !== payload.organizationId
  ) {
    try {
      console.warn(
        JSON.stringify({
          event: "goal_execution_denied",
          diagnostic_version: 1,
          reason:
            fresh.subscription === "free"
              ? "fresh_free"
              : fresh.subscription !== payload.subscription
                ? "subscription_changed"
                : "organization_changed",
          ...(fresh.subscription === "free" && {
            fresh_free_organization_v1: freeOrganizationRelation(
              payload.organizationId,
              fresh.organizationId,
            ),
          }),
        }),
      );
    } catch {
      // Logging must never replace the access denial.
    }
    throw new ChatSDKError(
      "forbidden:chat",
      "Goal access or subscription changed. Review saved progress and resume after refreshing your account.",
    );
  }
}
export async function finishGoalRun(
  payload: GoalExecutionContext,
  runId: string,
  outcome: {
    finishReason?: string;
    messageId?: string;
    messageIds?: string[];
    canceled: boolean;
    failed: boolean;
    usageExhausted: boolean;
    judgment?: GoalJudgment;
  },
) {
  if (payload.goalGeneration === undefined) return null;
  if (payload.convexUrl) {
    const { setConvexUrl } = await import("@/lib/db/convex-client");
    setConvexUrl(payload.convexUrl);
  }
  const args = {
    serviceKey: goalServiceKey(),
    chatId: payload.chatId,
    userId: payload.userId,
    runId,
    ...outcome,
  };
  let goal: Doc<"agent_goals"> | null = null;
  // finish is fenced by activeRunId: a committed or superseded run returns null
  // on replay. Retry only this settlement, preserving the paid verdict and IDs;
  // never retry the Agent work or completion verification.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      goal = await getConvexClient().mutation(api.agentGoals.finish, args);
      break;
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }

  if (goal) {
    let posthog: ReturnType<typeof PostHogClient> = null;
    try {
      posthog = PostHogClient();
      posthog?.capture({
        distinctId: payload.userId,
        event: "agent_goal_state_changed",
        properties: {
          goal_id: goal._id,
          chat_id: goal.chatId,
          run_id: runId,
          state: goal.state,
          runs_used: goal.runs,
          verified_criteria_count: new Set(
            goal.evidence.map((e) => e.criterion),
          ).size,
          $geoip_disable: true,
          $process_person_profile: false,
        },
      });
    } catch {
      // Analytics must not turn a persisted outcome into a failed run.
    } finally {
      try {
        await posthog?.shutdown(1000);
      } catch {
        // Delivery failures cannot change the persisted result.
      }
    }
  }
  if (goal) await captureGoalLifecycle("settled", { ...payload, runId }, goal);
  return goal;
}

/** The first run identity check that failed; never the compared values. */
type GoalRunIdentityDenial =
  | "metadata_absent"
  | "chat_id_missing_or_invalid"
  | "chat_id_mismatch"
  | "user_id_missing_or_invalid"
  | "user_id_mismatch";

const identityCheck = (value: unknown, expected: "chat_id" | "user_id") =>
  typeof value === "string" && value !== ""
    ? (`${expected}_mismatch` as const)
    : (`${expected}_missing_or_invalid` as const);

/**
 * One delayed metadata re-read for a caller's request. A worker can be
 * dequeued or executing before its first metadata flush (about 1s) reaches
 * the run, so a read in that window sees no metadata at all.
 */
type GoalRunMetadataRecheck = {
  /** The caller's request; its cancellation ends the wait and the read. */
  signal: AbortSignal;
  /** Observes only a re-read that verified the run's identity. */
  onRecovered?: () => void;
};

// Limit the extra read to states compatible with provider startup.
const METADATA_RECHECK_STATUSES = new Set(["QUEUED", "DEQUEUED", "EXECUTING"]);
const METADATA_RECHECK_DELAY_MS = 1_500;
// Bounds the wait and the read together.
const METADATA_RECHECK_BUDGET_MS = 3_000;

/** The same run, once, or undefined when canceled, out of time or failed. */
async function rereadRunMetadata(
  retrieve: (typeof import("@trigger.dev/sdk"))["runs"]["retrieve"],
  runId: string,
  request: AbortSignal,
) {
  if (request.aborted) return undefined;
  const deadline = performance.now() + METADATA_RECHECK_BUDGET_MS;
  const stop = new AbortController();
  const abort = () => stop.abort();
  request.addEventListener("abort", abort, { once: true });
  const budget = setTimeout(abort, METADATA_RECHECK_BUDGET_MS);
  let delay: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<undefined>((resolve) =>
    stop.signal.addEventListener("abort", () => resolve(undefined), {
      once: true,
    }),
  );
  try {
    const waited = await Promise.race([
      new Promise<true>((resolve) => {
        delay = setTimeout(() => resolve(true), METADATA_RECHECK_DELAY_MS);
      }),
      stopped,
    ]);
    if (!waited || stop.signal.aborted || performance.now() >= deadline)
      return undefined;
    // The patched SDK passes `signal` to this read's fetch.
    const options = {
      ...SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS,
      retry: { maxAttempts: 1 },
      signal: stop.signal,
    };
    const fresh = await Promise.race([
      // A late result or rejection is consumed here and ignored.
      retrieve(runId, options),
      stopped,
    ]);
    if (
      stop.signal.aborted ||
      performance.now() >= deadline ||
      fresh?.id !== runId
    )
      return undefined;
    return fresh;
  } catch {
    // The original refusal stands if Trigger cannot supply the second read.
    return undefined;
  } finally {
    clearTimeout(delay);
    clearTimeout(budget);
    request.removeEventListener("abort", abort);
    stop.abort();
  }
}

/** Reconcile only a recorded, owned run. Unknown/provider failures never authorize a restart. */
export async function reconcileGoal(
  chatId: string,
  userId: string,
  onStep?: (step: GoalReconciliationStep) => void,
  // Runs this reconciliation's Convex reads and writes on the caller's client;
  // omitted callers keep the shared one.
  scope?: ConvexCallScope,
  // Observes only an identity refusal; it cannot alter the refusal.
  onIdentityDenied?: (denial: GoalRunIdentityDenial) => void,
  // Opt-in for a run first read with no metadata during startup; omitted
  // callers keep the single read.
  metadataRecheck?: GoalRunMetadataRecheck,
) {
  // Diagnostics name the step in progress; they cannot alter reconciliation.
  const enter = (step: GoalReconciliationStep) => {
    try {
      onStep?.(step);
    } catch {
      // An observer failure must not replace the domain result or error.
    }
  };
  enter("get_goal");
  const goal = await getGoal(chatId, userId, scope);
  if (!goal?.activeRunId) return goal;
  enter("retrieve_run");
  const { runs } = await import("@trigger.dev/sdk");
  const initial = await runs.retrieve(
    goal.activeRunId,
    SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS,
  );
  const initialMetadata = initial.metadata;
  const fresh =
    initialMetadata == null &&
    metadataRecheck &&
    METADATA_RECHECK_STATUSES.has(initial.status)
      ? await rereadRunMetadata(
          runs.retrieve,
          goal.activeRunId,
          metadataRecheck.signal,
        )
      : undefined;
  // Use one snapshot for both identity and settlement. Never combine partial
  // metadata across reads or take a status from a different run.
  const run = fresh ?? initial;
  const metadata = (fresh ? fresh.metadata : initialMetadata) as
    Record<string, unknown> | undefined;
  const runChatId = metadata?.chatId;
  const runUserId = runChatId === chatId ? metadata?.userId : undefined;
  if (runChatId !== chatId || runUserId !== userId) {
    // Preserve the first failed check, even if the re-read also failed.
    try {
      onIdentityDenied?.(
        initialMetadata == null
          ? "metadata_absent"
          : runChatId !== chatId
            ? identityCheck(runChatId, "chat_id")
            : identityCheck(runUserId, "user_id"),
      );
    } catch {
      // An observer failure must not replace the refusal.
    }
    throw new ChatSDKError(
      "forbidden:chat",
      "Goal run identity could not be verified.",
    );
  }
  if (fresh) {
    try {
      metadataRecheck?.onRecovered?.();
    } catch {
      // A diagnostic cannot change the verified result.
    }
  }
  if (
    ![
      "COMPLETED",
      "FAILED",
      "CANCELED",
      "CRASHED",
      "SYSTEM_FAILURE",
      "EXPIRED",
      "TIMED_OUT",
    ].includes(run.status)
  )
    return goal;
  enter("finish_goal");
  const settled = await (scope?.client ?? getConvexClient()).mutation(
    api.agentGoals.finish,
    {
      serviceKey: goalServiceKey(),
      chatId,
      userId,
      runId: goal.activeRunId,
      canceled: run.status === "CANCELED",
      failed: run.status !== "CANCELED",
      usageExhausted: false,
    },
  );
  enter("clear_active_run");
  const { setActiveTriggerRun } = await import("@/lib/db/actions");
  await setActiveTriggerRun(
    {
      chatId,
      triggerRunId: null,
      approvalSessionId: null,
      expectedRunId: goal.activeRunId,
      clearApprovalPending: true,
    },
    scope,
  );
  if (settled) {
    enter("capture_lifecycle");
    await captureGoalLifecycle(
      "reconciled",
      { userId, chatId, runId: goal.activeRunId },
      settled,
    );
    return settled;
  }
  enter("reload_goal");
  return await getGoal(chatId, userId, scope);
}
