/** @jest-environment node */
import { streamText, tool, type LanguageModel } from "ai";
import type { PostHog } from "posthog-node";
import { z } from "zod";
import { withProviderModelHistory } from "@/lib/ai/provider-model-history";
import { UsageTracker } from "@/lib/usage-tracker";
import { createAgentCancellationUsage } from "../agent-cancellation-usage";
import { createAgentRunReporting } from "../agent-run-reporting";

jest.mock("@/lib/db/actions", () => ({ logUsageRecord: jest.fn() }));

const model = "synthetic";
const id = "gen-123-abc";
const metadata = { type: "response-metadata", id };
const finish = {
  type: "finish",
  finishReason: { unified: "tool-calls", raw: "tool_calls" },
  usage: {
    inputTokens: { total: 12, noCache: 10, cacheRead: 2, cacheWrite: 0 },
    outputTokens: { total: 3, text: 3, reasoning: 0 },
    raw: {
      cost: 0.01,
      is_byok: true,
      cost_details: { upstream_inference_cost: 0.03 },
      private: "never export",
    },
  },
};

function setup() {
  const observer = createAgentCancellationUsage();
  const tracker = new UsageTracker();
  tracker.recordModelCall();
  const leg = observer.beginLeg();
  const adapter = (
    parts: unknown[],
    provider = "openrouter.chat",
    onSettled: () => void = jest.fn(),
    active = leg,
  ) => {
    const wrapped = withProviderModelHistory(
      {
        specificationVersion: "v3",
        provider,
        modelId: model,
        supportedUrls: {},
        doGenerate: jest.fn(),
        doStream: jest.fn(async () => ({
          stream: new ReadableStream({
            start(controller) {
              for (const part of parts) controller.enqueue(part);
              controller.close();
            },
          }),
        })),
      } satisfies LanguageModel,
      {
        configured: model,
        generationStep: 1,
        onStart: jest.fn(),
        onSettled,
        observeUsage: active.observeUsage,
      },
    );
    if (typeof wrapped === "string") throw new Error("Expected adapter");
    return wrapped;
  };
  async function read(...args: Parameters<typeof adapter>) {
    const reader = (
      await adapter(...args).doStream({ prompt: [] })
    ).stream.getReader();
    while (!(await reader.read()).done) {
      /* drain the actual middleware */
    }
  }
  return {
    observer,
    tracker,
    leg,
    adapter,
    read,
    measure: (canceled = true) => observer.measure(tracker, model, canceled),
  };
}

const previousKey = process.env.OPENROUTER_API_KEY;
beforeEach(() => {
  process.env.OPENROUTER_API_KEY = "test-only";
  jest
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("unexpected request"));
});
afterEach(() => {
  if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = previousKey;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it("reports the first provider receipt while the SDK is waiting on a tool, leaving the ledger untouched", async () => {
  const { adapter, tracker, measure } = setup();
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const controller = new AbortController();
  const step = jest.fn();
  const stream = streamText({
    model: adapter(
      [
        metadata,
        { type: "tool-call", toolCallId: "a", toolName: "lookup", input: "{}" },
        finish,
      ],
      "openrouter",
      () => finished.resolve(),
    ),
    prompt: "test",
    abortSignal: controller.signal,
    tools: {
      lookup: tool({
        inputSchema: z.object({}),
        execute: () => {
          started.resolve();
          return release.promise;
        },
      }),
    },
    onStepFinish: step,
    maxRetries: 0,
  });
  const draining = stream.consumeStream();
  await Promise.all([started.promise, finished.promise]);
  controller.abort();
  try {
    expect(step).not.toHaveBeenCalled();
    const capture = jest.fn();
    const reporting = createAgentRunReporting({
      posthog: { capture } as unknown as PostHog,
      runId: "run_test",
      userId: "test",
      chatId: "chat",
      subscription: "free",
      endpoint: "/api/agent",
    });
    reporting.finalize({ canceled: true, usageMeasurement: await measure() });
    const costs = capture.mock.calls.filter(
      ([event]) => event.event === "hackerai-usage_cost",
    );
    expect(costs).toHaveLength(1);
    expect(costs[0][0].properties).toMatchObject({
      cost_dollars: null,
      cost_accounting_status: "incomplete",
      usage_canceled_call_source: "provider_finish",
      usage_canceled_call_provider_cost_dollars: 0.04,
      usage_model_records: 1,
      usage_known_incurred_cost_dollars: 0.04,
      usage_observed_input_tokens: 12,
      usage_observed_cache_read_tokens: 2,
    });
    expect(JSON.stringify(costs)).not.toMatch(/never export|gen-123-abc/);
    expect(tracker.hasUsage).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    release.resolve("ok");
    await draining;
  }
});

it("joins one exact lookup for concurrent reports and never adds the late SDK step twice", async () => {
  const { read, measure, tracker, leg } = setup();
  await read([metadata, { type: "response-metadata", modelId: "served" }]);
  await measure(false);
  expect(fetch).not.toHaveBeenCalled();
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(Response.json({ data: { id, total_cost: 0.05 } }));
  const pending = Promise.all([measure(), measure()]);
  tracker.accumulateStep({ raw: { cost: 0.05 } }, model);
  leg.stepRecorded();
  for (const result of await pending) {
    expect(result).toMatchObject({
      usage_canceled_call_source: "openrouter_generation",
      usage_known_incurred_cost_dollars: 0.05,
      usage_model_records: 1,
    });
  }
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await measure()).toEqual(tracker.measurementProperties(model));
});

it.each([
  { id: "gen-other", total_cost: 42 },
  { total_cost: 42 },
  { id, total_cost: 0 },
  { id, error: "failed", total_cost: 42 },
])("keeps absent or invalid evidence unknown (%j)", async (data) => {
  const { read, measure } = setup();
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ data }));
  await read([metadata]);
  expect(await measure()).toMatchObject({
    usage_canceled_call_source: "unknown",
    usage_canceled_call_provider_cost_dollars: null,
    usage_model_records: 0,
  });
});

it("rejects untrusted IDs, foreign providers, and callbacks from discarded recovery legs", async () => {
  const { read, measure, observer, leg } = setup();
  await read([{ ...metadata, id: "gen-test?other" }]);
  await measure();
  await read([metadata], "direct.chat");
  await measure();
  await read([{ type: "error", error: { id } }]);
  await measure();
  const retry = observer.beginLeg();
  await read([finish], "direct", jest.fn(), retry);
  await read([metadata]);
  leg.stepRecorded();
  expect(await measure()).toMatchObject({
    usage_canceled_call_provider_cost_dollars: 0.04,
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("stops waiting for a slow generation record and reports no invented charge", async () => {
  jest.useFakeTimers();
  const { read, measure } = setup();
  await read([metadata]);
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest
    .mocked(fetch)
    .mockImplementationOnce(
      (_, init) =>
        new Promise((_, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("timeout")),
          ),
        ),
    );
  const result = measure();
  await jest.advanceTimersByTimeAsync(1000);
  expect(await result).toMatchObject({
    usage_canceled_call_provider_cost_dollars: null,
    usage_model_records: 0,
  });
});
