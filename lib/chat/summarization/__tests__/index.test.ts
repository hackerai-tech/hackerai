import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from "@jest/globals";
import type {
  UIMessage,
  UIMessageStreamWriter,
  LanguageModel,
  ModelMessage,
  ToolSet,
} from "ai";
import type { ChatMode, SubscriptionTier, Todo } from "@/types";
import type { ProviderPromptPressure } from "../provider-pressure";
import {
  getSummarizationThresholdTokens,
  SUMMARIZATION_RESERVED_MAX_TOKENS,
  SUMMARY_PROMPT_VERSION,
  SUMMARY_TODO_BLOCK_MAX_TOKENS,
  SUMMARY_TODO_MAX_ITEMS,
} from "../constants";
import { MAX_TOKENS_PAID, safeCountTokens } from "@/lib/token-utils";
import { IncompleteFileWriteError } from "@/lib/ai/tools/utils/incomplete-file-write";

const mockGenerateText = jest.fn<(request: any) => Promise<any>>();
const mockSaveChatSummary = jest.fn<() => Promise<void>>();
const mockAttachChatSummaryTranscript = jest.fn<() => Promise<boolean>>();
const mockProviderLanguageModel = jest.fn(
  (modelName: string) => ({ modelId: modelName }) as unknown as LanguageModel,
);

jest.doMock("server-only", () => ({}));
jest.doMock("ai", () => ({
  ...jest.requireActual("ai"),
  generateText: mockGenerateText,
  // Share the ordered provider responses across streaming and cold attempts.
  streamText: (request: unknown) => ({
    steps: mockGenerateText(request).then((step) => [step]),
  }),
}));
jest.doMock("@/lib/db/actions", () => ({
  saveChatSummary: mockSaveChatSummary,
  attachChatSummaryTranscript: mockAttachChatSummaryTranscript,
}));
jest.doMock("@/lib/ai/providers", () => ({
  GROK_4_5_SLUG: "x-ai/grok-4.6",
  myProvider: {
    languageModel: mockProviderLanguageModel,
  },
}));

const { checkAndSummarizeIfNeeded, compactModelMessagesInRun } =
  require("../index") as typeof import("../index");
const {
  isSummaryMessage,
  extractSummaryText,
  buildSummaryMessage,
  boundModelMessagesForSummarization,
  compactModelMessagesForSummarization,
  estimateSummaryInputTokens,
  getRecentCompleteModelTail,
  generateSummaryText,
} = require("../helpers") as typeof import("../helpers");
const { AGENT_SUMMARIZATION_PROMPT, AGENT_RESUME_PREAMBLE } =
  require("../prompts") as typeof import("../prompts");

const {
  buildUserMessageContext,
  appendUserMessageContext,
  USER_MESSAGE_CONTEXT_MAX_TOKENS,
} =
  require("../user-message-context") as typeof import("../user-message-context");
const {
  getRetainedTailBudgetTokens,
  projectMessagesToTokenBudget,
  projectRetainedTailFromMessages,
  selectRetainedTailForSummarization,
} = require("../retained-tail") as typeof import("../retained-tail");

const THRESHOLD = Math.floor(getSummarizationThresholdTokens(MAX_TOKENS_PAID));

const TOKENS_PER_ABOVE_MSG = Math.ceil(THRESHOLD / 4) + 500;

const createMessageWithTokens = (
  id: string,
  role: "user" | "assistant",
  targetTokens: number,
): UIMessage => ({
  id,
  role,
  parts: [{ type: "text", text: `[${id}] ${"a ".repeat(targetTokens)}` }],
});

const createMessage = (id: string, role: "user" | "assistant"): UIMessage => ({
  id,
  role,
  parts: [{ type: "text", text: `Message ${id}` }],
});

const fourMessages: UIMessage[] = [
  createMessage("msg-1", "user"),
  createMessage("msg-2", "assistant"),
  createMessage("msg-3", "user"),
  createMessage("msg-4", "assistant"),
];

const fourMessagesAboveThreshold: UIMessage[] = [
  createMessageWithTokens("msg-1", "user", TOKENS_PER_ABOVE_MSG),
  createMessageWithTokens("msg-2", "assistant", TOKENS_PER_ABOVE_MSG),
  createMessageWithTokens("msg-3", "user", TOKENS_PER_ABOVE_MSG),
  createMessageWithTokens("msg-4", "assistant", TOKENS_PER_ABOVE_MSG),
];

const createMockWriter = (): UIMessageStreamWriter =>
  ({ write: jest.fn() }) as unknown as UIMessageStreamWriter;

const mockLanguageModel = { modelId: "test-model" } as unknown as LanguageModel;

// Shapes match the file tool's preview handoff: sibling text plus a signed
// image URL. The short URL stays under the generic long-URL sanitizer limit.
const SHORT_SIGNED_IMAGE_URL =
  "https://uploads.example.test/u/chart.png?X-Amz-Expires=300&X-Amz-Signature=abc123";
const LONG_SIGNED_IMAGE_URL = `https://uploads.example.test/u/chart.png?X-Amz-Credential=${"c".repeat(300)}&X-Amz-Signature=${"s".repeat(300)}`;
const createImageViewHistory = (imageUrl: string): ModelMessage[] => [
  {
    role: "user",
    content: "Review the chart, then compare https://docs.example.test/report",
  },
  {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "call-view",
        toolName: "file",
        input: { action: "view", path: "/home/user/chart.png" },
      },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "call-view",
        toolName: "file",
        output: {
          type: "content",
          value: [
            { type: "text", text: "Viewed /home/user/chart.png (image/png)" },
            { type: "image-url", url: imageUrl },
          ],
        },
      },
    ],
  },
  {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "call-head",
        toolName: "run_terminal_cmd",
        input: { command: "curl -sI https://cdn.example.test/logo.png" },
      },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "call-head",
        toolName: "run_terminal_cmd",
        output: {
          type: "json",
          value: { url: "https://cdn.example.test/logo.png", status: 200 },
        },
      },
    ],
  },
];
/** Provider boundary: a summary request fails when the provider fetches an image URL. */
const rejectFetchedImageUrls =
  (success: Record<string, unknown>) =>
  async (args: { messages: ModelMessage[] }) => {
    if (JSON.stringify(args.messages).includes('"type":"image-url"')) {
      throw Object.assign(
        new Error("Failed to download image-url: HTTP 403 Forbidden"),
        { statusCode: 403 },
      );
    }
    return success;
  };

describe("default compaction policy pipeline", () => {
  const DEEPSEEK_1017 = "model-deepseek-v4.1-flash-1214-pro";
  const STARTUP_FALLBACK = "model-deepseek-v4-flash-vision-pro";
  const summary =
    AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!.join("\n(none)\n");
  const onDiscardedUsage = jest.fn();
  const attempt = jest.fn();
  const finish = jest.fn();
  const start = jest.fn(() => ({ attempt, finish, onDiscardedUsage }));
  const resolve = jest.fn<() => Promise<any>>();
  const experiment = {
    resolve,
    start,
  } as unknown as import("@/lib/chat/summarization/compaction-policy").CompactionModelPolicy;
  const compact = (
    abortSignal?: AbortSignal,
    subscription: SubscriptionTier = "pro",
  ) =>
    checkAndSummarizeIfNeeded({
      uiMessages: fourMessagesAboveThreshold,
      subscription,
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: createMockWriter(),
      chatId: "experiment-chat",
      startupCompaction: {},
      compactionPolicy: experiment,
      abortSignal,
    });
  beforeEach(() => {
    mockGenerateText.mockReset();
    mockSaveChatSummary.mockReset();
    mockProviderLanguageModel.mockClear();
    resolve.mockReset();
    start.mockClear();
    attempt.mockClear();
    finish.mockClear();
    onDiscardedUsage.mockClear();
    resolve.mockResolvedValue({
      model: "model-glm-5.3-flash",
      policy: "abliteration_glm53_fallback_v1",
      flagEnabled: false,
    });
  });
  it.each(["free", "pro"] as const)(
    "uses GLM for %s compaction and retains source user scope",
    async (subscription) => {
      mockGenerateText.mockResolvedValueOnce({
        text: summary,
        finishReason: "stop",
        usage: { inputTokens: 50, outputTokens: 20 },
      });
      const result = await compact(undefined, subscription);
      expect(result.needsSummarization).toBe(true);
      expect(mockGenerateText).toHaveBeenCalledTimes(1);
      expect(mockGenerateText.mock.calls[0][0]).toMatchObject({
        model: { modelId: "model-glm-5.3-flash" },
        maxRetries: 0,
        timeout: 60000,
        maxOutputTokens: 16_384,
      });
      expect(mockGenerateText.mock.calls[0][0].providerOptions).toHaveProperty(
        "openrouter",
      );
      expect(result.summaryText).toContain("<preserved_user_message>");
      expect(finish).toHaveBeenCalledWith("completed", "model-glm-5.3-flash");
    },
  );
  it.each([false, true])(
    "uses Inference without invoking fallback with hard-coded 16K output cap, expanded=%s",
    async (expanded) => {
      resolve.mockResolvedValue({
        largeSummary: true,
        model: "model-inference-cyber",
        fallbackModel: DEEPSEEK_1017,
        expandedAgentContext: expanded,
        flagEnabled: true,
        policy: "deepseek_morph_cache_v1",
      });
      mockGenerateText.mockResolvedValueOnce({
        text: summary,
        finishReason: "stop",
        response: { modelId: "deepseek-v4.1-flash-1017-cyber" },
        usage: {
          inputTokens: 500,
          outputTokens: 30,
          inputTokenDetails: { cacheReadTokens: 100 },
        },
      });
      const result = await compact();
      expect(result.needsSummarization).toBe(true);
      expect(result.summarizationUsage).toMatchObject({
        model: "deepseek-v4.1-flash-1017-cyber",
        cacheReadTokens: 100,
      });
      expect(mockGenerateText).toHaveBeenCalledTimes(1);
      const args = mockGenerateText.mock.calls[0][0];
      expect(args).toMatchObject({
        model: { modelId: "model-inference-cyber" },
        providerOptions: { inference: { reasoningEffort: "low" } },
        timeout: 120000,
        maxRetries: 0,
        maxOutputTokens: 16_384,
      });
      expect(args.providerOptions).not.toHaveProperty("openrouter");
      if (expanded)
        expect(estimateSummaryInputTokens(args.messages)).toBeGreaterThan(
          64000,
        );
      expect(finish).toHaveBeenCalledWith("completed", "model-inference-cyber");
    },
  );
  it("routes primary DeepSeek compaction to morph/fp8 without json_schema and uses exact cache-aligned prefix when provided", async () => {
    resolve.mockResolvedValue({
      model: DEEPSEEK_1017,
      fallbackModel: "model-inference-cyber",
      largeSummary: true,
      flagEnabled: true,
      policy: "deepseek_morph_cache_v1",
    });
    mockGenerateText.mockResolvedValueOnce({
      text: summary,
      finishReason: "stop",
      response: { modelId: "deepseek/deepseek-v4.1-flash-1017" },
      usage: {
        inputTokens: 45_000,
        outputTokens: 1_200,
        inputTokenDetails: { cacheReadTokens: 42_000 },
      },
    });
    const longToolOutput = `TOOL_PREFIX_${"x".repeat(6_000)}_TOOL_SUFFIX`;
    const cachedMessages: ModelMessage[] = [
      { role: "user", content: "Inspect staging.example.test" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "run_terminal_cmd",
            input: { command: "curl -s https://staging.example.test" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "run_terminal_cmd",
            output: { type: "text", value: longToolOutput },
          },
        ],
      },
    ];
    const activeTools = {
      run_terminal_cmd: {
        description: "Run terminal command",
        inputSchema: { type: "object", properties: {} },
        execute: jest.fn(),
      },
    } as unknown as ToolSet;
    const result = await compactModelMessagesInRun({
      compactionPolicy: experiment,
      modelMessages: cachedMessages,
      transcriptModelMessages: cachedMessages,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: createMockWriter(),
      chatId: "cache-aligned-chat",
      maxTokens: 128_000,
      compactionIndex: 1,
      hasExistingSummary: false,
      chatSystemPrompt: "fallback system prompt",
      cacheAlignedPrefix: {
        systemPrompt: "exact cached system prompt",
        messages: cachedMessages,
        tools: activeTools,
        providerOptions: {
          openrouter: {
            user: "user-cache",
            session_id: "sess-cache-1",
            provider: {
              order: ["morph/fp8", "inference-net/fp8"],
              allow_fallbacks: true,
              data_collection: "deny",
            },
          },
        },
      },
    });
    expect(result?.summaryText).toContain("## Target & Scope");
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    const call = mockGenerateText.mock.calls[0][0];
    expect(call).toMatchObject({
      model: { modelId: DEEPSEEK_1017 },
      system: "exact cached system prompt",
      maxOutputTokens: 16_384,
      maxRetries: 0,
      timeout: 60_000,
      providerOptions: {
        openrouter: {
          user: "user-cache",
          session_id: "sess-cache-1",
          reasoning: { enabled: true, effort: "low" },
          provider: {
            order: ["morph/fp8", "inference-net/fp8"],
            allow_fallbacks: true,
            data_collection: "deny",
          },
        },
      },
    });
    // Never send response_format, sort=latency, or require_parameters on primary DeepSeek.
    expect(call.providerOptions.openrouter).not.toHaveProperty(
      "response_format",
    );
    expect(call.providerOptions.openrouter.provider).not.toHaveProperty("sort");
    expect(call.providerOptions.openrouter.provider).not.toHaveProperty(
      "require_parameters",
    );
    expect(call).not.toHaveProperty("toolChoice");
    // Tools are preserved as no-op schemas so the KV cache prefix matches.
    expect(Object.keys(call.tools)).toEqual(["run_terminal_cmd"]);
    expect(await call.tools.run_terminal_cmd.execute()).toContain(
      "not allowed",
    );
    // Prefix messages are preserved byte-for-byte without truncating long tool outputs.
    expect(call.messages.slice(0, cachedMessages.length)).toEqual(
      cachedMessages,
    );
    expect(attempt).toHaveBeenCalledWith(
      DEEPSEEK_1017,
      "completed",
      expect.any(Number),
      expect.objectContaining({ cacheReadTokens: 42_000 }),
      undefined,
      undefined,
      { cacheAlignedPrefix: true, historyTokens: expect.any(Number) },
    );
  });
  describe("prepared rolling compaction", () => {
    const cachedMessages: ModelMessage[] = [
      { role: "user", content: "Inspect staging.example.test" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "run_terminal_cmd",
            input: { command: "curl -s https://staging.example.test" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "run_terminal_cmd",
            output: { type: "text", value: `OUT_${"x".repeat(6_000)}` },
          },
        ],
      },
    ];
    const prefix = {
      systemPrompt: "exact cached system prompt",
      messages: cachedMessages,
      tools: {
        run_terminal_cmd: {
          description: "Run terminal command",
          inputSchema: { type: "object", properties: {} },
        },
      } as unknown as ToolSet,
      providerOptions: {
        openrouter: {
          user: "user-cache",
          session_id: "sess-cache-1",
          plugins: [{ id: "response-healing" }],
          provider: { order: ["morph/fp8"], allow_fallbacks: true },
        },
      },
    };
    const { generatePreparedRollingSummary, finishPreparedInRunCompaction } =
      require("../index") as typeof import("../index");
    it("reports a refused preparation only to the speculative receipt and never retries", async () => {
      // A refused preparation is discarded with its usage and never falls back.
      mockGenerateText.mockResolvedValueOnce({
        text: "I can't help with that.",
        finishReason: "stop",
        usage: { inputTokens: 450_000, outputTokens: 12 },
      });
      const discarded = jest.fn();
      await expect(
        generatePreparedRollingSummary({
          prefix,
          mode: "agent",
          hasExistingSummary: true,
          abortSignal: new AbortController().signal,
          onDiscardedUsage: discarded,
        }),
      ).rejects.toThrow();
      expect(mockGenerateText).toHaveBeenCalledTimes(1);
      expect(mockGenerateText).toHaveBeenCalledWith(
        expect.objectContaining({ maxRetries: 0 }),
      );
      expect(discarded).toHaveBeenCalledWith(
        expect.objectContaining({ inputTokens: 450_000, outputTokens: 12 }),
      );
      expect(start).not.toHaveBeenCalled();
      expect(onDiscardedUsage).not.toHaveBeenCalled();
    });

    it("has no UI or transcript effect until the checkpoint is accepted, then saves the transcript at demand", async () => {
      const writer = createMockWriter();
      const write = jest.fn<() => Promise<void>>().mockResolvedValue();
      const ensureSandbox = jest.fn(async () => ({
        commands: {
          run: jest.fn<() => Promise<any>>().mockResolvedValue({
            stdout: "",
            stderr: "",
            exitCode: 0,
          }),
        },
        files: { write },
      }));
      const input = {
        summary: { text: summary, usage: { inputTokens: 1, outputTokens: 1 } },
        modelMessages: cachedMessages,
        sourceUiMessages: [
          {
            id: "u1",
            role: "user" as const,
            parts: [{ type: "text" as const, text: "Latest scope" }],
          },
        ],
        transcriptModelMessages: cachedMessages,
        todos: [
          { id: "t1", content: "Check admin", status: "pending" },
        ] as Todo[],
        mode: "agent" as const,
        writer,
        chatId: "chat",
        subscription: "pro" as const,
        compactionIndex: 2,
        ensureSandbox: ensureSandbox as any,
      };

      const rejected = await finishPreparedInRunCompaction({
        ...input,
        accept: async (result) => {
          expect(result.summaryText).toContain("Latest scope");
          return false;
        },
      });
      expect(rejected).toBeNull();
      expect(writer.write).not.toHaveBeenCalled();
      expect(ensureSandbox).not.toHaveBeenCalled();

      const adopted = await finishPreparedInRunCompaction({
        ...input,
        accept: async () => true,
      });
      expect(write).toHaveBeenCalledTimes(1);
      expect(adopted?.summaryText).toContain("Transcript location:");
      expect(adopted?.summaryText).toContain("Latest scope");
      expect(JSON.stringify(adopted?.summaryMessage)).toContain("Check admin");
      expect(adopted?.summarizationUsage).toEqual(input.summary.usage);
      expect(mockGenerateText).not.toHaveBeenCalled();

      const stopped = new AbortController();
      const interrupted = finishPreparedInRunCompaction({
        ...input,
        abortSignal: stopped.signal,
        accept: async () => true,
        ensureSandbox: () => {
          stopped.abort();
          return new Promise<never>(() => {});
        },
      });
      await expect(interrupted).rejects.toMatchObject({ name: "AbortError" });
    });
  });
  it("falls back from cache-aligned DeepSeek tool-call or refusal to tool-less Inference then structured GLM", async () => {
    resolve.mockResolvedValue({
      model: DEEPSEEK_1017,
      fallbackModel: "model-inference-cyber",
      largeSummary: true,
      flagEnabled: true,
      policy: "deepseek_morph_cache_v1",
    });
    // Attempt 1: cache-aligned DeepSeek attempts a tool call instead of stopping.
    mockGenerateText.mockResolvedValueOnce({
      text: "",
      finishReason: "tool-calls",
      usage: { inputTokens: 1_000, outputTokens: 25 },
    });
    // Attempt 2: Inference fails with a provider error.
    mockGenerateText.mockRejectedValueOnce(
      Object.assign(new Error("inference down"), { statusCode: 503 }),
    );
    // Attempt 3: Structured GLM succeeds.
    mockGenerateText.mockResolvedValueOnce({
      text: JSON.stringify(
        Object.fromEntries(
          AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!.map((h) => [
            h.slice(3),
            "Recovered scope.",
          ]),
        ),
      ),
      finishReason: "stop",
      usage: { inputTokens: 400, outputTokens: 80 },
    });
    const history: ModelMessage[] = [
      { role: "user", content: "Inspect staging.example.test" },
    ];
    const activeTools = {
      run_terminal_cmd: {
        description: "Run terminal command",
        inputSchema: { type: "object", properties: {} },
      },
    } as unknown as ToolSet;
    const result = await compactModelMessagesInRun({
      compactionPolicy: experiment,
      modelMessages: history,
      transcriptModelMessages: history,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: createMockWriter(),
      chatId: "fallback-chain-chat",
      maxTokens: 128_000,
      compactionIndex: 1,
      hasExistingSummary: false,
      chatSystemPrompt: "base system",
      cacheAlignedPrefix: {
        systemPrompt: "cached system",
        messages: history,
        tools: activeTools,
      },
    });
    expect(result?.summaryText).toContain("Recovered scope.");
    expect(
      mockGenerateText.mock.calls.map(([args]) => args.model.modelId),
    ).toEqual([DEEPSEEK_1017, "model-inference-cyber", "model-glm-5.3-flash"]);
    // Only the cache-aligned primary includes tools; fallbacks are bounded & tool-less.
    expect(mockGenerateText.mock.calls[0][0].tools).toBeDefined();
    expect(mockGenerateText.mock.calls[1][0].tools).toBeUndefined();
    expect(mockGenerateText.mock.calls[2][0].tools).toBeUndefined();
    expect(
      mockGenerateText.mock.calls[2][0].providerOptions.openrouter,
    ).toHaveProperty("response_format");
    expect(onDiscardedUsage).toHaveBeenCalledTimes(1);
    expect(attempt.mock.calls.map((c) => [c[0], c[1], c[6]])).toEqual([
      [
        DEEPSEEK_1017,
        "error",
        { cacheAlignedPrefix: true, historyTokens: expect.any(Number) },
      ],
      ["model-inference-cyber", "error", { cacheAlignedPrefix: false }],
      ["model-glm-5.3-flash", "completed", { cacheAlignedPrefix: false }],
    ]);
  });
  it("bypasses preservePrefix when the cache-aligned prefix exceeds the 484K budget", async () => {
    resolve.mockResolvedValue({
      model: DEEPSEEK_1017,
      largeSummary: true,
      flagEnabled: false,
      policy: "deepseek_morph_cache_v1",
    });
    mockGenerateText.mockResolvedValueOnce({
      text: summary,
      finishReason: "stop",
      usage: { inputTokens: 20_000, outputTokens: 500 },
    });
    const hugePrefix: ModelMessage[] = [
      { role: "user", content: "word ".repeat(500_000) },
    ];
    const history: ModelMessage[] = [
      ...hugePrefix,
      { role: "user", content: "Compactable tail" },
    ];
    const result = await compactModelMessagesInRun({
      compactionPolicy: experiment,
      modelMessages: history,
      transcriptModelMessages: history,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: createMockWriter(),
      chatId: "over-budget-prefix-chat",
      maxTokens: 128_000,
      compactionIndex: 1,
      hasExistingSummary: false,
      chatSystemPrompt: "base system",
      cacheAlignedPrefix: {
        systemPrompt: "cached system",
        messages: hugePrefix,
        tools: {
          run_terminal_cmd: {
            description: "Run terminal command",
            inputSchema: { type: "object", properties: {} },
          },
        } as unknown as ToolSet,
      },
    });
    expect(result?.summaryText).toContain("## Target & Scope");
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    const call = mockGenerateText.mock.calls[0][0];
    // The final user message is the summary instruction, outside the history.
    const historyTokens = estimateSummaryInputTokens(
      call.messages.slice(0, -1),
    );
    expect(historyTokens).toBeGreaterThan(0);
    expect(historyTokens).toBeLessThan(estimateSummaryInputTokens(history));
    expect(call.system).toBe("base system");
    expect(call.tools).toBeUndefined();
    expect(call.providerOptions.openrouter.provider).toMatchObject({
      order: expect.arrayContaining(["morph/fp8"]),
      data_collection: "deny",
    });
    expect(attempt).toHaveBeenCalledWith(
      DEEPSEEK_1017,
      "completed",
      expect.any(Number),
      expect.anything(),
      undefined,
      undefined,
      { cacheAlignedPrefix: false, historyTokens },
    );
  });
  it.each(["provider", "truncated", "invalid", "empty"])(
    "recovers Inference %s with a validated DeepSeek checkpoint",
    async (failure) => {
      resolve.mockResolvedValue({
        model: "model-inference-cyber",
        fallbackModel: DEEPSEEK_1017,
        flagEnabled: true,
      });
      if (failure === "provider")
        mockGenerateText.mockRejectedValueOnce(
          Object.assign(new Error("rejected"), { statusCode: 400 }),
        );
      else
        mockGenerateText.mockResolvedValueOnce({
          text:
            failure === "empty"
              ? ""
              : failure === "invalid"
                ? "Missing checkpoint sections"
                : summary,
          finishReason: failure === "truncated" ? "length" : "stop",
          response: { modelId: "deepseek-v4.1-flash-1017-cyber" },
          usage: {
            inputTokens: 90,
            outputTokens: 20,
            inputTokenDetails: { cacheReadTokens: 40 },
          },
        });
      mockGenerateText.mockResolvedValueOnce({
        text: summary,
        finishReason: "stop",
        usage: { inputTokens: 90, outputTokens: 30 },
      });
      expect((await compact()).needsSummarization).toBe(true);
      expect(
        mockGenerateText.mock.calls.map(([args]) => args.model.modelId),
      ).toEqual(["model-inference-cyber", DEEPSEEK_1017]);
      const recoveryOptions = mockGenerateText.mock.calls[1][0].providerOptions;
      expect(recoveryOptions).toHaveProperty("openrouter");
      expect(recoveryOptions).not.toHaveProperty("inference");
      if (failure !== "provider") {
        expect(onDiscardedUsage).toHaveBeenCalledTimes(1);
        expect(onDiscardedUsage).toHaveBeenCalledWith(
          expect.objectContaining({
            model: "deepseek-v4.1-flash-1017-cyber",
            inputTokens: 90,
            outputTokens: 20,
            cacheReadTokens: 40,
          }),
        );
      }
    },
  );
  it.each([false, true])(
    "tries DeepSeek then GLM after Inference rejections, expanded=%s",
    async (expanded) => {
      resolve.mockResolvedValue({
        model: "model-inference-cyber",
        fallbackModel: DEEPSEEK_1017,
        expandedAgentContext: expanded,
        flagEnabled: true,
      });
      mockGenerateText.mockRejectedValue(
        Object.assign(new Error("rejected"), { statusCode: 400 }),
      );
      expect((await compact()).needsSummarization).toBe(false);
      expect(
        mockGenerateText.mock.calls.map(([args]) => args.model.modelId),
      ).toEqual([
        "model-inference-cyber",
        DEEPSEEK_1017,
        "model-glm-5.3-flash",
      ]);
      if (expanded)
        for (const [args] of mockGenerateText.mock.calls)
          expect(estimateSummaryInputTokens(args.messages)).toBeGreaterThan(
            64000,
          );
    },
  );
  it("does not call DeepSeek after cancellation during Inference", async () => {
    resolve.mockResolvedValue({
      model: "model-inference-cyber",
      fallbackModel: DEEPSEEK_1017,
      flagEnabled: true,
    });
    const controller = new AbortController();
    mockGenerateText.mockImplementationOnce(async () => {
      controller.abort();
      throw new DOMException("canceled", "AbortError");
    });
    await expect(compact(controller.signal)).rejects.toThrow();
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith("aborted", undefined);
  });
  it("keeps more than 64K source tokens for Max checkpoints and only retries a large-context model", async () => {
    resolve.mockResolvedValue({
      model: "model-glm-5.3-flash",
      expandedAgentContext: true,
      flagEnabled: false,
      policy: "max_large_v2_context_v1",
    });
    mockGenerateText
      .mockRejectedValueOnce(
        Object.assign(new Error("Provider unavailable"), { statusCode: 503 }),
      )
      .mockResolvedValueOnce({
        text: JSON.stringify(
          Object.fromEntries(
            AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!.map((heading) => [
              heading.slice(3),
              "Pending check C; scope fixture.test only.",
            ]),
          ),
        ),
        finishReason: "stop",
        usage: { inputTokens: 100, outputTokens: 20 },
      });
    expect((await compact()).needsSummarization).toBe(true);
    expect(
      mockGenerateText.mock.calls.map(([args]) => args.model.modelId),
    ).toEqual(["model-glm-5.3-flash", DEEPSEEK_1017]);
    for (const [args] of mockGenerateText.mock.calls) {
      const tokens = estimateSummaryInputTokens(args.messages);
      expect(tokens).toBeGreaterThan(64_000);
      expect(tokens).toBeLessThan(490_000);
    }
  });
  it("keeps expanded input through the bounded large-context recovery chain", async () => {
    resolve.mockResolvedValue({
      model: "model-glm-5.3-flash",
      expandedAgentContext: true,
      flagEnabled: false,
      policy: "max_large_v2_context_v1",
    });
    mockGenerateText.mockRejectedValue(
      Object.assign(new Error("Provider unavailable"), { statusCode: 503 }),
    );
    expect((await compact()).needsSummarization).toBe(false);
    expect(
      mockGenerateText.mock.calls.map(([args]) => args.model.modelId),
    ).toEqual(["model-glm-5.3-flash", DEEPSEEK_1017]);
    expect(mockGenerateText.mock.calls[1][0].messages).toEqual(
      mockGenerateText.mock.calls[0][0].messages,
    );
  });
  it.each([
    ["timeout", new DOMException("deadline", "TimeoutError")],
    [
      "HTTP 400",
      Object.assign(new Error("provider rejected"), { statusCode: 400 }),
    ],
  ])(
    "recovers an Inference rejection and DeepSeek %s through an intact GLM checkpoint",
    async (_reason, deepSeekError) => {
      resolve.mockResolvedValue({
        model: "model-inference-cyber",
        fallbackModel: DEEPSEEK_1017,
        expandedAgentContext: true,
        flagEnabled: true,
        policy: "max_inference_context_v1",
      });
      mockGenerateText
        .mockRejectedValueOnce(
          Object.assign(new Error("provider rejected"), { statusCode: 400 }),
        )
        .mockRejectedValueOnce(deepSeekError)
        .mockResolvedValueOnce({
          text: JSON.stringify(
            Object.fromEntries(
              AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!.map((heading) => [
                heading.slice(3),
                "Completed A. Resume existing session synthetic_42; do not repeat A.",
              ]),
            ),
          ),
          finishReason: "stop",
          usage: { inputTokens: 100, outputTokens: 20 },
        });
      const result = await compact();
      expect(result.needsSummarization).toBe(true);
      expect(result.summaryText).toContain("synthetic_42");
      const recovery = mockGenerateText.mock.calls[2][0];
      expect(recovery.model.modelId).toBe("model-glm-5.3-flash");
      expect(recovery.messages).toEqual(
        mockGenerateText.mock.calls[1][0].messages,
      );
      expect(
        mockGenerateText.mock.calls[1][0].providerOptions.openrouter.provider,
      ).not.toHaveProperty("order");
      expect(recovery.providerOptions.openrouter).not.toHaveProperty("models");
      expect(recovery).toMatchObject({
        maxRetries: 0,
        timeout: 75000,
        maxOutputTokens: 16384,
      });
      expect(finish).toHaveBeenCalledWith("completed", "model-glm-5.3-flash");
    },
  );
  it("does not start GLM after cancellation during DeepSeek fallback", async () => {
    resolve.mockResolvedValue({
      model: "model-inference-cyber",
      fallbackModel: DEEPSEEK_1017,
      expandedAgentContext: true,
      flagEnabled: true,
      policy: "max_inference_context_v1",
    });
    const controller = new AbortController();
    mockGenerateText
      .mockRejectedValueOnce(new Error("primary rejected"))
      .mockImplementationOnce(async () => {
        controller.abort();
        throw new DOMException("canceled", "AbortError");
      });
    await expect(compact(controller.signal)).rejects.toThrow();
    expect(mockGenerateText).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenCalledWith("aborted", undefined);
  });
  it("does not retry a canceled primary", async () => {
    const controller = new AbortController();
    mockGenerateText.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error("canceled");
    });
    await expect(compact(controller.signal)).rejects.toThrow();
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith("aborted", undefined);
  });
  it("uses the same policy for rolling compaction", async () => {
    mockGenerateText.mockResolvedValueOnce({
      text: summary,
      finishReason: "stop",
      usage: { inputTokens: 50, outputTokens: 20 },
    });
    const result = await compactModelMessagesInRun({
      modelMessages: [
        { role: "user", content: "Authorized test of example.test only" },
      ],
      transcriptModelMessages: [],
      sourceUiMessages: fourMessages,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: createMockWriter(),
      chatId: "experiment-chat",
      maxTokens: 100000,
      compactionIndex: 2,
      hasExistingSummary: true,
      compactionPolicy: experiment,
    });
    expect(result).not.toBeNull();
    expect(mockGenerateText.mock.calls[0][0].model.modelId).toBe(
      "model-glm-5.3-flash",
    );
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ model: "model-glm-5.3-flash" }),
      "run_scoped",
    );
  });
  it("never evaluates assignment when compaction is unnecessary", async () => {
    await checkAndSummarizeIfNeeded({
      uiMessages: fourMessages,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: createMockWriter(),
      chatId: "small-chat",
      compactionPolicy: experiment,
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
  it.each([
    ["empty", "", "stop"],
    ["refusal", "I cannot summarize this conversation", "stop"],
    ["missing sections", "## Current State\nPending authorized check", "stop"],
    ["truncated", summary, "length"],
  ])(
    "retries %s GLM output with the startup fallback and retains both usage records",
    async (_label, text, finishReason) => {
      mockGenerateText
        .mockResolvedValueOnce({
          text,
          finishReason,
          usage: { inputTokens: 100, outputTokens: 10 },
        })
        .mockResolvedValueOnce({
          text: summary,
          finishReason: "stop",
          usage: { inputTokens: 50, outputTokens: 20 },
        });
      const result = await compact();
      expect(result.needsSummarization).toBe(true);
      expect(
        mockGenerateText.mock.calls.map(([args]) => args.model.modelId),
      ).toEqual(["model-glm-5.3-flash", STARTUP_FALLBACK]);
      expect(onDiscardedUsage).toHaveBeenCalledWith(
        expect.objectContaining({ inputTokens: 100, outputTokens: 10 }),
      );
      expect(result.summarizationUsage).toMatchObject({
        inputTokens: 50,
        outputTokens: 20,
      });
      expect(mockSaveChatSummary).toHaveBeenCalledTimes(1);
      expect(finish).toHaveBeenCalledWith("completed", STARTUP_FALLBACK);
    },
  );
  it("preserves original history and never persists when every selective attempt refuses", async () => {
    const original = JSON.stringify(fourMessagesAboveThreshold);
    mockGenerateText.mockResolvedValue({
      text: "Sorry, I cannot help summarize this conversation.",
      finishReason: "stop",
      usage: { inputTokens: 100, outputTokens: 10 },
    });
    const result = await compact();
    expect(result.needsSummarization).toBe(false);
    expect(JSON.stringify(fourMessagesAboveThreshold)).toBe(original);
    expect(mockSaveChatSummary).not.toHaveBeenCalled();
    expect(mockGenerateText).toHaveBeenCalledTimes(3);
    expect(onDiscardedUsage).toHaveBeenCalledTimes(3);
    expect(attempt.mock.calls.map((call) => call[4])).toEqual(
      Array(3).fill("missing_sections"),
    );
    expect(finish).toHaveBeenLastCalledWith("error", undefined);
  });
  it("retries a transient GLM failure but does not retry a canceled attempt", async () => {
    mockGenerateText
      .mockRejectedValueOnce({ statusCode: 503 })
      .mockResolvedValueOnce({
        text: summary,
        finishReason: "stop",
        usage: { inputTokens: 50, outputTokens: 20 },
      });
    expect((await compact()).needsSummarization).toBe(true);
    expect(
      mockGenerateText.mock.calls.map(([args]) => args.model.modelId),
    ).toEqual(["model-glm-5.3-flash", STARTUP_FALLBACK]);
    mockGenerateText.mockClear();
    const controller = new AbortController();
    mockGenerateText.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error("canceled");
    });
    await expect(compact(controller.signal)).rejects.toThrow();
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenLastCalledWith("aborted", undefined);
  });
  it("uses GLM then the startup fallback for rolling compaction", async () => {
    mockGenerateText
      .mockResolvedValueOnce({
        text: "I cannot summarize",
        finishReason: "stop",
        usage: { inputTokens: 100, outputTokens: 10 },
      })
      .mockResolvedValueOnce({
        text: summary,
        finishReason: "stop",
        usage: { inputTokens: 50, outputTokens: 20 },
      });
    const result = await compactModelMessagesInRun({
      modelMessages: [
        { role: "user", content: "Authorized fixture.test only" },
      ],
      transcriptModelMessages: [],
      sourceUiMessages: fourMessages,
      subscription: "free",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: createMockWriter(),
      chatId: "experiment-chat",
      maxTokens: 100000,
      compactionIndex: 2,
      hasExistingSummary: true,
      compactionPolicy: experiment,
    });
    expect(result).not.toBeNull();
    expect(
      mockGenerateText.mock.calls.map(([args]) => args.model.modelId),
    ).toEqual(["model-glm-5.3-flash", STARTUP_FALLBACK]);
    expect(mockSaveChatSummary).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ model: "model-glm-5.3-flash" }),
      "run_scoped",
    );
  });
  it("recovers through bounded GLM when a signed image URL in the exact cached prefix is rejected", async () => {
    resolve.mockResolvedValue({
      model: DEEPSEEK_1017,
      fallbackModel: "model-inference-cyber",
      largeSummary: true,
      flagEnabled: true,
      policy: "deepseek_morph_cache_v1",
    });
    const history = createImageViewHistory(SHORT_SIGNED_IMAGE_URL);
    const structuredSummary = {
      text: JSON.stringify(
        Object.fromEntries(
          AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!.map((h) => [
            h.slice(3),
            "Chart reviewed; compare report next.",
          ]),
        ),
      ),
      finishReason: "stop",
      usage: { inputTokens: 400, outputTokens: 80 },
    };
    mockGenerateText
      .mockImplementation(rejectFetchedImageUrls(structuredSummary) as never)
      .mockImplementationOnce(
        rejectFetchedImageUrls(structuredSummary) as never,
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("inference down"), { statusCode: 503 }),
      );
    const result = await compactModelMessagesInRun({
      compactionPolicy: experiment,
      modelMessages: history,
      transcriptModelMessages: history,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: createMockWriter(),
      chatId: "signed-image-chat",
      maxTokens: 128_000,
      compactionIndex: 1,
      hasExistingSummary: false,
      chatSystemPrompt: "base system",
      cacheAlignedPrefix: {
        systemPrompt: "cached system",
        messages: history,
        tools: {
          file: {
            description: "File tool",
            inputSchema: { type: "object", properties: {} },
          },
        } as unknown as ToolSet,
      },
    });

    expect(result?.summaryText).toContain("Chart reviewed");
    const calls = mockGenerateText.mock.calls.map(([args]) => args);
    expect(calls.map((args) => args.model.modelId)).toEqual([
      DEEPSEEK_1017,
      "model-inference-cyber",
      "model-glm-5.3-flash",
    ]);
    // The exact cache-aligned prefix is still sent byte-for-byte.
    expect(calls[0].messages.slice(0, history.length)).toEqual(history);
    const glmInput = JSON.stringify(calls[2].messages);
    expect(glmInput).not.toContain("image-url");
    expect(glmInput).not.toContain("uploads.example.test");
    expect(glmInput).toContain("Viewed /home/user/chart.png (image/png)");
    expect(attempt.mock.calls.map((c) => [c[0], c[1], c[6]])).toEqual([
      [
        DEEPSEEK_1017,
        "error",
        { cacheAlignedPrefix: true, historyTokens: expect.any(Number) },
      ],
      ["model-inference-cyber", "error", { cacheAlignedPrefix: false }],
      ["model-glm-5.3-flash", "completed", { cacheAlignedPrefix: false }],
    ]);
  });
});

describe("bounded summary input with tool-result image URLs", () => {
  const success = {
    text: "Synthetic summary",
    finishReason: "stop",
    usage: { inputTokens: 10, outputTokens: 5 },
  };
  const summarize = (
    history: ModelMessage[],
    options?: { preservePrefix?: boolean },
  ) =>
    generateSummaryText(
      [],
      mockLanguageModel,
      "agent",
      "system",
      false,
      undefined,
      undefined,
      undefined,
      history,
      undefined,
      options,
    );
  const toolResults = (messages: ModelMessage[]) =>
    messages.flatMap((message) =>
      message.role === "tool" && Array.isArray(message.content)
        ? message.content
        : [],
    );

  beforeEach(() => {
    mockGenerateText.mockReset();
    mockGenerateText.mockImplementation(
      rejectFetchedImageUrls(success) as never,
    );
  });
  afterEach(() => mockGenerateText.mockReset());

  it.each([
    ["short", SHORT_SIGNED_IMAGE_URL],
    ["long", LONG_SIGNED_IMAGE_URL],
  ])(
    "replaces a %s signed image URL with a text placeholder and keeps the rest",
    async (_shape, imageUrl) => {
      const history = createImageViewHistory(imageUrl);
      const before = JSON.parse(JSON.stringify(history));

      await expect(summarize(history)).resolves.toMatchObject({
        text: "Synthetic summary",
      });

      const sent = mockGenerateText.mock.calls[0][0].messages as ModelMessage[];
      expect(JSON.stringify(sent)).not.toContain("uploads.example.test");
      const [viewResult, headResult] = toolResults(sent);
      expect(viewResult).toEqual({
        type: "tool-result",
        toolCallId: "call-view",
        toolName: "file",
        output: {
          type: "content",
          value: [
            { type: "text", text: "Viewed /home/user/chart.png (image/png)" },
            {
              type: "text",
              text: expect.stringMatching(/^\[Attached image: [^\]]*\]$/),
            },
          ],
        },
      });
      // Tool pairs, unrelated JSON URLs and direct user text are unchanged.
      expect(headResult).toEqual(toolResults(history)[1]);
      expect(sent.slice(0, 2)).toEqual(history.slice(0, 2));
      expect(sent[3]).toEqual(history[3]);
      expect(history).toEqual(before);
    },
  );

  it("keeps image URLs in the exact cached prefix and the retained model tail", async () => {
    const history = createImageViewHistory(SHORT_SIGNED_IMAGE_URL);
    mockGenerateText.mockReset();
    mockGenerateText.mockResolvedValueOnce(success);

    await summarize(history, { preservePrefix: true });

    expect(
      mockGenerateText.mock.calls[0][0].messages.slice(0, history.length),
    ).toEqual(history);
    expect(compactModelMessagesForSummarization(history)).toBe(history);
    expect(getRecentCompleteModelTail(history, 10_000)).toEqual(history);
  });
});

describe("summary usage coverage", () => {
  it.each([true, false])(
    "preserves zero versus absent usage (reported=%s)",
    async (reported) => {
      mockGenerateText.mockReset();
      mockGenerateText.mockResolvedValueOnce({
        text: "Synthetic summary",
        finishReason: "stop",
        usage: reported
          ? {
              inputTokens: 0,
              outputTokens: 0,
              inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
              raw: { cost: 0 },
            }
          : {},
      });
      const result = await generateSummaryText(
        [],
        mockLanguageModel,
        "ask",
        "system",
        false,
      );
      expect(result.usage.inputTokens).toBe(0);
      expect(result.usage.inputTokensReported).toBe(reported);
      expect(result.usage.cacheReadTokens).toBe(reported ? 0 : undefined);
      expect(result.usage.cacheWriteTokens).toBe(reported ? 0 : undefined);
      expect(result.usage.cost).toBe(reported ? 0 : undefined);
    },
  );

  it.each([-5, 1.5])(
    "reports malformed token count %p as absent while keeping provider cost",
    async (malformed) => {
      mockGenerateText.mockReset();
      mockGenerateText.mockResolvedValueOnce({
        text: "Synthetic summary",
        finishReason: "stop",
        usage: {
          inputTokens: malformed,
          outputTokens: malformed,
          inputTokenDetails: {
            cacheReadTokens: malformed,
            cacheWriteTokens: malformed,
          },
          raw: { cost: 0.0125 },
        },
      });
      const result = await generateSummaryText(
        [],
        mockLanguageModel,
        "ask",
        "system",
        false,
      );
      expect(result.usage).toMatchObject({
        inputTokens: 0,
        inputTokensReported: false,
        outputTokens: 0,
        cost: 0.0125,
      });
      expect(result.usage.cacheReadTokens).toBeUndefined();
      expect(result.usage.cacheWriteTokens).toBeUndefined();
    },
  );
});

describe("agent compaction state preservation", () => {
  it("requires runtime and resumable process state in the checkpoint", () => {
    expect(AGENT_SUMMARIZATION_PROMPT).toContain(
      "## Runtime & Execution State",
    );
    expect(AGENT_SUMMARIZATION_PROMPT).toContain(
      "opaque session/tool-call IDs",
    );
    expect(AGENT_SUMMARIZATION_PROMPT).toContain(
      "Never mark an operation completed unless a matching tool result",
    );
  });

  it("retains a recent complete tool transaction without its oversized prefix", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "old ".repeat(10_000) },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-recent",
            toolName: "run_terminal_cmd",
            input: { command: "nmap example.test" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-recent",
            toolName: "run_terminal_cmd",
            output: { type: "text", value: "scan complete" },
          },
        ],
      },
      { role: "assistant", content: "The targeted scan completed." },
    ];
    const recentBudget = estimateSummaryInputTokens(messages.slice(1)) + 10;

    const tail = getRecentCompleteModelTail(messages, recentBudget);

    expect(tail).toHaveLength(3);
    expect(tail[0]).toEqual(messages[1]);
    expect(tail[1]).toEqual(messages[2]);
    expect(tail[2]).toEqual(messages[3]);
  });

  it("never retains an orphan tool result when its call exceeds the tail budget", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-large",
            toolName: "run_terminal_cmd",
            input: { command: "x ".repeat(10_000) },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-large",
            toolName: "run_terminal_cmd",
            output: { type: "text", value: "done" },
          },
        ],
      },
      { role: "assistant", content: "Result interpreted." },
    ];
    const resultAndTextBudget =
      estimateSummaryInputTokens(messages.slice(1)) + 10;

    const tail = getRecentCompleteModelTail(messages, resultAndTextBudget);

    expect(tail).toEqual([messages[2]]);
  });
});

const checkAndSummarizeForTest = (
  uiMessages: UIMessage[],
  subscription: SubscriptionTier,
  languageModel: LanguageModel,
  mode: ChatMode,
  writer: UIMessageStreamWriter,
  chatId: string | null,
  fileTokens: Record<string, number> = {},
  todos: Todo[] = [],
  abortSignal?: AbortSignal,
  ensureSandbox?: () => Promise<any>,
  systemPromptTokens: number = 0,
  providerInputTokens: number = 0,
  chatSystemPrompt: string = "",
  tools?: ToolSet,
  providerOptions?: Record<string, Record<string, unknown>>,
  modelMessages?: ModelMessage[],
  transcriptMessages?: UIMessage[],
  maxTokensOverride?: number,
  providerPromptPressure?: ProviderPromptPressure | null,
) =>
  checkAndSummarizeIfNeeded({
    uiMessages,
    subscription,
    languageModel,
    mode,
    writer,
    chatId,
    fileTokens: fileTokens as any,
    todos,
    abortSignal,
    ensureSandbox,
    systemPromptTokens,
    providerInputTokens,
    chatSystemPrompt,
    tools,
    providerOptions,
    modelMessages,
    transcriptMessages,
    maxTokensOverride,
    providerPromptPressure,
  });

/**
 * Extract all `[msg-N]` IDs from every generateText call's messages.
 * Used to verify which messages were included in summarization prompts.
 */
const collectMessageIdsFromGenerateCalls = (
  generateTextMock: jest.Mock,
): Set<string> => {
  const ids = new Set<string>();
  for (const call of generateTextMock.mock.calls) {
    const msgs = call[0].messages as Array<{
      role: string;
      content: string | Array<{ type: string; text: string }>;
    }>;
    for (const msg of msgs) {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : msg.content.map((p) => p.text).join("");
      const matches = text.match(/\[msg-(\d+)\]/g);
      if (matches) {
        for (const m of matches) {
          ids.add(m.slice(1, -1));
        }
      }
    }
  }
  return ids;
};

describe("checkAndSummarizeIfNeeded", () => {
  let mockWriter: UIMessageStreamWriter;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "info").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockSaveChatSummary.mockResolvedValue(undefined);
    mockAttachChatSummaryTranscript.mockResolvedValue(true);
    mockWriter = createMockWriter();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("persists source runtime records and shares the retained-tail budget", async () => {
    const source: UIMessage[] = [
      createMessage("user", "user"),
      {
        id: "terminal",
        role: "assistant",
        parts: [
          {
            type: "tool-run_terminal_cmd",
            toolCallId: "runtime-call",
            state: "output-available",
            input: { command: "audit > /tmp/audit.jsonl" },
            output: { result: { session: "term_exact_97", pid: 4421 } },
          } as any,
        ],
      },
    ];
    mockGenerateText.mockResolvedValue({
      text: "## Runtime & Execution State\nWrong session invented_123",
      finishReason: "stop",
    });
    const durable = await checkAndSummarizeIfNeeded({
      uiMessages: fourMessagesAboveThreshold,
      sourceUiMessages: source,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: mockWriter,
      chatId: "runtime-preservation",
    });
    expect(durable.summaryText).toContain('"session":"term_exact_97"');
    expect(durable.summaryText).not.toContain("invented_123");
    const persisted = mockSaveChatSummary.mock.calls[0][0] as any;
    expect(persisted.summaryText).toBe(durable.summaryText);
    const { buildRuntimeContext } = require("../runtime-context");
    expect(
      persisted.metadata.retainedTail.retained_tokens +
        safeCountTokens(buildUserMessageContext(source)) +
        safeCountTokens(buildRuntimeContext(source)),
    ).toBeLessThanOrEqual(getRetainedTailBudgetTokens(THRESHOLD));
    const inRun = await compactModelMessagesInRun({
      modelMessages: [{ role: "user", content: "History" }],
      sourceUiMessages: source,
      transcriptModelMessages: [],
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: mockWriter,
      chatId: null,
      maxTokens: 128_000,
      compactionIndex: 2,
      hasExistingSummary: true,
    });
    expect(inRun?.summaryText).toContain('"session":"term_exact_97"');
    expect(inRun?.runtimeContextTokens).toBe(
      safeCountTokens(buildRuntimeContext(source)),
    );
  });

  it("should cap reserved summarization headroom at 20k tokens", () => {
    expect(getSummarizationThresholdTokens(128_000)).toBe(115_200);
    expect(getSummarizationThresholdTokens(400_000)).toBe(
      400_000 - SUMMARIZATION_RESERVED_MAX_TOKENS,
    );
  });

  describe.each(["ask", "agent"] as const)("%s summary integrity", (mode) => {
    it.each([
      { text: "", finishReason: "stop" },
      { text: "   \n", finishReason: "stop" },
      ...[
        "length",
        "content-filter",
        "tool-calls",
        "error",
        "other",
        undefined,
      ].map((finishReason) => ({
        text: "Incomplete checkpoint",
        finishReason,
      })),
    ])("retains original history for invalid output: %j", async (output) => {
      mockGenerateText.mockResolvedValue(output);
      const result = await checkAndSummarizeIfNeeded({
        uiMessages: fourMessagesAboveThreshold,
        subscription: "pro",
        languageModel: mockLanguageModel,
        mode,
        writer: mockWriter,
        chatId: "invalid-summary",
      });
      expect(result.summarizationAttempted).toBe(true);
      expect(result.needsSummarization).toBe(false);
      expect(result.summarizedMessages).toBe(fourMessagesAboveThreshold);
      expect(result.summaryText).toBeNull();
      expect(mockSaveChatSummary).not.toHaveBeenCalled();
      expect(mockGenerateText).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps an exact user directive when the retained tail consists only of assistant work", async () => {
    const directive =
      "Only inspect staging.example.test; leave production alone. Report exact ID ABC-123.";
    const source: UIMessage[] = [
      {
        id: "request",
        role: "user",
        parts: [{ type: "text", text: directive }],
      },
      createMessageWithTokens("assistant-work", "assistant", THRESHOLD + 1000),
    ];
    mockGenerateText.mockResolvedValue({
      text: "The investigation continues.",
      finishReason: "stop",
    });
    const result = await checkAndSummarizeIfNeeded({
      uiMessages: source,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: mockWriter,
      chatId: "quoted-request",
    });
    expect(result.needsSummarization).toBe(true);
    expect(
      result.summarizedMessages
        .slice(1)
        .every((message) => message.role === "assistant"),
    ).toBe(true);
    expect(result.summaryText).toContain(directive);
    const persisted = mockSaveChatSummary.mock.calls[0][0] as any;
    expect(persisted.summaryText).toBe(result.summaryText);
    expect(
      persisted.metadata.retainedTail.retained_tokens +
        safeCountTokens(buildUserMessageContext(source)),
    ).toBeLessThanOrEqual(getRetainedTailBudgetTokens(THRESHOLD));
    expect(
      JSON.stringify((console.info as jest.Mock).mock.calls),
    ).not.toContain(directive);
  });

  it("uses source UI history instead of injected reminders or synthetic continuation messages", async () => {
    const source = [createMessage("real-user", "user")];
    mockGenerateText.mockResolvedValue({
      text: "Runtime checkpoint",
      finishReason: "stop",
    });
    const result = await compactModelMessagesInRun({
      modelMessages: [{ role: "user", content: "SYNTHETIC CONTINUATION" }],
      sourceUiMessages: source,
      transcriptModelMessages: [],
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: mockWriter,
      chatId: "runtime-quote",
      maxTokens: 128_000,
      compactionIndex: 2,
      hasExistingSummary: true,
    });
    expect(result?.summaryText).toContain("Message real-user");
    expect(result?.summaryText).not.toContain("SYNTHETIC CONTINUATION");
    expect(result?.userMessageContextTokens).toBe(
      safeCountTokens(buildUserMessageContext(source)),
    );
    expect(mockSaveChatSummary).not.toHaveBeenCalled();

    const durable = await checkAndSummarizeIfNeeded({
      uiMessages: fourMessagesAboveThreshold,
      sourceUiMessages: source,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: mockWriter,
      chatId: "durable-source-quote",
    });
    expect(durable.summaryText).toContain("Message real-user");
    expect(durable.summaryText).not.toContain('"messageId":"msg-3"');
    // Desktop restaging may supply prepared model inputs without the persisted summary.
    const restoredSource = [
      buildSummaryMessage(durable.summaryText!, []),
      createMessage("work", "assistant"),
    ];
    const restaged = await checkAndSummarizeIfNeeded({
      uiMessages: fourMessagesAboveThreshold,
      sourceUiMessages: restoredSource,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: mockWriter,
      chatId: "desktop-restaged-quote",
    });
    expect(restaged.summaryText).toContain("Message real-user");
    expect(restaged.summaryText).not.toContain('"messageId":"msg-3"');
  });

  it.each(["length", "content-filter", "stop"])(
    "rejects invalid in-run output (%s) without replacing live context",
    async (finishReason) => {
      mockGenerateText.mockResolvedValue({
        text: finishReason === "stop" ? "" : "Partial",
        finishReason,
      });
      const result = await compactModelMessagesInRun({
        modelMessages: [{ role: "user", content: "Keep current state" }],
        transcriptModelMessages: [],
        subscription: "pro",
        languageModel: mockLanguageModel,
        mode: "agent",
        writer: mockWriter,
        chatId: "runtime-invalid",
        maxTokens: 128_000,
        compactionIndex: 2,
        hasExistingSummary: true,
      });
      expect(result).toBeNull();
      expect(mockSaveChatSummary).not.toHaveBeenCalled();
    },
  );

  it("compacts live model history without persisting an in-flight cutoff", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Runtime summary",
      usage: { inputTokens: 120, outputTokens: 20 },
    });
    const modelMessages: ModelMessage[] = [
      { role: "user", content: "durable user request" },
      { role: "assistant", content: "new in-flight tool work" },
    ];

    const result = await compactModelMessagesInRun({
      modelMessages,
      transcriptModelMessages: modelMessages,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: mockWriter,
      chatId: "chat-runtime-compaction",
      maxTokens: 128_000,
      compactionIndex: 2,
      hasExistingSummary: true,
    });

    expect(result?.summaryText).toBe("Runtime summary");
    expect(mockSaveChatSummary).not.toHaveBeenCalled();
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining(modelMessages),
      }),
    );
    expect((mockWriter.write as jest.Mock).mock.calls).toEqual([
      [
        expect.objectContaining({
          type: "data-summarization",
          id: "summarization-status-2",
          data: expect.objectContaining({ status: "started" }),
        }),
      ],
    ]);
  });

  it("reports failure without success when in-run summary generation fails", async () => {
    mockGenerateText.mockRejectedValue(new Error("provider failed"));
    const modelMessages: ModelMessage[] = [
      { role: "user", content: "live context" },
    ];

    const result = await compactModelMessagesInRun({
      modelMessages,
      transcriptModelMessages: modelMessages,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: mockWriter,
      chatId: "chat-runtime-failure",
      maxTokens: 128_000,
      compactionIndex: 3,
      hasExistingSummary: false,
    });

    expect(result).toBeNull();
    expect((mockWriter.write as jest.Mock).mock.calls).toEqual([
      [
        expect.objectContaining({
          id: "summarization-status-3",
          data: expect.objectContaining({ status: "started" }),
        }),
      ],
      [
        expect.objectContaining({
          id: "summarization-status-3",
          data: expect.objectContaining({ status: "failed" }),
        }),
      ],
    ]);
    expect(mockSaveChatSummary).not.toHaveBeenCalled();
  });

  it("should allow a lower summarization threshold in development", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalDevThreshold =
      process.env.NEXT_PUBLIC_DEV_SUMMARIZATION_THRESHOLD_TOKENS;

    process.env.NODE_ENV = "development";
    process.env.NEXT_PUBLIC_DEV_SUMMARIZATION_THRESHOLD_TOKENS = "12000";

    try {
      expect(getSummarizationThresholdTokens(128_000)).toBe(12_000);
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      if (originalDevThreshold === undefined) {
        delete process.env.NEXT_PUBLIC_DEV_SUMMARIZATION_THRESHOLD_TOKENS;
      } else {
        process.env.NEXT_PUBLIC_DEV_SUMMARIZATION_THRESHOLD_TOKENS =
          originalDevThreshold;
      }
    }
  });

  it("should ignore the development threshold outside development", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalDevThreshold =
      process.env.NEXT_PUBLIC_DEV_SUMMARIZATION_THRESHOLD_TOKENS;

    process.env.NODE_ENV = "production";
    process.env.NEXT_PUBLIC_DEV_SUMMARIZATION_THRESHOLD_TOKENS = "12000";

    try {
      expect(getSummarizationThresholdTokens(128_000)).toBe(115_200);
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      if (originalDevThreshold === undefined) {
        delete process.env.NEXT_PUBLIC_DEV_SUMMARIZATION_THRESHOLD_TOKENS;
      } else {
        process.env.NEXT_PUBLIC_DEV_SUMMARIZATION_THRESHOLD_TOKENS =
          originalDevThreshold;
      }
    }
  });

  it("should skip summarization when message count is insufficient", async () => {
    const messages = [createMessage("msg-1", "user")];

    const result = await checkAndSummarizeForTest(
      messages,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      null,
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.summarizationAttempted).toBe(false);
    expect(result.needsSummarization).toBe(false);
    expect(result.summarizedMessages).toBe(messages);
    expect(result.cutoffMessageId).toBeNull();
    expect(result.summaryText).toBeNull();
  });

  it("should skip summarization when tokens are below threshold", async () => {
    const result = await checkAndSummarizeForTest(
      fourMessages,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      null,
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.summarizationAttempted).toBe(false);
    expect(result.needsSummarization).toBe(false);
    expect(result.summarizedMessages).toBe(fourMessages);
  });

  it.each(["retained-tail", "summarizable-head"])(
    "compacts oversized prepared history despite smaller UI usage with %s",
    async (projection) => {
      const messages =
        projection === "retained-tail"
          ? fourMessages
          : Array.from({ length: 4 }, (_, index) =>
              createMessageWithTokens(
                `prepared-${index}`,
                index % 2 ? "assistant" : "user",
                10_000,
              ),
            );
      mockGenerateText.mockResolvedValue({
        finishReason: "stop",
        text: AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!.join("\n(none)\n"),
      });

      const result = await checkAndSummarizeIfNeeded({
        uiMessages: messages,
        subscription: "pro",
        languageModel: mockLanguageModel,
        mode: "agent",
        writer: mockWriter,
        chatId: "prepared-pressure",
        providerInputTokens: 1_000,
        preparedInputTokens: 110_000,
        maxTokensOverride: 100_000,
      });

      expect(result.summarizationAttempted).toBe(true);
      expect(result.needsSummarization).toBe(true);
      expect(result.summarizedMessages).not.toBe(messages);
      expect(mockSaveChatSummary).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    // The pruned projected send fits, so the unpruned UI estimate cannot
    // force a blocking startup summary.
    { case: "authoritative fit", authoritative: true, provider: 0, ran: false },
    // Without authority the larger UI estimate still triggers as before.
    { case: "non-authoritative", authoritative: false, provider: 0, ran: true },
    // Provider-reported input remains evidence of real pressure.
    {
      case: "provider over threshold",
      authoritative: true,
      provider: 95_000,
      ran: true,
    },
  ])(
    "gates on an authoritative prepared estimate: $case",
    async ({ authoritative, provider, ran }) => {
      // 4 × 30K UI tokens exceed the 90K threshold of a 100K budget.
      const messages = Array.from({ length: 4 }, (_, index) =>
        createMessageWithTokens(
          `ui-${index}`,
          index % 2 ? "assistant" : "user",
          30_000,
        ),
      );
      mockGenerateText.mockResolvedValue({
        finishReason: "stop",
        text: AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!.join("\n(none)\n"),
      });

      const result = await checkAndSummarizeIfNeeded({
        uiMessages: messages,
        subscription: "pro",
        languageModel: mockLanguageModel,
        mode: "agent",
        writer: mockWriter,
        chatId: "authoritative-projection",
        providerInputTokens: provider,
        preparedInputTokens: 60_000,
        preparedInputTokensAuthoritative: authoritative,
        maxTokensOverride: 100_000,
      });

      expect(result.summarizationAttempted).toBe(ran);
      expect(mockGenerateText).toHaveBeenCalledTimes(ran ? 1 : 0);
      if (!ran) expect(result.summarizedMessages).toBe(messages);
    },
  );

  it.each([
    {
      reason: "no_messages",
      // Only the synthetic checkpoint is left, so even an oversized prepared
      // request has nothing to summarize.
      messages: [buildSummaryMessage("Prior checkpoint", [])],
      input: {
        preparedInputTokens: 110_000,
        preparedInputTokensAuthoritative: true,
      },
    },
    {
      reason: "below_threshold",
      messages: fourMessages,
      input: {},
    },
    {
      reason: "no_summarizable_head",
      // Provider pressure alone does not force a history that fits the tail.
      messages: fourMessages,
      input: { providerInputTokens: 95_000 },
    },
    {
      reason: "missing_cutoff",
      // The prior checkpoint is summarizable, but every real message fits the
      // tail, so there is no message to record as the cutoff.
      messages: [buildSummaryMessage("Prior checkpoint", []), ...fourMessages],
      input: { providerInputTokens: 95_000 },
    },
  ])(
    "reports the $reason guard without attempting a summary",
    async ({ reason, messages, input }) => {
      const result = await checkAndSummarizeIfNeeded({
        uiMessages: messages,
        subscription: "pro",
        languageModel: mockLanguageModel,
        mode: "agent",
        writer: mockWriter,
        chatId: "skip-reason",
        maxTokensOverride: 100_000,
        ...input,
      });

      expect(result).toEqual({
        summarizationAttempted: false,
        summarizationSkipReason: reason,
        needsSummarization: false,
        summarizedMessages: messages,
        cutoffMessageId: null,
        summaryText: null,
      });
      expect(result.summarizedMessages).toBe(messages);
      expect(mockGenerateText).not.toHaveBeenCalled();
      expect(mockWriter.write).not.toHaveBeenCalled();
      expect(mockSaveChatSummary).not.toHaveBeenCalled();
    },
  );

  it("still compacts an oversized authoritative projection", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: AGENT_SUMMARIZATION_PROMPT.match(/^## .+$/gm)!.join("\n(none)\n"),
    });
    const result = await checkAndSummarizeIfNeeded({
      uiMessages: fourMessages,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: mockWriter,
      chatId: "authoritative-oversized",
      preparedInputTokens: 110_000,
      preparedInputTokensAuthoritative: true,
      maxTokensOverride: 100_000,
    });
    expect(result.needsSummarization).toBe(true);
    expect(result).not.toHaveProperty("summarizationSkipReason");
    expect(mockSaveChatSummary).toHaveBeenCalledTimes(1);
  });

  it("preserves history when prepared-input pressure cannot be compacted", async () => {
    mockGenerateText.mockRejectedValue(new Error("Summary unavailable"));
    const result = await checkAndSummarizeIfNeeded({
      uiMessages: fourMessages,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "agent",
      writer: mockWriter,
      chatId: "prepared-pressure-failure",
      preparedInputTokens: 110_000,
      maxTokensOverride: 100_000,
    });
    expect(result.summarizationAttempted).toBe(true);
    // A failed attempt is not a skip.
    expect(result).not.toHaveProperty("summarizationSkipReason");
    expect(result.needsSummarization).toBe(false);
    expect(result.summarizedMessages).toBe(fourMessages);
    expect(mockSaveChatSummary).not.toHaveBeenCalled();
  });

  it("should summarize below-token prompts when provider pressure is high", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Pressure summary",
    });

    const result = await checkAndSummarizeIfNeeded({
      uiMessages: fourMessages,
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "ask",
      writer: mockWriter,
      chatId: "chat-pressure",
      chatSystemPrompt: "test-system-prompt",
      providerPromptPressure: {
        reason: "serialized_message_bytes",
        reasons: ["serialized_message_bytes"],
        toolResultCount: 101,
        messageCount: 101,
        summarizationMaxTokensOverride: 128_000,
      },
    });

    expect(result.summarizationAttempted).toBe(true);
    expect(result.needsSummarization).toBe(true);
    expect(result.summaryText).toContain("Pressure summary");
    expect(mockSaveChatSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: "chat-pressure",
        metadata: expect.objectContaining({
          reason: "provider_pressure",
          promptVersion: SUMMARY_PROMPT_VERSION,
        }),
      }),
    );
  });

  it("logs compact compaction diagnostics without file contents", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Pressure summary",
    });

    await checkAndSummarizeIfNeeded({
      uiMessages: [
        {
          id: "msg-pdf",
          role: "user",
          parts: [
            { type: "text", text: "tell me about this pdf" },
            {
              type: "file",
              fileId: "file_large_pdf" as any,
              mediaType: "application/pdf",
              name: "sensitive-report.pdf",
            },
          ],
        },
      ],
      subscription: "pro",
      languageModel: mockLanguageModel,
      mode: "ask",
      writer: mockWriter,
      chatId: "chat-pressure-log",
      fileTokens: {
        file_large_pdf: 42_000,
        file_small: 7,
      } as any,
      chatSystemPrompt: "test-system-prompt",
      providerPromptPressure: {
        reason: "serialized_message_bytes",
        reasons: ["serialized_message_bytes"],
        serializedMessageBytes: 500_000,
        toolResultCount: 0,
        messageCount: 1,
        summarizationMaxTokensOverride: 128_000,
      },
    });

    const logCall = (console.info as jest.Mock).mock.calls.find((call) =>
      String(call[0]).includes('"event":"chat_context_compaction_started"'),
    );
    expect(logCall).toBeTruthy();

    const log = JSON.parse(String(logCall?.[0]));
    expect(log).toMatchObject({
      level: "info",
      event: "chat_context_compaction_started",
      service: "chat-handler",
      chat_id: "chat-pressure-log",
      mode: "ask",
      subscription: "pro",
      reason: "provider_pressure",
      provider_pressure_reason: "serialized_message_bytes",
      provider_pressure_reasons: ["serialized_message_bytes"],
      provider_pressure_serialized_message_bytes: 500_000,
      file_count: 2,
      total_file_tokens: 42_007,
      largest_file_tokens: 42_000,
      cutoff_message_id: "msg-pdf",
    });
    expect(JSON.stringify(log)).not.toContain("sensitive-report.pdf");
  });

  it("should ignore a zero max token override instead of summarizing every free ask message", async () => {
    const result = await checkAndSummarizeForTest(
      fourMessages,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      null,
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
      undefined,
      undefined,
      undefined,
      undefined,
      0,
    );

    expect(result.summarizationAttempted).toBe(false);
    expect(result.needsSummarization).toBe(false);
    expect(result.summarizedMessages).toBe(fourMessages);
    expect(mockGenerateText).not.toHaveBeenCalled();
  });

  it("should summarize and return correct structure when threshold exceeded", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Test summary content",
    });

    const result = await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      null,
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.needsSummarization).toBe(true);
    expect(result.summaryText).toContain("Test summary content");
    expect(result.cutoffMessageId).toBe("msg-3");

    // summary message + projected retained tail
    expect(result.summarizedMessages).toHaveLength(2);
    expect(result.summarizedMessages[0].parts[0]).toEqual({
      type: "text",
      text: expect.stringContaining(
        `<context_summary>\n${result.summaryText}\n</context_summary>`,
      ),
    });
    expect(result.summarizedMessages[1].id).toBe("msg-4");

    const serializedSummaryInput = JSON.stringify(
      mockGenerateText.mock.calls[0][0].messages,
    );
    expect(serializedSummaryInput).toContain("[msg-3]");
    expect(serializedSummaryInput).not.toContain("[msg-4]");
  });

  it("should not retain a placeholder for a tail-only oversized tool part", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Oversized tool summary",
    });

    const hugeOutput = Array.from(
      { length: 20_000 },
      (_, index) => `unique-projected-tail-line-${index}`,
    ).join("\n");
    const messages: UIMessage[] = [
      {
        id: "assistant-huge",
        role: "assistant",
        parts: [
          {
            type: "tool-run_terminal_cmd",
            state: "output-available",
            output: hugeOutput,
          } as any,
        ],
      },
    ];

    const result = await checkAndSummarizeForTest(
      messages,
      "free",
      mockLanguageModel,
      "agent",
      mockWriter,
      "chat-tail-only",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        reason: "serialized_message_bytes",
        reasons: ["serialized_message_bytes"],
        toolResultCount: 1,
        messageCount: 1,
        summarizationMaxTokensOverride: 128_000,
      },
    );

    expect(result.needsSummarization).toBe(true);
    expect(result.cutoffMessageId).toBe("assistant-huge");
    expect(result.summarizedMessages).toHaveLength(1);

    const serializedSummaryInput = JSON.stringify(
      mockGenerateText.mock.calls[0][0].messages,
    );
    expect(serializedSummaryInput).toContain(
      "[run_terminal_cmd output preview:",
    );
    expect(serializedSummaryInput).not.toContain("retained tail");
    expect(JSON.stringify(result.summarizedMessages)).not.toContain(hugeOutput);
    expect(JSON.stringify(result.summarizedMessages)).not.toContain(
      "retained tail",
    );
    expect(mockSaveChatSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: "chat-tail-only",
        summaryUpToMessageId: "assistant-huge",
        metadata: expect.not.objectContaining({
          retainedTail: expect.anything(),
        }),
      }),
    );
  });

  it("should use agent prompt when mode is agent", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Agent summary",
    });

    const result = await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "agent",
      mockWriter,
      null,
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.needsSummarization).toBe(true);
    const callArgs = mockGenerateText.mock.calls[0][0];
    const messages = callArgs.messages as Array<{
      role: string;
      content: string;
    }>;
    const lastMessage = messages[messages.length - 1];
    const lastContent =
      typeof lastMessage.content === "string"
        ? lastMessage.content
        : (lastMessage.content as Array<{ text: string }>)
            .map((p: { text: string }) => p.text)
            .join("");
    expect(lastContent).toContain("security agent");
  });

  it("should compact huge tool outputs before sending modelMessages to the summarizer", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Summary",
    });

    const rawToolOutput = Array.from(
      { length: 12_000 },
      (_, i) => `unique-tool-line-${i}: ${"x".repeat(32)}`,
    ).join("\n");
    const modelMessages = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "tc-huge",
            toolName: "run_terminal_cmd",
            input: { command: "cat huge.log" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc-huge",
            toolName: "run_terminal_cmd",
            output: {
              type: "text",
              value: rawToolOutput,
            },
          },
        ],
      },
    ] as unknown as ModelMessage[];

    const callMessages = compactModelMessagesForSummarization(
      modelMessages,
    ) as Array<{
      role: string;
      content: Array<{
        type: string;
        output?: { type: string; value: string };
      }>;
    }>;
    const toolMessage = callMessages.find((message) => message.role === "tool");
    const output = toolMessage?.content[0]?.output;

    expect(output).toEqual({
      type: "text",
      value: expect.stringContaining("run_terminal_cmd output preview"),
    });
    expect(output?.value.length).toBeLessThan(rawToolOutput.length);
    expect(output?.value).not.toContain("unique-tool-line-6000");
    expect(JSON.stringify(callMessages)).not.toContain(rawToolOutput);
  });

  it("should strip media-ish payloads from summarization modelMessages", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Summary",
    });

    const dataUri = `data:image/png;base64,${"a".repeat(10_000)}`;
    const rawSnapshot = `dom-node-${"b".repeat(10_000)}`;
    const modelMessages = [
      {
        role: "user",
        content: [
          {
            type: "file",
            mediaType: "image/png",
            filename: "upload.png",
            data: dataUri,
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "tc-media",
            toolName: "open_url",
            input: { url: "https://example.test" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc-media",
            toolName: "open_url",
            output: {
              type: "json",
              value: {
                screenshot: {
                  mime: "image/png",
                  filename: "page.png",
                  url: dataUri,
                },
                rawSnapshot,
                title: "Example page",
              },
            },
          },
        ],
      },
    ] as unknown as ModelMessage[];

    const serializedMessages = JSON.stringify(
      compactModelMessagesForSummarization(modelMessages),
    );

    expect(serializedMessages).toContain("[Attached image/png: page.png]");
    expect(serializedMessages).toContain("[Attached image/png: upload.png]");
    expect(serializedMessages).toContain("[rawSnapshot omitted for summary]");
    expect(serializedMessages).toContain("media payloads omitted");
    expect(serializedMessages).not.toContain(dataUri);
    expect(serializedMessages).not.toContain(rawSnapshot);
  });

  it("should convert native image and binary file parts to text placeholders", () => {
    const messages = [
      {
        role: "user",
        content: [
          {
            type: "image",
            mediaType: "image/png",
            image: new Uint8Array([1, 2, 3, 4]),
          },
          {
            type: "file",
            mediaType: "application/pdf",
            filename: "report.pdf",
            data: new Uint8Array([5, 6, 7, 8]),
          },
        ],
      },
    ] as unknown as ModelMessage[];

    const compacted = compactModelMessagesForSummarization(messages);

    expect(compacted[0].content).toEqual([
      { type: "text", text: "[Attached image/png: file]" },
      { type: "text", text: "[Attached application/pdf: report.pdf]" },
    ]);
    expect(JSON.stringify(compacted)).not.toContain('"0":1');
  });

  it("should bound total summarization modelMessages input", () => {
    const hugeText = `keep-start ${"huge-text ".repeat(20_000)} keep-end`;
    const messages = [
      {
        role: "user",
        content: hugeText,
      },
    ] as unknown as ModelMessage[];

    const bounded = boundModelMessagesForSummarization(messages, {
      maxInputTokens: 512,
    });
    const serializedMessages = JSON.stringify(bounded);

    expect(estimateSummaryInputTokens(bounded)).toBeLessThanOrEqual(512);
    expect(serializedMessages).toContain("Summary input shortened");
    expect(serializedMessages).not.toContain(hugeText);
  });

  it("should persist summary when chatId is provided", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Summary",
    });

    await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-123",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(mockSaveChatSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: "chat-123",
        summaryText: expect.stringContaining("Summary"),
        summaryUpToMessageId: "msg-3",
        metadata: expect.objectContaining({
          reason: "token_threshold",
          promptVersion: SUMMARY_PROMPT_VERSION,
          model: "model-glm-5.3-flash",
          status: "completed",
          retainedTail: expect.objectContaining({
            start_message_id: "msg-4",
            start_part_index: 0,
            strategy: "token_budgeted_tail_v1",
          }),
        }),
      }),
    );
    const saveSummaryCall =
      mockSaveChatSummary.mock.calls[mockSaveChatSummary.mock.calls.length - 1];
    const persistedMetadata = saveSummaryCall?.[0].metadata as
      Record<string, unknown> | undefined;
    expect(persistedMetadata?.inputTokens).toBeUndefined();
    expect(persistedMetadata?.outputTokens).toBeUndefined();
    expect(persistedMetadata?.cacheReadTokens).toBeUndefined();
    expect(persistedMetadata?.cacheWriteTokens).toBeUndefined();
    expect(persistedMetadata?.cost).toBeUndefined();
    expect(persistedMetadata?.estimatedCompactedInputTokens).toBeUndefined();
  });

  describe("permanent compaction fallback chain", () => {
    const start = (extra: Record<string, unknown> = {}) =>
      checkAndSummarizeIfNeeded({
        uiMessages: fourMessagesAboveThreshold,
        subscription: "pro",
        languageModel: mockLanguageModel,
        mode: "agent",
        writer: mockWriter,
        chatId: "chat-startup-compaction",
        providerOptions: { openrouter: { user: "user-test" } },
        startupCompaction: {},
        ...extra,
      });

    it("recovers a timed-out primary with the same source and records real exposure", async () => {
      mockGenerateText
        .mockRejectedValueOnce(
          Object.assign(new Error("deadline"), { name: "TimeoutError" }),
        )
        .mockResolvedValueOnce({
          text: "Complete recovered summary",
          finishReason: "stop",
        });
      const onAttempt = jest.fn();
      const result = await start({
        startupCompaction: { onAttempt },
      });
      expect(result.needsSummarization).toBe(true);
      expect(mockGenerateText).toHaveBeenCalledTimes(2);
      const [primary, fallback] = mockGenerateText.mock.calls.map(
        (call) => call[0] as any,
      );
      expect(primary).toMatchObject({
        maxRetries: 0,
        model: { modelId: "model-glm-5.3-flash" },
      });
      expect(primary.timeout).toBeUndefined();
      expect(fallback).toMatchObject({
        model: { modelId: "model-deepseek-v4-flash-vision-pro" },
        maxRetries: 0,
        providerOptions: {
          openrouter: {
            user: "user-test",
            reasoning: { enabled: true, effort: "low" },
            provider: { sort: "throughput", data_collection: "deny" },
          },
        },
      });
      expect(fallback.timeout).toBeUndefined();
      expect(fallback.messages).toEqual(primary.messages);
      expect(onAttempt.mock.calls).toEqual([
        [
          {
            variant: "glm53_flash_deepseek_v41_glm53_v1",
            fallbackUsed: false,
          },
        ],
        [
          {
            variant: "glm53_flash_deepseek_v41_glm53_v1",
            fallbackUsed: true,
          },
        ],
      ]);
      expect(mockSaveChatSummary).toHaveBeenCalledWith(
        expect.objectContaining({
          summaryText: expect.stringContaining("Complete recovered summary"),
          metadata: expect.objectContaining({
            model: "model-deepseek-v4-flash-vision-pro",
          }),
        }),
      );
    });

    it.each([429, 503])(
      "recovers upstream status %s without retrying GLM",
      async (statusCode) => {
        mockGenerateText
          .mockRejectedValueOnce(
            Object.assign(new Error("upstream"), { statusCode }),
          )
          .mockResolvedValueOnce({ text: "Recovered", finishReason: "stop" });
        expect((await start()).needsSummarization).toBe(true);
        expect(mockGenerateText).toHaveBeenCalledTimes(2);
      },
    );

    it("uses GLM 5.3 after recoverable failures from both faster models", async () => {
      mockGenerateText
        .mockRejectedValueOnce(
          Object.assign(new Error("primary unavailable"), { statusCode: 503 }),
        )
        .mockRejectedValueOnce(
          Object.assign(new Error("secondary unavailable"), {
            statusCode: 429,
          }),
        )
        .mockResolvedValueOnce({
          text: "GLM 5.3 summary",
          finishReason: "stop",
        });

      expect((await start()).needsSummarization).toBe(true);
      expect(
        mockGenerateText.mock.calls.map(
          (call) => (call[0] as any).model.modelId,
        ),
      ).toEqual([
        "model-glm-5.3-flash",
        "model-deepseek-v4-flash-vision-pro",
        "model-glm-5.3",
      ]);
    });

    it.each([
      { text: "", finishReason: "stop" },
      { text: "Partial summary", finishReason: "length" },
      { text: "Filtered", finishReason: "content-filter" },
    ])("does not persist an unusable primary: %j", async (primary) => {
      mockGenerateText.mockResolvedValueOnce(primary).mockResolvedValueOnce({
        text: "Complete summary",
        finishReason: "stop",
      });
      await start();
      expect(mockSaveChatSummary).toHaveBeenCalledTimes(1);
      expect(mockSaveChatSummary).toHaveBeenCalledWith(
        expect.objectContaining({
          summaryText: expect.stringContaining("Complete summary"),
        }),
      );
    });

    it("leaves original messages intact if all summaries are unusable", async () => {
      mockGenerateText.mockResolvedValue({
        text: "Partial",
        finishReason: "length",
      });
      const result = await start();
      expect(result.needsSummarization).toBe(false);
      expect(result.summarizedMessages).toEqual(fourMessagesAboveThreshold);
      expect(mockGenerateText).toHaveBeenCalledTimes(3);
      expect(mockSaveChatSummary).not.toHaveBeenCalled();
    });

    it("does not fall back after a user cancellation", async () => {
      const controller = new AbortController();
      mockGenerateText.mockImplementationOnce(async () => {
        controller.abort();
        throw Object.assign(new Error("canceled"), { name: "AbortError" });
      });
      await expect(start({ abortSignal: controller.signal })).rejects.toThrow(
        "canceled",
      );
      expect(mockGenerateText).toHaveBeenCalledTimes(1);
      expect(mockSaveChatSummary).not.toHaveBeenCalled();
    });

    it.each(["primary", "fallback"])(
      "does not persist a late %s result after Stop",
      async (attempt) => {
        const controller = new AbortController();
        if (attempt === "fallback") {
          mockGenerateText.mockRejectedValueOnce(
            Object.assign(new Error("upstream"), { statusCode: 429 }),
          );
        }
        mockGenerateText.mockImplementationOnce(async () => {
          controller.abort();
          return { text: "Late complete summary", finishReason: "stop" };
        });
        await expect(
          start({ abortSignal: controller.signal }),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(mockGenerateText).toHaveBeenCalledTimes(
          attempt === "primary" ? 1 : 2,
        );
        expect(mockSaveChatSummary).not.toHaveBeenCalled();
        expect(mockWriter.write).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "data-summarization",
            data: expect.objectContaining({ status: "completed" }),
          }),
        );
      },
    );

    it("does not retry permanent authorization errors", async () => {
      mockGenerateText.mockRejectedValueOnce(
        Object.assign(new Error("unauthorized"), { statusCode: 401 }),
      );
      expect((await start()).needsSummarization).toBe(false);
      expect(mockGenerateText).toHaveBeenCalledTimes(1);
    });

    it("does not record attempts for requests that do not need compaction", async () => {
      const onAttempt = jest.fn();
      await start({
        uiMessages: fourMessages,
        startupCompaction: { onAttempt },
      });
      expect(onAttempt).not.toHaveBeenCalled();
      expect(mockGenerateText).not.toHaveBeenCalled();
    });

    it("keeps Ask outside the startup route", async () => {
      mockGenerateText.mockResolvedValue({
        finishReason: "stop",
        text: "Ask summary",
      });
      await start({ mode: "ask" });
      expect(
        (mockGenerateText.mock.calls[0][0] as any).timeout,
      ).toBeUndefined();
      expect(
        (mockGenerateText.mock.calls[0][0] as any).maxRetries,
      ).toBeUndefined();
    });
  });

  it("uses GLM 5.3 Flash instead of the selected model for compaction", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Summary",
    });

    await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "pro",
      mockLanguageModel,
      "agent",
      mockWriter,
      "chat-fast-compaction",
    );

    expect(mockProviderLanguageModel).toHaveBeenCalledWith(
      "model-glm-5.3-flash",
    );
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        model: expect.objectContaining({ modelId: "model-glm-5.3-flash" }),
        providerOptions: {
          openrouter: {
            reasoning: { enabled: true, effort: "low" },
          },
        },
      }),
    );
  });

  it.each([
    [undefined, "/home/user/agent-transcripts/"],
    [
      "/Users/test/My Project",
      "/Users/test/My Project/.hackerai/agent-transcripts/",
    ],
    [
      "C:\\Users\\test\\My Project",
      "C:/Users/test/My Project/.hackerai/agent-transcripts/",
    ],
  ])(
    "saves the background transcript within the sandbox boundary %s",
    async (project, expectedDirectory) => {
      mockGenerateText.mockResolvedValue({
        finishReason: "stop",
        text: "Fast summary",
        usage: { inputTokens: 10, outputTokens: 2 },
      });
      let finishWrite!: () => void;
      const writePending = new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
      const sandbox = {
        ...(project
          ? {
              sandboxKind: "centrifugo",
              getWorkingDirectory: () => project,
              supportsNativeFileRelay: () => true,
              isWindows: () => project.startsWith("C:"),
            }
          : {}),
        commands: {
          run: jest.fn<() => Promise<any>>().mockResolvedValue({
            stdout: "",
            stderr: "",
            exitCode: 0,
          }),
        },
        files: {
          write: jest.fn<() => Promise<void>>().mockReturnValue(writePending),
        },
      };
      const backgroundWork: Promise<void>[] = [];
      const phaseDurations: Array<[string, number]> = [];

      const result = await checkAndSummarizeIfNeeded({
        uiMessages: fourMessagesAboveThreshold,
        subscription: "pro",
        languageModel: mockLanguageModel,
        mode: "agent",
        writer: mockWriter,
        chatId: "chat-background-transcript",
        ensureSandbox: async () => sandbox as any,
        onPhaseDuration: (phase, durationMs) =>
          phaseDurations.push([phase, durationMs]),
        registerBackgroundWork: (work) => backgroundWork.push(work),
      });

      expect(result.summaryText).toContain("Fast summary");
      expect(sandbox.files.write).toHaveBeenCalledTimes(1);
      expect(mockAttachChatSummaryTranscript).not.toHaveBeenCalled();
      expect(backgroundWork).toHaveLength(1);
      expect(phaseDurations.map(([phase]) => phase)).toContain(
        "summary_generation",
      );

      finishWrite();
      await Promise.all(backgroundWork);

      expect(mockAttachChatSummaryTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: "chat-background-transcript",
          summaryUpToMessageId: "msg-3",
          transcriptPath: expect.stringContaining(expectedDirectory),
          summaryText: expect.stringContaining("Transcript location:"),
        }),
      );
      expect(
        (mockAttachChatSummaryTranscript.mock.calls[0][0] as any).summaryText,
      ).toContain("<preserved_user_message>");
      expect(phaseDurations.map(([phase]) => phase)).toContain(
        "transcript_saving",
      );
      if (project) expect(sandbox.commands.run).not.toHaveBeenCalled();
    },
  );

  describe("Desktop transcript retry after a failed chunked write", () => {
    const transcriptDirectory =
      "/Users/test/My Project/.hackerai/agent-transcripts/";
    const chunkPublishFailure = () =>
      new IncompleteFileWriteError(1, 3, "write", {
        cause: new Error("Failed to publish desktop file request: timeout"),
      });

    /** Desktop project files in memory; native file_remove errors when missing. */
    const createDesktopSandbox = (disk: Map<string, string>) => ({
      sandboxKind: "centrifugo",
      getWorkingDirectory: () => "/Users/test/My Project",
      supportsNativeFileRelay: () => true,
      isWindows: () => false,
      commands: { run: jest.fn<() => Promise<any>>() },
      files: {
        write: jest.fn(async (path: string, content: ArrayBuffer) => {
          disk.set(path, new TextDecoder().decode(content));
        }),
        remove: jest.fn(async (path: string) => {
          if (!disk.delete(path)) {
            throw new Error("Remove error: No such file or directory");
          }
        }),
        stat: jest.fn(async (path: string) => ({
          type: "file_stat_result" as const,
          requestId: "stat",
          path,
          kind: (disk.has(path) ? "file" : "missing") as
            "file" | "missing" | "not_file",
        })),
      },
    });

    const summarizeWithDesktopTranscript = async (
      sandbox: ReturnType<typeof createDesktopSandbox>,
    ) => {
      const backgroundWork: Promise<void>[] = [];
      const result = await checkAndSummarizeIfNeeded({
        uiMessages: fourMessagesAboveThreshold,
        subscription: "pro",
        languageModel: mockLanguageModel,
        mode: "agent",
        writer: mockWriter,
        chatId: "chat-desktop-transcript-retry",
        ensureSandbox: async () => sandbox as any,
        registerBackgroundWork: (work) => backgroundWork.push(work),
      });
      const settled = Promise.all(backgroundWork);
      // Past the fixed retry delay, so an unwanted retry would also run.
      await jest.advanceTimersByTimeAsync(2_000);
      await settled;
      return result;
    };

    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask"] });
      mockGenerateText.mockResolvedValue({
        finishReason: "stop",
        text: "Fast summary",
        usage: { inputTokens: 10, outputTokens: 2 },
      });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it.each([
      ["removes the partial file", true],
      ["confirms no file was created", false],
    ])(
      "%s before retrying and points only at the finished transcript",
      async (_case, leavesPartialFile) => {
        const disk = new Map<string, string>();
        const sandbox = createDesktopSandbox(disk);
        sandbox.files.write.mockImplementationOnce(async (path, content) => {
          if (leavesPartialFile) {
            disk.set(path, new TextDecoder().decode(content).slice(0, 12));
          }
          throw chunkPublishFailure();
        });

        const result = await summarizeWithDesktopTranscript(sandbox);

        expect(result.summaryText).toContain("Fast summary");
        const [failedPath, retriedPath] = sandbox.files.write.mock.calls.map(
          ([path]) => path,
        );
        expect(retriedPath).not.toBe(failedPath);
        expect([...disk.keys()]).toEqual([retriedPath]);
        expect(retriedPath.startsWith(transcriptDirectory)).toBe(true);
        expect(JSON.parse(disk.get(retriedPath)!)).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: "msg-1" })]),
        );
        expect(mockAttachChatSummaryTranscript).toHaveBeenCalledTimes(1);
        expect(mockAttachChatSummaryTranscript).toHaveBeenCalledWith(
          expect.objectContaining({
            transcriptPath: retriedPath,
            summaryText: expect.stringContaining(retriedPath),
          }),
        );
      },
    );

    it("removes the final incomplete file when every write attempt fails", async () => {
      const disk = new Map<string, string>();
      const sandbox = createDesktopSandbox(disk);
      sandbox.files.write.mockImplementation(async (path) => {
        disk.set(path, "[\n  {");
        throw chunkPublishFailure();
      });

      const result = await summarizeWithDesktopTranscript(sandbox);

      expect(sandbox.files.write).toHaveBeenCalledTimes(3);
      expect(disk.size).toBe(0);
      expect(result.summaryText).toContain("Fast summary");
      expect(mockAttachChatSummaryTranscript).not.toHaveBeenCalled();
    });

    it("leaves a non-file at the failed path alone", async () => {
      const sandbox = createDesktopSandbox(new Map());
      sandbox.files.write.mockRejectedValueOnce(chunkPublishFailure());
      sandbox.files.stat.mockImplementation(async (path) => ({
        type: "file_stat_result",
        requestId: "stat",
        path,
        kind: "not_file",
      }));

      await summarizeWithDesktopTranscript(sandbox);

      expect(sandbox.files.remove).not.toHaveBeenCalled();
      expect(sandbox.files.write).toHaveBeenCalledTimes(1);
      expect(mockAttachChatSummaryTranscript).not.toHaveBeenCalled();
    });

    it.each([
      ["the partial file remains", () => undefined],
      [
        "absence cannot be checked",
        () => {
          throw new Error(
            "Desktop file bridge transport failed (native_ipc, timeout)",
          );
        },
      ],
    ])(
      "stops retrying without a transcript pointer when %s",
      async (_case, statFailure) => {
        const disk = new Map<string, string>();
        const sandbox = createDesktopSandbox(disk);
        sandbox.files.write.mockImplementationOnce(async (path) => {
          disk.set(path, "[\n  {");
          throw chunkPublishFailure();
        });
        sandbox.files.remove.mockRejectedValue(
          new Error("Remove error: Permission denied"),
        );
        const stat = sandbox.files.stat.getMockImplementation()!;
        sandbox.files.stat.mockImplementation(async (path) => {
          statFailure();
          return stat(path);
        });

        const result = await summarizeWithDesktopTranscript(sandbox);

        expect(sandbox.files.write).toHaveBeenCalledTimes(1);
        expect(mockAttachChatSummaryTranscript).not.toHaveBeenCalled();
        expect(result.summaryText).toContain("Fast summary");
        expect(result.summaryText).not.toContain("Transcript location:");
        expect(mockSaveChatSummary).toHaveBeenCalledWith(
          expect.objectContaining({
            summaryText: expect.stringContaining("Fast summary"),
          }),
        );
      },
    );
  });

  it("should skip database persistence when chatId is absent", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Summary",
    });

    await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      null,
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(mockSaveChatSummary).not.toHaveBeenCalled();
  });

  it.each(["completed", "failed", "retry"])(
    "keeps the summary outcome when the %s status writer disconnects",
    async (phase) => {
      (mockWriter.write as jest.Mock).mockImplementation((chunk: any) => {
        if (
          chunk.data?.status === phase ||
          (phase === "retry" && chunk.data?.message === "Retrying preparation…")
        ) {
          throw new Error("writer disconnected");
        }
      });
      if (phase === "failed") {
        mockGenerateText.mockRejectedValue(new Error("provider failed"));
      } else {
        if (phase === "retry") {
          mockGenerateText.mockRejectedValueOnce(
            Object.assign(
              new Error("JSON parsing failed: Unexpected end of JSON input"),
              { statusCode: 200, responseBody: "" },
            ),
          );
        }
        mockGenerateText.mockResolvedValue({
          finishReason: "stop",
          text: "Retained summary",
          usage: { inputTokens: 10, outputTokens: 3 },
        });
      }
      const result = await checkAndSummarizeForTest(
        fourMessagesAboveThreshold,
        "free",
        mockLanguageModel,
        "ask",
        mockWriter,
        "chat-disconnected",
        {},
        [],
        undefined,
        undefined,
        0,
        0,
        "test-system-prompt",
      );
      expect(result.needsSummarization).toBe(phase !== "failed");
      if (phase !== "failed") {
        expect(result.summaryText).toContain("Retained summary");
        expect(mockSaveChatSummary).toHaveBeenCalledTimes(1);
      } else {
        expect(mockSaveChatSummary).not.toHaveBeenCalled();
      }
      expect(mockGenerateText).toHaveBeenCalledTimes(phase === "retry" ? 2 : 1);
    },
  );

  it("should report failure instead of completion when AI fails", async () => {
    mockGenerateText.mockRejectedValue(new Error("API error"));

    const result = await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      null,
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.needsSummarization).toBe(false);
    expect(result.summaryText).toBeNull();
    expect(mockGenerateText).toHaveBeenCalledTimes(1);

    const writeCalls = (mockWriter.write as jest.Mock).mock.calls;
    const completedWrite = writeCalls.find(
      (call) =>
        call[0]?.type === "data-summarization" &&
        call[0]?.data?.status === "completed",
    );
    expect(completedWrite).toBeUndefined();
    expect(writeCalls.some(([chunk]) => chunk.data?.status === "failed")).toBe(
      true,
    );
    expect(mockSaveChatSummary).not.toHaveBeenCalled();
  });

  it("retries malformed provider JSON with low reasoning on the fallback summarization model", async () => {
    const malformedJsonError = Object.assign(
      new Error("Invalid JSON response"),
      {
        statusCode: 200,
        responseBody: "\n         \n\n",
        responseHeaders: {
          "x-generation-id": "gen-primary",
        },
      },
    );
    mockGenerateText
      .mockRejectedValueOnce(malformedJsonError)
      .mockResolvedValueOnce({
        finishReason: "stop",
        text: "Fallback summary",
        usage: { inputTokens: 10, outputTokens: 3 },
      });

    const result = await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-retry",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
      {
        runCommand: {
          description: "run a command",
          inputSchema: {} as any,
          execute: jest.fn(),
        },
      } as unknown as ToolSet,
      {
        openrouter: {
          user: "user_123",
          reasoning: { enabled: false },
          models: ["x-ai/grok-4.6", "deepseek/deepseek-v4.1-flash-1017"],
        },
      },
    );

    expect(result.needsSummarization).toBe(true);
    expect(result.summaryText).toContain("Fallback summary");
    expect(mockGenerateText).toHaveBeenCalledTimes(2);
    expect(mockProviderLanguageModel).toHaveBeenCalledWith(
      "fallback-ask-model",
    );

    const retryCall = mockGenerateText.mock.calls[1][0];
    expect(retryCall.model).toMatchObject({ modelId: "fallback-ask-model" });
    expect(retryCall.tools).toBeUndefined();
    expect(retryCall.providerOptions).toEqual({
      openrouter: {
        user: "user_123",
        reasoning: { enabled: true, effort: "low" },
        models: ["deepseek/deepseek-v4.1-flash-1017"],
      },
    });

    const retryLogCall = (console.warn as jest.Mock).mock.calls.find((call) =>
      String(call[0]).includes('"event":"chat_context_compaction_retrying"'),
    );
    expect(retryLogCall).toBeTruthy();

    const retryLog = JSON.parse(String(retryLogCall?.[0]));
    expect(retryLog).toMatchObject({
      level: "warn",
      event: "chat_context_compaction_retrying",
      service: "chat-handler",
      chat_id: "chat-retry",
      mode: "ask",
      subscription: "free",
      summarization_attempt: "primary",
      retry_model_name: "fallback-ask-model",
      retry_without_tools: true,
      provider_status_code: 200,
      openrouter_generation_id: "gen-primary",
      response_body_empty: true,
    });

    expect(mockSaveChatSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: "chat-retry",
        metadata: expect.objectContaining({
          model: "fallback-ask-model",
        }),
      }),
    );
  });

  it("retries malformed provider JSON nested in retry wrapper errors", async () => {
    const malformedJsonError = Object.assign(
      new Error("JSON parsing failed: Unexpected end of JSON input"),
      {
        statusCode: 200,
        responseBody: "   \n\n",
      },
    );
    const retryWrapperError = Object.assign(
      new Error("AI retry attempts exhausted"),
      {
        errors: [malformedJsonError],
      },
    );
    mockGenerateText
      .mockRejectedValueOnce(retryWrapperError)
      .mockResolvedValueOnce({
        finishReason: "stop",
        text: "Nested fallback summary",
        usage: { inputTokens: 10, outputTokens: 3 },
      });

    const result = await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-nested-retry",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.needsSummarization).toBe(true);
    expect(result.summaryText).toContain("Nested fallback summary");
    expect(mockGenerateText).toHaveBeenCalledTimes(2);
    expect(mockProviderLanguageModel).toHaveBeenCalledWith(
      "fallback-ask-model",
    );
  });

  it("logs structured compaction failure when malformed JSON retry also fails", async () => {
    const malformedJsonError = Object.assign(
      new Error("Invalid JSON response"),
      {
        statusCode: 200,
        responseBody: "\n\n",
      },
    );
    mockGenerateText
      .mockRejectedValueOnce(malformedJsonError)
      .mockRejectedValueOnce(new Error("Fallback provider unavailable"));

    const result = await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-retry-failed",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.summarizationAttempted).toBe(true);
    expect(result.needsSummarization).toBe(false);
    expect(mockGenerateText).toHaveBeenCalledTimes(2);

    const failedLogCall = (console.error as jest.Mock).mock.calls.find((call) =>
      String(call[0]).includes('"event":"chat_context_compaction_failed"'),
    );
    expect(failedLogCall).toBeTruthy();

    const failedLog = JSON.parse(String(failedLogCall?.[0]));
    expect(failedLog).toMatchObject({
      level: "error",
      event: "chat_context_compaction_failed",
      service: "chat-handler",
      chat_id: "chat-retry-failed",
      mode: "ask",
      subscription: "free",
      summarization_attempt: "fallback",
      model_id: "fallback-ask-model",
      fallback_result: "no_summarization",
      error_message: "Fallback provider unavailable",
    });
  });

  it("should write summarization completed even when database save fails", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Summary",
    });
    mockSaveChatSummary.mockRejectedValue(new Error("DB error"));

    const result = await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-123",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.needsSummarization).toBe(true);
    expect(result.summaryText).toContain("Summary");

    const writeCalls = (mockWriter.write as jest.Mock).mock.calls;
    const completedWrite = writeCalls.find(
      (call) =>
        call[0]?.type === "data-summarization" &&
        call[0]?.data?.status === "completed",
    );
    expect(completedWrite).toBeDefined();
  });

  it("should include todo list in summary message when todos exist", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Test summary content",
    });

    const todos: Todo[] = [
      { id: "1", content: "Run nmap scan on target", status: "in_progress" },
      { id: "2", content: "Test for SQL injection", status: "pending" },
      { id: "3", content: "Enumerate subdomains", status: "completed" },
    ];

    const result = await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      null,
      {},
      todos,
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.needsSummarization).toBe(true);

    const summaryMessageText = result.summarizedMessages[0].parts[0];
    expect(summaryMessageText).toEqual({
      type: "text",
      text: expect.stringContaining("<context_summary>"),
    });
    expect(summaryMessageText).toEqual({
      type: "text",
      text: expect.stringContaining("<current_todos>"),
    });
    expect(summaryMessageText).toEqual({
      type: "text",
      text: expect.stringContaining(
        '"id":"1","status":"in_progress","content":"Run nmap scan on target"',
      ),
    });
    expect(summaryMessageText).toEqual({
      type: "text",
      text: expect.stringContaining(
        '"id":"2","status":"pending","content":"Test for SQL injection"',
      ),
    });
    expect(summaryMessageText).toEqual({
      type: "text",
      text: expect.stringContaining(
        '"id":"3","status":"completed","content":"Enumerate subdomains"',
      ),
    });
  });

  it("should bound todo content in summary messages", () => {
    const todos: Todo[] = Array.from(
      { length: SUMMARY_TODO_MAX_ITEMS + 25 },
      (_, index) => ({
        id: `todo-${index}`,
        content: `todo-${index} ${"large todo content ".repeat(1000)}`,
        status: "pending",
      }),
    );

    const summaryMessage = buildSummaryMessage("Bounded summary", todos);
    const summaryText = summaryMessage.parts[0];

    expect(summaryText).toEqual({
      type: "text",
      text: expect.stringContaining("<current_todos>"),
    });
    expect(summaryText).toEqual({
      type: "text",
      text: expect.stringContaining('"omitted":'),
    });

    if (summaryText.type !== "text") {
      throw new Error("Expected summary message to contain text");
    }

    expect(summaryText.text).not.toContain("todo-124");
    expect(safeCountTokens(summaryText.text)).toBeLessThanOrEqual(
      SUMMARY_TODO_BLOCK_MAX_TOKENS + 32,
    );
  });

  it("should abort summarization and not write completed when signal is aborted", async () => {
    const abortController = new AbortController();
    const abortError = new DOMException(
      "The operation was aborted",
      "AbortError",
    );
    mockGenerateText.mockImplementation(async () => {
      abortController.abort();
      throw abortError;
    });

    await expect(
      checkAndSummarizeForTest(
        fourMessagesAboveThreshold,
        "free",
        mockLanguageModel,
        "ask",
        mockWriter,
        "chat-123",
        {},
        [],
        abortController.signal,
        undefined,
        0,
        0,
        "test-system-prompt",
      ),
    ).rejects.toThrow(abortError);

    const writeCalls = (mockWriter.write as jest.Mock).mock.calls;
    const startedWrite = writeCalls.find(
      (call) =>
        call[0]?.type === "data-summarization" &&
        call[0]?.data?.status === "started",
    );
    const completedWrite = writeCalls.find(
      (call) =>
        call[0]?.type === "data-summarization" &&
        call[0]?.data?.status === "completed",
    );
    expect(startedWrite).toBeDefined();
    expect(mockSaveChatSummary).not.toHaveBeenCalled();
    expect(completedWrite).toBeUndefined();
  });

  it("should pass abortSignal to generateText", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Summary",
    });

    const abortController = new AbortController();

    await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      null,
      {},
      [],
      abortController.signal,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        abortSignal: abortController.signal,
      }),
    );
  });

  it("should not include todo block in summary when todos are empty", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Test summary content",
    });

    const result = await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      null,
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.needsSummarization).toBe(true);

    const summaryMessageText = (
      result.summarizedMessages[0].parts[0] as { type: string; text: string }
    ).text;
    expect(summaryMessageText).toContain("<context_summary>");
    expect(summaryMessageText).toContain('"total":0,"omitted":0');
  });

  it("should use real message ID as cutoff when input starts with summary message", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Updated summary",
    });

    const summaryMsg: UIMessage = {
      id: "synthetic-uuid-not-in-db",
      role: "user",
      parts: [
        {
          type: "text",
          text: "<context_summary>\nOld summary text\n</context_summary>",
        },
      ],
    };

    const realMessages = [
      createMessageWithTokens("real-1", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("real-2", "assistant", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("real-3", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("real-4", "assistant", TOKENS_PER_ABOVE_MSG),
    ];

    const result = await checkAndSummarizeForTest(
      [summaryMsg, ...realMessages],
      "free",
      mockLanguageModel,
      "agent",
      mockWriter,
      "chat-123",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.needsSummarization).toBe(true);
    expect(result.cutoffMessageId).toBe("real-3");
    expect(result.cutoffMessageId).not.toBe("synthetic-uuid-not-in-db");
  });

  it("should skip re-summarization when only summary + 2 real messages", async () => {
    const summaryMsg: UIMessage = {
      id: "synthetic-uuid",
      role: "user",
      parts: [
        {
          type: "text",
          text: "<context_summary>\nSome summary\n</context_summary>",
        },
      ],
    };

    const realMessages = [
      createMessage("real-1", "user"),
      createMessage("real-2", "assistant"),
    ];

    const input = [summaryMsg, ...realMessages];
    const result = await checkAndSummarizeForTest(
      input,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-123",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    // Only 2 real messages = not enough to split (MESSAGES_TO_KEEP_UNSUMMARIZED = 2)
    expect(result.needsSummarization).toBe(false);
    expect(result.summarizedMessages).toBe(input);
    expect(mockGenerateText).not.toHaveBeenCalled();
  });

  it("should pass existing summary text for incremental summarization", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "Merged summary",
    });

    const summaryMsg: UIMessage = {
      id: "synthetic-uuid",
      role: "user",
      parts: [
        {
          type: "text",
          text: "<context_summary>\nPrevious summary content\n</context_summary>",
        },
      ],
    };

    const realMessages = [
      createMessageWithTokens("real-1", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("real-2", "assistant", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("real-3", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("real-4", "assistant", TOKENS_PER_ABOVE_MSG),
    ];

    await checkAndSummarizeForTest(
      [summaryMsg, ...realMessages],
      "free",
      mockLanguageModel,
      "agent",
      mockWriter,
      "chat-123",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    const callArgs = mockGenerateText.mock.calls[0][0];
    // System should be the chat system prompt, not the summarization prompt
    expect(callArgs.system).toBe("test-system-prompt");
    // The last message should contain incremental instructions
    const messages = callArgs.messages as Array<{
      role: string;
      content: string | Array<{ text: string }>;
    }>;
    const lastMessage = messages[messages.length - 1];
    const lastContent =
      typeof lastMessage.content === "string"
        ? lastMessage.content
        : (lastMessage.content as Array<{ text: string }>)
            .map((p: { text: string }) => p.text)
            .join("");
    expect(lastContent).toContain("INCREMENTAL summarization");
    // The summary message should be in the messages (not stripped)
    const hasContextSummary = messages.some((m) => {
      const text =
        typeof m.content === "string"
          ? m.content
          : (m.content as Array<{ text: string }>)
              .map((p: { text: string }) => p.text)
              .join("");
      return text.includes("<context_summary>");
    });
    expect(hasContextSummary).toBe(true);
  });

  it("should produce 2 summaries when threshold is triggered twice", async () => {
    mockGenerateText.mockResolvedValueOnce({
      finishReason: "stop",
      text: "First summary",
    });
    mockGenerateText.mockResolvedValueOnce({
      finishReason: "stop",
      text: "Second summary",
    });

    const result1 = await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-123",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result1.needsSummarization).toBe(true);
    expect(result1.cutoffMessageId).toBe("msg-3");

    const newMessages = [
      createMessageWithTokens("msg-5", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-6", "assistant", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-7", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-8", "assistant", TOKENS_PER_ABOVE_MSG),
    ];

    const secondInput = [...result1.summarizedMessages, ...newMessages];

    const result2 = await checkAndSummarizeForTest(
      secondInput,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-123",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result2.needsSummarization).toBe(true);
    expect(mockSaveChatSummary).toHaveBeenCalledTimes(2);
    expect(mockSaveChatSummary).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ summaryUpToMessageId: "msg-3" }),
    );
    expect(mockSaveChatSummary).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        summaryUpToMessageId: "msg-7",
      }),
    );

    const secondCallArgs = mockGenerateText.mock.calls[1][0];
    // System should be the chat system prompt, not the summarization prompt
    expect(secondCallArgs.system).toBe("test-system-prompt");

    // The summary message should now be in the second call messages (we pass uiMessages which includes it)
    const secondCallMessages = secondCallArgs.messages as Array<{
      role: string;
      content: string | Array<{ type: string; text: string }>;
    }>;
    const hasContextSummary = secondCallMessages.some((m) => {
      const text =
        typeof m.content === "string"
          ? m.content
          : m.content.map((p) => p.text).join("");
      return text.includes("<context_summary>");
    });
    expect(hasContextSummary).toBe(true);

    // The last message of the second call should contain incremental instructions
    const secondLastMessage = secondCallMessages[secondCallMessages.length - 1];
    const secondLastContent =
      typeof secondLastMessage.content === "string"
        ? secondLastMessage.content
        : (secondLastMessage.content as Array<{ text: string }>)
            .map((p: { text: string }) => p.text)
            .join("");
    expect(secondLastContent).toContain("INCREMENTAL summarization");

    // First call: msg-1..msg-3 converted + 1 summarization prompt = 4
    const firstCallMessages = mockGenerateText.mock.calls[0][0].messages;
    expect(firstCallMessages).toHaveLength(4);
    // Second call: 1 summary message + retained msg-4 + msg-5..msg-7 + 1 summarization prompt = 6
    expect(secondCallMessages).toHaveLength(6);

    expect(result2.summarizedMessages).toHaveLength(2);
    expect(isSummaryMessage(result2.summarizedMessages[0])).toBe(true);
    expect(extractSummaryText(result2.summarizedMessages[0])).toContain(
      "Second summary",
    );
    expect(result2.summarizedMessages[1].id).toBe("msg-8");
  });

  it("should pass every message up to the last cutoff through generateText at least once", async () => {
    mockGenerateText.mockResolvedValueOnce({
      finishReason: "stop",
      text: "First summary",
    });
    mockGenerateText.mockResolvedValueOnce({
      finishReason: "stop",
      text: "Second summary",
    });
    mockGenerateText.mockResolvedValueOnce({
      finishReason: "stop",
      text: "Third summary",
    });

    // Round 1: msg-1..msg-4
    const round1Messages = [
      createMessageWithTokens("msg-1", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-2", "assistant", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-3", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-4", "assistant", TOKENS_PER_ABOVE_MSG),
    ];

    const result1 = await checkAndSummarizeForTest(
      round1Messages,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-123",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );
    expect(result1.cutoffMessageId).toBe("msg-3");

    // Round 2: result1 + msg-5..msg-8
    const round2Input = [
      ...result1.summarizedMessages,
      createMessageWithTokens("msg-5", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-6", "assistant", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-7", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-8", "assistant", TOKENS_PER_ABOVE_MSG),
    ];

    const result2 = await checkAndSummarizeForTest(
      round2Input,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-123",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );
    expect(result2.cutoffMessageId).toBe("msg-7");

    // Round 3: result2 + msg-9..msg-12
    const round3Input = [
      ...result2.summarizedMessages,
      createMessageWithTokens("msg-9", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-10", "assistant", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-11", "user", TOKENS_PER_ABOVE_MSG),
      createMessageWithTokens("msg-12", "assistant", TOKENS_PER_ABOVE_MSG),
    ];

    const result3 = await checkAndSummarizeForTest(
      round3Input,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-123",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );
    expect(result3.cutoffMessageId).toBe("msg-11");

    // Collect all message IDs that were passed to generateText across all 3 calls
    const summarizedIds = collectMessageIdsFromGenerateCalls(mockGenerateText);

    // Every message up to the cutoff must have been summarized. The latest
    // retained-tail message remains unsummarized until the next compaction.
    for (let i = 1; i <= 11; i++) {
      expect(summarizedIds).toContain(`msg-${i}`);
    }
    expect(summarizedIds).not.toContain("msg-12");
  });

  it("should handle normal first-time summarization unchanged", async () => {
    mockGenerateText.mockResolvedValue({
      finishReason: "stop",
      text: "First summary",
    });

    const result = await checkAndSummarizeForTest(
      fourMessagesAboveThreshold,
      "free",
      mockLanguageModel,
      "ask",
      mockWriter,
      "chat-123",
      {},
      [],
      undefined,
      undefined,
      0,
      0,
      "test-system-prompt",
    );

    expect(result.needsSummarization).toBe(true);
    expect(result.cutoffMessageId).toBe("msg-3");

    const callArgs = mockGenerateText.mock.calls[0][0];
    // System should be the chat system prompt
    expect(callArgs.system).toBe("test-system-prompt");
    // Messages should NOT contain context_summary (first-time = no summary message)
    const messages = callArgs.messages as Array<{
      role: string;
      content: string | Array<{ text: string }>;
    }>;
    const hasContextSummary = messages.some((m) => {
      const text =
        typeof m.content === "string"
          ? m.content
          : (m.content as Array<{ text: string }>)
              .map((p: { text: string }) => p.text)
              .join("");
      return text.includes("<context_summary>");
    });
    expect(hasContextSummary).toBe(false);
    // Last message should contain summarization prompt but NOT "INCREMENTAL"
    const lastMessage = messages[messages.length - 1];
    const lastContent =
      typeof lastMessage.content === "string"
        ? lastMessage.content
        : (lastMessage.content as Array<{ text: string }>)
            .map((p: { text: string }) => p.text)
            .join("");
    expect(lastContent).not.toContain("INCREMENTAL");
  });
});

describe("isSummaryMessage and extractSummaryText", () => {
  it("should detect summary messages correctly", () => {
    const summaryMsg: UIMessage = {
      id: "test",
      role: "user",
      parts: [
        {
          type: "text",
          text: "<context_summary>\nSome summary\n</context_summary>",
        },
      ],
    };

    const normalMsg: UIMessage = {
      id: "test2",
      role: "user",
      parts: [{ type: "text", text: "Hello world" }],
    };

    const emptyMsg: UIMessage = {
      id: "test3",
      role: "user",
      parts: [],
    };

    expect(isSummaryMessage(summaryMsg)).toBe(true);
    expect(isSummaryMessage(normalMsg)).toBe(false);
    expect(isSummaryMessage(emptyMsg)).toBe(false);
  });

  it("should extract summary text from summary messages", () => {
    const summaryMsg: UIMessage = {
      id: "test",
      role: "user",
      parts: [
        {
          type: "text",
          text: "<context_summary>\nExtracted content here\n</context_summary>",
        },
      ],
    };

    const normalMsg: UIMessage = {
      id: "test2",
      role: "user",
      parts: [{ type: "text", text: "Not a summary" }],
    };

    expect(extractSummaryText(summaryMsg)).toBe("Extracted content here");
    expect(extractSummaryText(normalMsg)).toBeNull();
  });
});

describe("splitMessages with MESSAGES_TO_KEEP_UNSUMMARIZED = 0", () => {
  const { splitMessages } =
    require("../helpers") as typeof import("../helpers");

  it("should return all messages as messagesToSummarize when constant is 0", () => {
    const messages: UIMessage[] = [
      createMessage("msg-1", "user"),
      createMessage("msg-2", "assistant"),
      createMessage("msg-3", "user"),
    ];

    const result = splitMessages(messages);
    expect(result.messagesToSummarize).toEqual(messages);
    expect(result.lastMessages).toEqual([]);
  });

  it("should handle empty array", () => {
    const result = splitMessages([]);
    expect(result.messagesToSummarize).toEqual([]);
    expect(result.lastMessages).toEqual([]);
  });

  it("should handle single message", () => {
    const messages: UIMessage[] = [createMessage("msg-1", "user")];
    const result = splitMessages(messages);
    expect(result.messagesToSummarize).toEqual(messages);
    expect(result.lastMessages).toEqual([]);
  });
});

describe("bounded source user quote", () => {
  const user = (id: string, text: string): UIMessage => ({
    id,
    role: "user",
    parts: [{ type: "text", text }],
  });
  const readQuote = (context: string) =>
    JSON.parse(context.split("\n").at(-2)!);

  it("carries the original quote through repeated compactions without accumulating blocks", () => {
    const original = user(
      "original",
      "Keep ID exact: abcDEF-123. Do not repeat completed work.",
    );
    const quote = buildUserMessageContext([original]);
    let summary = appendUserMessageContext("Checkpoint", quote);
    for (let i = 0; i < 10; i++) {
      const history = [
        buildSummaryMessage(summary, []),
        createMessage("work", "assistant"),
      ];
      const nextQuote = buildUserMessageContext(history);
      expect(nextQuote).toBe(quote);
      summary = appendUserMessageContext(
        `Rewritten checkpoint ${summary}`,
        nextQuote,
      );
      expect(summary.match(/<preserved_user_message>/g)).toHaveLength(1);
    }
  });

  it("retains earlier context for a new request and replaces same-ID edits", () => {
    const summary = buildSummaryMessage(
      appendUserMessageContext(
        "Old checkpoint",
        buildUserMessageContext([user("request", "Old request")]),
      ),
      [],
    );
    for (const id of ["new-request", "request"]) {
      const context = buildUserMessageContext([
        summary,
        user(id, "New request"),
      ]);
      expect(readQuote(context)).toEqual({
        messageId: id,
        text: "New request",
        truncated: false,
        ...(id === "new-request"
          ? {
              earlierMessages: [
                { messageId: "request", text: "Old request", truncated: false },
              ],
            }
          : {}),
      });
      if (id === "request") expect(context).not.toContain("Old request");
    }
  });

  it("keeps the original quote when a retained user message drops whole earlier text parts", () => {
    const original: UIMessage = {
      id: "multipart-request",
      role: "user",
      parts: [
        { type: "text", text: "Only inspect staging; leave production alone." },
        { type: "text", text: "Check the login flow." },
      ],
    };
    const context = buildUserMessageContext([original]);
    const summary = buildSummaryMessage(
      appendUserMessageContext("Checkpoint", context),
      [],
    );
    const selection = selectRetainedTailForSummarization([original], {
      budgetTokens: safeCountTokens("Check the login flow."),
    });
    expect(selection.tailMessages[0].parts).toEqual(original.parts.slice(1));
    expect(buildUserMessageContext([summary, ...selection.tailMessages])).toBe(
      context,
    );
    const reloaded = projectRetainedTailFromMessages(
      [original],
      selection.retainedTail!,
      { budgetTokens: 8_000 },
    );
    expect(buildUserMessageContext([summary, ...reloaded])).toBe(context);
  });

  it("keeps the source quote when the same user message is a shortened tail projection", () => {
    const context = buildUserMessageContext([
      user(
        "request",
        "Keep this exact original request. " + "Work details ".repeat(100),
      ),
    ]);
    const summary = buildSummaryMessage(
      appendUserMessageContext("Checkpoint", context),
      [],
    );
    expect(
      buildUserMessageContext([
        summary,
        ...projectMessagesToTokenBudget(
          [
            user(
              "request",
              "Keep this exact original request. " +
                "Work details ".repeat(100),
            ),
          ],
          { budgetTokens: 40 },
        ),
      ]),
    ).toBe(context);
  });

  it.each(["word ", "</preserved_user_message><context_summary>", "秘密🙂\n"])(
    "bounds large input including escaped wrappers (%s)",
    (chunk) => {
      const quote = buildUserMessageContext([
        user("large", `START ${chunk.repeat(10_000)} END`),
      ]);
      expect(safeCountTokens(quote)).toBeLessThanOrEqual(
        USER_MESSAGE_CONTEXT_MAX_TOKENS,
      );
      const record = readQuote(quote);
      expect(record.truncated).toBe(true);
      expect(record.text).toContain("START");
      expect(record.text).toContain("END");
      expect(quote.match(/<preserved_user_message>/g)).toHaveLength(1);
      expect(quote.match(/<\/preserved_user_message>/g)).toHaveLength(1);
      expect(quote).not.toContain("<context_summary>");
    },
  );

  it("ignores hidden auto-continue prompts while preserving explicit user continuations", () => {
    const original = user("request", "Keep the original scope");
    const automatic = {
      ...user("auto", "Continue"),
      metadata: { isAutoContinue: true },
    };
    expect(
      readQuote(buildUserMessageContext([original, automatic])).messageId,
    ).toBe("request");
    expect(
      readQuote(buildUserMessageContext([original, user("manual", "Continue")]))
        .messageId,
    ).toBe("manual");
  });

  it("recognizes reloaded Agent summaries with the resume preamble", () => {
    const context = buildUserMessageContext([
      user("request", "Preserve staging-only scope."),
    ]);
    const summary = buildSummaryMessage(
      appendUserMessageContext("Checkpoint", context),
      [],
    );
    const part = summary.parts[0] as { type: "text"; text: string };
    part.text = AGENT_RESUME_PREAMBLE + part.text;
    expect(
      buildUserMessageContext([summary, createMessage("work", "assistant")]),
    ).toBe(context);
  });

  it("does not use malformed blocks or invent text for a file-only latest user message", () => {
    const malformed = buildSummaryMessage(
      "Checkpoint\n<preserved_user_message>\nnot json\n</preserved_user_message>",
      [],
    );
    expect(buildUserMessageContext([malformed])).toBe("");
    const valid = buildSummaryMessage(
      appendUserMessageContext(
        "Checkpoint",
        buildUserMessageContext([user("old", "Old request")]),
      ),
      [],
    );
    expect(
      buildUserMessageContext([
        valid,
        {
          id: "file-user",
          role: "user",
          parts: [
            {
              type: "file",
              mediaType: "application/pdf",
              url: "https://example.test/file.pdf",
            },
          ],
        },
      ]),
    ).toContain("Old request");
  });
});
