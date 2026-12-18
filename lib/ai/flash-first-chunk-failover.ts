import {
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import { resolveOpenRouterProviderSlug } from "@/lib/ai/openrouter-provider-slugs";
import { extractOpenRouterMetadata } from "@/lib/api/openrouter-metadata";
import { isDeepSeek1017RouteServedModelId } from "@/lib/experiments/paid-deepseek-1017";

type StreamOptions = Parameters<
  NonNullable<LanguageModelMiddleware["wrapStream"]>
>[0];
type StreamParams = StreamOptions["params"];
type StreamResult = Awaited<ReturnType<StreamOptions["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer T> ? T : never;

/**
 * Bound pre-first-chunk wait on DeepSeek V4.1 Flash OpenRouter calls before
 * hopping to the next fast provider family. Healthy Morph p95 is ~6.7s (~7.6s
 * even above 250K input tokens), whereas congested provider queues stall 45-76s.
 */
export const FLASH_FIRST_CHUNK_TIMEOUT_MS = 15_000;
export const FLASH_FIRST_CHUNK_MAX_FAILOVERS = 2;

export type FlashFirstChunkFailoverDetails = {
  attempt: number;
  timedOutProvider: string;
  nextProvider: string;
  phase: "response" | "chunk";
  elapsedMs: number;
  timeoutMs: number;
  modelId: string;
};

export type FlashFirstChunkFailoverOptions = {
  timeoutMs?: number;
  maxFailovers?: number;
  onFailover?: (details: FlashFirstChunkFailoverDetails) => void;
};

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

export const providerFamilySlug = (entry: string): string | undefined => {
  const family = entry.split("/", 1)[0]?.trim();
  return family ? family : undefined;
};

const matchesProviderFamily = (family: string) => (entry: string) =>
  entry === family || entry.startsWith(`${family}/`);

/**
 * Rewrite OpenRouter `provider.order` and `provider.ignore` on a single call so
 * the given provider family is excluded and the next non-ignored provider in
 * `order` takes over. Returns `undefined` when pinned via `only`, when no
 * alternate provider remains, or when `requireHeadMatch` is set and the head of
 * `order` is a different provider.
 */
export function skipOpenRouterProviderFamily(
  params: StreamParams,
  family: string,
  options?: { requireHeadMatch?: boolean },
):
  | { timedOutProvider: string; nextProvider: string; nextParams: StreamParams }
  | undefined {
  const router = params.providerOptions?.openrouter;
  const prefs = router?.provider;
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs) || prefs.only)
    return undefined;
  const { order, ignore = [] } = prefs;
  if (
    !isStringArray(order) ||
    !isStringArray(ignore) ||
    !order.length ||
    !family
  )
    return undefined;
  const isFamily = matchesProviderFamily(family);
  if (options?.requireHeadMatch && !isFamily(order[0])) return undefined;
  if (ignore.some(isFamily)) return undefined;
  const rest = order.filter((slug) => !isFamily(slug));
  if (!rest.length) return undefined;
  return {
    timedOutProvider: family,
    nextProvider: rest[0],
    nextParams: {
      ...params,
      providerOptions: {
        ...params.providerOptions,
        openrouter: {
          ...router,
          provider: { ...prefs, order: rest, ignore: [...ignore, family] },
        },
      },
    },
  };
}

function planFailoverParams(
  params: StreamParams,
  observedProviderSlug?: string,
):
  | { timedOutProvider: string; nextProvider: string; nextParams: StreamParams }
  | undefined {
  if (observedProviderSlug) {
    const byObserved = skipOpenRouterProviderFamily(
      params,
      observedProviderSlug,
    );
    if (byObserved) return byObserved;
  }
  const prefs = params.providerOptions?.openrouter?.provider;
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs))
    return undefined;
  const order = prefs.order;
  if (!isStringArray(order) || !order.length) return undefined;
  const headFamily = providerFamilySlug(order[0]);
  if (!headFamily) return undefined;
  return skipOpenRouterProviderFamily(params, headFamily, {
    requireHeadMatch: true,
  });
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

const isTerminalPart = (part: StreamPart): boolean =>
  part.type === "finish" || part.type === "error";

class FlashFirstChunkTimeoutSentinel extends Error {
  constructor(readonly phase: "response" | "chunk") {
    super(`Flash first-chunk ${phase} timed out`);
    this.name = "FlashFirstChunkTimeoutSentinel";
  }
}

/**
 * Abort and hop to the next OpenRouter provider family when a DeepSeek V4.1
 * Flash request stalls before emitting its first substantive chunk. Setup parts
 * (`stream-start`, `response-metadata`) are buffered only until that first
 * substantive chunk arrives, so a timed-out attempt emits zero parts downstream.
 * Once the first chunk arrives, mid-stream idle waits remain governed by the
 * outer stream timeout.
 */
export function withFlashFirstChunkFailover(
  model: LanguageModel,
  options: FlashFirstChunkFailoverOptions = {},
): LanguageModel {
  if (
    typeof model === "string" ||
    model.specificationVersion !== "v3" ||
    model.provider.split(".")[0] !== "openrouter" ||
    !isDeepSeek1017RouteServedModelId(model.modelId)
  ) {
    return model;
  }

  const timeoutMs = options.timeoutMs ?? FLASH_FIRST_CHUNK_TIMEOUT_MS;
  const maxFailovers = options.maxFailovers ?? FLASH_FIRST_CHUNK_MAX_FAILOVERS;

  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v3",
      wrapStream: async ({ params }) => {
        let attempt = 0;
        let currentParams = params;

        while (true) {
          params.abortSignal?.throwIfAborted();
          const plannedFailover =
            attempt < maxFailovers
              ? planFailoverParams(currentParams)
              : undefined;

          if (!plannedFailover) {
            return model.doStream(currentParams);
          }

          const startedAt = Date.now();
          const attemptController = new AbortController();
          let reader: ReadableStreamDefaultReader<StreamPart> | undefined;
          let phase: "response" | "chunk" = "response";
          let timedOut = false;
          let waitSettled = false;
          let observedProviderSlug: string | undefined;
          let timer: ReturnType<typeof setTimeout> | undefined;

          const cancelAttempt = (reason: unknown) => {
            attemptController.abort(reason);
            void reader?.cancel(reason).catch(() => undefined);
          };

          const onCallerAbort = () => {
            clearTimeout(timer);
            cancelAttempt(params.abortSignal?.reason);
          };

          params.abortSignal?.addEventListener("abort", onCallerAbort, {
            once: true,
          });

          const timeoutPromise = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              if (waitSettled || params.abortSignal?.aborted) return;
              timedOut = true;
              const sentinel = new FlashFirstChunkTimeoutSentinel(phase);
              cancelAttempt(sentinel);
              reject(sentinel);
            }, timeoutMs);
          });
          // Prevent unhandled rejection if the timer fires while an error is already unwinding.
          timeoutPromise.catch(() => undefined);

          const cleanupWait = () => {
            waitSettled = true;
            clearTimeout(timer);
          };

          const cleanupAll = () => {
            cleanupWait();
            params.abortSignal?.removeEventListener("abort", onCallerAbort);
          };

          try {
            const responsePromise = Promise.resolve(
              model.doStream({
                ...currentParams,
                abortSignal: attemptController.signal,
              }),
            );
            // Cancel late-arriving responses if this attempt already timed out or aborted.
            void responsePromise.then(
              (lateResult) => {
                if (timedOut || params.abortSignal?.aborted) {
                  void lateResult.stream.cancel().catch(() => undefined);
                }
              },
              () => undefined,
            );

            const result = await Promise.race([
              responsePromise,
              timeoutPromise,
            ]);
            if (params.abortSignal?.aborted) {
              void result.stream
                .cancel(params.abortSignal.reason)
                .catch(() => undefined);
              throw params.abortSignal.reason;
            }
            if (timedOut) {
              void result.stream.cancel().catch(() => undefined);
              throw new FlashFirstChunkTimeoutSentinel("response");
            }

            const responseProvider = extractOpenRouterMetadata({
              response: result.response,
            }).provider_name;
            observedProviderSlug ??=
              resolveOpenRouterProviderSlug(responseProvider);

            phase = "chunk";
            reader = result.stream.getReader();
            const buffered: StreamPart[] = [];
            let sourceDone = false;

            while (true) {
              const next = await Promise.race([reader.read(), timeoutPromise]);
              if (params.abortSignal?.aborted) {
                throw params.abortSignal.reason;
              }
              if (timedOut) {
                throw new FlashFirstChunkTimeoutSentinel("chunk");
              }
              if (next.done) {
                sourceDone = true;
                break;
              }
              const part = next.value;
              buffered.push(part);
              if (part.type === "response-metadata") {
                const partProvider = extractOpenRouterMetadata({
                  response: part,
                }).provider_name;
                observedProviderSlug ??=
                  resolveOpenRouterProviderSlug(partProvider);
              }
              if (isFirstSubstantivePart(part) || isTerminalPart(part)) {
                break;
              }
            }

            // First substantive chunk (or terminal part) arrived before deadline.
            // Stop the pre-first-chunk timer and hand off buffered + remaining stream.
            cleanupWait();
            const liveReader = reader;
            let cursor = 0;

            return {
              ...result,
              stream: new ReadableStream<StreamPart>(
                {
                  async pull(controller) {
                    if (cursor < buffered.length) {
                      controller.enqueue(buffered[cursor++]!);
                      if (sourceDone && cursor >= buffered.length) {
                        cleanupAll();
                        liveReader.releaseLock();
                        controller.close();
                      }
                      return;
                    }
                    if (sourceDone) {
                      cleanupAll();
                      liveReader.releaseLock();
                      controller.close();
                      return;
                    }
                    try {
                      const next = await liveReader.read();
                      if (next.done) {
                        cleanupAll();
                        liveReader.releaseLock();
                        controller.close();
                      } else {
                        controller.enqueue(next.value);
                      }
                    } catch (error) {
                      cleanupAll();
                      liveReader.releaseLock();
                      controller.error(error);
                    }
                  },
                  async cancel(reason) {
                    cleanupAll();
                    attemptController.abort(reason);
                    try {
                      await liveReader.cancel(reason);
                    } finally {
                      liveReader.releaseLock();
                    }
                  },
                },
                { highWaterMark: 0 },
              ),
            };
          } catch (error) {
            const elapsedMs = Date.now() - startedAt;
            const failoverPhase =
              error instanceof FlashFirstChunkTimeoutSentinel
                ? error.phase
                : phase;
            cleanupAll();

            if (params.abortSignal?.aborted) {
              throw params.abortSignal.reason;
            }
            if (
              !timedOut &&
              !(error instanceof FlashFirstChunkTimeoutSentinel)
            ) {
              throw error;
            }

            const nextPlan =
              planFailoverParams(currentParams, observedProviderSlug) ??
              plannedFailover;
            try {
              options.onFailover?.({
                attempt: attempt + 1,
                timedOutProvider: nextPlan.timedOutProvider,
                nextProvider: nextPlan.nextProvider,
                phase: failoverPhase,
                elapsedMs,
                timeoutMs,
                modelId: model.modelId,
              });
            } catch {
              // Diagnostics must never block provider failover.
            }
            currentParams = nextPlan.nextParams;
            attempt += 1;
          }
        }
      },
    },
  });
}
