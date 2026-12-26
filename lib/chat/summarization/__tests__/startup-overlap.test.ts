/** @jest-environment node */
import { MockLanguageModelV3 } from "ai/test";
import type { LanguageModel, UIMessage, UIMessageStreamWriter } from "ai";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

const models = new Map<string, LanguageModel>();
const saveSummary = jest.fn(async (_args: unknown) => undefined);
jest.doMock("server-only", () => ({}));
jest.doMock("@/lib/db/actions", () => ({
  saveChatSummary: saveSummary,
  attachChatSummaryTranscript: async () => true,
}));
jest.doMock("@/lib/ai/providers", () => ({
  myProvider: { languageModel: (name: string) => models.get(name) },
}));
const inferenceConfigured = jest.fn(() => true);
jest.doMock("@/lib/ai/inference", () => ({
  ...jest.requireActual<typeof import("@/lib/ai/inference")>(
    "@/lib/ai/inference",
  ),
  isInferenceConfigured: () => inferenceConfigured(),
}));
const recordEvent = jest.fn();
jest.doMock("@/lib/posthog/server", () => ({
  phLogger: { event: recordEvent },
  getPostHogBooleanFlagDecisionForUser: async () => true,
  getPostHogFeatureFlagVariantForUser: async () => undefined,
}));
const { CompactionModelPolicy } =
  require("../compaction-policy") as typeof import("../compaction-policy");
const { AGENT_SUMMARIZATION_PROMPT, ASK_SUMMARIZATION_PROMPT } =
  require("../prompts") as typeof import("../prompts");
const { checkAndSummarizeIfNeeded, compactModelMessagesInRun } =
  require("../index") as typeof import("../index");
const { UsageTracker } =
  require("@/lib/usage-tracker") as typeof import("@/lib/usage-tracker");

const FIRST = "model-deepseek-v4.1-flash-1214-pro";
const SECOND = "model-inference-cyber";
const THIRD = "model-glm-5.3-flash";
// Distinct sizes, so a total identifies exactly which attempts were charged.
const INPUT_TOKENS = { [FIRST]: 1_000, [SECOND]: 20_000, [THIRD]: 300_000 };
type ModelKey = keyof typeof INPUT_TOKENS;
const NEVER = Number.POSITIVE_INFINITY;

type Reply = "valid" | "empty" | "cut_off" | "missing_sections";
type Plan = {
  ms: number;
  reply?: Reply;
  /** What the provider does when cancelled; some still return a billed result. */
  onCancel?: "reject" | Reply;
  /** What the provider says the call cost, when it says so. */
  cost?: number;
};
type Timed = MockLanguageModelV3 & {
  startedAt?: number;
  canceledAt?: number;
  /** Answers now, so two models can finish in the same synchronous turn. */
  answer?: () => void;
};

const markdown = (mode: "agent" | "ask", body: string) =>
  (mode === "agent" ? AGENT_SUMMARIZATION_PROMPT : ASK_SUMMARIZATION_PROMPT)
    .match(/^## .+$/gm)!
    .map((heading) => `${heading}\n${body}`)
    .join("\n\n");
const response = (
  key: ModelKey,
  reply: Reply,
  mode: "agent" | "ask",
  cost?: number,
) => {
  const body = `written by ${key}`;
  const valid =
    key === THIRD
      ? JSON.stringify(
          Object.fromEntries(
            [...new Set(AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!)].map(
              (heading) => [heading.slice(3), body],
            ),
          ),
        )
      : markdown(mode, body);
  return {
    content: [
      {
        type: "text" as const,
        text:
          reply === "empty"
            ? ""
            : reply === "missing_sections"
              ? "I cannot summarize this."
              : valid,
      },
    ],
    finishReason: {
      unified: reply === "cut_off" ? ("length" as const) : ("stop" as const),
      raw: undefined,
    },
    usage: {
      inputTokens: {
        total: INPUT_TOKENS[key],
        noCache: INPUT_TOKENS[key],
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: { total: 20, text: 20, reasoning: undefined },
      raw: cost === undefined ? undefined : { cost },
    },
    warnings: [],
  };
};

const messages: UIMessage[] = Array.from({ length: 6 }, (_, index) => ({
  id: `synthetic-${index}`,
  role: index % 2 ? "assistant" : "user",
  parts: [{ type: "text", text: `Synthetic state ${index}.` }],
}));
const pressure = {
  reason: "serialized_message_bytes" as const,
  reasons: ["serialized_message_bytes" as const],
  toolResultCount: 0,
  messageCount: 120,
  summarizationMaxTokensOverride: 128_000,
};
const events = (name: string) =>
  recordEvent.mock.calls
    .filter(([event]) => event === name)
    .map(([, properties]) => properties as Record<string, unknown>);

describe("startup summary that outlives its 60 second limit", () => {
  let startedAt: number;
  const elapsed = () => Date.now() - startedAt;

  const install = (key: ModelKey, plan: Plan, mode: "agent" | "ask") => {
    const model: Timed = new MockLanguageModelV3({
      modelId: key,
      doGenerate: ({ abortSignal }) =>
        new Promise((resolve, reject) => {
          model.startedAt = elapsed();
          let done = false;
          model.answer = () => {
            done = true;
            resolve(response(key, plan.reply ?? "valid", mode, plan.cost));
          };
          const timer =
            plan.ms === NEVER ? undefined : setTimeout(model.answer, plan.ms);
          const cancel = () => {
            // The SDK deadline still fires after a finished call.
            if (done) return;
            model.canceledAt ??= elapsed();
            clearTimeout(timer);
            const late = plan.onCancel ?? "reject";
            if (late === "reject") reject(abortSignal!.reason);
            else resolve(response(key, late, mode, plan.cost));
          };
          if (abortSignal?.aborted) cancel();
          else abortSignal?.addEventListener("abort", cancel, { once: true });
        }),
    });
    models.set(key, model);
    return model;
  };

  const run = (
    plans: { first: Plan; second?: Plan; third?: Plan },
    {
      mode = "agent",
      inRun = false,
      signal,
    }: { mode?: "agent" | "ask"; inRun?: boolean; signal?: AbortSignal } = {},
  ) => {
    const first = install(FIRST, plans.first, mode);
    const second = install(SECOND, plans.second ?? { ms: 50_000 }, mode);
    const third = install(THIRD, plans.third ?? { ms: 30_000 }, mode);
    const usage = new UsageTracker();
    const discarded = jest.fn();
    const shared = {
      subscription: "pro" as const,
      languageModel: first,
      mode,
      writer: { write: jest.fn() } as unknown as UIMessageStreamWriter,
      chatId: "synthetic-overlap",
      abortSignal: signal,
      providerPromptPressure: pressure,
      compactionPolicy: new CompactionModelPolicy({
        userId: "synthetic",
        runId: "synthetic",
        chatId: "synthetic-overlap",
        mode,
        subscription: "pro",
        baselineModel: "agent-model",
        platformAuthorized: false,
        // Same accounting as the Agent runner: rejected and accepted summaries
        // both go through UsageTracker.accumulateSummarization.
        onDiscardedUsage: (value) => {
          discarded(value);
          usage.accumulateSummarization(value);
        },
      }),
    };
    startedAt = Date.now();
    const outcome: { at?: number; text?: string | null; error?: unknown } = {};
    const settled = (
      inRun
        ? compactModelMessagesInRun({
            ...shared,
            modelMessages: [{ role: "user", content: "Synthetic state." }],
            transcriptModelMessages: [],
            maxTokens: 128_000,
            compactionIndex: 1,
            hasExistingSummary: false,
          })
        : checkAndSummarizeIfNeeded({
            ...shared,
            uiMessages: messages,
            startupCompaction: {},
          })
    ).then(
      (result) => {
        outcome.at = elapsed();
        outcome.text = result?.summaryText;
        if (result?.summarizationUsage)
          usage.accumulateSummarization(result.summarizationUsage);
      },
      (error) => {
        outcome.at = elapsed();
        outcome.error = error;
      },
    );
    return {
      first,
      second,
      third,
      usage,
      discarded,
      outcome,
      /** Runs well past every deadline, so late results also arrive. */
      finish: async () => {
        await jest.advanceTimersByTimeAsync(400_000);
        await settled;
      },
      calls: () =>
        [first, second, third].map((model) => model.doGenerateCalls.length),
    };
  };

  beforeEach(() => {
    models.clear();
    saveSummary.mockClear();
    recordEvent.mockClear();
    inferenceConfigured.mockReturnValue(true);
    jest.useFakeTimers();
    // Node's native AbortSignal.timeout ignores Jest's clock.
    jest.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException("Timed out", "TimeoutError")),
        ms,
      );
      return controller.signal;
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  // The PR's before/after measurement. Before: 110, 150, 110 and 150 seconds.
  it.each([
    {
      name: "first ends at 70 s, second needs 50 s",
      first: 70_000,
      second: 50_000,
      winner: FIRST,
      doneMs: 70_000,
    },
    {
      name: "both slow, first inside its hard stop",
      first: 100_000,
      second: 90_000,
      winner: FIRST,
      doneMs: 100_000,
    },
    {
      name: "first never finishes",
      first: NEVER,
      second: 50_000,
      winner: SECOND,
      doneMs: 110_000,
    },
    {
      name: "both slow, first beyond its hard stop",
      first: 130_000,
      second: 90_000,
      winner: SECOND,
      doneMs: 150_000,
    },
  ])(
    "uses the earliest valid summary with two calls: $name",
    async ({ first, second, winner, doneMs }) => {
      const attempt = run({ first: { ms: first }, second: { ms: second } });
      await attempt.finish();
      expect(attempt.outcome.at).toBe(doneMs);
      expect(attempt.outcome.text).toContain(`written by ${winner}`);
      expect(attempt.calls()).toEqual([1, 1, 0]);
      expect(saveSummary).toHaveBeenCalledTimes(1);
    },
  );

  it("makes one model call when the first attempt finishes within the limit", async () => {
    const attempt = run({ first: { ms: 59_000 } });
    await attempt.finish();
    expect(attempt.outcome.at).toBe(59_000);
    expect(attempt.calls()).toEqual([1, 0, 0]);
    expect(attempt.usage.summarizationInputTokens).toBe(INPUT_TOKENS[FIRST]);
    const [finished] = events("compaction_model_finished");
    expect(finished).toMatchObject({
      served_model: FIRST,
      attempt_count: 1,
      fallback_used: false,
      primary_success: true,
    });
    expect(Object.keys(finished).join()).not.toContain("late_primary");
  });

  it("charges rejected output as before when the first attempt ends within the limit", async () => {
    const attempt = run({
      first: { ms: 40_000, reply: "cut_off" },
      second: { ms: 50_000 },
    });
    await attempt.finish();
    expect(attempt.outcome.at).toBe(90_000);
    expect(attempt.usage.summarizationInputTokens).toBe(
      INPUT_TOKENS[FIRST] + INPUT_TOKENS[SECOND],
    );
    const [finished] = events("compaction_model_finished");
    expect(Object.keys(finished).join()).not.toContain("late_primary");
  });

  describe("charges only the winning summary, once", () => {
    it.each([
      // The first answers in the same tick that starts the second.
      { when: "before it starts", first: 60_000, onCancel: "valid" as const },
      { when: "while running", first: 70_000, onCancel: "reject" as const },
      {
        when: "and still returns a full result",
        first: 70_000,
        onCancel: "valid" as const,
      },
      {
        when: "and still returns rejected output",
        first: 70_000,
        onCancel: "cut_off" as const,
      },
    ])("when the second is cancelled $when", async ({ first, onCancel }) => {
      const attempt = run({
        first: { ms: first },
        second: { ms: 50_000, onCancel },
      });
      await attempt.finish();
      expect(attempt.outcome.at).toBe(first);
      expect(attempt.discarded).not.toHaveBeenCalled();
      expect(attempt.usage.summarizationInputTokens).toBe(INPUT_TOKENS[FIRST]);
      expect(saveSummary).toHaveBeenCalledTimes(1);
    });

    it.each([
      { when: "is cancelled while running", first: { ms: NEVER } },
      {
        when: "is cancelled and still returns a full result",
        first: { ms: NEVER, onCancel: "valid" as const },
      },
      {
        when: "is cancelled and still returns rejected output",
        first: { ms: NEVER, onCancel: "cut_off" as const },
      },
      {
        when: "ends with rejected output just before",
        first: { ms: 109_999, reply: "cut_off" as const },
      },
    ])("when the second wins and the first $when", async ({ first }) => {
      const attempt = run({ first, second: { ms: 50_000 } });
      await attempt.finish();
      expect(attempt.outcome.at).toBe(110_000);
      expect(attempt.outcome.text).toContain(`written by ${SECOND}`);
      expect(attempt.discarded).not.toHaveBeenCalled();
      expect(attempt.usage.summarizationInputTokens).toBe(INPUT_TOKENS[SECOND]);
      expect(saveSummary).toHaveBeenCalledTimes(1);
    });

    it.each([
      { order: ["first", "second"] as const },
      { order: ["second", "first"] as const },
    ])("when both finish in the same tick, $order", async ({ order }) => {
      const attempt = run({ first: { ms: NEVER }, second: { ms: NEVER } });
      await jest.advanceTimersByTimeAsync(80_000);
      for (const name of order) attempt[name].answer!();
      await attempt.finish();
      expect(attempt.outcome.at).toBe(80_000);
      const winner = attempt.outcome.text!.includes(FIRST) ? FIRST : SECOND;
      expect(attempt.discarded).not.toHaveBeenCalled();
      expect(attempt.usage.summarizationInputTokens).toBe(INPUT_TOKENS[winner]);
      expect(saveSummary).toHaveBeenCalledTimes(1);
      expect(events("compaction_model_finished")).toMatchObject([
        { outcome: "completed", served_model: winner },
      ]);
    });

    it("when the second is rejected in the tick the first succeeds", async () => {
      const attempt = run({
        first: { ms: NEVER },
        second: { ms: NEVER, reply: "cut_off" },
      });
      await jest.advanceTimersByTimeAsync(80_000);
      attempt.first.answer!();
      attempt.second.answer!();
      await attempt.finish();
      expect(attempt.outcome.at).toBe(80_000);
      expect(attempt.outcome.text).toContain(`written by ${FIRST}`);
      expect(attempt.calls()).toEqual([1, 1, 0]);
      expect(saveSummary).toHaveBeenCalledTimes(1);
    });
  });

  it("cancels the loser as soon as a valid summary arrives", async () => {
    let secondCanceledWhenSaved: number | undefined;
    const lateFirst = run({ first: { ms: 70_000 } });
    saveSummary.mockImplementationOnce(async () => {
      secondCanceledWhenSaved = lateFirst.second.canceledAt;
    });
    await lateFirst.finish();
    expect(secondCanceledWhenSaved).toBe(70_000);

    const secondWins = run({ first: { ms: NEVER }, second: { ms: 20_000 } });
    await secondWins.finish();
    expect(secondWins.first.canceledAt).toBe(80_000);
  });

  it.each([
    { stopMs: 30_000, second: undefined },
    { stopMs: 75_000, second: 75_000 },
  ])(
    "Stop at $stopMs ms cancels every running attempt at once",
    async ({ stopMs, second }) => {
      const controller = new AbortController();
      const attempt = run(
        {
          first: { ms: NEVER, onCancel: "valid" },
          second: { ms: NEVER, onCancel: "valid" },
        },
        { signal: controller.signal },
      );
      await jest.advanceTimersByTimeAsync(stopMs);
      controller.abort();
      await attempt.finish();
      expect(attempt.outcome).toMatchObject({
        at: stopMs,
        error: { name: "AbortError" },
      });
      expect(attempt.first.canceledAt).toBe(stopMs);
      expect(attempt.second.canceledAt).toBe(second);
      expect(attempt.calls()).toEqual([1, second ? 1 : 0, 0]);
      // Usage a provider still returns after Stop is charged for the attempt
      // that was current, as before; never for a first attempt past its limit.
      expect(attempt.usage.summarizationInputTokens).toBe(
        INPUT_TOKENS[second ? SECOND : FIRST],
      );
      expect(saveSummary).not.toHaveBeenCalled();
      expect(events("compaction_model_finished")).toMatchObject([
        { outcome: "aborted" },
      ]);
    },
  );

  it("Stop cancels a first attempt that is running alone after the second failed", async () => {
    const controller = new AbortController();
    const attempt = run(
      { first: { ms: NEVER }, second: { ms: 5_000, reply: "empty" } },
      { signal: controller.signal },
    );
    await jest.advanceTimersByTimeAsync(80_000);
    controller.abort();
    await attempt.finish();
    expect(attempt.outcome).toMatchObject({
      at: 80_000,
      error: { name: "AbortError" },
    });
    expect(attempt.first.canceledAt).toBe(80_000);
    expect(attempt.calls()).toEqual([1, 1, 0]);
    expect(saveSummary).not.toHaveBeenCalled();
  });

  describe.each(["empty", "cut_off", "missing_sections"] as const)(
    "a summary that is %s",
    (reply) => {
      it("cannot win from the first attempt; the second continues", async () => {
        const attempt = run({ first: { ms: 70_000, reply } });
        await attempt.finish();
        expect(attempt.outcome.at).toBe(110_000);
        expect(attempt.outcome.text).toContain(`written by ${SECOND}`);
        expect(attempt.second.canceledAt).toBeUndefined();
        expect(attempt.calls()).toEqual([1, 1, 0]);
      });

      it("cannot win from the second attempt; the first continues", async () => {
        const attempt = run({
          first: { ms: 90_000 },
          second: { ms: 10_000, reply },
        });
        await attempt.finish();
        expect(attempt.outcome.at).toBe(90_000);
        expect(attempt.outcome.text).toContain(`written by ${FIRST}`);
        expect(attempt.calls()).toEqual([1, 1, 0]);
        // The rejected second attempt is charged today as well.
        expect(attempt.usage.summarizationInputTokens).toBe(
          INPUT_TOKENS[FIRST] + INPUT_TOKENS[SECOND],
        );
      });
    },
  );

  it.each([
    {
      name: "waits no longer than the first attempt's hard stop",
      first: { ms: NEVER },
      second: { ms: 1_000, reply: "empty" as const },
      thirdStartsAt: 120_000,
    },
    {
      name: "starts as soon as the first attempt also ends invalid",
      first: { ms: 75_000, reply: "empty" as const },
      second: { ms: 1_000, reply: "empty" as const },
      thirdStartsAt: 75_000,
    },
    {
      name: "starts when it does today if the second fails last",
      first: { ms: NEVER },
      second: { ms: 80_000, reply: "empty" as const },
      thirdStartsAt: 140_000,
    },
  ])("third model $name", async ({ first, second, thirdStartsAt }) => {
    const attempt = run({ first, second, third: { ms: 30_000 } });
    await attempt.finish();
    expect(attempt.third.startedAt).toBe(thirdStartsAt);
    expect(attempt.outcome.at).toBe(thirdStartsAt + 30_000);
    expect(attempt.outcome.text).toContain(`written by ${THIRD}`);
    expect(attempt.calls()).toEqual([1, 1, 1]);
    // The first attempt was past its limit, so its rejected output is free.
    expect(attempt.usage.summarizationInputTokens).toBe(
      INPUT_TOKENS[SECOND] + INPUT_TOKENS[THIRD],
    );
  });

  it("still uses the first attempt when the last model in the chain fails", async () => {
    inferenceConfigured.mockReturnValue(false);
    const attempt = run({
      first: { ms: 90_000 },
      third: { ms: 10_000, reply: "empty" },
    });
    await attempt.finish();
    expect(attempt.outcome.at).toBe(90_000);
    expect(attempt.outcome.text).toContain(`written by ${FIRST}`);
    expect(attempt.calls()).toEqual([1, 0, 1]);
  });

  it("records the first attempt as timed out at 60 seconds, before the race is decided", async () => {
    const attempt = run({ first: { ms: 70_000, cost: 0.0125 } });
    await jest.advanceTimersByTimeAsync(60_000);
    const atLimit = events("compaction_model_attempt_finished");
    expect(atLimit).toHaveLength(1);
    expect(atLimit[0]).toMatchObject({
      attempt_index: 1,
      served_model: FIRST,
      persistence: "durable",
      outcome: "error",
      failure_reason: "timeout",
      duration_ms: 60_000,
      usage_reported: false,
      cost_reported: false,
    });
    await attempt.finish();
    // One event per model call: the late win is not a second first attempt.
    expect(events("compaction_model_attempt_finished").slice(1)).toMatchObject([
      {
        attempt_index: 2,
        served_model: SECOND,
        outcome: "aborted",
        failure_reason: "superseded",
        duration_ms: 10_000,
        usage_reported: false,
      },
    ]);
    expect(events("compaction_model_finished")).toMatchObject([
      {
        outcome: "completed",
        served_model: FIRST,
        attempt_count: 2,
        fallback_used: true,
        primary_success: false,
        duration_ms: 70_000,
        late_primary_outcome: "completed",
        late_primary_duration_ms: 70_000,
        late_primary_cost_dollars: 0.0125,
      },
    ]);
  });

  it.each([
    { first: { ms: NEVER }, second: 30_000, outcome: "canceled", ms: 90_000 },
    { first: { ms: NEVER }, second: 80_000, outcome: "timeout", ms: 120_000 },
    {
      first: { ms: 70_000, reply: "cut_off" as const },
      second: 30_000,
      outcome: "non_stop_finish",
      ms: 70_000,
    },
  ])(
    "reports how a losing first attempt ended: $outcome",
    async ({ first, second, outcome, ms }) => {
      const attempt = run({ first, second: { ms: second } });
      await attempt.finish();
      expect(events("compaction_model_finished")).toMatchObject([
        {
          served_model: SECOND,
          late_primary_outcome: outcome,
          late_primary_duration_ms: ms,
          late_primary_cost_dollars: null,
        },
      ]);
    },
  );

  it.each([
    { path: "in-run Agent", options: { inRun: true } },
    { path: "Ask", options: { mode: "ask" as const } },
  ])("leaves $path summaries cancelled at 60 seconds", async ({ options }) => {
    const attempt = run({ first: { ms: 70_000 } }, options);
    await attempt.finish();
    expect(attempt.first.canceledAt).toBe(60_000);
    expect(attempt.outcome.at).toBe(110_000);
    expect(attempt.outcome.text).toContain(`written by ${SECOND}`);
    expect(attempt.calls()).toEqual([1, 1, 0]);
  });
});
