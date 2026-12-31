import type { UIMessage } from "ai";
import type { Id } from "@/convex/_generated/dataModel";
import { safeCountTokens, truncateContent } from "@/lib/token-utils";
import { CONTEXT_USAGE_PART_TYPE } from "@/lib/chat/context-pressure";
import { isAgentSteerPart } from "@/lib/chat/agent-steer";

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

type RetainedTailInternalMetadata = {
  hackeraiRetainedTailProjection?: boolean;
  hackeraiOriginalPartIndices?: number[];
};

const getOriginalPartIndices = (message: UIMessage): number[] | undefined => {
  const indices = (message.metadata as RetainedTailInternalMetadata | undefined)
    ?.hackeraiOriginalPartIndices;
  return Array.isArray(indices) && indices.length === message.parts.length
    ? indices
    : undefined;
};

const withOriginalPartIndices = (
  message: UIMessage,
  originalPartIndices: number[],
): UIMessage => ({
  ...message,
  metadata: {
    ...(message.metadata as Record<string, unknown> | undefined),
    hackeraiOriginalPartIndices: originalPartIndices,
  },
});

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
  (message.metadata as RetainedTailInternalMetadata | undefined)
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
  originalStartPartIndex: number;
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
  if (isAgentSteerPart(part)) return true;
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
  let originalStartPartIndex = 0;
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
    const sourceOriginalIndices = getOriginalPartIndices(message);
    const originalIndexOf = (partIndex: number): number =>
      sourceOriginalIndices ? sourceOriginalIndices[partIndex] : partIndex;

    // Single backward pass: avoids Pass-1 JSON.stringify + BPE tokenization
    // of older dropped parts and avoids re-tokenizing kept tail parts.
    const reversedKept: UIMessage["parts"] = [];
    const reversedOriginalIndices: number[] = [];
    // Buffer step-start markers and emit one only when an older useful part is
    // retained before it, preserving internal step boundaries without leaking
    // leading or trailing markers.
    let pendingStepStart: {
      part: UIMessage["parts"][number];
      originalIndex: number;
    } | null = null;
    let keptUsefulCount = 0;
    let keptTokens = 0;
    let partialStartPartIndex: number | null = null;
    let isPartial = false;

    const pushKeptPart = (
      keptPart: UIMessage["parts"][number],
      partIndex: number,
    ) => {
      if (pendingStepStart) {
        reversedKept.push(pendingStepStart.part);
        reversedOriginalIndices.push(pendingStepStart.originalIndex);
        pendingStepStart = null;
      }
      reversedKept.push(keptPart);
      reversedOriginalIndices.push(originalIndexOf(partIndex));
      keptUsefulCount++;
      partialStartPartIndex = partIndex;
    };

    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex--) {
      const part = parts[partIndex];
      // Startup and summary tail projections must not combine sequential tool
      // steps into a single parallel batch. A leading boundary is optional to
      // the SDK, but internal boundaries between retained parts must survive.
      if (preserveStepStarts && part?.type === "step-start") {
        if (reversedKept.length > 0 && pendingStepStart === null) {
          pendingStepStart = {
            part,
            originalIndex: originalIndexOf(partIndex),
          };
        }
        continue;
      }
      if (!isUsefulTailPart(part)) continue;

      if (remaining <= 0) {
        if (isKnownZeroTokenPart(part, fileTokens)) {
          pushKeptPart(part, partIndex);
          continue;
        }
        isPartial = true;
        break;
      }

      const partTokens = estimatePartTokens(part, fileTokens);
      if (partTokens <= remaining) {
        pushKeptPart(part, partIndex);
        keptTokens += partTokens;
        remaining -= partTokens;
        continue;
      }

      isPartial = true;
      const projected = projectOverflowPartToBudget(
        part,
        remaining,
        fileTokens,
      );
      if (projected) {
        pushKeptPart(projected.part, partIndex);
        keptTokens += projected.tokens;
        projectedPartCount++;
        remaining -= projected.tokens;
        continue;
      }
      break;
    }

    if (!isPartial) {
      if (reversedKept.length === 0) {
        continue;
      }
      const wholeParts = reversedKept.reverse();
      const wholeOriginalIndices = reversedOriginalIndices.reverse();
      const projectedWhole =
        sourceOriginalIndices !== undefined
          ? withOriginalPartIndices(
              { ...message, parts: wholeParts },
              wholeOriginalIndices,
            )
          : { ...message, parts: wholeParts };
      reversedTail.push(projectedWhole);
      retainedTokens += keptTokens;
      retainedPartCount += keptUsefulCount;
      startMessageIndex = messageIndex;
      startPartIndex = 0;
      originalStartPartIndex =
        sourceOriginalIndices !== undefined ? wholeOriginalIndices[0] : 0;
      continue;
    }

    if (reversedKept.length > 0 && partialStartPartIndex !== null) {
      const partialParts = reversedKept.reverse();
      const partialOriginalIndices = reversedOriginalIndices.reverse();
      const projectedPartial =
        sourceOriginalIndices !== undefined
          ? withOriginalPartIndices(
              { ...message, parts: partialParts },
              partialOriginalIndices,
            )
          : { ...message, parts: partialParts };
      reversedTail.push(markRetainedTailProjection(projectedPartial));
      retainedTokens += keptTokens;
      retainedPartCount += keptUsefulCount;
      startMessageIndex = messageIndex;
      startPartIndex = partialStartPartIndex;
      originalStartPartIndex = originalIndexOf(partialStartPartIndex);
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
    originalStartPartIndex,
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
    start_part_index: tail.originalStartPartIndex,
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
    preserveStepStarts = true,
  }: {
    budgetTokens: number;
    fileTokens?: FileTokens;
    preserveStepStarts?: boolean;
  },
): RetainedTailSelection => {
  const tail = projectNewestTail(
    messages,
    budgetTokens,
    fileTokens,
    preserveStepStarts,
  );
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
    preserveStepStarts = true,
  }: {
    budgetTokens?: number;
    fileTokens?: FileTokens;
    preserveStepStarts?: boolean;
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
  const firstSourceIndices = getOriginalPartIndices(firstMessage);
  const slicedParts = firstMessage.parts.slice(startPartIndex);
  const slicedOriginalIndices = slicedParts.map((_, offset) =>
    firstSourceIndices
      ? firstSourceIndices[startPartIndex + offset]
      : startPartIndex + offset,
  );
  const retainedFirstMessage = withOriginalPartIndices(
    {
      ...firstMessage,
      parts: slicedParts,
    },
    slicedOriginalIndices,
  );
  const candidates = [
    startPartIndex > 0
      ? markRetainedTailProjection(retainedFirstMessage)
      : retainedFirstMessage,
    ...messages.slice(startIndex + 1),
  ].filter((message) => message.parts.length > 0);

  return projectMessagesToTokenBudget(candidates, {
    budgetTokens,
    fileTokens,
    preserveStepStarts,
  });
};
