import { convertToModelMessagesWithSteers } from "@/lib/chat/agent-steer-model-messages";
import {
  countMissingCompactionSections,
  getStructuredCompactionPrompt,
  renderStructuredCompaction,
} from "./structured-summary";
import {
  UIMessage,
  generateText,
  streamText,
  LanguageModel,
  ToolSet,
  ModelMessage,
} from "ai";
import { isInferenceCyberModel } from "@/lib/ai/inference";
import { prepareInferenceSummary } from "./inference-summary";
import { v4 as uuidv4 } from "uuid";
import {
  getMaxTokensForSubscription,
  countMessagesTokens,
  truncateContent,
  truncateContentIfExceeds,
  safeCountTokens,
  utf8ByteLength,
} from "@/lib/token-utils";
import { countTokensOnce } from "@/lib/token-count-cache";
import {
  attachChatSummaryTranscript,
  isRecentMessageSaved,
  saveChatSummary,
} from "@/lib/db/actions";
import { SubscriptionTier, ChatMode, Todo } from "@/types";
import type { Id } from "@/convex/_generated/dataModel";
import { createPromptSerializationTools } from "@/lib/ai/tools/prompt-serialization";

import {
  MESSAGES_TO_KEEP_UNSUMMARIZED,
  SUMMARY_INPUT_MAX_TOKENS,
  SUMMARY_PRIOR_CHECKPOINT_MAX_TOKENS,
  SUMMARY_OVERFLOW_TEXT_PART_MAX_TOKENS,
  SUMMARY_OVERFLOW_TOOL_OUTPUT_MAX_TOKENS,
  SUMMARY_PROMPT_VERSION,
  SUMMARY_RECENT_MODEL_TAIL_MAX_TOKENS,
  SUMMARY_TOOL_OUTPUT_MAX_TOKENS,
  getSummarizationThresholdTokens,
} from "./constants";
import {
  AGENT_SUMMARIZATION_PROMPT,
  ASK_SUMMARIZATION_PROMPT,
  INCREMENTAL_SUMMARIZATION_INSTRUCTIONS,
  isContextSummaryText,
} from "./prompts";
import { buildTodoContext } from "../todo-context";
import type { RetainedTailMetadata } from "./retained-tail";
import {
  InvalidCompactionSummaryError,
  markCompactionStreamError,
} from "./startup-compaction";
import { extractOpenRouterMetadata } from "@/lib/api/openrouter-metadata";
import { getProviderUsageRawModelCost } from "@/lib/provider-usage-cost";
import { isValidTokenCount } from "@/lib/token-usage";

export interface SummarizationUsage {
  inputTokens: number;
  /** Keep missing provider usage distinct from the normalized billing zero. */
  inputTokensReported?: boolean;
  outputTokens: number;
  estimatedCompactedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cost?: number;
  model?: string;
  /** Content-free provider diagnostics for completed and discarded checkpoints. */
  upstreamProvider?: string;
  generationId?: string;
  finishReason?: string;
  reasoningTokens?: number;
}

export interface SummaryPersistenceMetadata {
  reason: "token_threshold" | "provider_input_threshold" | "provider_pressure";
  promptVersion: string;
  model?: string;
  status: "completed";
  transcriptPath?: string;
  retainedTail?: RetainedTailMetadata;
  /** Only for a run's own checkpoint: when the run read the chat. */
  historyReadAt?: number;
}

/** The guard that returned before a durable summary was attempted. */
export type SummarizationSkipReason =
  "no_messages" | "below_threshold" | "no_summarizable_head" | "missing_cutoff";

export interface SummarizationResult {
  /** True only when summary generation was actually attempted. */
  summarizationAttempted: boolean;
  /** Diagnostics only; absent once generation was attempted. */
  summarizationSkipReason?: SummarizationSkipReason;
  needsSummarization: boolean;
  summarizedMessages: UIMessage[];
  cutoffMessageId: string | null;
  summaryText: string | null;
  summarizationUsage?: SummarizationUsage;
}

export const NO_SUMMARIZATION = (
  messages: UIMessage[],
  skipReason?: SummarizationSkipReason,
): SummarizationResult => ({
  summarizationAttempted: false,
  ...(skipReason && { summarizationSkipReason: skipReason }),
  needsSummarization: false,
  summarizedMessages: messages,
  cutoffMessageId: null,
  summaryText: null,
});

export const getSummarizationPrompt = (mode: ChatMode): string =>
  mode === "agent" ? AGENT_SUMMARIZATION_PROMPT : ASK_SUMMARIZATION_PROMPT;

export const resolveSummarizationMaxTokens = (
  subscription: SubscriptionTier,
  maxTokensOverride?: number,
): number => {
  if (
    typeof maxTokensOverride === "number" &&
    Number.isFinite(maxTokensOverride) &&
    maxTokensOverride > 0
  ) {
    return maxTokensOverride;
  }

  return getMaxTokensForSubscription(subscription);
};

export const isAboveTokenThreshold = (
  uiMessages: UIMessage[],
  subscription: SubscriptionTier,
  fileTokens: Record<Id<"files">, number>,
  systemPromptTokens: number = 0,
  providerInputTokens: number = 0,
  maxTokensOverride?: number,
): boolean => {
  const maxTokens = resolveSummarizationMaxTokens(
    subscription,
    maxTokensOverride,
  );
  const threshold = getSummarizationThresholdTokens(maxTokens);

  // If the provider already reported input tokens exceeding the threshold,
  // trust that over our local gpt-tokenizer estimate (which misses tool
  // schemas, formatting overhead, and uses a different tokenizer).
  if (providerInputTokens > threshold) {
    return true;
  }

  const totalTokens =
    countMessagesTokens(uiMessages, fileTokens) + systemPromptTokens;
  return totalTokens > threshold;
};

export const splitMessages = (
  uiMessages: UIMessage[],
): { messagesToSummarize: UIMessage[]; lastMessages: UIMessage[] } => {
  if (MESSAGES_TO_KEEP_UNSUMMARIZED === 0) {
    return { messagesToSummarize: uiMessages, lastMessages: [] };
  }
  return {
    messagesToSummarize: uiMessages.slice(0, -MESSAGES_TO_KEEP_UNSUMMARIZED),
    lastMessages: uiMessages.slice(-MESSAGES_TO_KEEP_UNSUMMARIZED),
  };
};

export const isSummaryMessage = (message: UIMessage): boolean => {
  if (message.parts.length === 0) return false;
  const firstPart = message.parts[0];
  if (firstPart.type !== "text") return false;
  return (firstPart as { type: "text"; text: string }).text.includes(
    "<context_summary>",
  );
};

export const extractSummaryText = (message: UIMessage): string | null => {
  if (!isSummaryMessage(message)) return null;
  const text = (message.parts[0] as { type: "text"; text: string }).text;
  const match = text.match(
    /<context_summary>\n?([\s\S]*?)\n?<\/context_summary>/,
  );
  return match ? match[1] : null;
};

const isModelToolOutput = (
  output: unknown,
): output is { type: string; value?: unknown } =>
  typeof output === "object" &&
  output !== null &&
  !Array.isArray(output) &&
  typeof (output as { type?: unknown }).type === "string";

const unwrapModelToolOutput = (output: unknown): unknown =>
  isModelToolOutput(output) && Object.hasOwn(output, "value")
    ? output.value
    : output;

const stringifyToolOutput = (output: unknown): string => {
  if (typeof output === "string") return output;
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
};

const toTextModelToolOutput = (value: string) => ({
  type: "text" as const,
  value,
});

const toTextModelContentPart = (text: string) => ({
  type: "text" as const,
  text,
});

const DATA_URI_PATTERN = /^data:([^;,]+)(?:;[^,]*)?,/i;
const LONG_URL_LENGTH = 512;
const RAW_SNAPSHOT_PLACEHOLDER = "[rawSnapshot omitted for summary]";

const MEDIA_KEY_PATTERN =
  /^(image|images|screenshot|screenshots|attachment|attachments|media|file|files|blob|base64|data|url|uri)$/i;
const ALWAYS_OMIT_MEDIA_STRING_KEY_PATTERN = /^(base64|blob)$/i;

const getStringField = (
  value: Record<string, unknown>,
  keys: string[],
): string | undefined => {
  for (const key of keys) {
    const field = value[key];
    if (typeof field === "string" && field.trim()) return field;
  }
  return undefined;
};

const describeDataUri = (value: string): string | null => {
  const match = value.match(DATA_URI_PATTERN);
  if (!match) return null;
  return `[Attached ${match[1] || "media"}: data URI omitted]`;
};

const describeAttachmentObject = (
  value: Record<string, unknown>,
  keyHint?: string,
): string | null => {
  const mime =
    getStringField(value, ["mime", "mimeType", "mediaType"]) ??
    (typeof value.type === "string" && value.type.includes("/")
      ? value.type
      : undefined);
  const filename =
    getStringField(value, ["filename", "fileName", "name", "path"]) ?? "file";
  const hasPayload = [
    "url",
    "uri",
    "image",
    "data",
    "base64",
    "content",
    "value",
  ].some((key) => value[key] != null && value[key] !== "");
  const keySuggestsMedia = keyHint ? MEDIA_KEY_PATTERN.test(keyHint) : false;
  const typeSuggestsMedia =
    typeof value.type === "string" && MEDIA_KEY_PATTERN.test(value.type);

  if ((mime || keySuggestsMedia || typeSuggestsMedia) && hasPayload) {
    return `[Attached ${mime ?? "media"}: ${filename}]`;
  }

  return null;
};

const sanitizeMediaPayloads = (
  value: unknown,
  keyHint?: string,
  seen = new WeakSet<object>(),
): { value: unknown; changed: boolean } => {
  if (typeof value === "string") {
    const dataUri = describeDataUri(value);
    if (dataUri) return { value: dataUri, changed: true };

    if (keyHint === "rawSnapshot") {
      return { value: RAW_SNAPSHOT_PLACEHOLDER, changed: true };
    }

    if (
      keyHint &&
      MEDIA_KEY_PATTERN.test(keyHint) &&
      (ALWAYS_OMIT_MEDIA_STRING_KEY_PATTERN.test(keyHint) ||
        value.length > LONG_URL_LENGTH)
    ) {
      return {
        value: `[${keyHint} omitted for summary: ${value.length} chars]`,
        changed: true,
      };
    }

    return { value, changed: false };
  }

  if (value === null || typeof value !== "object") {
    return { value, changed: false };
  }

  if (seen.has(value)) {
    return { value: "[circular payload omitted]", changed: true };
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      let changed = false;
      const items = value.map((item) => {
        const result = sanitizeMediaPayloads(item, keyHint, seen);
        changed ||= result.changed;
        return result.value;
      });
      return { value: changed ? items : value, changed };
    }

    const record = value as Record<string, unknown>;
    const attachment = describeAttachmentObject(record, keyHint);
    if (attachment) return { value: attachment, changed: true };

    let changed = false;
    let sanitized: Record<string, unknown> | undefined;
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === "rawSnapshot") {
        if (!changed) {
          sanitized = {};
          for (let j = 0; j < i; j++) sanitized[keys[j]] = record[keys[j]];
          changed = true;
        }
        sanitized![key] = RAW_SNAPSHOT_PLACEHOLDER;
        continue;
      }

      const result = sanitizeMediaPayloads(record[key], key, seen);
      if (result.changed) {
        if (!changed) {
          sanitized = {};
          for (let j = 0; j < i; j++) sanitized[keys[j]] = record[keys[j]];
          changed = true;
        }
        sanitized![key] = result.value;
      } else if (changed) {
        sanitized![key] = result.value;
      }
    }

    return { value: changed ? sanitized : value, changed };
  } finally {
    seen.delete(value);
  }
};

const sanitizeModelContentPart = (
  part: unknown,
): { value: unknown; changed: boolean } => {
  if (part === null || typeof part !== "object") {
    return sanitizeMediaPayloads(part);
  }

  const attachment = describeAttachmentObject(part as Record<string, unknown>);
  if (attachment) {
    return { value: toTextModelContentPart(attachment), changed: true };
  }

  const sanitized = sanitizeMediaPayloads(part);
  if (typeof sanitized.value === "string") {
    return { value: toTextModelContentPart(sanitized.value), changed: true };
  }
  return sanitized;
};

const compactSingleModelMessageForSummarization = <T extends ModelMessage>(
  message: T,
  maxToolOutputTokens: number = SUMMARY_TOOL_OUTPUT_MAX_TOKENS,
): { message: T; changed: boolean } => {
  if (!Array.isArray(message.content)) {
    const sanitizedContent = sanitizeMediaPayloads(message.content);
    if (!sanitizedContent.changed) return { message, changed: false };

    return {
      message: { ...message, content: sanitizedContent.value } as T,
      changed: true,
    };
  }

  let contentChanged = false;
  const content = message.content.map((part) => {
    const partAny = part as Record<string, unknown>;
    if (
      message.role !== "tool" ||
      partAny.type !== "tool-result" ||
      partAny.output == null
    ) {
      const sanitizedPart = sanitizeModelContentPart(part);
      if (sanitizedPart.changed) {
        contentChanged = true;
        return sanitizedPart.value as typeof part;
      }
      return part;
    }

    const outputValue = unwrapModelToolOutput(partAny.output);
    const sanitizedOutput = sanitizeMediaPayloads(outputValue);
    const outputText = stringifyToolOutput(sanitizedOutput.value);
    const truncated = truncateContentIfExceeds(
      outputText,
      "\n[Tool output shortened: middle omitted]\n",
      maxToolOutputTokens,
    );
    if (!sanitizedOutput.changed && !truncated.truncated) {
      return part;
    }

    contentChanged = true;
    const toolName =
      typeof partAny.toolName === "string" ? partAny.toolName : "tool";
    const prefix = sanitizedOutput.changed
      ? `[${toolName} output preview: media payloads omitted`
      : `[${toolName} output preview: shortened from ${truncated.originalTokenCount} tokens`;

    return {
      ...partAny,
      output: toTextModelToolOutput(
        `${prefix}${truncated.truncated ? `; shortened from ${truncated.originalTokenCount} tokens` : ""}]\n${truncated.text}`,
      ),
    } as typeof part;
  });

  if (!contentChanged) return { message, changed: false };
  return { message: { ...message, content } as T, changed: true };
};

/**
 * Build a summarization-only projection of model messages.
 *
 * This keeps tool-call/tool-result structure intact while bounding individual
 * tool outputs. The full raw transcript can still be persisted separately; the
 * summarizer only needs enough head/tail detail to preserve important facts.
 */
export const compactModelMessagesForSummarization = <T extends ModelMessage>(
  messages: T[],
  maxToolOutputTokens: number = SUMMARY_TOOL_OUTPUT_MAX_TOKENS,
): T[] => {
  let changed = false;

  const compacted = messages.map((message) => {
    const result = compactSingleModelMessageForSummarization(
      message,
      maxToolOutputTokens,
    );
    if (result.changed) changed = true;
    return result.message;
  });

  return changed ? compacted : messages;
};

// The SDK or provider may fetch tool images even for a text summary.
// Project only bounded summary requests. The cached prefix, retained tail
// and replay history must keep their original tool results.
const replaceToolResultMediaUrlsForSummary = (
  messages: ModelMessage[],
): ModelMessage[] =>
  messages.map((message) => {
    if (
      (message.role !== "tool" && message.role !== "assistant") ||
      !Array.isArray(message.content)
    )
      return message;

    let changed = false;
    const content = message.content.map((part) => {
      if (
        part.type !== "tool-result" ||
        part.output?.type !== "content" ||
        !Array.isArray(part.output.value)
      ) {
        return part;
      }

      let replaced = false;
      const value = part.output.value.map((item) => {
        if (
          item &&
          typeof item === "object" &&
          "type" in item &&
          (item.type === "image-url" || item.type === "file-url")
        ) {
          replaced = true;
          return toTextModelContentPart(
            item.type === "image-url"
              ? "[Attached image: URL omitted for summary]"
              : "[Attached file: URL omitted for summary]",
          );
        }
        return item;
      });
      if (!replaced) return part;
      changed = true;
      return { ...part, output: { ...part.output, value } };
    });
    // Each replacement keeps the original role and part discriminants.
    return changed ? ({ ...message, content } as ModelMessage) : message;
  });

const stringifySummaryMessages = (messages: ModelMessage[]): string => {
  try {
    return JSON.stringify(messages);
  } catch {
    return String(messages);
  }
};

/** The tokenizer always splits `,{"` from a letter that follows it. */
const STARTS_WITH_LETTER_KEY = /^\{"[A-Za-z]/;

/**
 * Tokens in the JSON of all messages. Counts each message once: cut after
 * `,{"`, where the tokenizer splits anyway, the parts add up to exactly the
 * count of the whole text. Cut before the brace, they would not.
 */
export const estimateSummaryInputTokens = (
  messages: ModelMessage[],
): number => {
  let parts: string[] = [];
  try {
    parts = Array.from(messages, (message) => JSON.stringify(message));
  } catch {
    // The whole text below has its own fallback for unserializable messages.
  }
  if (
    parts.length === 0 ||
    !parts.every((json) => STARTS_WITH_LETTER_KEY.test(json))
  ) {
    return safeCountTokens(stringifySummaryMessages(messages));
  }
  return parts.reduce(
    (tokens, json, index) =>
      tokens +
      countTokensOnce(
        (index === 0 ? `[${json}` : json.slice(2)) +
          (index === parts.length - 1 ? "]" : ',{"'),
      ),
    0,
  );
};

const isContextSummaryModelMessage = (message: ModelMessage): boolean => {
  if (message.role !== "user") return false;
  if (typeof message.content === "string") {
    return message.content.includes("<context_summary>");
  }
  if (!Array.isArray(message.content)) return false;
  return message.content.some((part) => {
    const record = part as unknown as Record<string, unknown>;
    return (
      record.type === "text" &&
      typeof record.text === "string" &&
      record.text.includes("<context_summary>")
    );
  });
};

/**
 * Preserve the newest complete model-message suffix beside an in-run summary.
 *
 * The suffix stays within a fixed token budget and is only accepted at a
 * boundary where every tool call still has its matching result. Previous
 * synthetic summaries are excluded because the newly generated checkpoint
 * already incorporates them.
 */
export const getRecentCompleteModelTail = (
  messages: ModelMessage[],
  maxTokens: number = SUMMARY_RECENT_MODEL_TAIL_MAX_TOKENS,
): ModelMessage[] => {
  if (messages.length === 0 || maxTokens <= 0) return [];

  const suffixReversed: ModelMessage[] = [];
  let canUseSerializedSuffix = true;
  let cumulativeMessageBytes = 0;

  // Track net (tool-call minus tool-result) count per toolCallId in O(1) per part.
  const toolBalance = new Map<string, number>();
  let unmatchedToolIds = 0;
  const adjustBalance = (toolCallId: string, delta: number) => {
    const prev = toolBalance.get(toolCallId) ?? 0;
    const next = prev + delta;
    if (prev === 0 && next !== 0) unmatchedToolIds++;
    else if (prev !== 0 && next === 0) unmatchedToolIds--;
    if (next === 0) toolBalance.delete(toolCallId);
    else toolBalance.set(toolCallId, next);
  };

  let bestCount = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const compacted = compactSingleModelMessageForSummarization(
      messages[index],
    ).message;
    if (isContextSummaryModelMessage(compacted)) break;

    suffixReversed.push(compacted);
    if (Array.isArray(compacted.content)) {
      for (const part of compacted.content) {
        const partRecord = part as Record<string, unknown>;
        if (typeof partRecord.toolCallId !== "string") continue;
        if (partRecord.type === "tool-call") {
          adjustBalance(partRecord.toolCallId, 1);
        } else if (partRecord.type === "tool-result") {
          adjustBalance(partRecord.toolCallId, -1);
        }
      }
    }

    if (canUseSerializedSuffix) {
      let serializedMsg: string | undefined;
      try {
        serializedMsg = JSON.stringify(compacted);
      } catch {
        serializedMsg = undefined;
      }
      if (typeof serializedMsg === "string") {
        cumulativeMessageBytes += utf8ByteLength(serializedMsg);
      } else {
        canUseSerializedSuffix = false;
      }
    }

    // Exact JSON array byte length is "[" + items joined by "," + "]".
    // Because every BPE token encodes >= 1 UTF-8 byte, byteLength <= maxTokens
    // guarantees tokenCount <= maxTokens without invoking BPE.
    const arrayByteLength =
      2 + cumulativeMessageBytes + (suffixReversed.length - 1);
    const withinBudget =
      canUseSerializedSuffix && arrayByteLength <= maxTokens
        ? true
        : estimateSummaryInputTokens(suffixReversed.slice().reverse()) <=
          maxTokens;

    if (!withinBudget) break;
    if (unmatchedToolIds === 0) bestCount = suffixReversed.length;
  }

  return bestCount === 0 ? [] : suffixReversed.slice(0, bestCount).reverse();
};

const truncateSummaryText = (text: string, maxTokens: number): string =>
  truncateContent(
    text,
    "\n[Summary input shortened: middle omitted]\n",
    maxTokens,
  );

const compactContentPartForSummaryBudget = (
  part: unknown,
  maxTextPartTokens: number,
): { value: unknown; changed: boolean } => {
  if (part === null || typeof part !== "object") {
    return { value: part, changed: false };
  }

  const record = part as Record<string, unknown>;

  // This is only the summarizer's overflow projection, never live tool replay.
  // A shortened reasoning block cannot retain provider signatures or opaque
  // reasoning metadata. Keep its readable content as explicitly unverified text.
  if (record.type === "reasoning" && typeof record.text === "string") {
    return {
      value: toTextModelContentPart(
        `[Prior assistant reasoning, not confirmed evidence]\n${truncateSummaryText(record.text, maxTextPartTokens)}`,
      ),
      changed: true,
    };
  }

  if (record.type === "text" && typeof record.text === "string") {
    const text = truncateSummaryText(record.text, maxTextPartTokens);
    return {
      value: text === record.text ? part : { ...record, text },
      changed: text !== record.text,
    };
  }

  if (record.type === "tool-call" && record.input != null) {
    const inputText = stringifyToolOutput(record.input);
    if (safeCountTokens(inputText) <= maxTextPartTokens) {
      return { value: part, changed: false };
    }
    const toolName =
      typeof record.toolName === "string" ? record.toolName : "tool";
    return {
      value: {
        ...record,
        input: {
          summary: `[${toolName} input omitted to fit summary budget: ${inputText.length} chars]`,
        },
      },
      changed: true,
    };
  }

  return { value: part, changed: false };
};

const compactTextPartsForSummaryBudget = <T extends ModelMessage>(
  messages: T[],
  maxTextPartTokens: number,
): T[] => {
  let changed = false;

  const compacted = messages.map((message) => {
    if (typeof message.content === "string") {
      const content = truncateSummaryText(message.content, maxTextPartTokens);
      if (content === message.content) return message;
      changed = true;
      return { ...message, content } as T;
    }

    if (!Array.isArray(message.content)) return message;

    let contentChanged = false;
    const content = message.content.map((part) => {
      const compactedPart = compactContentPartForSummaryBudget(
        part,
        maxTextPartTokens,
      );
      if (compactedPart.changed) {
        contentChanged = true;
        return compactedPart.value as typeof part;
      }
      return part;
    });

    if (!contentChanged) return message;
    changed = true;
    // Message-level reasoning details can otherwise replay the unbounded text
    // or a signature for reasoning that this summary projection has replaced.
    const { providerOptions, ...withoutProviderOptions } = message;
    return {
      ...(message.content.some((part) => part.type === "reasoning")
        ? withoutProviderOptions
        : message),
      content,
    } as T;
  });

  return changed ? compacted : messages;
};

const fallbackSummaryInputMessages = (
  messages: ModelMessage[],
  maxInputTokens: number,
): ModelMessage[] => {
  const project = (transcript: string): ModelMessage[] => [
    {
      role: "user",
      content: `[Summary input transcript was too large after compaction; sanitized transcript follows.]\n${transcript}`,
    },
  ];
  const overhead = estimateSummaryInputTokens(project(""));
  const source = stringifySummaryMessages(messages);
  let transcriptBudget = Math.max(0, maxInputTokens - overhead);
  while (transcriptBudget > 0) {
    const transcript = truncateContent(
      source,
      "\n[Summary input transcript shortened: middle omitted]\n",
      transcriptBudget,
    );
    const projected = project(transcript);
    // Wrapping JSON in a text message escapes it again. Budget the actual
    // encoded projection, not just the transcript before it is wrapped.
    const tokens = estimateSummaryInputTokens(projected);
    if (tokens <= maxInputTokens) return projected;
    const scale = (maxInputTokens - overhead) / Math.max(1, tokens - overhead);
    transcriptBudget = Math.min(
      transcriptBudget - 1,
      Math.floor(transcriptBudget * scale),
    );
  }
  return [];
};

export const boundModelMessagesForSummarization = (
  messages: ModelMessage[],
  {
    maxInputTokens = SUMMARY_INPUT_MAX_TOKENS,
    overflowToolOutputMaxTokens = SUMMARY_OVERFLOW_TOOL_OUTPUT_MAX_TOKENS,
    overflowTextPartMaxTokens = SUMMARY_OVERFLOW_TEXT_PART_MAX_TOKENS,
  }: {
    maxInputTokens?: number;
    overflowToolOutputMaxTokens?: number;
    overflowTextPartMaxTokens?: number;
  } = {},
): ModelMessage[] => {
  if (maxInputTokens <= 0) return [];
  if (estimateSummaryInputTokens(messages) <= maxInputTokens) return messages;

  const first = messages[0];
  const firstText =
    first?.role === "user"
      ? typeof first.content === "string"
        ? first.content
        : first.content.length === 1 && first.content[0].type === "text"
          ? first.content[0].text
          : ""
      : "";
  // Reserve only a leading complete checkpoint, with a strict cap even for
  // untrusted/oversized input. Leave at least half the budget for newer evidence.
  const checkpointBudget = Math.min(
    SUMMARY_PRIOR_CHECKPOINT_MAX_TOKENS,
    Math.floor(maxInputTokens / 2),
  );
  const priorCheckpoint = isContextSummaryText(firstText)
    ? estimateSummaryInputTokens([first]) <= checkpointBudget
      ? [first]
      : fallbackSummaryInputMessages([first], checkpointBudget)
    : [];
  const source = priorCheckpoint.length > 0 ? messages.slice(1) : messages;
  const remainingBudget =
    maxInputTokens -
    (priorCheckpoint.length > 0
      ? estimateSummaryInputTokens(priorCheckpoint) + 2
      : 0);
  const withCheckpoint = (tail: ModelMessage[]) => [
    ...priorCheckpoint,
    ...tail,
  ];

  let compacted = compactModelMessagesForSummarization(
    source,
    overflowToolOutputMaxTokens,
  );
  compacted = compactTextPartsForSummaryBudget(
    compacted,
    overflowTextPartMaxTokens,
  );
  if (estimateSummaryInputTokens(withCheckpoint(compacted)) <= maxInputTokens) {
    return withCheckpoint(compacted);
  }

  compacted = compactTextPartsForSummaryBudget(compacted, 128);
  if (estimateSummaryInputTokens(withCheckpoint(compacted)) <= maxInputTokens) {
    return withCheckpoint(compacted);
  }

  return withCheckpoint(
    fallbackSummaryInputMessages(compacted, remainingBudget),
  );
};

const getLanguageModelIdentifier = (
  languageModel: LanguageModel,
): string | undefined => {
  const record = languageModel as unknown as Record<string, unknown>;
  for (const key of ["modelId", "modelID", "id"] as const) {
    if (typeof record[key] === "string") return record[key];
  }
  return undefined;
};

/** Generates a checkpoint and rejects empty or incomplete provider output. */
export const generateSummaryText = async (
  messagesToSummarize: UIMessage[],
  languageModel: LanguageModel,
  mode: ChatMode,
  chatSystemPrompt: string,
  hasExistingSummary: boolean,
  tools?: ToolSet,
  providerOptions?: Record<string, Record<string, unknown>>,
  abortSignal?: AbortSignal,
  modelMessages?: ModelMessage[],
  summaryInputMaxTokens: number = SUMMARY_INPUT_MAX_TOKENS,
  generationOptions?: {
    timeout?: number;
    maxRetries?: number;
    structuredSummary?: boolean;
    preservePrefix?: boolean;
    maxOutputTokens?: number;
    onHistoryEstimated?: (tokens: number) => void;
    onDiscardedUsage?: (usage: SummarizationUsage) => void;
    validateText?: (text: string) => boolean;
    /** Replaces only the mode's checkpoint instruction; framing is unchanged. */
    summarizationPrompt?: string;
    /** Runs once, after local input checks, just before the provider request. */
    onDispatch?: () => void;
  },
): Promise<{ text: string; usage: SummarizationUsage }> => {
  const summarizationPrompt =
    generationOptions?.summarizationPrompt ??
    (generationOptions?.structuredSummary
      ? getStructuredCompactionPrompt(mode)
      : getSummarizationPrompt(mode));

  const incrementalNote = hasExistingSummary
    ? `\n\n${INCREMENTAL_SUMMARIZATION_INSTRUCTIONS}`
    : "";

  // Tools are included solely to match the main streamText prefix for provider
  // cache hits. Never run live tools or their streaming callbacks. A tool
  // finish fails summary validation and takes the ordinary recovery path.
  const nopTools = tools
    ? Object.fromEntries(
        Object.entries(tools).map(([name, tool]) => [
          name,
          {
            ...tool,
            onInputStart: undefined,
            onInputDelta: undefined,
            onInputAvailable: undefined,
            needsApproval: false,
            toModelOutput: undefined,
            execute: async () =>
              "Tool calls are not allowed during summarization.",
          },
        ]),
      )
    : undefined;

  const sourceModelMessages =
    modelMessages ??
    (await convertToModelMessagesWithSteers(messagesToSummarize, {
      tools: createPromptSerializationTools(tools ?? {}),
    }));
  let summaryModelMessages: ModelMessage[];
  if (generationOptions?.preservePrefix) {
    // Keep the exact cached conversation prefix untouched so the active
    // provider (e.g. morph/fp8) hits its KV prompt cache instead of re-prefilling.
    const prefixTokens = estimateSummaryInputTokens(
      sourceModelMessages as ModelMessage[],
    );
    if (prefixTokens > summaryInputMaxTokens) {
      throw new Error(
        `Cache-aligned summary prefix exceeds input budget (${prefixTokens} > ${summaryInputMaxTokens})`,
      );
    }
    summaryModelMessages = sourceModelMessages as ModelMessage[];
  } else {
    const history = sourceModelMessages as ModelMessage[];
    const compactedModelMessages = compactModelMessagesForSummarization(
      replaceToolResultMediaUrlsForSummary(
        isInferenceCyberModel(getLanguageModelIdentifier(languageModel))
          ? prepareInferenceSummary(history)
          : history,
      ),
    );
    summaryModelMessages = boundModelMessagesForSummarization(
      compactedModelMessages,
      { maxInputTokens: summaryInputMaxTokens },
    );
  }
  const estimatedCompactedInputTokens =
    estimateSummaryInputTokens(summaryModelMessages);
  if (sourceModelMessages.length > 0 && summaryModelMessages.length === 0) {
    throw new Error("Summary input budget cannot retain any source history");
  }

  // The bounded history is known even if the provider never returns usage.
  generationOptions?.onHistoryEstimated?.(estimatedCompactedInputTokens);
  const request = {
    model: languageModel,
    ...(generationOptions?.maxOutputTokens !== undefined && {
      maxOutputTokens: generationOptions.maxOutputTokens,
    }),
    ...(generationOptions?.timeout !== undefined && {
      timeout: generationOptions.timeout,
    }),
    ...(generationOptions?.maxRetries !== undefined && {
      maxRetries: generationOptions.maxRetries,
    }),
    system: chatSystemPrompt,
    tools: nopTools,
    abortSignal,

    providerOptions: providerOptions as any,
    messages: [
      ...summaryModelMessages,
      {
        role: "user" as const,
        content: `${summarizationPrompt}${incrementalNote}\n\nSummarize the above conversation using the structured format. Output ONLY the summary — do not continue the conversation or role-play as the assistant.`,
      },
    ],
  };

  // Match the foreground transport only for a captured Flash prefix. Reading
  // steps drains the single SDK step and retains its raw usage and metadata.
  let streamError: unknown;
  const generate = async () => {
    if (!generationOptions?.preservePrefix) return generateText(request);
    const stream = streamText({
      ...request,
      experimental_include: { requestBody: false },
      onError: ({ error }) => {
        streamError ??= error;
      },
    });
    try {
      const [step] = await stream.steps;
      return step;
    } catch (error) {
      // The SDK can reject with NoOutputGeneratedError after a provider error.
      throw markCompactionStreamError(streamError ?? error);
    }
  };
  if (!abortSignal?.aborted) generationOptions?.onDispatch?.();
  const result = await generate();

  const routerMetadata = extractOpenRouterMetadata(result);
  const providerCost =
    getProviderUsageRawModelCost(
      result.usage?.raw,
      routerMetadata.openrouter_is_byok,
    ) ?? (result.usage as { raw?: { cost?: number } })?.raw?.cost;
  const details = (
    result.usage as {
      inputTokenDetails?: {
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
      };
    }
  )?.inputTokenDetails;
  // Malformed counts are unknown: report them as absent rather than coerced.
  const inputTokens = result.usage?.inputTokens;
  const outputTokens = result.usage?.outputTokens;
  const cacheReadTokens = details?.cacheReadTokens;
  const cacheWriteTokens = details?.cacheWriteTokens;
  const usage: SummarizationUsage = {
    inputTokens: isValidTokenCount(inputTokens) ? inputTokens : 0,
    inputTokensReported: isValidTokenCount(inputTokens),
    outputTokens: isValidTokenCount(outputTokens) ? outputTokens : 0,
    estimatedCompactedInputTokens,
    ...(isValidTokenCount(cacheReadTokens) ? { cacheReadTokens } : undefined),
    ...(isValidTokenCount(cacheWriteTokens) ? { cacheWriteTokens } : undefined),
    ...(typeof providerCost === "number" &&
    Number.isFinite(providerCost) &&
    providerCost >= 0
      ? { cost: providerCost }
      : undefined),
    model:
      result.response?.modelId ?? getLanguageModelIdentifier(languageModel),
    upstreamProvider: routerMetadata.provider_name?.slice(0, 80),
    generationId: routerMetadata.openrouter_generation_id?.slice(0, 128),
    finishReason: result.finishReason,
    reasoningTokens: result.usage?.outputTokenDetails?.reasoningTokens,
  };
  const structured = generationOptions?.structuredSummary
    ? renderStructuredCompaction(result.text, mode)
    : undefined;
  const summaryText = structured ? structured.text : result.text;
  // A discarded warm attempt can still be billable. Account for its reported
  // usage separately before trying a differently priced bounded fallback.
  if (
    abortSignal?.aborted ||
    streamError != null ||
    !result.text.trim() ||
    result.finishReason !== "stop" ||
    summaryText === null ||
    generationOptions?.validateText?.(summaryText) === false
  ) {
    generationOptions?.onDiscardedUsage?.(usage);
    abortSignal?.throwIfAborted();
    if (streamError != null) throw markCompactionStreamError(streamError);
    const reason = !result.text.trim()
      ? usage.reasoningTokens && usage.reasoningTokens > 0
        ? "reasoning_only"
        : "empty_summary"
      : result.finishReason !== "stop"
        ? "non_stop_finish"
        : "missing_sections";
    throw new InvalidCompactionSummaryError(
      reason,
      reason === "missing_sections" ? structured?.failureKind : undefined,
      reason === "missing_sections" && !structured
        ? countMissingCompactionSections(result.text, mode)
        : undefined,
    );
  }
  return { text: summaryText, usage };
};

export const buildSummaryPersistenceMetadata = ({
  providerInputTokens,
  threshold,
  languageModel,
  transcriptPath,
  retainedTail,
  reason,
}: {
  providerInputTokens: number;
  threshold: number;
  languageModel: LanguageModel;
  transcriptPath?: string | null;
  retainedTail?: RetainedTailMetadata;
  reason?: SummaryPersistenceMetadata["reason"];
}): SummaryPersistenceMetadata => ({
  reason:
    reason ??
    (providerInputTokens > threshold
      ? "provider_input_threshold"
      : "token_threshold"),
  promptVersion: SUMMARY_PROMPT_VERSION,
  model: getLanguageModelIdentifier(languageModel),
  status: "completed",
  transcriptPath: transcriptPath ?? undefined,
  retainedTail,
});

export const buildSummaryMessage = (
  summaryText: string,
  todos: Todo[] = [],
): UIMessage => {
  const text = `<context_summary>\n${summaryText}\n</context_summary>${buildTodoContext(todos)}`;

  return {
    id: uuidv4(),
    role: "user",
    parts: [{ type: "text", text }],
  };
};

export const persistSummary = async (
  chatId: string | null,
  summaryText: string,
  cutoffMessageId: string,
  metadata?: SummaryPersistenceMetadata,
): Promise<void> => {
  if (!chatId) return;

  try {
    await saveChatSummary({
      chatId,
      summaryText,
      summaryUpToMessageId: cutoffMessageId,
      metadata,
    });
  } catch (error) {
    console.error("[Summarization] Failed to save summary:", error);
  }
};

/** False when it cannot be read: a response is rarely saved by Stop alone. */
export const wasResponseSaved = async (
  chatId: string,
  responses: { messageIds: string[]; userId: string },
): Promise<boolean> => {
  try {
    return await isRecentMessageSaved({ chatId, ...responses });
  } catch (error) {
    console.error("[Summarization] Failed to look up a response:", error);
    return false;
  }
};

export const persistSummaryTranscript = async (
  chatId: string | null,
  summaryText: string,
  cutoffMessageId: string,
  transcriptPath: string,
): Promise<void> => {
  if (!chatId) return;

  try {
    await attachChatSummaryTranscript({
      chatId,
      summaryText,
      summaryUpToMessageId: cutoffMessageId,
      transcriptPath,
    });
  } catch (error) {
    console.error(
      "[Summarization] Failed to attach summary transcript:",
      error,
    );
  }
};
