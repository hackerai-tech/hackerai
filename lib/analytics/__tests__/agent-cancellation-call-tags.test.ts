/** @jest-environment node */
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { inference, INFERENCE_CYBER_MODEL_ID } from "@/lib/ai/inference";
import { withProviderModelHistory } from "@/lib/ai/provider-model-history";
import { createOpenRouterPatchFetch } from "@/lib/ai/providers";
import { UsageTracker } from "@/lib/usage-tracker";
import {
  canceledInferenceCallCostEventUuid,
  canceledInferenceCallTagCostEventUuid,
  createAgentCancellationUsage,
  type CanceledCallTarget,
} from "../agent-cancellation-usage";

jest.mock("@/lib/db/actions", () => ({ logUsageRecord: jest.fn() }));

const RUN_ID = "run_canceledcall1";
const REQUEST_ID = "0b6f8f4e-3c1a-4d2b-9e7f-5a6b7c8d9e0f";
const prompt = [
  { role: "user" as const, content: [{ type: "text" as const, text: "hi" }] },
];
const TAG = /^[0-9a-f]{32}$/;

type Sent = { url: string; headers: Headers; signal?: AbortSignal | null };

/** Records each wire request; `respond` decides what the provider does. */
function wire(respond: (sent: Sent, index: number) => Promise<Response>) {
  const sent: Sent[] = [];
  const fetch = jest.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = {
        url: String(input),
        headers: new Headers(init?.headers),
        signal: init?.signal,
      };
      sent.push(request);
      return respond(request, sent.length - 1);
    },
  ) as unknown as typeof globalThis.fetch;
  return { sent, fetch };
}

/** Resolves only when the request is aborted, like a provider before headers. */
const hang = ({ signal }: Sent) =>
  new Promise<Response>((_, reject) =>
    signal?.addEventListener("abort", () => reject(signal.reason)),
  );

/** A 200 SSE stream that sends one chunk, then stays open until aborted. */
const openStream = (sent: Sent, headers: Record<string, string>) => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            id: "chatcmpl-1",
            created: 0,
            model: "served",
            choices: [{ index: 0, delta: { content: "partial" } }],
          })}\n\n`,
        ),
      );
      sent.signal?.addEventListener("abort", () =>
        controller.error(sent.signal?.reason),
      );
    },
  });
  return Promise.resolve(
    new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream", ...headers },
    }),
  );
};

function tracked(model: LanguageModel) {
  const requestRecovery = jest.fn(async (_target: CanceledCallTarget) => {});
  const usage = createAgentCancellationUsage({
    runId: RUN_ID,
    requestRecovery,
  });
  const entries: { timestamp: string }[] = [];
  const wrapped = withProviderModelHistory(model, {
    configured: "synthetic",
    generationStep: 1,
    onStart: (entry) => entries.push(entry),
    observeUsage: usage.beginLeg().observeUsage,
  });
  if (typeof wrapped === "string") throw new Error("Expected a model");
  return {
    wrapped,
    entries,
    requestRecovery,
    measure: () => usage.measure(new UsageTracker(), "synthetic", true),
  };
}

/** Start a stream, read what arrives, then cancel it as Stop would. */
async function cancelDuring(
  model: Exclude<LanguageModel, string>,
  { afterHeaders }: { afterHeaders: boolean },
  wait?: () => Promise<unknown>,
) {
  const controller = new AbortController();
  const streaming = Promise.resolve(
    model.doStream({ prompt, abortSignal: controller.signal }),
  );
  if (afterHeaders) {
    const reader = (await streaming).stream.getReader();
    await reader.read();
    controller.abort();
    await reader.read().catch(() => undefined);
    return;
  }
  await wait?.();
  controller.abort();
  await streaming.catch(() => undefined);
}

const previousOpenRouterKey = process.env.OPENROUTER_API_KEY;
beforeEach(() => {
  process.env.OPENROUTER_API_KEY = "test-only";
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  if (previousOpenRouterKey === undefined)
    delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = previousOpenRouterKey;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe("OpenRouter", () => {
  const openrouter = (fetch: typeof globalThis.fetch) =>
    createOpenRouter({
      apiKey: "test-only",
      fetch: createOpenRouterPatchFetch(fetch),
    }).chat("synthetic/model");

  it("reports the trace ID it sent for a call canceled before response headers", async () => {
    const provider = wire(hang);
    const { wrapped, requestRecovery, measure } = tracked(
      openrouter(provider.fetch),
    );
    await cancelDuring(wrapped, { afterHeaders: false }, async () => {
      while (!provider.sent.length) await new Promise(setImmediate);
    });

    const [request] = provider.sent;
    const tag = request.headers.get("x-openrouter-trace-trace-id");
    expect(tag).toMatch(TAG);
    expect(request.headers.get("x-openrouter-trace-hacall")).toBe(tag);
    expect(await measure()).toMatchObject({
      usage_canceled_call_source: "unknown",
      usage_canceled_call_provider_cost_dollars: null,
      usage_canceled_call_provider: "openrouter",
      usage_canceled_call_correlation_id: tag,
    });
    // No generation ID, so no delayed lookup: Broadcast carries the match.
    expect(requestRecovery).not.toHaveBeenCalled();
  });

  it("never takes a cost or a lookup from an early-cancel 499 without a generation ID", async () => {
    const provider = wire(() =>
      Promise.resolve(
        Response.json(
          { error: { code: 499, message: "Client closed request" } },
          { status: 499 },
        ),
      ),
    );
    const { wrapped, requestRecovery, measure } = tracked(
      openrouter(provider.fetch),
    );
    await expect(wrapped.doStream({ prompt })).rejects.toThrow();

    // A rejected request served nothing, and a trace is not a receipt.
    const report = await measure();
    expect(report).not.toHaveProperty(
      "usage_canceled_call_provider_cost_dollars",
    );
    expect(report).not.toHaveProperty("usage_canceled_call_correlation_id");
    expect(report).toMatchObject({ usage_known_incurred_cost_dollars: 0 });
    expect(requestRecovery).not.toHaveBeenCalled();
  });

  it("prefers the exact generation ID for the delayed lookup when one arrived", async () => {
    const provider = wire((sent) =>
      openStream(sent, { "x-generation-id": "gen-123-abc" }),
    );
    // The immediate generation lookup finds nothing yet.
    jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 404 }));
    const { wrapped, requestRecovery, measure } = tracked(
      openrouter(provider.fetch),
    );
    await cancelDuring(wrapped, { afterHeaders: true });

    const report = await measure();
    expect(requestRecovery.mock.calls).toEqual([
      [{ generation_id: "gen-123-abc" }],
    ]);
    expect(report.usage_canceled_call_correlation_id).toBe(
      provider.sent[0].headers.get("x-openrouter-trace-trace-id"),
    );
  });

  it("leaves untracked traffic, such as Ask, untagged", async () => {
    const provider = wire((sent) => openStream(sent, {}));
    const wrapped = withProviderModelHistory(openrouter(provider.fetch), {
      configured: "synthetic",
      generationStep: 1,
      onStart: jest.fn(),
    });
    if (typeof wrapped === "string") throw new Error("Expected a model");
    await cancelDuring(wrapped, { afterHeaders: true });
    expect([...provider.sent[0].headers.keys()]).not.toEqual(
      expect.arrayContaining([
        "x-openrouter-trace-trace-id",
        "x-openrouter-trace-hacall",
      ]),
    );
  });
});

describe("direct Inference", () => {
  const unavailable = () =>
    Promise.resolve(
      Response.json(
        { error: { message: "busy", code: "capacity_exceeded" } },
        { status: 503 },
      ),
    );

  it("tags the fallback revision apart and hands its exact request ID to the delayed lookup", async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, "random").mockReturnValue(0);
    const provider = wire((sent, index) =>
      index === 0
        ? unavailable()
        : openStream(sent, { "x-request-id": REQUEST_ID }),
    );
    jest.spyOn(globalThis, "fetch").mockImplementation(provider.fetch);
    const { wrapped, entries, requestRecovery, measure } = tracked(
      inference(INFERENCE_CYBER_MODEL_ID),
    );
    const canceled = cancelDuring(wrapped, { afterHeaders: true });
    await jest.advanceTimersByTimeAsync(1_000);
    await canceled;

    const tags = provider.sent.map(({ headers }) =>
      headers.get("x-inference-task-id"),
    );
    expect(provider.sent.map(({ url }) => new URL(url).host)).toEqual([
      "api.inference.net",
      "api.inference.net",
    ]);
    expect(tags[0]).toMatch(TAG);
    expect(tags[1]).toMatch(TAG);
    expect(tags[1]).not.toBe(tags[0]);
    expect(await measure()).toMatchObject({
      usage_canceled_call_source: "unknown",
      usage_canceled_call_provider: "inference",
      usage_canceled_call_correlation_id: tags[1],
      usage_canceled_call_cost_recovery_requested: true,
      usage_canceled_call_recovery_id: canceledInferenceCallCostEventUuid(
        RUN_ID,
        REQUEST_ID,
      ),
    });
    expect(requestRecovery.mock.calls).toEqual([
      [
        {
          inference_request_id: REQUEST_ID,
          inference_sent_at: entries[0].timestamp,
        },
      ],
    ]);
  });

  it("reports no correlation for a rejected request canceled during the fallback wait", async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, "random").mockReturnValue(0);
    const provider = wire(unavailable);
    jest.spyOn(globalThis, "fetch").mockImplementation(provider.fetch);
    const { wrapped, requestRecovery, measure } = tracked(
      inference(INFERENCE_CYBER_MODEL_ID),
    );
    await cancelDuring(wrapped, { afterHeaders: false }, () =>
      jest.advanceTimersByTimeAsync(500),
    );

    expect(provider.sent).toHaveLength(1);
    const report = await measure();
    expect(report).toMatchObject({ usage_canceled_call_source: "unknown" });
    expect(report).not.toHaveProperty("usage_canceled_call_correlation_id");
    expect(requestRecovery).not.toHaveBeenCalled();
  });

  it("looks up a call canceled before response headers by the task ID it was sent with", async () => {
    const provider = wire(hang);
    jest.spyOn(globalThis, "fetch").mockImplementation(provider.fetch);
    const { wrapped, entries, requestRecovery, measure } = tracked(
      inference(INFERENCE_CYBER_MODEL_ID),
    );
    await cancelDuring(wrapped, { afterHeaders: false }, async () => {
      while (!provider.sent.length) await new Promise(setImmediate);
    });

    const tag = provider.sent[0].headers.get("x-inference-task-id");
    expect(tag).toMatch(TAG);
    // The metadata header is not kept on direct API records.
    expect(
      [...provider.sent[0].headers.keys()].filter((name) =>
        name.startsWith("x-inference-metadata-"),
      ),
    ).toEqual([]);
    const reports = [await measure(), await measure()];
    for (const report of reports)
      expect(report).toMatchObject({
        usage_canceled_call_source: "unknown",
        usage_canceled_call_provider_cost_dollars: null,
        usage_canceled_call_correlation_id: tag,
        usage_canceled_call_cost_recovery_requested: true,
        usage_canceled_call_recovery_id: canceledInferenceCallTagCostEventUuid(
          RUN_ID,
          tag!,
        ),
      });
    expect(requestRecovery.mock.calls).toEqual([
      [{ inference_call_tag: tag, inference_sent_at: entries[0].timestamp }],
    ]);
  });

  it("looks up a pre-header fallback request by its own tag, never the rejected one", async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, "random").mockReturnValue(0);
    const provider = wire((sent, index) =>
      index === 0 ? unavailable() : hang(sent),
    );
    jest.spyOn(globalThis, "fetch").mockImplementation(provider.fetch);
    const { wrapped, requestRecovery, measure } = tracked(
      inference(INFERENCE_CYBER_MODEL_ID),
    );
    await cancelDuring(wrapped, { afterHeaders: false }, async () => {
      for (let waited = 0; provider.sent.length < 2 && waited < 5_000;)
        waited += await jest.advanceTimersByTimeAsync(100).then(() => 100);
    });

    const [rejected, fallback] = provider.sent.map(({ headers }) =>
      headers.get("x-inference-task-id"),
    );
    expect(fallback).not.toBe(rejected);
    await measure();
    expect(requestRecovery.mock.calls).toEqual([
      [expect.objectContaining({ inference_call_tag: fallback })],
    ]);
  });

  it("leaves untracked traffic untagged", async () => {
    const provider = wire((sent) =>
      openStream(sent, { "x-request-id": REQUEST_ID }),
    );
    jest.spyOn(globalThis, "fetch").mockImplementation(provider.fetch);
    await cancelDuring(inference(INFERENCE_CYBER_MODEL_ID), {
      afterHeaders: true,
    });
    expect(provider.sent[0].headers.has("x-inference-task-id")).toBe(false);
  });
});
