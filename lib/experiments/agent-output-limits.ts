import { resolveAgentRunFlag } from "@/lib/chat/agent-runtime-checkpoint";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import { TOOL_DEFAULT_MAX_TOKENS } from "@/lib/token-utils";

export const AGENT_OUTPUT_LIMITS_FLAG = "agent-output-limits-v2";

/** How much of one tool result the model sees before it is cut or paged. */
export type ToolOutputLimits = {
  terminalTokens: number;
  fileReadTokens: number;
};

export const CURRENT_TOOL_OUTPUT_LIMITS: ToolOutputLimits = {
  terminalTokens: TOOL_DEFAULT_MAX_TOKENS,
  fileReadTokens: TOOL_DEFAULT_MAX_TOKENS,
};

export const LARGER_TOOL_OUTPUT_LIMITS: ToolOutputLimits = {
  terminalTokens: 8_000,
  fileReadTokens: 10_000,
};

type LargeOutputSurface = "terminal" | "file_read";

export type RunToolOutputLimits = {
  /** Decided once per run, on the first tool call that needs it. */
  resolve: () => Promise<ToolOutputLimits>;
  /** Call for a result over the current limit: only those differ by variant. */
  recordLargeOutput: (surface: LargeOutputSurface) => void;
};

/**
 * Staged increase of the terminal and file-read limits. A missing, slow or
 * failed decision keeps the current limits and is never counted as exposed.
 */
export function createRunToolOutputLimits({
  userId,
  chatId,
  triggerRunId,
  subscription,
  signal,
}: {
  userId: string;
  chatId: string;
  triggerRunId?: string;
  subscription?: string;
  signal?: AbortSignal;
}): RunToolOutputLimits {
  let decision: Promise<boolean | null> | undefined;
  let assigned: boolean | null = null;
  const exposed = new Set<LargeOutputSurface>();
  return {
    async resolve() {
      decision ??= resolveAgentRunFlag({
        signal: signal ?? new AbortController().signal,
        loadDecision: () =>
          getPostHogBooleanFlagDecisionForUser(
            AGENT_OUTPUT_LIMITS_FLAG,
            userId,
            undefined,
            { sendFeatureFlagEvents: false },
          ),
      });
      assigned = await decision;
      return assigned === true
        ? LARGER_TOOL_OUTPUT_LIMITS
        : CURRENT_TOOL_OUTPUT_LIMITS;
    },
    recordLargeOutput(surface) {
      if (assigned === null || exposed.has(surface)) return;
      exposed.add(surface);
      phLogger.event("agent_output_limits_exposed", {
        userId,
        chat_id: chatId,
        trigger_run_id: triggerRunId,
        subscription_tier: subscription,
        surface,
        variant: assigned ? "larger" : "current",
        [`$feature/${AGENT_OUTPUT_LIMITS_FLAG}`]: assigned,
        $process_person_profile: false,
      });
    },
  };
}
