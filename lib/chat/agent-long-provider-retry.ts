import { isValidTokenCount } from "@/lib/token-usage";
import { hasMeaningfulToolInput } from "@/lib/chat/tool-abort-utils";
import {
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
  isDeepSeekFlashLogicalModelKey,
  DEEPSEEK_1214_SLUG,
} from "@/lib/experiments/paid-deepseek-1017";
import { getSummarizationThresholdTokens } from "@/lib/chat/summarization/constants";
import {
  getAgentContextBudget,
  type AgentContextPolicy,
} from "@/lib/ai/agent-context-budget";
import { getNextPaidDeepSeekRecoveryModel } from "@/lib/chat/paid-deepseek-recovery";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { MAX_ERGO_MODEL_KEY } from "@/lib/experiments/max-ergo-keys";
import type { ToolResultCycle } from "@/lib/chat/tool-loop-observer";
import type { SubscriptionTier } from "@/types";
import { OUTPUT_LIMIT_FINISH_REASON } from "@/lib/chat/stop-conditions";
import {
  extractErrorDetails,
  getProviderErrorCategory,
  isProviderRequestRejectionError,
} from "@/lib/utils/error-utils";
import {
  isStaticToolUIPart,
  type UIMessage,
  type UIMessageStreamWriter,
} from "ai";

type MessagePartLike = {
  type?: unknown;
  text?: unknown;
  state?: unknown;
  input?: unknown;
  output?: unknown;
  result?: unknown;
  errorText?: unknown;
  executionOutcome?: unknown;
};

type RetryDecisionOptions = {
  hasTerminalProviderStreamError: boolean;
  finishReason?: string;
  providerContentBlocked?: boolean;
  stoppedDueToDoomLoop?: boolean;
  confirmedToolFailureLoop?: boolean;
  stoppedDueToAssistantContentLoop?: boolean;
  detectAssistantContentLoop?: boolean;
};

/** Only the early stop for one repeatedly rejected call skips provider fallback. */
export const isConfirmedToolFailureLoopStop = (
  stoppedDueToDoomLoop: boolean,
  cycle: ToolResultCycle | undefined,
): boolean =>
  stoppedDueToDoomLoop &&
  cycle?.confirmedNonExecution === true &&
  cycle.cycleLength === 1 &&
  cycle.toolCallCount === 1 &&
  cycle.repeatCount >= 4;

export type AssistantContentLoopDetection = {
  detected: boolean;
  reason?: "repeated_text";
  repeatedText?: string;
  repeatCount?: number;
};

const FALLBACK_SAFE_METADATA_PART_TYPES = new Set([
  "data-agent-heartbeat",
  "data-context-usage",
]);

const INTERRUPTED_TOOL_INPUT_SAFE_PART_TYPES = new Set([
  "step-start",
  "reasoning",
  "text",
  ...FALLBACK_SAFE_METADATA_PART_TYPES,
]);

const NO_ASSISTANT_CONTENT_LOOP: AssistantContentLoopDetection = {
  detected: false,
};

const MIN_ASSISTANT_LOOP_CHARS = 120;
const MIN_ASSISTANT_LOOP_TOKENS = 24;
const MIN_REPEATED_PHRASE_TOKENS = 3;
const MAX_REPEATED_PHRASE_TOKENS = 16;
const MIN_REPEATED_PHRASE_CHARS = 18;
const MIN_REPEATED_PHRASE_COUNT = 4;
const MAX_LOOP_MONITOR_CHARS = 6000;
const LOOP_MONITOR_CHECK_INTERVAL_CHARS = 48;

const getPartType = (part: unknown): string | undefined => {
  if (!part || typeof part !== "object") return undefined;
  const type = (part as MessagePartLike).type;
  return typeof type === "string" ? type : undefined;
};

const getPartText = (part: unknown): string | undefined => {
  if (!part || typeof part !== "object") return undefined;
  const text = (part as MessagePartLike).text;
  return typeof text === "string" ? text : undefined;
};

const getPartState = (part: unknown): string | undefined => {
  if (!part || typeof part !== "object") return undefined;
  const state = (part as MessagePartLike).state;
  return typeof state === "string" ? state : undefined;
};

const isToolPart = (part: unknown): boolean =>
  getPartType(part)?.startsWith("tool-") ?? false;

const hasUnknownExecutionOutcome = (value: unknown, depth = 0): boolean => {
  if (!value || typeof value !== "object" || depth > 3) return false;
  const candidate = value as MessagePartLike;
  return (
    candidate.executionOutcome === "unknown" ||
    hasUnknownExecutionOutcome(candidate.output, depth + 1) ||
    hasUnknownExecutionOutcome(candidate.result, depth + 1)
  );
};

const hasToolOutputOrError = (part: unknown): boolean => {
  if (!part || typeof part !== "object") return false;
  const candidate = part as MessagePartLike;
  return (
    candidate.output != null ||
    candidate.result != null ||
    candidate.errorText != null ||
    candidate.state === "output-available" ||
    candidate.state === "output-error"
  );
};

const isCompletedToolPart = (part: unknown): boolean =>
  isToolPart(part) && hasToolOutputOrError(part);

const hasDurableAssistantPart = (parts: unknown[]): boolean =>
  parts.some((part) => {
    const type = getPartType(part);
    if (type === "text") return Boolean(getPartText(part)?.trim());
    return isCompletedToolPart(part);
  });

// Describe only the first blocker in message order. A missing result does
// not establish whether the tool ran.
const firstUncertainToolState = (parts: unknown[]) => {
  for (const part of parts) {
    const reason = uncertainToolReason(part);
    if (!reason) continue;
    if (reason === "execution_unknown") return reason;
    switch (getPartState(part)) {
      case "input-available":
        return "input_available";
      case "input-streaming":
        return "input_streaming";
      case "approval-requested":
        return "approval_requested";
      default:
        return "other_incomplete";
    }
  }
};

export const getProviderOutputDiagnostics = (parts: unknown[]) => {
  const first = firstUncertainToolState(parts);
  return {
    part_count: parts.length,
    completed_tool_count: parts.filter(isCompletedToolPart).length,
    has_durable_output: hasDurableAssistantPart(parts),
    has_step_boundary: parts.some((part) => getPartType(part) === "step-start"),
    uncertain_tool_outcome: first !== undefined,
    ...(first && { first_uncertain_tool_state_v1: first }),
  };
};

/** Shared eligibility and skip reason so telemetry cannot drift from behavior. */
export function decideProviderRecovery(options: {
  userCancelled: boolean;
  unrecoverableVision: boolean;
  alreadyRetried: boolean;
  streamAborted: boolean;
  loopRecovery: boolean;
  hasCandidate: boolean;
  modelEligible: boolean;
}) {
  const reason = options.userCancelled
    ? "user_cancelled"
    : options.unrecoverableVision
      ? "vision_recovery_unavailable"
      : options.alreadyRetried
        ? "retry_budget_exhausted"
        : options.streamAborted && !options.loopRecovery
          ? "stream_aborted"
          : !options.hasCandidate
            ? "no_safe_recovery"
            : !options.modelEligible
              ? "model_not_eligible"
              : "eligible";
  return { attempt: reason === "eligible", reason };
}

export type ProviderDisconnectContinuation = {
  messages: UIMessage[];
  removedPartCount: number;
  preservedCompletedToolCount: number;
  preservedUnknownToolCount: number;
  preservedTextPartCount: number;
};

export type ProviderDisconnectContinuationRejection =
  "missing_assistant" | "missing_step_boundary";

/**
 * First recovery for a durable Max Agent run: Grok 4.6 on Amazon Bedrock
 * before the current DeepSeek Flash route. It serves legacy xAI-direct Grok
 * runs, since Bedrock can answer requests xAI refuses, and text-only Max Ergo.
 */
export const getMaxAgentFirstRecoveryModel = ({
  mode,
  selectedModelOverride,
  baselineModel,
}: {
  mode: string;
  selectedModelOverride?: string;
  baselineModel: string;
}): typeof GROK_4_6_BEDROCK_MODEL_KEY | undefined =>
  mode === "agent" &&
  selectedModelOverride === "hackerai-max" &&
  (baselineModel === "model-grok-4.6" || baselineModel === MAX_ERGO_MODEL_KEY)
    ? GROK_4_6_BEDROCK_MODEL_KEY
    : undefined;

/**
 * Admit a recovery input only within the compaction threshold the recovery
 * model's own Agent budget would enforce, including its transparent
 * fallbacks. An unknown size cannot be admitted.
 */
export const fitsAgentRecoveryContext = ({
  requiredContextTokens,
  policy,
  subscription,
  modelId,
  fallbackModelIds,
}: {
  requiredContextTokens?: number;
  policy: AgentContextPolicy;
  subscription?: SubscriptionTier;
  modelId: string;
  fallbackModelIds?: readonly string[];
}): boolean => {
  if (
    requiredContextTokens === undefined ||
    !Number.isFinite(requiredContextTokens) ||
    requiredContextTokens < 0
  )
    return false;
  const budget = getAgentContextBudget({
    policy,
    mode: "agent",
    subscription,
    modelId,
    fallbackModelIds,
  });
  return requiredContextTokens <= getSummarizationThresholdTokens(budget);
};

/** {@link fitsAgentRecoveryContext} for a Max DeepSeek Flash recovery. */
export const fitsDeepSeekFlashRecoveryContext = ({
  requiredContextTokens,
  agentModelContextEnabled,
  subscription,
}: {
  requiredContextTokens?: number;
  agentModelContextEnabled?: boolean;
  subscription?: SubscriptionTier;
}): boolean =>
  fitsAgentRecoveryContext({
    requiredContextTokens,
    policy: agentModelContextEnabled ? "expanded" : "baseline",
    subscription,
    modelId: DEEPSEEK_1214_SLUG,
  });

/**
 * Return the next bounded app-side recovery after a failed recovery leg.
 * A Max Bedrock recovery can continue on DeepSeek when its context fits, and
 * only after the first recovery leg. A paid DeepSeek route follows the paid
 * chain in lib/chat/paid-deepseek-recovery.ts; other routes stop.
 */
export const getNextProviderDisconnectRetryModel = ({
  failedModel,
  completedRetryCount,
  recoveryLeg,
  selectedModelOverride,
  agentModelContextEnabled,
  subscription,
  requiredContextTokens,
  afterPromptContextRecovery = false,
  paidDeepSeekRecovery,
}: {
  failedModel: string;
  completedRetryCount: number;
  /** 1 for the first recovery leg after the primary stream. */
  recoveryLeg: number;
  selectedModelOverride?: string;
  agentModelContextEnabled?: boolean;
  subscription?: SubscriptionTier;
  requiredContextTokens?: number;
  /** The failed attempt was the single Grok prompt-context recovery. */
  afterPromptContextRecovery?: boolean;
  /** Present only for a paid, non-Max DeepSeek route. */
  paidDeepSeekRecovery?: Omit<
    Parameters<typeof getNextPaidDeepSeekRecoveryModel>[0],
    "failedModel"
  >;
}): string | undefined => {
  // That recovery already used the run's one DeepSeek attempt; a failure
  // there is terminal rather than the first of a disconnect chain.
  if (afterPromptContextRecovery) return undefined;
  if (selectedModelOverride === "hackerai-max") {
    if (recoveryLeg !== 1) return undefined;
    // Only the first Bedrock or DeepSeek recovery may be followed by one more
    // attempt. Bedrock is never a later attempt, so its failure needs no count
    // (a content-filter retry records no disconnect attempt).
    const isFirstRecovery =
      failedModel === GROK_4_6_BEDROCK_MODEL_KEY ||
      (completedRetryCount === 1 &&
        isDeepSeekFlashLogicalModelKey(failedModel));
    return isFirstRecovery &&
      fitsDeepSeekFlashRecoveryContext({
        requiredContextTokens,
        agentModelContextEnabled,
        subscription,
      })
      ? DEEPSEEK_FLASH_LATEST_MODEL_KEY
      : undefined;
  }
  return paidDeepSeekRecovery
    ? getNextPaidDeepSeekRecoveryModel({ failedModel, ...paidDeepSeekRecovery })
    : undefined;
};

/**
 * Build a replay-safe transcript after a provider socket dies mid-step.
 *
 * AI SDK agent output uses `step-start` boundaries. Everything before the
 * final boundary belongs to completed model/tool steps and is safe to retain.
 * The final step is incomplete even when the provider adapter closes its text
 * part during error cleanup, so it must not be treated as durable. A completed
 * tool result is the exception: preserve it and trim only the tail after it so
 * a continuation cannot repeat an already-executed side effect.
 */
export const prepareProviderDisconnectContinuation = (
  messages: UIMessage[],
  {
    allowEmptyResponse = false,
    onRejected,
  }: {
    allowEmptyResponse?: boolean;
    onRejected?: (reason: ProviderDisconnectContinuationRejection) => void;
  } = {},
): ProviderDisconnectContinuation | undefined => {
  const reject = (reason: ProviderDisconnectContinuationRejection) => {
    try {
      onRejected?.(reason);
    } catch {
      // Diagnostics cannot change the existing recovery decision.
    }
    return undefined;
  };
  const assistantIndex = messages.findLastIndex(
    (message) => message.role === "assistant",
  );
  if (assistantIndex < 0) {
    // A pre-stream failure with no output cannot have started an app tool.
    if (allowEmptyResponse && messages.length === 0)
      return {
        messages: [],
        removedPartCount: 0,
        preservedCompletedToolCount: 0,
        preservedUnknownToolCount: 0,
        preservedTextPartCount: 0,
      };
    return reject("missing_assistant");
  }

  const assistant = messages[assistantIndex];
  const parts = assistant.parts ?? [];
  const lastStepStartIndex = parts.findLastIndex(
    (part) => getPartType(part) === "step-start",
  );
  if (lastStepStartIndex < 0) return reject("missing_step_boundary");

  const lastCompletedToolIndex = parts.findLastIndex(isCompletedToolPart);
  const preserveUntil = Math.max(
    lastStepStartIndex,
    lastCompletedToolIndex >= lastStepStartIndex
      ? lastCompletedToolIndex + 1
      : lastStepStartIndex,
  );
  const removedPartCount = parts.length - preserveUntil;
  // A completed tool can be the last part when the next provider request fails
  // before emitting a new step. Its result is durable even with no tail to trim.

  const preservedParts = parts.slice(0, preserveUntil);
  let preservedUnknownToolCount = 0;
  // Parallel tools can leave an unfinished call before a completed sibling.
  // Keep its identity with an explicit unknown outcome: dropping it loses the
  // execution record, while retaining input-available breaks the next request.
  const continuationParts = preservedParts.map((part) => {
    if (
      !isStaticToolUIPart(part) ||
      part.state !== "input-available" ||
      part.providerExecuted === true
    )
      return part;
    preservedUnknownToolCount++;
    return {
      ...part,
      state: "output-error" as const,
      errorText:
        "The provider stream ended before this tool's result was received; its execution outcome is unknown. Verify its effects before considering another execution.",
    };
  });
  const normalizedMessages = messages.slice(0, assistantIndex);
  if (hasDurableAssistantPart(continuationParts)) {
    normalizedMessages.push({ ...assistant, parts: continuationParts });
  }
  normalizedMessages.push(...messages.slice(assistantIndex + 1));

  return {
    messages: normalizedMessages,
    removedPartCount,
    preservedCompletedToolCount:
      preservedParts.filter(isCompletedToolPart).length,
    preservedUnknownToolCount,
    preservedTextPartCount: preservedParts.filter(
      (part) =>
        getPartType(part) === "text" && Boolean(getPartText(part)?.trim()),
    ).length,
  };
};

/**
 * Checkpoint for a provider that rejected the next request's prompt before
 * generating anything. Unlike a disconnect, the rejected step must be empty:
 * text or tool input in it means the failure is not a clean prompt rejection.
 * Every tool already in the response must be settled with a known outcome;
 * an unpaired, approval-pending or unknown call declines rather than becoming
 * an unknown-outcome record. A response with no assistant message proves no
 * tool started in this leg.
 */
export const prepareProviderPromptRejectionContinuation = (
  messages: UIMessage[],
): ProviderDisconnectContinuation | undefined => {
  if (
    messages.some(
      (message) =>
        message.role === "assistant" &&
        (message.parts ?? []).some(
          (part) =>
            getPartType(part) === "dynamic-tool" ||
            (isToolPart(part) &&
              (!isCompletedToolPart(part) || hasUnknownExecutionOutcome(part))),
        ),
    )
  )
    return undefined;
  const continuation = prepareProviderDisconnectContinuation(messages, {
    allowEmptyResponse: true,
  });
  if (!continuation || continuation.preservedUnknownToolCount > 0) return;
  const parts =
    messages.findLast((message) => message.role === "assistant")?.parts ?? [];
  const rejectedStep = parts.slice(
    parts.length - continuation.removedPartCount,
  );
  return rejectedStep.every(isFallbackSafeProviderPart)
    ? continuation
    : undefined;
};

/**
 * A rate limit on an Ergo step is not a reason to stop the run, because its
 * Grok fallback on Bedrock has separate capacity.
 */
const isMaxErgoCapacityError = (failedModel: string, error: unknown) =>
  failedModel === MAX_ERGO_MODEL_KEY &&
  getProviderErrorCategory(extractErrorDetails(error)) === "rate_limited";

/**
 * Continue once on the run's fallback model after a provider refused the next
 * request before generating anything, such as Amazon Bedrock rejecting a tool
 * schema after earlier steps completed, or rate-limiting an Ergo step. The
 * same model would be refused again, so a fallback equal to the refused step's
 * model declines.
 */
export const prepareProviderRequestRejectionContinuation = ({
  error,
  failedModel,
  retryModel,
  messages,
  cancelled,
  alreadyRetried,
  competingRecovery,
}: {
  error: unknown;
  /** The model of the refused step, not the run's initial model. */
  failedModel: string;
  retryModel: string;
  messages: UIMessage[];
  cancelled: boolean;
  alreadyRetried: boolean;
  /** Another recovery or stop condition owns this failure. */
  competingRecovery: boolean;
}): ProviderDisconnectContinuation | undefined =>
  !cancelled &&
  !alreadyRetried &&
  !competingRecovery &&
  retryModel !== failedModel &&
  (isProviderRequestRejectionError(error) ||
    isMaxErgoCapacityError(failedModel, error))
    ? prepareProviderPromptRejectionContinuation(messages)
    : undefined;

export type GrokBedrockContextRecoveryReason =
  | "eligible"
  | "not_max_bedrock_step"
  | "cancelled"
  | "already_retried"
  | "competing_recovery"
  | "unsafe_checkpoint"
  | "size_unknown"
  | "oversize";

/**
 * One DeepSeek Flash continuation after Grok 4.6 on Bedrock rejected a Max
 * Agent step's prompt as over its window. DeepSeek Flash has a larger window,
 * but the rejected prompt is replayed, not shrunk, so admission depends on
 * the actual continuation's size under DeepSeek's own compaction threshold.
 * Grok's reported count is not a DeepSeek size: Bedrock counts an image as
 * hundreds of thousands of prompt tokens, so a request of a few hundred
 * kilobytes with one or two images can report millions. Only the
 * continuation's own estimate decides admission.
 * Returns undefined when the error is not this rejection.
 */
export const prepareGrokBedrockContextRecovery = async ({
  rejection,
  mode,
  selectedModelOverride,
  activeModelName,
  cancelled,
  alreadyRetried,
  competingRecovery,
  messages,
  buildRecoveryMessages,
  estimateRequiredContextTokens,
  agentModelContextEnabled,
  subscription,
}: {
  rejection: { promptTokens: number; maxTokens: number } | undefined;
  mode: string;
  selectedModelOverride?: string;
  /** The model of the step that failed, not the run's initial model. */
  activeModelName: string;
  cancelled: boolean;
  alreadyRetried: boolean;
  /** Content filter, loop, image or vision recovery owns this failure. */
  competingRecovery: boolean;
  messages: UIMessage[];
  buildRecoveryMessages: (continuation: UIMessage[]) => UIMessage[];
  estimateRequiredContextTokens: (
    messages: UIMessage[],
  ) => Promise<number | undefined>;
  agentModelContextEnabled?: boolean;
  subscription?: SubscriptionTier;
}): Promise<
  | { reason: Exclude<GrokBedrockContextRecoveryReason, "eligible"> }
  | {
      reason: "eligible";
      continuation: ProviderDisconnectContinuation;
      messages: UIMessage[];
    }
  | undefined
> => {
  if (!rejection) return undefined;
  const decline = (
    reason: Exclude<GrokBedrockContextRecoveryReason, "eligible">,
  ) => ({ reason });
  if (
    mode !== "agent" ||
    selectedModelOverride !== "hackerai-max" ||
    activeModelName !== GROK_4_6_BEDROCK_MODEL_KEY
  )
    return decline("not_max_bedrock_step");
  if (cancelled) return decline("cancelled");
  if (alreadyRetried) return decline("already_retried");
  if (competingRecovery) return decline("competing_recovery");
  const continuation = prepareProviderPromptRejectionContinuation(messages);
  if (!continuation) return decline("unsafe_checkpoint");
  let recoveryMessages: UIMessage[];
  let requiredContextTokens: number | undefined;
  try {
    recoveryMessages = buildRecoveryMessages(continuation.messages);
    requiredContextTokens =
      await estimateRequiredContextTokens(recoveryMessages);
  } catch {
    return decline("size_unknown");
  }
  if (requiredContextTokens === undefined) return decline("size_unknown");
  if (
    !fitsDeepSeekFlashRecoveryContext({
      requiredContextTokens,
      agentModelContextEnabled,
      subscription,
    })
  )
    return decline("oversize");
  return { reason: "eligible", continuation, messages: recoveryMessages };
};

export const AGENT_LOOP_CONTINUATION_PROMPT =
  "The previous model was stopped for repeating work without progress. Continue from the preserved tool results, not from the start of the request. Count the calls and completed actions already shown against the user's limits. Do not repeat completed actions or unchanged failed calls. Change approach only within the user's instructions, or report the blocker. Do not claim an action succeeded without a confirming tool result.";

/** Keep settled tool transactions across a loop fallback without replaying looping prose. */
export const prepareAgentLoopContinuation = (
  messages: UIMessage[],
): { messages: UIMessage[] } | undefined => {
  const preserved: UIMessage[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") {
      preserved.push(message);
      continue;
    }
    // A loop replacement must never erase an in-flight or unknown operation.
    // Dynamic tools are not used by this harness; reject rather than drop them.
    if (
      message.parts.some(
        (part) =>
          getPartType(part) === "dynamic-tool" ||
          (isStaticToolUIPart(part) && part.providerExecuted === true) ||
          (isToolPart(part) &&
            (!isCompletedToolPart(part) || hasUnknownExecutionOutcome(part))),
      )
    )
      return undefined;
    const tools = message.parts.filter(isCompletedToolPart);
    if (!tools.length) continue;
    // Each settled transaction keeps its original ID and output. Text/reasoning
    // may be the loop itself and must not seed the replacement model's answer.
    preserved.push({
      ...message,
      parts: message.parts
        .filter(
          (part) =>
            getPartType(part) === "step-start" || isCompletedToolPart(part),
        )
        .map((part) => {
          if (!isStaticToolUIPart(part)) return part;
          // Provider item IDs/signatures refer to the discarded model leg.
          // Keep client tool transactions portable across the model switch.
          const { callProviderMetadata, ...portable } = part;
          if ("resultProviderMetadata" in portable) {
            const { resultProviderMetadata, ...withoutResultMetadata } =
              portable;
            return withoutResultMetadata;
          }
          return portable;
        }),
    });
  }
  return { messages: preserved };
};

const isRestartableInterruptedToolInput = (part: unknown): boolean => {
  if (!isToolPart(part) || !part || typeof part !== "object") return false;
  const candidate = part as MessagePartLike;
  return (
    getPartState(part) === "input-streaming" &&
    !hasToolOutputOrError(part) &&
    hasMeaningfulToolInput(candidate.input)
  );
};

const isSafeInterruptedToolInputPart = (part: unknown): boolean => {
  const type = getPartType(part);
  if (!type) return false;
  return (
    INTERRUPTED_TOOL_INPUT_SAFE_PART_TYPES.has(type) ||
    isRestartableInterruptedToolInput(part)
  );
};

const isOnlyStepStart = (parts: unknown[]): boolean =>
  parts.length === 1 && getPartType(parts[0]) === "step-start";

const isFallbackSafeProviderPart = (part: unknown): boolean => {
  const type = getPartType(part);
  return (
    type === "step-start" ||
    type === "reasoning" ||
    (type === "text" && !getPartText(part)?.trim()) ||
    (type != null && FALLBACK_SAFE_METADATA_PART_TYPES.has(type))
  );
};

/** A normal stop with only hidden output or tool activity is not an answer. */
export const isTerminalEmptyAssistantResponse = (
  parts: unknown[],
  finishReason?: string,
): boolean =>
  finishReason === "stop" &&
  parts.every((part) => isFallbackSafeProviderPart(part) || isToolPart(part));

export const AGENT_FINISH_CONTINUATION_PROMPT =
  "Your previous response stopped without completing the next action. Continue from the completed work and tool results already shown. Do not repeat a tool action whose outcome is unknown. Either finish the next useful action, report a concrete blocker, or give a clear, verified partial result.";
export const AGENT_FINISH_CONTINUATION_LIMIT_MESSAGE =
  "\n\nI stopped before completing the next action. The work above is preserved, but I could not verify the remaining result. You can continue this chat to investigate further.";

export type AgentFinishContinuation = {
  reason: "empty_after_tools" | "announced_next_action";
  messages: UIMessage[];
};

/** One safe continuation for a normal Agent stop that did not finish its work. */
export const prepareAgentFinishContinuation = (
  messages: UIMessage[],
  finishReason?: string,
): AgentFinishContinuation | undefined => {
  if (finishReason !== "stop") return undefined;
  const assistant = messages.findLast(
    (message) => message.role === "assistant",
  );
  if (!assistant) return undefined;
  const parts = assistant.parts ?? [];
  if (
    messages.some(
      (message) =>
        message.role === "assistant" &&
        (message.parts ?? []).some(
          (part) =>
            isToolPart(part) &&
            (!isCompletedToolPart(part) || hasUnknownExecutionOutcome(part)),
        ),
    )
  )
    return undefined;

  const completedToolCount = parts.filter(isCompletedToolPart).length;
  if (
    completedToolCount &&
    isTerminalEmptyAssistantResponse(parts, finishReason)
  ) {
    const continuation = prepareProviderDisconnectContinuation(messages);
    return continuation
      ? { reason: "empty_after_tools", messages: continuation.messages }
      : undefined;
  }

  const lastToolIndex = parts.findLastIndex(isToolPart);
  const finalText = parts
    .slice(lastToolIndex + 1)
    .filter((part) => getPartType(part) === "text")
    .map((part) => getPartText(part) ?? "")
    .join(" ")
    .trim();
  // Only a short, explicit promise by the assistant to do work is eligible.
  // A result, blocker, partial report, or proposed user action is a valid stop.
  if (finalText.length === 0 || finalText.length > 400) return undefined;
  const finalParagraph =
    finalText
      .split(/\n\s*\n/)
      .at(-1)
      ?.trim() ?? "";
  if (
    /[.!?]\s+\S/.test(finalParagraph) ||
    !/^(?:I(?:'|’)?ll|I will|I need to|I(?:'|’)?m going to|Let me|Next,? I(?:'|’)?ll)\s+(?:check|test|inspect|verify|run|read|search|review|trace|try|examine|compare|investigate|reproduce|probe|look\s+(?:at|for|into))\b/i.test(
      finalParagraph,
    ) ||
    /\b(?:if you(?:'|’)?d like|if you want|once you|you can|unable to|cannot|can(?:'|’)?t)\b/i.test(
      finalParagraph,
    )
  )
    return undefined;

  return { reason: "announced_next_action", messages };
};

// SDK usage on the finishing step, including hidden output. Fixed ranges
// describe volume only, not the active provider limit or remaining budget.
export function emptyRetryOutputBucket(
  usage: Record<string, unknown> | undefined,
) {
  const tokens =
    usage == null
      ? undefined
      : Object.getOwnPropertyDescriptor(usage, "outputTokens")?.value;
  if (!isValidTokenCount(tokens)) return "unknown";
  if (tokens === 0) return "zero";
  if (tokens < 1_000) return "lt_1k";
  if (tokens < 8_000) return "lt_8k";
  if (tokens < 32_000) return "lt_32k";
  return "gte_32k";
}

// Compare the SDK's final-step counters only. Some adapters default missing
// reasoning to zero, so "none" means none attributed by the SDK.
export function emptyRetryReasoningShare(
  usage: Record<string, unknown> | undefined,
) {
  if (!usage) return "unknown";
  const output = Object.getOwnPropertyDescriptor(usage, "outputTokens")?.value;
  const details = Object.getOwnPropertyDescriptor(
    usage,
    "outputTokenDetails",
  )?.value;
  if (
    !isValidTokenCount(output) ||
    !output ||
    !details ||
    typeof details !== "object"
  )
    return "unknown";
  const reasoning = Object.getOwnPropertyDescriptor(
    details,
    "reasoningTokens",
  )?.value;
  if (!isValidTokenCount(reasoning) || reasoning > output) return "unknown";
  if (reasoning === 0) return "none";
  return reasoning === output ? "all" : "some";
}

// A stop classified as empty can still contain tool work or hidden output.
// Describe only the final assistant, before a synthetic error is appended.
function emptyRetryShape(assistant: UIMessage | undefined) {
  if (!assistant) return "no_assistant";
  if (!assistant.parts?.length) return "no_parts";
  let shape: "reasoning" | "blank_text" | "metadata_only" = "metadata_only";
  for (const part of assistant.parts) {
    const type = getPartType(part);
    if (type?.startsWith("tool-")) return "tool";
    if (type === "reasoning") shape = "reasoning";
    if (type === "text" && shape === "metadata_only") shape = "blank_text";
  }
  return shape;
}

// Use the same uncertainty rules as the initial provider decision. Completed
// includes tool errors and does not imply that an operation succeeded.
function emptyRetryToolState(parts: unknown[]) {
  return (
    firstUncertainToolState(parts) ??
    (parts.some(isRestartableInterruptedToolInput)
      ? "restartable_input"
      : "completed_only")
  );
}

/** Prefer the bounded finish message over generic provider-empty handling. */
export const classifyAgentRetryFinalization = ({
  messages,
  finishReason,
  finishContinuationAttempted,
  aborted,
  onTerminalEmpty,
}: {
  messages: UIMessage[];
  finishReason?: string;
  finishContinuationAttempted: boolean;
  aborted: boolean;
  onTerminalEmpty?: (
    shape: ReturnType<typeof emptyRetryShape>,
    toolState?: ReturnType<typeof emptyRetryToolState>,
    finalStepHasTool?: boolean,
  ) => void;
}): "finish_continuation_limit" | "terminal_empty" | undefined => {
  if (aborted) return undefined;
  if (
    finishContinuationAttempted &&
    prepareAgentFinishContinuation(messages, finishReason)
  )
    return "finish_continuation_limit";
  const assistant = messages.findLast(
    (message) => message.role === "assistant",
  );
  if (!isTerminalEmptyAssistantResponse(assistant?.parts ?? [], finishReason))
    return undefined;
  try {
    if (onTerminalEmpty) {
      const shape = emptyRetryShape(assistant);
      if (shape === "tool" && assistant) {
        const { parts } = assistant;
        const toolState = emptyRetryToolState(parts);
        const lastStep = parts.findLastIndex(
          (part) => getPartType(part) === "step-start",
        );
        // Without a boundary we only know about the assistant as a whole.
        if (lastStep < 0) onTerminalEmpty(shape, toolState);
        else
          onTerminalEmpty(
            shape,
            toolState,
            parts.findLastIndex(isToolPart) > lastStep,
          );
      } else {
        onTerminalEmpty(shape);
      }
    }
  } catch {
    // Observation must not change the terminal error or permit another retry.
  }
  return "terminal_empty";
};

/** Make the bounded second stop honest in both the live stream and saved chat. */
export const appendAgentFinishContinuationLimit = (
  messages: UIMessage[],
  writer: UIMessageStreamWriter,
  messageId: string,
): void => {
  const assistant = messages.findLast(
    (message) => message.role === "assistant",
  );
  if (!assistant) return;
  assistant.parts = [
    ...assistant.parts,
    {
      type: "text",
      text: AGENT_FINISH_CONTINUATION_LIMIT_MESSAGE,
      state: "done",
    },
  ];
  const textId = `agent-finish-limit-${messageId}`;
  writer.write({ type: "text-start", id: textId });
  writer.write({
    type: "text-delta",
    id: textId,
    delta: AGENT_FINISH_CONTINUATION_LIMIT_MESSAGE,
  });
  writer.write({ type: "text-end", id: textId });
};

const uncertainToolReason = (part: unknown) => {
  if (!isToolPart(part)) return;
  if (hasUnknownExecutionOutcome(part)) return "execution_unknown";
  if (!isCompletedToolPart(part) && !isRestartableInterruptedToolInput(part))
    return "incomplete";
};

/** Unknown tool outcomes require review before automatic provider recovery. */
export const hasUncertainProviderToolOutcome = (parts: unknown[]): boolean =>
  parts.some(uncertainToolReason);

export const PROVIDER_EMPTY_RESPONSE_MESSAGE =
  "The model finished without a usable answer. Any completed tool results remain in this chat, but I could not safely finish the response. Continue this chat to review the work before repeating any action.";
const UNKNOWN_PROVIDER_TOOL_OUTCOME_MESSAGE =
  "The model stopped before this tool's result was confirmed. Its outcome is unknown; review its effects before trying it again.";

/** Add the failure to both live UI output and the message later persisted. */
export const appendProviderEmptyResponseFailure = (
  messages: UIMessage[],
  messageId: string,
  writer: UIMessageStreamWriter,
): void => {
  appendAgentInterruption(messages, messageId, writer, {
    text: PROVIDER_EMPTY_RESPONSE_MESSAGE,
    kind: "provider-empty",
  });
};

export const appendAgentInterruption = (
  messages: UIMessage[],
  messageId: string,
  writer: UIMessageStreamWriter,
  { text, kind }: { text: string; kind: "provider-empty" | "budget" },
): void => {
  const assistant = messages.findLast(
    (message) =>
      message.role === "assistant" &&
      (kind === "provider-empty" || message.id === messageId),
  );
  const failurePart = {
    type: "text" as const,
    text,
    state: "done" as const,
  };
  if (assistant) {
    assistant.parts = [
      ...assistant.parts.map((part) => {
        if (!isStaticToolUIPart(part) || part.state !== "input-available")
          return part;
        writer.write({
          type: "tool-output-error",
          toolCallId: part.toolCallId,
          errorText: UNKNOWN_PROVIDER_TOOL_OUTCOME_MESSAGE,
          providerExecuted: part.providerExecuted,
        });
        return {
          ...part,
          state: "output-error" as const,
          errorText: UNKNOWN_PROVIDER_TOOL_OUTCOME_MESSAGE,
        };
      }),
      failurePart,
    ];
  } else {
    messages.push({ id: messageId, role: "assistant", parts: [failurePart] });
  }
  const textId = `${kind}-${messageId}`;
  writer.write({ type: "text-start", id: textId });
  writer.write({ type: "text-delta", id: textId, delta: failurePart.text });
  writer.write({ type: "text-end", id: textId });
};

const hasReasoningPart = (parts: unknown[]): boolean =>
  parts.some((part) => getPartType(part) === "reasoning");

const isReasoningOnlyProviderOutput = (parts: unknown[]): boolean =>
  parts.length > 0 &&
  hasReasoningPart(parts) &&
  parts.every(isFallbackSafeProviderPart);

const isOutputLimitWithoutDurableOutput = (parts: unknown[]): boolean =>
  parts.every(isFallbackSafeProviderPart);

const isInterruptedToolInputOnlyProviderOutput = (parts: unknown[]): boolean =>
  parts.length > 0 &&
  parts.some(isRestartableInterruptedToolInput) &&
  parts.every(isSafeInterruptedToolInputPart);

const stripFencedCodeBlocks = (text: string): string =>
  text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, " ");

const normalizeAssistantLoopText = (text: string): string =>
  stripFencedCodeBlocks(text)
    .toLowerCase()
    .replace(/\[[^\]]*tool[^\]]*\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

const tokenizeNormalizedAssistantLoopText = (normalized: string): string[] =>
  normalized.match(/[a-z0-9_./:-]+/g) ?? [];

const tokenSliceEquals = (
  tokens: string[],
  leftStart: number,
  rightStart: number,
  length: number,
): boolean => {
  for (let offset = 0; offset < length; offset++) {
    if (tokens[leftStart + offset] !== tokens[rightStart + offset]) {
      return false;
    }
  }
  return true;
};

const INTERRUPTED_LOOP_MIN_LENGTH = 8;
const INTERRUPTED_LOOP_MAX_LENGTH = 32;
const INTERRUPTED_LOOP_MIN_COUNT = 6;
const INTERRUPTED_LOOP_MIN_REPEATED_TOKENS = 96;

// A model can repeat a longer block with a short, changing transition between
// copies. Require sustained, dense repetition so ordinary recurring labels or
// references do not trigger recovery. Bound work independently of answer size.
const detectInterruptedTextLoop = (
  tokens: string[],
): AssistantContentLoopDetection => {
  const tail = tokens.slice(-256);
  if (tail.length < INTERRUPTED_LOOP_MIN_REPEATED_TOKENS) {
    return NO_ASSISTANT_CONTENT_LOOP;
  }

  // Exact frequency pre-filter: any matching phrase of length L >= 8 with
  // count >= 6 non-overlapping copies and count * L >= 96 consists exclusively
  // of tokens appearing >= 6 times in `tail`, occupying at least 96 indices.
  const tokenFreq = new Map<string, number>();
  for (let i = 0; i < tail.length; i++) {
    const token = tail[i];
    tokenFreq.set(token, (tokenFreq.get(token) ?? 0) + 1);
  }
  const eligibleRun = new Uint16Array(tail.length);
  let eligibleCount = 0;
  let run = 0;
  for (let i = tail.length - 1; i >= 0; i--) {
    if ((tokenFreq.get(tail[i]) ?? 0) >= INTERRUPTED_LOOP_MIN_COUNT) {
      run += 1;
      eligibleCount += 1;
    } else {
      run = 0;
    }
    eligibleRun[i] = run;
  }
  if (eligibleCount < INTERRUPTED_LOOP_MIN_REPEATED_TOKENS) {
    return NO_ASSISTANT_CONTENT_LOOP;
  }

  for (
    let length = INTERRUPTED_LOOP_MIN_LENGTH;
    length <= INTERRUPTED_LOOP_MAX_LENGTH;
    length++
  ) {
    const phrases = new Map<
      string,
      { start: number; end: number; count: number }
    >();
    let maxCount = 0;
    for (let start = 0; start + length <= tail.length; start++) {
      if (eligibleRun[start] < length) continue;
      const phrase = tail.slice(start, start + length).join(" ");
      const previous = phrases.get(phrase);
      if (!previous) {
        phrases.set(phrase, { start, end: start + length, count: 1 });
        if (maxCount < 1) maxCount = 1;
        continue;
      }
      if (start < previous.end) continue;
      previous.end = start + length;
      previous.count++;
      if (previous.count > maxCount) maxCount = previous.count;
      const repeatedTokens = previous.count * length;
      if (
        previous.count >= INTERRUPTED_LOOP_MIN_COUNT &&
        repeatedTokens >= INTERRUPTED_LOOP_MIN_REPEATED_TOKENS &&
        repeatedTokens / (previous.end - previous.start) >= 0.7
      ) {
        return {
          detected: true,
          reason: "repeated_text",
          repeatedText: phrase,
          repeatCount: previous.count,
        };
      }
    }
    // Every k >= 6 disjoint copies of a length-L (L >= 8) phrase induce at
    // least k >= 6 disjoint copies of its 8-token prefix, which greedy
    // left-to-right selection is guaranteed to achieve at length === 8.
    if (
      length === INTERRUPTED_LOOP_MIN_LENGTH &&
      maxCount < INTERRUPTED_LOOP_MIN_COUNT
    ) {
      return NO_ASSISTANT_CONTENT_LOOP;
    }
  }
  return NO_ASSISTANT_CONTENT_LOOP;
};

export const detectAssistantContentLoopFromText = (
  text: string,
): AssistantContentLoopDetection => {
  const normalized = normalizeAssistantLoopText(text);
  if (normalized.length < MIN_ASSISTANT_LOOP_CHARS) {
    return NO_ASSISTANT_CONTENT_LOOP;
  }

  const tokens = tokenizeNormalizedAssistantLoopText(normalized);
  if (tokens.length < MIN_ASSISTANT_LOOP_TOKENS) {
    return NO_ASSISTANT_CONTENT_LOOP;
  }

  for (
    let phraseLength = MIN_REPEATED_PHRASE_TOKENS;
    phraseLength <= MAX_REPEATED_PHRASE_TOKENS;
    phraseLength++
  ) {
    for (let start = 0; start + phraseLength * 2 <= tokens.length; start++) {
      if (
        !tokenSliceEquals(tokens, start, start + phraseLength, phraseLength)
      ) {
        continue;
      }

      let repeatCount = 2;
      let nextStart = start + phraseLength * 2;
      while (
        nextStart + phraseLength <= tokens.length &&
        tokenSliceEquals(tokens, start, nextStart, phraseLength)
      ) {
        repeatCount++;
        nextStart += phraseLength;
      }

      const repeatedText = tokens.slice(start, start + phraseLength).join(" ");
      if (
        repeatCount >= MIN_REPEATED_PHRASE_COUNT &&
        repeatedText.length >= MIN_REPEATED_PHRASE_CHARS
      ) {
        return {
          detected: true,
          reason: "repeated_text",
          repeatedText,
          repeatCount,
        };
      }
    }
  }

  return detectInterruptedTextLoop(tokens);
};

export const detectAssistantContentLoopFromParts = (
  parts: unknown[],
): AssistantContentLoopDetection => {
  const text = parts.map(getPartText).filter(Boolean).join(" ");
  if (!text.trim()) return NO_ASSISTANT_CONTENT_LOOP;
  return detectAssistantContentLoopFromText(text);
};

export const createAssistantContentLoopMonitor = () => {
  let buffer = "";
  let charsSinceCheck = 0;

  return {
    appendDelta(delta: string): AssistantContentLoopDetection {
      if (!delta) return NO_ASSISTANT_CONTENT_LOOP;

      buffer = (buffer + delta).slice(-MAX_LOOP_MONITOR_CHARS);
      charsSinceCheck += delta.length;

      if (
        buffer.length < MIN_ASSISTANT_LOOP_CHARS ||
        charsSinceCheck < LOOP_MONITOR_CHECK_INTERVAL_CHARS
      ) {
        return NO_ASSISTANT_CONTENT_LOOP;
      }

      charsSinceCheck = 0;
      return detectAssistantContentLoopFromText(buffer);
    },
  };
};

export const shouldRetryProviderStreamAfterReasoningOnlyOutput = (
  parts: unknown[],
  options: Pick<RetryDecisionOptions, "hasTerminalProviderStreamError">,
): boolean =>
  options.hasTerminalProviderStreamError &&
  isReasoningOnlyProviderOutput(parts);

export const shouldRetryProviderStreamAfterNonDurableOutputLimit = (
  parts: unknown[],
  options: Pick<RetryDecisionOptions, "finishReason">,
): boolean =>
  options.finishReason === OUTPUT_LIMIT_FINISH_REASON &&
  isOutputLimitWithoutDurableOutput(parts);

/**
 * Accounting for a full provider retry. A provider that finished at its output
 * limit charged for that leg even though nothing durable was saved, so the
 * fallback must not refund it; repeated prompts could otherwise obtain
 * unbilled output. Ordinary provider failures still replace the failed leg.
 */
export const getProviderRetryUsageOptions = ({
  loopRecovery,
  nonDurableOutputLimit,
}: {
  loopRecovery: boolean;
  nonDurableOutputLimit: boolean;
}) => ({
  isLoopRecovery: loopRecovery,
  preserveIncurredUsage: nonDurableOutputLimit,
});

export const shouldRetryProviderStreamWithFallback = (
  parts: unknown[],
  options: RetryDecisionOptions,
): boolean => {
  // A provider switch cannot fix the same call rejected before execution.
  if (options.confirmedToolFailureLoop) return false;
  // Provider content filters are model-specific. Retry the run once with the
  // configured fallback model; the caller's bounded retry guard keeps a second
  // content-filter finish terminal.
  if (options.providerContentBlocked) return true;

  // An HTTP rejection can arrive via streamText.onError without emitting a
  // step-start. Metadata/empty text is also non-durable and safe to retry.
  if (
    options.hasTerminalProviderStreamError &&
    parts.every(isFallbackSafeProviderPart)
  )
    return true;

  // A provider can consume the entire output allowance as hidden reasoning
  // and return no text or completed tool call. Treat that as a failed model
  // leg so Auto can make one bounded fallback attempt instead of persisting a
  // successful-looking empty response. Output-bearing turns are deliberately
  // excluded: their text and completed tool effects must be saved, and the
  // existing bounded continuation keeps the user's selected model.
  if (shouldRetryProviderStreamAfterNonDurableOutputLimit(parts, options)) {
    return true;
  }

  // The provider can finish normally after spending its output on hidden
  // reasoning. Retry only when there are no tool effects to replay.
  if (
    isTerminalEmptyAssistantResponse(parts, options.finishReason) &&
    parts.every(isFallbackSafeProviderPart)
  ) {
    return true;
  }

  // Preserve the older guard for streams that never got past the first step.
  if (isOnlyStepStart(parts)) return true;

  if (
    options.stoppedDueToDoomLoop ||
    options.stoppedDueToAssistantContentLoop
  ) {
    return true;
  }

  if (
    (options.detectAssistantContentLoop ?? true) &&
    detectAssistantContentLoopFromParts(parts).detected
  ) {
    return true;
  }

  // If the provider stream dies after emitting only reasoning/metadata, there
  // is no text, tool call, or tool output to preserve. Retrying on fallback is
  // safer than failing the whole run on a discarded provider socket.
  return (
    shouldRetryProviderStreamAfterReasoningOnlyOutput(parts, options) ||
    (options.hasTerminalProviderStreamError &&
      isInterruptedToolInputOnlyProviderOutput(parts))
  );
};

export const shouldRetryAgentLongWithFallback =
  shouldRetryProviderStreamWithFallback;

export const shouldRetryProviderStreamAfterInterruptedToolInput = (
  parts: unknown[],
  options: Pick<RetryDecisionOptions, "hasTerminalProviderStreamError">,
): boolean =>
  options.hasTerminalProviderStreamError &&
  isInterruptedToolInputOnlyProviderOutput(parts);

export const PROVIDER_DISCONNECT_CONTINUATION_PROMPT =
  "The previous model connection ended mid-response. Continue from the preserved completed text and tool results. Do not repeat completed tool calls or their side effects. Finish the task from the last durable result.";
