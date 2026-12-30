import { task } from "@trigger.dev/sdk";
import type { UIMessage } from "ai";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getConvexClient, setConvexUrl } from "@/lib/db/convex-client";
import {
  getChatById,
  getCurrentAgentEntitlementContext,
  handleInitialChatAndUserMessage,
  saveChat,
} from "@/lib/db/actions";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import { canFundScheduledInput } from "@/lib/schedules/agent-budget";
import { finalizeStartedAgentRun } from "@/lib/api/agent-run-start";
import { AGENT_API_ENDPOINT } from "@/lib/api/agent-endpoints";
import { AGENT_APPROVAL_PROTOCOL_VERSION } from "@/lib/api/agent-approval-session";
import {
  DEFAULT_TRIGGER_RUN_REGION,
  type RequestRegionClass,
  type TriggerRunRegion,
} from "@/lib/api/trigger-region";
import { resolveCloudWorkspaceRegion } from "@/lib/ai/tools/utils/cloud-workspace-routing";
import {
  assertCloudWorkspaceAvailable,
  readCloudWorkspaceState,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { phLogger } from "@/lib/posthog/server";
import { canUseScheduledAgentRuns } from "@/lib/schedules/access";
import {
  SCHEDULED_AGENT_RUN_TASK_ID,
  SCHEDULED_RUN_CAP_DOLLARS,
  scheduledRunMessage,
  scheduledRunMessageId,
  scheduledRunModel,
  type ScheduledAgentRunPayload,
} from "@/lib/schedules/agent-run";
import {
  SCHEDULE_EVENT,
  scheduleEventProperties,
  type AgentStartSkipReason,
  type ScheduleEvent,
} from "@/lib/schedules/telemetry";
import {
  coerceSelectedModel,
  normalizeSelectedModelOverrideForSubscription,
} from "@/types/chat";
import { resolveServerRunTaskNetworkPayload } from "@/lib/cloud-network/task-inheritance";
import type { AgentLongPayload } from "./agent-long";
import { triggerServerAgentRun } from "./server-agent-run";

const REGIONS: readonly string[] = ["us-east-1", "us-west-2", "eu-central-1"];
const REGION_CLASSES: readonly string[] = [
  "europe",
  "outside_europe",
  "unknown",
];

/**
 * Starts the Agent run for an occurrence the schedule already recorded. Like
 * the server send of a queued message, it applies the Agent route's checks
 * that do not depend on a request: account access, a fresh plan read, the
 * scheduled-runs flag, current usage and cloud workspace availability. It
 * then saves the prompt as the user's message and starts an unattended Full
 * access run in the cloud sandbox, capped at SCHEDULED_RUN_CAP_DOLLARS. A run
 * that cannot start marks its history entry skipped or failed; nothing is
 * retried, and the next occurrence tries again.
 */
export const scheduledAgentRun = task({
  id: SCHEDULED_AGENT_RUN_TASK_ID,
  maxDuration: 60,
  retry: { maxAttempts: 1 },
  run: async ({
    scheduleId,
    userId,
    at,
    trigger,
    convexUrl,
  }: ScheduledAgentRunPayload) => {
    if (convexUrl) setConvexUrl(convexUrl);
    const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY!;
    const db = getConvexClient();
    const owner = {
      serviceKey,
      userId,
      id: scheduleId as Id<"finding_report_schedules">,
      at,
    };
    const capture = (
      outcome: ScheduleEvent["outcome"],
      detail?: Pick<ScheduleEvent, "skip_reason" | "trigger_run_id">,
    ) => {
      try {
        phLogger.event(SCHEDULE_EVENT, {
          ...scheduleEventProperties({
            operation: "agent_start",
            outcome,
            trigger,
            kind: "agent",
            ...detail,
          }),
          userId,
        });
      } catch {
        /* best effort */
      }
    };
    const settle = (status: "skipped" | "failed") =>
      db
        .mutation(api.findingReports.settleAgentRun, { ...owner, status })
        .catch(() => undefined);
    const skip = async (reason: AgentStartSkipReason) => {
      await settle("skipped");
      capture("rejected", { skip_reason: reason });
      return { outcome: reason };
    };

    // Once Trigger returned a run, the entry stays "completed": the run
    // exists, and a failed attach already cancelled it.
    let runStarted = false;
    try {
      const request = await db.query(api.findingReports.agentRunRequest, owner);
      if (!request) return await skip("not_found");
      try {
        await assertUserCanMakeCostIncurringRequest(userId);
      } catch {
        return await skip("ineligible");
      }
      const { subscription, organizationId } =
        await getCurrentAgentEntitlementContext({
          userId,
          organizationId: request.organizationId,
        });
      if (!(await canUseScheduledAgentRuns(userId, subscription)))
        return await skip("ineligible");

      const { chatId } = request;
      const template = request.agentRun ?? {};
      const selectedModel = normalizeSelectedModelOverrideForSubscription(
        coerceSelectedModel(scheduledRunModel(template.model) ?? null),
        subscription,
      );
      const userMessage = {
        id: scheduledRunMessageId(scheduleId, at),
        role: "user" as const,
        parts: [
          {
            type: "text" as const,
            text: scheduledRunMessage(request.name, request.prompt),
          },
        ],
      };
      if (
        !(await canFundScheduledInput({
          userId,
          subscription,
          organizationId,
          chatId,
          userMessage,
          selectedModelOverride: selectedModel,
        }))
      )
        return await skip("budget_exhausted");

      let triggerRegion: TriggerRunRegion;
      try {
        triggerRegion = await resolveCloudWorkspaceRegion({
          userId,
          preferredRegion: REGIONS.includes(template.region ?? "")
            ? (template.region as TriggerRunRegion)
            : DEFAULT_TRIGGER_RUN_REGION,
        });
        const workspace = await readCloudWorkspaceState(userId);
        await assertCloudWorkspaceAvailable(
          userId,
          workspace?.phase === "e2b" ? workspace.destinationId : undefined,
          triggerRegion,
        );
      } catch {
        // Recovery, a pending workspace choice or a store outage: the next
        // occurrence tries again.
        return await skip("workspace_unavailable");
      }

      let chat = await getChatById({ id: chatId });
      if (!chat) {
        // A schedule made on the Schedules page gets its chat on the first run.
        await saveChat({
          id: chatId,
          userId,
          title: request.name,
          sandboxType: "e2b",
        });
        chat = await getChatById({ id: chatId });
      }
      if (
        !chat ||
        chat.user_id !== userId ||
        chat.deletion_started_at !== undefined ||
        // A goal or subscription pause canceled work in this chat.
        chat.canceled_at !== undefined ||
        chat.active_trigger_run_id
      )
        return await skip("chat_unavailable");

      let resolvedTaskNetwork: AgentLongPayload["taskNetwork"] | null = null;
      try {
        resolvedTaskNetwork = await resolveServerRunTaskNetworkPayload({
          chatId,
          userId,
        });
      } catch {
        return await skip("workspace_unavailable");
      }

      await handleInitialChatAndUserMessage({
        chatId,
        userId,
        messages: [userMessage],
        chat,
        projectId: chat.project_id,
        sandboxType: "e2b",
      });

      const now = Date.now();
      const payload: AgentLongPayload = {
        chatId,
        userId,
        subscription,
        organizationId,
        // The worker rehydrates history, including this message, from Convex.
        messages: [],
        localDesktopAttachmentsPrepared: false,
        baseTodos: [],
        sandboxPreference: "e2b",
        agentPermissionMode: "full_access",
        approvalProtocolVersion: AGENT_APPROVAL_PROTOCOL_VERSION,
        selectedModel,
        userLocation: template.country ? { country: template.country } : {},
        triggerRegion,
        ...(REGION_CLASSES.includes(template.region_class ?? "") && {
          requestRegionClass: template.region_class as RequestRegionClass,
        }),
        isNewChat: false,
        endpoint: AGENT_API_ENDPOINT,
        genericDelegationEnabled: true,
        requestTiming: { routeStartedAt: now, triggerRequestedAt: now },
        scheduledRun: { capDollars: SCHEDULED_RUN_CAP_DOLLARS },
        ...(resolvedTaskNetwork ? { taskNetwork: resolvedTaskNetwork } : {}),
        ...(convexUrl && { convexUrl }),
      };
      const handle = await triggerServerAgentRun({
        payload,
        userMessage: userMessage as UIMessage,
        // The occurrence, not the clock: a repeated start returns this run.
        triggerRequestedAt: at,
        metadata: { scheduledRun: true },
      });
      runStarted = true;
      await finalizeStartedAgentRun({
        chatId,
        userId,
        runId: handle.id,
        approvalSessionId: undefined,
        previousOwner: {
          runId: chat.active_trigger_run_id ?? null,
          approvalSessionId: chat.active_agent_approval_session_id ?? null,
        },
      });
      capture("success", { trigger_run_id: handle.id });
      return { outcome: "started" as const, runId: handle.id };
    } catch (error) {
      if (!runStarted) await settle("failed");
      capture("failed");
      throw error;
    } finally {
      await phLogger.flush().catch(() => undefined);
    }
  },
});
