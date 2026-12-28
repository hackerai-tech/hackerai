import type { UIMessage } from "ai";
import type { Id } from "@/convex/_generated/dataModel";
import { safeCountTokens, truncateContent } from "@/lib/token-utils";
import { CONTEXT_USAGE_PART_TYPE } from "@/lib/chat/context-pressure";

export const RETAINED_TAIL_STRATEGY = "token_budgeted_tail_v1" as const;
export const RETAINED_TAIL_MIN_TOKENS = 2_000;
export const RETAINED_TAIL_MAX_TOKENS = 8_000;
export const RETAINED_TAIL_BUDGET_PERCENTAGE = 0.25;

export interface RetainedTailMetadata {
  start_message_id: string;
  start_part_index: number;
  budget_tokens: number;
  retained_tokens: number;
  retained_message_count: number;
  retained_part_count: number;
  projected_part_count: number;
  strategy: typeof RETAINED_TAIL_STRATEGY;
}

export interface RetainedTailSelection {
  headMessages: UIMessage[];
  tailMessages: UIMessage[];
  retainedTail?: RetainedTailMetadata;
  cutoffMessageId: string | null;
}

/** Marks in-memory tail projections; this is not persisted summary metadata. */
const markRetainedTailProjection = (message: UIMessage): UIMessage =>
  message.role === "user"
    ? {
        ...message,
        metadata: {
          ...(message.metadata as Record<string, unknown> | undefined),
          hackeraiRetainedTailProjection: true,
        },
      }
    : message;

export const isRetainedTailProjection = (message: UIMessage): boolean =>
  (message.metadata as Record<string, unknown> | undefined)
    ?.hackeraiRetainedTailProjection === true;

type FileTokens = Record<Id<"files">, number>;

type ProjectedPart = {
  part: UIMessage["parts"][number];
  tokens: number;
  projected: boolean;
};

type TailProjection = {
  messages: UIMessage[];
  retainedTokens: number;
  retainedPartCount: number;
  projectedPartCount: number;
  startMessageIndex: number | null;
  startPartIndex: number;
};

const RETAINED_TAIL_OMITTED_PART_TYPES = new Set([
  "step-start",
  "reasoning",
  "redacted-reasoning",
  CONTEXT_USAGE_PART_TYPE,
  "data-summarization",
]);

const stringifyForTokens = (value: unknown): string => {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

const fileTokenCount = (
  part: UIMessage["parts"][number],
  fileTokens: FileTokens,
): number | null => {
  const fileId = (part as { fileId?: Id<"files"> }).fileId;
  if (!fileId) return null;
  return fileTokens[fileId] ?? null;
};

const isUsefulTailPart = (part: UIMessage["parts"][number]): boolean => {
  if (!part || typeof part !== "object") return false;
  const type = (part as { type?: unknown }).type;
  if (typeof type !== "string") return true;
  if (RETAINED_TAIL_OMITTED_PART_TYPES.has(type)) return false;
  if (type.startsWith("data-")) return false;
  return true;
};

const isKnownZeroTokenPart = (
  part: UIMessage["parts"][number],
  fileTokens: FileTokens,
): boolean => {
  if (part.type === "text" && "text" in part) {
    return ((part as { text?: string }).text ?? "") === "";
  }
  if (part.type === "file") {
    return fileTokenCount(part, fileTokens) === 0;
  }
  return false;
};

const estimatePartTokens = (
  part: UIMessage["parts"][number],
  fileTokens: FileTokens,
): number => {
  if (!isUsefulTailPart(part)) return 0;

  if (part.type === "text" && "text" in part) {
    return safeCountTokens((part as { text?: string }).text ?? "");
  }

  if (part.type === "file") {
    return (
      fileTokenCount(part, fileTokens) ??
      safeCountTokens(stringifyForTokens(part))
    );
  }

  return safeCountTokens(stringifyForTokens(part));
};

const projectOverflowPartToBudget = (
  part: UIMessage["parts"][number],
  maxTokens: number,
  fileTokens: FileTokens,
): ProjectedPart | null => {
  if (maxTokens <= 0 || part.type !== "text" || !("text" in part)) {
    return null;
  }

  let projected: UIMessage["parts"][number] = {
    ...part,
    text: truncateContent(
      (part as { text?: string }).text ?? "",
      "\n[Earlier text shortened]\n",
      maxTokens,
    ),
  } as UIMessage["parts"][number];

  let projectedTokens = estimatePartTokens(projected, fileTokens);
  if (projectedTokens > maxTokens) {
    projected = {
      ...projected,
      text: truncateContent(
        (projected as { text?: string }).text ?? "",
        "\n[Earlier text shortened]\n",
        maxTokens,
      ),
    } as UIMessage["parts"][number];
    projectedTokens = estimatePartTokens(projected, fileTokens);
  }

  if (projectedTokens > maxTokens) {
    return null;
  }

  return { part: projected, tokens: projectedTokens, projected: true };
};

const projectNewestTail = (
  messages: UIMessage[],
  budgetTokens: number,
  fileTokens: FileTokens,
  preserveStepStarts = false,
): TailProjection => {
  let remaining = Math.max(0, Math.floor(budgetTokens));
  let retainedTokens = 0;
  let retainedPartCount = 0;
  let projectedPartCount = 0;
  let startMessageIndex: number | null = null;
  let startPartIndex = 0;
  const reversedTail: UIMessage[] = [];

  for (
    let messageIndex = messages.length - 1;
    messageIndex >= 0;
    messageIndex--
  ) {
    if (remaining <= 0) break;

    const message = messages[messageIndex];
    const parts = message.parts;
    if (parts.length === 0) continue;

    // Single backward pass: avoids Pass-1 JSON.stringify + BPE tokenization
    // of older dropped parts and avoids re-tokenizing kept tail parts.
    const reversedKept: UIMessage["parts"] = [];
    const trailingStepStarts: UIMessage["parts"] = [];
    const zeroRemainingStepStarts: UIMessage["parts"] = [];
    let keptUsefulCount = 0;
    let keptTokens = 0;
    let partialStartPartIndex: number | null = null;
    let isPartial = false;

    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex--) {
      const part = parts[partIndex];
      // Startup projection must not combine sequential tool steps into a
      // single parallel batch. A leading boundary is optional to the SDK,
      // but internal boundaries between retained parts must survive.
      if (preserveStepStarts && part?.type === "step-start") {
        if (reversedKept.length === 0) {
          trailingStepStarts.push(part);
        } else if (remaining <= 0) {
          zeroRemainingStepStarts.push(part);
        } else {
          reversedKept.push(part);
          partialStartPartIndex = partIndex;
        }
        continue;
      }
      if (!isUsefulTailPart(part)) continue;

      if (remaining <= 0) {
        if (isKnownZeroTokenPart(part, fileTokens)) {
          if (zeroRemainingStepStarts.length > 0) {
            reversedKept.push(...zeroRemainingStepStarts);
            zeroRemainingStepStarts.length = 0;
          }
          reversedKept.push(part);
          keptUsefulCount++;
          partialStartPartIndex = partIndex;
          continue;
        }
        isPartial = true;
        break;
      }

      const partTokens = estimatePartTokens(part, fileTokens);
      if (partTokens <= remaining) {
        reversedKept.push(part);
        keptUsefulCount++;
        keptTokens += partTokens;
        remaining -= partTokens;
        partialStartPartIndex = partIndex;
        continue;
      }

      isPartial = true;
      const projected = projectOverflowPartToBudget(
        part,
        remaining,
        fileTokens,
      );
      if (projected) {
        reversedKept.push(projected.part);
        keptUsefulCount++;
        keptTokens += projected.tokens;
        projectedPartCount++;
        remaining -= projected.tokens;
        partialStartPartIndex = partIndex;
        continue;
      }
      break;
    }

    if (!isPartial) {
      if (reversedKept.length === 0 && trailingStepStarts.length === 0) {
        continue;
      }
      const wholeParts =
        trailingStepStarts.length === 0 && zeroRemainingStepStarts.length === 0
          ? reversedKept.reverse()
          : [
              ...trailingStepStarts,
              ...reversedKept,
              ...zeroRemainingStepStarts,
            ].reverse();
      reversedTail.push({ ...message, parts: wholeParts });
      retainedTokens += keptTokens;
      retainedPartCount += wholeParts.length;
      startMessageIndex = messageIndex;
      startPartIndex = 0;
      continue;
    }

    if (reversedKept.length > 0 && partialStartPartIndex !== null) {
      reversedTail.push(
        markRetainedTailProjection({
          ...message,
          parts: reversedKept.reverse(),
        }),
      );
      retainedTokens += keptTokens;
      retainedPartCount += keptUsefulCount;
      startMessageIndex = messageIndex;
      startPartIndex = partialStartPartIndex;
    }
    break;
  }

  return {
    messages: reversedTail.reverse(),
    retainedTokens,
    retainedPartCount,
    projectedPartCount,
    startMessageIndex,
    startPartIndex,
  };
};

const buildHeadMessages = (
  messages: UIMessage[],
  startMessageIndex: number,
  startPartIndex: number,
): UIMessage[] => {
  if (startPartIndex <= 0) return messages.slice(0, startMessageIndex);

  const partialHeadParts = messages[startMessageIndex].parts.slice(
    0,
    startPartIndex,
  );
  return [
    ...messages.slice(0, startMessageIndex),
    ...(partialHeadParts.length > 0
      ? [{ ...messages[startMessageIndex], parts: partialHeadParts }]
      : []),
  ];
};

const buildMetadata = (
  tail: TailProjection,
  budgetTokens: number,
  sourceMessages: UIMessage[],
): RetainedTailMetadata | undefined => {
  if (tail.startMessageIndex === null || tail.messages.length === 0)
    return undefined;

  return {
    start_message_id: sourceMessages[tail.startMessageIndex].id,
    start_part_index: tail.startPartIndex,
    budget_tokens: Math.floor(budgetTokens),
    retained_tokens: tail.retainedTokens,
    retained_message_count: tail.messages.length,
    retained_part_count: tail.retainedPartCount,
    projected_part_count: tail.projectedPartCount,
    strategy: RETAINED_TAIL_STRATEGY,
  };
};

export const getRetainedTailBudgetTokens = (thresholdTokens: number): number =>
  Math.min(
    RETAINED_TAIL_MAX_TOKENS,
    Math.max(
      RETAINED_TAIL_MIN_TOKENS,
      Math.floor(
        Math.max(0, thresholdTokens) * RETAINED_TAIL_BUDGET_PERCENTAGE,
      ),
    ),
  );

export const selectRetainedTailForSummarization = (
  messages: UIMessage[],
  {
    budgetTokens,
    fileTokens = {} as FileTokens,
  }: {
    budgetTokens: number;
    fileTokens?: FileTokens;
  },
): RetainedTailSelection => {
  const tail = projectNewestTail(messages, budgetTokens, fileTokens);
  const retainedTail = buildMetadata(tail, budgetTokens, messages);

  if (tail.startMessageIndex === null || !retainedTail) {
    return {
      headMessages: messages,
      tailMessages: [],
      cutoffMessageId: messages.at(-1)?.id ?? null,
    };
  }

  const headMessages = buildHeadMessages(
    messages,
    tail.startMessageIndex,
    tail.startPartIndex,
  );
  const cutoffMessageId =
    headMessages.at(-1)?.id ??
    (tail.projectedPartCount > 0 ? retainedTail.start_message_id : null);

  return {
    headMessages,
    tailMessages: tail.messages,
    retainedTail,
    cutoffMessageId,
  };
};

export const projectMessagesToTokenBudget = (
  messages: UIMessage[],
  {
    budgetTokens,
    fileTokens = {} as FileTokens,
    preserveStepStarts = false,
  }: {
    budgetTokens: number;
    fileTokens?: FileTokens;
    preserveStepStarts?: boolean;
  },
): UIMessage[] =>
  projectNewestTail(messages, budgetTokens, fileTokens, preserveStepStarts)
    .messages;

export const projectRetainedTailFromMessages = (
  messages: UIMessage[],
  retainedTail: RetainedTailMetadata,
  {
    budgetTokens = retainedTail.budget_tokens,
    fileTokens = {} as FileTokens,
  }: {
    budgetTokens?: number;
    fileTokens?: FileTokens;
  } = {},
): UIMessage[] => {
  if (retainedTail.strategy !== RETAINED_TAIL_STRATEGY) return [];

  const startIndex = messages.findIndex(
    (message) => message.id === retainedTail.start_message_id,
  );
  if (startIndex < 0) return [];

  const firstMessage = messages[startIndex];
  const startPartIndex = Math.max(
    0,
    Math.min(retainedTail.start_part_index, firstMessage.parts.length),
  );
  const retainedFirstMessage = {
    ...firstMessage,
    parts: firstMessage.parts.slice(startPartIndex),
  };
  const candidates = [
    startPartIndex > 0
      ? markRetainedTailProjection(retainedFirstMessage)
      : retainedFirstMessage,
    ...messages.slice(startIndex + 1),
  ].filter((message) => message.parts.length > 0);

  return projectMessagesToTokenBudget(candidates, {
    budgetTokens,
    fileTokens,
  });
};
