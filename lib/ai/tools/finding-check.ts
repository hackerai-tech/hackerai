import type { UIMessage } from "ai";
import { buildFindingValidationInput } from "@/lib/ai/subagents/finding-validation-input";
import { toSubagentHandle } from "@/lib/ai/subagents/agent-handle";
import {
  createAgentFingerprint,
  createSubagentId,
} from "@/lib/ai/subagents/fingerprint";
import { SUBAGENT_PAID_TEXT_MODEL } from "@/lib/ai/subagents/model-routing";
import { getSubagentSandboxIdentity } from "@/lib/ai/subagents/sandbox-identity";
import { getSandboxWithFallbackGuard } from "@/lib/ai/tools/utils/sandbox-fallback";
import { extractAgentAutoReviewAuthorizationContext } from "@/lib/chat/agent-auto-review";
import { splitAgentSteerMessages } from "@/lib/chat/agent-steer";
import { isCompactPlaceholderOutput } from "@/lib/chat/compaction/storage-compaction";
import { getReport } from "@/lib/db/actions";
import { findingCheckRequest } from "@/lib/findings/independent-check";
import { reserveSubagent } from "@/lib/db/subagents";
import { phLogger } from "@/lib/posthog/server";
import type { ToolContext } from "@/types";
import {
  triggerReservedSubagent,
  writeLifecycle,
  type SubagentToolsRuntimeConfig,
} from "./subagent-tools";

const PROFILE = "security_validation" as const;
const CHECK_NAME = "Independent check";
const ACTIVE_RESERVATION_STATUSES = new Set([
  "queued",
  "running",
  "finalizing",
]);

const asUserText = (text: string): UIMessage => ({
  id: "user-reply",
  role: "user",
  parts: [{ type: "text", text }],
});

const isServerGeneratedContinuation = (message: UIMessage): boolean =>
  message.id.startsWith("goal-continue:") ||
  (message.metadata as { isAutoContinue?: unknown } | undefined)
    ?.isAutoContinue === true;

/** Answers the user gave while an earlier run waited for them. Fails closed if compacted. */
const extractWaitReplies = (
  message: UIMessage,
): { replies: string[]; incomplete: boolean } => {
  const replies: string[] = [];
  for (const part of message.parts ?? []) {
    if (part.type !== "tool-wait_for_user") continue;
    const toolPart = part as { state?: unknown; output?: unknown };
    if (
      isCompactPlaceholderOutput(toolPart.output) ||
      (toolPart.state === "output-available" &&
        (typeof toolPart.output !== "object" || toolPart.output === null))
    ) {
      return { replies: [], incomplete: true };
    }
    const reply = (toolPart.output as { reply?: unknown } | undefined)?.reply;
    if (typeof reply === "string") replies.push(reply);
  }
  return { replies, incomplete: false };
};

/**
 * The user's own words, which set the scope of a check. Undefined when any of
 * them may be missing: truncated history, a compacted wait_for_user reply, an
 * attached document, or a history summary written by the Agent.
 */
export const findingCheckUserScope = (
  messages: UIMessage[],
  /** What the user added while this run was working. */
  followUps: readonly string[],
  options?: { historyTruncated?: boolean },
): string | undefined => {
  if (options?.historyTruncated) return undefined;
  const authored: UIMessage[] = [];
  for (const message of splitAgentSteerMessages(messages)) {
    if (message.role === "user") {
      if (isServerGeneratedContinuation(message)) continue;
      authored.push(message);
      continue;
    }
    const wait = extractWaitReplies(message);
    if (wait.incomplete) return undefined;
    for (const reply of wait.replies) authored.push(asUserText(reply));
  }
  const incomplete = authored
    .flatMap((message) => message.parts ?? [])
    .some(
      (part) =>
        (part.type === "text" && part.text.includes("<context_summary>")) ||
        (part.type === "file" && !part.mediaType?.startsWith("image/")),
    );
  if (incomplete) return undefined;
  const { text, complete } = extractAgentAutoReviewAuthorizationContext([
    ...authored,
    ...followUps.map(asUserText),
  ]);
  return complete && text ? text : undefined;
};

/**
 * What the user asks for now: their latest message and what they added while
 * this run was working. An earlier turn, its steers and its replies are not
 * part of it, so they cannot authorize anything again. Neither can a goal's
 * automatic continuation, which the server writes and which repeats the goal.
 */
export const currentUserRequest = (
  messages: UIMessage[],
  followUps: readonly string[],
  options?: { isAutomaticContinuation?: boolean },
): string => {
  const latest = options?.isAutomaticContinuation
    ? undefined
    : messages.findLast((message) => message.role === "user");
  const written =
    latest && !isServerGeneratedContinuation(latest) ? latest : undefined;
  return [
    ...(written?.parts ?? []).flatMap((part) =>
      part.type === "text" ? [part.text] : [],
    ),
    ...followUps,
  ].join("\n\n");
};

export type FindingCheckStart =
  { started: true; agentId: string } | { started: false; reason: string };

type FindingCheckRequest = {
  findingId: string;
  origin: "automatic" | "on_demand";
  toolCallId: string;
  /** From findingCheckUserScope. Without it, no check may start. */
  userScope: string | undefined;
  /** From currentUserRequest. A check on demand must be asked for in it. */
  currentRequest: string;
  abortSignal?: AbortSignal;
};

export type FindingCheckRuntimeConfig = SubagentToolsRuntimeConfig & {
  /** Runs before a child can exist, even if the reservation reply is lost. */
  onBeforeReserve: () => void;
};

/**
 * Start one independent check of a saved finding and return without waiting
 * for it. Automatic checks and checks the user asks for both start here; the
 * reservation decides whether this one may run. Only call it inside a durable
 * Agent run with the rollout flag on.
 */
export async function startFindingCheck(
  context: ToolContext,
  config: FindingCheckRuntimeConfig,
  request: FindingCheckRequest,
): Promise<FindingCheckStart> {
  const result = await reserveAndStart(context, config, request);
  // Content-free: only the origin and a fixed reason code.
  phLogger.event("finding_independent_check_requested", {
    userId: context.userID,
    parent_trigger_run_id: context.triggerRunId,
    origin: request.origin,
    outcome: result.started ? "started" : result.reason,
  });
  return result;
}

async function reserveAndStart(
  context: ToolContext,
  config: FindingCheckRuntimeConfig,
  {
    findingId,
    origin,
    toolCallId,
    userScope,
    currentRequest,
    abortSignal,
  }: FindingCheckRequest,
): Promise<FindingCheckStart> {
  const refuse = (reason: string) => ({ started: false as const, reason });
  const parentTriggerRunId = context.triggerRunId;
  const parentMessageId = context.assistantMessageId;
  if (abortSignal?.aborted) return refuse("aborted");
  if (!parentTriggerRunId || !parentMessageId)
    return refuse("durable_run_required");
  if (config.subscription === "free") return refuse("free_plan");
  if (
    origin === "automatic" &&
    config.permissionMode !== "full_access" &&
    config.permissionMode !== "auto_review"
  )
    return refuse("ask_approval");
  if (
    origin === "automatic" &&
    context.sandboxManager.getEffectivePreference() !== "e2b"
  )
    return refuse("cloud_only");
  if (!userScope) return refuse("scope_unavailable");
  // A check on demand costs credits, so the user must be asking for this one
  // now. A request from an earlier turn stays in userScope but is spent.
  if (
    origin === "on_demand" &&
    !currentRequest.includes(findingCheckRequest(findingId))
  )
    return refuse("not_requested");

  const saved = await getReport({
    userId: context.userID,
    chatId: context.chatId,
    findingId,
  });
  if (abortSignal?.aborted) return refuse("aborted");
  if (!saved.success) return refuse("finding_missing");
  const { report } = saved;
  const { sandbox } = await getSandboxWithFallbackGuard({
    sandboxManager: context.sandboxManager,
  });
  if (abortSignal?.aborted) return refuse("aborted");
  const input = buildFindingValidationInput({
    report: {
      title: report.title,
      target: report.target,
      endpoint: report.endpoint,
      method: report.method,
      cwe: report.cwe,
      cvss_breakdown: report.cvss_breakdown,
    },
    userScope,
  });
  config.onBeforeReserve();
  const reservation = await reserveSubagent({
    ...input,
    subagentId: createSubagentId(),
    userId: context.userID,
    organizationId: config.organizationId,
    chatId: context.chatId,
    parentMessageId,
    parentToolCallId: toolCallId,
    parentTriggerRunId,
    profile: PROFILE,
    name: CHECK_NAME,
    // Each request is its own check, so a finished one can be run again.
    candidateFingerprint: createAgentFingerprint({
      profile: PROFILE,
      name: CHECK_NAME,
      task: `${findingId}:${toolCallId}`,
      successCriteria: [],
      skills: [],
      dependencyIds: [],
    }),
    findingCheck: { findingId, origin, expectedUpdatedAt: report.updated_at },
    sandboxPreference: config.sandboxPreference,
    sandboxIdentity: getSubagentSandboxIdentity(sandbox),
    permissionMode: config.permissionMode,
    approvalSessionId: config.approvalSessionId,
    autoReviewRolloutPhase: config.autoReviewAssignment?.phase,
    autoReviewAuthorizationContext: config.autoReviewAuthorizationContext,
    autoReviewConversationContext: config.autoReviewConversationContext,
    selectedModel: SUBAGENT_PAID_TEXT_MODEL,
    billingPolicy: config.billingPolicy,
    subscription: config.subscription,
    userLocation: context.userLocation,
  });
  if (!reservation.subagentId)
    return refuse(reservation.reason ?? reservation.outcome);
  const { subagentId } = reservation;
  if (
    reservation.outcome === "existing" &&
    (!reservation.status ||
      !ACTIVE_RESERVATION_STATUSES.has(reservation.status))
  ) {
    return refuse(reservation.status ?? "already_finished");
  }
  if (reservation.status === "queued" && !reservation.triggerRunId) {
    if (abortSignal?.aborted) return refuse("aborted");
    const started = await triggerReservedSubagent({
      context,
      config,
      subagentId,
      parentTriggerRunId,
      parentToolCallId: toolCallId,
      profile: PROFILE,
    });
    if (!started) return refuse("child_trigger_failed");
  }
  const lifecycleStatus =
    reservation.status === "running" || reservation.status === "finalizing"
      ? reservation.status
      : "queued";
  writeLifecycle(context.writer, {
    subagent_id: subagentId,
    parent_message_id: parentMessageId,
    parent_tool_call_id: toolCallId,
    agent_name: CHECK_NAME,
    event: "started",
    status: lifecycleStatus,
  });
  return { started: true, agentId: toSubagentHandle(subagentId) };
}
