import type { ModelMessage } from "ai";
import { splitProviderToolCallBatches } from "../provider-tool-call-batches";

/**
 * The OpenAI-compatible adapter serializes inline provider calls but skips
 * their inline results. Move complete pairs into the adjacent tool turn
 * before sanitizing media and estimating the bounded summary. Leave live
 * messages, incomplete pairs and ambiguous histories alone.
 */
export function prepareInferenceSummary(
  messages: ModelMessage[],
): ModelMessage[] {
  const normalized: ModelMessage[] = [];
  for (const [i, message] of messages.entries()) {
    if (
      message.role !== "assistant" ||
      !Array.isArray(message.content) ||
      !message.content.some((part) => part.type === "tool-result")
    ) {
      normalized.push(message);
      continue;
    }
    const calls = message.content.filter((part) => part.type === "tool-call");
    const results = message.content.filter(
      (part) => part.type === "tool-result",
    );
    const providerCalls = new Map(
      calls
        .filter((call) => call.providerExecuted)
        .map((call) => [call.toolCallId, call.toolName]),
    );
    const resultIds = new Set(results.map((result) => result.toolCallId));
    let duplicateResult = false;
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j];
      if (next.role !== "tool") break;
      if (
        next.content.some(
          (part) =>
            part.type === "tool-result" && resultIds.has(part.toolCallId),
        )
      ) {
        duplicateResult = true;
        break;
      }
    }
    if (
      duplicateResult ||
      new Set(calls.map((call) => call.toolCallId)).size !== calls.length ||
      results.length !== resultIds.size ||
      providerCalls.size !== results.length ||
      results.some(
        (result) => providerCalls.get(result.toolCallId) !== result.toolName,
      )
    ) {
      normalized.push(message);
      continue;
    }
    normalized.push(
      {
        ...message,
        content: message.content.filter((part) => part.type !== "tool-result"),
      },
      { role: "tool", content: results },
    );
  }
  return splitProviderToolCallBatches(normalized).messages;
}
