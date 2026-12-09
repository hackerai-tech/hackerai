import type { UIMessageChunk } from "ai";

export const DEFAULT_UI_STREAM_FLUSH_INTERVAL_MS = 60;
export const DEFAULT_UI_STREAM_MAX_BUFFERED_CHARS = 2048;

export interface UiStreamWireOptimizerOptions {
  /**
   * Maximum time (ms) to hold consecutive matching deltas before flushing.
   * Defaults to 60ms, well below the client's 100–150ms UI batching window.
   */
  flushIntervalMs?: number;
  /**
   * Flush a coalesced delta immediately once its accumulated text length
   * reaches this threshold (characters). Defaults to 2048.
   */
  maxBufferedChars?: number;
  /**
   * Strip UI-unused provider metadata fields (`providerMetadata`,
   * `callProviderMetadata`, `resultProviderMetadata`) from outbound wire
   * chunks. Defaults to true.
   */
  stripProviderMetadata?: boolean;
}

const WIRE_STRIPPED_PROVIDER_METADATA_KEYS = [
  "providerMetadata",
  "callProviderMetadata",
  "resultProviderMetadata",
] as const;

// Bounds memory for replacement detection on very long Agent runs.
const MAX_TRACKED_TERMINAL_IDS = 4096;

const TEXT_OR_REASONING_DELTA_KEYS = new Set(["type", "id", "delta"]);
const TOOL_INPUT_DELTA_KEYS = new Set(["type", "toolCallId", "inputTextDelta"]);
const DATA_TERMINAL_TOP_KEYS = new Set(["type", "id", "data", "transient"]);

type UnknownRecord = Record<string, unknown>;

type CancelableTransformer<I, O> = Transformer<I, O> & {
  cancel?: (reason?: unknown) => void | PromiseLike<void>;
};

type TextOrReasoningDeltaChunk = {
  type: "text-delta" | "reasoning-delta";
  id: string;
  delta: string;
};

type ToolInputDeltaChunk = {
  type: "tool-input-delta";
  toolCallId: string;
  inputTextDelta: string;
};

type DataTerminalData = {
  terminal: string;
  toolCallId?: unknown;
  action?: unknown;
  session?: unknown;
  [key: string]: unknown;
};

type DataTerminalChunk = {
  type: "data-terminal";
  id?: string;
  transient?: boolean;
  data: DataTerminalData;
};

type PendingDataTerminalBuffer = {
  kind: "data-terminal";
  chunk: DataTerminalChunk;
  mergedCount: number;
};

type PendingBuffer =
  | {
      kind: "text-or-reasoning";
      chunk: TextOrReasoningDeltaChunk;
    }
  | {
      kind: "tool-input";
      chunk: ToolInputDeltaChunk;
    }
  | PendingDataTerminalBuffer;

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasOwn = (record: UnknownRecord, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);

const hasOnlyKeys = (
  record: UnknownRecord,
  allowedKeys: ReadonlySet<string>,
): boolean => {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) return false;
  }
  return true;
};

const isCoalescableTextOrReasoningDelta = (
  chunk: unknown,
): chunk is TextOrReasoningDeltaChunk =>
  isRecord(chunk) &&
  (chunk.type === "text-delta" || chunk.type === "reasoning-delta") &&
  typeof chunk.id === "string" &&
  typeof chunk.delta === "string" &&
  hasOnlyKeys(chunk, TEXT_OR_REASONING_DELTA_KEYS);

const isCoalescableToolInputDelta = (
  chunk: unknown,
): chunk is ToolInputDeltaChunk =>
  isRecord(chunk) &&
  chunk.type === "tool-input-delta" &&
  typeof chunk.toolCallId === "string" &&
  typeof chunk.inputTextDelta === "string" &&
  hasOnlyKeys(chunk, TOOL_INPUT_DELTA_KEYS);

/**
 * Explicit append-only producer ID prefixes (`lib/ai/tools/run-terminal-cmd.ts`
 * and `lib/ai/tools/interact-terminal-session.ts`). Arbitrary non-append-only
 * `data-terminal` IDs may be reused by callers for in-place AI SDK replacement,
 * so they are never merged or renamed.
 */
const APPEND_ONLY_DATA_TERMINAL_ID_PREFIXES = ["pty-", "terminal-"] as const;

const isAppendOnlyDataTerminalId = (id: string | undefined): boolean =>
  id === undefined ||
  APPEND_ONLY_DATA_TERMINAL_ID_PREFIXES.some((prefix) => id.startsWith(prefix));

const isCoalescableDataTerminal = (
  chunk: unknown,
): chunk is DataTerminalChunk =>
  isRecord(chunk) &&
  chunk.type === "data-terminal" &&
  (chunk.id === undefined || typeof chunk.id === "string") &&
  (chunk.transient === undefined || typeof chunk.transient === "boolean") &&
  isRecord(chunk.data) &&
  typeof chunk.data.terminal === "string" &&
  hasOnlyKeys(chunk, DATA_TERMINAL_TOP_KEYS);

const dataTerminalMetadataMatches = (
  a: DataTerminalData,
  b: DataTerminalData,
): boolean => {
  for (const key of Object.keys(a)) {
    if (key !== "terminal" && a[key] !== b[key]) return false;
  }
  for (const key of Object.keys(b)) {
    if (key !== "terminal" && a[key] !== b[key]) return false;
  }
  return true;
};

const canMergeDataTerminal = (
  pending: PendingDataTerminalBuffer,
  incoming: DataTerminalChunk,
): boolean => {
  if (Boolean(pending.chunk.transient) !== Boolean(incoming.transient)) {
    return false;
  }
  // Same-id replacement chunks never reach this point: the transform emits
  // them unmerged with their original id before attempting to coalesce.
  return dataTerminalMetadataMatches(pending.chunk.data, incoming.data);
};

const createCoalescedTerminalPrefix = (): string => {
  const randomNonce =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `dt-c-${randomNonce}-`;
};

/**
 * Strips UI-unused provider metadata keys (`providerMetadata`,
 * `callProviderMetadata`, `resultProviderMetadata`) from an outbound UI stream
 * chunk without mutating the input object.
 */
export function stripUiStreamProviderMetadata<T>(chunk: T): T {
  if (!isRecord(chunk)) return chunk;

  let hasMetadataKey = false;
  for (const key of WIRE_STRIPPED_PROVIDER_METADATA_KEYS) {
    if (hasOwn(chunk, key)) {
      hasMetadataKey = true;
      break;
    }
  }
  if (!hasMetadataKey) return chunk;

  const cleaned: UnknownRecord = { ...chunk };
  for (const key of WIRE_STRIPPED_PROVIDER_METADATA_KEYS) {
    delete cleaned[key];
  }
  return cleaned as T;
}

const cloneDataTerminalChunk = (
  chunk: DataTerminalChunk,
): DataTerminalChunk => ({
  ...chunk,
  data: { ...chunk.data },
});

/**
 * Creates a TransformStream applied *after* `toUIMessageStream()` to cut wire
 * overhead across Ask SSE, Agent Trigger S2, and Subagent streams without
 * affecting multi-step model history, `onFinish` persistence, or prompt caches:
 *
 * 1. Strips UI-unused `providerMetadata`, `callProviderMetadata`, and
 *    `resultProviderMetadata` fields from outbound chunks.
 * 2. Coalesces consecutive `text-delta`, `reasoning-delta`, `tool-input-delta`,
 *    and `data-terminal` chunks over a bounded time/size window, flushing
 *    immediately on any chunk boundary, control event, stream close, or error.
 */
export function createUiStreamWireOptimizer<
  TChunk extends { type: string } = UIMessageChunk,
>(options: UiStreamWireOptimizerOptions = {}): TransformStream<TChunk, TChunk> {
  const flushIntervalMs = Math.max(
    0,
    options.flushIntervalMs ?? DEFAULT_UI_STREAM_FLUSH_INTERVAL_MS,
  );
  const maxBufferedChars = Math.max(
    0,
    options.maxBufferedChars ?? DEFAULT_UI_STREAM_MAX_BUFFERED_CHARS,
  );
  const shouldStripMetadata = options.stripProviderMetadata ?? true;

  const coalescedTerminalPrefix = createCoalescedTerminalPrefix();
  let coalescedTerminalSeq = 0;
  // Producer ids seen earlier in this stream. A later chunk reusing one is a
  // replacement in the AI SDK reducer, so it must keep its id and stay unmerged.
  const seenTerminalIds = new Set<string>();
  const rememberTerminalId = (id: string) => {
    seenTerminalIds.add(id);
    if (seenTerminalIds.size > MAX_TRACKED_TERMINAL_IDS) {
      const oldest = seenTerminalIds.values().next().value;
      if (oldest !== undefined) seenTerminalIds.delete(oldest);
    }
  };

  let pending: PendingBuffer | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let activeController: TransformStreamDefaultController<TChunk> | null = null;

  const clearFlushTimer = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const flushPending = (
    controller: TransformStreamDefaultController<TChunk> | null = activeController,
  ) => {
    clearFlushTimer();
    if (!pending) return;
    const toEmit = pending.chunk as unknown as TChunk;
    pending = null;
    if (closed || !controller) return;
    try {
      controller.enqueue(toEmit);
    } catch {
      // Consumer already closed/canceled the downstream stream.
      closed = true;
    }
  };

  const armFlushTimer = () => {
    if (flushTimer !== null || closed) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushPending();
    }, flushIntervalMs);
  };

  const bufferOrFlush = (
    nextPending: PendingBuffer,
    textLength: number,
    controller: TransformStreamDefaultController<TChunk>,
  ) => {
    if (textLength >= maxBufferedChars) {
      flushPending(controller);
      controller.enqueue(nextPending.chunk as unknown as TChunk);
      return;
    }

    flushPending(controller);
    pending = nextPending;
    armFlushTimer();
  };

  const transformer: CancelableTransformer<TChunk, TChunk> = {
    start(controller) {
      activeController = controller;
    },
    transform(rawChunk, controller) {
      activeController = controller;
      const chunk = shouldStripMetadata
        ? stripUiStreamProviderMetadata(rawChunk)
        : rawChunk;

      if (isCoalescableTextOrReasoningDelta(chunk)) {
        if (
          pending?.kind === "text-or-reasoning" &&
          pending.chunk.type === chunk.type &&
          pending.chunk.id === chunk.id &&
          chunk.delta.length < maxBufferedChars
        ) {
          pending.chunk.delta += chunk.delta;
          if (pending.chunk.delta.length >= maxBufferedChars) {
            flushPending(controller);
          }
          return;
        }

        bufferOrFlush(
          {
            kind: "text-or-reasoning",
            chunk: { type: chunk.type, id: chunk.id, delta: chunk.delta },
          },
          chunk.delta.length,
          controller,
        );
        return;
      }

      if (isCoalescableToolInputDelta(chunk)) {
        if (
          pending?.kind === "tool-input" &&
          pending.chunk.toolCallId === chunk.toolCallId &&
          chunk.inputTextDelta.length < maxBufferedChars
        ) {
          pending.chunk.inputTextDelta += chunk.inputTextDelta;
          if (pending.chunk.inputTextDelta.length >= maxBufferedChars) {
            flushPending(controller);
          }
          return;
        }

        bufferOrFlush(
          {
            kind: "tool-input",
            chunk: {
              type: "tool-input-delta",
              toolCallId: chunk.toolCallId,
              inputTextDelta: chunk.inputTextDelta,
            },
          },
          chunk.inputTextDelta.length,
          controller,
        );
        return;
      }

      if (isCoalescableDataTerminal(chunk)) {
        // Non-append-only custom producer IDs may be reused later in the stream
        // to replace an earlier part in-place; preserve their exact IDs and
        // never coalesce or rename them.
        if (!isAppendOnlyDataTerminalId(chunk.id)) {
          flushPending(controller);
          controller.enqueue(chunk);
          return;
        }
        const isReplacement =
          chunk.id !== undefined && seenTerminalIds.has(chunk.id);
        if (chunk.id !== undefined) rememberTerminalId(chunk.id);
        if (isReplacement) {
          flushPending(controller);
          controller.enqueue(chunk);
          return;
        }

        if (
          pending?.kind === "data-terminal" &&
          canMergeDataTerminal(pending, chunk) &&
          chunk.data.terminal.length < maxBufferedChars
        ) {
          pending.chunk.data.terminal += chunk.data.terminal;
          pending.mergedCount += 1;
          // Mint a fresh non-colliding id whenever a merged chunk absorbs output
          // from multiple chunks with at least one defined id, so a later chunk
          // reusing an absorbed producer id cannot replace and drop absorbed output.
          if (
            pending.mergedCount === 2 &&
            (pending.chunk.id !== undefined || chunk.id !== undefined)
          ) {
            pending.chunk.id = `${coalescedTerminalPrefix}${++coalescedTerminalSeq}`;
          }
          if (pending.chunk.data.terminal.length >= maxBufferedChars) {
            flushPending(controller);
          }
          return;
        }

        bufferOrFlush(
          {
            kind: "data-terminal",
            chunk: cloneDataTerminalChunk(chunk),
            mergedCount: 1,
          },
          chunk.data.terminal.length,
          controller,
        );
        return;
      }

      // Non-coalescable / boundary / control chunk: flush buffered deltas first
      // so exact event ordering (e.g. text-delta -> text-end -> finish) holds.
      flushPending(controller);
      controller.enqueue(chunk);
    },
    flush(controller) {
      flushPending(controller);
      closed = true;
      activeController = null;
    },
    cancel() {
      closed = true;
      clearFlushTimer();
      pending = null;
      activeController = null;
    },
  };

  return new TransformStream<TChunk, TChunk>(transformer);
}

/**
 * Convenience wrapper that pipes a `ReadableStream<UIMessageChunk>` through
 * `createUiStreamWireOptimizer`.
 */
export function optimizeUiStreamForWire<
  TChunk extends { type: string } = UIMessageChunk,
>(
  stream: ReadableStream<TChunk>,
  options?: UiStreamWireOptimizerOptions,
): ReadableStream<TChunk> {
  return stream.pipeThrough(createUiStreamWireOptimizer<TChunk>(options));
}
