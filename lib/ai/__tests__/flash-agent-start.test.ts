/** @jest-environment node */
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { streamText } from "ai";
import { createOpenRouterPatchFetch } from "../providers";
import { buildProviderOptions } from "@/lib/api/chat-stream-helpers";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { recordFlashTimeoutRecovery } from "../flash-provider-health";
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
// Keep the shadow write out of real Redis health state.
jest.mock("../flash-provider-health", () => ({
  ...jest.requireActual("../flash-provider-health"),
  recordFlashTimeoutRecovery: jest.fn(),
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
  jest.mocked(recordFlashTimeoutRecovery).mockResolvedValue(true);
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
  expect(phLogger.event).toHaveBeenCalledTimes(2);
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

describe("timeout recovery shadow", () => {
  type Backup = {
    delayMs?: number;
    deltas?: string[];
    status?: number;
    onRequest?: () => void;
  };
  const sse = (deltas: string[]) => {
    const base = { id: gen, created: 0, model: DEEPSEEK_1214_SLUG };
    return new Response(
      [
        ...deltas.map((content) => ({
          ...base,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content },
              finish_reason: null,
            },
          ],
        })),
        {
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
        },
      ]
        .map((c) => "data: " + JSON.stringify(c) + "\n\n")
        .join("") + "data: [DONE]\n\n",
      {
        headers: {
          "content-type": "text/event-stream",
          "x-generation-id": gen,
        },
      },
    );
  };
  const shadows = () =>
    jest
      .mocked(phLogger.event)
      .mock.calls.filter(
        ([name]) => name === "agent_flash_timeout_recovery_shadow",
      );

  // One list per adapter call. Each entry answers an attempt or stalls until abort.
  async function stream(
    responses: ("stall" | "stall-after-headers" | Backup)[][],
    { signal = options.signal, bypass = false, singleBackup = false } = {},
  ) {
    // Keep Date frozen so the timer firing, not elapsed time, triggers failover.
    jest.useFakeTimers({ doNotFake: ["Date"] });
    redis.get.mockResolvedValue(bypass ? now + 300000 : null);
    const bodies: { provider: { order: string[]; ignore?: string[] } }[] = [];
    const queue = responses.flat();
    const adapter = createOpenRouter({
      apiKey: "example",
      fetch: createOpenRouterPatchFetch(async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        const next = queue.shift() ?? {};
        if (next === "stall-after-headers") {
          return new Response(new ReadableStream(), {
            headers: {
              "content-type": "text/event-stream",
              "x-generation-id": "gen-slow",
            },
          });
        }
        if (next === "stall")
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
          });
        next.onRequest?.();
        now += next.delayMs ?? 0;
        if (next.status) return new Response(null, { status: next.status });
        return sse(next.deltas ?? ["fast-backup"]);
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
        cacheSessionId: "session-shadow",
      },
    );
    if (singleBackup && providerOptions.openrouter) {
      Object.assign(providerOptions.openrouter, {
        provider: { order: ["morph/fp8", "fireworks/spot"] },
      });
    }
    await jest.advanceTimersByTimeAsync(0);
    const timedOutAt = now;
    const texts: (string | undefined)[] = [];
    for (let call = 0; call < responses.length; call++) {
      const result = streamText({
        model: monitor.wrap(adapter, {
          configured: options.selectedModel,
          generationStep: 1,
          onStart: jest.fn(),
        }),
        providerOptions,
        abortSignal: signal,
        prompt: "sample",
        maxRetries: 0,
      });
      const text = result.text.catch(() => undefined);
      for (const attempt of responses[call]) {
        if (typeof attempt === "string")
          await jest.advanceTimersByTimeAsync(FLASH_FIRST_CHUNK_TIMEOUT_MS);
      }
      texts.push(await text);
    }
    return { texts, bodies, monitor, timedOutAt };
  }

  afterEach(() => {
    jest.useRealTimers();
  });

  it("observes a chunk timeout even when the original receipt is unavailable", async () => {
    jest
      .mocked(globalThis.fetch)
      .mockResolvedValueOnce(Response.json({ data: { id: "gen-slow" } }));
    const { texts, monitor } = await stream([
      ["stall-after-headers", { delayMs: 3107 }],
    ]);
    await monitor.drain();
    expect(texts).toEqual(["fast-backup"]);
    expect(phLogger.event).toHaveBeenCalledWith(
      "agent_flash_provider_attempts",
      expect.objectContaining({
        call_index: 1,
        receipt: "unavailable",
        failover_aborted: true,
      }),
    );
    expect(shadows()).toEqual([
      [
        "agent_flash_timeout_recovery_shadow",
        expect.objectContaining({
          phase: "chunk",
          backup_first_chunk_ms: 3107,
        }),
      ],
    ]);
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it("fails over when Morph stalls on step 1 without writing unattributed health data, and labels the backup receipt", async () => {
    const { texts, monitor, bodies } = await stream([["stall", {}]]);
    await monitor.drain();
    expect(texts).toEqual(["fast-backup"]);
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

  it("observes a quick backup even when it is the last provider left", async () => {
    const { texts, monitor } = await stream([["stall", {}]], {
      singleBackup: true,
    });
    await monitor.drain();
    expect(texts).toEqual(["fast-backup"]);
    expect(shadows()).toHaveLength(1);
  });

  it.each([0, 5000])(
    "observes a Morph timeout followed by backup output %i ms later without blocking, replacing or replaying the stream",
    async (delayMs) => {
      let release!: (value: boolean) => void;
      jest.mocked(recordFlashTimeoutRecovery).mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const { texts, bodies, monitor, timedOutAt } = await stream([
        ["stall", { delayMs, deltas: ["", "fast-backup"] }],
      ]);
      // The stream finished while the shadow write was still pending.
      expect(texts).toEqual(["fast-backup"]);
      expect(bodies).toHaveLength(2);
      expect(bodies[1].provider.order[0]).toBe("fireworks/spot");
      expect(shadows()).toHaveLength(0);
      expect(recordFlashTimeoutRecovery).toHaveBeenCalledWith(
        "test",
        options.userId,
        timedOutAt,
      );
      release(true);
      await monitor.drain();
      expect(shadows()).toEqual([
        [
          "agent_flash_timeout_recovery_shadow",
          {
            userId: options.userId,
            trigger_run_id: options.runId,
            subscription_tier: "pro",
            flag_key: "agent-flash-morph-bypass-v1",
            $process_person_profile: false,
            call_index: 1,
            backup_first_chunk_ms: delayMs,
            would_open: true,
            phase: "response",
          },
        ],
      ]);
      expect(recordFlashTimeoutRecovery).toHaveBeenCalledTimes(1);
      // No real Morph health write from the timeout or the shadow.
      expect(redis.eval).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["unavailable", () => Promise.resolve(null)],
    ["failing", () => Promise.reject(new Error("offline"))],
    [
      "throwing",
      () => {
        throw new Error("offline");
      },
    ],
  ] as const)(
    "reports would_open null when the shadow helper is %s",
    async (_label, impl) => {
      jest
        .mocked(recordFlashTimeoutRecovery)
        .mockImplementationOnce(impl as () => Promise<boolean | null>);
      const { texts, monitor } = await stream([["stall", {}]]);
      await monitor.drain();
      expect(texts).toEqual(["fast-backup"]);
      expect(shadows()).toEqual([
        [
          "agent_flash_timeout_recovery_shadow",
          expect.objectContaining({ would_open: null }),
        ],
      ]);
    },
  );

  it.each<[string, ("stall" | Backup)[][], boolean]>([
    ["a slow backup", [["stall", { delayMs: 5001 }]], false],
    ["a terminal-only backup", [["stall", { deltas: [] }]], false],
    ["an empty-delta backup", [["stall", { deltas: [""] }]], false],
    ["a backup error", [["stall", { status: 500 }]], false],
    ["a later failover", [["stall", "stall", {}]], false],
    ["a later call", [[{}], ["stall", {}]], false],
    ["a bypassed dispatch", [["stall", {}]], true],
  ])("does not observe %s", async (_label, responses, bypass) => {
    jest.spyOn(console, "error").mockImplementation(() => {}); // backup error
    const { bodies, monitor } = await stream(responses, { bypass });
    await monitor.drain();
    expect(bodies).toHaveLength(responses.flat().length);
    expect(recordFlashTimeoutRecovery).not.toHaveBeenCalled();
    expect(shadows()).toHaveLength(0);
  });

  it("does not observe a backup the user stopped before its first chunk", async () => {
    const stop = new AbortController();
    const { texts, monitor } = await stream(
      [["stall", { onRequest: () => stop.abort(new Error("Stopped")) }]],
      { signal: stop.signal },
    );
    await monitor.drain();
    expect(texts).toEqual([undefined]);
    expect(recordFlashTimeoutRecovery).not.toHaveBeenCalled();
    expect(shadows()).toHaveLength(0);
  });
});
