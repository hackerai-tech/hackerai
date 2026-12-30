import {
  captureGoalLifecycle,
  type GoalDispatchPhase,
} from "@/lib/goals/analytics";
import { task, tasks, sessions } from "@trigger.dev/sdk";
import { api } from "@/convex/_generated/api";
import { getConvexClient, setConvexUrl } from "@/lib/db/convex-client";
import {
  getGoal,
  goalServiceKey,
  assertGoalExecutionAllowed,
} from "@/lib/goals/server";
import { agentRunNeedsApprovalSession } from "@/lib/chat/agent-approval-session-policy";
import { isTaskNetworkStoreConfigured } from "@/lib/cloud-network/task-store";
import { resolveServerRunTaskNetworkPayload } from "@/lib/cloud-network/task-inheritance";
import type { AgentLongPayload } from "./agent-long";

async function refreshGoalTaskNetworkPayload(
  payload: AgentLongPayload,
): Promise<AgentLongPayload["taskNetwork"] | undefined> {
  if (
    payload.subscription === "free" ||
    ((payload.sandboxPreference ?? "e2b") !== "e2b" &&
      payload.sandboxPreference !== "cloud") ||
    !isTaskNetworkStoreConfigured()
  ) {
    return payload.taskNetwork;
  }
  const fresh = await resolveServerRunTaskNetworkPayload({
    chatId: payload.chatId,
    userId: payload.userId,
  });
  return fresh ?? payload.taskNetwork;
}

/** A short dispatcher, not another model loop. The normal worker owns all billing and cleanup. */
export const agentGoalDispatch = task({
  id: "agent-goal-dispatch",
  maxDuration: 60,
  retry: { maxAttempts: 1 },
  run: async (payload: AgentLongPayload, { ctx }) => {
    if (payload.goalGeneration === undefined || !payload.convexUrl)
      throw new Error("Missing goal identity");
    setConvexUrl(payload.convexUrl);
    let startedRunId: string | undefined;
    let phase: GoalDispatchPhase = "claim_dispatch";
    try {
      const claimed = await getConvexClient().mutation(
        api.agentGoals.claimDispatch,
        {
          serviceKey: goalServiceKey(),
          chatId: payload.chatId,
          userId: payload.userId,
          generation: payload.goalGeneration,
          dispatchId: ctx.run.id,
        },
      );
      if (!claimed) return;
      phase = "execution_policy";
      await assertGoalExecutionAllowed(payload);
      phase = "goal_read";
      const goal = await getGoal(payload.chatId, payload.userId);
      if (
        !goal ||
        !["queued", "waiting"].includes(goal?.state ?? "") ||
        goal.generation !== payload.goalGeneration
      )
        return;
      const refreshedTaskNetwork = await refreshGoalTaskNetworkPayload(payload);
      const nextPayload: AgentLongPayload = {
        ...payload,
        ...(refreshedTaskNetwork ? { taskNetwork: refreshedTaskNetwork } : {}),
        messages: [],
        localDesktopAttachmentsPrepared: false,
        isAutoContinue: true,
        isAutomaticContinuation: true,
        isNewChat: false,
        regenerate: false,
        limitRescue: undefined,
        requestTiming: undefined,
        approvalSessionId: undefined,
        // Only the user's own resume request carries this; successors do not.
        resumeFromFinishReason: undefined,
      };
      const permission = payload.agentPermissionMode ?? "full_access";
      const tags = [
        `user_${payload.userId}`,
        `chat_${payload.chatId}`,
        `sub_${payload.subscription}`,
        `permission_${permission}`,
      ];
      // Same rule as the Agent route: Full access on Desktop or Remote
      // Control also needs a session so the host command guard can ask.
      if (agentRunNeedsApprovalSession(permission, payload.sandboxPreference)) {
        const sessionId = `goal:${goal._id}:${goal.generation}`;
        nextPayload.approvalSessionId = sessionId;
        phase = "approval_session_start";
        const session = await sessions.start({
          type: `agent-long-approval.v${payload.approvalProtocolVersion}`,
          externalId: sessionId,
          taskIdentifier: "agent-long",
          tags,
          metadata: {
            chatId: payload.chatId,
            userId: payload.userId,
            status: "queued",
            goalGeneration: payload.goalGeneration,
          },
          triggerConfig: {
            basePayload: nextPayload,
            tags,
            machine: "small-2x",
            region: payload.triggerRegion,
            lockToVersion: payload.goalWorkerVersion ?? ctx.deployment?.version,
          },
        });
        startedRunId = session.runId;
      } else {
        phase = "task_trigger";
        const handle = await tasks.trigger("agent-long", nextPayload, {
          idempotencyKey: `goal:${goal._id}:${goal.generation}`,
          idempotencyKeyTTL: "30d",
          metadata: {
            chatId: payload.chatId,
            userId: payload.userId,
            status: "queued",
            goalGeneration: payload.goalGeneration,
          },
          tags,
          machine: "small-2x",
          region: payload.triggerRegion,
          version: payload.goalWorkerVersion ?? ctx.deployment?.version,
        });
        startedRunId = handle.id;
      }
      // The worker claims the generation and installs its run/approval handle
      // atomically before any costly work. Late dispatcher responses cannot replace it.
      await captureGoalLifecycle(
        "dispatch_started",
        {
          ...payload,
          runId: startedRunId,
          workerVersion: payload.goalWorkerVersion ?? ctx.deployment?.version,
          automatic: true,
        },
        goal,
      );
      return { runId: startedRunId };
    } catch (error) {
      // captureGoalLifecycle never throws, so a failure after a launch call
      // resolves cannot be reported under that launch phase.
      await captureGoalLifecycle("dispatch_failed", {
        ...payload,
        runId: ctx.run.id,
        // The dispatcher's own build, not the target worker pin.
        workerVersion: ctx.deployment?.version,
        automatic: true,
        dispatchPhase: phase,
      });
      await getConvexClient().mutation(api.agentGoals.failDispatch, {
        serviceKey: goalServiceKey(),
        chatId: payload.chatId,
        userId: payload.userId,
        generation: payload.goalGeneration,
      });
      throw error;
    }
  },
});

export async function scheduleGoalContinuation(
  payload: AgentLongPayload,
  completedRunId: string,
) {
  if (payload.goalGeneration === undefined) return;
  if (payload.convexUrl) setConvexUrl(payload.convexUrl);
  // finish() advances the successor before this success callback runs.
  let generation = payload.goalGeneration + 1;
  try {
    const goal = await getGoal(payload.chatId, payload.userId);
    if (
      !goal ||
      !["queued", "waiting"].includes(goal.state) ||
      goal.continuationSourceRunId !== completedRunId
    )
      return;
    generation = goal.generation;
    const refreshedTaskNetwork = await refreshGoalTaskNetworkPayload(
      payload,
    ).catch(() => payload.taskNetwork);
    await tasks.trigger(
      "agent-goal-dispatch",
      {
        ...payload,
        ...(refreshedTaskNetwork ? { taskNetwork: refreshedTaskNetwork } : {}),
        goalGeneration: goal.generation,
        messages: [],
      },
      {
        idempotencyKey: `goal-dispatch:${goal._id}:${goal.generation}`,
        idempotencyKeyTTL: "30d",
        delay: new Date(Math.max(Date.now() + 5000, goal.waitUntil ?? 0)),
        version: payload.goalWorkerVersion,
      },
    );
    await captureGoalLifecycle(
      "dispatch_scheduled",
      { ...payload, runId: completedRunId, automatic: true },
      goal,
    );
  } catch {
    await captureGoalLifecycle("schedule_failed", {
      ...payload,
      goalGeneration: generation,
      runId: completedRunId,
      automatic: true,
    });
    await getConvexClient().mutation(api.agentGoals.failDispatch, {
      serviceKey: goalServiceKey(),
      chatId: payload.chatId,
      userId: payload.userId,
      generation,
      continuationSourceRunId: completedRunId,
    });
  }
}
