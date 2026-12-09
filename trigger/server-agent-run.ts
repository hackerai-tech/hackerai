import { tasks } from "@trigger.dev/sdk";
import type { UIMessage } from "ai";
import { AGENT_TRIGGER_TASK_ID } from "@/lib/api/agent-endpoints";
import {
  buildAgentRunDedupeKeyParts,
  buildAgentRunIdempotencyKey,
  getAgentTriggerMachine,
  getAgentTriggerPriority,
} from "@/lib/api/agent-run-start";
import type { AgentLongPayload, agentLongTask } from "./agent-long";

const TRIGGER_ATTEMPTS = 3;

export async function withRetries<T>(start: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await start();
    } catch (error) {
      if (attempt >= TRIGGER_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

/**
 * Starts an unattended Full access Agent run for a user message the server
 * already saved, with the Agent route's placement, tags and dedupe key. The
 * idempotency key makes a retry return the same run, never a second one. The
 * caller attaches the run to the chat with `finalizeStartedAgentRun`.
 */
export async function triggerServerAgentRun({
  payload,
  userMessage,
  triggerRequestedAt,
  metadata,
}: {
  payload: AgentLongPayload;
  userMessage: UIMessage;
  /** Part of the dedupe key: the same value returns the same run. */
  triggerRequestedAt: number;
  metadata: Record<string, string | boolean>;
}) {
  const { userId, chatId, subscription } = payload;
  const tags = [
    `user_${userId}`,
    `chat_${chatId}`,
    ...(subscription !== "free" ? [`sub_${subscription}`] : []),
    "permission_full_access",
  ];
  const priority = getAgentTriggerPriority(subscription);
  const idempotencyKey = await buildAgentRunIdempotencyKey(
    buildAgentRunDedupeKeyParts({
      userId,
      chatId,
      requestMessages: [userMessage],
      triggerRequestedAt,
    }),
  );
  return withRetries(() =>
    tasks.trigger<typeof agentLongTask>(AGENT_TRIGGER_TASK_ID, payload, {
      ...(priority > 0 ? { priority } : {}),
      machine: getAgentTriggerMachine(subscription),
      tags,
      region: payload.triggerRegion,
      idempotencyKey,
      idempotencyKeyTTL: "6h",
      metadata: { status: "queued", chatId, userId, subscription, ...metadata },
    }),
  );
}
