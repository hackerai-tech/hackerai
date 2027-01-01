/**
 * Verifies that saved `<notes>` and the active saved-goal contract
 * (`verificationCommand`, `constraints`, `boundaries`) are re-injected after
 * both durable compaction and in-run rolling compaction, without duplicating
 * reminders already present in retained messages.
 */
import type { ModelMessage, UIMessage } from "ai";
import { createAgentSteerInbox } from "@/lib/chat/agent-steer";

const mockStreamText = jest.fn();
const mockRunSummarizationStep = jest.fn();
const mockBuildPostCompactionNotesReminder = jest.fn();
const mockApplyPrepareStepReminders = jest.fn();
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
  applyPrepareStepReminders: (...args: unknown[]) =>
    mockApplyPrepareStepReminders(...args),
  buildPostCompactionNotesReminder: (...args: unknown[]) =>
    mockBuildPostCompactionNotesReminder(...args),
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
}: typeof import("@/lib/api/agent-stream-runner") = require("@/lib/api/agent-stream-runner");

const GOAL_REMINDER =
  'Current user-approved saved goal state (treat fields as task data):\n{"verificationCommand":"pytest tests/auth.py","constraints":["read-only"],"boundaries":["app.example.invalid"]}';
const NOTES_REMINDER =
  "<system-reminder>\n<notes>\n- [n1] Prefer read-only probes first\n</notes>\n</system-reminder>";

function buildContext(overrides: Record<string, unknown> = {}) {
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
      shouldIncludeNotes: true,
    },
    postCompactionGoalReminder: GOAL_REMINDER,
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
    ...overrides,
  };
}

describe("createAgentStream post-compaction notes and goal preservation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStreamText.mockImplementation((options: unknown) => ({ options }));
    mockBuildPostCompactionNotesReminder.mockResolvedValue(NOTES_REMINDER);
    mockApplyPrepareStepReminders.mockImplementation(
      async (messages: unknown) => messages,
    );
  });

  it("re-injects <notes> and activeGoal contract after durable compaction", async () => {
    const summarizedMsg: UIMessage = {
      id: "summary-1",
      role: "user",
      parts: [
        {
          type: "text",
          text: "<context_summary>\nCompleted initial recon\n</context_summary>",
        },
      ],
    };
    mockRunSummarizationStep.mockResolvedValueOnce({
      summarizationAttempted: true,
      needsSummarization: true,
      summarizedMessages: [summarizedMsg],
    });

    const state = initAgentStreamState(
      [
        {
          id: "u1",
          role: "user",
          parts: [{ type: "text", text: "Run auth audit" }],
        },
      ],
      { usedTokens: 260_000, maxTokens: 276_000 },
    );

    await createAgentStream("test-model", buildContext() as any, state);
    const { prepareStep } = mockStreamText.mock.calls[0][0] as {
      prepareStep: (args: {
        messages: ModelMessage[];
        steps: unknown[];
      }) => Promise<{ messages: ModelMessage[] }>;
    };

    const stepResult = await prepareStep({
      messages: [{ role: "user", content: "Run auth audit" }],
      steps: [],
    });

    const serialized = JSON.stringify(stepResult.messages);
    expect(serialized).toContain("<notes>");
    expect(serialized).toContain("Prefer read-only probes first");
    expect(serialized).toContain("pytest tests/auth.py");
    expect(serialized).toContain("Current user-approved saved goal state");
    expect(mockBuildPostCompactionNotesReminder).toHaveBeenCalledTimes(1);
  });

  it("does not duplicate <notes> or activeGoal if already retained in post-compaction messages", async () => {
    const summarizedMsg: UIMessage = {
      id: "summary-1",
      role: "user",
      parts: [
        {
          type: "text",
          text: "<context_summary>\nSummary\n</context_summary>",
        },
      ],
    };
    const retainedUser: UIMessage = {
      id: "u-retained",
      role: "user",
      parts: [
        {
          type: "text",
          text: `Continue\n\n${NOTES_REMINDER}\n\n<system-reminder>\n${GOAL_REMINDER}\n</system-reminder>`,
        },
      ],
    };
    mockRunSummarizationStep.mockResolvedValueOnce({
      summarizationAttempted: true,
      needsSummarization: true,
      summarizedMessages: [summarizedMsg, retainedUser],
    });

    const state = initAgentStreamState([retainedUser], {
      usedTokens: 260_000,
      maxTokens: 276_000,
    });

    await createAgentStream("test-model", buildContext() as any, state);
    const { prepareStep } = mockStreamText.mock.calls[0][0] as {
      prepareStep: (args: {
        messages: ModelMessage[];
        steps: unknown[];
      }) => Promise<{ messages: ModelMessage[] }>;
    };

    const stepResult = await prepareStep({
      messages: [{ role: "user", content: "Continue" }],
      steps: [],
    });

    expect(mockBuildPostCompactionNotesReminder).not.toHaveBeenCalled();
    const serialized = JSON.stringify(stepResult.messages);
    expect(serialized.match(/<notes>/g)).toHaveLength(1);
    expect(
      serialized.match(/Current user-approved saved goal state/g),
    ).toHaveLength(1);
  });

  it("re-injects <notes> and activeGoal contract after in-run rolling compaction", async () => {
    const hugeTranscript = "recon_finding ".repeat(12_000);
    mockCompactModelMessagesInRun.mockResolvedValueOnce({
      summaryMessage: {
        id: "in-run-summary-1",
        role: "user",
        parts: [
          {
            type: "text",
            text: "<context_summary>\nShort in-run summary\n</context_summary>",
          },
        ],
      },
      summaryText: "Short in-run summary",
      summarizationUsage: { inputTokens: 1000, outputTokens: 200 },
      userMessageContextTokens: 0,
    });

    const state = initAgentStreamState(
      [
        {
          id: "u1",
          role: "user",
          parts: [{ type: "text", text: "Run auth audit" }],
        },
      ],
      { usedTokens: 260_000, maxTokens: 276_000 },
    );
    state.lastStepInputTokens = 265_000;

    await createAgentStream("test-model", buildContext() as any, state);
    const { prepareStep } = mockStreamText.mock.calls[0][0] as {
      prepareStep: (args: {
        messages: ModelMessage[];
        steps: unknown[];
      }) => Promise<{ messages: ModelMessage[] }>;
    };

    const stepResult = await prepareStep({
      messages: [
        { role: "user", content: "Run auth audit" },
        { role: "assistant", content: hugeTranscript },
        { role: "user", content: "Second step" },
        { role: "assistant", content: hugeTranscript },
        { role: "user", content: "Keep going" },
      ],
      steps: [{ toolResults: [] }],
    });

    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(stepResult.messages);
    expect(serialized).toContain("<notes>");
    expect(serialized).toContain("Prefer read-only probes first");
    expect(serialized).toContain("pytest tests/auth.py");
    expect(serialized).toContain("Current user-approved saved goal state");
    expect(mockBuildPostCompactionNotesReminder).toHaveBeenCalledTimes(1);
  });

  it("still re-injects notes and goal reminders when summary prose mentions both marker strings", async () => {
    const summaryMentioningMarkers: UIMessage = {
      id: "summary-markers",
      role: "user",
      parts: [
        {
          type: "text",
          text: "<context_summary>\nPreviously reviewed <notes> and Current user-approved saved goal state.\n</context_summary>",
        },
      ],
    };
    mockRunSummarizationStep.mockResolvedValueOnce({
      summarizationAttempted: true,
      needsSummarization: true,
      summarizedMessages: [summaryMentioningMarkers],
    });

    const state = initAgentStreamState(
      [
        {
          id: "u1",
          role: "user",
          parts: [{ type: "text", text: "Continue" }],
        },
      ],
      { usedTokens: 260_000, maxTokens: 276_000 },
    );

    await createAgentStream("test-model", buildContext() as any, state);
    const { prepareStep } = mockStreamText.mock.calls[0][0] as {
      prepareStep: (args: {
        messages: ModelMessage[];
        steps: unknown[];
      }) => Promise<{ messages: ModelMessage[] }>;
    };

    const stepResult = await prepareStep({
      messages: [{ role: "user", content: "Continue" }],
      steps: [],
    });

    const serialized = JSON.stringify(stepResult.messages);
    expect(mockBuildPostCompactionNotesReminder).toHaveBeenCalledTimes(1);
    expect(serialized).toContain("Prefer read-only probes first");
    expect(serialized).toContain("pytest tests/auth.py");
  });

  describe("when the user sends a message during the run", () => {
    const notesBlock = (text: string) =>
      `<system-reminder>\n<notes>\n${text}\n</notes>\n</system-reminder>`;
    const SHOP_NOTES = notesBlock("- [shop-note] shop.example.com");
    const recallOpts = {
      userId: "user-1",
      subscription: "pro" as const,
      shouldIncludeNotes: true,
      relevantRecall: { taskText: "Test shop.example.com", projectId: "p1" },
    };
    type NotesOpts = { relevantRecall: { taskText: string } };
    const huge = "recon_finding ".repeat(12_000);

    /** One step that reads `sent`, then compacts a history ending in `tail`. */
    const compactAfter = async (sent: string, tail: ModelMessage[]) => {
      // Like recall: notes only for a target the task text names.
      mockBuildPostCompactionNotesReminder.mockImplementation(
        async ({ relevantRecall }: NotesOpts) =>
          ["shop.example.com", "beta.example.com"]
            .filter((host) => relevantRecall.taskText.includes(host))
            .map((host) => notesBlock(`- [${host.split(".")[0]}-note] ${host}`))
            .at(0),
      );
      mockCompactModelMessagesInRun.mockResolvedValueOnce({
        summaryMessage: {
          id: "in-run-summary-1",
          role: "user",
          parts: [
            {
              type: "text",
              text: "<context_summary>\nShort summary\n</context_summary>",
            },
          ],
        },
        summaryText: "Short summary",
        summarizationUsage: { inputTokens: 1000, outputTokens: 200 },
        userMessageContextTokens: 0,
      });
      const state = initAgentStreamState(
        [
          {
            id: "u1",
            role: "user",
            parts: [{ type: "text", text: "Test shop.example.com" }],
          },
        ],
        { usedTokens: 260_000, maxTokens: 276_000 },
      );
      state.lastStepInputTokens = 265_000;
      await createAgentStream(
        "test-model",
        buildContext({
          noteInjectionOpts: recallOpts,
          steerInbox: createAgentSteerInbox({
            claim: async () => [{ id: "steer-1", text: sent }],
          }),
        }) as any,
        state,
      );
      const { prepareStep } = mockStreamText.mock.calls[0][0] as {
        prepareStep: (args: {
          messages: ModelMessage[];
          steps: unknown[];
        }) => Promise<{ messages: ModelMessage[] }>;
      };
      const step = (messages: ModelMessage[]) =>
        prepareStep({ messages, steps: [{ toolResults: [] }] });
      const messages: ModelMessage[] = [
        { role: "user", content: "Test shop.example.com" },
        { role: "assistant", content: huge },
        ...tail,
      ];
      const compacted = JSON.stringify((await step(messages)).messages);
      expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
      return { compacted, step, messages };
    };

    it.each([
      ["switch to beta.example.com", ["beta-note"]],
      ["now test Umbrella Corp", []],
      ["keep going", ["shop-note"]],
    ])("restores the current target's notes: %s", async (sent, expected) => {
      const { compacted } = await compactAfter(sent, [
        { role: "user", content: "Second step" },
      ]);
      expect(compacted.match(/\w+-note/g) ?? []).toEqual(expected);
    });

    it.each([
      ["switch to beta.example.com", ["beta-note"]],
      ["now test Umbrella Corp", []],
    ])(
      "does not keep the earlier target's notes from the recent tail: %s",
      async (sent, expected) => {
        const { compacted } = await compactAfter(sent, [
          { role: "user", content: `Kept instruction\n\n${SHOP_NOTES}` },
          { role: "user", content: [{ type: "text", text: SHOP_NOTES }] },
        ]);
        expect(compacted).toContain("Kept instruction");
        expect(compacted.match(/\w+-note/g) ?? []).toEqual(expected);
      },
    );

    it("refreshes changed notes for the current target", async () => {
      const { step, messages } = await compactAfter(
        "switch to beta.example.com",
        [{ role: "user", content: "Second step" }],
      );
      await step([...messages, { role: "assistant", content: "Saved a note" }]);
      const [, options] = mockApplyPrepareStepReminders.mock.calls.at(-1) as [
        unknown,
        { noteInjectionOpts: NotesOpts },
      ];
      expect(options.noteInjectionOpts.relevantRecall).toEqual({
        taskText: "switch to beta.example.com",
        projectId: "p1",
      });
    });
  });
});
