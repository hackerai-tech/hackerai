import type { ChatMessage } from "@/types";
import { normalizeMessages } from "@/lib/utils/message-processor";
import { stripAgentLongHeartbeatParts } from "./agent-long-heartbeat";
import { hasVisibleAssistantContent } from "./abort-persistence";

export const AGENT_LONG_PARTIAL_SAVE_GRACE_MS = 500;

type AgentLongPartialSaveMessage = {
  id: string;
  role: "assistant";
  parts: ChatMessage["parts"];
  generationStartedAt?: number;
  generationTimeMs?: number;
};

const TERMINAL_TOOL_TYPES = new Set([
  "tool-run_terminal_cmd",
  "tool-interact_terminal_session",
  "tool-shell",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

const hasCapturedTerminalOutput = (output: unknown): boolean => {
  if (typeof output === "string") return output.length > 0;
  if (!isRecord(output)) return false;
  if (typeof output.output === "string" && output.output.length > 0) {
    return true;
  }
  const result = output.result;
  if (!isRecord(result)) return false;
  if (typeof result.output === "string" && result.output.length > 0) {
    return true;
  }
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  return (stdout + stderr).length > 0;
};

/**
 * Backfills streamed `data-terminal` stdout into completed/errored terminal
 * tool parts that have no captured output (e.g. a cloud wait failure returning
 * `output: ""`) before `normalizeMessages` strips the `data-terminal` chunks.
 * Non-empty completed tool outputs remain authoritative and untouched.
 */
const backfillEmptyCompletedTerminalOutputs = (
  message: ChatMessage,
): ChatMessage => {
  if (!message.parts || message.parts.length === 0) return message;

  const terminalDataMap = new Map<string, string>();
  for (const part of message.parts) {
    if (!isRecord(part)) continue;
    const record = part as Record<string, unknown>;
    if (record.type !== "data-terminal") continue;
    const data = record.data;
    if (!isRecord(data) || typeof data.toolCallId !== "string") continue;
    const chunk = typeof data.terminal === "string" ? data.terminal : "";
    if (!chunk) continue;
    terminalDataMap.set(
      data.toolCallId,
      (terminalDataMap.get(data.toolCallId) ?? "") + chunk,
    );
  }
  if (terminalDataMap.size === 0) return message;

  let changed = false;
  const nextParts = message.parts.map((part) => {
    if (!isRecord(part)) return part;
    const record = part as Record<string, unknown>;
    if (
      typeof record.type !== "string" ||
      !TERMINAL_TOOL_TYPES.has(record.type) ||
      typeof record.toolCallId !== "string"
    ) {
      return part;
    }
    if (
      record.state !== "output-available" &&
      record.state !== "output-error"
    ) {
      return part;
    }
    if (hasCapturedTerminalOutput(record.output)) return part;
    const streamedOutput = terminalDataMap.get(record.toolCallId);
    if (!streamedOutput) return part;

    changed = true;
    if (record.type === "tool-shell") {
      return {
        ...record,
        output: {
          ...(isRecord(record.output) ? record.output : {}),
          output: streamedOutput,
        },
      };
    }

    if (isRecord(record.output) && isRecord(record.output.result)) {
      return {
        ...record,
        output: {
          ...record.output,
          result: {
            ...record.output.result,
            output: streamedOutput,
          },
        },
      };
    }

    if (isRecord(record.output) && "output" in record.output) {
      return {
        ...record,
        output: {
          ...record.output,
          output: streamedOutput,
        },
      };
    }

    return {
      ...record,
      output: {
        ...(isRecord(record.output) ? record.output : {}),
        result: {
          output: streamedOutput,
        },
      },
    };
  });

  return changed
    ? { ...message, parts: nextParts as ChatMessage["parts"] }
    : message;
};

const stripProviderMetadataFromParts = (
  parts: ChatMessage["parts"],
): ChatMessage["parts"] => {
  let changed = false;
  const nextParts = parts.map((part) => {
    if (!part || typeof part !== "object") return part;
    const record = part as Record<string, unknown>;
    if (
      !("providerMetadata" in record) &&
      !("callProviderMetadata" in record) &&
      !("resultProviderMetadata" in record)
    ) {
      return part;
    }
    changed = true;
    const {
      providerMetadata: _providerMetadata,
      callProviderMetadata: _callProviderMetadata,
      resultProviderMetadata: _resultProviderMetadata,
      ...rest
    } = record;
    return rest;
  });

  return changed ? (nextParts as ChatMessage["parts"]) : parts;
};

export const hasPersistedAssistantMessageForRun = (
  persistedMessages: ReadonlyArray<{ id: string; role: string }> | undefined,
  runId: string,
): boolean =>
  Boolean(
    persistedMessages?.some(
      (message) => message.role === "assistant" && message.id === runId,
    ),
  );

/**
 * Delays a client fallback partial-save briefly so a normal Convex completion
 * (where active_trigger_run_id clears right alongside the final assistant
 * message) can settle before uploading a redundant snapshot.
 */
export const createGatedAgentPartialSaveWrite = ({
  isPersisted,
  write,
  graceMs = AGENT_LONG_PARTIAL_SAVE_GRACE_MS,
}: {
  isPersisted: () => boolean;
  write: () => Promise<Pick<Response, "ok" | "status">>;
  graceMs?: number;
}): (() => Promise<Pick<Response, "ok" | "status">>) => {
  let waitedGrace = false;
  return async () => {
    if (isPersisted()) {
      return { ok: true, status: 204 };
    }
    if (!waitedGrace && graceMs > 0) {
      waitedGrace = true;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, graceMs);
      });
      if (isPersisted()) {
        return { ok: true, status: 204 };
      }
    }
    return write();
  };
};

export const getLatestAgentLongAssistantMessageForPartialSave = (
  messages: ChatMessage[],
  runId: string,
): AgentLongPartialSaveMessage | undefined => {
  const message = messages.at(-1);
  if (message?.role !== "assistant") return undefined;
  // Agent runs use their run ID as the stable assistant message ID. A new
  // run correlation can arrive while the UI still holds the previous response.
  if (message.id !== runId) return undefined;

  const withoutHeartbeats = stripAgentLongHeartbeatParts(message);
  if (!withoutHeartbeats.parts || withoutHeartbeats.parts.length === 0) {
    return undefined;
  }

  // Preserve streamed data-terminal stdout for completed/errored terminal
  // tools that returned empty output (e.g. cloud wait failure), then merge
  // remaining chunks into incomplete terminal tools and strip data-terminal
  // parts and provider metadata (including openrouter.reasoning_details).
  const withTerminalFallback =
    backfillEmptyCompletedTerminalOutputs(withoutHeartbeats);
  const normalized =
    normalizeMessages([withTerminalFallback]).messages[0] ??
    withTerminalFallback;
  const cleanedParts = stripProviderMetadataFromParts(normalized.parts ?? []);
  if (cleanedParts.length === 0) return undefined;

  const cleanedMessage: ChatMessage =
    cleanedParts === normalized.parts
      ? normalized
      : { ...normalized, parts: cleanedParts };
  if (!hasVisibleAssistantContent([cleanedMessage])) return undefined;

  const metadata = (
    cleanedMessage as ChatMessage & {
      metadata?: {
        generationStartedAt?: unknown;
        generationTimeMs?: unknown;
      };
    }
  ).metadata;

  return {
    id: cleanedMessage.id,
    role: "assistant",
    parts: cleanedMessage.parts,
    generationStartedAt:
      typeof metadata?.generationStartedAt === "number"
        ? metadata.generationStartedAt
        : undefined,
    generationTimeMs:
      typeof metadata?.generationTimeMs === "number"
        ? metadata.generationTimeMs
        : undefined,
  };
};
