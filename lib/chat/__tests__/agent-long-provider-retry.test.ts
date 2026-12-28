import {
  AGENT_FINISH_CONTINUATION_LIMIT_MESSAGE,
  appendAgentFinishContinuationLimit,
  classifyAgentRetryFinalization,
  emptyRetryOutputBucket,
  emptyRetryReasoningShare,
  appendProviderEmptyResponseFailure,
  prepareAgentFinishContinuation,
  prepareAgentLoopContinuation,
  createAssistantContentLoopMonitor,
  decideProviderRecovery,
  getProviderOutputDiagnostics,
  hasUncertainProviderToolOutcome,
  isConfirmedToolFailureLoopStop,
  isTerminalEmptyAssistantResponse,
  detectAssistantContentLoopFromText,
  fitsAgentRecoveryContext,
  getMaxAgentFirstRecoveryModel,
  getNextProviderDisconnectRetryModel,
  getProviderRetryUsageOptions,
  prepareProviderDisconnectContinuation,
  shouldRetryAgentLongWithFallback,
  shouldRetryProviderStreamAfterNonDurableOutputLimit,
  shouldRetryProviderStreamAfterReasoningOnlyOutput,
  shouldRetryProviderStreamAfterInterruptedToolInput,
} from "../agent-long-provider-retry";
import { convertToModelMessages, type UIMessage } from "ai";
import { UsageTracker } from "@/lib/usage-tracker";

describe("empty retry final step output", () => {
  it.each([
    [0, "zero"],
    [1, "lt_1k"],
    [999, "lt_1k"],
    [1000, "lt_8k"],
    [7999, "lt_8k"],
    [8000, "lt_32k"],
    [31999, "lt_32k"],
    [32000, "gte_32k"],
    [40000, "gte_32k"],
  ] as const)(
    "buckets %i SDK output tokens independently of totals",
    (outputTokens, expected) => {
      expect(
        emptyRetryOutputBucket({
          outputTokens,
          totalTokens: 120000,
          raw: "PRIVATE",
        }),
      ).toBe(expected);
    },
  );

  it("keeps missing or invalid counts distinct from zero and ignores accessors", () => {
    const get = jest.fn(() => 1);
    for (const usage of [
      undefined,
      { totalTokens: 40000 },
      ...[-1, 1.5, NaN, Infinity, 2 ** 53, "4000", null].map(
        (outputTokens) => ({ outputTokens }),
      ),
      Object.create({ outputTokens: 1 }),
      Object.defineProperty({}, "outputTokens", { get }),
    ])
      expect(emptyRetryOutputBucket(usage)).toBe("unknown");
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    [10, 10, "all"],
    [10, 3, "some"],
    [10, 9, "some"],
    [10, 0, "none"],
  ] as const)(
    "reports reasoning share for %i output and %i reasoning tokens",
    (outputTokens, reasoningTokens, expected) => {
      expect(
        emptyRetryReasoningShare({
          outputTokens,
          outputTokenDetails: { reasoningTokens, textTokens: 0 },
          reasoningTokens: 0,
          raw: "PRIVATE",
        }),
      ).toBe(expected);
    },
  );

  it("returns unknown for missing, invalid, inconsistent or non-own counts without calling accessors", () => {
    const get = jest.fn(() => 1);
    const details = (reasoningTokens: unknown) => ({ reasoningTokens });
    const invalid = [-1, 1.5, NaN, Infinity, 2 ** 53, "4", null, undefined];
    for (const usage of [
      undefined,
      {},
      { outputTokens: 10 },
      { outputTokens: 10, outputTokenDetails: {} },
      { outputTokens: 10, outputTokenDetails: null },
      { outputTokens: 10, reasoningTokens: 10 },
      { outputTokens: 0, outputTokenDetails: details(0) },
      { outputTokens: 10, outputTokenDetails: details(11) },
      { outputTokenDetails: details(0) },
      ...invalid.map((outputTokens) => ({
        outputTokens,
        outputTokenDetails: details(0),
      })),
      ...invalid.map((reasoningTokens) => ({
        outputTokens: 10,
        outputTokenDetails: details(reasoningTokens),
      })),
      Object.assign(Object.create({ outputTokens: 10 }), {
        outputTokenDetails: details(0),
      }),
      Object.assign(Object.create({ outputTokenDetails: details(0) }), {
        outputTokens: 10,
      }),
      {
        outputTokens: 10,
        outputTokenDetails: Object.create({ reasoningTokens: 0 }),
      },
      Object.defineProperty(
        { outputTokenDetails: details(0) },
        "outputTokens",
        { get, enumerable: true },
      ),
      Object.defineProperty({ outputTokens: 10 }, "outputTokenDetails", {
        get,
        enumerable: true,
      }),
      {
        outputTokens: 10,
        outputTokenDetails: Object.defineProperty({}, "reasoningTokens", {
          get,
          enumerable: true,
        }),
      },
    ])
      expect(emptyRetryReasoningShare(usage)).toBe("unknown");
    expect(get).not.toHaveBeenCalled();
  });
});

describe("prepareAgentFinishContinuation", () => {
  const completedTool = {
    type: "tool-run_terminal_cmd",
    toolCallId: "completed",
    state: "output-available",
    input: { command: "check" },
    output: { ok: true },
  };
  const assistant = (parts: unknown[]) =>
    [{ id: "assistant", role: "assistant", parts }] as UIMessage[];

  it("continues an empty normal stop after completed work without repeating the tool", () => {
    const messages = assistant([
      { type: "step-start" },
      completedTool,
      { type: "step-start" },
      { type: "reasoning", text: "private" },
    ]);
    const continuation = prepareAgentFinishContinuation(messages, "stop");
    expect(continuation?.reason).toBe("empty_after_tools");
    expect(continuation?.messages[0].parts).toEqual([
      { type: "step-start" },
      completedTool,
    ]);
    expect(prepareAgentFinishContinuation(messages, "error")).toBeUndefined();
  });

  it("preserves the transcript when the assistant promises a next action but stops", () => {
    const messages = assistant([
      { type: "step-start" },
      completedTool,
      { type: "step-start" },
      { type: "text", text: "I'll verify the result now." },
    ]);
    expect(prepareAgentFinishContinuation(messages, "stop")).toEqual({
      reason: "announced_next_action",
      messages,
    });
  });

  it.each([
    "The result is verified and the task is complete.",
    "I found a blocker: the service is unavailable. Here is what I verified.",
    "I verified the first result. The second needs your approval.",
    "If you want, I'll check another case.",
    "I'll check the result. The result is good.",
  ])("allows a genuine result or blocker to finish: %s", (text) => {
    expect(
      prepareAgentFinishContinuation(
        assistant([{ type: "text", text }]),
        "stop",
      ),
    ).toBeUndefined();
  });

  it("refuses an uncertain tool outcome even if a later tool completed", () => {
    expect(
      prepareAgentFinishContinuation(
        assistant([
          { type: "step-start" },
          {
            type: "tool-run_terminal_cmd",
            toolCallId: "unknown",
            state: "input-available",
            input: {},
          },
          completedTool,
          { type: "text", text: "I'll verify the result now." },
        ]),
        "stop",
      ),
    ).toBeUndefined();
  });

  it("reports an unfinished second stop in both the saved answer and live stream", () => {
    const messages = assistant([
      { type: "text", text: "I'll check the remaining result." },
    ]);
    const write = jest.fn();
    appendAgentFinishContinuationLimit(messages, { write } as any, "assistant");
    expect(messages[0].parts).toContainEqual(
      expect.objectContaining({
        type: "text",
        text: AGENT_FINISH_CONTINUATION_LIMIT_MESSAGE,
      }),
    );
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "text-delta",
        delta: AGENT_FINISH_CONTINUATION_LIMIT_MESSAGE,
      }),
    );
  });

  it("uses the bounded finish message when the second stop has only completed tool output", () => {
    const messages = assistant([{ type: "step-start" }, completedTool]);
    const options = {
      messages,
      finishReason: "stop",
      aborted: false,
    };
    expect(
      classifyAgentRetryFinalization({
        ...options,
        finishContinuationAttempted: true,
      }),
    ).toBe("finish_continuation_limit");
    expect(
      classifyAgentRetryFinalization({
        ...options,
        finishContinuationAttempted: false,
      }),
    ).toBe("terminal_empty");
    expect(
      classifyAgentRetryFinalization({
        ...options,
        finishContinuationAttempted: true,
        aborted: true,
      }),
    ).toBeUndefined();
  });

  describe("terminal-empty shape diagnostic", () => {
    const user = { id: "user", role: "user", parts: [] };
    const finalize = (
      messages: unknown[],
      {
        finishReason = "stop",
        finishContinuationAttempted = false,
        aborted = false,
        onTerminalEmpty = jest.fn(),
      }: {
        finishReason?: string;
        finishContinuationAttempted?: boolean;
        aborted?: boolean;
        onTerminalEmpty?: jest.Mock;
      } = {},
    ) => ({
      outcome: classifyAgentRetryFinalization({
        messages: messages as UIMessage[],
        finishReason,
        finishContinuationAttempted,
        aborted,
        onTerminalEmpty,
      }),
      calls: onTerminalEmpty.mock.calls,
    });

    it.each([
      [
        "reasoning",
        assistant([
          { type: "data-agent-heartbeat" },
          { type: "text", text: "\n" },
          { type: "reasoning", text: "PRIVATE" },
        ]),
      ],
      [
        "blank_text",
        assistant([
          { type: "step-start" },
          { type: "text", text: " \n\t" },
          { type: "data-context-usage" },
        ]),
      ],
      [
        "metadata_only",
        assistant([{ type: "step-start" }, { type: "data-agent-heartbeat" }]),
      ],
      ["no_parts", assistant([])],
      ["no_parts", [{ id: "missing-parts", role: "assistant" }]],
      ["no_assistant", [user]],
      [
        "reasoning",
        [
          ...assistant([completedTool]),
          user,
          ...assistant([{ type: "reasoning", text: "PRIVATE" }]),
        ],
      ],
    ])(
      "reports one fixed %s shape for the final empty stop",
      (shape, messages) => {
        const result = finalize(messages);
        expect(result).toEqual({ outcome: "terminal_empty", calls: [[shape]] });
        expect(result.calls[0]).toHaveLength(1);
      },
    );

    const restartable = {
      type: "tool-save",
      toolCallId: "restartable",
      state: "input-streaming",
      input: { path: "PRIVATE" },
    };
    const inputAvailable = {
      type: "tool-run",
      state: "input-available",
      input: "PRIVATE",
    };

    // Without a step-start the diagnostic cannot place the final step.
    it.each([
      [
        "input_streaming",
        assistant([
          { type: "reasoning", text: "PRIVATE" },
          { type: "text", text: " " },
          {
            type: "tool-save",
            toolCallId: "pending",
            state: "input-streaming",
          },
        ]),
      ],
      [
        // The first blocker wins over restartable input and later blockers.
        "input_available",
        assistant([
          completedTool,
          restartable,
          inputAvailable,
          { type: "tool-x", output: { executionOutcome: "unknown" } },
        ]),
      ],
      [
        "approval_requested",
        assistant([
          restartable,
          { type: "tool-x", state: "approval-requested", input: "PRIVATE" },
        ]),
      ],
      ["other_incomplete", assistant([{ type: "tool-x", input: "PRIVATE" }])],
      [
        "execution_unknown",
        assistant([
          completedTool,
          {
            type: "tool-x",
            state: "output-available",
            output: {
              result: { executionOutcome: "unknown", data: "PRIVATE" },
            },
          },
          inputAvailable,
        ]),
      ],
      [
        "restartable_input",
        assistant([
          completedTool,
          restartable,
          { type: "reasoning", text: "PRIVATE" },
        ]),
      ],
      [
        "completed_only",
        assistant([
          completedTool,
          {
            type: "tool-x",
            state: "output-error",
            input: "PRIVATE",
            errorText: "PRIVATE",
          },
        ]),
      ],
      [
        // Earlier turns cannot describe the final stop.
        "completed_only",
        [
          ...assistant([inputAvailable, restartable]),
          user,
          ...assistant([completedTool]),
        ],
      ],
      [
        // A step-start on an earlier assistant does not describe this one.
        "completed_only",
        [
          ...assistant([{ type: "step-start" }, completedTool]),
          user,
          ...assistant([completedTool]),
        ],
      ],
    ])(
      "adds the fixed %s tool state for a final tool stop",
      (state, messages) => {
        const result = finalize(messages);
        expect(result).toEqual({
          outcome: "terminal_empty",
          calls: [["tool", state]],
        });
        // toEqual treats a trailing undefined as absent; pin the arity.
        expect(result.calls[0]).toHaveLength(2);
        expect(JSON.stringify(result.calls)).not.toContain("PRIVATE");
      },
    );

    it.each([
      [
        "earlier completed tool, final reasoning-only step",
        assistant([
          { type: "step-start" },
          completedTool,
          { type: "step-start" },
          { type: "reasoning", text: "PRIVATE" },
        ]),
        "completed_only",
        false,
      ],
      [
        "final completed tool",
        assistant([
          { type: "step-start" },
          { type: "reasoning", text: "PRIVATE" },
          { type: "step-start" },
          completedTool,
        ]),
        "completed_only",
        true,
      ],
      [
        "final streaming tool after blank output",
        assistant([
          { type: "step-start" },
          { type: "reasoning", text: "PRIVATE" },
          { type: "text", text: " " },
          {
            type: "tool-save",
            toolCallId: "pending",
            state: "input-streaming",
          },
        ]),
        "input_streaming",
        true,
      ],
    ])(
      "reports whether the last step has a tool for %s",
      (_label, messages, state, lastStepHasTool) => {
        const result = finalize(messages);
        expect(result).toEqual({
          outcome: "terminal_empty",
          calls: [["tool", state, lastStepHasTool]],
        });
        expect(JSON.stringify(result.calls)).not.toContain("PRIVATE");
      },
    );

    it.each([
      [
        "a bounded second stop after repeated completed tools",
        assistant([{ type: "step-start" }, completedTool, completedTool]),
        { finishContinuationAttempted: true },
        "finish_continuation_limit",
      ],
      [
        "a visible answer",
        assistant([{ type: "text", text: "Done" }]),
        {},
        undefined,
      ],
      ["an aborted stop", assistant([]), { aborted: true }, undefined],
      [
        "a quiet non-stop finish",
        assistant([{ type: "reasoning", text: "PRIVATE" }]),
        { finishReason: "length" },
        undefined,
      ],
    ])(
      "stays silent and keeps the outcome for %s",
      (_label, messages, options, outcome) => {
        expect(finalize(messages, options)).toEqual({ outcome, calls: [] });
      },
    );

    it("keeps terminal_empty when the diagnostic throws", () => {
      const onTerminalEmpty = jest.fn(() => {
        throw new Error("diagnostics unavailable");
      });
      expect(finalize(assistant([]), { onTerminalEmpty })).toEqual({
        outcome: "terminal_empty",
        calls: [["no_parts"]],
      });
    });
  });
});

describe("prepareProviderDisconnectContinuation", () => {
  it.each([
    [[], "missing_assistant"],
    [
      [
        {
          id: "assistant",
          role: "assistant",
          parts: [{ type: "text", text: "private output" }],
        },
      ],
      "missing_step_boundary",
    ],
  ])(
    "explains a rejected transcript without exposing its contents (%s)",
    (messages, reason) => {
      const onRejected = jest.fn();
      const options = { onRejected };

      expect(
        prepareProviderDisconnectContinuation(messages as UIMessage[], options),
      ).toBeUndefined();
      expect(onRejected.mock.calls).toEqual([[reason]]);
    },
  );

  it("keeps the existing rejection when diagnostic collection throws", () => {
    const options = {
      onRejected: () => {
        throw new Error("diagnostics unavailable");
      },
    };
    expect(prepareProviderDisconnectContinuation([], options)).toBeUndefined();
  });

  it("leaves provider-executed pending calls under provider ownership", () => {
    const pending = {
      type: "tool-search",
      toolCallId: "provider-owned",
      providerExecuted: true,
      state: "input-available",
      input: {},
    };
    const recovery = prepareProviderDisconnectContinuation([
      {
        id: "assistant",
        role: "assistant",
        parts: [
          { type: "step-start" },
          pending,
          { type: "step-start" },
          { type: "text", text: "Completed text", state: "done" },
          { type: "step-start" },
          { type: "text", text: "partial", state: "streaming" },
        ],
      } as UIMessage,
    ]);
    expect(recovery?.messages[0].parts).toContain(pending);
    expect(pending.state).toBe("input-available");
  });

  it("preserves completed text and tool output while removing only the failed step", () => {
    const messages = [
      { id: "user-1", role: "user", parts: [{ type: "text", text: "fix it" }] },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "text", text: "I found the issue.", state: "done" },
          {
            type: "tool-run_terminal_cmd",
            toolCallId: "call-1",
            state: "output-available",
            input: { command: "npm test" },
            output: { result: { exitCode: 0, output: "ok" } },
          },
          { type: "step-start" },
          { type: "text", text: "The final answer was cut", state: "done" },
        ],
      },
    ] as UIMessage[];

    const recovery = prepareProviderDisconnectContinuation(messages);

    expect(recovery).toMatchObject({
      removedPartCount: 2,
      preservedCompletedToolCount: 1,
      preservedTextPartCount: 1,
    });
    expect(recovery?.messages.at(-1)?.parts).toEqual([
      { type: "step-start" },
      { type: "text", text: "I found the issue.", state: "done" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "call-1",
        state: "output-available",
        input: { command: "npm test" },
        output: { result: { exitCode: 0, output: "ok" } },
      },
    ]);
  });

  it("keeps a completed tool result in the failed step and drops its partial tail", () => {
    const messages = [
      { id: "user-1", role: "user", parts: [{ type: "text", text: "fix it" }] },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          { type: "step-start" },
          {
            type: "tool-file",
            toolCallId: "call-1",
            state: "output-available",
            input: { action: "write", path: "/repo/a.ts" },
            output: { ok: true },
          },
          { type: "text", text: "Now I will", state: "streaming" },
        ],
      },
    ] as UIMessage[];

    const recovery = prepareProviderDisconnectContinuation(messages);

    expect(recovery?.removedPartCount).toBe(1);
    expect(recovery?.preservedCompletedToolCount).toBe(1);
    expect(recovery?.messages.at(-1)?.parts).toHaveLength(2);
  });

  it("continues after a completed tool without requiring a discarded suffix", () => {
    const messages = [
      {
        id: "assistant",
        role: "assistant",
        parts: [
          { type: "step-start" },
          {
            type: "tool-run_terminal_cmd",
            toolCallId: "call-1",
            state: "output-available",
            input: { command: "touch result" },
            output: "done",
          },
        ],
      },
    ] as UIMessage[];
    const onRejected = jest.fn();
    expect(
      prepareProviderDisconnectContinuation(messages, { onRejected }),
    ).toMatchObject({
      messages,
      removedPartCount: 0,
      preservedCompletedToolCount: 1,
    });
    expect(onRejected).not.toHaveBeenCalled();
  });

  it("removes an entirely incomplete first assistant step", () => {
    const messages = [
      { id: "user-1", role: "user", parts: [{ type: "text", text: "answer" }] },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "text", text: "partial", state: "done" },
        ],
      },
    ] as UIMessage[];

    const recovery = prepareProviderDisconnectContinuation(messages);

    expect(recovery?.removedPartCount).toBe(2);
    expect(recovery?.messages).toEqual([messages[0]]);
  });
});

describe("getNextProviderDisconnectRetryModel", () => {
  const deepSeek = "model-deepseek-v4.1-flash-1214-pro";
  const paid = (
    failedModel: string,
    recovery: {
      providerSkipAvailable?: boolean;
      needsVision?: boolean;
      fits?: (model: string) => boolean;
    } = {},
  ) =>
    getNextProviderDisconnectRetryModel({
      failedModel,
      completedRetryCount: 1,
      recoveryLeg: 2,
      subscription: "pro",
      paidDeepSeekRecovery: {
        providerSkipAvailable: false,
        needsVision: false,
        fits: () => true,
        ...recovery,
      },
    });

  it("retries a paid DeepSeek leg once without its upstream, then Ergo, then Grok Bedrock", () => {
    expect(paid(deepSeek, { providerSkipAvailable: true })).toBe(deepSeek);
    expect(paid(deepSeek)).toBe("model-ergo-1.0-bedrock");
    expect(paid(deepSeek, { needsVision: true })).toBe(
      "model-grok-4.6-bedrock",
    );
    expect(paid("model-ergo-1.0-bedrock")).toBe("model-grok-4.6-bedrock");
    expect(paid("model-grok-4.6-bedrock")).toBeUndefined();
  });

  it("skips a paid recovery model that cannot hold the continuation", () => {
    expect(
      paid(deepSeek, { fits: (model) => model === "model-grok-4.6-bedrock" }),
    ).toBe("model-grok-4.6-bedrock");
    expect(paid(deepSeek, { fits: () => false })).toBeUndefined();
    expect(paid("model-ergo-1.0-bedrock", { fits: () => false })).toBe(
      undefined,
    );
  });

  it("never continues a paid route on GLM or an unrelated model", () => {
    for (const failedModel of ["model-glm-5.3", "model-grok-4.6", "x"])
      expect(paid(failedModel)).toBeUndefined();
  });

  it("stops routes outside the paid chain and Max after its second leg", () => {
    expect(
      getNextProviderDisconnectRetryModel({
        failedModel: deepSeek,
        completedRetryCount: 0,
        recoveryLeg: 1,
      }),
    ).toBeUndefined();
    expect(
      getNextProviderDisconnectRetryModel({
        failedModel: deepSeek,
        completedRetryCount: 1,
        recoveryLeg: 2,
        selectedModelOverride: "hackerai-max",
        agentModelContextEnabled: true,
        subscription: "ultra",
        requiredContextTokens: 1000,
      }),
    ).toBeUndefined();
  });
});

describe("fitsAgentRecoveryContext", () => {
  const fits = (
    modelId: string,
    requiredContextTokens: number | undefined,
    fallbackModelIds?: string[],
  ) =>
    fitsAgentRecoveryContext({
      requiredContextTokens,
      policy: "paid_480k",
      subscription: "pro",
      modelId,
      fallbackModelIds,
    });

  it("admits a paid recovery leg only within the smallest serving model's threshold", () => {
    for (const [modelId, fallbacks] of [
      ["x-ai/grok-4.6", undefined],
      ["amazon/ergo-1.0", undefined],
      ["deepseek/deepseek-v4.1-flash-1017", ["x-ai/grok-4.6"]],
    ] as const) {
      expect(fits(modelId, 175_500, fallbacks && [...fallbacks])).toBe(true);
      expect(fits(modelId, 175_501, fallbacks && [...fallbacks])).toBe(false);
    }
    expect(fits("x-ai/grok-4.5", 416_000)).toBe(true);
    expect(fits("x-ai/grok-4.5", 416_001)).toBe(false);
    expect(fits("deepseek/deepseek-v4.1-flash-1017", 480_000)).toBe(true);
  });

  it("rejects an unknown continuation size", () => {
    expect(fits("deepseek/deepseek-v4.1-flash-1017", undefined)).toBe(false);
    expect(fits("deepseek/deepseek-v4.1-flash-1017", Number.NaN)).toBe(false);
  });
});

describe("shouldRetryAgentLongWithFallback", () => {
  it("treats an interrupted Desktop file write as unsafe to retry", () => {
    expect(
      hasUncertainProviderToolOutcome([
        {
          type: "tool-file",
          state: "output-available",
          output: {
            error: "File write did not complete: 2 of 5 chunks were confirmed",
            executionOutcome: "unknown",
            writeOutcome: "unknown",
            confirmedChunks: 2,
            totalChunks: 5,
          },
        },
      ]),
    ).toBe(true);
  });

  it("treats a completed terminal result with unknown execution as unsafe to retry", () => {
    expect(
      hasUncertainProviderToolOutcome([
        {
          type: "tool-run_terminal_cmd",
          state: "output-available",
          output: {
            result: { exitCode: null, executionOutcome: "unknown" },
          },
        },
      ]),
    ).toBe(true);
    expect(
      hasUncertainProviderToolOutcome([
        {
          type: "tool-run_terminal_cmd",
          state: "output-error",
          errorText: "transport failed",
          executionOutcome: "unknown",
        },
      ]),
    ).toBe(true);
  });

  it("keeps an unknown tool outcome out of automatic empty-answer recovery", () => {
    const parts = [
      {
        type: "tool-save",
        toolCallId: "unconfirmed",
        state: "input-available",
        input: {},
      },
      {
        type: "tool-save",
        toolCallId: "confirmed",
        state: "output-available",
        output: { ok: true },
      },
    ];
    expect(isTerminalEmptyAssistantResponse(parts, "stop")).toBe(true);
    expect(hasUncertainProviderToolOutcome(parts)).toBe(true);
    expect(
      shouldRetryAgentLongWithFallback(parts, {
        finishReason: "stop",
        hasTerminalProviderStreamError: false,
      }),
    ).toBe(false);
    const messages = [
      { id: "assistant", role: "assistant", parts },
    ] as UIMessage[];
    const write = jest.fn();
    appendProviderEmptyResponseFailure(messages, "assistant", {
      write,
    } as any);
    expect(messages[0].parts).toContainEqual(
      expect.objectContaining({
        toolCallId: "unconfirmed",
        state: "output-error",
        errorText: expect.stringContaining("outcome is unknown"),
      }),
    );
    expect(messages[0].parts).toContainEqual(parts[1]);
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "tool-output-error",
        toolCallId: "unconfirmed",
      }),
    );
  });

  it.each([
    [[], true],
    [[{ type: "step-start" }, { type: "reasoning", text: "hidden" }], true],
    [[{ type: "text", text: " \n" }], true],
    [[{ type: "text", text: "Done" }], false],
    [
      [{ type: "tool-save", state: "output-available", output: { ok: true } }],
      true,
    ],
    [[{ type: "file", mediaType: "text/plain" }], false],
  ])(
    "classifies normal-stop output without relying on hidden reasoning: %s",
    (parts, empty) => {
      expect(isTerminalEmptyAssistantResponse(parts, "stop")).toBe(empty);
      expect(isTerminalEmptyAssistantResponse(parts, "tool-calls")).toBe(false);
    },
  );

  it.each([
    { label: "empty output", parts: [] },
    { label: "only a step boundary", parts: [{ type: "step-start" }] },
    {
      label: "only blank text",
      parts: [{ type: "text", text: "  \n\t" }],
    },
    {
      label: "hidden reasoning and metadata",
      parts: [
        { type: "data-agent-heartbeat", data: { at: 1 } },
        { type: "step-start" },
        { type: "reasoning", text: "thinking", state: "done" },
        { type: "data-context-usage", data: { usedTokens: 100 } },
      ],
    },
  ])("retries an output limit with $label", ({ parts }) => {
    expect(
      shouldRetryAgentLongWithFallback(parts, {
        hasTerminalProviderStreamError: false,
        finishReason: "length",
      }),
    ).toBe(true);
  });

  it.each([
    {
      label: "visible text",
      parts: [{ type: "text", text: "partial answer" }],
    },
    {
      label: "a completed tool call",
      parts: [
        {
          type: "tool-run_terminal_cmd",
          state: "output-available",
          output: { result: { exitCode: 0 } },
        },
      ],
    },
  ])("preserves $label at the output limit", ({ parts }) => {
    expect(
      shouldRetryProviderStreamAfterNonDurableOutputLimit(parts, {
        finishReason: "length",
      }),
    ).toBe(false);
    expect(
      shouldRetryAgentLongWithFallback(parts, {
        hasTerminalProviderStreamError: false,
        finishReason: "length",
      }),
    ).toBe(false);
  });

  it("does not retry empty output after a normal stop", () => {
    expect(
      shouldRetryProviderStreamAfterNonDurableOutputLimit([], {
        finishReason: "stop",
      }),
    ).toBe(false);
  });

  it("preserves the legacy retry for streams that only emitted step-start", () => {
    expect(
      shouldRetryAgentLongWithFallback([{ type: "step-start" }], {
        hasTerminalProviderStreamError: false,
      }),
    ).toBe(true);
  });

  it("retries terminal provider errors that emitted only reasoning", () => {
    expect(
      shouldRetryAgentLongWithFallback(
        [
          { type: "step-start" },
          { type: "reasoning", text: "thinking", state: "done" },
        ],
        { hasTerminalProviderStreamError: true },
      ),
    ).toBe(true);
  });

  it("allows hidden metadata around reasoning-only provider output", () => {
    expect(
      shouldRetryAgentLongWithFallback(
        [
          { type: "data-agent-heartbeat", data: { at: 1 } },
          { type: "step-start" },
          { type: "reasoning", text: "thinking", state: "done" },
          { type: "data-context-usage", data: { usedTokens: 100 } },
        ],
        { hasTerminalProviderStreamError: true },
      ),
    ).toBe(true);
  });

  it("does not retry reasoning-only output for a non-terminal provider stream", () => {
    expect(
      shouldRetryAgentLongWithFallback(
        [
          { type: "step-start" },
          { type: "reasoning", text: "thinking", state: "done" },
        ],
        { hasTerminalProviderStreamError: false },
      ),
    ).toBe(false);
  });

  it("does not discard visible text when a provider stream fails", () => {
    expect(
      shouldRetryAgentLongWithFallback(
        [
          { type: "step-start" },
          { type: "reasoning", text: "thinking", state: "done" },
          { type: "text", text: "visible answer" },
        ],
        { hasTerminalProviderStreamError: true },
      ),
    ).toBe(false);
  });

  it("retries terminal provider errors during meaningful tool input streaming", () => {
    const parts = [
      { type: "step-start" },
      { type: "text", text: "I'll update the file now." },
      {
        type: "tool-file",
        toolCallId: "call_1",
        state: "input-streaming",
        input: {
          action: "write",
          path: "/repo/script.py",
          text: "partial file body",
        },
      },
    ];

    expect(hasUncertainProviderToolOutcome(parts)).toBe(false);

    expect(
      shouldRetryAgentLongWithFallback(parts, {
        hasTerminalProviderStreamError: true,
      }),
    ).toBe(true);
    expect(
      shouldRetryProviderStreamAfterInterruptedToolInput(parts, {
        hasTerminalProviderStreamError: true,
      }),
    ).toBe(true);
  });

  it("does not retry interrupted tool input without meaningful input", () => {
    expect(
      shouldRetryAgentLongWithFallback(
        [
          { type: "step-start" },
          {
            type: "tool-file",
            toolCallId: "call_1",
            state: "input-streaming",
            input: {},
          },
        ],
        { hasTerminalProviderStreamError: true },
      ),
    ).toBe(false);
  });

  it("does not replay an interrupted tool input after completed tool output", () => {
    const parts = [
      { type: "step-start" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "call_1",
        state: "output-available",
        input: { command: "npm test" },
        output: { result: { exitCode: 0, output: "ok" } },
      },
      {
        type: "tool-file",
        toolCallId: "call_2",
        state: "input-streaming",
        input: {
          action: "write",
          path: "/repo/script.py",
          text: "partial file body",
        },
      },
    ];

    expect(
      shouldRetryAgentLongWithFallback(parts, {
        hasTerminalProviderStreamError: true,
      }),
    ).toBe(false);
    expect(
      shouldRetryProviderStreamAfterInterruptedToolInput(parts, {
        hasTerminalProviderStreamError: true,
      }),
    ).toBe(false);
  });

  it("retries repeated assistant content loops even when visible text exists", () => {
    const repeatedLoop = Array.from(
      { length: 5 },
      () =>
        "create the zip: [Tool: run_terminal_cmd] Files are there. Let me create the zip:",
    ).join(" ");

    expect(
      shouldRetryAgentLongWithFallback(
        [{ type: "step-start" }, { type: "text", text: repeatedLoop }],
        { hasTerminalProviderStreamError: false },
      ),
    ).toBe(true);
  });

  it("retries when the agent doom-loop stop fired even with tool output", () => {
    expect(
      shouldRetryAgentLongWithFallback(
        [
          { type: "step-start" },
          {
            type: "tool-shell",
            toolCallId: "call_1",
            state: "output-available",
          },
        ],
        {
          hasTerminalProviderStreamError: false,
          stoppedDueToDoomLoop: true,
        },
      ),
    ).toBe(true);
  });

  it("does not switch providers after a confirmed non-executed tool failure loop", () => {
    expect(
      shouldRetryAgentLongWithFallback(
        [
          { type: "step-start" },
          {
            type: "tool-file",
            toolCallId: "call_1",
            state: "output-available",
          },
        ],
        {
          hasTerminalProviderStreamError: false,
          stoppedDueToDoomLoop: true,
          confirmedToolFailureLoop: true,
        },
      ),
    ).toBe(false);
  });

  it("only skips fallback for a single unchanged rejected call", () => {
    expect(
      isConfirmedToolFailureLoopStop(true, {
        toolNames: ["file"],
        repeatCount: 4,
        cycleLength: 1,
        confirmedNonExecution: true,
        toolCallCount: 1,
      }),
    ).toBe(true);
    expect(
      isConfirmedToolFailureLoopStop(true, {
        toolNames: ["file"],
        repeatCount: 5,
        cycleLength: 2,
        confirmedNonExecution: true,
        toolCallCount: 1,
      }),
    ).toBe(false);
    expect(
      isConfirmedToolFailureLoopStop(true, {
        toolNames: ["file"],
        repeatCount: 5,
        cycleLength: 1,
      }),
    ).toBe(false);
    expect(
      isConfirmedToolFailureLoopStop(true, {
        toolNames: ["file"],
        repeatCount: 5,
        cycleLength: 1,
        confirmedNonExecution: true,
        toolCallCount: 2,
      }),
    ).toBe(false);
  });

  it("can disable fresh repeated-text detection for aborted streams", () => {
    const repeatedLoop = Array.from(
      { length: 5 },
      () => "Sorry. Single clean command now:",
    ).join(" ");

    expect(
      shouldRetryAgentLongWithFallback(
        [{ type: "step-start" }, { type: "text", text: repeatedLoop }],
        { hasTerminalProviderStreamError: false },
      ),
    ).toBe(true);

    expect(
      shouldRetryAgentLongWithFallback(
        [{ type: "step-start" }, { type: "text", text: repeatedLoop }],
        {
          hasTerminalProviderStreamError: false,
          detectAssistantContentLoop: false,
        },
      ),
    ).toBe(false);
  });

  it("does not discard tool calls or tool output when a provider stream fails", () => {
    expect(
      shouldRetryAgentLongWithFallback(
        [
          { type: "step-start" },
          {
            type: "tool-shell",
            toolCallId: "call_1",
            state: "output-available",
          },
        ],
        { hasTerminalProviderStreamError: true },
      ),
    ).toBe(false);

    expect(
      shouldRetryAgentLongWithFallback(
        [
          { type: "step-start" },
          { type: "data-terminal", data: { toolCallId: "call_1" } },
        ],
        { hasTerminalProviderStreamError: true },
      ),
    ).toBe(false);
  });

  it("retries a terminal provider error before any assistant output", () => {
    expect(
      shouldRetryAgentLongWithFallback([], {
        hasTerminalProviderStreamError: true,
      }),
    ).toBe(true);
  });

  it.each([
    {
      label: "no output",
      parts: [{ type: "step-start" }],
    },
    {
      label: "partial text",
      parts: [{ type: "step-start" }, { type: "text", text: "partial answer" }],
    },
    {
      label: "completed tool call",
      parts: [
        { type: "step-start" },
        {
          type: "tool-run_terminal_cmd",
          toolCallId: "call-1",
          state: "output-available",
          output: { result: { exitCode: 0 } },
        },
      ],
    },
  ])("retries provider content blocks with $label", ({ parts }) => {
    expect(
      shouldRetryAgentLongWithFallback(parts, {
        hasTerminalProviderStreamError: true,
        providerContentBlocked: true,
      }),
    ).toBe(true);
  });

  it("does not treat a user abort as a provider retry", () => {
    expect(
      shouldRetryAgentLongWithFallback(
        [
          { type: "step-start" },
          { type: "reasoning", text: "thinking", state: "streaming" },
        ],
        {
          hasTerminalProviderStreamError: false,
          detectAssistantContentLoop: false,
        },
      ),
    ).toBe(false);
  });
});

describe("shouldRetryProviderStreamAfterReasoningOnlyOutput", () => {
  it("accepts terminal reasoning-only output with hidden metadata", () => {
    expect(
      shouldRetryProviderStreamAfterReasoningOnlyOutput(
        [
          { type: "data-agent-heartbeat", data: { at: 1 } },
          { type: "step-start" },
          { type: "reasoning", text: "thinking", state: "done" },
          { type: "data-context-usage", data: { usedTokens: 100 } },
        ],
        { hasTerminalProviderStreamError: true },
      ),
    ).toBe(true);
  });

  it.each([
    {
      label: "a completed tool side effect",
      parts: [
        { type: "step-start" },
        { type: "reasoning", text: "thinking", state: "done" },
        {
          type: "tool-run_terminal_cmd",
          toolCallId: "call_1",
          state: "output-available",
          output: { result: { exitCode: 0 } },
        },
      ],
    },
    {
      label: "visible text",
      parts: [
        { type: "step-start" },
        { type: "reasoning", text: "thinking", state: "done" },
        { type: "text", text: "partial answer" },
      ],
    },
    {
      label: "interrupted tool input",
      parts: [
        { type: "step-start" },
        { type: "reasoning", text: "thinking", state: "done" },
        {
          type: "tool-file",
          toolCallId: "call_1",
          state: "input-streaming",
          input: { path: "/repo/file.ts" },
        },
      ],
    },
  ])("rejects terminal output containing $label", ({ parts }) => {
    expect(
      shouldRetryProviderStreamAfterReasoningOnlyOutput(parts, {
        hasTerminalProviderStreamError: true,
      }),
    ).toBe(false);
  });

  it("rejects reasoning-only output without a terminal provider error", () => {
    expect(
      shouldRetryProviderStreamAfterReasoningOnlyOutput(
        [
          { type: "step-start" },
          { type: "reasoning", text: "thinking", state: "done" },
        ],
        { hasTerminalProviderStreamError: false },
      ),
    ).toBe(false);
  });
});

describe("assistant content loop detection", () => {
  it("detects a long repeated block interrupted by changing transition sentences", () => {
    const monitor = createAssistantContentLoopMonitor();
    const block =
      "Ok. Emit. Ok. Final. Ok. Emit. Ok. Write. Ok. Emit. Ok. Done. Ok. Emit. Ok.";
    let detected = false;
    for (const transition of [
      "I will finish now.",
      "Writing the answer next.",
      "Here is the final answer.",
      "Now I will stop.",
      "This is the result.",
      "Producing the response now.",
      "The answer follows below.",
      "Ending this turn now.",
    ]) {
      for (const delta of `${transition}\n\n${block}\n\n`.match(/.{1,17}/gs) ??
        []) {
        detected = monitor.appendDelta(delta).detected || detected;
      }
    }
    expect(detected).toBe(true);
  });

  it("does not flag repeated labels with distinct substantive results", () => {
    const text = Array.from(
      { length: 12 },
      (_, i) =>
        `Check ${i}: completed successfully. Result: unique finding ${i} explains different behavior and preserves evidence for case ${i}.`,
    ).join("\n\n");
    expect(detectAssistantContentLoopFromText(text).detected).toBe(false);
  });

  it("detects repeated text that arrives incrementally", () => {
    const monitor = createAssistantContentLoopMonitor();
    let detected = false;

    for (const delta of Array.from(
      { length: 6 },
      () => "Sorry. Single clean command now: ",
    )) {
      detected = monitor.appendDelta(delta).detected || detected;
    }

    expect(detected).toBe(true);
  });

  it("does not flag ordinary repeated task wording", () => {
    const detection = detectAssistantContentLoopFromText(
      [
        "I found the files and will create the archive.",
        "First I will verify the directory.",
        "Then I will run the zip command once.",
        "After that I will report the path.",
      ].join(" "),
    );

    expect(detection.detected).toBe(false);
  });

  it("does not flag repeated structural code inside fenced blocks", () => {
    const xamlAnswer = [
      "Here is the fixed SettingsPanel.xaml:",
      "```xml",
      "<Grid.RowDefinitions>",
      '  <RowDefinition Height="Auto"/>',
      '  <RowDefinition Height="Auto"/>',
      '  <RowDefinition Height="Auto"/>',
      '  <RowDefinition Height="Auto"/>',
      '  <RowDefinition Height="Auto"/>',
      '  <RowDefinition Height="Auto"/>',
      "</Grid.RowDefinitions>",
      "```",
    ].join("\n");

    const detection = detectAssistantContentLoopFromText(xamlAnswer);

    expect(detection.detected).toBe(false);
    expect(
      shouldRetryAgentLongWithFallback(
        [{ type: "step-start" }, { type: "text", text: xamlAnswer }],
        { hasTerminalProviderStreamError: false },
      ),
    ).toBe(false);
  });

  it("does not flag repeated structural code in an open fenced block while streaming", () => {
    const monitor = createAssistantContentLoopMonitor();
    let detected = false;

    for (const delta of [
      "```xml\n<Grid.RowDefinitions>\n",
      '  <RowDefinition Height="Auto"/>\n',
      '  <RowDefinition Height="Auto"/>\n',
      '  <RowDefinition Height="Auto"/>\n',
      '  <RowDefinition Height="Auto"/>\n',
      '  <RowDefinition Height="Auto"/>\n',
      '  <RowDefinition Height="Auto"/>\n',
    ]) {
      detected = monitor.appendDelta(delta).detected || detected;
    }

    expect(detected).toBe(false);
  });

  it("matches exact interrupted-loop semantics across boundary cases and avoids scanning phrases on healthy streams", () => {
    // 1. Exact boundary: 6 copies of a 16-token phrase (96 repeated tokens, density >= 0.7)
    const phrase16 = Array.from({ length: 16 }, (_, i) => `tok${i}`).join(" ");
    const boundaryText = Array.from(
      { length: 6 },
      (_, i) => `step${i} ${phrase16}`,
    ).join(" ");
    expect(detectAssistantContentLoopFromText(boundaryText)).toEqual({
      detected: true,
      reason: "repeated_text",
      repeatedText: phrase16,
      repeatCount: 6,
    });

    // 2. Just below count threshold (5 copies = 80 repeated tokens) must not trigger
    const belowCountText = Array.from(
      { length: 5 },
      (_, i) => `step${i} ${phrase16}`,
    ).join(" ");
    expect(detectAssistantContentLoopFromText(belowCountText).detected).toBe(
      false,
    );

    // 3. Repeated 8-token phrase with >= 6 copies but < 96 repeated tokens must not trigger,
    // while a longer 16-token phrase still triggers when >= 96 repeated tokens are present.
    const short8 = Array.from({ length: 8 }, (_, i) => `s${i}`).join(" ");
    const shortRepeated = Array.from(
      { length: 6 },
      (_, i) => `intro${i} alpha${i} beta${i} ${short8}`,
    ).join(" ");
    expect(detectAssistantContentLoopFromText(shortRepeated).detected).toBe(
      false,
    );

    // 4. Healthy long stream: should not allocate thousands of joined phrase strings.
    const healthy = Array.from(
      { length: 300 },
      (_, i) =>
        `Observation ${i}: endpoint /api/v${i % 7}/item-${i} returned HTTP ${200 + (i % 5)} with header x-req-${i}.`,
    ).join(" ");
    const joinSpy = jest.spyOn(Array.prototype, "join");
    try {
      const result = detectAssistantContentLoopFromText(healthy);
      expect(result.detected).toBe(false);
      // Before optimization, detectInterruptedTextLoop calls Array.prototype.join 5,925 times.
      expect(joinSpy.mock.calls.length).toBeLessThan(100);
    } finally {
      joinSpy.mockRestore();
    }
  });
});

describe("provider recovery decisions", () => {
  const eligible = {
    userCancelled: false,
    unrecoverableVision: false,
    alreadyRetried: false,
    streamAborted: false,
    loopRecovery: false,
    hasCandidate: true,
    modelEligible: true,
  };
  it.each([
    [{ userCancelled: true, loopRecovery: true }, "user_cancelled"],
    [{ unrecoverableVision: true }, "vision_recovery_unavailable"],
    [{ alreadyRetried: true }, "retry_budget_exhausted"],
    [{ streamAborted: true }, "stream_aborted"],
    [{ hasCandidate: false }, "no_safe_recovery"],
    [{ modelEligible: false }, "model_not_eligible"],
  ])("explains why recovery is blocked: %s", (overrides, reason) => {
    expect(decideProviderRecovery({ ...eligible, ...overrides })).toEqual({
      attempt: false,
      reason,
    });
  });
  it("allows eligible recovery and internal loop recovery", () => {
    expect(decideProviderRecovery(eligible)).toEqual({
      attempt: true,
      reason: "eligible",
    });
    expect(
      decideProviderRecovery({
        ...eligible,
        streamAborted: true,
        loopRecovery: true,
      }).attempt,
    ).toBe(true);
  });
  it("records output shape without content", () => {
    const diagnostics = getProviderOutputDiagnostics([
      { type: "step-start" },
      { type: "text", text: "private answer" },
      {
        type: "tool-file",
        state: "output-available",
        input: "private input",
        output: "private output",
      },
    ]);
    expect(diagnostics).toEqual({
      part_count: 3,
      completed_tool_count: 1,
      has_durable_output: true,
      has_step_boundary: true,
      uncertain_tool_outcome: false,
    });
    expect("first_uncertain_tool_state_v1" in diagnostics).toBe(false);
    expect(JSON.stringify(diagnostics)).not.toContain("private");
  });
  it.each([
    [
      "unconfirmed execution",
      { state: "input-available", input: "private input" },
      true,
      "input_available",
    ],
    [
      "nested unknown execution despite an available result",
      {
        state: "output-available",
        output: { result: { executionOutcome: "unknown" } },
      },
      true,
      "execution_unknown",
    ],
    [
      "confirmed execution",
      { state: "output-available", output: "private" },
      false,
      undefined,
    ],
    [
      "interrupted input before execution",
      { state: "input-streaming", input: "private partial input" },
      false,
      undefined,
    ],
    [
      "incomplete tool identity",
      { state: "input-streaming" },
      true,
      "input_streaming",
    ],
    [
      "pending approval",
      { state: "approval-requested", input: "private input" },
      true,
      "approval_requested",
    ],
    [
      "untrusted state",
      { state: "private-state", input: "private input" },
      true,
      "other_incomplete",
    ],
    ["missing state", { input: "private input" }, true, "other_incomplete"],
  ])(
    "distinguishes %s in output diagnostics",
    (_name, tool, uncertain, firstUncertainState) => {
      const parts = [
        { type: "step-start" },
        { type: "text", text: "private answer" },
        { type: "tool-save", ...tool },
      ];
      const diagnostics = getProviderOutputDiagnostics(parts);
      // Durable output and a step boundary alone cannot explain recovery safety.
      expect(diagnostics.has_durable_output).toBe(true);
      expect(diagnostics.has_step_boundary).toBe(true);
      expect(diagnostics.uncertain_tool_outcome).toBe(uncertain);
      expect(hasUncertainProviderToolOutcome(parts)).toBe(uncertain);
      // The state names the blocker only when recovery is actually blocked.
      expect("first_uncertain_tool_state_v1" in diagnostics).toBe(uncertain);
      expect(diagnostics.first_uncertain_tool_state_v1).toBe(
        firstUncertainState,
      );
      expect(JSON.stringify(diagnostics)).not.toContain("private");
    },
  );
  it("reports the first blocking tool in output diagnostics order", () => {
    const parts = [
      { type: "step-start" },
      { type: "tool-private-read", state: "output-available", output: "ok" },
      {
        type: "tool-private-write",
        state: "input-streaming",
        input: "private partial input",
      },
      {
        type: "tool-private-save",
        state: "input-available",
        input: "private input",
      },
      {
        type: "tool-private-run",
        state: "output-available",
        output: { executionOutcome: "unknown", detail: "private output" },
      },
    ];
    const diagnostics = getProviderOutputDiagnostics(parts);
    expect(diagnostics.uncertain_tool_outcome).toBe(true);
    expect(hasUncertainProviderToolOutcome(parts)).toBe(true);
    // Skips completed and restartable parts; a later unknown cannot override.
    expect(diagnostics.first_uncertain_tool_state_v1).toBe("input_available");
    expect(JSON.stringify(diagnostics)).not.toContain("private");
  });
});

describe("Agent Max final recovery admission", () => {
  const deepSeek = "model-deepseek-v4.1-flash-1214-pro";
  // Expanded Max context on the 1M DeepSeek route (no transparent fallbacks)
  // compacts at 488,288 tokens; the baseline subscription budget at 256,000.
  it.each([
    [true, 488_288, deepSeek],
    [true, 488_289, undefined],
    [false, 256_000, deepSeek],
    [false, 256_001, undefined],
    [true, undefined, undefined],
    [true, NaN, undefined],
    [true, -1, undefined],
  ])(
    "keeps the second recovery on DeepSeek within its capacity (expanded=%s, %s tokens)",
    (agentModelContextEnabled, requiredContextTokens, expected) => {
      expect(
        getNextProviderDisconnectRetryModel({
          recoveryLeg: 1,
          failedModel: deepSeek,
          completedRetryCount: 1,
          selectedModelOverride: "hackerai-max",
          agentModelContextEnabled,
          subscription: "ultra",
          requiredContextTokens,
        }),
      ).toBe(expected);
    },
  );
  it("recovers Max Agent Grok on Bedrock before DeepSeek", () => {
    expect(
      getMaxAgentFirstRecoveryModel({
        mode: "agent",
        selectedModelOverride: "hackerai-max",
        baselineModel: "model-grok-4.6",
      }),
    ).toBe("model-grok-4.6-bedrock");
    for (const [mode, selectedModelOverride, baselineModel] of [
      ["ask", "hackerai-max", "model-grok-4.6"],
      ["agent", "hackerai-pro", "model-grok-4.6"],
      ["agent", "hackerai-max", "model-glm-5.3"],
    ]) {
      expect(
        getMaxAgentFirstRecoveryModel({
          mode,
          selectedModelOverride,
          baselineModel,
        }),
      ).toBeUndefined();
    }
  });
  // A content-filter retry records no disconnect attempt, so Bedrock's
  // failure hands off to DeepSeek whichever count it reports.
  it.each([
    [0, 256_000, deepSeek],
    [1, 256_000, deepSeek],
    [1, 256_001, undefined],
    [1, undefined, undefined],
  ])(
    "hands a failed Bedrock recovery to DeepSeek within its capacity (count=%s, %s tokens)",
    (completedRetryCount, requiredContextTokens, expected) => {
      expect(
        getNextProviderDisconnectRetryModel({
          recoveryLeg: 1,
          failedModel: "model-grok-4.6-bedrock",
          completedRetryCount,
          selectedModelOverride: "hackerai-max",
          agentModelContextEnabled: false,
          subscription: "ultra",
          requiredContextTokens,
        }),
      ).toBe(expected);
    },
  );
  it.each([
    ["a third attempt", deepSeek, 2],
    ["a leg that did not run on DeepSeek", "model-grok-4.6", 1],
    ["a legacy GLM leg", "model-glm-5.3", 1],
    ["a recovery after a non-disconnect first leg", deepSeek, 0],
  ] as const)(
    "never returns to Grok after %s",
    (_name, failedModel, completedRetryCount) => {
      expect(
        getNextProviderDisconnectRetryModel({
          recoveryLeg: 1,
          failedModel,
          completedRetryCount,
          selectedModelOverride: "hackerai-max",
          agentModelContextEnabled: true,
          requiredContextTokens: 1000,
        }),
      ).toBeUndefined();
    },
  );
});

it("allows an explicitly enabled empty pre-stream recovery but never drops an uncertain tool", () => {
  expect(prepareProviderDisconnectContinuation([])).toBeUndefined();
  expect(
    prepareProviderDisconnectContinuation([], { allowEmptyResponse: true }),
  ).toEqual({
    messages: [],
    removedPartCount: 0,
    preservedCompletedToolCount: 0,
    preservedUnknownToolCount: 0,
    preservedTextPartCount: 0,
  });
  expect(
    prepareProviderDisconnectContinuation(
      [
        {
          id: "pending",
          role: "assistant",
          parts: [
            {
              type: "tool-run_terminal_cmd",
              toolCallId: "uncertain",
              state: "input-available",
              input: { cmd: "mutation" },
            },
          ],
        },
      ],
      { allowEmptyResponse: true },
    ),
  ).toBeUndefined();
});

describe("prepareAgentLoopContinuation", () => {
  const write = {
    type: "tool-file_write",
    toolCallId: "write-once",
    state: "output-available",
    input: { path: "/tmp/fixture.txt", text: "fixture\n" },
    output: { success: true },
  };
  const missing = {
    type: "tool-file_read",
    toolCallId: "read-missing",
    state: "output-error",
    input: { path: "/tmp/missing" },
    errorText: "File not found",
  };
  const assistant = (parts: unknown[]) =>
    [{ id: "primary", role: "assistant", parts }] as UIMessage[];

  it("keeps completed actions and failed attempts exactly once in the fallback provider request", async () => {
    const messages = assistant([
      { type: "step-start" },
      write,
      { type: "text", text: "Repeating prose" },
      { type: "step-start" },
      missing,
      { type: "reasoning", text: "Repeating reasoning" },
    ]);
    const before = JSON.parse(JSON.stringify(messages));
    const continuation = prepareAgentLoopContinuation(messages)!;
    expect(messages).toEqual(before);
    expect(continuation.messages).toEqual(
      assistant([
        { type: "step-start" },
        write,
        { type: "step-start" },
        missing,
      ]),
    );
    const providerMessages = await convertToModelMessages(
      continuation.messages,
    );
    const parts = providerMessages.flatMap((message) =>
      Array.isArray(message.content) ? message.content : [],
    );
    expect(
      parts
        .filter((part) => part.type === "tool-call")
        .map((part) => part.toolCallId),
    ).toEqual(["write-once", "read-missing"]);
    expect(
      parts
        .filter((part) => part.type === "tool-result")
        .map((part) => part.toolCallId),
    ).toEqual(["write-once", "read-missing"]);
    expect(JSON.stringify(providerMessages)).not.toContain("Repeating");
    expect(JSON.stringify(providerMessages)).toContain("File not found");
  });

  it.each([
    { ...write, output: undefined, state: "input-available" },
    { ...write, output: undefined, state: "input-streaming" },
    { ...write, output: { executionOutcome: "unknown" } },
    { ...write, output: { result: { executionOutcome: "unknown" } } },
    { ...write, type: "dynamic-tool", toolName: "file_write" },
    { ...write, providerExecuted: true },
  ])(
    "blocks fallback rather than erasing an uncertain action: %j",
    (uncertain) => {
      expect(
        prepareAgentLoopContinuation([
          ...assistant([uncertain]),
          { id: "later", role: "assistant", parts: [write] } as UIMessage,
        ]),
      ).toBeUndefined();
    },
  );

  it("keeps an already delivered user reply in the replacement model's history", async () => {
    const reply = {
      type: "tool-wait_for_user",
      toolCallId: "answered-once",
      state: "output-available",
      input: { questions: [{ id: "label", question: "Alpha or Beta?" }] },
      output: { success: true, wait_outcome: "message_arrived", reply: "Beta" },
    };
    const continuation = prepareAgentLoopContinuation(
      assistant([
        { type: "step-start" },
        write,
        { type: "step-start" },
        reply,
        { type: "step-start" },
        { type: "text", text: "LOOPING_OUTPUT" },
      ]),
    )!;
    const providerMessages = await convertToModelMessages(
      continuation.messages,
    );
    const results = providerMessages
      .flatMap((message) =>
        Array.isArray(message.content) ? message.content : [],
      )
      .filter((part) => part.type === "tool-result");
    expect(results.map((part) => part.toolCallId)).toEqual([
      "write-once",
      "answered-once",
    ]);
    expect(results[1]).toMatchObject({
      output: { type: "json", value: reply.output },
    });
    expect(JSON.stringify(providerMessages)).not.toContain("LOOPING_OUTPUT");
  });

  it("does not pass provider item IDs or signatures into the replacement model", async () => {
    const continuation = prepareAgentLoopContinuation(
      assistant([
        {
          ...write,
          callProviderMetadata: { openai: { itemId: "old-provider-item" } },
          resultProviderMetadata: {
            openrouter: { reasoning_details: "old-signature" },
          },
        },
      ]),
    )!;
    expect(continuation.messages[0].parts).toEqual([write]);
    expect(
      JSON.stringify(await convertToModelMessages(continuation.messages)),
    ).not.toMatch(/old-provider-item|old-signature/);
  });

  it("permits a bounded clean replacement for a prose-only loop", () => {
    expect(
      prepareAgentLoopContinuation(
        assistant([
          { type: "text", text: "looping text" },
          { type: "reasoning", text: "looping reasoning" },
        ]),
      ),
    ).toEqual({ messages: [] });
  });

  it("keeps transaction order across multiple assistant messages", () => {
    expect(
      prepareAgentLoopContinuation([
        ...assistant([write]),
        { id: "second", role: "assistant", parts: [missing] } as UIMessage,
      ])?.messages.map((message) => message.id),
    ).toEqual(["primary", "second"]);
  });
});

describe("getProviderRetryUsageOptions", () => {
  const reasoningOnly = [
    { type: "step-start" },
    { type: "reasoning", text: "hidden work" },
  ];

  // Same derivation both Ask and Agent callers use before a full retry.
  const retryWithFallback = (finishReason: string) => {
    const tracker = new UsageTracker();
    tracker.accumulateStep(
      { inputTokens: 1_000, outputTokens: 8_000, raw: { cost: 0.5 } },
      "primary",
    );
    tracker.prepareModelRetry(
      getProviderRetryUsageOptions({
        loopRecovery: false,
        nonDurableOutputLimit:
          shouldRetryProviderStreamAfterNonDurableOutputLimit(reasoningOnly, {
            finishReason,
          }),
      }),
    );
    tracker.accumulateStep(
      { inputTokens: 1_000, outputTokens: 100, raw: { cost: 0.1 } },
      "fallback",
    );
    return tracker;
  };

  it("bills the primary leg that spent its output allowance without durable output", () => {
    const tracker = retryWithFallback("length");
    expect(tracker.computeCostDollars("fallback")).toBeCloseTo(0.6);
    expect(tracker.outputTokens).toBe(8_100);
  });

  it("replaces the failed leg after an ordinary provider error", () => {
    const tracker = retryWithFallback("error");
    expect(tracker.computeCostDollars("fallback")).toBeCloseTo(0.1);
    expect(tracker.outputTokens).toBe(100);
  });
});
