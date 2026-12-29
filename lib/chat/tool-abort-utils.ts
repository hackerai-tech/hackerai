import { LOCAL_CONNECTION_LOST_FINISH_REASON } from "./local-connection-stop";

export const ABORTED_TOOL_ERROR_TEXT =
  "Stopped by user before the tool completed.";

export const OUTPUT_LIMIT_TOOL_ERROR_TEXT =
  "The response reached its output limit before the tool completed.";

export const INTERRUPTED_TOOL_ERROR_TEXT =
  "Execution was interrupted before a final tool result was recorded. The action may have taken effect; inspect its result before repeating it.";

export const LOCAL_CONNECTION_LOST_TOOL_ERROR_TEXT =
  "Stopped after the local connection was lost. The command outcome is unknown; inspect its state before retrying.";

export const APPROVAL_EXPIRED_TOOL_ERROR_TEXT =
  "This approval request expired before a response arrived. The operation was not run, and this Agent run was stopped. Start a new Agent request to try again.";

export const isApprovalExpiredToolError = (errorText: unknown): boolean =>
  errorText === APPROVAL_EXPIRED_TOOL_ERROR_TEXT;

export const getIncompleteToolErrorText = (
  finishReason: string | undefined,
  userInitiated = false,
): string =>
  finishReason === LOCAL_CONNECTION_LOST_FINISH_REASON
    ? LOCAL_CONNECTION_LOST_TOOL_ERROR_TEXT
    : userInitiated
      ? ABORTED_TOOL_ERROR_TEXT
      : finishReason === "length"
        ? OUTPUT_LIMIT_TOOL_ERROR_TEXT
        : INTERRUPTED_TOOL_ERROR_TEXT;

export const isUserStoppedToolError = (errorText: unknown): boolean =>
  typeof errorText === "string" &&
  /(?:stopped|aborted) by (?:the )?user/i.test(errorText);

/** The run ended before this tool returned, so it may still have taken effect. */
export const isInterruptedToolError = (errorText: unknown): boolean =>
  errorText === INTERRUPTED_TOOL_ERROR_TEXT ||
  errorText === LOCAL_CONNECTION_LOST_TOOL_ERROR_TEXT ||
  errorText === OUTPUT_LIMIT_TOOL_ERROR_TEXT ||
  isUserStoppedToolError(errorText);

export function hasMeaningfulToolInput(input: unknown): boolean {
  if (input == null) return false;
  if (typeof input === "string") return input.trim().length > 0;
  if (typeof input === "number" || typeof input === "boolean") return true;
  if (Array.isArray(input)) return input.some(hasMeaningfulToolInput);
  if (typeof input !== "object") return false;
  return Object.values(input as Record<string, unknown>).some(
    hasMeaningfulToolInput,
  );
}

type MessageLike = {
  id?: string;
  role?: string;
  parts?: unknown[];
};

/**
 * An expired approval stops the run before the refused tool can return its
 * result, so the finished message holds an unfinished call. Without this, the
 * save would report that the action may have taken effect.
 */
export function markExpiredApprovalTools<
  T extends { parts: Array<{ type: string }> },
>(message: T, expiredToolCallIds: ReadonlySet<string>): T {
  if (expiredToolCallIds.size === 0) return message;
  return {
    ...message,
    parts: message.parts.map((part) => {
      const { toolCallId, state } = part as {
        toolCallId?: string;
        state?: string;
      };
      return toolCallId &&
        expiredToolCallIds.has(toolCallId) &&
        state !== "output-available"
        ? {
            ...part,
            state: "output-error",
            errorText: APPROVAL_EXPIRED_TOOL_ERROR_TEXT,
          }
        : part;
    }),
  };
}

export function summarizeIncompleteToolParts(messages: MessageLike[]) {
  const summaries: Array<{
    message_id?: string;
    tool_type?: string;
    tool_call_id?: string;
    state?: string;
    has_input: boolean;
    has_meaningful_input: boolean;
    input_keys: string[];
  }> = [];

  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.parts)) {
      continue;
    }

    for (const rawPart of message.parts) {
      const part = rawPart as {
        type?: string;
        toolCallId?: string;
        state?: string;
        input?: unknown;
      };
      if (
        !part.type?.startsWith("tool-") ||
        part.state === "output-available" ||
        !part.toolCallId
      ) {
        continue;
      }

      summaries.push({
        message_id: message.id,
        tool_type: part.type,
        tool_call_id: part.toolCallId,
        state: part.state,
        has_input: part.input != null,
        has_meaningful_input: hasMeaningfulToolInput(part.input),
        input_keys:
          part.input &&
          typeof part.input === "object" &&
          !Array.isArray(part.input)
            ? Object.keys(part.input as Record<string, unknown>).sort()
            : [],
      });
    }
  }

  return summaries;
}
