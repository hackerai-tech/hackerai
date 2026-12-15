import type { AssistantModelMessage, ModelMessage, ToolModelMessage } from "ai";

export const MAX_ASSISTANT_TOOL_CALLS = 128;

function scanToolCalls(messages: ModelMessage[]) {
  let interrupted: string | undefined;
  let userBetween = false;
  let maxCalls = 0;
  let unmatchedResults = 0;
  let unmatchedCalls = 0;
  let duplicateCalls = 0;
  let invalidCallNames = 0;
  let invalidResultNames = 0;
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool") {
      if (message.role === "user" && pending.size === 1) {
        interrupted = pending.values().next().value;
      }
      unmatchedCalls += pending.size;
      pending.clear();
    }
    if (!Array.isArray(message.content)) continue;
    let count = 0;
    for (const part of message.content) {
      if (part.type === "tool-call") {
        count++;
        if (typeof part.toolName !== "string" || !part.toolName.trim()) {
          invalidCallNames++;
        }
        if (pending.has(part.toolCallId)) duplicateCalls++;
        pending.add(part.toolCallId);
      } else if (part.type === "tool-result") {
        if (typeof part.toolName !== "string" || !part.toolName.trim()) {
          invalidResultNames++;
        }
        const id = part.toolCallId;
        if (!pending.delete(id)) {
          unmatchedResults++;
          userBetween = !!interrupted && interrupted === id;
        }
      }
    }
    maxCalls = Math.max(maxCalls, count);
  }
  return {
    userBetween,
    counts: {
      max_tool_calls_per_assistant: maxCalls,
      unmatched_tool_call_count: unmatchedCalls + pending.size,
      unmatched_tool_result_count: unmatchedResults,
      duplicate_tool_call_count: duplicateCalls,
      invalid_tool_call_name_count: invalidCallNames,
      invalid_tool_result_name_count: invalidResultNames,
    },
  };
}

/** Never put tool IDs, arguments, results, or user text in logs. */
export function getProviderToolCallDiagnostics(
  messages: ModelMessage[],
  inputs?: { raw: ModelMessage[]; rolling: ModelMessage[] },
) {
  const { counts, userBetween } = scanToolCalls(messages);
  if (
    !inputs ||
    counts.unmatched_tool_call_count !== 1 ||
    counts.unmatched_tool_result_count !== 1 ||
    counts.duplicate_tool_call_count !== 0
  ) {
    return counts;
  }
  // Earlier snapshots show where a mismatch was already visible. They
  // cannot establish that the same ID was unmatched throughout preparation.
  const unmatched = (snapshot: ModelMessage[]) => {
    const { counts: earlier } = scanToolCalls(snapshot);
    return (
      earlier.unmatched_tool_call_count > 0 ||
      earlier.unmatched_tool_result_count > 0
    );
  };
  try {
    return {
      ...counts,
      tool_pairing_input_v1: unmatched(inputs.raw)
        ? "raw_unmatched"
        : unmatched(inputs.rolling)
          ? "rolling_unmatched"
          : "prepared_only",
      tool_pairing_gap_v1: userBetween ? "user_between" : "other",
    } as const;
  } catch {
    // An unreadable earlier snapshot must not affect the prepared request.
    return counts;
  }
}

/**
 * Old stored turns may have lost their step-start boundaries, collapsing a
 * long tool history into one assistant message. Split only complete batches;
 * never drop calls/results or guess how an ambiguous history should be paired.
 * This changes the provider transcript only and never executes a tool.
 */
export function splitProviderToolCallBatches(messages: ModelMessage[]) {
  const result: ModelMessage[] = [];
  let splitCount = 0;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      result.push(message);
      continue;
    }
    const calls = message.content.filter((part) => part.type === "tool-call");
    if (calls.length <= MAX_ASSISTANT_TOOL_CALLS) {
      result.push(message);
      continue;
    }
    const toolMessages: ToolModelMessage[] = [];
    for (let next = index + 1; messages[next]?.role === "tool"; next++) {
      toolMessages.push(messages[next] as ToolModelMessage);
    }
    const ids = new Set(calls.map((call) => call.toolCallId));
    const results = toolMessages.flatMap((tool) => tool.content);
    const resultIds = new Set(
      results.map((part) =>
        part.type === "tool-result" ? part.toolCallId : undefined,
      ),
    );
    if (
      ids.size !== calls.length ||
      results.length !== calls.length ||
      resultIds.size !== calls.length ||
      results.some(
        (part) => part.type !== "tool-result" || !ids.has(part.toolCallId),
      )
    ) {
      result.push(message);
      continue;
    }

    let content: Exclude<AssistantModelMessage["content"], string> = [];
    let batchIds = new Set<string>();
    const flush = () => {
      result.push({ ...message, content });
      for (const tool of toolMessages) {
        const batchResults = tool.content.filter(
          (part) =>
            part.type === "tool-result" && batchIds.has(part.toolCallId),
        );
        if (batchResults.length)
          result.push({ ...tool, content: batchResults });
      }
      content = [];
      batchIds = new Set();
    };
    for (const part of message.content) {
      if (part.type === "tool-call") {
        if (batchIds.size === MAX_ASSISTANT_TOOL_CALLS) flush();
        batchIds.add(part.toolCallId);
      }
      content.push(part);
    }
    flush();
    splitCount++;
    index += toolMessages.length;
  }
  return { messages: splitCount ? result : messages, splitCount };
}
