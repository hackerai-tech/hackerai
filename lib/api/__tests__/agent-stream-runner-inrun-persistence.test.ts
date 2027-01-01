/**
 * Verifies that `createAgentStream` captures the latest accepted in-run
 * compaction checkpoint on `AgentStreamState.latestInRunCompaction` and clears
 * it when retrying with a replacement leg.
 */
import type { ModelMessage, UIMessage } from "ai";

const mockStreamText = jest.fn();
const mockCompactModelMessagesInRun = jest.fn();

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
  runSummarizationStep: jest.fn(),
}));
jest.mock("@/lib/chat/summarization", () => ({
  compactModelMessagesInRun: (...args: unknown[]) =>
    mockCompactModelMessagesInRun(...args),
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
  resetAgentStreamStateForRetry,
}: typeof import("@/lib/api/agent-stream-runner") = require("@/lib/api/agent-stream-runner");

function buildContext() {
  let summarizationCount = 0;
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
      get summarizationCount() {
        return summarizationCount;
      },
      recordSummarization: jest.fn(() => {
        summarizationCount += 1;
      }),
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

describe("createAgentStream in-run compaction checkpoint tracking", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStreamText.mockImplementation((options: unknown) => ({ options }));
  });

  it("records state.latestInRunCompaction on effective in-run compaction and clears it on retry reset", async () => {
    const hugeTranscript = "recon_finding ".repeat(12_000);
    mockCompactModelMessagesInRun.mockResolvedValueOnce({
      summaryMessage: {
        id: "in-run-summary-1",
        role: "user",
        parts: [
          {
            type: "text",
            text: "<context_summary>\nConfirmed IDOR on /api/invoices\n</context_summary>",
          },
        ],
      },
      checkpointText: "Confirmed IDOR on /api/invoices",
      summaryText:
        "Confirmed IDOR on /api/invoices\n\nTranscript location: /tmp/transcript.json",
      transcriptPath: "/tmp/transcript.json",
      compactionModel: "model-glm-5.3-flash",
      compactionReason: "provider_input_threshold",
      summarizationUsage: {
        inputTokens: 1000,
        outputTokens: 200,
        model: "model-glm-5.3-flash",
      },
      userMessageContextTokens: 0,
    });

    const state = initAgentStreamState(
      [
        {
          id: "u1",
          role: "user",
          parts: [{ type: "text", text: "Audit app.example.invalid" }],
        },
      ],
      { usedTokens: 260_000, maxTokens: 276_000 },
    );
    state.lastStepInputTokens = 265_000;

    const context = buildContext();
    await createAgentStream("test-model", context as any, state);
    const { prepareStep } = mockStreamText.mock.calls[0][0] as {
      prepareStep: (args: {
        messages: ModelMessage[];
        steps: unknown[];
      }) => Promise<unknown>;
    };

    await prepareStep({
      messages: [
        { role: "user", content: "Audit app.example.invalid" },
        { role: "assistant", content: hugeTranscript },
        { role: "user", content: "Step 2" },
        { role: "assistant", content: hugeTranscript },
        { role: "user", content: "Continue" },
      ],
      steps: [{ toolResults: [] }, { toolResults: [] }],
    });

    expect(state.latestInRunCompaction).toEqual({
      checkpointText: "Confirmed IDOR on /api/invoices",
      summaryText:
        "Confirmed IDOR on /api/invoices\n\nTranscript location: /tmp/transcript.json",
      summarizationMarkerId: "summarization-status-1",
      atStep: 2,
      transcriptPath: "/tmp/transcript.json",
      transcriptSavePromise: undefined,
      model: "model-glm-5.3-flash",
      reason: "provider_input_threshold",
      historyReadAt: context.streamStartTime,
    });

    resetAgentStreamStateForRetry(state);
    expect(state.latestInRunCompaction).toBeUndefined();
  });
});
