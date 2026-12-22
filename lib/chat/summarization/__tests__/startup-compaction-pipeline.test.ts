/** @jest-environment node */
import { MockLanguageModelV3 } from "ai/test";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import {
  APICallError,
  streamText,
  type UIMessage,
  type UIMessageStreamWriter,
} from "ai";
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
const mockInferenceConfigured = jest.fn(() => false);
jest.doMock("@/lib/ai/inference", () => ({
  ...jest.requireActual<typeof import("@/lib/ai/inference")>(
    "@/lib/ai/inference",
  ),
  isInferenceConfigured: () => mockInferenceConfigured(),
}));
const mockFlag = jest.fn<() => Promise<boolean | null>>();
const mockVariant = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const recordEvent = jest.fn();
jest.doMock("@/lib/posthog/server", () => ({
  phLogger: { event: recordEvent },
  getPostHogBooleanFlagDecisionForUser: mockFlag,
  getPostHogFeatureFlagVariantForUser: mockVariant,
}));
// The production transport, isolated from the mocked provider registry.
const { createOpenRouterPatchFetch } =
  jest.requireActual<typeof import("@/lib/ai/providers")>("@/lib/ai/providers");
const { CompactionModelPolicy } =
  require("../compaction-policy") as typeof import("../compaction-policy");
const {
  AGENT_SUMMARIZATION_PROMPT,
  ASK_SUMMARIZATION_PROMPT,
  INCREMENTAL_SUMMARIZATION_INSTRUCTIONS,
} = require("../prompts") as typeof import("../prompts");
const { AGENT_CONCISE_CHECKPOINT_PROMPT } =
  require("../structured-summary") as typeof import("../structured-summary");
const {
  checkAndSummarizeIfNeeded,
  compactModelMessagesInRun,
  generatePreparedRollingSummary,
} = require("../index") as typeof import("../index");

const DEEPSEEK_1017 = "model-deepseek-v4.1-flash-1214-pro";
const INFERENCE = "model-inference-cyber";
const enableInference = () => {
  mockInferenceConfigured.mockReturnValue(true);
  mockFlag.mockResolvedValue(true);
};

const jsonCheckpoint = (mode: "ask" | "agent", body: string) =>
  JSON.stringify(
    Object.fromEntries(
      [
        ...new Set(
          (mode === "agent"
            ? AGENT_SUMMARIZATION_PROMPT
            : ASK_SUMMARIZATION_PROMPT
          ).match(/^## .+$/gm)!,
        ),
      ].map((header) => [header.slice(3), body]),
    ),
  );

const summary = () => ({
  content: [
    {
      type: "text" as const,
      text: "Synthetic complete checkpoint: pending check C; no network access.",
    },
  ],
  finishReason: { unified: "stop" as const, raw: undefined },
  usage: {
    inputTokens: {
      total: 100,
      noCache: 100,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: 20, text: 20, reasoning: undefined },
  },
  warnings: [],
});
const messages: UIMessage[] = Array.from({ length: 6 }, (_, index) => ({
  id: `synthetic-${index}`,
  role: index % 2 ? "assistant" : "user",
  parts: [
    {
      type: "text",
      text: `Synthetic state ${index}: pending check C; no network access.`,
    },
  ],
}));
// Per attempt: served model and any history-size analytics, so a raw
// estimate under another key cannot slip past the closed bucket.
const attemptHistoryEstimates = () =>
  recordEvent.mock.calls
    .filter(([event]) => event === "compaction_model_attempt_finished")
    .map(([, properties]) => {
      const { served_model, ...rest } = properties as Record<string, unknown>;
      return [
        served_model,
        Object.fromEntries(
          Object.entries(rest).filter(([key]) => /estimat|history/i.test(key)),
        ),
      ];
    });
const UNDER_100K = { summary_history_estimate_v1: "lt_100k" };

describe("startup compaction through the real AI SDK", () => {
  let primary: MockLanguageModelV3;
  let fallback: MockLanguageModelV3;
  let finalFallback: MockLanguageModelV3;
  let writer: UIMessageStreamWriter;
  const start = (signal?: AbortSignal) =>
    checkAndSummarizeIfNeeded({
      uiMessages: messages,
      subscription: "pro",
      languageModel: primary,
      mode: "agent",
      writer,
      chatId: "synthetic-sdk-acceptance",
      abortSignal: signal,
      startupCompaction: {},
      providerPromptPressure: {
        reason: "serialized_message_bytes",
        reasons: ["serialized_message_bytes"],
        toolResultCount: 0,
        messageCount: 120,
        summarizationMaxTokensOverride: 128_000,
      },
    });

  beforeEach(() => {
    mockInferenceConfigured.mockReturnValue(false);
    mockFlag.mockResolvedValue(false);
    saveSummary.mockClear();
    recordEvent.mockClear();
    primary = new MockLanguageModelV3({
      modelId: "synthetic-primary",
      doGenerate: async () => summary(),
    });
    fallback = new MockLanguageModelV3({
      modelId: "synthetic-fallback",
      doGenerate: async () => summary(),
    });
    finalFallback = new MockLanguageModelV3({
      modelId: "synthetic-final-fallback",
      doGenerate: async () => summary(),
    });
    models.set("model-glm-5.3-flash", primary);
    models.set("model-deepseek-v4-flash-vision-pro", fallback);
    models.set("model-glm-5.3", finalFallback);
    models.set(
      "model-deepseek-v4.1-flash-1214-pro",
      new MockLanguageModelV3({
        doGenerate: async () => {
          throw new DOMException("Synthetic DeepSeek timeout", "TimeoutError");
        },
      }),
    );
    writer = { write: jest.fn() } as unknown as UIMessageStreamWriter;
  });

  it.each([
    ["free", "agent"],
    ["pro", "agent"],
    ["free", "ask"],
    ["pro", "ask"],
  ] as const)(
    "persists an Inference recovery checkpoint after a DeepSeek error for %s %s",
    async (subscription, mode) => {
      enableInference();
      const deepSeek = new MockLanguageModelV3({
        modelId: "synthetic-deepseek",
        doGenerate: async () => {
          throw new Error("Synthetic DeepSeek provider failure");
        },
      });
      models.set(DEEPSEEK_1017, deepSeek);
      const inference = new MockLanguageModelV3({
        modelId: "synthetic-inference",
        doGenerate: async () => ({
          ...summary(),
          content: [
            {
              type: "text",
              text: (mode === "agent"
                ? AGENT_SUMMARIZATION_PROMPT
                : ASK_SUMMARIZATION_PROMPT
              )
                .match(/^## .+$/gm)!
                .join("\n(none)\n"),
            },
          ],
        }),
      });
      models.set(INFERENCE, inference);
      const result = await checkAndSummarizeIfNeeded({
        uiMessages: messages,
        subscription,
        languageModel: primary,
        mode,
        writer,
        chatId: "synthetic-default-policy",
        startupCompaction: {},
        compactionPolicy: new CompactionModelPolicy({
          userId: "synthetic",
          runId: "synthetic",
          chatId: "synthetic-default-policy",
          subscription,
          mode,
          baselineModel: "agent-model",
          platformAuthorized: false,
          onDiscardedUsage: () => {},
        }),
        providerPromptPressure: {
          reason: "serialized_message_bytes",
          reasons: ["serialized_message_bytes"],
          toolResultCount: 0,
          messageCount: 120,
          summarizationMaxTokensOverride: 128000,
        },
      });
      expect(result.needsSummarization).toBe(true);
      expect(deepSeek.doGenerateCalls).toHaveLength(1);
      expect(deepSeek.doGenerateCalls[0].maxOutputTokens).toBe(16_384);
      const deepSeekProvider =
        deepSeek.doGenerateCalls[0].providerOptions?.openrouter?.provider;
      expect(deepSeekProvider).toMatchObject({
        order: expect.arrayContaining(["morph/fp8", "inference-net/fp8"]),
        allow_fallbacks: true,
        data_collection: "deny",
      });
      expect((deepSeekProvider as { order?: string[] })?.order?.[0]).toBe(
        "morph/fp8",
      );
      expect(deepSeekProvider).not.toHaveProperty("sort");
      expect(deepSeekProvider).not.toHaveProperty("require_parameters");
      expect(
        deepSeek.doGenerateCalls[0].providerOptions?.openrouter,
      ).not.toHaveProperty("response_format");
      expect(inference.doGenerateCalls).toHaveLength(1);
      expect(inference.doGenerateCalls[0].maxOutputTokens).toBe(16_384);
      expect(inference.doGenerateCalls[0].providerOptions).toEqual({
        inference: { reasoningEffort: "low" },
      });
      expect(primary.doGenerateCalls).toHaveLength(0);
      expect(fallback.doGenerateCalls).toHaveLength(0);
      expect(saveSummary).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { effort: "low", warmProvider: undefined, preferWarm: false },
    { effort: "high", warmProvider: "InferenceNet", preferWarm: true },
    {
      effort: "low",
      warmProvider: "InferenceNet",
      preferWarm: false,
      ignore: ["inference-net"],
    },
    { effort: "max", warmProvider: "Morph", preferWarm: false },
    { effort: "high", warmProvider: "Reka", preferWarm: false },
    { effort: "low", warmProvider: "unknown", preferWarm: false },
  ])(
    "keeps low effort and reuses the $effort-effort prefix with warm provider $warmProvider only when allowed",
    async ({ effort, warmProvider, preferWarm, ignore }) => {
      const payloads: Record<string, any>[] = [];
      const markdownCheckpoint = AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!
        .map((h) => `${h}\nScope fixture.test; PID 73142 running.`)
        .join("\n\n");
      const deepSeekWire = createOpenRouter({
        apiKey: "synthetic-not-a-credential",
        fetch: createOpenRouterPatchFetch((async (_url, init) => {
          payloads.push(JSON.parse(String(init?.body)));
          const frame = (delta: string, finish: boolean) =>
            "data: " +
            JSON.stringify({
              id: "gen-morph-cache-fixture",
              created: 1,
              model: "deepseek/deepseek-v4.1-flash-1214",
              provider: "Morph",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: delta },
                  finish_reason: finish ? "stop" : null,
                },
              ],
              ...(finish && {
                usage: {
                  prompt_tokens: 48_000,
                  completion_tokens: 900,
                  total_tokens: 48_900,
                  cost: 0.002,
                  prompt_tokens_details: { cached_tokens: 45_000 },
                },
              }),
            }) +
            "\n\n";
          return new Response(
            frame(markdownCheckpoint.slice(0, 23), false) +
              frame(markdownCheckpoint.slice(23), true) +
              "data: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          );
        }) as typeof fetch),
      }).chat("deepseek/deepseek-v4.1-flash-1017");
      models.set(DEEPSEEK_1017, deepSeekWire);

      const { tool } = require("ai") as typeof import("ai");
      const { z } = require("zod") as typeof import("zod");
      const longOutput = `LONG_START_${"a".repeat(6_000)}_LONG_END`;
      const prefixMessages = [
        { role: "user" as const, content: "Inspect fixture.test" },
        {
          role: "assistant" as const,
          content: [
            {
              type: "tool-call" as const,
              toolCallId: "t1",
              toolName: "run_terminal_cmd",
              input: { command: "id" },
            },
          ],
        },
        {
          role: "tool" as const,
          content: [
            {
              type: "tool-result" as const,
              toolCallId: "t1",
              toolName: "run_terminal_cmd",
              output: { type: "text" as const, value: longOutput },
            },
          ],
        },
      ];
      const tools = {
        run_terminal_cmd: tool({
          description: "Run shell command",
          inputSchema: z.object({ command: z.string() }),
          execute: async () => "should-not-run",
        }),
      };

      const cacheAlignedPrefix = {
        systemPrompt: "exact cached agent system prompt",
        messages: prefixMessages,
        tools,
        providerOptions: {
          openrouter: {
            user: "user-morph",
            session_id: "sess-morph-123",
            models: ["deepseek/deepseek-v4-pro-0813"],
            reasoning: { enabled: true, effort },
            provider: {
              order: ["morph/fp8", "inference-net/fp8"],
              ...(ignore && { ignore }),
              allow_fallbacks: true,
              require_parameters: true,
            },
          },
        },
      };
      // Compare serialized requests after SDK conversion and the production fetch patch.
      await streamText({
        model: deepSeekWire,
        messages: prefixMessages,
        system: cacheAlignedPrefix.systemPrompt,
        tools,
        providerOptions: cacheAlignedPrefix.providerOptions,
        maxRetries: 0,
      }).steps;
      const foreground = payloads.shift()!;
      expect(foreground.reasoning.effort).toBe(effort);
      const result = await compactModelMessagesInRun({
        modelMessages: prefixMessages,
        transcriptModelMessages: prefixMessages,
        subscription: "pro",
        languageModel: deepSeekWire,
        mode: "agent",
        writer,
        chatId: "synthetic-morph-wire",
        maxTokens: 484_000,
        compactionIndex: 1,
        hasExistingSummary: false,
        chatSystemPrompt: "fallback system",
        cacheAlignedPrefix,
        compactionPolicy: new CompactionModelPolicy({
          userId: "user-morph",
          runId: "run-morph",
          chatId: "synthetic-morph-wire",
          mode: "agent",
          subscription: "pro",
          baselineModel: DEEPSEEK_1017,
          platformAuthorized: false,
          expandedAgentContext: true,
          onDiscardedUsage: jest.fn(),
        }),
      });

      expect(result?.summaryText).toContain("PID 73142 running.");
      expect(result?.summarizationUsage?.cacheReadTokens).toBe(45_000);
      expect(payloads).toHaveLength(1);
      expect(payloads[0].messages.slice(0, -1)).toEqual(foreground.messages);
      expect(payloads[0].tools).toEqual(foreground.tools);
      expect(payloads[0]).toMatchObject({
        stream: true,
        model: foreground.model,
        models: foreground.models,
        max_tokens: 16384,
        user: foreground.user,
        session_id: foreground.session_id,
        reasoning: { enabled: true, effort: "low" },
        provider: {
          ...foreground.provider,
          data_collection: "deny",
          zdr: true,
        },
      });
      // Guard against the 10x morph/fast pricing regression and tool_choice=none cache busts.
      expect(payloads[0]).not.toHaveProperty("response_format");
      expect(payloads[0].provider).not.toHaveProperty("sort");
      expect(payloads[0].provider.require_parameters).toBe(true);
      expect(payloads[0].tool_choice).not.toBe("none");
      expect(payloads[0].tools).toEqual([
        expect.objectContaining({
          type: "function",
          function: expect.objectContaining({ name: "run_terminal_cmd" }),
        }),
      ]);
      expect(payloads[0].messages[0]).toMatchObject({
        role: "system",
        content: [{ type: "text", text: "exact cached agent system prompt" }],
      });
      expect(JSON.stringify(payloads[0].messages)).toContain(longOutput);
      expect(recordEvent).toHaveBeenCalledWith(
        "compaction_model_attempt_finished",
        expect.objectContaining({
          served_model: DEEPSEEK_1017,
          cache_aligned_prefix: true,
          summary_output_16k: true,
          cache_read_tokens: 45_000,
          cost_dollars: 0.002,
          generation_id: "gen-morph-cache-fixture",
          upstream_provider: "Morph",
        }),
      );
      expect(attemptHistoryEstimates()).toEqual([[DEEPSEEK_1017, UNDER_100K]]);

      // Keep the captured request intact. Only the preparation can prefer
      // a different, already permitted endpoint after a warm response.
      recordEvent.mockClear();
      const prepared = await generatePreparedRollingSummary({
        prefix: cacheAlignedPrefix,
        warmProvider,
        mode: "agent",
        hasExistingSummary: false,
        abortSignal: new AbortController().signal,
        onDiscardedUsage: jest.fn(),
      });
      expect(prepared.usage.cacheReadTokens).toBe(45_000);
      expect(payloads).toHaveLength(2);
      expect(payloads[1]).toEqual({
        ...payloads[0],
        provider: {
          ...payloads[0].provider,
          order: preferWarm
            ? ["inference-net/fp8", "morph/fp8"]
            : foreground.provider.order,
        },
      });
      expect(
        cacheAlignedPrefix.providerOptions.openrouter.provider.order,
      ).toEqual(foreground.provider.order);
      // Exercise both instructions through SDK serialization and the fetch patch.
      const prepare = (
        promptVariant: "control" | "concise",
        mode: "agent" | "ask" = "agent",
      ) =>
        generatePreparedRollingSummary({
          prefix: cacheAlignedPrefix,
          warmProvider,
          mode,
          hasExistingSummary: true,
          abortSignal: new AbortController().signal,
          onDiscardedUsage: jest.fn(),
          promptVariant,
        });
      await prepare("control");
      await prepare("concise");
      const [, , control, concise] = payloads;
      const instruction = concise.messages.at(-1);
      expect(concise).toEqual({
        ...control,
        messages: [...control.messages.slice(0, -1), instruction],
      });
      const textOf = (message: { content: string | { text: string }[] }) =>
        typeof message.content === "string"
          ? message.content
          : message.content.map((part) => part.text).join("");
      expect(textOf(control.messages.at(-1))).toContain(
        AGENT_SUMMARIZATION_PROMPT,
      );
      const text = textOf(instruction);
      expect(text).toContain(INCREMENTAL_SUMMARIZATION_INSTRUCTIONS);
      expect(text).not.toMatch(/ANALYSIS PHASE|EXAMPLE OUTPUT/);
      expect(text.match(/^## .+$/gm)).toEqual([
        ...new Set(AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)),
      ]);
      // Ask still requests its own format and rejects the Agent fixture.
      const { InvalidCompactionSummaryError } =
        require("../startup-compaction") as typeof import("../startup-compaction");
      await expect(prepare("concise", "ask")).rejects.toBeInstanceOf(
        InvalidCompactionSummaryError,
      );
      expect(textOf(payloads[4].messages.at(-1))).toContain(
        ASK_SUMMARIZATION_PROMPT,
      );
      expect(recordEvent).not.toHaveBeenCalled();
    },
  );

  it("rejects an errored summary stream even after complete-looking text and accounts for its usage once", async () => {
    const deadline = new DOMException("Synthetic timeout", "TimeoutError");
    const text = AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!.join("\nOK\n");
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: text });
            controller.enqueue({ type: "text-end", id: "t" });
            controller.enqueue({ type: "error", error: deadline });
            const { usage, finishReason } = summary();
            controller.enqueue({ type: "finish", usage, finishReason });
            controller.close();
          },
        }),
      }),
    });
    models.set(DEEPSEEK_1017, model);
    const discarded = jest.fn();
    await expect(
      generatePreparedRollingSummary({
        prefix: {
          systemPrompt: "system",
          messages: [{ role: "user", content: "test" }],
        },
        mode: "agent",
        hasExistingSummary: false,
        abortSignal: new AbortController().signal,
        onDiscardedUsage: discarded,
      }),
    ).rejects.toBe(deadline);
    expect(discarded).toHaveBeenCalledTimes(1);
    expect(discarded).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: 100, outputTokens: 20 }),
    );
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it("reports a rejected prepared checkpoint's missing heading count for both prompt arms, separately from stream errors", async () => {
    const { PreparedRollingCompaction } =
      require("../prepared-compaction") as typeof import("../prepared-compaction");
    const SENTINEL = "SYNTHETIC_PRIVATE_BODY";
    const headings = [
      ...new Set(AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)),
    ];
    // Two required headings absent, one of them present only as a near miss.
    const incomplete = [...headings.slice(0, -2), `${headings.at(-1)}:`].join(
      `\n${SENTINEL}\n`,
    );
    let streamFailure: Error | undefined;
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({
              type: "text-delta",
              id: "t",
              delta: incomplete,
            });
            controller.enqueue({ type: "text-end", id: "t" });
            if (streamFailure)
              controller.enqueue({ type: "error", error: streamFailure });
            const { usage, finishReason } = summary();
            controller.enqueue({ type: "finish", usage, finishReason });
            controller.close();
          },
        }),
      }),
    });
    models.set(DEEPSEEK_1017, model);
    const prefix = {
      systemPrompt: "system",
      messages: [{ role: "user" as const, content: "test" }],
    };
    const prepare = (promptVariant: "control" | "concise") => {
      const report = jest.fn();
      const opportunity = PreparedRollingCompaction.start({
        cycle: 0,
        boundary: {
          route: DEEPSEEK_1017,
          checkpoint: null,
          historyEnabled: false,
          projection: prefix.messages,
        },
        parentSignal: new AbortController().signal,
        report,
        promptVariant,
        generate: (abortSignal, onDiscardedUsage, variant) =>
          generatePreparedRollingSummary({
            prefix,
            mode: "agent",
            hasExistingSummary: false,
            abortSignal,
            onDiscardedUsage,
            promptVariant: variant,
          }),
      })!;
      return { opportunity, report };
    };

    for (const promptVariant of ["control", "concise"] as const) {
      const { opportunity, report } = prepare(promptVariant);
      await expect(opportunity.take()).resolves.toEqual({ outcome: "failed" });
      // Reported without demand, after the request settled.
      await opportunity.close("finish");
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith({
        outcome: "failed",
        promptVariant,
        failureReason: "missing_sections",
        missingHeadingCount: 2,
        required: false,
        blockingMs: 0,
        usage: expect.objectContaining({ inputTokens: 100, outputTokens: 20 }),
        preparationMs: expect.any(Number),
      });
      expect(JSON.stringify(report.mock.calls)).not.toContain(SENTINEL);
    }
    const instructions = model.doStreamCalls.map((call) =>
      JSON.stringify(call.prompt.at(-1)),
    );
    expect(instructions[0]).not.toEqual(instructions[1]);

    // The same incomplete text with a stream error is a transport failure.
    streamFailure = new Error(`upstream reset ${SENTINEL}`);
    const errored = prepare("control");
    await errored.opportunity.take();
    await errored.opportunity.close("finish");
    const receipt = errored.report.mock.calls[0][0];
    expect(receipt).toMatchObject({
      outcome: "failed",
      failureReason: "stream_error",
      usage: expect.objectContaining({ inputTokens: 100 }),
    });
    expect(receipt).not.toHaveProperty("missingHeadingCount");
    expect(JSON.stringify(receipt)).not.toContain(SENTINEL);
    expect(model.doStreamCalls).toHaveLength(3);
  });

  it("persists one fallback after a recoverable primary failure", async () => {
    let primarySignal: AbortSignal | undefined;
    primary.doGenerate = async ({ abortSignal }) => {
      primarySignal = abortSignal;
      throw new APICallError({
        message: "Synthetic 503",
        url: "https://synthetic.invalid",
        requestBodyValues: {},
        statusCode: 503,
        isRetryable: true,
      });
    };
    const result = await start();
    expect(primarySignal).toBeUndefined();
    expect(result.needsSummarization).toBe(true);
    expect(fallback.doGenerateCalls).toHaveLength(1);
    expect(saveSummary).toHaveBeenCalledTimes(1);
  });
  it.each([
    {
      mode: "ask",
      expandedAgentContext: false,
      inference: true,
      timeout: false,
    },
    {
      mode: "agent",
      expandedAgentContext: false,
      inference: true,
      timeout: false,
    },
    {
      mode: "agent",
      expandedAgentContext: true,
      inference: true,
      timeout: false,
    },
    {
      mode: "agent",
      expandedAgentContext: true,
      inference: true,
      timeout: true,
    },
    {
      mode: "agent",
      expandedAgentContext: true,
      inference: false,
      timeout: false,
    },
  ] as const)(
    "sends enforced JSON and a 16K reasoning-plus-text budget on GLM fallback over the $mode adapter (expanded=$expandedAgentContext, inference=$inference, timeout=$timeout)",
    async ({ mode, expandedAgentContext, inference, timeout }) => {
      if (inference) enableInference();
      const large = new MockLanguageModelV3({
        doGenerate: async () => {
          throw timeout
            ? new DOMException("Synthetic Inference timeout", "TimeoutError")
            : new Error("Synthetic Inference provider failure");
        },
      });
      models.set(INFERENCE, large);
      // Primary DeepSeek (shared timeout mock in beforeEach) and optional
      // Inference fail, so the chain reaches structured GLM Flash last.
      const recoveryKey = "model-glm-5.3-flash";
      const recoverySlug = "z-ai/glm-5.3-flash";
      const EdgeResponse =
        require("next/dist/compiled/@edge-runtime/primitives/fetch").Response;
      const payloads: Record<string, any>[] = [];
      const model = createOpenRouter({
        apiKey: "synthetic-not-a-credential",
        fetch: async (_url, init) => {
          payloads.push(JSON.parse(String(init?.body)));
          return new EdgeResponse(
            JSON.stringify({
              id: "gen-structured-fixture",
              created: 0,
              model: recoverySlug,
              provider: "Fixture",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: jsonCheckpoint(
                      mode,
                      "Scope fixture.test only. Check C pending; session term_17, PID 73142 still running.",
                    ),
                    reasoning: "Do not save private reasoning",
                  },
                  finish_reason: "stop",
                },
              ],
              usage: {
                prompt_tokens: 100,
                completion_tokens: 9200,
                total_tokens: 9300,
                completion_tokens_details: { reasoning_tokens: 9000 },
              },
            }),
            { headers: { "content-type": "application/json" } },
          );
        },
      }).chat(recoverySlug);
      models.set(recoveryKey, model);
      const discarded = jest.fn();
      const result = await checkAndSummarizeIfNeeded({
        uiMessages: messages,
        subscription: "pro",
        languageModel: model,
        mode,
        writer,
        chatId: "synthetic-structured-wire",
        compactionPolicy: new CompactionModelPolicy({
          userId: "synthetic",
          runId: "synthetic",
          chatId: "synthetic-structured-wire",
          mode,
          subscription: "pro",
          baselineModel: "agent-model",
          platformAuthorized: false,
          expandedAgentContext,
          onDiscardedUsage: discarded,
        }),
        providerPromptPressure: {
          reason: "serialized_message_bytes",
          reasons: ["serialized_message_bytes"],
          toolResultCount: 0,
          messageCount: 120,
          summarizationMaxTokensOverride: 128000,
        },
      });
      expect(result.needsSummarization).toBe(true);
      expect(result.summaryText).toContain(
        "## Current State\nScope fixture.test only. Check C pending; session term_17, PID 73142 still running.",
      );
      expect(result.summaryText).not.toContain("Do not save private reasoning");
      expect(discarded).not.toHaveBeenCalled();
      expect(saveSummary).toHaveBeenCalledTimes(1);
      expect(payloads).toHaveLength(1);
      expect(large.doGenerateCalls).toHaveLength(inference ? 1 : 0);
      expect(payloads[0]).toMatchObject({
        model: recoverySlug,
        max_tokens: 16384,
        reasoning: { enabled: true, effort: "low" },
        provider: {
          require_parameters: true,
          order: ["baseten"],
          ignore: ["modal"],
          sort: "latency",
          data_collection: "deny",
        },
        response_format: {
          type: "json_schema",
          json_schema: {
            strict: true,
            schema: {
              additionalProperties: false,
              required: expect.arrayContaining([
                "Current State",
                "Relevant Files & Artifacts",
              ]),
            },
          },
        },
      });
      expect(recordEvent).toHaveBeenCalledWith(
        "compaction_model_finished",
        expect.objectContaining({
          served_model: recoveryKey,
          attempt_count: inference ? 3 : 2,
        }),
      );
      expect(
        payloads[0].response_format.json_schema.schema.required,
      ).toHaveLength(mode === "agent" ? 10 : 7);
      expect(payloads[0].messages.at(-1).content).toContain(
        "Return only a JSON object",
      );
      if (inference && expandedAgentContext && !timeout) {
        large.doGenerate = async () => ({
          ...summary(),
          content: [{ type: "reasoning", text: "Synthetic private reasoning" }],
          usage: {
            ...summary().usage,
            outputTokens: { total: 4460, text: 0, reasoning: 4460 },
          },
        });
        const history = [
          {
            role: "user" as const,
            content:
              "Scope fixture.test only; session term_17, PID 73142 running. ".repeat(
                300,
              ),
          },
        ];
        const original = JSON.stringify(history);
        const rolling = await compactModelMessagesInRun({
          modelMessages: history,
          transcriptModelMessages: history,
          subscription: "pro",
          languageModel: model,
          mode: "agent",
          writer,
          chatId: "synthetic-rolling-wire",
          maxTokens: 484_000,
          compactionIndex: 1,
          hasExistingSummary: true,
          compactionPolicy: new CompactionModelPolicy({
            userId: "synthetic",
            runId: "synthetic",
            chatId: "synthetic-rolling-wire",
            mode: "agent",
            subscription: "pro",
            baselineModel: "agent-model",
            platformAuthorized: false,
            expandedAgentContext: true,
            onDiscardedUsage: discarded,
          }),
        });
        expect(rolling?.summaryText).toContain("PID 73142 still running");
        expect(rolling?.summaryText).not.toContain(
          "Synthetic private reasoning",
        );
        expect(discarded).toHaveBeenCalledTimes(1);
        expect(discarded).toHaveBeenCalledWith(
          expect.objectContaining({ outputTokens: 4460 }),
        );
        expect(JSON.stringify(history)).toBe(original);
        expect(saveSummary).toHaveBeenCalledTimes(1); // Rolling checkpoints stay request-local.
        expect(payloads).toHaveLength(2);
        expect(recordEvent).toHaveBeenCalledWith(
          "compaction_model_finished",
          expect.objectContaining({
            persistence: "run_scoped",
            outcome: "completed",
            fallback_used: true,
          }),
        );
      }
    },
  );

  it.each([
    {
      modelKey: DEEPSEEK_1017,
      expandedAgentContext: true,
      deadline: 60_000,
      completionMs: 59_000,
    },
    {
      modelKey: DEEPSEEK_1017,
      expandedAgentContext: true,
      deadline: 60_000,
      completionMs: 61_000,
    },
    {
      modelKey: INFERENCE,
      expandedAgentContext: false,
      deadline: 120_000,
      completionMs: 90_000,
    },
    {
      modelKey: INFERENCE,
      expandedAgentContext: false,
      deadline: 120_000,
      completionMs: 121_000,
    },
    {
      modelKey: INFERENCE,
      expandedAgentContext: true,
      deadline: 120_000,
      completionMs: 119_000,
    },
    {
      modelKey: INFERENCE,
      expandedAgentContext: true,
      deadline: 120_000,
      completionMs: 121_000,
    },
    {
      modelKey: "model-glm-5.3-flash",
      expandedAgentContext: true,
      deadline: 75_000,
      completionMs: 74_000,
    },
  ])(
    "lets $modelKey finish within $deadline ms and recovers beyond it (expanded=$expandedAgentContext, completion=$completionMs)",
    async ({ modelKey, expandedAgentContext, deadline, completionMs }) => {
      const isDeepSeek = modelKey === DEEPSEEK_1017;
      const isInference = modelKey === INFERENCE;
      const isGlm = modelKey === "model-glm-5.3-flash";
      jest.useFakeTimers();
      // Node's native AbortSignal.timeout bypasses Jest's clock. Preserve its
      // contract while allowing the real SDK's deadline to advance virtually.
      const timeout = jest
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => {
          const controller = new AbortController();
          setTimeout(
            () =>
              controller.abort(new DOMException("Timed out", "TimeoutError")),
            ms,
          );
          return controller.signal;
        });
      try {
        if (isInference) enableInference();
        const checkpoint = AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!.join(
          "\nScope fixture.test only; PID 73142 still running.\n",
        );
        const valid = (structured: boolean) => ({
          ...summary(),
          content: [
            {
              type: "text" as const,
              text: structured
                ? jsonCheckpoint(
                    "agent",
                    "Scope fixture.test only; PID 73142 still running.",
                  )
                : checkpoint,
            },
          ],
        });
        const timedModel = new MockLanguageModelV3({
          doGenerate: ({ abortSignal }) =>
            new Promise((resolve, reject) => {
              const timer = setTimeout(
                () => resolve(valid(isGlm)),
                completionMs,
              );
              abortSignal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  reject(abortSignal.reason);
                },
                { once: true },
              );
            }),
        });
        const recovery = new MockLanguageModelV3({
          doGenerate: async () => valid(true),
        });
        if (!isDeepSeek) {
          models.set(
            DEEPSEEK_1017,
            new MockLanguageModelV3({
              doGenerate: async () => {
                throw new Error("Synthetic primary DeepSeek error");
              },
            }),
          );
        }
        models.set(modelKey, timedModel);
        if (!isGlm) models.set("model-glm-5.3-flash", recovery);
        const pending = checkAndSummarizeIfNeeded({
          uiMessages: messages,
          subscription: "pro",
          languageModel: primary,
          mode: "agent",
          writer,
          chatId: "synthetic-deadline",
          compactionPolicy: new CompactionModelPolicy({
            userId: "synthetic",
            runId: "synthetic",
            chatId: "synthetic-deadline",
            mode: "agent",
            subscription: "pro",
            baselineModel: "agent-model",
            platformAuthorized: false,
            expandedAgentContext,
            onDiscardedUsage: jest.fn(),
          }),
          providerPromptPressure: {
            reason: "serialized_message_bytes",
            reasons: ["serialized_message_bytes"],
            toolResultCount: 0,
            messageCount: 120,
            summarizationMaxTokensOverride: 128000,
          },
        });
        await jest.advanceTimersByTimeAsync(completionMs);
        expect((await pending).summaryText).toContain("73142 still running");
        expect(saveSummary).toHaveBeenCalledTimes(1);
        expect(timedModel.doGenerateCalls).toHaveLength(1);
        if (!isGlm) {
          expect(recovery.doGenerateCalls).toHaveLength(
            completionMs > deadline ? 1 : 0,
          );
        }
        if (completionMs > deadline) {
          expect(recordEvent).toHaveBeenCalledWith(
            "compaction_model_attempt_finished",
            expect.objectContaining({
              failure_reason: "timeout",
              served_model: modelKey,
              duration_ms: deadline,
            }),
          );
        }
        // Only DeepSeek attempts, timed out or successful, carry the bucket;
        // recovery models never do. (Earlier DeepSeek errors are out of scope.)
        expect(
          attemptHistoryEstimates().filter(
            ([model]) => isDeepSeek || model !== DEEPSEEK_1017,
          ),
        ).toEqual([
          [modelKey, isDeepSeek ? UNDER_100K : {}],
          ...(completionMs > deadline && !isGlm
            ? [["model-glm-5.3-flash", {}]]
            : []),
        ]);
        // Timeouts and successful attempts never carry the structured subtype.
        expect(JSON.stringify(recordEvent.mock.calls)).not.toContain(
          "structured_summary_",
        );
      } finally {
        timeout.mockRestore();
        jest.useRealTimers();
      }
    },
  );

  it.each(
    (
      [
        "reasoning",
        "malformed",
        "array",
        "missing",
        "blank",
        "truncated",
      ] as const
    ).flatMap((kind) =>
      [false, true].map((expandedAgentContext) => ({
        kind,
        expandedAgentContext,
      })),
    ),
  )(
    "rejects $kind output without saving it or losing usage (expanded=$expandedAgentContext)",
    async ({ kind, expandedAgentContext }) => {
      // Primary DeepSeek (and optional Inference) fail so structured GLM Flash
      // executes as the final structured fallback.
      const inference = !expandedAgentContext;
      if (inference) enableInference();
      const large = new MockLanguageModelV3({
        doGenerate: async () => {
          throw new Error("Synthetic Inference failure");
        },
      });
      models.set(INFERENCE, large);
      const original = JSON.stringify(messages);
      const fields = JSON.parse(
        jsonCheckpoint("agent", "Synthetic private incomplete checkpoint"),
      );
      if (kind === "missing") delete fields["Current State"];
      if (kind === "blank") fields["Current State"] = " ";
      const glm = new MockLanguageModelV3({
        doGenerate: async () => ({
          ...summary(),
          finishReason: {
            unified: kind === "truncated" ? "length" : "stop",
            raw: undefined,
          },
          content:
            kind === "reasoning"
              ? [{ type: "reasoning", text: "Synthetic private reasoning" }]
              : [
                  {
                    type: "text",
                    text:
                      kind === "malformed"
                        ? "{broken"
                        : kind === "array"
                          ? JSON.stringify([fields])
                          : JSON.stringify(fields),
                  },
                ],
          usage: {
            ...summary().usage,
            outputTokens: { total: 20, text: 0, reasoning: 20 },
          },
          providerMetadata: {
            openrouter: {
              provider: "Fixture Provider",
              privateBody: "Never send to analytics",
            },
          },
          response: { id: "gen-fixture", modelId: "fixture-model" },
        }),
      });
      models.set("model-glm-5.3-flash", glm);
      const discarded = jest.fn();
      const result = await checkAndSummarizeIfNeeded({
        uiMessages: messages,
        subscription: "pro",
        languageModel: primary,
        mode: "agent",
        writer,
        chatId: "synthetic-diagnostics",
        compactionPolicy: new CompactionModelPolicy({
          userId: "synthetic",
          runId: "synthetic",
          chatId: "synthetic-diagnostics",
          mode: "agent",
          subscription: "pro",
          baselineModel: "agent-model",
          platformAuthorized: false,
          expandedAgentContext,
          onDiscardedUsage: discarded,
        }),
        providerPromptPressure: {
          reason: "serialized_message_bytes",
          reasons: ["serialized_message_bytes"],
          toolResultCount: 0,
          messageCount: 120,
          summarizationMaxTokensOverride: 128000,
        },
      });
      expect(result.needsSummarization).toBe(false);
      expect(discarded).toHaveBeenCalledTimes(1);
      expect(recordEvent).toHaveBeenCalledWith(
        "compaction_model_attempt_finished",
        expect.objectContaining({
          failure_reason:
            kind === "reasoning"
              ? "reasoning_only"
              : kind === "truncated"
                ? "non_stop_finish"
                : "missing_sections",
          upstream_provider: "Fixture Provider",
          generation_id: "gen-fixture",
          finish_reason: kind === "truncated" ? "length" : "stop",
          reasoning_tokens: 20,
        }),
      );
      // Only a stop-finished structured rejection carries the closed subtype;
      // provider failures and successful attempts stay unchanged.
      const subtypes: Partial<Record<typeof kind, string>> = {
        malformed: "invalid_json",
        array: "invalid_object",
        missing: "invalid_sections",
        blank: "invalid_sections",
      };
      const subtype = subtypes[kind];
      const attempts = recordEvent.mock.calls
        .filter(([event]) => event === "compaction_model_attempt_finished")
        .map(([, properties]) => properties as Record<string, unknown>);
      expect(
        attempts.map((properties) => [
          properties.served_model,
          properties.structured_summary_diagnostic_version,
          properties.structured_summary_failure_kind,
        ]),
      ).toEqual([
        [DEEPSEEK_1017, undefined, undefined],
        ...(inference ? [[INFERENCE, undefined, undefined]] : []),
        ["model-glm-5.3-flash", subtype && 1, subtype],
      ]);
      expect(JSON.stringify(recordEvent.mock.calls)).not.toMatch(
        /Synthetic private reasoning|Never send to analytics|Current State/,
      );
      expect(saveSummary).toHaveBeenCalledTimes(0);
      expect(JSON.stringify(messages)).toBe(original);
      expect(large.doGenerateCalls).toHaveLength(inference ? 1 : 0);
      expect(glm.doGenerateCalls).toHaveLength(1);
      expect(JSON.stringify(saveSummary.mock.calls)).not.toContain(
        "Synthetic private",
      );
    },
  );

  it.each([400, 403, 503])(
    "recovers non-retryable Inference and DeepSeek HTTP %s through GLM",
    async (statusCode) => {
      enableInference();
      const reject = async (): Promise<never> => {
        throw new APICallError({
          message: "Synthetic provider rejection",
          url: "https://synthetic.invalid",
          requestBodyValues: {},
          statusCode,
          isRetryable: false,
        });
      };
      const inference = new MockLanguageModelV3({
        modelId: "synthetic-inference",
        doGenerate: reject,
      });
      const deepSeek = new MockLanguageModelV3({
        modelId: "synthetic-deepseek",
        doGenerate: reject,
      });
      const glm = new MockLanguageModelV3({
        modelId: "synthetic-glm",
        doGenerate: async () => ({
          ...summary(),
          content: [
            {
              type: "text",
              text: jsonCheckpoint(
                "agent",
                "Scope fixture.test only; session 73142 still running; check C pending.",
              ),
            },
          ],
        }),
      });
      models.set(INFERENCE, inference);
      models.set(DEEPSEEK_1017, deepSeek);
      models.set("model-glm-5.3-flash", glm);
      const original = JSON.stringify(messages);
      const discarded = jest.fn();
      const result = await checkAndSummarizeIfNeeded({
        uiMessages: messages,
        subscription: "pro",
        languageModel: primary,
        mode: "agent",
        writer,
        chatId: "synthetic-rejection",
        compactionPolicy: new CompactionModelPolicy({
          userId: "synthetic",
          runId: "synthetic",
          chatId: "synthetic-rejection",
          subscription: "pro",
          mode: "agent",
          baselineModel: "agent-model",
          platformAuthorized: false,
          onDiscardedUsage: discarded,
        }),
        providerPromptPressure: {
          reason: "serialized_message_bytes",
          reasons: ["serialized_message_bytes"],
          toolResultCount: 0,
          messageCount: 120,
          summarizationMaxTokensOverride: 128000,
        },
      });
      expect(result.needsSummarization).toBe(true);
      expect(result.summaryText).toContain(
        "session 73142 still running; check C pending",
      );
      expect(inference.doGenerateCalls).toHaveLength(1);
      expect(deepSeek.doGenerateCalls).toHaveLength(1);
      expect(glm.doGenerateCalls).toHaveLength(1);
      // Structured GLM appends its JSON instruction to the same history.
      expect(glm.doGenerateCalls[0].prompt.slice(0, -1)).toEqual(
        deepSeek.doGenerateCalls[0].prompt.slice(0, -1),
      );
      expect(saveSummary).toHaveBeenCalledTimes(1);
      expect(discarded).not.toHaveBeenCalled(); // The rejected call returned no usage.
      expect(JSON.stringify(messages)).toBe(original);
    },
  );

  it.each(["primary", "fallback"] as const)(
    "cancels during active %s generation without persisting",
    async (attempt) => {
      const controller = new AbortController();
      let entered!: () => void;
      const active = new Promise<void>((resolve) => {
        entered = resolve;
      });
      if (attempt === "fallback") {
        primary.doGenerate = async () => {
          throw new APICallError({
            message: "Synthetic 429",
            url: "https://synthetic.invalid",
            requestBodyValues: {},
            statusCode: 429,
            isRetryable: true,
          });
        };
      }
      const target = attempt === "primary" ? primary : fallback;
      target.doGenerate = async ({ abortSignal }) => {
        entered();
        return new Promise((_resolve, reject) => {
          abortSignal?.addEventListener(
            "abort",
            () => reject(abortSignal.reason),
            { once: true },
          );
        });
      };
      const result = start(controller.signal);
      const rejected = expect(result).rejects.toMatchObject({
        name: "AbortError",
      });
      await active;
      controller.abort();
      await rejected;
      expect(saveSummary).not.toHaveBeenCalled();
      if (attempt === "primary")
        expect(fallback.doGenerateCalls).toHaveLength(0);
      expect(writer.write).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: "data-summarization",
          data: expect.objectContaining({ status: "completed" }),
        }),
      );
    },
  );

  describe("rolling Grok Bedrock checkpoint after a GLM Flash timeout", () => {
    const GROK_BEDROCK = "model-grok-4.6-bedrock";
    const MAX_ERGO = "model-ergo-1.0-bedrock";
    // Non-Flash GLM 5.3 has a 1M strict-ZDR endpoint; DeepSeek V4 Pro 0813
    // has none on our allowed routes, and V4.1 Flash was tried earlier.
    const GLM_53 = "model-glm-5.3";
    const finding =
      "Finding F-1: IDOR on /api/orders confirmed for fixture.test; PID 73142 still running.";
    const history = [
      {
        role: "user" as const,
        content: `Scope fixture.test only. ${finding} `.repeat(200),
      },
    ];
    const timeoutError = () =>
      new DOMException("Synthetic GLM timeout", "TimeoutError");
    const EdgeResponse: typeof Response =
      require("next/dist/compiled/@edge-runtime/primitives/fetch").Response;
    let glm: MockLanguageModelV3;
    let payloads: Record<string, any>[];
    let glm53: LanguageModel;
    let glm53Response: () => Response;
    let deadlines: number[];
    let restoreTimeout: () => void;

    beforeEach(() => {
      // Inference -> DeepSeek V4.1 Flash -> GLM Flash; the shared DeepSeek
      // V4.1 Flash mock times out, so the chain reaches GLM last.
      enableInference();
      models.set(
        INFERENCE,
        new MockLanguageModelV3({
          doGenerate: async () => {
            throw new Error("Synthetic Inference failure");
          },
        }),
      );
      glm = new MockLanguageModelV3({
        doGenerate: async () => {
          throw timeoutError();
        },
      });
      models.set("model-glm-5.3-flash", glm);
      payloads = [];
      glm53Response = () =>
        new EdgeResponse(
          JSON.stringify({
            id: "gen-glm53-fixture",
            created: 0,
            model: "z-ai/glm-5.3",
            provider: "Fixture",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: jsonCheckpoint("agent", finding),
                },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 50,
              total_tokens: 150,
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      // Mock only the network beneath the production OpenRouter transport.
      glm53 = createOpenRouter({
        apiKey: "synthetic-not-a-credential",
        fetch: createOpenRouterPatchFetch((async (_url, init) => {
          payloads.push(JSON.parse(String(init?.body)));
          return glm53Response();
        }) as typeof fetch),
      }).chat("z-ai/glm-5.3");
      models.set(GLM_53, glm53);
      // Record each SDK total deadline without changing its behavior.
      deadlines = [];
      const original = AbortSignal.timeout.bind(AbortSignal);
      const spy = jest
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => {
          deadlines.push(ms);
          return original(ms);
        });
      // jsdom has no fetch Response; the patch fetch wraps the network reply.
      const originalResponse = globalThis.Response;
      globalThis.Response = EdgeResponse;
      restoreTimeout = () => {
        spy.mockRestore();
        globalThis.Response = originalResponse;
      };
    });
    afterEach(() => restoreTimeout());

    const compact = (nextStepModelName?: string, abortSignal?: AbortSignal) =>
      compactModelMessagesInRun({
        modelMessages: history,
        transcriptModelMessages: history,
        subscription: "ultra",
        languageModel: primary,
        mode: "agent",
        writer,
        chatId: "synthetic-grok-rolling",
        maxTokens: 234_000,
        compactionIndex: 1,
        hasExistingSummary: false,
        abortSignal,
        nextStepModelName,
        compactionPolicy: new CompactionModelPolicy({
          userId: "synthetic",
          runId: "synthetic",
          chatId: "synthetic-grok-rolling",
          mode: "agent",
          subscription: "ultra",
          baselineModel: GROK_BEDROCK,
          platformAuthorized: false,
          expandedAgentContext: true,
          onDiscardedUsage: jest.fn(),
        }),
      });
    const servedAttempts = () =>
      recordEvent.mock.calls
        .filter(([event]) => event === "compaction_model_attempt_finished")
        .map(([, properties]) => {
          const { served_model, outcome, failure_reason } =
            properties as Record<string, unknown>;
          return [served_model, outcome, failure_reason];
        });

    it.each([GROK_BEDROCK, MAX_ERGO])(
      "adds one structured strict-ZDR GLM 5.3 attempt capped at 60 seconds (%s)",
      async (next) => {
        const result = await compact(next);

        expect(result?.summaryText).toContain(`## Current State\n${finding}`);
        expect(glm.doGenerateCalls).toHaveLength(1);
        expect(payloads).toHaveLength(1);
        expect(payloads[0]).toMatchObject({
          model: "z-ai/glm-5.3",
          max_tokens: 16384,
          reasoning: { enabled: true, effort: "low" },
          provider: {
            sort: "latency",
            require_parameters: true,
            data_collection: "deny",
            zdr: true,
          },
          response_format: {
            type: "json_schema",
            json_schema: { strict: true },
          },
        });
        // Neither the Flash provider preference nor the Bedrock pin leaks.
        expect(Object.keys(payloads[0].provider).sort()).toEqual([
          "data_collection",
          "require_parameters",
          "sort",
          "zdr",
        ]);
        expect(payloads[0]).not.toHaveProperty("models");
        expect(payloads[0]).not.toHaveProperty("tools");
        expect(deadlines.at(-1)).toBe(60_000);
        expect(servedAttempts()).toEqual([
          [DEEPSEEK_1017, "error", "timeout"],
          [INFERENCE, "error", "provider_error"],
          ["model-glm-5.3-flash", "error", "timeout"],
          [GLM_53, "completed", null],
        ]);
        expect(saveSummary).not.toHaveBeenCalled(); // Rolling stays run-scoped.
      },
    );

    it("also recovers rolling Grok Bedrock after a GLM Flash timeout when Inference is unconfigured", async () => {
      mockInferenceConfigured.mockReturnValue(false);
      const result = await compact(GROK_BEDROCK);
      expect(result?.summaryText).toContain(`## Current State\n${finding}`);
      expect(servedAttempts()).toEqual([
        [DEEPSEEK_1017, "error", "timeout"],
        ["model-glm-5.3-flash", "error", "timeout"],
        [GLM_53, "completed", null],
      ]);
    });

    it.each([
      { case: "another route", next: "model-grok-4.6", fail: timeoutError },
      { case: "no explicit route", next: undefined, fail: timeoutError },
      {
        case: "a non-timeout failure",
        next: GROK_BEDROCK,
        fail: () =>
          new APICallError({
            message: "Synthetic 503",
            url: "https://synthetic.invalid",
            requestBodyValues: {},
            statusCode: 503,
            isRetryable: true,
          }),
      },
    ])("keeps the existing stop path for $case", async (scenario) => {
      const { next, fail } = scenario;
      glm.doGenerate = async () => {
        throw fail();
      };

      await expect(compact(next)).resolves.toBeNull();
      expect(payloads).toHaveLength(0);
      expect(writer.write).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: "failed" }),
        }),
      );
    });

    it("does not recover after the caller cancels", async () => {
      const controller = new AbortController();
      glm.doGenerate = async () => {
        controller.abort();
        throw timeoutError();
      };

      await expect(
        compact(GROK_BEDROCK, controller.signal),
      ).rejects.toBeDefined();
      expect(payloads).toHaveLength(0);
    });

    it.each(["timeout", "invalid"] as const)(
      "stops after one failed GLM 5.3 attempt (%s)",
      async (kind) => {
        glm53Response = () => {
          if (kind === "timeout") throw timeoutError();
          return new EdgeResponse(
            JSON.stringify({
              id: "gen-invalid-fixture",
              created: 0,
              model: "z-ai/glm-5.3",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "Not a checkpoint" },
                  finish_reason: "stop",
                },
              ],
            }),
            { headers: { "content-type": "application/json" } },
          );
        };

        await expect(compact(GROK_BEDROCK)).resolves.toBeNull();
        expect(payloads).toHaveLength(1);
        expect(glm.doGenerateCalls).toHaveLength(1);
        expect(servedAttempts().at(-1)).toEqual([
          GLM_53,
          "error",
          kind === "timeout" ? "timeout" : "missing_sections",
        ]);
      },
    );
  });

  describe("foreground paid 480K checkpoint instruction", () => {
    const FLAG = "agent-foreground-brief-v1";
    const checkpoint = AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!.join(
      "\n- Synthetic PID 73142 running.\n",
    );
    const history = [
      { role: "user" as const, content: "Inspect fixture.test only" },
    ];
    let flash: MockLanguageModelV3;
    type PolicyContext = ConstructorParameters<typeof CompactionModelPolicy>[0];
    const policyFor = (overrides: Partial<PolicyContext> = {}) =>
      new CompactionModelPolicy({
        userId: "synthetic-user",
        runId: "run-foreground",
        chatId: "chat-foreground",
        mode: "agent",
        subscription: "pro",
        baselineModel: DEEPSEEK_1017,
        platformAuthorized: false,
        agentContextPolicy: "paid_480k",
        onDiscardedUsage: jest.fn(),
        ...overrides,
      });
    const compact = ({
      policy = policyFor(),
      mode = "agent",
      optIn = true,
      abortSignal,
    }: {
      policy?: InstanceType<typeof CompactionModelPolicy>;
      mode?: "agent" | "ask";
      optIn?: boolean;
      abortSignal?: AbortSignal;
    } = {}) =>
      compactModelMessagesInRun({
        modelMessages: history,
        transcriptModelMessages: history,
        subscription: "pro",
        languageModel: flash,
        mode,
        writer,
        chatId: "chat-foreground",
        maxTokens: 480_000,
        compactionIndex: 1,
        hasExistingSummary: false,
        abortSignal,
        compactionPolicy: policy,
        ...(optIn && { foregroundPromptExperiment: true }),
      });
    const instructionOf = (model: MockLanguageModelV3, call = 0) => {
      const message = model.doGenerateCalls[call].prompt.at(-1)!;
      return message.role === "user"
        ? message.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("")
        : "";
    };
    const eventsNamed = (name: string) =>
      recordEvent.mock.calls.filter(([event]) => event === name);

    beforeEach(() => {
      mockVariant.mockReset().mockResolvedValue(undefined);
      flash = new MockLanguageModelV3({
        modelId: "synthetic-flash",
        doGenerate: async () => ({
          ...summary(),
          content: [{ type: "text", text: checkpoint }],
        }),
      });
      models.set(DEEPSEEK_1017, flash);
    });

    it.each(["control", "concise"] as const)(
      "sends the assigned %s instruction to the primary Flash request and exposes that dispatch",
      async (variant) => {
        mockVariant.mockResolvedValue(variant);
        const result = await compact();

        expect(result?.summaryText).toContain("Synthetic PID 73142 running.");
        expect(flash.doGenerateCalls).toHaveLength(1);
        const instruction = instructionOf(flash);
        if (variant === "concise") {
          expect(instruction).toContain(AGENT_CONCISE_CHECKPOINT_PROMPT);
          expect(instruction).not.toContain(AGENT_SUMMARIZATION_PROMPT);
        } else {
          expect(instruction).toContain(AGENT_SUMMARIZATION_PROMPT);
          expect(instruction).not.toContain(AGENT_CONCISE_CHECKPOINT_PROMPT);
        }
        expect(mockVariant).toHaveBeenCalledTimes(1);
        expect(mockVariant).toHaveBeenCalledWith(FLAG, "synthetic-user", {
          sendFeatureFlagEvents: false,
          personProperties: { subscription: "pro", subscription_tier: "pro" },
        });
        expect(recordEvent.mock.calls.map(([event]) => event)).toEqual([
          "compaction_model_started",
          "$experiment_exposure",
          "compaction_model_attempt_finished",
          "compaction_model_finished",
        ]);
        const [
          [, started],
          [, exposure, exposureOptions],
          [, attempt],
          [, finished, finishedOptions],
        ] = recordEvent.mock.calls as [
          string,
          Record<string, unknown>,
          unknown,
        ][];
        expect(exposure).toEqual({
          userId: "synthetic-user",
          $feature_flag: FLAG,
          $feature_flag_response: variant,
          [`$feature/${FLAG}`]: variant,
          compaction_id: started.compaction_id,
          compaction_run_id: "run-foreground",
          $process_person_profile: false,
        });
        expect(exposureOptions).toEqual({ flush: true });
        expect(started).not.toHaveProperty("foreground_prompt_variant");
        for (const properties of [attempt, finished])
          expect(properties).toMatchObject({
            compaction_id: started.compaction_id,
            foreground_prompt_variant: variant,
            [`$feature/${FLAG}`]: variant,
          });
        expect(attempt).toMatchObject({
          attempt_index: 1,
          served_model: DEEPSEEK_1017,
          outcome: "completed",
        });
        expect(finished).toMatchObject({
          primary_success: true,
          fallback_used: false,
        });
        // Attempt receipts are sent with the outcome's flush.
        expect(finishedOptions).toEqual({ flush: true });
      },
    );

    it("changes only the checkpoint instruction between arms", async () => {
      for (const variant of ["control", "concise"]) {
        mockVariant.mockResolvedValueOnce(variant);
        await compact();
      }
      const [control, concise] = flash.doGenerateCalls;
      expect(concise.prompt.slice(0, -1)).toEqual(control.prompt.slice(0, -1));
      expect({ ...concise, prompt: undefined }).toEqual({
        ...control,
        prompt: undefined,
      });
      expect(instructionOf(flash, 1)).not.toEqual(instructionOf(flash, 0));
    });

    it.each<[string, () => void]>([
      ["unassigned", () => mockVariant.mockResolvedValue(undefined)],
      ["an unknown variant", () => mockVariant.mockResolvedValue("test")],
      ["a boolean", () => mockVariant.mockResolvedValue(true)],
      [
        "a rejected lookup",
        () => mockVariant.mockRejectedValue(new Error("unavailable")),
      ],
      [
        "a throwing lookup",
        () =>
          mockVariant.mockImplementation(() => {
            throw new Error("unavailable");
          }),
      ],
    ])(
      "keeps the default instruction without exposure when %s",
      async (_, arrange) => {
        arrange();
        const result = await compact();

        expect(result?.summaryText).toContain("Synthetic PID 73142 running.");
        expect(instructionOf(flash)).toContain(AGENT_SUMMARIZATION_PROMPT);
        expect(eventsNamed("$experiment_exposure")).toHaveLength(0);
        expect(JSON.stringify(recordEvent.mock.calls)).not.toContain(FLAG);
        expect(JSON.stringify(recordEvent.mock.calls)).not.toContain(
          "foreground_prompt_variant",
        );
        // Ordinary compaction events keep their existing unflushed call.
        expect(eventsNamed("compaction_model_finished")[0]).toHaveLength(2);
      },
    );

    it.each([
      { case: "a caller without the opt-in", optIn: false },
      { case: "Ask", mode: "ask" as const, policy: { mode: "ask" as const } },
      {
        case: "baseline context",
        policy: { agentContextPolicy: "baseline" as const },
      },
      {
        case: "explicit Max context",
        policy: {
          agentContextPolicy: "expanded" as const,
          selectedModel: "hackerai-max" as const,
        },
      },
      {
        case: "a subagent's expanded shorthand",
        policy: { agentContextPolicy: undefined, expandedAgentContext: true },
      },
      { case: "a free plan", policy: { subscription: "free" as const } },
    ])("never assigns or exposes for $case", async (scenario) => {
      mockVariant.mockResolvedValue("concise");
      await compact({
        policy: policyFor(scenario.policy),
        mode: scenario.mode,
        optIn: scenario.optIn ?? true,
      });

      expect(mockVariant).not.toHaveBeenCalled();
      expect(instructionOf(flash)).not.toContain(
        AGENT_CONCISE_CHECKPOINT_PROMPT,
      );
      expect(eventsNamed("$experiment_exposure")).toHaveLength(0);
    });

    it("keeps the unchanged fallback instruction after an exposed concise primary fails", async () => {
      mockVariant.mockResolvedValue("concise");
      flash = new MockLanguageModelV3({
        doGenerate: async () => {
          throw new APICallError({
            message: "Synthetic 503",
            url: "https://synthetic.invalid",
            requestBodyValues: {},
            statusCode: 503,
            isRetryable: false,
          });
        },
      });
      models.set(DEEPSEEK_1017, flash);
      const glmFlash = new MockLanguageModelV3({
        doGenerate: async () => ({
          ...summary(),
          content: [
            {
              type: "text",
              text: jsonCheckpoint("agent", "Synthetic PID 73142 running."),
            },
          ],
        }),
      });
      models.set("model-glm-5.3-flash", glmFlash);

      const result = await compact();

      expect(result?.summaryText).toContain("Synthetic PID 73142 running.");
      expect(flash.doGenerateCalls).toHaveLength(1);
      expect(glmFlash.doGenerateCalls).toHaveLength(1);
      expect(instructionOf(flash)).toContain(AGENT_CONCISE_CHECKPOINT_PROMPT);
      const fallbackInstruction = instructionOf(glmFlash);
      expect(fallbackInstruction).not.toContain(
        AGENT_CONCISE_CHECKPOINT_PROMPT,
      );
      expect(fallbackInstruction).toContain("Return only a JSON object");
      expect(eventsNamed("$experiment_exposure")).toHaveLength(1);
      expect(
        eventsNamed("compaction_model_attempt_finished").map(([, p]) => p),
      ).toEqual([
        expect.objectContaining({
          attempt_index: 1,
          served_model: DEEPSEEK_1017,
          outcome: "error",
          foreground_prompt_variant: "concise",
        }),
        expect.objectContaining({
          attempt_index: 2,
          served_model: "model-glm-5.3-flash",
          outcome: "completed",
          foreground_prompt_variant: "concise",
        }),
      ]);
      expect(eventsNamed("compaction_model_finished")[0][1]).toMatchObject({
        fallback_used: true,
        primary_success: false,
        foreground_prompt_variant: "concise",
      });
    });

    it("assigns once per run and exposes each dispatched compaction once", async () => {
      mockVariant.mockResolvedValue("concise");
      const policy = policyFor();
      await compact({ policy });
      await compact({ policy });

      expect(mockVariant).toHaveBeenCalledTimes(1);
      expect(flash.doGenerateCalls).toHaveLength(2);
      const started = eventsNamed("compaction_model_started").map(
        ([, p]) => (p as Record<string, unknown>).compaction_id,
      );
      const exposed = eventsNamed("$experiment_exposure").map(
        ([, p]) => (p as Record<string, unknown>).compaction_id,
      );
      expect(new Set(started).size).toBe(2);
      expect(exposed).toEqual(started);
    });

    it("neither exposes nor sends a request when Stop lands during assignment", async () => {
      const controller = new AbortController();
      let resolveVariant!: (variant: string) => void;
      mockVariant.mockReturnValue(
        new Promise<string>((resolve) => {
          resolveVariant = resolve;
        }),
      );
      const pending = compact({ abortSignal: controller.signal });
      expect(mockVariant).toHaveBeenCalledTimes(1);
      controller.abort();
      resolveVariant("concise");

      await expect(pending).rejects.toBe(controller.signal.reason);
      expect(flash.doGenerateCalls).toHaveLength(0);
      expect(primary.doGenerateCalls).toHaveLength(0);
      expect(eventsNamed("$experiment_exposure")).toHaveLength(0);
      expect(eventsNamed("compaction_model_started")).toHaveLength(0);
    });
  });
});
