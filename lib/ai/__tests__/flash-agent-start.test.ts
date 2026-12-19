/** @jest-environment node */
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { streamText } from "ai";
import { createOpenRouterPatchFetch } from "../providers";
import { buildProviderOptions } from "@/lib/api/chat-stream-helpers";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import {
  recordFlashTimeoutRecovery,
  recordFlashStartWait,
} from "../flash-provider-health";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { observeFlashStart, recordRouterRecovery } from "../flash-start-shadow";
import {
  DEEPSEEK_1017_MODEL_KEY,
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_1214_SLUG,
  DEEPSEEK_1214_CANONICAL_SLUG,
} from "@/lib/experiments/paid-deepseek-1017";
import {
  createFlashAgentStart,
  collectFlashStartReceipt,
  type FlashStartReceipt,
} from "../flash-agent-start";
import { FLASH_FIRST_CHUNK_TIMEOUT_MS } from "../flash-first-chunk-failover";

jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/lib/db/actions", () => ({}));
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
  phLogger: { event: jest.fn() },
}));
jest.mock("@/lib/rate-limit/redis", () => ({ createRedisClient: jest.fn() }));

jest.mock("../flash-provider-health", () => ({
  ...jest.requireActual("../flash-provider-health"),
  recordFlashTimeoutRecovery: jest.fn(async () => false),
  recordFlashStartWait: jest.fn(async () => true),
}));
const redis = { get: jest.fn(), eval: jest.fn() };
const flag = jest.mocked(getPostHogBooleanFlagDecisionForUser);
const options = {
  userId: "user-example",
  runId: "run_example",
  selectedModel: DEEPSEEK_1017_MODEL_KEY,
  subscription: "pro" as const,
  environment: "test",
  interactive: true,
  enqueueReceipt: jest.fn((payload: FlashStartReceipt) =>
    collectFlashStartReceipt(payload, "test", false),
  ),
  signal: new AbortController().signal,
};
const gen = "gen-test";
const realKey = process.env.OPENROUTER_API_KEY;
let now: number;
beforeEach(() => {
  jest.clearAllMocks();
  now = Date.now();
  jest.spyOn(Date, "now").mockImplementation(() => now);
  process.env.OPENROUTER_API_KEY = "example";
  jest
    .mocked(createRedisClient)
    .mockReturnValue(redis as unknown as ReturnType<typeof createRedisClient>);
  redis.get.mockResolvedValue(now + 300000);
  redis.eval.mockResolvedValue(1);
  flag.mockResolvedValue(true);
  jest.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      data: {
        id: gen,
        provider_name: "InferenceNet",
        provider_responses: [
          {
            provider_name: "Morph",
            status: 429,
            latency: 21000,
            model_permaslug: DEEPSEEK_1214_CANONICAL_SLUG,
          },
          {
            provider_name: "InferenceNet",
            status: 200,
            latency: 450,
            model_permaslug: DEEPSEEK_1214_SLUG,
          },
        ],
      },
    }),
  );
});
afterEach(() => {
  jest.restoreAllMocks();
  if (realKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = realKey;
});

async function setup(signal = options.signal, waitMs = 21450) {
  const bodies: {
    model: string;
    models: string[];
    provider: { order: string[]; ignore?: string[] };
  }[] = [];
  const adapter = createOpenRouter({
    apiKey: "example",
    fetch: createOpenRouterPatchFetch(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      now += waitMs;
      const base = { id: gen, created: 0, model: DEEPSEEK_1214_SLUG };
      const chunks = [
        {
          ...base,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "done" },
              finish_reason: null,
            },
          ],
        },
        {
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
        },
      ];
      return new Response(
        chunks.map((c) => "data: " + JSON.stringify(c) + "\n\n").join("") +
          "data: [DONE]\n\n",
        {
          headers: {
            "content-type": "text/event-stream",
            "x-generation-id": gen,
          },
        },
      );
    }),
  })(DEEPSEEK_1017_SLUG);
  const monitor = createFlashAgentStart({ ...options, signal })!;
  const providerOptions = buildProviderOptions(
    true,
    options.userId,
    options.selectedModel,
    "agent",
    {
      requestedModelSlug: DEEPSEEK_1017_SLUG,
      subscription: "pro",
      selectedModelOverride: "hackerai-pro",
      ignoredProviderSlugs: ["reka"],
      cacheSessionId: "session-example",
    },
  );
  const run = async (generationStep = 1) => {
    const model = monitor.wrap(adapter, {
      configured: options.selectedModel,
      generationStep,
      onStart: jest.fn(),
    });
    const result = streamText({
      model,
      providerOptions,
      abortSignal: signal,
      prompt: "sample",
      maxRetries: 0,
    });
    expect(await result.text).toBe("done");
  };
  // Simulate run setup completing while the flag resolves.
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { run, bodies, monitor, adapter };
}

it("bypasses only on the first dispatch, preserving request options, recovery exclusions and the original next step", async () => {
  const { run, bodies, monitor } = await setup();
  await run();
  await run();
  await run(2);
  await monitor.drain();
  expect(bodies).toHaveLength(3);
  expect(bodies[0]).toMatchObject({
    model: DEEPSEEK_1214_SLUG,
    session_id: "session-example",
    provider: {
      ignore: ["reka", "morph"],
      require_parameters: true,
      zdr: true,
      allow_fallbacks: true,
    },
  });
  expect(bodies[0].models[0]).toBe(DEEPSEEK_1017_SLUG);
  expect(bodies[0].provider.order[0]).toBe("fireworks/spot");
  expect(bodies[0].provider.order.indexOf("fireworks/spot")).toBeLessThan(
    bodies[0].provider.order.indexOf("inference-net/fp8"),
  );
  expect(bodies[0].provider.order).not.toContain("morph/fp8");
  for (const b of bodies.slice(1)) {
    expect(b.provider.order[0]).toBe("morph/fp8");
    expect(b.provider.ignore).toEqual(["reka"]);
  }
  expect(phLogger.event).toHaveBeenCalledWith(
    "agent_flash_start_dispatched",
    expect.objectContaining({ assigned: true, bypassed: true }),
  );
  expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  expect(redis.eval).not.toHaveBeenCalled();
});

it("attributes a delayed rate limit to the first provider on control and keeps the serving hop", async () => {
  flag.mockResolvedValue(false);
  redis.get.mockResolvedValue(null);
  const { run, bodies, monitor } = await setup();
  await run();
  await monitor.drain();
  expect(bodies[0].provider.order[0]).toBe("morph/fp8");
  expect(phLogger.event).toHaveBeenCalledWith(
    "agent_flash_provider_attempts",
    expect.objectContaining({
      receipt: "verified",
      first_provider: "Morph",
      first_status: 429,
      first_latency_ms: 21000,
      slow_hop_at_ms: now - 450,
      serving_provider: "InferenceNet",
      opened_bypass: true,
      attempts: [
        expect.objectContaining({ status: 429 }),
        expect.objectContaining({ latency_ms: 450, selected: true }),
      ],
    }),
  );
  expect(recordFlashTimeoutRecovery).toHaveBeenCalledWith(
    "test",
    options.userId,
    now - 450,
  );
  expect(phLogger.event).toHaveBeenCalledWith(
    "agent_flash_timeout_recovery_shadow",
    expect.objectContaining({
      source: "router_receipt",
      backup_first_chunk_ms: 450,
      would_open: false,
    }),
  );
  expect(redis.eval).toHaveBeenCalledWith(
    expect.any(String),
    expect.any(Array),
    [expect.stringMatching(/^[a-f0-9]{64}$/), now - 450],
  );
});

it.each(["unknown", "control", "expired", "unavailable"])(
  "keeps the default order when %s and counts a missing lookup as unknown",
  async (reason) => {
    if (reason === "unknown") flag.mockRejectedValueOnce(new Error("offline"));
    if (reason === "control") flag.mockResolvedValue(false);
    if (reason === "expired") redis.get.mockResolvedValue(now - 1);
    if (reason === "unavailable")
      redis.get.mockRejectedValueOnce(new Error("offline"));
    jest
      .mocked(globalThis.fetch)
      .mockResolvedValueOnce(Response.json({ data: { id: gen } }));
    const { run, bodies, monitor } = await setup();
    await run();
    await monitor.drain();
    expect(bodies[0].provider.order[0]).toBe("morph/fp8");
    expect(redis.eval).not.toHaveBeenCalled();
    expect(phLogger.event).toHaveBeenCalledWith(
      "agent_flash_provider_attempts",
      expect.objectContaining({ receipt: "unavailable" }),
    );
  },
);

it("does not signal on a later slow Morph hop or delay streaming for a lookup", async () => {
  redis.get.mockResolvedValue(null);
  let release!: (v: Response) => void;
  jest.mocked(globalThis.fetch).mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const { run, monitor } = await setup();
  await run();
  release(
    Response.json({
      data: {
        id: gen,
        provider_responses: [
          { provider_name: "Reka", status: 429, latency: 450 },
          {
            provider_name: "Morph",
            status: 200,
            latency: 21000,
            model_permaslug: DEEPSEEK_1214_SLUG,
          },
        ],
      },
    }),
  );
  await monitor.drain();
  expect(redis.eval).not.toHaveBeenCalled();
  expect(phLogger.event).toHaveBeenCalledWith(
    "agent_flash_provider_attempts",
    expect.objectContaining({ first_provider: "Reka" }),
  );
});

it("skips lookups for free, non-interactive, stopped and other-model runs", () => {
  for (const other of [
    { interactive: false },
    { subscription: "free" as const },
    { signal: AbortSignal.abort() },
    { selectedModel: "model-inference-cyber" },
  ]) {
    expect(createFlashAgentStart({ ...options, ...other })).toBeUndefined();
  }
  expect(flag).not.toHaveBeenCalled();
  expect(redis.get).not.toHaveBeenCalled();
});

it("does not dispatch if Stop wins the health read", async () => {
  const stop = new AbortController();
  const reason = new Error("Stopped by user");
  const { adapter, monitor, bodies } = await setup(stop.signal);
  redis.get.mockImplementationOnce(() => {
    stop.abort(reason);
    return new Promise(() => {});
  });
  const observed = monitor.wrap(adapter, {
    configured: options.selectedModel,
    generationStep: 1,
    onStart: jest.fn(),
  });
  if (typeof observed === "string") throw new Error("adapter missing");
  await expect(
    observed.doStream({ prompt: [], abortSignal: stop.signal }),
  ).rejects.toBe(reason);
  expect(recordFlashStartWait).not.toHaveBeenCalled();
  expect(bodies).toHaveLength(0);
  expect(phLogger.event).not.toHaveBeenCalled();
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it.each([
  [FLASH_FIRST_CHUNK_TIMEOUT_MS - 1, 21_000, DEEPSEEK_1214_SLUG, false],
  [21_000, FLASH_FIRST_CHUNK_TIMEOUT_MS - 1, DEEPSEEK_1214_SLUG, false],
  [21_000, 21_000, DEEPSEEK_1017_SLUG, false],
  [
    FLASH_FIRST_CHUNK_TIMEOUT_MS,
    FLASH_FIRST_CHUNK_TIMEOUT_MS,
    DEEPSEEK_1214_SLUG,
    true,
  ],
] as const)(
  "checks both the first chunk (%i ms) and first-hop latency (%i ms) for slow successes on %s",
  async (wait, latency, model, signal) => {
    redis.get.mockResolvedValue(null);
    jest.mocked(globalThis.fetch).mockResolvedValueOnce(
      Response.json({
        data: {
          id: gen,
          provider_name: "Morph",
          provider_responses: [
            {
              provider_name: "Morph",
              status: 200,
              model_permaslug: model,
              latency,
            },
          ],
        },
      }),
    );
    const { run, monitor } = await setup(options.signal, wait);
    await run();
    await monitor.drain();
    expect(redis.eval).toHaveBeenCalledTimes(signal ? 1 : 0);
    expect(recordFlashTimeoutRecovery).not.toHaveBeenCalled();
  },
);

it("keeps routing when Redis never replies", async () => {
  const { run, monitor, bodies } = await setup();
  redis.get.mockReturnValueOnce(new Promise(() => {}));
  await run();
  await monitor.drain();
  expect(bodies[0].provider.order[0]).toBe("morph/fp8");
  expect(phLogger.event).toHaveBeenCalledWith(
    "agent_flash_start_dispatched",
    expect.objectContaining({ bypass_active: null, bypassed: false }),
  );
});

it("retries an unpublished generation off the Agent worker and records a single verified result", async () => {
  redis.get.mockResolvedValue(null);
  options.enqueueReceipt.mockResolvedValueOnce(undefined);
  const { run, monitor } = await setup();
  await run();
  await monitor.drain();
  expect(options.enqueueReceipt).toHaveBeenCalledTimes(1);
  const payload = options.enqueueReceipt.mock.calls[0][0];
  expect(payload).toMatchObject({
    generation_id: gen,
    trigger_run_id: options.runId,
    call_index: 1,
  });
  expect(globalThis.fetch).not.toHaveBeenCalled();
  jest
    .mocked(globalThis.fetch)
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  jest.spyOn(console, "warn").mockImplementation(() => {});
  await expect(collectFlashStartReceipt(payload, "test", true)).rejects.toThrow(
    "receipt unavailable",
  );
  expect(redis.eval).not.toHaveBeenCalled();
  expect(phLogger.event).toHaveBeenCalledTimes(1); // dispatch only
  await collectFlashStartReceipt(payload, "test", false);
  expect(redis.eval).toHaveBeenCalledTimes(1);
  expect(
    jest
      .mocked(phLogger.event)
      .mock.calls.filter(([name]) => name === "agent_flash_provider_attempts"),
  ).toHaveLength(1);
  expect(phLogger.event).toHaveBeenLastCalledWith(
    "agent_flash_provider_attempts",
    expect.objectContaining({ receipt: "verified", first_status: 429 }),
  );
});

it("does not block a completed stream or count a missing queue delivery as provider evidence", async () => {
  options.enqueueReceipt.mockRejectedValueOnce(new Error("Unavailable"));
  const { run, monitor } = await setup();
  await run();
  await monitor.drain();
  expect(redis.eval).not.toHaveBeenCalled();
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(phLogger.event).toHaveBeenLastCalledWith(
    "agent_flash_provider_attempts",
    expect.objectContaining({ receipt: "enqueue_failed", generation_id: gen }),
  );
});

it("fails over after 15s when Morph stalls on step 1 without writing unattributed health data, and labels the backup receipt", async () => {
  jest.useFakeTimers();
  redis.get.mockResolvedValue(null);
  const bodies: {
    model: string;
    provider: { order: string[]; ignore?: string[] };
  }[] = [];
  const adapter = createOpenRouter({
    apiKey: "example",
    fetch: createOpenRouterPatchFetch(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        });
      }
      const base = { id: gen, created: 0, model: DEEPSEEK_1214_SLUG };
      const chunks = [
        {
          ...base,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "fast-backup" },
              finish_reason: null,
            },
          ],
        },
        {
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
        },
      ];
      return new Response(
        chunks.map((c) => "data: " + JSON.stringify(c) + "\n\n").join("") +
          "data: [DONE]\n\n",
        {
          headers: {
            "content-type": "text/event-stream",
            "x-generation-id": gen,
          },
        },
      );
    }),
  })(DEEPSEEK_1017_SLUG);

  const monitor = createFlashAgentStart(options)!;
  const providerOptions = buildProviderOptions(
    true,
    options.userId,
    options.selectedModel,
    "agent",
    {
      requestedModelSlug: DEEPSEEK_1017_SLUG,
      subscription: "pro",
      selectedModelOverride: "hackerai-pro",
      cacheSessionId: "session-failover",
    },
  );
  await Promise.resolve();

  const model = monitor.wrap(adapter, {
    configured: options.selectedModel,
    generationStep: 1,
    onStart: jest.fn(),
  });
  const result = streamText({
    model,
    providerOptions,
    abortSignal: options.signal,
    prompt: "sample",
    maxRetries: 0,
  });
  const textPromise = result.text;

  await jest.advanceTimersByTimeAsync(FLASH_FIRST_CHUNK_TIMEOUT_MS);
  await expect(textPromise).resolves.toBe("fast-backup");
  await monitor.drain();
  jest.useRealTimers();

  expect(bodies).toHaveLength(2);
  expect(bodies[0].provider.order[0]).toBe("morph/fp8");
  expect(bodies[1].provider.order[0]).toBe("fireworks/spot");
  expect(bodies[1].provider.ignore).toEqual(["morph"]);
  // No generation ID arrived on attempt 1, so Redis health is not written from a head guess.
  expect(redis.eval).not.toHaveBeenCalled();
  expect(options.enqueueReceipt).toHaveBeenCalledWith(
    expect.objectContaining({
      generation_id: gen,
      call_index: 2,
      bypassed: true,
    }),
  );
  const dispatchCalls = jest
    .mocked(phLogger.event)
    .mock.calls.filter(([name]) => name === "agent_flash_start_dispatched");
  expect(dispatchCalls).toHaveLength(1);
  expect(phLogger.event).toHaveBeenCalledWith(
    "agent_flash_first_chunk_failover",
    expect.objectContaining({
      skipped_provider: "morph",
      next_provider: "fireworks/spot",
      phase: "response",
    }),
  );
});

it("records slow Morph when a verified OpenRouter receipt confirms Morph stalled on a failover-aborted call", async () => {
  redis.get.mockResolvedValue(null);
  await collectFlashStartReceipt(
    {
      userId: options.userId,
      trigger_run_id: options.runId,
      generation_id: gen,
      subscription_tier: options.subscription,
      flag_key: "agent-flash-morph-bypass-v1",
      $process_person_profile: false,
      call_index: 1,
      bypassed: false,
      failover_aborted: true,
      outcome: "aborted",
      duration_ms: FLASH_FIRST_CHUNK_TIMEOUT_MS,
      startedAt: now - FLASH_FIRST_CHUNK_TIMEOUT_MS,
    },
    "test",
    false,
  );
  expect(redis.eval).toHaveBeenCalledTimes(1);
});

describe("initial-route shadow signals", () => {
  const start = {
    userId: options.userId,
    trigger_run_id: options.runId,
    subscription_tier: options.subscription,
    flag_key: "agent-flash-morph-bypass-v1",
  };
  const watch = (signal?: AbortSignal) => {
    const work = new Set<Promise<void>>();
    const observer = observeFlashStart(
      "test",
      start,
      options.signal,
      signal,
      work,
    );
    return { ...observer, done: () => Promise.all(work) };
  };
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("detects a stall before the receipt without claiming a slow original recovered via a backup", async () => {
    const observer = watch();
    await jest.advanceTimersByTimeAsync(14_999);
    expect(recordFlashStartWait).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(recordFlashStartWait).toHaveBeenCalledTimes(1);
    expect(phLogger.event).toHaveBeenCalledWith(
      "agent_flash_start_waiting_shadow",
      expect.objectContaining({ would_open: true }),
    );
    observer.firstChunk(18_000);
    observer.settled("completed");
    await observer.done();
    expect(recordFlashTimeoutRecovery).not.toHaveBeenCalled();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it("ignores early output, a terminal failure and Stop during the wait", async () => {
    const stop = new AbortController();
    watch().firstChunk(900);
    watch().settled("error");
    watch(stop.signal);
    stop.abort();
    await jest.advanceTimersByTimeAsync(15_001);
    expect(recordFlashStartWait).not.toHaveBeenCalled();
    expect(recordFlashTimeoutRecovery).not.toHaveBeenCalled();
  });

  it.each([5000, 5001])(
    "only observes the immediate fast backup (%i ms)",
    async (elapsedMs) => {
      const observer = watch();
      const stop = new AbortController();
      const stopped = watch(stop.signal);
      const later = watch();
      await jest.advanceTimersByTimeAsync(15_000);
      stop.abort();
      stopped.settled("aborted");
      stopped.firstChunk(200);
      later.settled("aborted");
      later.settled("aborted");
      later.firstChunk(200);
      expect(recordFlashTimeoutRecovery).not.toHaveBeenCalled();
      observer.settled("aborted");
      observer.firstChunk(elapsedMs);
      await observer.done();
      expect(recordFlashTimeoutRecovery).toHaveBeenCalledTimes(
        elapsedMs === 5000 ? 1 : 0,
      );
      expect(redis.eval).not.toHaveBeenCalled();
    },
  );

  it("reports an unavailable shadow separately from a negative decision", async () => {
    jest
      .mocked(recordFlashStartWait)
      .mockRejectedValueOnce(new Error("offline"));
    const observer = watch();
    await jest.advanceTimersByTimeAsync(15_000);
    await observer.done();
    expect(phLogger.event).toHaveBeenCalledWith(
      "agent_flash_start_waiting_shadow",
      expect.objectContaining({ would_open: null }),
    );
  });

  it("rejects a slow second hop, a later success and a same-provider recovery", async () => {
    const first = { provider: "Morph", status: 504, latency_ms: 23_000 };
    const backup = {
      provider: "Other",
      status: 200,
      latency_ms: 1000,
      selected: true,
    };
    for (const attempts of [
      [first, { ...backup, latency_ms: 5001 }],
      [first, { ...backup, provider: "Morph" }],
      [first, { ...backup, selected: false, status: 503 }, backup],
    ]) {
      await recordRouterRecovery("test", start, now, attempts);
    }
    expect(recordFlashTimeoutRecovery).not.toHaveBeenCalled();
  });
});
