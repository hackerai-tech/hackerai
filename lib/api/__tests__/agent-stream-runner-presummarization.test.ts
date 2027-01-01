/**
 * Verifies that pre-summarization messages dropped by history-load token
 * truncation are merged back into the step-0 durable summarization pass so
 * Turn 1 is summarized instead of silently dropped, while keeping the live
 * state bounded if summarization is skipped or fails.
 */
import type { ModelMessage, UIMessage } from "ai";

const mockStreamText = jest.fn();
const mockRunSummarizationStep = jest.fn();

jest.mock("server-only", () => ({}));
jest.mock("@/lib/db/actions", () => ({}));
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(async () => false),
  phLogger: { event: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));
jest.mock("ai", () => ({
  asSchema: jest.requireActual("ai").asSchema,
  convertToModelMessages: jest.fn(async (messages: UIMessage[]) =>
    messages.map((message) => ({
      role: message.role,
      content: message.parts
        .filter((part) => part.type === "text")
        .map((part) => (part as { text: string }).text)
        .join("\n"),
    })),
  ),
  stepCountIs: jest.fn(() => () => false),
  streamText: (options: unknown) => mockStreamText(options),
  generateText: jest.fn(),
  wrapLanguageModel: jest.fn(({ model }) => model),
}));
jest.mock("@/lib/api/chat-stream-helpers", () => ({
  applyPrepareStepReminders: async (messages: ModelMessage[]) => messages,
  buildProviderOptions: () => ({}),
  buildSystemPrompt: (prompt: string) => prompt,
  getFallbackSlugs: () => [],
  isXaiSafetyError: () => false,
  resolveServedModelForCostAccounting: ({
    modelName,
    responseModel,
  }: {
    modelName: string;
    responseModel?: string;
  }) => responseModel ?? modelName,
  runSummarizationStep: (...args: unknown[]) =>
    mockRunSummarizationStep(...args),
}));
jest.mock("@/lib/chat/summarization", () => ({
  compactModelMessagesInRun: jest.fn(),
  finishPreparedInRunCompaction: jest.fn(),
  generatePreparedRollingSummary: jest.fn(),
}));
jest.mock("@/lib/chat/summarization/provider-pressure", () => ({
  getProviderPromptPressure: () => null,
}));
jest.mock("@/lib/chat/agent-long-provider-retry", () => ({
  createAssistantContentLoopMonitor: () => ({ appendDelta: jest.fn() }),
}));
jest.mock("@/lib/chat/compaction/prune-tool-outputs", () => ({
  filterEmptyAssistantMessages: (messages: ModelMessage[]) => messages,
  repairAnthropicModelMessagesWithTelemetry: (messages: ModelMessage[]) => ({
    action: "none",
    messages,
  }),
  pruneToolOutputs: (messages: UIMessage[]) => ({ messages, prunedCount: 0 }),
  pruneModelMessages: (messages: ModelMessage[]) => ({
    messages,
    prunedCount: 0,
  }),
  limitModelImageToolResults: (messages: ModelMessage[]) => ({
    messages,
    totalImageCount: 0,
    elidedImageCount: 0,
  }),
}));
jest.mock("@/lib/ai/providers", () => ({
  isAnthropicModel: () => false,
  isDeepSeekModel: () => false,
  PDF_PARSER_ENGINE_HEADER: "x-hackerai-openrouter-pdf-parser-engine",
  PDF_PARSER_RECOVERY_HEADER: "x-hackerai-openrouter-pdf-parser-recovery",
}));
jest.mock("@/lib/ai/tools/utils/pty-session-manager", () => ({
  ptySessionManager: {
    closeAllSessions: jest.fn(),
    closeAll: jest.fn(async () => undefined),
  },
}));
jest.mock("@/lib/ai/tools/prompt-serialization", () => ({
  createPromptSerializationTools: () => ({}),
}));
jest.mock("@/lib/api/openrouter-metadata", () => ({
  extractOpenRouterMetadata: () => ({}),
  extractOpenRouterMetadataFromError: () => ({}),
  fetchOpenRouterGenerationMetadata: async () => ({}),
  mergeOpenRouterMetadata: () => ({}),
}));
jest.mock("@/lib/provider-usage-cost", () => ({
  ...jest.requireActual("@/lib/provider-usage-cost"),
  getOpenRouterUpstreamInferenceCostFromUsageRaw: () => undefined,
}));
jest.mock("@/lib/utils/error-utils", () => ({
  ...jest.requireActual("@/lib/utils/error-utils"),
  classifyProviderOverflowError: () => null,
  isProviderContentBlockedFinishReasonError: () => false,
}));

const {
  createAgentStream,
  initAgentStreamState,
}: typeof import("@/lib/api/agent-stream-runner") = require("@/lib/api/agent-stream-runner");

function buildContext() {
  return {
    trackedProvider: { languageModel: () => ({ modelId: "test-model" }) },
    currentSystemPrompt: "system",
    tools: {},
    mode: "agent" as const,
    endpoint: "agent" as const,
    userId: "user-1",
    subscription: "pro" as const,
    chatId: "chat-1",
    fileTokens: {},
    noteInjectionOpts: {
      userId: "user-1",
      subscription: "pro" as const,
      shouldIncludeNotes: false,
    },
    systemPromptTokens: 100,
    ctxSystemTokens: 100,
    ctxMaxTokens: 276_000,
    streamStartTime: Date.now(),
    contextUsageOn: true,
    isReasoningModel: false,
    platformAuthorized: false,
    maxDurationMs: 60_000,
    writer: { write: jest.fn() },
    abortController: new AbortController(),
    summarizationTracker: {
      hasSummarized: false,
      summarizationCount: 0,
      recordSummarization: jest.fn(),
      recordSummarizationUsage: jest.fn(),
      recordContextPressure: jest.fn(),
      recordSteer: jest.fn(),
    },
    usageTracker: {
      recordStepUsage: jest.fn(),
      accumulateSummarization: jest.fn(),
    },
    getTodoManager: () => ({ getAllTodos: () => [] }),
    ensureSandbox: jest.fn(),
    sandboxManager: {},
    budgetMonitor: null,
  };
}

describe("createAgentStream pre-summarization dropped prefix recovery", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStreamText.mockImplementation((options: unknown) => ({ options }));
  });

  it("merges preSummarizationDroppedMessages into step-0 durable summarization and disables authoritative skip", async () => {
    const turn1: UIMessage = {
      id: "turn-1",
      role: "user",
      parts: [{ type: "text", text: "Target scope: app.example.invalid" }],
    };
    const turn2Assistant: UIMessage = {
      id: "turn-1-asst",
      role: "assistant",
      parts: [{ type: "text", text: "Initial recon complete" }],
    };
    const turn2User: UIMessage = {
      id: "turn-2",
      role: "user",
      parts: [{ type: "text", text: "Continue testing /admin" }],
    };
    const summarizedMsg: UIMessage = {
      id: "summary-msg",
      role: "user",
      parts: [
        {
          type: "text",
          text: "<context_summary>\nScope: app.example.invalid\n</context_summary>",
        },
      ],
    };

    mockRunSummarizationStep.mockResolvedValueOnce({
      summarizationAttempted: true,
      needsSummarization: true,
      summarizedMessages: [summarizedMsg, turn2User],
    });

    const state = initAgentStreamState([turn2Assistant, turn2User], {
      usedTokens: 200_000,
      maxTokens: 276_000,
    });
    state.sourceUiMessages = [turn2Assistant, turn2User];
    state.preSummarizationDroppedMessages = [turn1];

    await createAgentStream("test-model", buildContext() as any, state);
    const { prepareStep } = mockStreamText.mock.calls[0][0] as {
      prepareStep: (args: {
        messages: ModelMessage[];
        steps: unknown[];
      }) => Promise<unknown>;
    };

    await prepareStep({
      messages: [
        { role: "assistant", content: "Initial recon complete" },
        { role: "user", content: "Continue testing /admin" },
      ],
      steps: [],
    });

    expect(mockRunSummarizationStep).toHaveBeenCalledTimes(1);
    const call = mockRunSummarizationStep.mock.calls[0][0] as {
      messages: UIMessage[];
      sourceUiMessages: UIMessage[];
      preparedInputTokensAuthoritative: boolean;
      preparedInputTokens: number | undefined;
    };
    expect(call.messages.map((m) => m.id)).toEqual([
      "turn-1",
      "turn-1-asst",
      "turn-2",
    ]);
    expect(call.sourceUiMessages.map((m) => m.id)).toEqual([
      "turn-1",
      "turn-1-asst",
      "turn-2",
    ]);
    expect(call.preparedInputTokensAuthoritative).toBe(false);
    expect(call.preparedInputTokens).toBeUndefined();
    expect(state.preSummarizationDroppedMessages).toBeUndefined();
    expect(state.finalMessages.map((m) => m.id)).toEqual([
      "summary-msg",
      "turn-2",
    ]);
  });

  it("places dropped messages after an existing leading summary message and falls back safely if summarization is skipped", async () => {
    const existingSummary: UIMessage = {
      id: "existing-summary",
      role: "user",
      parts: [
        {
          type: "text",
          text: "<context_summary>\nPrior summary\n</context_summary>",
        },
      ],
    };
    const droppedPostCutoff: UIMessage = {
      id: "post-cutoff-1",
      role: "user",
      parts: [{ type: "text", text: "Check /api/v1" }],
    };
    const latestUser: UIMessage = {
      id: "post-cutoff-2",
      role: "user",
      parts: [{ type: "text", text: "Now check /api/v2" }],
    };

    mockRunSummarizationStep.mockResolvedValueOnce({
      summarizationAttempted: true,
      needsSummarization: false,
    });

    const state = initAgentStreamState([existingSummary, latestUser], {
      usedTokens: 200_000,
      maxTokens: 276_000,
    });
    state.sourceUiMessages = [existingSummary, latestUser];
    state.preSummarizationDroppedMessages = [droppedPostCutoff];

    await createAgentStream("test-model", buildContext() as any, state);
    const { prepareStep } = mockStreamText.mock.calls[0][0] as {
      prepareStep: (args: {
        messages: ModelMessage[];
        steps: unknown[];
      }) => Promise<unknown>;
    };

    await prepareStep({
      messages: [
        {
          role: "user",
          content: "<context_summary>\nPrior summary\n</context_summary>",
        },
        { role: "user", content: "Now check /api/v2" },
      ],
      steps: [],
    });

    const call = mockRunSummarizationStep.mock.calls[0][0] as {
      messages: UIMessage[];
    };
    expect(call.messages.map((m) => m.id)).toEqual([
      "existing-summary",
      "post-cutoff-1",
      "post-cutoff-2",
    ]);
    // Because summarization did not replace finalMessages, live state stays
    // bounded to the original budget-truncated history.
    expect(state.finalMessages.map((m) => m.id)).toEqual([
      "existing-summary",
      "post-cutoff-2",
    ]);
    expect(state.preSummarizationDroppedMessages).toBeUndefined();
  });

  it("normalizes URL-less saved file parts in dropped messages and passes undefined modelMessages plus merged transcriptMessages", async () => {
    const turn1WithSavedFile: UIMessage = {
      id: "turn-1",
      role: "user",
      parts: [
        { type: "text", text: "Review attached scope" },
        {
          type: "file",
          fileId: "file_123",
          filename: "scope.pdf",
          mediaType: "application/pdf",
        } as any,
      ],
    };
    const turn2User: UIMessage = {
      id: "turn-2",
      role: "user",
      parts: [{ type: "text", text: "Continue audit" }],
    };

    mockRunSummarizationStep.mockResolvedValueOnce({
      summarizationAttempted: true,
      needsSummarization: false,
    });

    const state = initAgentStreamState([turn2User], {
      usedTokens: 200_000,
      maxTokens: 276_000,
    });
    state.sourceUiMessages = [turn2User];
    state.preSummarizationDroppedMessages = [turn1WithSavedFile];

    await createAgentStream("test-model", buildContext() as any, state);
    const { prepareStep } = mockStreamText.mock.calls[0][0] as {
      prepareStep: (args: {
        messages: ModelMessage[];
        steps: unknown[];
      }) => Promise<unknown>;
    };

    await prepareStep({
      messages: [{ role: "user", content: "Continue audit" }],
      steps: [],
    });

    const call = mockRunSummarizationStep.mock.calls[0][0] as {
      messages: UIMessage[];
      modelMessages: ModelMessage[] | undefined;
      transcriptMessages: UIMessage[] | undefined;
    };
    expect(call.modelMessages).toBeUndefined();
    expect(call.transcriptMessages?.map((m) => m.id)).toEqual([
      "turn-1",
      "turn-2",
    ]);
    expect(call.messages[0].parts).toEqual([
      { type: "text", text: "Review attached scope" },
      {
        type: "text",
        text: "[Attached file: scope.pdf (application/pdf)]",
      },
    ]);
  });

  it("preserves prepared attachment content when restoring a same-ID partially retained message", async () => {
    const preparedPartial: UIMessage = {
      id: "msg-shared",
      role: "user",
      parts: [
        {
          type: "text",
          text: "Review this\n[Earlier text shortened]\nend",
        },
        {
          type: "text",
          text: "<documents>\nExtracted scope.txt contents\n</documents>",
        },
      ],
    };
    const rawFull: UIMessage = {
      id: "msg-shared",
      role: "user",
      parts: [
        { type: "text", text: "Earlier dropped prefix part" },
        { type: "text", text: "Review this full unshortened prompt end" },
        {
          type: "file",
          fileId: "file_99",
          filename: "scope.txt",
          mediaType: "text/plain",
        } as any,
      ],
    };

    mockRunSummarizationStep.mockResolvedValueOnce({
      summarizationAttempted: true,
      needsSummarization: false,
    });

    const state = initAgentStreamState([preparedPartial], {
      usedTokens: 200_000,
      maxTokens: 276_000,
    });
    state.sourceUiMessages = [preparedPartial];
    state.preSummarizationDroppedMessages = [rawFull];

    await createAgentStream("test-model", buildContext() as any, state);
    const { prepareStep } = mockStreamText.mock.calls[0][0] as {
      prepareStep: (args: {
        messages: ModelMessage[];
        steps: unknown[];
      }) => Promise<unknown>;
    };

    await prepareStep({
      messages: [{ role: "user", content: "Review this" }],
      steps: [],
    });

    const call = mockRunSummarizationStep.mock.calls[0][0] as {
      messages: UIMessage[];
    };
    expect(call.messages).toHaveLength(1);
    expect(call.messages[0].parts).toEqual([
      { type: "text", text: "Earlier dropped prefix part" },
      { type: "text", text: "Review this full unshortened prompt end" },
      {
        type: "text",
        text: "<documents>\nExtracted scope.txt contents\n</documents>",
      },
    ]);
  });
});
