import { assertUserCanAccessChatHistory } from "@/lib/suspensions";
import { streams } from "@trigger.dev/sdk";
import {
  createUIMessageStream,
  uiMessageChunkSchema,
  UIMessageStreamError,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { saveMessage } from "@/lib/db/actions";
import { hasVisibleAssistantContent } from "@/lib/chat/abort-persistence";
import { CLIENT_SAVED_FINISH_REASON } from "@/lib/chat/stop-conditions";
import { AgentCrashRecoveryReplayLimitError } from "./agent-crash-recovery-error";

// Failure-only replay budgets, shared by the entire run, not by each message.
// Exceeding them leaves the run attached for recovery/investigation. The byte
// and chunk limits are deterministic for an immutable crashed stream, not a
// retryable poll.
const MAX_REPLAY_BYTES = 8 * 1024 * 1024;
const MAX_REPLAY_RECORDS = 100_000;
const MAX_REPLAY_CHUNKS = 4096;
const MAX_REPLAY_MESSAGES = 16;
const REPLAY_TIMEOUT_MS = 15_000;

// Scan only on overflow, after coalescing and before inserting the crossing
// chunk. Read at most MAX_REPLAY_CHUNKS tags across the entire retained prefix.
function describeReplayPrefix(groups: UIMessageChunk[][]) {
  let tools = 0;
  let toolInputDeltas = 0;
  let stepBoundaries = 0;
  let contentDeltas = 0;
  for (const group of groups) {
    for (const { type } of group) {
      if (type.startsWith("tool-")) {
        tools++;
        if (type === "tool-input-delta") toolInputDeltas++;
      } else if (type === "start-step" || type === "finish-step")
        stepBoundaries++;
      else if (type === "text-delta" || type === "reasoning-delta")
        contentDeltas++;
    }
  }
  return {
    replay_accepted_tool_chunks_v1: tools,
    replay_accepted_tool_input_deltas_v1: toolInputDeltas,
    replay_accepted_step_boundaries_v1: stepBoundaries,
    replay_accepted_content_deltas_v1: contentDeltas,
  };
}

/** The reducer did not prove that it consumed this exact message to its end. */
class IncompleteReconstructionError extends Error {}

// readUIMessageStream publishes a snapshot after every chunk except these.
// Reconstruction must persist exactly that last published snapshot.
const isUnpublishedChunk = (chunk: UIMessageChunk) =>
  chunk.type === "start-step" ||
  chunk.type === "finish-step" ||
  chunk.type === "abort" ||
  ((chunk.type === "finish" || chunk.type === "message-metadata") &&
    chunk.messageMetadata == null);

/**
 * Reduce one complete, already bounded message group with the SDK's own UI
 * message reducer. readUIMessageStream structured-clones the message's
 * non-text parts after every chunk, which is quadratic for tool-heavy turns
 * even though recovery needs only the final message. createUIMessageStream
 * runs the same reducer with no-op snapshot writes and reports its outcome.
 *
 * Success requires a positive EOF after every input chunk was reduced, one
 * finish callback with a non-failed outcome, and no SDK error callback.
 * Cancellation, deadline expiry and reducer errors never produce a message.
 */
async function reduceMessageGroup(
  group: UIMessageChunk[],
  signal: AbortSignal,
  assertWithinBudget: () => void,
): Promise<UIMessage> {
  const first = group[0];
  const messageId = first?.type === "start" ? first.messageId : undefined;
  if (!messageId) throw new IncompleteReconstructionError();
  let finishCount = 0;
  let sdkErrorCount = 0;
  let finished: { outcome: string; message: UIMessage } | undefined;
  const reader = createUIMessageStream<UIMessage>({
    execute: ({ writer }) => {
      for (const chunk of group) writer.write(chunk);
    },
    // Defense in depth: replay never contains error chunks or merged streams,
    // so any SDK-reported error makes the reconstruction unusable.
    onError: () => {
      sdkErrorCount++;
      return "";
    },
    onFinish: ({ outcome, responseMessage }) => {
      finishCount++;
      finished = { outcome: outcome.status, message: responseMessage };
    },
  }).getReader();
  let eof = false;
  let canceled = false;
  const cancel = () => {
    if (eof || canceled) return;
    // A canceled reducer still reports a finish; never accept that as EOF.
    canceled = true;
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  let reduced = 0;
  let unpublishedStepStarts = 0;
  try {
    for (;;) {
      const next = await reader.read();
      // Checked after every reduced chunk, and before accepting EOF.
      assertWithinBudget();
      if (canceled) throw new IncompleteReconstructionError();
      if (next.done) {
        eof = true;
        break;
      }
      if (++reduced > group.length) throw new IncompleteReconstructionError();
      if (next.value.type === "start-step") unpublishedStepStarts++;
      else if (!isUnpublishedChunk(next.value)) unpublishedStepStarts = 0;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
  if (
    reduced !== group.length ||
    finishCount !== 1 ||
    sdkErrorCount !== 0 ||
    !finished ||
    (finished.outcome !== "unknown" && finished.outcome !== "aborted") ||
    finished.message.id !== messageId
  )
    throw new IncompleteReconstructionError();
  // One detached copy of the final state, as the last published snapshot was.
  const message = structuredClone(finished.message);
  // start-step mutates state without publishing; drop only that unpublished
  // tail so persisted parts match the last snapshot exactly.
  if (unpublishedStepStarts > 0) {
    const tail = message.parts.splice(-unpublishedStepStarts);
    if (tail.length !== unpublishedStepStarts)
      throw new IncompleteReconstructionError();
    if (tail.some((part) => part.type !== "step-start"))
      throw new IncompleteReconstructionError();
  }
  assertWithinBudget();
  return message;
}

export async function recoverCrashedAgentRun({
  chatId,
  userId,
  runId,
  metadata,
}: {
  chatId: string;
  userId: string;
  runId: string;
  metadata: unknown;
}): Promise<"recovered" | "stale"> {
  if (
    !metadata ||
    typeof metadata !== "object" ||
    (metadata as Record<string, unknown>).chatId !== chatId ||
    (metadata as Record<string, unknown>).userId !== userId
  ) {
    throw new Error("Agent crash recovery run ownership mismatch");
  }
  const startedAt = Date.now();
  const deadline = startedAt + REPLAY_TIMEOUT_MS;
  const assertWithinBudget = () => {
    if (controller.signal.aborted || Date.now() >= deadline)
      throw new Error("Agent crash recovery timed out");
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPLAY_TIMEOUT_MS);
  try {
    // The existing access gate checks cancellation around its shared read.
    // Bound our await too, so a stalled read cannot start recovery after expiry.
    let rejectGate!: (error: Error) => void;
    const canceledGate = new Promise<never>((_resolve, reject) => {
      rejectGate = reject;
    });
    const onGateAbort = () =>
      rejectGate(new Error("Agent crash recovery timed out"));
    controller.signal.addEventListener("abort", onGateAbort, { once: true });
    try {
      await Promise.race([
        assertUserCanAccessChatHistory(userId, {
          retryNetworkFailure: true,
          signal: controller.signal,
        }),
        canceledGate,
      ]);
    } finally {
      controller.signal.removeEventListener("abort", onGateAbort);
    }
    assertWithinBudget();
    const retained = await streams.read<unknown>(runId, "ui", {
      signal: controller.signal,
      // A crashed producer cannot append more data. Drain retained history;
      // Trigger/S2 closes after one second waiting at its current tail. The
      // independent deadline below must never be accepted as a successful EOF.
      timeoutInSeconds: 1,
    });
    const groups: UIMessageChunk[][] = [];
    let bytes = 0,
      discardedBytes = 0,
      records = 0,
      chunkCount = 0;
    // Buffer only a bounded, complete replay before any writes. In particular,
    // never persist an apparently final prefix after a transport error/timeout.
    for await (const raw of retained) {
      assertWithinBudget();
      if (++records > MAX_REPLAY_RECORDS)
        throw new Error("Agent crash recovery record budget exceeded");
      // The SDK exposes empty S2 control records as undefined.
      if (raw === undefined) continue;
      const recordBytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
      bytes += recordBytes;
      if (bytes > MAX_REPLAY_BYTES) {
        // The crossing record is unvalidated: report only its bounded size.
        throw new AgentCrashRecoveryReplayLimitError({
          replay_limit_diagnostic_version: 1,
          replay_prefix_bytes: bytes - recordBytes,
          replay_discarded_prefix_bytes: discardedBytes,
          replay_prefix_record_count: records - 1,
          replay_crossing_record_bytes: Math.min(
            recordBytes,
            MAX_REPLAY_BYTES + 1,
          ),
        });
      }
      const validated = await uiMessageChunkSchema().validate!(raw);
      if (!validated.success)
        throw new Error("Agent crash recovery invalid stream chunk");
      const chunk = validated.value;
      // UI control events are not conversation history. Provider retries may
      // also leave an error marker before a later assistant message.
      if (chunk.type.startsWith("data-") || chunk.type === "error") {
        discardedBytes += recordBytes;
        continue;
      }
      if (chunk.type === "start") {
        if (!chunk.messageId || groups.length >= MAX_REPLAY_MESSAGES)
          throw new Error("Agent crash recovery message boundary invalid");
        groups.push([]);
      }
      const group = groups.at(-1);
      if (!group)
        throw new Error("Agent crash recovery missing message boundary");
      const previous = group.at(-1);
      // Token deltas must not cause the SDK to clone the whole message once per
      // token. Coalesce adjacent deltas before reconstructing the UI snapshot.
      if (
        previous?.type === "text-delta" &&
        chunk.type === "text-delta" &&
        previous.id === chunk.id
      )
        previous.delta += chunk.delta;
      else if (
        previous?.type === "reasoning-delta" &&
        chunk.type === "reasoning-delta" &&
        previous.id === chunk.id
      )
        previous.delta += chunk.delta;
      else if (
        previous?.type === "tool-input-delta" &&
        chunk.type === "tool-input-delta" &&
        previous.toolCallId === chunk.toolCallId
      )
        previous.inputTextDelta += chunk.inputTextDelta;
      else {
        if (++chunkCount > MAX_REPLAY_CHUNKS)
          throw new AgentCrashRecoveryReplayLimitError({
            replay_limit_diagnostic_version: 1,
            replay_accepted_chunk_count: chunkCount - 1,
            ...describeReplayPrefix(groups),
            replay_record_count: records,
            replay_bytes: bytes,
            replay_discarded_prefix_bytes: discardedBytes,
            replay_message_count: groups.length,
          });
        group.push(chunk);
      }
    }
    assertWithinBudget();
    const recovered: UIMessage[] = [];
    for (const group of groups) {
      let latest: UIMessage;
      try {
        // An OOM need not emit a finish chunk. The SDK reducer can reconstruct
        // that interrupted message without calling a model or executing tools.
        latest = await reduceMessageGroup(
          group,
          controller.signal,
          assertWithinBudget,
        );
      } catch (error) {
        try {
          const expired = controller.signal.aborted || Date.now() >= deadline;
          const invalidState = UIMessageStreamError.isInstance(error);
          const chunkType = invalidState ? error.chunkType : null;
          // SDK error messages and chunk IDs may contain private tool material.
          // Keep only SDK-owned chunk categories and already bounded counters.
          const knownChunkType =
            chunkType !== null &&
            [
              "text-delta",
              "text-end",
              "reasoning-delta",
              "reasoning-end",
              "tool-input-delta",
              "tool-invocation",
            ].includes(chunkType);
          console.warn(
            JSON.stringify({
              event: "agent_crash_reconstruction_failed",
              service: "hackerai-web",
              chat_id: chatId,
              user_id: userId,
              trigger_run_id: runId,
              reason: expired
                ? "deadline_exceeded"
                : invalidState
                  ? "invalid_stream_state"
                  : error instanceof IncompleteReconstructionError
                    ? "incomplete_reconstruction"
                    : "unknown",
              chunk_type: invalidState
                ? knownChunkType
                  ? chunkType
                  : "other"
                : null,
              record_count: records,
              replay_bytes: bytes,
              coalesced_chunk_count: chunkCount,
              message_count: groups.length,
              elapsed_ms: Date.now() - startedAt,
            }),
          );
        } catch {
          // Diagnostics must not replace the sanitized reconstruction failure.
        }
        // Reducer errors may contain streamed tool inputs or provider material.
        throw new Error("Agent crash recovery message reconstruction failed");
      }
      if (hasVisibleAssistantContent([latest])) recovered.push(latest);
    }
    assertWithinBudget();
    for (const message of recovered) {
      assertWithinBudget();
      const result = await saveMessage({
        chatId,
        userId,
        message,
        mode: "agent",
        triggerRunId: runId,
        expectedActiveTriggerRunId: runId,
        signal: controller.signal,
        finishReason: CLIENT_SAVED_FINISH_REASON,
        wasAborted: true,
      });
      if (result === "stale_run") return "stale";
    }
    assertWithinBudget();
    console.info(
      JSON.stringify({
        event: "agent_crash_progress_recovered",
        service: "hackerai-web",
        chat_id: chatId,
        user_id: userId,
        trigger_run_id: runId,
        message_count: recovered.length,
        record_count: records,
        replay_bytes: bytes,
        elapsed_ms: Date.now() - startedAt,
      }),
    );
    return "recovered";
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
