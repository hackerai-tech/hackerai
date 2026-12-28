import "server-only";

import { api } from "@/convex/_generated/api";
import { getConvexClient } from "./convex-client";
import type {
  SecurityValidationCandidate,
  SecurityValidationResult,
  SecurityTaskResult,
  SubagentMessagePriority,
  SubagentMessageType,
  SubagentContextRef,
  SubagentStatus,
  SubagentProfile,
  SubagentStructuredResult,
  SubagentCapabilityBundle,
  SubagentProgressEventType,
  ValidationConfidence,
} from "@/lib/ai/subagents/contracts";
import type { SelectedModel, SubscriptionTier } from "@/types/chat";
import type {
  AgentAutoReviewAuthorizationContext,
  AgentAutoReviewConversationContext,
} from "@/lib/chat/agent-auto-review";
import type { SubagentBillingPolicy } from "@/lib/ai/subagents/billing";

const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY!;

export type PersistedSubagent = {
  subagent_id: string;
  user_id: string;
  organization_id?: string;
  chat_id: string;
  parent_message_id: string;
  parent_tool_call_id: string;
  parent_trigger_run_id: string;
  trigger_run_id?: string;
  profile: SubagentProfile;
  depth: number;
  status: SubagentStatus;
  name?: string;
  objective: string;
  success_criteria?: string[];
  inherit_context?: boolean;
  skills?: string[];
  capability_bundles?: SubagentCapabilityBundle[];
  task_complexity?: "low" | "medium" | "high";
  expected_duration_minutes?: number;
  output_kind?: string;
  continuation_count?: number;
  continuation_prompt?: string;
  candidate?: SecurityValidationCandidate;
  candidate_fingerprint: string;
  context_refs: SubagentContextRef[];
  sandbox_preference?: string;
  sandbox_identity?: string;
  permission_mode?: string;
  approval_session_id?: string;
  auto_review_rollout_phase?: "shadow" | "enforce";
  auto_review_authorization_context?: AgentAutoReviewAuthorizationContext;
  auto_review_conversation_context?: AgentAutoReviewConversationContext;
  selected_model?: string;
  selected_model_override?: string;
  billing_policy?: SubagentBillingPolicy;
  subscription: SubscriptionTier;
  free_quota_subject?: string;
  user_location?: unknown;
  summary?: string;
  verdict?: SecurityValidationResult["verdict"];
  confidence?: ValidationConfidence;
  structured_result?: SubagentStructuredResult;
  failure_code?: string;
  failure_reason?: string;
  cancel_reason?: string;
  cost_limit_dollars: number;
  cost_dollars?: number;
  step_count?: number;
  provider_retry_count?: number;
  result_recovery_count?: number;
  parent_delivery_claim_id?: string;
  parent_delivery_claimed_at?: number;
  parent_delivery_claim_expires_at?: number;
  parent_result_injected_at?: number;
  parent_result_consumed_at?: number;
  parent_notified_at?: number;
  created_at: number;
  started_at?: number;
  completed_at?: number;
  updated_at: number;
};

export const reserveSubagent = async (args: {
  subagentId: string;
  userId: string;
  organizationId?: string;
  chatId: string;
  parentMessageId: string;
  parentToolCallId: string;
  parentTriggerRunId: string;
  profile: SubagentProfile;
  name?: string;
  objective: string;
  successCriteria?: string[];
  inheritContext?: boolean;
  skills?: string[];
  capabilityBundles?: SubagentCapabilityBundle[];
  taskComplexity?: "low" | "medium" | "high";
  expectedDurationMinutes?: number;
  outputKind?: string;
  dependencyIds?: string[];
  candidate?: SecurityValidationCandidate;
  candidateFingerprint: string;
  /** Not optional for an older backend: it must refuse, never run a check
   * without its record and cost limit. */
  findingCheck?: {
    findingId: string;
    origin: "automatic" | "on_demand";
    expectedUpdatedAt: number;
  };
  contextRefs?: SubagentContextRef[];
  sandboxPreference?: string;
  sandboxIdentity?: string;
  permissionMode?: string;
  approvalSessionId?: string;
  autoReviewRolloutPhase?: "shadow" | "enforce";
  autoReviewAuthorizationContext?: AgentAutoReviewAuthorizationContext;
  autoReviewConversationContext?: AgentAutoReviewConversationContext;
  selectedModel?: string;
  selectedModelOverride?: SelectedModel;
  billingPolicy: SubagentBillingPolicy;
  subscription: SubscriptionTier;
  freeQuotaSubject?: string;
  userLocation?: unknown;
}) => {
  // Optional arguments a not-yet-redeployed Convex backend may reject. Each
  // retry drops only the field the validator named, so newer fields the
  // backend already accepts are preserved.
  const deploySkewOptionalFields = [
    "selectedModelOverride",
    "dependencyIds",
  ] as const;
  let attemptArgs: typeof args = args;
  for (;;) {
    try {
      return await getConvexClient().mutation(api.subagents.reserveForBackend, {
        serviceKey,
        ...attemptArgs,
      });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : "";
      const rejectedField = deploySkewOptionalFields.find(
        (field) => attemptArgs[field] !== undefined && message.includes(field),
      );
      if (
        !rejectedField ||
        !/ArgumentValidationError|extra field/i.test(message)
      ) {
        throw error;
      }
      const { [rejectedField]: _ignored, ...legacyArgs } = attemptArgs;
      attemptArgs = legacyArgs;
    }
  }
};

export type SubagentAuthSnapshot = {
  status: SubagentStatus;
  parent_trigger_run_id: string;
  trigger_run_id?: string;
};

const isMissingAuthSnapshotQueryError = (error: unknown): boolean => {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return (
    message.includes("getAuthSnapshotForBackend") &&
    /Could not find public function|not found/i.test(message)
  );
};

export const getSubagent = async (
  subagentId: string,
): Promise<PersistedSubagent | null> =>
  (await getConvexClient().query(api.subagents.getForBackend, {
    serviceKey,
    subagentId,
  })) as PersistedSubagent | null;

export const getSubagentAuthSnapshot = async (
  subagentId: string,
): Promise<SubagentAuthSnapshot | null> => {
  try {
    return (await getConvexClient().query(
      api.subagents.getAuthSnapshotForBackend,
      {
        serviceKey,
        subagentId,
      },
    )) as SubagentAuthSnapshot | null;
  } catch (error) {
    if (!isMissingAuthSnapshotQueryError(error)) {
      throw error;
    }
    const row = await getSubagent(subagentId);
    if (!row) return null;
    return {
      status: row.status,
      parent_trigger_run_id: row.parent_trigger_run_id,
      ...(row.trigger_run_id !== undefined
        ? { trigger_run_id: row.trigger_run_id }
        : {}),
    };
  }
};

export const listActiveSubagentsForParent = async (
  parentTriggerRunId: string,
): Promise<PersistedSubagent[]> =>
  (await getConvexClient().query(api.subagents.listActiveForParentBackend, {
    serviceKey,
    parentTriggerRunId,
  })) as PersistedSubagent[];

export const listSubagentsForParent = async (args: {
  userId: string;
  chatId: string;
  parentTriggerRunId: string;
}): Promise<PersistedSubagent[]> =>
  (await getConvexClient().query(api.subagents.listForParentBackend, {
    serviceKey,
    ...args,
  })) as PersistedSubagent[];

export const getSubagentForParent = async (args: {
  userId: string;
  chatId: string;
  parentTriggerRunId: string;
  targetAgentId: string;
}): Promise<PersistedSubagent | null> =>
  (await getConvexClient().query(api.subagents.getForParentBackend, {
    serviceKey,
    ...args,
  })) as PersistedSubagent | null;

export const listActiveSubagentsForUser = async (
  userId: string,
  limit = 100,
): Promise<{ runs: PersistedSubagent[]; hasMore: boolean }> =>
  (await getConvexClient().query(api.subagents.listActiveForUserBackend, {
    serviceKey,
    userId,
    limit,
  })) as { runs: PersistedSubagent[]; hasMore: boolean };

export const getOwnedSubagent = async (
  subagentId: string,
  userId: string,
): Promise<PersistedSubagent> =>
  (await getConvexClient().query(api.subagents.requireOwnedForBackend, {
    serviceKey,
    subagentId,
    userId,
  })) as PersistedSubagent;

export const resolveSubagentContext = async (
  subagentId: string,
): Promise<Array<{ label: string; content: string }>> =>
  (await getConvexClient().query(api.subagents.resolveContextForBackend, {
    serviceKey,
    subagentId,
  })) as Array<{ label: string; content: string }>;

export const attachSubagentTriggerRun = async (
  subagentId: string,
  triggerRunId: string,
) =>
  await getConvexClient().mutation(api.subagents.attachTriggerRunForBackend, {
    serviceKey,
    subagentId,
    triggerRunId,
  });

export const markSubagentFinalizing = async (
  subagentId: string,
  triggerRunId: string,
  modelHandoffNoteIds?: string[],
) =>
  await getConvexClient().mutation(api.subagents.markFinalizingForBackend, {
    serviceKey,
    subagentId,
    triggerRunId,
    ...(modelHandoffNoteIds !== undefined ? { modelHandoffNoteIds } : {}),
  });

export const cancelSubagentForUser = async (args: {
  subagentId: string;
  userId: string;
  triggerRunId?: string;
  reason: string;
}) =>
  await getConvexClient().mutation(api.subagents.cancelForBackend, {
    serviceKey,
    ...args,
  });

export const failUnattachedSubagent = async (args: {
  subagentId: string;
  parentTriggerRunId: string;
  failureCode: string;
  summary: string;
}) =>
  await getConvexClient().mutation(api.subagents.failUnattachedForBackend, {
    serviceKey,
    ...args,
  });

export const recordSubagentRecovery = async (args: {
  subagentId: string;
  triggerRunId: string;
  kind: "provider_retry" | "result_recovery";
}) =>
  await getConvexClient().mutation(api.subagents.recordRecoveryForBackend, {
    serviceKey,
    ...args,
  });

export const cancelSubagentsForParent = async (
  parentTriggerRunId: string,
  reason: string,
) =>
  await getConvexClient().mutation(api.subagents.cancelForParentBackend, {
    serviceKey,
    parentTriggerRunId,
    reason,
  });

export const cancelSubagentsForChatDeletion = async (
  chatId: string,
  userId: string,
  reason: string,
) =>
  await getConvexClient().mutation(api.subagents.cancelForChatDeletionBackend, {
    serviceKey,
    chatId,
    userId,
    reason,
  });

export const cancelSubagentsForUserDeletion = async (
  userId: string,
  reason: string,
) =>
  await getConvexClient().mutation(api.subagents.cancelForUserDeletionBackend, {
    serviceKey,
    userId,
    reason,
  });

export const finishSubagent = async (args: {
  subagentId: string;
  triggerRunId: string;
  status: "completed" | "failed" | "canceled" | "timed_out";
  summary: string;
  verdict?: SecurityValidationResult["verdict"];
  confidence?: ValidationConfidence;
  structuredResult?: SecurityValidationResult | SecurityTaskResult;
  failureCode?: string;
  failureReason?: string;
  cancelReason?: string;
  costDollars?: number;
  budgetCostDollars?: number;
  stepCount?: number;
}) =>
  await getConvexClient().mutation(api.subagents.finishForBackend, {
    serviceKey,
    ...args,
  });

export const saveSubagentMessage = async (args: {
  subagentId: string;
  userId: string;
  sequence: number;
  role: "user" | "assistant" | "system";
  parts: unknown[];
}) =>
  await getConvexClient().mutation(api.subagents.saveMessageForBackend, {
    serviceKey,
    ...args,
  });

export const getSubagentMessages = async (args: {
  subagentId: string;
  userId: string;
}) =>
  await getConvexClient().query(api.subagents.getMessagesForBackend, {
    serviceKey,
    ...args,
  });

export const sendMessageToSubagent = async (args: {
  targetAgentId: string;
  userId: string;
  chatId: string;
  parentTriggerRunId: string;
  parentToolCallId: string;
  messageId: string;
  message: string;
  messageType: SubagentMessageType;
  priority: SubagentMessagePriority;
}) =>
  await getConvexClient().mutation(api.subagents.sendMessageForBackend, {
    serviceKey,
    ...args,
  });

export const consumePendingSubagentMessages = async (args: {
  subagentId: string;
  triggerRunId: string;
}): Promise<
  Array<{
    messageId: string;
    content: string;
    messageType: SubagentMessageType;
    priority: SubagentMessagePriority;
  }>
> =>
  (await getConvexClient().mutation(
    api.subagents.consumePendingMessagesForBackend,
    { serviceKey, ...args },
  )) as Array<{
    messageId: string;
    content: string;
    messageType: SubagentMessageType;
    priority: SubagentMessagePriority;
  }>;

export const recordSubagentEvent = async (args: {
  subagentId: string;
  triggerRunId: string;
  eventType: SubagentProgressEventType;
  message: string;
  refs: string[];
}) =>
  await getConvexClient().mutation(api.subagents.recordEventForBackend, {
    serviceKey,
    ...args,
  });

export const consumeSubagentEventsForParent = async (args: {
  userId: string;
  chatId: string;
  parentTriggerRunId: string;
  targetAgentIds?: string[];
}) =>
  await getConvexClient().mutation(
    api.subagents.consumeEventsForParentBackend,
    { serviceKey, ...args },
  );

export const updateSubagentWorkLedger = async (args: {
  subagentId: string;
  triggerRunId: string;
  status: "pending" | "in_progress" | "blocked" | "completed";
  dependencies: string[];
  refs: string[];
  claims: Array<{ claim: string; provenance: string }>;
  assessedScope: string[];
  unassessedScope: string[];
  artifacts: Array<{ path: string; description?: string }>;
}) =>
  await getConvexClient().mutation(api.subagents.updateWorkLedgerForBackend, {
    serviceKey,
    ...args,
  });

export const listSubagentWorkLedgerForParent = async (args: {
  userId: string;
  chatId: string;
  parentTriggerRunId: string;
}) =>
  await getConvexClient().query(api.subagents.listWorkLedgerForParentBackend, {
    serviceKey,
    ...args,
  });

export const resumeSubagentForParent = async (args: {
  userId: string;
  chatId: string;
  parentTriggerRunId: string;
  targetAgentId: string;
  followUp: string;
}) =>
  await getConvexClient().mutation(api.subagents.resumeForBackend, {
    serviceKey,
    ...args,
  });

export type ParentSubagentState = {
  terminal: (PersistedSubagent & { title?: string }) | null;
  active: Array<PersistedSubagent & { title?: string }>;
  unmatchedTargetAgentIds: string[];
  pendingDeliveryCount: number;
  deliveryClaimId?: string;
};

export const claimNextTerminalSubagentForParent = async (args: {
  userId: string;
  chatId: string;
  parentTriggerRunId: string;
  targetAgentIds?: string[];
  deliveryClaimId: string;
}): Promise<ParentSubagentState> =>
  (await getConvexClient().mutation(
    api.subagents.claimNextTerminalForParentBackend,
    { serviceKey, ...args },
  )) as ParentSubagentState;

export const markSubagentResultInjectedForParent = async (args: {
  userId: string;
  chatId: string;
  parentTriggerRunId: string;
  subagentId: string;
  deliveryClaimId: string;
}) =>
  await getConvexClient().mutation(
    api.subagents.markResultInjectedForParentBackend,
    { serviceKey, ...args },
  );

export const markSubagentResultConsumedForParent = async (args: {
  userId: string;
  chatId: string;
  parentTriggerRunId: string;
  subagentId: string;
  deliveryClaimId: string;
}) =>
  await getConvexClient().mutation(
    api.subagents.markResultConsumedForParentBackend,
    { serviceKey, ...args },
  );
