import {
  asSchema,
  convertToModelMessages,
  type ModelMessage,
  type ToolSet,
} from "ai";
import { createPromptSerializationTools } from "@/lib/ai/tools/prompt-serialization";
import { safeCountTokens } from "@/lib/token-utils";
import {
  COMPACTION_ESTIMATE_RECOVERY_RATIO,
  MAX_UNPRODUCTIVE_CONTEXT_COMPACTIONS_PER_STREAM,
  ROLLING_COMPACTION_MAX_SIZE_RATIO,
  SUMMARY_RECENT_MODEL_TAIL_MAX_TOKENS,
} from "./constants";
import {
  getRecentCompleteModelTail,
  estimateSummaryInputTokens,
} from "./helpers";
import type { InRunModelCompactionResult } from "./index";

export type RollingModelContextCheckpoint = {
  /** Latest compacted provider context, excluding later raw SDK responses. */
  baseMessages: ModelMessage[];
  /** Number of raw SDK messages covered by baseMessages. */
  rawMessageCursor: number;
};

/**
 * AI SDK prepareStep overrides apply to one request only. Rebase its cumulative
 * raw history onto our latest compacted checkpoint for every later request.
 */
export const buildRollingModelMessages = (
  rawMessages: ModelMessage[],
  checkpoint?: RollingModelContextCheckpoint,
): ModelMessage[] => {
  if (!checkpoint) return rawMessages;
  const cursor = Math.min(checkpoint.rawMessageCursor, rawMessages.length);
  return [...checkpoint.baseMessages, ...rawMessages.slice(cursor)];
};

const ROLLING_COMPACTION_IMAGE_EQUIVALENT_TOKENS = 1_500;
const ROLLING_COMPACTION_FILE_EQUIVALENT_TOKENS = 4_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isImageMediaType = (value: unknown): boolean =>
  typeof value === "string" && value.toLowerCase().startsWith("image/");

const getPartMediaType = (part: Record<string, unknown>): unknown =>
  part.mediaType ?? part.mimeType ?? part.mime;

const isInlineMediaDataUrl = (value: unknown): boolean =>
  typeof value === "string" &&
  /^data:(?:image\/|application\/pdf[;,])/i.test(value);

const stripInlineMediaValue = (value: unknown): unknown => {
  if (value instanceof URL) {
    return value.toString();
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return "[inline-media]";
  }
  if (typeof value === "string" && value.length > 256) {
    return "[inline-media]";
  }
  if (isInlineMediaDataUrl(value)) {
    return "[inline-media]";
  }
  return value;
};

type CompactionWeightState = {
  imageCount: number;
  fileCount: number;
};

const getMessageContentMediaKind = (
  part: Record<string, unknown>,
): "image" | "file" | null => {
  if (part.type === "image" && "image" in part) return "image";
  if (part.type === "file" && "data" in part) {
    return isImageMediaType(getPartMediaType(part)) ? "image" : "file";
  }
  return null;
};

const getToolContentMediaKind = (
  item: Record<string, unknown>,
): "image" | "file" | null => {
  const type = item.type;
  if (
    (type === "image-url" && "url" in item) ||
    (type === "image-data" && "data" in item)
  ) {
    return "image";
  }
  if (
    (type === "file-url" && "url" in item) ||
    (type === "file-data" && "data" in item) ||
    (type === "media" && "data" in item)
  ) {
    return isImageMediaType(getPartMediaType(item)) ? "image" : "file";
  }
  return null;
};

const sanitizeMediaPart = (
  part: Record<string, unknown>,
  mediaKind: "image" | "file",
  state: CompactionWeightState,
): Record<string, unknown> => {
  if (mediaKind === "image") state.imageCount++;
  else state.fileCount++;

  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(part)) {
    const nextChild =
      key === "data" || key === "image" || key === "url"
        ? stripInlineMediaValue(child)
        : child;
    if (nextChild !== child) changed = true;
    next[key] = nextChild;
  }
  return changed ? next : part;
};

const sanitizeToolResultPart = (
  part: Record<string, unknown>,
  state: CompactionWeightState,
): Record<string, unknown> => {
  const output = part.output;
  if (
    !isRecord(output) ||
    output.type !== "content" ||
    !Array.isArray(output.value)
  ) {
    return part;
  }

  let valueChanged = false;
  const nextValue = output.value.map((item) => {
    if (!isRecord(item)) return item;
    const mediaKind = getToolContentMediaKind(item);
    if (!mediaKind) return item;
    const sanitizedItem = sanitizeMediaPart(item, mediaKind, state);
    if (sanitizedItem !== item) valueChanged = true;
    return sanitizedItem;
  });

  if (!valueChanged) return part;
  return {
    ...part,
    output: { ...output, value: nextValue },
  };
};

const sanitizeMessageForCompactionWeight = (
  message: ModelMessage,
  state: CompactionWeightState,
): ModelMessage => {
  const record = message as unknown as Record<string, unknown>;
  if (!Array.isArray(record.content)) {
    return message;
  }

  let contentChanged = false;
  const nextContent = record.content.map((part) => {
    if (!isRecord(part)) return part;
    const directMediaKind = getMessageContentMediaKind(part);
    if (directMediaKind) {
      const sanitizedPart = sanitizeMediaPart(part, directMediaKind, state);
      if (sanitizedPart !== part) contentChanged = true;
      return sanitizedPart;
    }
    if (part.type === "tool-result") {
      const sanitizedToolResult = sanitizeToolResultPart(part, state);
      if (sanitizedToolResult !== part) contentChanged = true;
      return sanitizedToolResult;
    }
    return part;
  });

  if (!contentChanged) return message;
  return { ...message, content: nextContent } as ModelMessage;
};

const estimateRollingCompactionWeight = (
  messages: ModelMessage[],
): number | undefined => {
  try {
    const state: CompactionWeightState = {
      imageCount: 0,
      fileCount: 0,
    };
    const sanitized = messages.map((message) =>
      sanitizeMessageForCompactionWeight(message, state),
    );
    // Ensure messages are JSON-serializable before trusting the estimate.
    JSON.stringify(sanitized);
    return (
      estimateSummaryInputTokens(sanitized) +
      state.imageCount * ROLLING_COMPACTION_IMAGE_EQUIVALENT_TOKENS +
      state.fileCount * ROLLING_COMPACTION_FILE_EQUIVALENT_TOKENS
    );
  } catch {
    return undefined;
  }
};

export const isRollingCompactionEffective = (
  previousMessages: ModelMessage[],
  compactedMessages: ModelMessage[],
): boolean => {
  const previousWeight = estimateRollingCompactionWeight(previousMessages);
  const compactedWeight = estimateRollingCompactionWeight(compactedMessages);
  if (previousWeight === undefined || compactedWeight === undefined) {
    return true;
  }
  return compactedWeight < previousWeight * ROLLING_COMPACTION_MAX_SIZE_RATIO;
};

/** Tool definitions are sent with every tool-enabled request. Unplannable schemas fail closed. */
export const estimateToolSchemaTokens = async (
  tools: ToolSet,
): Promise<number> => {
  try {
    const schemas = await Promise.all(
      Object.entries(tools).map(async ([name, tool]) => ({
        name,
        description: tool.description,
        schema: await asSchema(tool.inputSchema).jsonSchema,
        providerOptions: tool.providerOptions,
      })),
    );
    return safeCountTokens(JSON.stringify(schemas));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

/**
 * Bounds consecutive compactions whose next provider prompt remains over the
 * threshold. Fixed system/tool overhead can make message-only savings
 * misleading, so a compaction is productive only after the next provider
 * request is measured (or, without usage, estimated) below the threshold.
 */
export class RollingCompactionAttempts {
  attemptCount = 0;
  unproductiveCount = 0;
  /** Set until the next provider step reports whether the compaction helped. */
  pendingVerdict = false;
  /** Complete prepared-request estimate for providers that omit input usage. */
  pendingInputEstimate = 0;
  /** Raw history length at the latest attempt; one attempt per raw cursor. */
  lastRawMessageCount = -1;

  canCompact(): boolean {
    return (
      this.unproductiveCount < MAX_UNPRODUCTIVE_CONTEXT_COMPACTIONS_PER_STREAM
    );
  }

  record(rawMessageCount?: number): void {
    this.attemptCount++;
    this.unproductiveCount++;
    this.pendingVerdict = true;
    this.pendingInputEstimate = 0;
    if (rawMessageCount !== undefined)
      this.lastRawMessageCount = rawMessageCount;
  }

  confirm(inputTokens: number | undefined, thresholdTokens: number): void {
    if (!this.pendingVerdict) return;
    this.pendingVerdict = false;
    const providerTokens =
      typeof inputTokens === "number" &&
      Number.isFinite(inputTokens) &&
      inputTokens > 0
        ? inputTokens
        : undefined;
    const recovered =
      providerTokens !== undefined
        ? providerTokens < thresholdTokens
        : this.pendingInputEstimate > 0 &&
          this.pendingInputEstimate <
            thresholdTokens * COMPACTION_ESTIMATE_RECOVERY_RATIO;
    if (recovered) this.unproductiveCount = 0;
  }
}

/**
 * Builds the next rolling base from an in-run summary: summary, pinned runtime
 * instructions, the newest complete tool-call tail, then continuation messages.
 * Pinned messages are matched by identity and kept verbatim rather than in the tail.
 */
export const buildCompactedRollingBase = async ({
  compaction,
  sourceMessages,
  tools,
  pinnedMessages = [],
  uncoveredMessages = [],
  comparisonMessages = sourceMessages,
  trailingMessages,
}: {
  compaction: Pick<
    InRunModelCompactionResult,
    "summaryMessage" | "userMessageContextTokens" | "runtimeContextTokens"
  >;
  /** The rolling projection that was summarized. */
  sourceMessages: ModelMessage[];
  tools: ToolSet;
  pinnedMessages?: readonly ModelMessage[];
  /** Appended after the summary cut. Preserve these verbatim even when the tail budget is exhausted. */
  uncoveredMessages?: ModelMessage[];
  /** Live pre-compaction request including the uncovered tail. */
  comparisonMessages?: ModelMessage[];
  trailingMessages: ModelMessage[];
}): Promise<{
  baseMessages: ModelMessage[];
  summaryMessageCount: number;
  retainedTail: ModelMessage[];
  effective: boolean;
}> => {
  const summaryMessages = await convertToModelMessages(
    [compaction.summaryMessage],
    { tools: createPromptSerializationTools(tools) },
  );
  const pinned = new Set(pinnedMessages);
  const coveredTail = getRecentCompleteModelTail(
    pinned.size > 0
      ? sourceMessages.filter((message) => !pinned.has(message))
      : sourceMessages,
    Math.max(
      0,
      SUMMARY_RECENT_MODEL_TAIL_MAX_TOKENS -
        (compaction.userMessageContextTokens ?? 0) -
        (compaction.runtimeContextTokens ?? 0) -
        (uncoveredMessages.length
          ? estimateSummaryInputTokens(uncoveredMessages)
          : 0),
    ),
  );
  const retainedTail = [...coveredTail, ...uncoveredMessages];
  const baseMessages: ModelMessage[] = [
    ...summaryMessages,
    ...pinnedMessages,
    ...retainedTail,
    ...trailingMessages,
  ];
  return {
    baseMessages,
    summaryMessageCount: summaryMessages.length,
    retainedTail,
    effective: isRollingCompactionEffective(comparisonMessages, baseMessages),
  };
};
