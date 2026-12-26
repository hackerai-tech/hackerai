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

const asUserText = (text: string): UIMessage => ({
  id: "user-reply",
  role: "user",
  parts: [{ type: "text", text }],
});

/** Answers the user gave while an earlier run waited for them. */
const waitReplies = (message: UIMessage): string[] =>
  (message.parts ?? []).flatMap((part) => {
    const reply =
      part.type === "tool-wait_for_user"
        ? (part as { output?: { reply?: unknown } }).output?.reply
        : undefined;
    return typeof reply === "string" ? [reply] : [];
  });

/**
 * The user's own words, which set the scope of a check. Undefined when any of
 * them may be missing: a dropped message or an attached document could hold an
 * exclusion, and a history summary is written by the Agent.
 */
export const findingCheckUserScope = (
  messages: UIMessage[],
  /** What the user added while this run was working. */
  followUps: readonly string[],
): string | undefined => {
  const authored = splitAgentSteerMessages(messages).flatMap((message) =>
    message.role === "user" ? [message] : waitReplies(message).map(asUserText),
  );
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
): string => {
  const latest = messages.findLast((message) => message.role === "user");
  const written = latest?.id.startsWith("goal-continue:") ? undefined : latest;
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
};

/**
 * Start one independent check of a saved finding and return without waiting
 * for it. Automatic checks and checks the user asks for both start here; the
 * reservation decides whether this one may run. Only call it inside a durable
 * Agent run with the rollout flag on.
 */
export async function startFindingCheck(
  context: ToolContext,
  config: SubagentToolsRuntimeConfig,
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
  config: SubagentToolsRuntimeConfig,
  {
    findingId,
    origin,
    toolCallId,
    userScope,
    currentRequest,
  }: FindingCheckRequest,
): Promise<FindingCheckStart> {
  const refuse = (reason: string) => ({ started: false as const, reason });
  const parentTriggerRunId = context.triggerRunId;
  const parentMessageId = context.assistantMessageId;
  if (!parentTriggerRunId || !parentMessageId)
    return refuse("durable_run_required");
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
  if (!saved.success) return refuse("finding_missing");
  const { report } = saved;
  const { sandbox } = await getSandboxWithFallbackGuard({
    sandboxManager: context.sandboxManager,
  });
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
  if (reservation.status === "queued" && !reservation.triggerRunId) {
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
  writeLifecycle(context.writer, {
    subagent_id: subagentId,
    parent_message_id: parentMessageId,
    parent_tool_call_id: toolCallId,
    agent_name: CHECK_NAME,
    event: "started",
    status: "queued",
  });
  return { started: true, agentId: toSubagentHandle(subagentId) };
}
