import type { UIMessage } from "ai";
import { safeCountTokens } from "@/lib/token-utils";
import {
  PROTECTED_TOOLS,
  buildPlaceholderFromParts,
  compactMessageForStorage as compactMessageForStorageFast,
  estimateSerializedSizeBytes,
  isCompactPlaceholderOutput,
  isModelToolOutput,
  pruneToolOutputsWithCounter,
  unwrapModelToolOutput,
  type PruneResult,
  type StorageCompactionResult,
} from "./storage-compaction";

export {
  estimateSerializedSizeBytes,
  type PruneResult,
  type StorageCompactionResult,
};

/**
 * Server-side storage compaction export preserving exact `safeCountTokens`
 * budgeting for persisted messages. Browser Stop handling imports the
 * tokenizer-free variant directly from `./storage-compaction`.
 */
export function compactMessageForStorage<T extends UIMessage>(
  message: T,
  options: Parameters<typeof compactMessageForStorageFast<T>>[1] = {},
): StorageCompactionResult<T> {
  return compactMessageForStorageFast(message, {
    countTokens: safeCountTokens,
    ...options,
  });
}

/**
 * Default rolling token budget for tool outputs (protection window).
 * Tool outputs newer than this budget are kept intact; older ones are
 * replaced with compact one-line placeholders. 40 000 tokens ≈ ~30K words,
 * enough to keep the most recent tool interactions fully detailed.
 */
export const TOOL_OUTPUT_TOKEN_BUDGET = 40_000;

/**
 * Minimum token savings required to justify pruning.
 * If pruning would save fewer tokens than this, skip it entirely —
 * the overhead of replacing outputs isn't worth the small savings.
 * Matches OpenCode's PRUNE_MINIMUM threshold.
 */
const PRUNE_MINIMUM_SAVINGS = 20_000;

/**
 * Batch advancement threshold for checkpointed in-run model message pruning.
 * Once older tool outputs are pruned into placeholders, the prefix stays frozen
 * until this many additional tokens of prunable tool output accumulate past the
 * protection window, preserving provider KV prompt caching across steps.
 */
export const PRUNE_BATCH_SAVINGS = 40_000;

/**
 * Minimum character length for a single string argument inside a historical
 * tool call (e.g. file write content, vulnerability report prose, or a large
 * inline terminal heredoc) to be compacted alongside its tool result.
 */
const PRUNABLE_TOOL_INPUT_FIELD_MIN_CHARS = 1_000;
const PRUNABLE_TERMINAL_COMMAND_MIN_CHARS = 2_000;
const PRUNED_TERMINAL_COMMAND_PREVIEW_CHARS = 200;

const FILE_INPUT_BULKY_FIELDS = [
  "content",
  "text",
  "old_text",
  "new_text",
  "old_string",
  "new_string",
] as const;

const REPORT_INPUT_PRESERVED_FIELDS = new Set([
  "title",
  "severity",
  "finding_id",
  "reason",
  "target",
  "endpoint",
  "method",
  "cwe",
  "cve",
  "category",
  "confidence",
  "evidence_status",
]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sliceSafePrefix = (value: string, maxLength: number): string => {
  if (value.length <= maxLength) return value;
  const lastCodeUnit = value.charCodeAt(maxLength - 1);
  const end =
    lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff
      ? maxLength - 1
      : maxLength;
  return value.slice(0, end);
};

/**
 * Compacts oversized historical tool-call arguments for an explicit allowlist
 * of bulky tools while preserving schema types and identifying metadata
 * (paths, titles, flags). Never called on recent tool calls inside the
 * protection window.
 */
export function pruneBulkyToolCallInput(
  toolName: string,
  input: unknown,
): { input: unknown; changed: boolean } {
  if (!isPlainRecord(input)) {
    return { input, changed: false };
  }

  if (
    toolName === "file" ||
    toolName === "file_write" ||
    toolName === "file_edit"
  ) {
    const pathLabel =
      typeof input.path === "string" && input.path.length > 0
        ? input.path
        : toolName;
    let changed = false;
    const next: Record<string, unknown> = { ...input };

    for (const field of FILE_INPUT_BULKY_FIELDS) {
      const value = next[field];
      if (
        typeof value === "string" &&
        value.length >= PRUNABLE_TOOL_INPUT_FIELD_MIN_CHARS
      ) {
        next[field] =
          `[Pruned ${value.length} chars for ${pathLabel}; re-read file if needed]`;
        changed = true;
      }
    }

    if (Array.isArray(next.edits)) {
      let editsChanged = false;
      const nextEdits = next.edits.map((entry) => {
        if (!isPlainRecord(entry)) return entry;
        let entryChanged = false;
        const nextEntry: Record<string, unknown> = { ...entry };
        for (const field of FILE_INPUT_BULKY_FIELDS) {
          const value = nextEntry[field];
          if (
            typeof value === "string" &&
            value.length >= PRUNABLE_TOOL_INPUT_FIELD_MIN_CHARS
          ) {
            nextEntry[field] =
              `[Pruned ${value.length} chars for ${pathLabel}; re-read file if needed]`;
            entryChanged = true;
          }
        }
        if (entryChanged) {
          editsChanged = true;
          return nextEntry;
        }
        return entry;
      });
      if (editsChanged) {
        next.edits = nextEdits;
        changed = true;
      }
    }

    return changed ? { input: next, changed: true } : { input, changed: false };
  }

  if (
    toolName === "create_vulnerability_report" ||
    toolName === "update_vulnerability_report"
  ) {
    const compactReportFields = (
      record: Record<string, unknown>,
    ): { record: Record<string, unknown>; changed: boolean } => {
      let changed = false;
      const next: Record<string, unknown> = { ...record };
      for (const [key, value] of Object.entries(next)) {
        if (REPORT_INPUT_PRESERVED_FIELDS.has(key)) continue;
        if (
          typeof value === "string" &&
          value.length >= PRUNABLE_TOOL_INPUT_FIELD_MIN_CHARS
        ) {
          next[key] = `[Pruned ${value.length} chars from ${toolName} input]`;
          changed = true;
        }
      }
      return changed
        ? { record: next, changed: true }
        : { record, changed: false };
    };

    if (
      toolName === "update_vulnerability_report" &&
      isPlainRecord(input.changes)
    ) {
      const compactedChanges = compactReportFields(input.changes);
      return compactedChanges.changed
        ? {
            input: { ...input, changes: compactedChanges.record },
            changed: true,
          }
        : { input, changed: false };
    }

    const compacted = compactReportFields(input);
    return compacted.changed
      ? { input: compacted.record, changed: true }
      : { input, changed: false };
  }

  if (
    toolName === "run_terminal_cmd" &&
    typeof input.command === "string" &&
    input.command.length >= PRUNABLE_TERMINAL_COMMAND_MIN_CHARS
  ) {
    const preview = sliceSafePrefix(
      input.command,
      PRUNED_TERMINAL_COMMAND_PREVIEW_CHARS,
    );
    const omitted = input.command.length - preview.length;
    return {
      input: {
        ...input,
        command: `${preview}... [Pruned ${omitted} chars]`,
      },
      changed: true,
    };
  }

  return { input, changed: false };
}

/**
 * Extra active images tolerated after an initial image-elision checkpoint
 * before advancing the elision boundary in a single cache-friendly batch.
 */
export const MODEL_IMAGE_ELISION_BATCH_BUFFER = 3;

export interface ModelPruneCheckpointState {
  /** Tool call IDs already replaced by placeholders in earlier steps. */
  prunedToolCallIds: Set<string>;
  /** Image output part keys (`${toolCallId}:${outputIdx}`) already elided. */
  elidedImageKeys: Set<string>;
}

export const createModelPruneCheckpointState =
  (): ModelPruneCheckpointState => ({
    prunedToolCallIds: new Set<string>(),
    elidedImageKeys: new Set<string>(),
  });

// ---------------------------------------------------------------------------
// Token counting for a tool output
// ---------------------------------------------------------------------------

const countOutputTokens = (output: unknown): number => {
  if (output == null) return 0;
  if (typeof output === "string") return safeCountTokens(output);
  return safeCountTokens(JSON.stringify(output));
};

// ---------------------------------------------------------------------------
// Main pruning function
// ---------------------------------------------------------------------------

/**
 * Prunes old tool outputs to stay within a rolling token budget.
 *
 * Walks messages from newest to oldest. For each tool part with
 * `state === "output-available"`, the output tokens are counted against
 * the remaining budget. Once the budget is exhausted, older tool outputs
 * are replaced with compact one-line placeholders.
 *
 * Returns a shallow copy of the messages array with pruned parts.
 * The original messages are not mutated.
 */
export function pruneToolOutputs(
  messages: UIMessage[],
  budget: number = TOOL_OUTPUT_TOKEN_BUDGET,
  minimumSavings: number = PRUNE_MINIMUM_SAVINGS,
): PruneResult {
  return pruneToolOutputsWithCounter(
    messages,
    budget,
    minimumSavings,
    safeCountTokens,
  );
}

// ---------------------------------------------------------------------------
// Model-level (ModelMessage) pruning — runs during the agentic loop
// ---------------------------------------------------------------------------

/**
 * A tool-result content part inside a ModelMessage with role "tool".
 * Shape: { type: "tool-result", toolCallId, toolName, output, providerOptions? }
 */
interface ToolResultPart {
  type: "tool-result";
  toolCallId: string;
  toolName: string;
  output: unknown;
  providerOptions?: unknown;
}

const toTextModelToolOutput = (value: string) => ({
  type: "text" as const,
  value,
});

interface CachedToolCallInputPrune {
  toolName: string;
  rawInput: unknown;
  pruned: { prunedInput: unknown; savedTokens: number } | null;
}

interface CachedToolResultPrune {
  toolName: string;
  output: unknown;
  outputTokens: number;
  hasPlaceholder: boolean;
  placeholderArgs?: unknown;
  placeholder?: string;
  placeholderTokens?: number;
}

// Per-part WeakMap caches avoid O(S^2) re-tokenization and placeholder building
// across multi-step agent runs where rollingModelMessages preserves prior part
// references until compaction resets history.
const toolCallInputPruneCache = new WeakMap<object, CachedToolCallInputPrune>();
const toolResultPruneCache = new WeakMap<object, CachedToolResultPrune>();

export const MODEL_IMAGE_TOOL_RESULT_LIMIT = 3;
export const ELIDED_IMAGE_TOOL_RESULT_MESSAGE =
  "[Older image tool result omitted to bound Agent context. Re-run the view action if visual inspection is still needed.]";

export interface ModelImageToolResultLimit {
  messages: Array<Record<string, unknown>>;
  totalImageCount: number;
  elidedImageCount: number;
}

/** Identifies image blocks supported by AI SDK model tool-result content. */
const isModelImageOutputPart = (part: unknown): boolean =>
  typeof part === "object" &&
  part !== null &&
  ((part as { type?: unknown }).type === "image-data" ||
    (part as { type?: unknown }).type === "image" ||
    (part as { type?: unknown }).type === "image-url");

/** Preserves an AI SDK output wrapper while replacing its underlying value. */
const replaceModelToolOutputValue = (
  output: unknown,
  value: unknown,
): unknown =>
  isModelToolOutput(output) && Object.hasOwn(output, "value")
    ? { ...output, value }
    : value;

/**
 * Keeps only the newest image blocks returned by tools during an agentic loop.
 *
 * Image payloads are much heavier than their token estimate suggests and can
 * otherwise accumulate across consecutive file view calls. Text blocks in the
 * same result are preserved so paths, dimensions, and other evidence remain
 * available to the model.
 */
export function limitModelImageToolResults(
  messages: Array<Record<string, unknown>>,
  maxImages: number = MODEL_IMAGE_TOOL_RESULT_LIMIT,
  checkpoint?: ModelPruneCheckpointState,
  batchBuffer: number = MODEL_IMAGE_ELISION_BATCH_BUFFER,
): ModelImageToolResultLimit {
  const normalizedMaxImages = Math.max(0, Math.floor(maxImages));
  const normalizedBatchBuffer = Math.max(1, Math.floor(batchBuffer));
  let totalImageCount = 0;
  const imagePartsToElide = new Set<string>();
  const activeImages: Array<{ partKey: string; imageKey?: string }> = [];

  for (let mi = messages.length - 1; mi >= 0; mi--) {
    const message = messages[mi];
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;

    for (let pi = message.content.length - 1; pi >= 0; pi--) {
      const part = message.content[pi] as ToolResultPart;
      if (part.type !== "tool-result") continue;

      const outputValue = unwrapModelToolOutput(part.output);
      if (!Array.isArray(outputValue)) continue;

      for (let oi = outputValue.length - 1; oi >= 0; oi--) {
        if (!isModelImageOutputPart(outputValue[oi])) continue;
        totalImageCount++;
        const partKey = `${mi}:${pi}:${oi}`;
        const imageKey =
          typeof part.toolCallId === "string"
            ? `${part.toolCallId}:${oi}`
            : undefined;
        if (
          checkpoint &&
          imageKey &&
          checkpoint.elidedImageKeys.has(imageKey)
        ) {
          imagePartsToElide.add(partKey);
          continue;
        }
        activeImages.push({ partKey, imageKey });
      }
    }
  }

  if (checkpoint) {
    // Freeze the already-elided prefix across steps until a full batch of
    // additional images arrives (initial elision still triggers past maxImages).
    const elisionTrigger =
      checkpoint.elidedImageKeys.size > 0
        ? normalizedMaxImages + normalizedBatchBuffer
        : normalizedMaxImages + 1;
    if (activeImages.length >= elisionTrigger) {
      for (let idx = normalizedMaxImages; idx < activeImages.length; idx++) {
        const entry = activeImages[idx];
        imagePartsToElide.add(entry.partKey);
        if (entry.imageKey) checkpoint.elidedImageKeys.add(entry.imageKey);
      }
    }
  } else {
    for (let idx = normalizedMaxImages; idx < activeImages.length; idx++) {
      imagePartsToElide.add(activeImages[idx].partKey);
    }
  }

  if (imagePartsToElide.size === 0) {
    return {
      messages,
      totalImageCount,
      elidedImageCount: 0,
    };
  }

  const limitedMessages = messages.map((message, mi) => {
    if (message.role !== "tool" || !Array.isArray(message.content)) {
      return message;
    }

    let messageChanged = false;
    const content = message.content.map((rawPart, pi) => {
      const part = rawPart as ToolResultPart;
      if (part.type !== "tool-result") return rawPart;

      const outputValue = unwrapModelToolOutput(part.output);
      if (!Array.isArray(outputValue)) return rawPart;

      let outputChanged = false;
      const limitedOutput = outputValue.map((outputPart, oi) => {
        if (!imagePartsToElide.has(`${mi}:${pi}:${oi}`)) return outputPart;
        outputChanged = true;
        return {
          type: "text" as const,
          text: ELIDED_IMAGE_TOOL_RESULT_MESSAGE,
        };
      });

      if (!outputChanged) return rawPart;
      messageChanged = true;
      return {
        ...part,
        output: replaceModelToolOutputValue(part.output, limitedOutput),
      };
    });

    return messageChanged ? { ...message, content } : message;
  });

  return {
    messages: limitedMessages,
    totalImageCount,
    elidedImageCount: imagePartsToElide.size,
  };
}

export interface ModelPruneResult {
  messages: Array<Record<string, unknown>>;
  prunedCount: number;
  tokensSaved: number;
  totalToolOutputTokens: number;
  toolOutputCount: number;
  skipReason:
    "no-tool-outputs" | "within-budget" | "below-minimum-savings" | null;
}

/**
 * Prunes old tool-result outputs in ModelMessage[] (model-level messages).
 *
 * This runs inside prepareStep to prune tool outputs that accumulate
 * during the agentic loop (up to 100 tool calls per streamText invocation).
 *
 * ModelMessage format:
 *   assistant: { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input }] }
 *   tool:      { role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output }] }
 *
 * To build rich placeholders, we first index tool-call input by toolCallId
 * from assistant messages, then correlate with tool-result outputs.
 */
export function pruneModelMessages(
  messages: Array<Record<string, unknown>>,
  budget: number = TOOL_OUTPUT_TOKEN_BUDGET,
  minimumSavings?: number,
  checkpoint?: ModelPruneCheckpointState,
): ModelPruneResult {
  const resolvedMinimumSavings =
    minimumSavings ??
    (checkpoint ? PRUNE_BATCH_SAVINGS : PRUNE_MINIMUM_SAVINGS);
  // Step 1: Index tool-call args by toolCallId for placeholder building and
  // detect bulky tool-call inputs eligible for batched pruning.
  const argsById = new Map<string, unknown>();
  const prunableInputById = new Map<
    string,
    { prunedInput: unknown; savedTokens: number }
  >();
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    const content = msg.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const p = part as Record<string, unknown>;
      if (p.type === "tool-call" && typeof p.toolCallId === "string") {
        const rawInput = p.input ?? p.args;
        argsById.set(p.toolCallId, rawInput);
        if (typeof p.toolName === "string") {
          let cached = toolCallInputPruneCache.get(p);
          if (
            !cached ||
            cached.toolName !== p.toolName ||
            !Object.is(cached.rawInput, rawInput)
          ) {
            const compacted = pruneBulkyToolCallInput(p.toolName, rawInput);
            let pruned: { prunedInput: unknown; savedTokens: number } | null =
              null;
            if (compacted.changed) {
              const savedTokens = Math.max(
                0,
                countOutputTokens(rawInput) -
                  countOutputTokens(compacted.input),
              );
              if (savedTokens > 0) {
                pruned = {
                  prunedInput: compacted.input,
                  savedTokens,
                };
              }
            }
            cached = { toolName: p.toolName, rawInput, pruned };
            toolCallInputPruneCache.set(p, cached);
          }
          if (cached.pruned) {
            prunableInputById.set(p.toolCallId, cached.pruned);
          }
        }
      }
    }
  }

  // Step 2: Collect tool-result entries newest→oldest, separating any
  // previously checkpointed tool calls so the pruned prefix stays frozen.
  let remainingBudget = budget;
  type PruneEntry = {
    msgIdx: number;
    partIdx: number;
    toolName: string;
    toolCallId: string;
    output: unknown;
    outputAlreadyCompact: boolean;
    outputTokens: number;
    inputSavedTokens: number;
    tokens: number;
    cachedResult?: CachedToolResultPrune;
  };
  const frozenPrunedEntries: PruneEntry[] = [];
  const toolEntries: PruneEntry[] = [];

  for (let mi = messages.length - 1; mi >= 0; mi--) {
    const msg = messages[mi];
    if (msg.role !== "tool") continue;
    const content = msg.content;
    if (!Array.isArray(content)) continue;

    for (let pi = (content as unknown[]).length - 1; pi >= 0; pi--) {
      const part = (content as unknown[])[pi] as ToolResultPart;
      if (part.type !== "tool-result" || !part.toolName) continue;

      const isProtectedOutput = PROTECTED_TOOLS.has(part.toolName);
      const modelOutputValue = unwrapModelToolOutput(part.output);
      const outputAlreadyCompact =
        isProtectedOutput || isCompactPlaceholderOutput(modelOutputValue);
      const inputSavedTokens =
        typeof part.toolCallId === "string"
          ? (prunableInputById.get(part.toolCallId)?.savedTokens ?? 0)
          : 0;

      // Protected tools keep their outputs verbatim; only allowlisted tools
      // with bulky inputs (e.g. vulnerability reports) can compact their
      // historical tool-call input once outside the protection window.
      if (outputAlreadyCompact && inputSavedTokens === 0) continue;
      if (part.output == null && inputSavedTokens === 0) continue;

      let cachedResult: CachedToolResultPrune | undefined;
      let outputTokens = 0;
      if (!outputAlreadyCompact && part.output != null) {
        const existing = toolResultPruneCache.get(part as object);
        if (
          existing &&
          existing.toolName === part.toolName &&
          Object.is(existing.output, part.output)
        ) {
          cachedResult = existing;
          outputTokens = existing.outputTokens;
        } else {
          outputTokens = countOutputTokens(modelOutputValue);
          cachedResult = {
            toolName: part.toolName,
            output: part.output,
            outputTokens,
            hasPlaceholder: false,
          };
          toolResultPruneCache.set(part as object, cachedResult);
        }
      }
      const entry: PruneEntry = {
        msgIdx: mi,
        partIdx: pi,
        toolName: part.toolName,
        toolCallId: part.toolCallId,
        output: part.output,
        outputAlreadyCompact,
        outputTokens,
        inputSavedTokens,
        tokens: outputTokens + inputSavedTokens,
        cachedResult,
      };
      if (
        checkpoint &&
        typeof part.toolCallId === "string" &&
        checkpoint.prunedToolCallIds.has(part.toolCallId)
      ) {
        frozenPrunedEntries.push(entry);
        continue;
      }
      toolEntries.push(entry);
    }
  }

  const allToolOutputCount = toolEntries.length + frozenPrunedEntries.length;
  if (allToolOutputCount === 0) {
    return {
      messages,
      prunedCount: 0,
      tokensSaved: 0,
      totalToolOutputTokens: 0,
      toolOutputCount: 0,
      skipReason: "no-tool-outputs",
    };
  }

  const totalToolOutputTokens =
    toolEntries.reduce((s, e) => s + e.tokens, 0) +
    frozenPrunedEntries.reduce((s, e) => s + e.tokens, 0);

  const getEntryPlaceholder = (
    entry: PruneEntry,
  ): { placeholder: string; placeholderTokens: number } => {
    const args = argsById.get(entry.toolCallId);
    const cached = entry.cachedResult;
    if (
      cached &&
      cached.hasPlaceholder &&
      Object.is(cached.placeholderArgs, args)
    ) {
      return {
        placeholder: cached.placeholder!,
        placeholderTokens: cached.placeholderTokens!,
      };
    }
    const placeholder = buildPlaceholderFromParts(
      entry.toolName,
      args,
      entry.output,
    );
    const placeholderTokens = safeCountTokens(placeholder);
    if (cached) {
      cached.hasPlaceholder = true;
      cached.placeholderArgs = args;
      cached.placeholder = placeholder;
      cached.placeholderTokens = placeholderTokens;
    }
    return { placeholder, placeholderTokens };
  };

  const computeEntrySavings = (entry: PruneEntry): number => {
    let saved = entry.inputSavedTokens;
    if (!entry.outputAlreadyCompact && entry.output != null) {
      saved +=
        entry.outputTokens - getEntryPlaceholder(entry).placeholderTokens;
    }
    return saved;
  };

  // Step 3: Determine newly prunable entries past the protection window.
  const newlyPrunable: PruneEntry[] = [];
  let newTokensSaved = 0;

  for (const entry of toolEntries) {
    if (remainingBudget <= 0) {
      newlyPrunable.push(entry);
      newTokensSaved += computeEntrySavings(entry);
      continue;
    }
    remainingBudget -= entry.tokens;
  }

  const toPruneOutput = new Map<string, string>();
  const toPruneInputIds = new Set<string>();
  let prunedCount = 0;
  let tokensSaved = 0;

  const markEntryPruned = (entry: PruneEntry) => {
    if (!entry.outputAlreadyCompact && entry.output != null) {
      toPruneOutput.set(
        `${entry.msgIdx}:${entry.partIdx}`,
        getEntryPlaceholder(entry).placeholder,
      );
    }
    if (
      entry.inputSavedTokens > 0 &&
      typeof entry.toolCallId === "string" &&
      prunableInputById.has(entry.toolCallId)
    ) {
      toPruneInputIds.add(entry.toolCallId);
    }
    prunedCount++;
  };

  // Replay previously checkpointed tool results and inputs identically so the
  // prompt prefix stays byte-for-byte stable until the next batch threshold.
  for (const entry of frozenPrunedEntries) {
    markEntryPruned(entry);
    tokensSaved += computeEntrySavings(entry);
  }

  const shouldAdvanceBatch =
    newlyPrunable.length > 0 && newTokensSaved >= resolvedMinimumSavings;
  if (shouldAdvanceBatch) {
    for (const entry of newlyPrunable) {
      markEntryPruned(entry);
      if (checkpoint && typeof entry.toolCallId === "string") {
        checkpoint.prunedToolCallIds.add(entry.toolCallId);
      }
    }
    tokensSaved += newTokensSaved;
  }

  if (prunedCount === 0) {
    return {
      messages,
      prunedCount: 0,
      tokensSaved: 0,
      totalToolOutputTokens,
      toolOutputCount: allToolOutputCount,
      skipReason:
        newlyPrunable.length === 0 ? "within-budget" : "below-minimum-savings",
    };
  }

  // Step 4: Build new messages with pruned tool-result outputs and bulky
  // historical tool-call inputs.
  const newMessages = messages.map((msg, mi) => {
    if (msg.role === "assistant" && toPruneInputIds.size > 0) {
      const content = msg.content as unknown[];
      if (!Array.isArray(content)) return msg;

      let assistantChanged = false;
      const newContent = content.map((part) => {
        const p = part as Record<string, unknown>;
        if (
          p.type !== "tool-call" ||
          typeof p.toolCallId !== "string" ||
          !toPruneInputIds.has(p.toolCallId)
        ) {
          return part;
        }
        const compacted = prunableInputById.get(p.toolCallId);
        if (!compacted) return part;
        assistantChanged = true;
        return "input" in p
          ? { ...p, input: compacted.prunedInput }
          : { ...p, args: compacted.prunedInput };
      });

      return assistantChanged ? { ...msg, content: newContent } : msg;
    }

    if (msg.role !== "tool") return msg;
    const content = msg.content as unknown[];
    if (!Array.isArray(content)) return msg;

    const hasPartsToPrune = content.some((_, pi) =>
      toPruneOutput.has(`${mi}:${pi}`),
    );
    if (!hasPartsToPrune) return msg;

    const newContent = content.map((part, pi) => {
      const placeholder = toPruneOutput.get(`${mi}:${pi}`);
      if (placeholder === undefined) return part;

      const resultPart = part as ToolResultPart;
      return { ...resultPart, output: toTextModelToolOutput(placeholder) };
    });

    return { ...msg, content: newContent };
  });

  return {
    messages: newMessages,
    prunedCount,
    tokensSaved,
    totalToolOutputTokens,
    toolOutputCount: allToolOutputCount,
    skipReason: null,
  };
}

/**
 * Filters out assistant messages with empty or whitespace-only content.
 *
 * convertToModelMessages() splits multi-step UIMessages at step-start boundaries.
 * When a step contains only reasoning (no text or tool calls), it produces an
 * assistant ModelMessage with content: [] — which strict providers like Moonshot AI
 * reject with "must not be empty" errors.
 *
 * Safe to remove (not patch) because reasoning-only steps have no tool calls,
 * so removing them won't orphan any subsequent tool messages.
 */
export function filterEmptyAssistantMessages<T extends Record<string, unknown>>(
  messages: T[],
): T[] {
  return messages.filter((msg) => {
    if (msg.role !== "assistant") return true;
    const content = msg.content;
    // Handle non-array content: empty string, null, undefined are all empty
    if (!Array.isArray(content)) {
      if (content == null) return false;
      if (typeof content === "string") return !!content.trim();
      return true;
    }
    if (content.length === 0) return false;
    return content.some((part: any) => {
      if (part.type === "text") return !!part.text?.trim();
      // Reasoning parts are stripped by the AI SDK before the HTTP request,
      // so they don't count as substantive content for the provider.
      if (part.type === "reasoning" || part.type === "redacted-reasoning")
        return false;
      return true; // tool-call, file, etc. are substantive
    });
  });
}

const ANTHROPIC_CONTINUE_MESSAGE = {
  role: "user",
  content:
    "Continue from the previous assistant message. Do not repeat completed work.",
} as const;

export type PromptMessage = Record<string, unknown> & {
  role?: unknown;
  content?: unknown;
};

export type AnthropicPromptRepairAction =
  "none" | "appended_continue" | "trimmed";

export type AnthropicPromptRepairReason =
  | "not_trailing_assistant"
  | "useful_assistant_tail"
  | "no_useful_content"
  | "dangling_tool_call";

export type AppliedAnthropicPromptRepairReason = Exclude<
  AnthropicPromptRepairReason,
  "not_trailing_assistant"
>;

export interface AppliedAnthropicPromptRepair {
  messages: PromptMessage[];
  action: Exclude<AnthropicPromptRepairAction, "none">;
  reason: AppliedAnthropicPromptRepairReason;
  trailingAssistantContentTypes?: string[];
}

export interface NoAnthropicPromptRepair {
  messages: PromptMessage[];
  action: "none";
  reason: "not_trailing_assistant";
}

export type AnthropicPromptRepairTelemetry =
  AppliedAnthropicPromptRepair | NoAnthropicPromptRepair;

const getContentTypes = (content: unknown): string[] | undefined => {
  if (typeof content === "string") return ["text"];
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part: any) => part?.type)
    .filter((type: unknown): type is string => typeof type === "string");
};

const hasDanglingAssistantToolCall = (content: unknown): boolean => {
  if (!Array.isArray(content)) return false;
  return content.some((part: any) => part?.type === "tool-call");
};

const hasUsefulAssistantContent = (content: unknown): boolean => {
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return content != null;

  return content.some((part: any) => {
    if (part?.type === "text") return !!part.text?.trim();
    if (part?.type === "reasoning" || part?.type === "redacted-reasoning") {
      return false;
    }
    if (part?.type === "tool-call") return false;
    return true;
  });
};

/**
 * Anthropic treats a final assistant message in the prompt as an assistant
 * prefill. Claude Opus 4.6 rejects prefill, so before calling an Anthropic model
 * we ensure the prompt does not end with assistant content.
 *
 * When the trailing assistant message has useful non-tool context, preserve it
 * and append a provider-only user continuation. If it is empty/reasoning-only
 * or contains a dangling tool call, trim it to avoid follow-up provider errors.
 */
export function repairAnthropicModelMessagesWithTelemetry(
  messages: PromptMessage[],
): AnthropicPromptRepairTelemetry {
  const lastMessage = messages.at(-1);
  if (lastMessage?.role !== "assistant") {
    return {
      messages,
      action: "none",
      reason: "not_trailing_assistant",
    };
  }

  const trailingAssistantContentTypes = getContentTypes(lastMessage.content);

  if (hasDanglingAssistantToolCall(lastMessage.content)) {
    return {
      messages: messages.slice(0, -1),
      action: "trimmed",
      reason: "dangling_tool_call",
      trailingAssistantContentTypes,
    };
  }

  if (hasUsefulAssistantContent(lastMessage.content)) {
    return {
      messages: [...messages, ANTHROPIC_CONTINUE_MESSAGE],
      action: "appended_continue",
      reason: "useful_assistant_tail",
      trailingAssistantContentTypes,
    };
  }

  return {
    messages: messages.slice(0, -1),
    action: "trimmed",
    reason: "no_useful_content",
    trailingAssistantContentTypes,
  };
}

export function repairAnthropicModelMessages(
  messages: PromptMessage[],
): PromptMessage[] {
  return repairAnthropicModelMessagesWithTelemetry(messages).messages;
}
