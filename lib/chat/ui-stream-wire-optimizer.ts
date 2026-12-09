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

type PendingBuffer =
  | {
      kind: "text-or-reasoning";
      chunk: TextOrReasoningDeltaChunk;
    }
  | {
      kind: "tool-input";
      chunk: ToolInputDeltaChunk;
    }
  | {
      kind: "data-terminal";
      chunk: DataTerminalChunk;
    };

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
  pending: DataTerminalChunk,
  incoming: DataTerminalChunk,
): boolean => {
  if (Boolean(pending.transient) !== Boolean(incoming.transient)) {
    return false;
  }
  // In the AI SDK UI stream reducer, a second data-* chunk with the exact same
  // id replaces the existing part rather than appending. Preserve that contract.
  if (
    pending.id !== undefined &&
    incoming.id !== undefined &&
    pending.id === incoming.id
  ) {
    return false;
  }
  return dataTerminalMetadataMatches(pending.data, incoming.data);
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
        if (
          pending?.kind === "data-terminal" &&
          canMergeDataTerminal(pending.chunk, chunk) &&
          chunk.data.terminal.length < maxBufferedChars
        ) {
          pending.chunk.data.terminal += chunk.data.terminal;
          if (pending.chunk.data.terminal.length >= maxBufferedChars) {
            flushPending(controller);
          }
          return;
        }

        bufferOrFlush(
          {
            kind: "data-terminal",
            chunk: cloneDataTerminalChunk(chunk),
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
