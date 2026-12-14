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
  const run = await runs.retrieve(
    goal.activeRunId,
    SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS,
  );
  const metadata = run.metadata as Record<string, unknown> | undefined;
  // Keep each metadata field to the guard's single, short-circuited read.
  const runChatId = metadata?.chatId;
  const runUserId = runChatId === chatId ? metadata?.userId : undefined;
  if (runChatId !== chatId || runUserId !== userId) {
    try {
      onIdentityDenied?.(
        metadata == null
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
