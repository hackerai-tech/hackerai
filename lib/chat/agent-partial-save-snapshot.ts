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

  // Merge streaming data-terminal chunks into any incomplete terminal tool
  // and remove redundant data-terminal parts and provider metadata
  // (including openrouter.reasoning_details) before uploading a fallback save.
  const normalized =
    normalizeMessages([withoutHeartbeats]).messages[0] ?? withoutHeartbeats;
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
