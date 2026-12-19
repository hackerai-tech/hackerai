import { beforeEach, describe, expect, it, jest } from "@jest/globals";
const mockInferenceConfigured = jest.fn(() => false);
const mockFlag =
  jest.fn<
    typeof import("@/lib/posthog/server").getPostHogBooleanFlagDecisionForUser
  >();
const mockEvent =
  jest.fn<
    (
      event: string,
      properties: Record<string, any>,
      options?: { flush?: boolean },
    ) => void
  >();
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: mockEvent },
  getPostHogBooleanFlagDecisionForUser: mockFlag,
}));
jest.mock("@/lib/ai/inference", () => ({
  ...jest.requireActual<typeof import("@/lib/ai/inference")>(
    "@/lib/ai/inference",
  ),
  isInferenceConfigured: mockInferenceConfigured,
}));
const {
  CompactionModelPolicy,
  COMPACTION_POLICY_VERSION,
  hasStructuredCompactionSummary,
} = require("../compaction-policy") as typeof import("../compaction-policy");
const { getCompactionSections, countMissingCompactionSections } =
  require("../structured-summary") as typeof import("../structured-summary");
const DEEPSEEK_1017 = "model-deepseek-v4.1-flash-1017-pro";
const context = {
  userId: "test-user",
  runId: "run-test",
  chatId: "chat-test",
  mode: "agent" as const,
  subscription: "pro" as const,
  baselineModel: "agent-model",
  platformAuthorized: false,
  onDiscardedUsage: jest.fn(),
};
const enableInference = () => {
  mockInferenceConfigured.mockReturnValue(true);
  mockFlag.mockResolvedValue(true);
};
describe("compaction model assignment and telemetry", () => {
  beforeEach(() => {
    mockInferenceConfigured.mockReturnValue(false);
    mockFlag.mockReset().mockResolvedValue(false);
    mockEvent.mockClear();
  });
  it.each(["free", "pro", "pro-plus", "ultra", "team"] as const)(
    "uses DeepSeek primary with Inference recovery for %s compaction in Ask and Agent",
    async (subscription) => {
      enableInference();
      for (const mode of ["ask", "agent"] as const) {
        const policy = new CompactionModelPolicy({
          ...context,
          subscription,
          mode,
        });
        const assignment = await policy.resolve();
        expect(assignment).toMatchObject({
          model: DEEPSEEK_1017,
          fallbackModel: "model-inference-cyber",
          largeSummary: true,
          policy: "deepseek_morph_cache_v1",
          flagEnabled: true,
        });
        expect(await policy.resolve()).toBe(assignment);
        policy.start(assignment, "durable");
        expect(mockEvent).toHaveBeenLastCalledWith(
          "compaction_model_started",
          expect.objectContaining({
            assigned_model: DEEPSEEK_1017,
            compaction_flag_key: "inference_cyber_v1",
            compaction_flag_enabled: true,
            summary_output_16k: true,
          }),
        );
      }
    },
  );
  it.each([
    ["hackerai-pro", "pro_deepseek_morph_cache_v1"],
    ["hackerai-max", "max_deepseek_morph_cache_v1"],
  ] as const)(
    "retains %s expanded context and Inference recovery",
    async (selectedModel, policy) => {
      enableInference();
      expect(
        await new CompactionModelPolicy({
          ...context,
          selectedModel,
          expandedAgentContext: true,
        }).resolve(),
      ).toMatchObject({
        model: DEEPSEEK_1017,
        fallbackModel: "model-inference-cyber",
        largeSummary: true,
        expandedAgentContext: true,
        policy,
      });
    },
  );
  it.each([false, null])(
    "uses DeepSeek without an Inference fallback when the Inference flag is %s",
    async (flag) => {
      mockInferenceConfigured.mockReturnValue(true);
      mockFlag.mockResolvedValue(flag);
      const assignment = await new CompactionModelPolicy(context).resolve();
      expect(assignment).toMatchObject({
        model: DEEPSEEK_1017,
        largeSummary: true,
        policy: COMPACTION_POLICY_VERSION,
        flagEnabled: false,
      });
      expect(assignment.fallbackModel).toBeUndefined();
    },
  );
  it("uses DeepSeek for every authorization context without an Inference flag lookup when Inference is not configured", async () => {
    for (const platformAuthorized of [false, true]) {
      const policy = new CompactionModelPolicy({
        ...context,
        platformAuthorized,
      });
      const assignment = await policy.resolve();
      expect(assignment).toMatchObject({
        model: DEEPSEEK_1017,
        largeSummary: true,
        policy: COMPACTION_POLICY_VERSION,
        flagEnabled: false,
      });
      expect(assignment.fallbackModel).toBeUndefined();
      expect(mockEvent).not.toHaveBeenCalled();
      policy.start(assignment, "durable");
      expect(mockEvent).toHaveBeenLastCalledWith(
        "compaction_model_started",
        expect.objectContaining({
          assigned_model: DEEPSEEK_1017,
          compaction_flag_key: null,
          compaction_flag_enabled: false,
          compaction_moderation_selected: platformAuthorized,
          summary_output_16k: true,
        }),
      );
      mockEvent.mockClear();
    }
    expect(mockFlag).not.toHaveBeenCalled();
  });
  it("counts direct recovery after a prepared timeout as fallback without inventing a foreground attempt", async () => {
    const policy = new CompactionModelPolicy(context);
    const telemetry = policy.start(await policy.resolve(), "run_scoped");
    telemetry.attempt("model-glm-5.3-flash", "completed", 1000);
    telemetry.finish("completed", "model-glm-5.3-flash");
    expect(mockEvent).toHaveBeenLastCalledWith(
      "compaction_model_finished",
      expect.objectContaining({
        attempt_count: 1,
        primary_success: false,
        fallback_used: true,
      }),
    );
  });
  it("exposes one foreground prompt per compaction even if dispatch is reported twice", async () => {
    const policy = new CompactionModelPolicy({
      ...context,
      agentContextPolicy: "paid_480k",
    });
    const telemetry = policy.start(await policy.resolve(), "run_scoped");
    telemetry.exposeForegroundPrompt("concise");
    telemetry.exposeForegroundPrompt("control");
    const exposures = mockEvent.mock.calls.filter(
      ([name]) => name === "$experiment_exposure",
    );
    expect(exposures).toHaveLength(1);
    expect(exposures[0][1]).toMatchObject({
      $feature_flag_response: "concise",
    });
    telemetry.finish("completed", DEEPSEEK_1017);
    expect(mockEvent).toHaveBeenLastCalledWith(
      "compaction_model_finished",
      expect.objectContaining({ foreground_prompt_variant: "concise" }),
      { flush: true },
    );
  });
  it("only counts tool pairing on otherwise unclassified Inference 400s", async () => {
    const policy = new CompactionModelPolicy(context);
    const attempt = policy.start(await policy.resolve(), "run_scoped");
    const requestBodyValues = {
      messages: [
        {
          role: "assistant",
          tool_calls: [
            {
              id: "private-call",
              function: { name: "private-name", arguments: "private-input" },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "private-other",
          content: "private-result",
        },
      ],
    };
    const error = { statusCode: 400, requestBodyValues };
    for (const [model, cause] of [
      ["model-inference-cyber", error],
      [DEEPSEEK_1017, error],
      ["model-inference-cyber", { ...error, statusCode: 502 }],
      [
        "model-inference-cyber",
        { ...error, data: { error: { code: "context_length_exceeded" } } },
      ],
    ] as const) {
      attempt.attempt(model, "error", 100, undefined, "provider_error", {
        cause,
      });
    }
    const [first, ...rest] = mockEvent.mock.calls
      .filter(([name]) => name === "compaction_model_attempt_finished")
      .map(([, props]) => props);
    expect(first).toMatchObject({
      summary_pairing_evidence: "complete",
      summary_message_count: 2,
      summary_tool_call_count: 1,
      summary_unmatched_calls: 1,
      summary_unmatched_results: 1,
    });
    for (const event of rest)
      expect(event).not.toHaveProperty("summary_pairing_evidence");
    expect(JSON.stringify(mockEvent.mock.calls)).not.toContain("private-");
  });
  it.each([
    [99_999, "lt_100k"],
    [100_000, "lt_200k"],
    [199_999, "lt_200k"],
    [200_000, "lt_400k"],
    [399_999, "lt_400k"],
    [400_000, "gte_400k"],
    [undefined, undefined],
    [Number.NaN, undefined],
    [-1, undefined],
  ] as const)(
    "bounds the DeepSeek history estimate %s on timeout",
    async (estimate, band) => {
      const policy = new CompactionModelPolicy(context);
      const cycle = policy.start(await policy.resolve(), "run_scoped");
      cycle.attempt(
        DEEPSEEK_1017,
        "error",
        60_000,
        undefined,
        "timeout",
        undefined,
        { historyTokens: estimate },
      );
      const event = mockEvent.mock.calls.find(
        ([name]) => name === "compaction_model_attempt_finished",
      )?.[1];
      expect(event).toMatchObject({
        input_tokens: null,
        usage_reported: false,
      });
      if (band) {
        expect(event).toHaveProperty("summary_history_estimate_v1", band);
        expect(Object.values(event)).not.toContain(estimate);
      } else {
        expect(event).not.toHaveProperty("summary_history_estimate_v1");
      }
    },
  );

  it("records safe provider rejection facts without response content", async () => {
    const policy = new CompactionModelPolicy(context);
    const attempt = policy.start(await policy.resolve(), "run_scoped");
    attempt.attempt(
      "model-inference-cyber",
      "error",
      1907,
      undefined,
      "provider_error",
      {
        statusCode: 400,
        responseBody: JSON.stringify({
          error: {
            code: "too_many_tool_calls",
            message: "private customer content",
          },
        }),
      },
    );
    const properties = mockEvent.mock.calls.find(
      ([name]) => name === "compaction_model_attempt_finished",
    )![1];
    expect(properties).toMatchObject({
      provider_status_code: 400,
      provider_error_code: "too_many_tool_calls",
    });
    expect(JSON.stringify(properties)).not.toContain(
      "private customer content",
    );
  });
  it.each(["free", "pro", "pro-plus", "ultra", "team"] as const)(
    "records DeepSeek-to-Inference recovery for %s and emits policy telemetry only at compaction",
    async (subscription) => {
      enableInference();
      const experiment = new CompactionModelPolicy({
        ...context,
        subscription,
      });
      const assignment = await experiment.resolve();
      expect(await experiment.resolve()).toBe(assignment);
      expect(assignment).toMatchObject({ model: DEEPSEEK_1017 });
      expect(mockEvent).not.toHaveBeenCalled();
      const first = experiment.start(assignment!, "durable");
      first.attempt(
        assignment!.model,
        "error",
        3,
        undefined,
        undefined,
        undefined,
        {
          cacheAlignedPrefix: true,
        },
      );
      first.attempt("model-inference-cyber", "completed", 4, {
        inputTokens: 0,
        inputTokensReported: true,
        outputTokens: 0,
        cost: 0,
      });
      first.finish("completed", "model-inference-cyber");
      const second = experiment.start(assignment!, "run_scoped");
      second.attempt(assignment!.model, "aborted", 2);
      second.finish("aborted");
      expect(
        mockEvent.mock.calls.filter(
          ([event]) => event === "$feature_flag_called",
        ),
      ).toHaveLength(0);
      const outcomes = mockEvent.mock.calls.filter(
        ([event]) => event === "compaction_model_finished",
      );
      expect(outcomes[0][1]).toMatchObject({
        compaction_policy: "deepseek_morph_cache_v1",
        subscription_tier: subscription,
        primary_success: false,
        fallback_used: true,
        attempt_count: 2,
        summary_output_16k: true,
      });
      expect(outcomes[1][1]).toMatchObject({
        outcome: "aborted",
        primary_success: false,
      });
      expect(outcomes[0][1].compaction_id).not.toEqual(
        outcomes[1][1].compaction_id,
      );
      const attempts = mockEvent.mock.calls.filter(
        ([event]) => event === "compaction_model_attempt_finished",
      );
      expect(attempts[0][1]).toMatchObject({
        cost_dollars: null,
        usage_reported: false,
        input_tokens: null,
        cache_aligned_prefix: true,
      });
      expect(attempts[1][1]).toMatchObject({
        cost_dollars: 0,
        usage_reported: true,
        input_tokens: 0,
        cache_aligned_prefix: false,
      });
      const serializedEvents = JSON.stringify(mockEvent.mock.calls);
      expect(serializedEvents).not.toContain("experiment_key");
      expect(serializedEvents).not.toContain("experiment_variant");
      expect(serializedEvents).not.toContain("error_message");
    },
  );
  it.each([
    ["hackerai-max", "max_deepseek_morph_cache_v1"],
    ["hackerai-pro", "pro_deepseek_morph_cache_v1"],
  ] as const)(
    "keeps %s summary outcomes in their own cohort",
    async (selectedModel, expectedPolicy) => {
      const policy = new CompactionModelPolicy({
        ...context,
        selectedModel,
        expandedAgentContext: true,
      });
      const assignment = await policy.resolve();
      expect(assignment.model).toBe(DEEPSEEK_1017);
      const telemetry = policy.start(assignment, "run_scoped");
      telemetry.finish("completed", DEEPSEEK_1017);
      expect(mockEvent).toHaveBeenCalledWith(
        "compaction_model_finished",
        expect.objectContaining({
          compaction_policy: expectedPolicy,
          outcome: "completed",
        }),
      );
    },
  );
  it.each([
    [false, undefined, "paid_480k_deepseek_morph_cache_v1"],
    [true, "model-inference-cyber", "paid_480k_deepseek_morph_cache_v1"],
  ] as const)(
    "gives paid 480K runs expanded summaries in their own cohort (inference=%s)",
    async (inference, fallbackModel, expectedPolicy) => {
      mockInferenceConfigured.mockReturnValue(inference);
      mockFlag.mockResolvedValue(inference);
      for (const selectedModel of [
        undefined,
        "auto",
        "hackerai-fast",
      ] as const) {
        const policy = new CompactionModelPolicy({
          ...context,
          selectedModel,
          agentContextPolicy: "paid_480k",
        });
        const assignment = await policy.resolve();
        expect(assignment).toMatchObject({
          model: DEEPSEEK_1017,
          ...(fallbackModel ? { fallbackModel } : {}),
          expandedAgentContext: true,
          largeSummary: true,
          policy: expectedPolicy,
        });
        expect(assignment.fallbackModel).toBe(fallbackModel);
        policy
          .start(assignment, "run_scoped")
          .finish("completed", DEEPSEEK_1017);
        expect(mockEvent).toHaveBeenLastCalledWith(
          "compaction_model_finished",
          expect.objectContaining({ compaction_policy: expectedPolicy }),
        );
      }
      expect(JSON.stringify(mockEvent.mock.calls)).not.toContain(
        "paid_agent_context",
      );
    },
  );
  it("keeps baseline, Ask and explicit Pro/Max compaction out of the paid cohort", async () => {
    const baseline = await new CompactionModelPolicy({
      ...context,
      agentContextPolicy: "baseline",
    }).resolve();
    expect(baseline).toMatchObject({
      model: DEEPSEEK_1017,
      policy: COMPACTION_POLICY_VERSION,
    });
    expect(baseline.expandedAgentContext).toBeUndefined();
    const ask = await new CompactionModelPolicy({
      ...context,
      mode: "ask",
      agentContextPolicy: "paid_480k",
    }).resolve();
    expect(ask.expandedAgentContext).toBeUndefined();
    expect(ask.policy).toBe(COMPACTION_POLICY_VERSION);
    expect(
      await new CompactionModelPolicy({
        ...context,
        selectedModel: "hackerai-pro",
        agentContextPolicy: "expanded",
      }).resolve(),
    ).toMatchObject({ policy: "pro_deepseek_morph_cache_v1" });
  });
  it.each(["agent", "ask"] as const)(
    "expands only Agent Max compaction, mode=%s",
    async (mode) => {
      const assignment = await new CompactionModelPolicy({
        ...context,
        mode,
        expandedAgentContext: true,
      }).resolve();
      expect(assignment.expandedAgentContext).toBe(
        mode === "agent" ? true : undefined,
      );
    },
  );
  it("evaluates once across repeated compactions without querying the retired 16k flag", async () => {
    enableInference();
    const policy = new CompactionModelPolicy(context);
    const first = await policy.resolve();
    mockFlag.mockResolvedValue(false);
    expect(await policy.resolve()).toBe(first);
    expect(first.largeSummary).toBe(true);
    expect(mockFlag).toHaveBeenCalledTimes(1);
    expect(mockFlag).toHaveBeenCalledWith(
      "inference_cyber_v1",
      "test-user",
      { subscription: "pro", subscription_tier: "pro" },
      { sendFeatureFlagEvents: false },
    );
  });
  it("rejects refusal prose and incomplete structured output, counting each missing exact heading", () => {
    const refusal = "I cannot summarize this content";
    expect(hasStructuredCompactionSummary(refusal, "agent")).toBe(false);
    expect(countMissingCompactionSections(refusal, "agent")).toBe(
      getCompactionSections("agent").length,
    );
    expect(
      hasStructuredCompactionSummary("## Current State\n(none)", "ask"),
    ).toBe(false);
    expect(
      countMissingCompactionSections("## Current State\n(none)", "ask"),
    ).toBe(getCompactionSections("ask").length - 1);

    const [first, second, third, ...rest] = getCompactionSections("agent");
    const complete = getCompactionSections("agent")
      .map((name) => `  ## ${name}  \n- (none)`)
      .join("\n");
    expect(hasStructuredCompactionSummary(complete, "agent")).toBe(true);
    expect(countMissingCompactionSections(complete, "agent")).toBe(0);
    // Near-miss headings and a repeated heading do not satisfy the validator.
    const nearMisses = [
      `### ${first}`,
      `## ${second}:`,
      `## ${third.toLowerCase()}`,
      ...rest.map((name) => `## ${name}`),
      `## ${rest[0]}`,
    ].join("\n- (none)\n");
    expect(hasStructuredCompactionSummary(nearMisses, "agent")).toBe(false);
    expect(countMissingCompactionSections(nearMisses, "agent")).toBe(3);
  });
});
