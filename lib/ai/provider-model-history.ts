import {
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import {
  extractOpenRouterMetadata,
  extractOpenRouterMetadataFromError,
  type OpenRouterModelMetadata,
} from "@/lib/api/openrouter-metadata";
import type { ProviderCallTagObserver } from "./provider-call-tag";
import { runWithProviderCallTags } from "./provider-call-tag.node";

type StreamOptions = Parameters<
  NonNullable<LanguageModelMiddleware["wrapStream"]>
>[0];
type StreamResult = Awaited<ReturnType<StreamOptions["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer T> ? T : never;

// Separate from logged history. Never retain raw usage in the routing log.
export type ProviderUsageObserver = {
  generation: (id: string) => void;
  /** Tags each request this call sends; without it requests are untagged. */
  call?: ProviderCallTagObserver;
  /** The `x-request-id` of the Inference response this call received. */
  inferenceRequest?: (id: string) => void;
  finish: (
    usage: Extract<StreamPart, { type: "finish" }>["usage"],
    metadata: OpenRouterModelMetadata,
  ) => void;
};

export interface ProviderModelHistoryEntry {
  // Assigned by the request logger; retries can share a generation step.
  call_index?: number;
  timestamp: string;
  generation_step: number;
  configured: string;
  requested: string;
  provider: string;
  actual?: string;
  upstream_provider?: string;
  response_id?: string;
  openrouter_generation_id?: string;
  openrouter_request_id?: string;
  openrouter_attempts?: OpenRouterModelMetadata["openrouter_attempts"];
  outcome: "pending" | "completed" | "error" | "aborted" | "incomplete";
  finish_reason?: string;
  duration_ms?: number;
  // Only recorded for calls observed with `onSettled` or `onFirstChunk`: elapsed from the
  // adapter call to the first non-empty text/reasoning/tool-input delta or
  // tool call. Stream setup, metadata, finish and error parts do not count.
  first_chunk_ms?: number;
}

const isFirstSubstantivePart = (part: StreamPart): boolean => {
  switch (part.type) {
    case "text-delta":
    case "reasoning-delta":
    case "tool-input-delta":
      return part.delta.length > 0;
    case "tool-call":
      return true;
    default:
      return false;
  }
};

const snapshot = (
  entry: ProviderModelHistoryEntry,
): ProviderModelHistoryEntry =>
  entry.openrouter_attempts
    ? {
        ...entry,
        openrouter_attempts: entry.openrouter_attempts.map((attempt) => ({
          ...attempt,
        })),
      }
    : { ...entry };

const identifier = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= 512
    ? value
    : undefined;

/**
 * Observe actual provider calls, beneath retry/recovery middleware. The logger
 * retains the entry by reference so terminal logs include its latest state.
 * Only allowlisted routing identifiers are retained, never request/response
 * bodies, headers, tool arguments, or raw errors.
 *
 * `onSettled` receives a copy of the entry exactly once, when the call
 * completes, errors, aborts or ends without a finish part, with the
 * identifiers observed by then. Providing it also records `first_chunk_ms`.
 */
export function withProviderModelHistory(
  model: LanguageModel,
  options: {
    configured: string;
    generationStep: number;
    onStart: (entry: ProviderModelHistoryEntry) => void;
    observeUsage?: (
      entry: ProviderModelHistoryEntry,
    ) => ProviderUsageObserver | undefined;
    /** Observe startup before the stream settles, even on the final retry. */
    onFirstChunk?: (elapsedMs: number) => void;
    onSettled?: (entry: ProviderModelHistoryEntry) => void;
  },
): LanguageModel {
  if (typeof model === "string" || model.specificationVersion !== "v3") {
    return model;
  }

  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v3",
      wrapStream: async ({ doStream, params }) => {
        const startedAt = Date.now();
        const entry: ProviderModelHistoryEntry = {
          timestamp: new Date(startedAt).toISOString(),
          generation_step: options.generationStep,
          configured: options.configured,
          requested: model.modelId,
          provider: model.provider,
          outcome: "pending",
        };
        let usageObserver: ProviderUsageObserver | undefined;
        try {
          usageObserver = options.observeUsage?.(entry);
          options.onStart(entry);
        } catch {
          // Observability must not interrupt generation.
        }
        const isOpenRouter = model.provider.split(".")[0] === "openrouter";
        const routing = (metadata: OpenRouterModelMetadata) => {
          const upstream = identifier(metadata.provider_name);
          const actual = identifier(metadata.openrouter_selected_model);
          const generationId = identifier(metadata.openrouter_generation_id);
          const requestId = identifier(metadata.openrouter_request_id);
          if (upstream) entry.upstream_provider = upstream;
          if (actual && !entry.actual) entry.actual = actual;
          if (generationId) entry.openrouter_generation_id = generationId;
          if (requestId) entry.openrouter_request_id = requestId;
          if (metadata.openrouter_attempts) {
            entry.openrouter_attempts = metadata.openrouter_attempts.map(
              ({ provider, model: requested, status, selected }) => ({
                provider: identifier(provider),
                model: identifier(requested),
                status,
                selected,
              }),
            );
          }
        };
        // Only transport headers and stream response IDs can authorize a
        // generation lookup. Error payloads can also contain unrelated IDs.
        const responseRouting = (metadata: OpenRouterModelMetadata) => {
          routing(metadata);
          if (
            metadata.openrouter_generation_id &&
            entry.outcome === "pending"
          ) {
            try {
              usageObserver?.generation(metadata.openrouter_generation_id);
            } catch {
              // Diagnostics must not interrupt the stream.
            }
          }
        };
        const settle = (outcome: ProviderModelHistoryEntry["outcome"]) => {
          if (entry.outcome !== "pending") return;
          entry.outcome = outcome;
          entry.duration_ms = Date.now() - startedAt;
          params.abortSignal?.removeEventListener("abort", onAbort);
          if (!options.onSettled) return;
          try {
            const pending: unknown = options.onSettled(snapshot(entry));
            if (pending instanceof Promise) pending.catch(() => {});
          } catch {
            // Observability must not interrupt generation.
          }
        };
        const onAbort = () => settle("aborted");
        params.abortSignal?.addEventListener("abort", onAbort, { once: true });
        if (params.abortSignal?.aborted) onAbort();
        const onError = (error: unknown) => {
          if (isOpenRouter) routing(extractOpenRouterMetadataFromError(error));
          settle(params.abortSignal?.aborted ? "aborted" : "error");
        };

        let result: StreamResult;
        try {
          const tagCalls = usageObserver?.call;
          result = await (tagCalls
            ? runWithProviderCallTags(tagCalls, doStream)
            : doStream());
        } catch (error) {
          onError(error);
          throw error;
        }
        if (isOpenRouter) {
          responseRouting(
            extractOpenRouterMetadata({ response: result.response }),
          );
        } else if (model.provider.split(".")[0] === "inference") {
          // Returned only after a successful HTTP response.
          const requestId = Object.entries(result.response?.headers ?? {}).find(
            ([name]) => name.toLowerCase() === "x-request-id",
          )?.[1];
          try {
            if (requestId) usageObserver?.inferenceRequest?.(requestId);
          } catch {
            // Diagnostics must not interrupt the stream.
          }
        }
        const reader = result.stream.getReader();
        return {
          ...result,
          stream: new ReadableStream<StreamPart>(
            {
              async pull(controller) {
                try {
                  const { value, done } = await reader.read();
                  if (done) {
                    settle("incomplete");
                    reader.releaseLock();
                    controller.close();
                    return;
                  }
                  if (
                    (options.onSettled || options.onFirstChunk) &&
                    entry.outcome === "pending" &&
                    entry.first_chunk_ms === undefined &&
                    isFirstSubstantivePart(value)
                  ) {
                    entry.first_chunk_ms = Date.now() - startedAt;
                    try {
                      const pending: unknown = options.onFirstChunk?.(
                        entry.first_chunk_ms,
                      );
                      if (pending instanceof Promise) pending.catch(() => {});
                    } catch {
                      // Observers must never interrupt delivery.
                    }
                  }
                  if (value.type === "response-metadata") {
                    const actual = identifier(value.modelId);
                    const responseId = identifier(value.id);
                    if (actual) entry.actual = actual;
                    if (responseId) entry.response_id = responseId;
                    if (isOpenRouter) {
                      responseRouting(
                        extractOpenRouterMetadata({ response: value }),
                      );
                    }
                  } else if (value.type === "finish") {
                    const metadata = isOpenRouter
                      ? extractOpenRouterMetadata({
                          providerMetadata: value.providerMetadata,
                        })
                      : {};
                    if (isOpenRouter) routing(metadata);
                    if (
                      entry.outcome === "pending" &&
                      value.finishReason.unified !== "error"
                    ) {
                      try {
                        usageObserver?.finish(value.usage, metadata);
                      } catch {
                        // Ignore unusable receipts, preserving the actual finish.
                      }
                    }
                    entry.finish_reason = value.finishReason.unified;
                    settle(
                      value.finishReason.unified === "error"
                        ? "error"
                        : "completed",
                    );
                  } else if (value.type === "error") {
                    onError(value.error);
                  }
                  controller.enqueue(value);
                } catch (error) {
                  onError(error);
                  reader.releaseLock();
                  controller.error(error);
                }
              },
              async cancel(reason) {
                settle("aborted");
                try {
                  await reader.cancel(reason);
                } finally {
                  reader.releaseLock();
                }
              },
            },
            { highWaterMark: 0 },
          ),
        };
      },
    },
  });
}
