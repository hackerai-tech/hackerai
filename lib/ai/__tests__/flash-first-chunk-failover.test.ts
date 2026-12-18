/** @jest-environment node */
import { streamText, type LanguageModel } from "ai";
import {
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_1214_SLUG,
  DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING,
} from "@/lib/experiments/paid-deepseek-1017";
import {
  FLASH_FIRST_CHUNK_TIMEOUT_MS,
  skipOpenRouterProviderFamily,
  withFlashFirstChunkFailover,
  type FlashFirstChunkFailoverDetails,
} from "../flash-first-chunk-failover";

type MockV3Model = Extract<LanguageModel, { specificationVersion: "v3" }>;
type DoStreamParams = Parameters<MockV3Model["doStream"]>[0];
type DoStreamResult = Awaited<ReturnType<MockV3Model["doStream"]>>;
type StreamPart =
  DoStreamResult["stream"] extends ReadableStream<infer T> ? T : never;

function makeFlashModel(
  doStream: MockV3Model["doStream"],
  overrides?: Partial<Pick<MockV3Model, "provider" | "modelId">>,
): MockV3Model {
  return {
    specificationVersion: "v3",
    provider: overrides?.provider ?? "openrouter.chat",
    modelId: overrides?.modelId ?? DEEPSEEK_1214_SLUG,
    supportedUrls: {},
    doGenerate: jest.fn(),
    doStream,
  };
}

function makeTextStream(text: string): ReadableStream<StreamPart> {
  return new ReadableStream<StreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({
        type: "response-metadata",
        id: `gen-${text}`,
        modelId: DEEPSEEK_1214_SLUG,
        timestamp: new Date(0),
      });
      controller.enqueue({ type: "text-start", id: "t1" });
      controller.enqueue({ type: "text-delta", id: "t1", delta: text });
      controller.enqueue({ type: "text-end", id: "t1" });
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 2, text: 2, reasoning: 0 },
        },
      });
      controller.close();
    },
  });
}

function openrouterProvider(params: DoStreamParams) {
  return (
    params.providerOptions?.openrouter as
      | { provider?: { order?: string[]; ignore?: string[]; only?: string[] } }
      | undefined
  )?.provider;
}

const baseProviderOptions = {
  openrouter: {
    provider: {
      ...DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING,
      zdr: true,
      require_parameters: true,
    },
  },
};

afterEach(() => {
  jest.useRealTimers();
});

describe("DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING", () => {
  it("keeps morph/fp8 first and places fast backup providers ahead of inference-net and reka", () => {
    const { order } = DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING;
    expect(order[0]).toBe("morph/fp8");
    const inferenceNetIndex = order.indexOf("inference-net/fp8");
    const rekaIndex = order.indexOf("reka");
    expect(inferenceNetIndex).toBeGreaterThan(-1);
    expect(rekaIndex).toBeGreaterThan(-1);
    for (const fast of [
      "fireworks/spot",
      "together/spot",
      "modal",
      "fireworks",
      "baseten",
      "together",
    ]) {
      expect(order.indexOf(fast)).toBeGreaterThan(0);
      expect(order.indexOf(fast)).toBeLessThan(inferenceNetIndex);
      expect(order.indexOf(fast)).toBeLessThan(rekaIndex);
    }
  });
});

describe("skipOpenRouterProviderFamily", () => {
  it("strips every variant of the skipped family while preserving existing ignore entries and options", () => {
    const params = {
      prompt: [],
      providerOptions: {
        openrouter: {
          provider: {
            order: ["fireworks/spot", "modal", "fireworks", "baseten"],
            ignore: ["morph"],
            allow_fallbacks: true,
            zdr: true,
          },
        },
      },
    } as unknown as DoStreamParams;

    const rewritten = skipOpenRouterProviderFamily(params, "fireworks", {
      requireHeadMatch: true,
    });
    expect(rewritten).toBeDefined();
    expect(rewritten?.skippedProvider).toBe("fireworks");
    expect(rewritten?.nextProvider).toBe("modal");
    expect(openrouterProvider(rewritten!.nextParams)).toEqual({
      order: ["modal", "baseten"],
      ignore: ["morph", "fireworks"],
      allow_fallbacks: true,
      zdr: true,
    });
  });

  it("returns undefined when pinned via only or when no alternate provider remains", () => {
    const pinned = {
      prompt: [],
      providerOptions: {
        openrouter: {
          provider: { order: ["morph/fp8", "modal"], only: ["morph/fp8"] },
        },
      },
    } as unknown as DoStreamParams;
    expect(skipOpenRouterProviderFamily(pinned, "morph")).toBeUndefined();

    const single = {
      prompt: [],
      providerOptions: {
        openrouter: {
          provider: { order: ["morph/fp8"] },
        },
      },
    } as unknown as DoStreamParams;
    expect(skipOpenRouterProviderFamily(single, "morph")).toBeUndefined();
  });
});

describe("withFlashFirstChunkFailover", () => {
  it("aborts a hung response past timeoutMs and hops to the next fast provider", async () => {
    jest.useFakeTimers();
    const calls: DoStreamParams[] = [];
    const abortedSignals: boolean[] = [];
    const failovers: FlashFirstChunkFailoverDetails[] = [];

    const doStream = jest.fn<
      ReturnType<MockV3Model["doStream"]>,
      [DoStreamParams]
    >((params) => {
      calls.push(params);
      if (calls.length === 1) {
        return new Promise((_resolve, reject) => {
          params.abortSignal?.addEventListener(
            "abort",
            () => {
              abortedSignals.push(true);
              reject(params.abortSignal?.reason);
            },
            { once: true },
          );
        });
      }
      return Promise.resolve({ stream: makeTextStream("from-fireworks") });
    });

    const model = withFlashFirstChunkFailover(makeFlashModel(doStream), {
      timeoutMs: FLASH_FIRST_CHUNK_TIMEOUT_MS,
      onFailover: (details) => failovers.push(details),
    });

    const result = streamText({
      model,
      providerOptions: baseProviderOptions,
      prompt: "check",
      maxRetries: 0,
    });
    const textPromise = result.text;

    await jest.advanceTimersByTimeAsync(FLASH_FIRST_CHUNK_TIMEOUT_MS - 1);
    expect(calls).toHaveLength(1);
    expect(abortedSignals).toEqual([]);
    expect(failovers).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(1);
    await expect(textPromise).resolves.toBe("from-fireworks");

    expect(calls).toHaveLength(2);
    expect(abortedSignals).toEqual([true]);
    expect(openrouterProvider(calls[0])?.order?.[0]).toBe("morph/fp8");
    expect(openrouterProvider(calls[1])?.order?.[0]).toBe("fireworks/spot");
    expect(openrouterProvider(calls[1])?.order).not.toContain("morph/fp8");
    expect(openrouterProvider(calls[1])?.ignore).toEqual(["morph"]);
    expect(failovers).toEqual([
      expect.objectContaining({
        attempt: 1,
        skippedProvider: "morph",
        nextProvider: "fireworks/spot",
        phase: "response",
        timeoutMs: FLASH_FIRST_CHUNK_TIMEOUT_MS,
      }),
    ]);
  });

  it("buffers setup-only parts and fails over cleanly when a provider stalls before the first substantive chunk", async () => {
    jest.useFakeTimers();
    const calls: DoStreamParams[] = [];
    const failovers: FlashFirstChunkFailoverDetails[] = [];
    let attempt1Cancelled = false;

    const doStream = jest.fn<
      ReturnType<MockV3Model["doStream"]>,
      [DoStreamParams]
    >((params) => {
      calls.push(params);
      if (calls.length === 1) {
        let pulled = 0;
        return Promise.resolve({
          stream: new ReadableStream<StreamPart>({
            pull(controller) {
              pulled += 1;
              if (pulled === 1) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                return;
              }
              if (pulled === 2) {
                controller.enqueue({
                  type: "response-metadata",
                  id: "gen-stalled-morph",
                  modelId: DEEPSEEK_1214_SLUG,
                  timestamp: new Date(0),
                });
                return;
              }
              return new Promise(() => {});
            },
            cancel() {
              attempt1Cancelled = true;
            },
          }),
        });
      }
      return Promise.resolve({ stream: makeTextStream("from-backup") });
    });

    const model = withFlashFirstChunkFailover(
      makeFlashModel(doStream, { modelId: DEEPSEEK_1017_SLUG }),
      {
        timeoutMs: 15_000,
        onFailover: (details) => failovers.push(details),
      },
    );

    const result = streamText({
      model,
      providerOptions: baseProviderOptions,
      prompt: "check",
      maxRetries: 0,
    });
    const textPromise = result.text;

    await jest.advanceTimersByTimeAsync(15_000);
    await expect(textPromise).resolves.toBe("from-backup");
    await expect(result.response).resolves.toMatchObject({
      id: "gen-from-backup",
    });

    expect(attempt1Cancelled).toBe(true);
    expect(calls).toHaveLength(2);
    expect(failovers).toEqual([
      expect.objectContaining({
        attempt: 1,
        skippedProvider: "morph",
        nextProvider: "fireworks/spot",
        phase: "chunk",
      }),
    ]);
  });

  it("caps failovers at maxFailovers and allows the final attempt to wait past timeoutMs", async () => {
    jest.useFakeTimers();
    const calls: DoStreamParams[] = [];

    const doStream = jest.fn<
      ReturnType<MockV3Model["doStream"]>,
      [DoStreamParams]
    >((params) => {
      calls.push(params);
      if (calls.length <= 2) {
        return new Promise((_resolve, reject) => {
          params.abortSignal?.addEventListener(
            "abort",
            () => reject(params.abortSignal?.reason),
            { once: true },
          );
        });
      }
      return new Promise((resolve) => {
        setTimeout(() => {
          resolve({ stream: makeTextStream("from-together") });
        }, 25_000);
      });
    });

    const model = withFlashFirstChunkFailover(makeFlashModel(doStream), {
      timeoutMs: 15_000,
      maxFailovers: 2,
    });

    const result = streamText({
      model,
      providerOptions: baseProviderOptions,
      prompt: "check",
      maxRetries: 0,
    });
    const textPromise = result.text;

    await jest.advanceTimersByTimeAsync(15_000);
    await jest.advanceTimersByTimeAsync(15_000);
    await jest.advanceTimersByTimeAsync(25_000);

    await expect(textPromise).resolves.toBe("from-together");
    expect(calls).toHaveLength(3);
    expect(openrouterProvider(calls[0])?.order?.[0]).toBe("morph/fp8");
    expect(openrouterProvider(calls[1])?.order?.[0]).toBe("fireworks/spot");
    expect(openrouterProvider(calls[1])?.ignore).toEqual(["morph"]);
    expect(openrouterProvider(calls[2])?.order?.[0]).toBe("together/spot");
    expect(openrouterProvider(calls[2])?.ignore).toEqual([
      "morph",
      "fireworks",
    ]);
    expect(openrouterProvider(calls[2])?.order).not.toContain("fireworks");
  });

  it("disarms the first-chunk timer once substantive output arrives so mid-stream pauses survive", async () => {
    jest.useFakeTimers();
    const failovers: FlashFirstChunkFailoverDetails[] = [];

    const doStream = jest.fn<
      ReturnType<MockV3Model["doStream"]>,
      [DoStreamParams]
    >(async () => {
      let step = 0;
      return {
        stream: new ReadableStream<StreamPart>({
          async pull(controller) {
            step += 1;
            if (step === 1) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              return;
            }
            if (step === 2) {
              controller.enqueue({ type: "text-start", id: "t1" });
              controller.enqueue({
                type: "text-delta",
                id: "t1",
                delta: "part-1-",
              });
              return;
            }
            if (step === 3) {
              await new Promise((resolve) => setTimeout(resolve, 30_000));
              controller.enqueue({
                type: "text-delta",
                id: "t1",
                delta: "part-2",
              });
              controller.enqueue({ type: "text-end", id: "t1" });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: {
                    total: 10,
                    noCache: 10,
                    cacheRead: 0,
                    cacheWrite: 0,
                  },
                  outputTokens: { total: 4, text: 4, reasoning: 0 },
                },
              });
              controller.close();
            }
          },
        }),
      };
    });

    const model = withFlashFirstChunkFailover(makeFlashModel(doStream), {
      timeoutMs: 15_000,
      onFailover: (details) => failovers.push(details),
    });

    const result = streamText({
      model,
      providerOptions: baseProviderOptions,
      prompt: "check",
      maxRetries: 0,
    });
    const textPromise = result.text;

    await jest.advanceTimersByTimeAsync(30_000);
    await expect(textPromise).resolves.toBe("part-1-part-2");
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(failovers).toHaveLength(0);
  });

  it("stops immediately without retrying when the user aborts before the timeout", async () => {
    jest.useFakeTimers();
    const controller = new AbortController();
    const failovers: FlashFirstChunkFailoverDetails[] = [];
    const stopReason = new Error("Stopped by user");

    const doStream = jest.fn<
      ReturnType<MockV3Model["doStream"]>,
      [DoStreamParams]
    >(
      (params) =>
        new Promise((_resolve, reject) => {
          params.abortSignal?.addEventListener(
            "abort",
            () => reject(params.abortSignal?.reason),
            { once: true },
          );
        }),
    );

    const model = withFlashFirstChunkFailover(makeFlashModel(doStream), {
      timeoutMs: 15_000,
      onFailover: (details) => failovers.push(details),
    });

    const observed = model as MockV3Model;
    const pending = observed.doStream({
      prompt: [],
      providerOptions: baseProviderOptions,
      abortSignal: controller.signal,
    });

    await jest.advanceTimersByTimeAsync(5_000);
    controller.abort(stopReason);

    await expect(pending).rejects.toBe(stopReason);
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(failovers).toHaveLength(0);
  });

  it("propagates provider errors before the timeout without swallowing them", async () => {
    const providerError = new Error("HTTP 400 invalid request");
    const doStream = jest.fn<
      ReturnType<MockV3Model["doStream"]>,
      [DoStreamParams]
    >(() => Promise.reject(providerError));

    const model = withFlashFirstChunkFailover(makeFlashModel(doStream), {
      timeoutMs: 15_000,
    });

    await expect(
      (model as MockV3Model).doStream({
        prompt: [],
        providerOptions: baseProviderOptions,
      }),
    ).rejects.toBe(providerError);
    expect(doStream).toHaveBeenCalledTimes(1);
  });

  it("leaves non-Flash models untouched", () => {
    const grok = makeFlashModel(jest.fn(), { modelId: "x-ai/grok-4.6" });
    expect(withFlashFirstChunkFailover(grok)).toBe(grok);
  });

  it("awaits beforeRetry before dispatching a backup attempt and skips the first attempt", async () => {
    jest.useFakeTimers();
    const calls: DoStreamParams[] = [];
    let releaseGate!: () => void;
    const beforeRetry = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseGate = resolve;
        }),
    );

    const doStream = jest.fn<
      ReturnType<MockV3Model["doStream"]>,
      [DoStreamParams]
    >((params) => {
      calls.push(params);
      if (calls.length === 1) {
        return new Promise((_resolve, reject) => {
          params.abortSignal?.addEventListener(
            "abort",
            () => reject(params.abortSignal?.reason),
            { once: true },
          );
        });
      }
      return Promise.resolve({ stream: makeTextStream("after-gate") });
    });

    const model = withFlashFirstChunkFailover(makeFlashModel(doStream), {
      timeoutMs: 15_000,
      beforeRetry,
    });

    const result = streamText({
      model,
      providerOptions: baseProviderOptions,
      prompt: "check",
      maxRetries: 0,
    });
    const textPromise = result.text;

    expect(beforeRetry).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(15_000);
    expect(beforeRetry).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);

    releaseGate();
    await expect(textPromise).resolves.toBe("after-gate");
    expect(calls).toHaveLength(2);
  });
});
