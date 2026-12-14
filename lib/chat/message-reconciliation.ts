import type { ChatMessage } from "@/types";

type ReconciledMessage = Pick<
  ChatMessage,
  "id" | "role" | "parts" | "metadata"
>;

const LOOP_CHECKPOINT_PART = "data-agent-loop-checkpoint";

export const markLoopRecoveryCheckpoint = <
  T extends Pick<ChatMessage, "parts">,
>(
  message: T,
  continuationMessageId: string,
): T => ({
  ...message,
  parts: [
    ...message.parts.filter((part) => part.type !== LOOP_CHECKPOINT_PART),
    { type: LOOP_CHECKPOINT_PART, data: { continuationMessageId } },
  ],
});

const haveSameJsonValue = (current: unknown, next: unknown): boolean => {
  if (Object.is(current, next)) return true;
  if (
    current === null ||
    next === null ||
    typeof current !== "object" ||
    typeof next !== "object"
  ) {
    return false;
  }

  const currentIsArray = Array.isArray(current);
  const nextIsArray = Array.isArray(next);
  if (currentIsArray !== nextIsArray) return false;

  if (currentIsArray && nextIsArray) {
    if (current.length !== next.length) return false;
    return current.every((value, index) =>
      haveSameJsonValue(value, next[index]),
    );
  }

  const currentRecord = current as Record<string, unknown>;
  const nextRecord = next as Record<string, unknown>;
  const currentKeys = Object.keys(currentRecord).filter(
    (key) => currentRecord[key] !== undefined,
  );
  const nextKeys = Object.keys(nextRecord).filter(
    (key) => nextRecord[key] !== undefined,
  );

  if (currentKeys.length !== nextKeys.length) return false;

  return currentKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(nextRecord, key) &&
      haveSameJsonValue(currentRecord[key], nextRecord[key]),
  );
};

/** The SDK retains parts when a second start changes the response message ID. */
export const normalizeStreamedRecoveryMessages = <T extends ReconciledMessage>(
  messages: readonly T[],
  activeContinuation?: { stoppedRunId: string; continuedRunId?: string },
): T[] => {
  const sources = new Map<string, T>();
  return messages.map((message) => {
    if (message.role !== "assistant") {
      sources.clear();
      return message;
    }
    // Convex history sync pauses while streaming. Bridge the interval before
    // it can apply the same link from the saved history.
    if (
      activeContinuation?.continuedRunId &&
      (message.metadata?.triggerRunId ?? message.id) ===
        activeContinuation.stoppedRunId &&
      !message.metadata?.localContinuationRunId
    ) {
      message = {
        ...message,
        metadata: {
          ...message.metadata,
          localContinuationRunId: activeContinuation.continuedRunId,
        },
      };
    }
    const sourceId = message.metadata?.recoverySourceMessageId;
    const source =
      typeof sourceId === "string" ? sources.get(sourceId) : undefined;
    // Keep the raw source for chained replacements, whose SDK prefix includes
    // all earlier attempts. Never remove an unproven or changed prefix.
    sources.set(message.id, message);
    if (
      !source ||
      source.id === message.id ||
      source.parts.length === 0 ||
      message.parts.length < source.parts.length ||
      !source.parts.every((part, index) =>
        haveSameJsonValue(part, message.parts[index]),
      )
    )
      return message;
    return { ...message, parts: message.parts.slice(source.parts.length) };
  });
};

const isToolPart = (part: ChatMessage["parts"][number]): boolean =>
  part.type.startsWith("tool-") || part.type === "dynamic-tool";

const loopCheckpointTarget = (
  message: ReconciledMessage,
): string | undefined => {
  const checkpoints = message.parts.filter(
    (part) => part.type === LOOP_CHECKPOINT_PART,
  );
  if (checkpoints.length !== 1) return;
  const data = (checkpoints[0] as { data?: unknown }).data;
  if (!data || typeof data !== "object" || !("continuationMessageId" in data))
    return;
  return typeof data.continuationMessageId === "string"
    ? data.continuationMessageId
    : undefined;
};

const partStateProgress: Record<string, number> = {
  streaming: 0,
  done: 1,
  "input-streaming": 0,
  "input-available": 1,
  "approval-requested": 2,
  "approval-responded": 3,
  "output-available": 4,
  "output-error": 4,
  "output-denied": 4,
};

const isPersistedPartAtLeastAsComplete = (
  current: ChatMessage["parts"][number],
  persisted: ChatMessage["parts"][number],
): boolean => {
  const currentPart = current as Record<string, unknown>;
  const persistedPart = persisted as Record<string, unknown>;

  if (currentPart.type !== persistedPart.type) return false;
  if (
    typeof currentPart.toolCallId === "string" &&
    currentPart.toolCallId !== persistedPart.toolCallId
  ) {
    return false;
  }

  for (const field of ["text", "delta"] as const) {
    const currentText = currentPart[field];
    if (typeof currentText !== "string") continue;
    const persistedText = persistedPart[field];
    if (
      typeof persistedText !== "string" ||
      !persistedText.startsWith(currentText)
    ) {
      return false;
    }
  }

  const currentState = currentPart.state;
  if (typeof currentState === "string") {
    const persistedState = persistedPart.state;
    if (typeof persistedState !== "string") return false;

    const currentProgress = partStateProgress[currentState];
    const persistedProgress = partStateProgress[persistedState];
    if (
      currentProgress === undefined || persistedProgress === undefined
        ? currentState !== persistedState
        : persistedProgress < currentProgress
    ) {
      return false;
    }
  }

  if (
    Object.prototype.hasOwnProperty.call(currentPart, "output") &&
    !Object.prototype.hasOwnProperty.call(persistedPart, "output")
  ) {
    return false;
  }

  return true;
};

export const areMessagesEquivalentForConvexSync = (
  current: readonly ReconciledMessage[],
  next: readonly ReconciledMessage[],
): boolean =>
  current.length === next.length &&
  current.every(
    (message, index) =>
      message.id === next[index].id &&
      message.role === next[index].role &&
      haveSameJsonValue(message.metadata?.goal, next[index].metadata?.goal) &&
      message.metadata?.localContinuationRunId ===
        next[index].metadata?.localContinuationRunId &&
      message.metadata?.triggerRunId === next[index].metadata?.triggerRunId &&
      // The saved Stop marker can arrive without any part changing.
      (message.metadata?.userStopped === true) ===
        (next[index].metadata?.userStopped === true) &&
      haveSameJsonValue(message.parts, next[index].parts),
  );

export const arePersistedMessagesAtLeastAsComplete = (
  current: readonly ReconciledMessage[],
  persisted: readonly ReconciledMessage[],
): boolean => {
  const normalizedCurrent = normalizeStreamedRecoveryMessages(current);
  const persistedById = new Map(
    persisted.map((message) => [message.id, message]),
  );

  return normalizedCurrent.every((message, messageIndex) => {
    const persistedMessage = persistedById.get(message.id);
    if (!persistedMessage || persistedMessage.role !== message.role) {
      return false;
    }
    const target = loopCheckpointTarget(persistedMessage);
    const continuationIndex = target
      ? normalizedCurrent.findIndex(
          (candidate, index) =>
            index > messageIndex &&
            candidate.id === target &&
            candidate.role === "assistant" &&
            candidate.metadata?.recoverySourceMessageId === message.id,
        )
      : -1;
    if (
      message.role === "assistant" &&
      continuationIndex > messageIndex &&
      normalizedCurrent
        .slice(messageIndex + 1, continuationIndex)
        .every((candidate) => candidate.role === "assistant")
    ) {
      // Only a persisted loop checkpoint linked to this replacement may discard
      // runaway prose/reasoning. Every local tool still needs persisted progress.
      const currentTools = message.parts.filter(isToolPart);
      const persistedTools = persistedMessage.parts.filter(isToolPart);
      return (
        currentTools.length > 0 &&
        persistedTools.length >= currentTools.length &&
        currentTools.every((part, index) =>
          isPersistedPartAtLeastAsComplete(part, persistedTools[index]),
        )
      );
    }
    if (persistedMessage.parts.length < message.parts.length) return false;

    return message.parts.every((part, index) =>
      isPersistedPartAtLeastAsComplete(part, persistedMessage.parts[index]),
    );
  });
};

// Preserve local content when an older persisted part is less complete, while
// allowing independent saved goal messages, receipts and Stop markers to
// become visible.
export function mergePersistedGoalMessages<T extends ReconciledMessage>(
  current: readonly T[],
  persisted: readonly T[],
): T[] {
  if (arePersistedMessagesAtLeastAsComplete(current, persisted))
    return [...persisted];
  const savedById = new Map(persisted.map((message) => [message.id, message]));
  const currentIds = new Set(current.map((message) => message.id));
  const beforeShared = new Map<string, T[]>();
  let pending: T[] = [];
  for (const saved of persisted) {
    if (currentIds.has(saved.id)) {
      beforeShared.set(saved.id, pending);
      pending = [];
    } else {
      pending.push(saved);
    }
  }
  return [
    ...current.flatMap((message) => {
      const saved = savedById.get(message.id);
      const savedGoal = saved?.role === message.role && saved.metadata?.goal;
      const savedStop =
        saved?.role === message.role && saved.metadata?.userStopped === true;
      const merged =
        savedGoal || savedStop
          ? {
              ...message,
              metadata: {
                ...message.metadata,
                ...(savedGoal ? { goal: savedGoal } : {}),
                ...(savedStop ? { userStopped: true } : {}),
              },
            }
          : message;
      return [...(beforeShared.get(message.id) ?? []), merged];
    }),
    ...pending,
  ];
}
