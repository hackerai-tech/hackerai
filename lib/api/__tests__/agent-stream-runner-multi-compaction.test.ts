import { LocalConnectionLostError } from "@/lib/chat/local-connection-stop";
import { createAgentSteerInbox } from "@/lib/chat/agent-steer";
import type { ModelMessage, UIMessage } from "ai";
import { deserialize, serialize } from "node:v8";
import { historyDigest, sourceMessageDigests } from "@/lib/chat/model-history";
import { sampleCacheHistoryStart } from "@/lib/analytics/cache-history";
import { phLogger } from "@/lib/posthog/server";
import { ModelHistoryTimeoutError } from "@/lib/db/model-history";
import { createAgentStopSignal } from "@/lib/chat/agent-stop-signal";
import { createProviderContentBlockedFinishReasonError } from "@/lib/utils/error-utils";
import { createAgentRuntimeCheckpoint } from "@/lib/chat/agent-runtime-checkpoint";
import { createAgentLimitWrapUp } from "@/lib/chat/agent-limit-wrapup";
import { USAGE_BUDGET_FINISH_REASON } from "@/lib/chat/agent-budget-finish";
import {
  AgentLongMemoryTelemetry,
  type AgentMemoryActivity,
} from "@/lib/chat/agent-long-memory-telemetry";
const originalClone = globalThis.structuredClone;
beforeAll(() => {
  globalThis.structuredClone = <T>(value: T): T =>
    deserialize(serialize(value));
});
afterAll(() => {
  globalThis.structuredClone = originalClone;
});
import { MAX_TOKENS_PAID, MAX_TOKENS_FREE } from "@/lib/token-limits";
import {
  getSummarizationThresholdTokens,
  MAX_UNPRODUCTIVE_CONTEXT_COMPACTIONS_PER_STREAM,
} from "@/lib/chat/summarization/constants";
import { PLATFORM_AUTHORIZATION_ANNOTATION } from "@/lib/chat/platform-authorization";
import {
  DEEPSEEK_1214_SLUG,
  DEEPSEEK_1017_SLUG,
} from "@/lib/experiments/paid-deepseek-1017";
import { INFERENCE_MAX_IMAGES_PER_REQUEST } from "@/lib/ai/inference";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { createFileViewPreviewUrlResolver } from "@/lib/ai/tools/utils/file-view-preview-urls";

import { BrowserSessions } from "@/lib/ai/tools/utils/browser-sessions";
import { IsolatedBrowserSandboxManager } from "@/lib/ai/tools/utils/isolated-browser-sandbox";
import { CloudNetworkOfflineError } from "@/lib/cloud-network/policy";
import { getFunctionName } from "convex/server";
const mockHandoffClient = jest.fn();
let mockTransitionEnabled = false;
jest.mock("@/lib/db/convex-client", () => {
  const actual = jest.requireActual("@/lib/db/convex-client");
  return {
    ...actual,
    getConvexClient: (...args: unknown[]) =>
      mockTransitionEnabled
        ? mockHandoffClient(...args)
        : actual.getConvexClient(...args),
  };
});
jest.mock("@/lib/security/saved-login-runtime-isolation", () => ({
  hasSavedLoginRuntimeIsolation: () => mockTransitionEnabled,
}));

jest.mock("@/lib/chat/doom-loop-detection", () => ({
  ...jest.requireActual("@/lib/chat/doom-loop-detection"),
}));

const mockStreamText = jest.fn();
const mockLimitModelImageToolResults = jest.fn();
const mockSummaryGenerateText = jest.fn();
const mockRunSummarizationStep = jest.fn();
const mockCompactModelMessagesInRun = jest.fn();
const mockGetProviderPromptPressure = jest.fn();
const mockBuildProviderOptions = jest.fn(() => ({}));
const mockHistoryFlag = jest.fn(async () => false);
const mockAppendAssistantDelta = jest.fn();
const mockPruneToolOutputs = jest.fn((messages: UIMessage[]) => ({
  messages,
  prunedCount: 0,
}));
const mockPruneModelMessages = jest.fn();
const mockLoadHistory = jest.fn();
const mockSaveHistory = jest.fn();
const mockNotesUpdate = jest.fn();
const actualModelHistory = jest.requireActual<
  typeof import("@/lib/chat/model-history")
>("@/lib/chat/model-history");
const mockSourceMessageDigests = jest.fn(
  actualModelHistory.sourceMessageDigests,
);
jest.mock("@/lib/chat/model-history", () => ({
  ...jest.requireActual("@/lib/chat/model-history"),
  sourceMessageDigests: (...args: unknown[]) =>
    mockSourceMessageDigests(
      ...(args as Parameters<typeof actualModelHistory.sourceMessageDigests>),
    ),
}));
jest.mock("@/lib/db/model-history", () => ({
  ModelHistoryTimeoutError: jest.requireActual("@/lib/db/model-history")
    .ModelHistoryTimeoutError,
  loadModelHistory: (...args: unknown[]) => mockLoadHistory(...args),
  saveModelHistory: (...args: unknown[]) => mockSaveHistory(...args),
}));
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: (...args: unknown[]) =>
    mockHistoryFlag(...args),
  phLogger: { event: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));
const mockDescribeImage = jest.fn(async () => ({
  description: "Visible image text",
}));

jest.mock("@/lib/chat/auxiliary-vision", () => ({
  ...jest.requireActual("@/lib/chat/auxiliary-vision"),
  describeImageWithAuxiliaryVision: (...args: unknown[]) =>
    mockDescribeImage(...args),
}));

jest.mock("server-only", () => ({}));
jest.mock("ai", () => ({
  APICallError: jest.requireActual("ai").APICallError,
  asSchema: jest.requireActual("ai").asSchema,
  convertToModelMessages: jest.fn(async (messages: UIMessage[]) =>
    messages.map((message) => ({
      role: message.role,
      content: message.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n"),
    })),
  ),
  stepCountIs: jest.fn(() => () => false),
  // Lazy: platform authorization imports this module before the mocks exist.
  streamText: (...args: unknown[]) => mockStreamText(...args),
  generateText: (...args: unknown[]) => mockSummaryGenerateText(...args),
  wrapLanguageModel: jest.fn(({ model }) => model),
}));
jest.mock("@/lib/api/chat-stream-helpers", () => ({
  getAppendedNotesUpdate: (...args: unknown[]) => mockNotesUpdate(...args),
  applyPrepareStepReminders: async (messages: ModelMessage[]) => messages,
  buildProviderOptions: mockBuildProviderOptions,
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
  runSummarizationStep: mockRunSummarizationStep,
}));
const mockGeneratePreparedRollingSummary = jest.fn();
const mockIsPreparedCompactionEnabled = jest.fn();
const mockReportPreparedCompactionStart = jest.fn();
const mockGetPreparedPromptVariant = jest.fn();
const mockExposePreparedPrompt = jest.fn();
const mockReportPreparedCompaction = jest.fn();
jest.mock("@/lib/chat/summarization", () => ({
  compactModelMessagesInRun: mockCompactModelMessagesInRun,
  // The provider request is the external boundary; adoption runs for real.
  generatePreparedRollingSummary: (...args: unknown[]) =>
    mockGeneratePreparedRollingSummary(...args),
  finishPreparedInRunCompaction: (...args: [any]) =>
    jest
      .requireActual("@/lib/chat/summarization")
      .finishPreparedInRunCompaction(...args),
}));
jest.mock("@/lib/experiments/prepared-compaction", () => ({
  isPreparedCompactionEnabled: (...args: unknown[]) =>
    mockIsPreparedCompactionEnabled(...args),
  reportPreparedCompactionStart: (...args: unknown[]) =>
    mockReportPreparedCompactionStart(...args),
  getPreparedPromptVariant: (...args: unknown[]) =>
    mockGetPreparedPromptVariant(...args),
  exposePreparedPrompt: (...args: unknown[]) =>
    mockExposePreparedPrompt(...args),
  reportPreparedCompaction: (...args: unknown[]) =>
    mockReportPreparedCompaction(...args),
}));
// The Redis reservation is tested on its own; the runner sees only admission.
const mockReservePreparedCompactionOpportunity = jest.fn();
jest.mock("@/lib/rate-limit/prepared-compaction", () => ({
  reservePreparedCompactionOpportunity: (...args: unknown[]) =>
    mockReservePreparedCompactionOpportunity(...args),
}));
jest.mock("@/lib/chat/summarization/provider-pressure", () => ({
  getProviderPromptPressure: mockGetProviderPromptPressure,
}));
jest.mock("@/lib/chat/agent-long-provider-retry", () => ({
  createAssistantContentLoopMonitor: () => ({
    appendDelta: (...args: unknown[]) => mockAppendAssistantDelta(...args),
  }),
}));
jest.mock("@/lib/chat/compaction/prune-tool-outputs", () => ({
  filterEmptyAssistantMessages: (messages: ModelMessage[]) => messages,
  repairAnthropicModelMessagesWithTelemetry: (messages: ModelMessage[]) => ({
    action: "none",
    messages,
  }),
  pruneToolOutputs: mockPruneToolOutputs,
  // Without an implementation the send keeps every tool output.
  pruneModelMessages: (messages: ModelMessage[], ...rest: unknown[]) =>
    mockPruneModelMessages(messages, ...rest) ?? {
      messages,
      prunedCount: 0,
    },
  limitModelImageToolResults: (...args: unknown[]) =>
    mockLimitModelImageToolResults(...args),
}));
jest.mock("@/lib/chat/multimodal-tool-result-recovery", () => ({
  isProviderMultimodalToolResultRejectionError: (error: unknown) =>
    jest
      .requireActual("@/lib/chat/multimodal-tool-result-recovery")
      .isProviderMultimodalToolResultRejectionError(error),
  toolResultsContainImageViewResult: (toolResults: unknown[]) =>
    jest
      .requireActual("@/lib/chat/multimodal-tool-result-recovery")
      .toolResultsContainImageViewResult(toolResults),
  uiMessagesContainImageViewResult: jest.fn(() => false),
}));
jest.mock("@/lib/ai/providers", () => ({
  isAnthropicModel: () => false,
  isDeepSeekModel: (modelName: string) =>
    modelName === "ask-model-free" ||
    modelName === "agent-model-free" ||
    modelName.startsWith("model-deepseek-v4"),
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
  extractOpenRouterMetadata: jest.requireActual("@/lib/api/openrouter-metadata")
    .extractOpenRouterMetadata,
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
}));

const {
  createAgentStream,
  initAgentStreamState,
  omitPdfFilePartsFromModelMessages,
  resetServedModelTelemetryForRetry,
  resolveAgentModelAfterSummarization,
  resolveAgentModelForImageToolResults,
  resolveFallbackServedTelemetry,
  retryUsesDifferentModel,
}: typeof import("@/lib/api/agent-stream-runner") = require("@/lib/api/agent-stream-runner");

const uiMessage = (id: string, text: string): UIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }],
});

const createTestStreamContext = (
  overrides: Record<string, unknown>,
): Record<string, unknown> => ({
  trackedProvider: {
    languageModel: () => ({ modelId: "test-model" }),
  },
  currentSystemPrompt: "system",
  tools: {},
  mode: "agent",
  endpoint: "agent",
  userId: "user",
  subscription: "pro",
  chatId: "chat",
  fileTokens: {},
  noteInjectionOpts: {
    userId: "user",
    subscription: "pro",
    shouldIncludeNotes: false,
  },
  systemPromptTokens: 100,
  ctxSystemTokens: 100,
  ctxMaxTokens: 128_000,
  streamStartTime: Date.now(),
  contextUsageOn: true,
  isReasoningModel: false,
  platformAuthorized: false,
  maxDurationMs: 60_000,
  writer: { write: jest.fn() },
  abortController: new AbortController(),
  budgetMonitor: null,
  sandboxManager: {
    getSandboxType: () => undefined,
    supportsInteractivePty: async () => true,
  },
  getTodoManager: () => ({ getAllTodos: () => [] }),
  ensureSandbox: jest.fn(),
  chatLogger: undefined,
  usageRefundTracker: {},
  getHardTimeoutReason: () => null,
  ...overrides,
});

describe("resolveAgentModelForImageToolResults", () => {
  it.each([false, true])(
    "keeps Max Grok and recovery models with direct vision=%s",
    (directGlmVisionEnabled) => {
      for (const modelName of [
        "model-grok-4.6",
        "model-deepseek-v4.1-flash-1214-pro",
        "model-inference-cyber",
      ]) {
        expect(
          resolveAgentModelForImageToolResults(
            modelName,
            "agent",
            true,
            "hackerai-max",
            false,
            directGlmVisionEnabled,
            "ultra",
          ),
        ).toBe(modelName);
      }
    },
  );

  it.each(["pro", "pro-plus", "ultra", "team"] as const)(
    "keeps paid %s Fast on native GLM through image tool results",
    (subscription) => {
      for (const directGlmVisionEnabled of [false, true]) {
        expect(
          resolveAgentModelForImageToolResults(
            "model-glm-5.3-flash-agent",
            "agent",
            true,
            "hackerai-fast",
            false,
            directGlmVisionEnabled,
            subscription,
          ),
        ).toBe("model-glm-5.3-flash-agent");
      }
    },
  );

  it.each([false, true])(
    "preserves native Pro tool vision with direct vision experiment=%s",
    (directGlmVisionEnabled) => {
      for (const selection of [undefined, "auto", "hackerai-pro"] as const) {
        expect(
          resolveAgentModelForImageToolResults(
            "model-deepseek-v4-flash-vision-pro",
            "agent",
            true,
            selection,
            false,
            directGlmVisionEnabled,
            "ultra",
          ),
        ).toBe("model-deepseek-v4-flash-vision-pro");
      }
    },
  );

  it.each(["pro", "pro-plus"] as const)(
    "uses GLM Flash for %s Fast and Auto image tool results",
    (subscription) => {
      for (const selection of [undefined, "auto", "hackerai-fast"] as const) {
        for (const model of [
          "model-deepseek-v4-flash-0731",
          "model-deepseek-v4-pro-0813",
          "model-glm-5.3-flash",
        ]) {
          expect(
            resolveAgentModelForImageToolResults(
              model,
              "agent",
              true,
              selection,
              false,
              true,
              subscription,
            ),
          ).toBe("model-glm-5.3-flash");
          expect(
            resolveAgentModelForImageToolResults(
              model,
              "agent",
              false,
              selection,
              false,
              true,
              subscription,
            ),
          ).toBe(model);
          expect(
            resolveAgentModelForImageToolResults(
              model,
              "agent",
              true,
              selection,
              true,
              true,
              subscription,
            ),
          ).toBe(model);
        }
      }
      expect(
        resolveAgentModelForImageToolResults(
          "model-deepseek-v4-pro-0813",
          "agent",
          true,
          "hackerai-pro",
          false,
          true,
          subscription,
        ),
      ).toBe("model-deepseek-v4-flash-vision-pro");
      expect(
        resolveAgentModelForImageToolResults(
          "model-grok-4.6",
          "agent",
          true,
          "hackerai-max",
          false,
          false,
          subscription,
        ),
      ).toBe("model-grok-4.6");
    },
  );

  it.each(["ultra", "team", "free"] as const)(
    "preserves %s image tool routing",
    (subscription) => {
      expect(
        resolveAgentModelForImageToolResults(
          "model-deepseek-v4-flash-0731",
          "agent",
          true,
          "auto",
          false,
          subscription !== "free",
          subscription,
        ),
      ).toBe("model-deepseek-v4-flash-vision");
    },
  );

  it("keeps DeepSeek for text-only Agent steps", () => {
    expect(
      resolveAgentModelForImageToolResults(
        "model-deepseek-v4-pro-0813",
        "agent",
        false,
      ),
    ).toBe("model-deepseek-v4-pro-0813");
  });

  it("infers the DeepSeek vision Pro route for image tool results", () => {
    expect(
      resolveAgentModelForImageToolResults(
        "model-deepseek-v4-pro-0813",
        "agent",
        true,
      ),
    ).toBe("model-deepseek-v4-flash-vision-pro");
  });

  it("uses DeepSeek Flash Vision for Fast image tool results", () => {
    expect(
      resolveAgentModelForImageToolResults(
        "model-deepseek-v4-flash-0731",
        "agent",
        true,
        "hackerai-fast",
      ),
    ).toBe("model-deepseek-v4-flash-vision");
  });

  it("uses DeepSeek Flash Vision Pro for Pro image tool results", () => {
    expect(
      resolveAgentModelForImageToolResults(
        "model-deepseek-v4-pro-0813",
        "agent",
        true,
        "hackerai-pro",
      ),
    ).toBe("model-deepseek-v4-flash-vision-pro");
  });

  it("uses DeepSeek Flash Vision for Fast image tool results", () => {
    expect(
      resolveAgentModelForImageToolResults(
        "model-deepseek-v4-flash-0731",
        "agent",
        true,
        "hackerai-fast",
        false,
        true,
      ),
    ).toBe("model-deepseek-v4-flash-vision");
  });

  it("uses DeepSeek Flash Vision for Pro image tool results", () => {
    expect(
      resolveAgentModelForImageToolResults(
        "model-deepseek-v4-pro-0813",
        "agent",
        true,
        "hackerai-pro",
        false,
        true,
      ),
    ).toBe("model-deepseek-v4-flash-vision-pro");
  });

  it("keeps the DeepSeek text model during MiniMax summary recovery", () => {
    expect(
      resolveAgentModelForImageToolResults(
        "model-deepseek-v4-pro-0813",
        "agent",
        true,
        "hackerai-pro",
        true,
        true,
      ),
    ).toBe("model-deepseek-v4-pro-0813");
  });

  it.each(["model-deepseek-v4-flash-vision", "model-deepseek-v4-pro-0813"])(
    "keeps %s active when image tool results have auxiliary descriptions",
    (modelName) => {
      expect(
        resolveAgentModelForImageToolResults(
          modelName,
          "agent",
          true,
          modelName.includes("pro") ? "hackerai-pro" : "hackerai-fast",
          true,
        ),
      ).toBe(modelName);
    },
  );

  it("keeps Auto on DeepSeek Vision after a text retry reached DeepSeek Pro", () => {
    expect(
      resolveAgentModelForImageToolResults(
        "model-deepseek-v4-pro-0813",
        "agent",
        true,
        "auto",
      ),
    ).toBe("model-deepseek-v4-flash-vision");
  });

  it("keeps the HackerAI Pro GLM 5.3 fallback active after image tool results", () => {
    expect(
      resolveAgentModelForImageToolResults("model-glm-5.3", "agent", true),
    ).toBe("model-glm-5.3");
  });

  it("keeps free Agent on native DeepSeek 1017 for image tool results", () => {
    expect(
      resolveAgentModelForImageToolResults("agent-model-free", "agent", true),
    ).toBe("agent-model-free");
  });

  it("does not change Ask routes or multimodal Agent models", () => {
    expect(
      resolveAgentModelForImageToolResults(
        "model-deepseek-v4-pro",
        "ask",
        true,
      ),
    ).toBe("model-deepseek-v4-pro");
    expect(
      resolveAgentModelForImageToolResults(
        "model-grok-4.6-bedrock",
        "agent",
        true,
      ),
    ).toBe("model-grok-4.6-bedrock");
    expect(
      resolveAgentModelForImageToolResults("model-grok-4.6-pro", "agent", true),
    ).toBe("model-grok-4.6-pro");
  });
});

describe("resolveAgentModelAfterSummarization", () => {
  it("returns Standard and Pro vision routes to their text routes", () => {
    expect(
      resolveAgentModelAfterSummarization(
        "model-deepseek-v4-flash-vision",
        "agent",
        false,
      ),
    ).toBe("model-deepseek-v4-flash-vision");
    expect(
      resolveAgentModelAfterSummarization("model-grok-4.5-pro", "agent", false),
    ).toBe("model-deepseek-v4-flash-vision-pro");
    expect(
      resolveAgentModelAfterSummarization(
        "model-deepseek-v4-flash-vision",
        "agent",
        false,
      ),
    ).toBe("model-deepseek-v4-flash-vision");
    expect(
      resolveAgentModelAfterSummarization(
        "model-deepseek-v4-flash-vision-pro",
        "agent",
        false,
      ),
    ).toBe("model-deepseek-v4-flash-vision-pro");
  });

  it("keeps vision routes when compacted context still contains images", () => {
    expect(
      resolveAgentModelAfterSummarization("model-grok-4.5", "agent", true),
    ).toBe("model-grok-4.5");
    expect(
      resolveAgentModelAfterSummarization("model-grok-4.5-pro", "agent", true),
    ).toBe("model-grok-4.5-pro");
  });

  it("does not rewrite Ask or native non-vision-promotion routes", () => {
    expect(
      resolveAgentModelAfterSummarization("model-grok-4.5", "ask", false),
    ).toBe("model-grok-4.5");
    expect(
      resolveAgentModelAfterSummarization("model-grok-4.6", "agent", false),
    ).toBe("model-grok-4.6");
  });
});

describe("omitPdfFilePartsFromModelMessages", () => {
  it("removes provider PDF parts while preserving the sandbox attachment tag", () => {
    const messages = [
      {
        role: "user" as const,
        content: [
          {
            type: "text" as const,
            text: '<attachment filename="report.pdf" local_path="/home/user/upload/report.pdf" />',
          },
          {
            type: "file" as const,
            data: "data:application/pdf;base64,JVBERi0=",
            mediaType: "application/pdf",
          },
        ],
      },
    ] satisfies ModelMessage[];

    const result = omitPdfFilePartsFromModelMessages(messages);

    expect(result).toEqual([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: '<attachment filename="report.pdf" local_path="/home/user/upload/report.pdf" />',
          },
        ],
      },
    ]);
  });

  it("drops a user message when removing its PDF leaves empty content", () => {
    const messages = [
      {
        role: "user" as const,
        content: [
          {
            type: "file" as const,
            data: "data:application/pdf;base64,JVBERi0=",
            mediaType: "application/pdf",
          },
        ],
      },
    ] satisfies ModelMessage[];

    expect(omitPdfFilePartsFromModelMessages(messages)).toEqual([]);
  });
});

describe("resolveFallbackServedTelemetry", () => {
  it("distinguishes 1214 success from 1017 recovery using canonical responses", () => {
    const request = {
      requestedModel: "deepseek/deepseek-v4.1-flash-1214",
      fallbackModels: [],
    };
    expect(
      resolveFallbackServedTelemetry({
        ...request,
        responseModel: "deepseek/deepseek-v4.1-flash-20261214",
      }),
    ).toBe(false);
    expect(
      resolveFallbackServedTelemetry({
        ...request,
        responseModel: "deepseek/deepseek-v4.1-flash-20261017",
      }),
    ).toBe(true);
  });
  it("returns false for the requested primary model", () => {
    expect(
      resolveFallbackServedTelemetry({
        requestedModel: "deepseek/deepseek-v4-pro",
        responseModel: "deepseek/deepseek-v4-pro",
        fallbackModels: ["x-ai/grok-4.6"],
      }),
    ).toBe(false);
  });

  it("returns true only for a configured fallback model", () => {
    expect(
      resolveFallbackServedTelemetry({
        requestedModel: "deepseek/deepseek-v4-pro",
        responseModel: "x-ai/grok-4.6",
        fallbackModels: ["x-ai/grok-4.6"],
      }),
    ).toBe(true);
    expect(
      resolveFallbackServedTelemetry({
        requestedModel: "x-ai/grok-4.6",
        responseModel: "x-ai/grok-4.6",
        fallbackModels: ["x-ai/grok-4.6"],
      }),
    ).toBe(false);
  });

  it("returns undefined without a response model or an exact route match", () => {
    expect(
      resolveFallbackServedTelemetry({
        requestedModel: "anthropic/claude-opus-4.6",
        fallbackModels: ["x-ai/grok-4.6"],
      }),
    ).toBeUndefined();
    expect(
      resolveFallbackServedTelemetry({
        requestedModel: "anthropic/claude-opus-4.6",
        responseModel: "anthropic/claude-4.6-opus-20260205",
        fallbackModels: ["x-ai/grok-4.6"],
      }),
    ).toBeUndefined();
  });
});

describe("retry served-model telemetry", () => {
  it("does not label a same-model image recovery as a fallback model retry", () => {
    expect(
      retryUsesDifferentModel("agent-model-free", "agent-model-free"),
    ).toBe(false);
    expect(retryUsesDifferentModel("agent-model-free", "model-grok-4.6")).toBe(
      true,
    );
  });

  it("clears prior served-model state before a retry can abort without metadata", () => {
    const state = {
      responseModel: "deepseek/deepseek-v4-flash-0731",
      fallbackServed: false,
    };

    resetServedModelTelemetryForRetry(state);

    expect(state).toEqual({
      responseModel: undefined,
      fallbackServed: undefined,
    });
  });
});

describe("createAgentStream repeated compaction", () => {
  it.each(
    [false, true].flatMap((hasRunTail) =>
      (["hackerai-max", "hackerai-pro"] as const).map((selection) => ({
        hasRunTail,
        selection,
      })),
    ),
  )(
    "retains a checkpoint across provider recovery and canonical pruning for $selection with tail=$hasRunTail",
    async ({ hasRunTail, selection }) => {
      const convert = jest.mocked(require("ai").convertToModelMessages);
      const previousConvert = convert.getMockImplementation();
      convert.mockImplementation(
        jest.requireActual("ai").convertToModelMessages,
      );
      try {
        const source: UIMessage[] = [
          uiMessage("user", "Inspect the fixture"),
          {
            id: "tool",
            role: "assistant",
            parts: [
              { type: "step-start" },
              {
                type: "tool-run_terminal_cmd",
                toolCallId: "completed",
                state: "output-available",
                input: { cmd: "inspect" },
                output: { stdout: "old tool evidence ".repeat(10000) },
              },
            ],
          },
        ];
        const state = initAgentStreamState(source, {
          usedTokens: 100,
          maxTokens: 200_000,
        });
        const context = createTestStreamContext({
          selectedModelOverride: selection,
          agentModelContextEnabled: true,
          usageTracker: {},
          summarizationTracker: {
            hasSummarized: true,
            summarizationCount: 1,
            recordSummarization: jest.fn(),
            recordSummarizationUsage: jest.fn(),
          },
        });
        mockGetProviderPromptPressure.mockReturnValue({
          reason: "serialized_message_bytes",
        });
        mockCompactModelMessagesInRun.mockResolvedValue({
          summaryMessage: uiMessage(
            "summary",
            "<context_summary>Verified checkpoint</context_summary>",
          ),
          summarizationUsage: {},
        });
        const first = (await createAgentStream(
          "test-model",
          context as any,
          state,
        )) as any;
        const runTail: ModelMessage[] = hasRunTail
          ? [
              {
                role: "assistant",
                content: "Completed work covered by the checkpoint",
              },
            ]
          : [];
        const raw = [...first.messages, ...runTail];
        await first.prepareStep({ steps: [], messages: raw });
        expect(state.providerRecoveryContext).toBeDefined();
        const checkpointMessages = state.providerRecoveryContext!.messages;
        mockGetProviderPromptPressure.mockReturnValue(null);
        const actualPrune = jest.requireActual(
          "@/lib/chat/compaction/prune-tool-outputs",
        ).pruneToolOutputs;
        mockPruneToolOutputs.mockImplementationOnce((messages) =>
          actualPrune(messages, 0, 0),
        );
        await first.prepareStep({
          steps: [{ toolResults: [] }],
          messages: raw,
        });
        expect(JSON.stringify(state.finalMessages)).not.toContain(
          "old tool evidence",
        );
        state.finalMessages = [
          ...state.finalMessages,
          ...(hasRunTail
            ? [
                {
                  id: "covered",
                  role: "assistant" as const,
                  parts: [
                    {
                      type: "text" as const,
                      text: "Completed work covered by the checkpoint",
                    },
                  ],
                },
              ]
            : []),
          uiMessage("resume", "Continue safely"),
        ];
        const replacement = (await createAgentStream(
          "test-model",
          context as any,
          state,
        )) as any;
        expect(JSON.stringify(replacement.messages)).toContain(
          "Verified checkpoint",
        );
        expect(JSON.stringify(replacement.messages)).toContain(
          "Continue safely",
        );
        expect(
          replacement.messages.slice(0, checkpointMessages.length),
        ).toEqual(checkpointMessages);
        expect(replacement.messages).toHaveLength(
          checkpointMessages.length + 1,
        );
      } finally {
        convert.mockImplementation(previousConvert);
      }
    },
  );
  it("restores a checkpoint whose live history kept a failed tool's raw error", async () => {
    const convert = jest.mocked(require("ai").convertToModelMessages);
    const previousConvert = convert.getMockImplementation();
    convert.mockImplementation(jest.requireActual("ai").convertToModelMessages);
    try {
      mockGetProviderPromptPressure.mockReturnValue({
        reason: "serialized_message_bytes",
      });
      mockCompactModelMessagesInRun.mockResolvedValue({
        summaryMessage: uiMessage(
          "summary",
          "<context_summary>Verified checkpoint</context_summary>",
        ),
        summarizationUsage: {},
      });
      const user = uiMessage("user", "old evidence ".repeat(10000));
      const state = initAgentStreamState([user], {
        usedTokens: 100,
        maxTokens: 200_000,
      });
      const context = createTestStreamContext({
        selectedModelOverride: "hackerai-max",
        agentModelContextEnabled: true,
        usageTracker: {},
        summarizationTracker: {
          hasSummarized: true,
          summarizationCount: 1,
          recordSummarization: jest.fn(),
          recordSummarizationUsage: jest.fn(),
        },
      });
      const first = (await createAgentStream(
        "test-model",
        context as any,
        state,
      )) as any;
      // The SDK's live history keeps the thrown error's own text.
      await first.prepareStep({
        steps: [],
        messages: [
          ...first.messages,
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: "probe-1",
                toolName: "probe",
                input: { target: "a" },
              },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "probe-1",
                toolName: "probe",
                output: {
                  type: "error-text",
                  value: "connect ECONNREFUSED 10.0.0.1",
                },
              },
            ],
          },
        ],
      });
      const checkpointMessages = state.providerRecoveryContext!.messages;
      mockGetProviderPromptPressure.mockReturnValue(null);
      // The saved transcript of the same call keeps the masked stream error.
      state.finalMessages = [
        user,
        {
          id: "work",
          role: "assistant",
          parts: [
            { type: "step-start" },
            {
              type: "tool-probe",
              toolCallId: "probe-1",
              state: "output-error",
              input: { target: "a" },
              errorText: "An error occurred.",
            },
          ] as UIMessage["parts"],
        },
        uiMessage("resume", "Continue safely"),
      ];
      const replacement = (await createAgentStream(
        "test-model",
        context as any,
        state,
      )) as any;
      expect(replacement.messages.slice(0, checkpointMessages.length)).toEqual(
        checkpointMessages,
      );
      expect(replacement.messages).toHaveLength(checkpointMessages.length + 1);
    } finally {
      convert.mockImplementation(previousConvert);
    }
  });
  it("retains a compacted prefix and only appends new evidence on provider replacement", async () => {
    mockGetProviderPromptPressure.mockReturnValue({
      reason: "serialized_message_bytes",
    });
    mockCompactModelMessagesInRun.mockResolvedValue({
      summaryMessage: uiMessage(
        "summary",
        "<context_summary>Verified checkpoint</context_summary>",
      ),
      summarizationUsage: {},
    });
    const original = uiMessage("original", "old evidence ".repeat(10000));
    const state = initAgentStreamState([original], {
      usedTokens: 100,
      maxTokens: 200_000,
    });
    const context = createTestStreamContext({
      agentModelContextEnabled: true,
      selectedModelOverride: "hackerai-max",
      usageTracker: {},
      summarizationTracker: {
        hasSummarized: true,
        summarizationCount: 1,
        recordSummarization: jest.fn(),
        recordSummarizationUsage: jest.fn(),
      },
    });
    const first = (await createAgentStream(
      "test-model",
      context as any,
      state,
    )) as any;
    await first.prepareStep({
      steps: [],
      stepNumber: 0,
      messages: first.messages,
    });
    mockGetProviderPromptPressure.mockReturnValue(null);
    state.finalMessages = [
      original,
      uiMessage("new", "completed verification after checkpoint"),
      uiMessage("resume", "Continue safely"),
    ];
    const replacement = (await createAgentStream(
      "test-model",
      context as any,
      state,
    )) as any;
    expect(JSON.stringify(replacement.messages)).toContain(
      "Verified checkpoint",
    );
    expect(JSON.stringify(replacement.messages)).toContain(
      "completed verification after checkpoint",
    );
    expect(JSON.stringify(replacement.messages)).not.toContain("old evidence");
    expect(state.finalMessages[0]).toBe(original);
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockLimitModelImageToolResults.mockImplementation(
      (messages: ModelMessage[]) => ({
        messages,
        totalImageCount: 0,
        elidedImageCount: 0,
      }),
    );
    mockPruneToolOutputs
      .mockReset()
      .mockImplementation((messages) => ({ messages, prunedCount: 0 }));
    mockAppendAssistantDelta.mockReset().mockReturnValue({ detected: false });
    mockHistoryFlag.mockResolvedValue(false);
    mockLoadHistory
      .mockReset()
      .mockResolvedValue({ revision: 0, payload: null });
    mockSaveHistory.mockReset().mockResolvedValue("saved");
    mockNotesUpdate.mockReset();
    mockDescribeImage
      .mockReset()
      .mockResolvedValue({ description: "Visible image text" });
    mockRunSummarizationStep.mockResolvedValue({
      summarizationAttempted: false,
      needsSummarization: false,
    });
    mockStreamText.mockImplementation((options) => options);
  });

  afterEach(() => {
    mockRunSummarizationStep.mockReset();
    mockCompactModelMessagesInRun.mockReset();
    mockGetProviderPromptPressure.mockReset();
    mockSummaryGenerateText.mockReset();
  });

  it("renews an expired file-view preview in initial and held response messages", async () => {
    const T0 = Date.UTC(2026, 10, 28, 12, 0, 0);
    const amzDate = (ms: number) =>
      new Date(ms)
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}/, "");
    const preview = (signedAtMs: number, sig: string) =>
      `https://files.s3.us-east-1.amazonaws.com/user/shot.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=${amzDate(signedAtMs)}&X-Amz-Expires=900&X-Amz-Signature=${sig}`;
    const afterExpiry = T0 + 901_000;
    let now = T0;
    const sign = jest.fn(async () => preview(afterExpiry, "renewed"));
    const resolver = createFileViewPreviewUrlResolver({
      sign,
      now: () => now,
    });
    resolver.remember("file-1", preview(T0, "original"));
    now = afterExpiry;
    // The SDK keeps serialized tool responses from the step that ran `view`.
    const held: ModelMessage[] = [
      { role: "user", content: "Inspect the screenshot" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "view-1",
            toolName: "file",
            input: { action: "view", path: "/tmp/shot.png" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "view-1",
            toolName: "file",
            output: {
              type: "content",
              value: [
                { type: "text", text: "Viewing image file: shot.png" },
                { type: "image-url", url: preview(T0, "original") },
              ],
            },
          },
        ],
      },
    ];
    const snapshot = JSON.parse(JSON.stringify(held));
    jest.requireMock("ai").convertToModelMessages.mockResolvedValueOnce(held);
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        renewProviderImageUrls: resolver.renewProviderMessages,
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;

    expect(JSON.stringify(stream.messages)).toContain(
      preview(afterExpiry, "renewed"),
    );
    expect(JSON.stringify(stream.messages)).not.toContain(
      preview(T0, "original"),
    );
    for (const stepNumber of [1, 2]) {
      const prepared = await stream.prepareStep({
        steps: [],
        stepNumber,
        messages: held,
      });
      const sent = JSON.stringify(prepared.messages);
      expect(sent).toContain(preview(afterExpiry, "renewed"));
      expect(sent).not.toContain(preview(T0, "original"));
    }
    expect(sign).toHaveBeenCalledTimes(1);
    expect(held).toEqual(snapshot);
  });

  it("renews an expired owner-checked user image on every prepare and a continuation stream", async () => {
    const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
    const amzDate = (ms: number) =>
      new Date(ms)
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}/, "");
    const upload = (signedAtMs: number, sig: string) =>
      `https://files.s3.us-east-1.amazonaws.com/user/upload.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=${amzDate(signedAtMs)}&X-Amz-Expires=900&X-Amz-Signature=${sig}`;
    const afterExpiry = T0 + 901_000;
    let now = T0;
    const sign = jest.fn(async () => upload(afterExpiry, "renewed"));
    const resolver = createFileViewPreviewUrlResolver({
      sign,
      now: () => now,
    });
    resolver.rememberUserImage("file-up", upload(T0, "original"));
    now = afterExpiry;
    // The user turn the run converted at start, still held by the SDK.
    const held: ModelMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this image?" },
          {
            type: "file",
            mediaType: "image/png",
            data: upload(T0, "original"),
          },
        ],
      },
    ];
    const snapshot = JSON.parse(JSON.stringify(held));
    const startStream = async () => {
      jest.requireMock("ai").convertToModelMessages.mockResolvedValueOnce(held);
      return (await createAgentStream(
        "test-model",
        createTestStreamContext({
          renewProviderImageUrls: resolver.renewProviderMessages,
          usageTracker: {},
          summarizationTracker: {
            hasSummarized: false,
            summarizationCount: 0,
          },
        }) as any,
        initAgentStreamState([uiMessage("initial", "Inspect")], {
          usedTokens: 1000,
          maxTokens: 128000,
        }),
      )) as any;
    };

    const stream = await startStream();
    const sentRequests = [JSON.stringify(stream.messages)];
    for (const stepNumber of [1, 2]) {
      const prepared = await stream.prepareStep({
        steps: [],
        stepNumber,
        messages: held,
      });
      sentRequests.push(JSON.stringify(prepared.messages));
    }
    // A continuation builds a new stream from the same run transcript.
    sentRequests.push(JSON.stringify((await startStream()).messages));

    for (const sent of sentRequests) {
      expect(sent).toContain(upload(afterExpiry, "renewed"));
      expect(sent).not.toContain(upload(T0, "original"));
    }
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledWith("file-up");
    expect(held).toEqual(snapshot);
  });

  it("delivers one runtime checkpoint after a settled tool result across stream retries", async () => {
    let elapsed = 899;
    const onExposed = jest.fn();
    const checkpoint = createAgentRuntimeCheckpoint({
      enabled: true,
      maxDurationMs: 1000,
      getElapsedTimeMs: () => elapsed,
      onExposed,
    });
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    const context = createTestStreamContext({
      runtimeCheckpoint: checkpoint,
      usageTracker: {},
      summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
    });
    const stream = (await createAgentStream(
      "test-model",
      context as any,
      state,
    )) as any;
    const step = { steps: [], stepNumber: 0, messages: stream.messages };
    const beforeSystem = (await stream.prepareStep(step)).system;
    expect(beforeSystem).not.toContain("<agent_runtime_checkpoint>");
    // A tool can cross the threshold while it runs. Only the following model
    // preparation inspects the clock; the tool call/result pair remains intact.
    elapsed = 910;
    const settled = [
      ...stream.messages,
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "terminal",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "terminal",
            output: { type: "text", value: "verified" },
          },
        ],
      },
    ];
    const prepared = await stream.prepareStep({ ...step, messages: settled });
    // Delivered as a trailing user message so the system prompt prefix cache stays intact.
    expect(prepared.system).toBe(beforeSystem);
    expect(prepared.system).not.toContain("<agent_runtime_checkpoint>");
    expect(prepared.messages.slice(-3, -1)).toEqual(settled.slice(-2));
    expect(prepared.messages.at(-1)).toEqual({
      role: "user",
      content: expect.stringContaining("<agent_runtime_checkpoint>"),
    });
    expect(state.finalMessages).toEqual([uiMessage("initial", "Inspect")]);
    expect(onExposed).not.toHaveBeenCalled();
    stream.experimental_onStepStart({ model: { modelId: "test-model" } });
    expect(onExposed).toHaveBeenCalledTimes(1);
    const nextPrepared = await stream.prepareStep({
      ...step,
      messages: settled,
      stepNumber: 1,
    });
    expect(nextPrepared.system).toBe(beforeSystem);
    expect(JSON.stringify(nextPrepared.messages)).not.toContain(
      "<agent_runtime_checkpoint>",
    );
    const retried = (await createAgentStream(
      "test-model",
      context as any,
      state,
    )) as any;
    const retriedPrepared = await retried.prepareStep({
      ...step,
      messages: retried.messages,
    });
    expect(retriedPrepared.system).not.toContain("<agent_runtime_checkpoint>");
    expect(JSON.stringify(retriedPrepared.messages)).not.toContain(
      "<agent_runtime_checkpoint>",
    );
    expect(onExposed).toHaveBeenCalledTimes(1);
  });

  it("delivers the runtime checkpoint on prepareStep fallback and skips exposure when preparation aborts", async () => {
    const onExposed = jest.fn();
    const checkpoint = createAgentRuntimeCheckpoint({
      enabled: true,
      maxDurationMs: 1000,
      getElapsedTimeMs: () => 910,
      onExposed,
    });
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    const context = createTestStreamContext({
      runtimeCheckpoint: checkpoint,
      usageTracker: {},
      summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
    });
    const stream = (await createAgentStream(
      "test-model",
      context as any,
      state,
    )) as any;
    const errorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      // Force the non-fatal catch fallback in prepareStep while a checkpoint is ready.
      mockPruneToolOutputs.mockImplementationOnce(() => {
        throw new Error("transient prepare failure");
      });
      const fallback = await stream.prepareStep({
        steps: [],
        stepNumber: 0,
        messages: stream.messages,
      });
      expect(fallback.system).not.toContain("<agent_runtime_checkpoint>");
      expect(fallback.messages.at(-1)).toEqual({
        role: "user",
        content: expect.stringContaining("<agent_runtime_checkpoint>"),
      });
      expect(onExposed).not.toHaveBeenCalled();
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(onExposed).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }

    // If prepareStep rejects before returning a request containing the checkpoint,
    // exposure must not be recorded so a later step can still deliver it.
    const retryOnExposed = jest.fn();
    const retryCheckpoint = createAgentRuntimeCheckpoint({
      enabled: true,
      maxDurationMs: 1000,
      getElapsedTimeMs: () => 910,
      onExposed: retryOnExposed,
    });
    const abortController = new AbortController();
    const retryState = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    const retryStream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        abortController,
        runtimeCheckpoint: retryCheckpoint,
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      retryState,
    )) as any;
    mockPruneToolOutputs.mockImplementationOnce(() => {
      abortController.abort();
      throw new Error("aborted during prepare");
    });
    await expect(
      retryStream.prepareStep({
        steps: [],
        stepNumber: 0,
        messages: retryStream.messages,
      }),
    ).rejects.toThrow("aborted during prepare");
    retryStream.experimental_onStepStart({ model: { modelId: "test-model" } });
    expect(retryOnExposed).not.toHaveBeenCalled();
    expect(retryCheckpoint.takeNotice()).toContain(
      "<agent_runtime_checkpoint>",
    );
  });

  it("keeps the one-shot runtime checkpoint out of historyReplay projections and saved replay snapshots", async () => {
    mockHistoryFlag.mockResolvedValue(true);
    let elapsed = 910;
    const onExposed = jest.fn();
    const model = "deepseek/deepseek-v4.1-flash-1017";
    const checkpoint = createAgentRuntimeCheckpoint({
      enabled: true,
      maxDurationMs: 1000,
      getElapsedTimeMs: () => elapsed,
      onExposed,
    });
    const state = initAgentStreamState(
      [uiMessage("initial", "Original request")],
      { usedTokens: 100, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      "model-deepseek-v4-flash-0731",
      createTestStreamContext({
        trackedProvider: { languageModel: () => ({ modelId: model }) },
        runtimeCheckpoint: checkpoint,
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;

    const firstPrepared = await stream.prepareStep({
      stepNumber: 0,
      steps: [],
      messages: stream.messages,
    });
    expect(firstPrepared.system).not.toContain("<agent_runtime_checkpoint>");
    expect(firstPrepared.messages.at(-1)).toEqual({
      role: "user",
      content: expect.stringContaining("<agent_runtime_checkpoint>"),
    });
    stream.experimental_onStepStart({ model: { modelId: model } });
    expect(onExposed).toHaveBeenCalledTimes(1);

    const step1Messages: ModelMessage[] = [
      ...stream.messages,
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "terminal",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "terminal",
            output: { type: "text", value: "ok" },
          },
        ],
      },
    ];
    await stream.onStepFinish({
      response: { modelId: model, messages: step1Messages.slice(1) },
    });

    // Next step in the same run must not retain the one-shot checkpoint via historyReplay.project().
    const secondPrepared = await stream.prepareStep({
      stepNumber: 1,
      steps: [{ toolResults: [] }],
      messages: step1Messages,
    });
    expect(JSON.stringify(secondPrepared.messages)).not.toContain(
      "<agent_runtime_checkpoint>",
    );

    const finalResponse = {
      modelId: model,
      messages: [
        ...step1Messages.slice(1),
        { role: "assistant", content: "Done" },
      ],
    };
    await stream.onStepFinish({ response: finalResponse });
    await stream.onFinish({
      finishReason: "stop",
      usage: {},
      response: finalResponse,
    });
    expect(mockSaveHistory).toHaveBeenCalledTimes(1);
    const savedSnapshot = mockSaveHistory.mock.calls[0][4];
    expect(JSON.stringify(savedSnapshot)).not.toContain(
      "<agent_runtime_checkpoint>",
    );
  });

  it.each([
    ["deepseek/deepseek-v4.1-flash-1214", true, true, false],
    ["deepseek/deepseek-v4.1-flash-20261214", true, true, false],
    ["deepseek/deepseek-v4.1-flash-20261017", true, true, true],
    ["deepseek/deepseek-v4.1-flash-20261017", true, false, false],
    ["z-ai/glm-5.3-flash", false, false, undefined],
  ] as const)(
    "attributes %s to Flash history=%s, requested 1214=%s and fallback=%s",
    async (servedModelId, keepsHistory, treatment, recovered) => {
      mockHistoryFlag.mockResolvedValue(true);
      const route = "deepseek/deepseek-v4.1-flash-1017";
      const state = initAgentStreamState([uiMessage("initial", "Request")], {
        usedTokens: 100,
        maxTokens: 128_000,
      });
      const stream = (await createAgentStream(
        "model-deepseek-v4.1-flash-1214-pro",
        createTestStreamContext({
          trackedProvider: { languageModel: () => ({ modelId: route }) },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
        }) as any,
        state,
      )) as any;
      await stream.prepareStep({
        stepNumber: 0,
        steps: [],
        messages: stream.messages,
      });
      stream.experimental_onStepStart({ model: { modelId: route } });
      const response = {
        modelId: servedModelId,
        headers: treatment
          ? { "x-hackerai-flash-primary": "deepseek/deepseek-v4.1-flash-1214" }
          : {},
        messages: [{ role: "assistant", content: "Done" }],
      };
      await stream.onStepFinish({ response });
      await stream.onFinish({ finishReason: "stop", usage: {}, response });

      expect(state.cacheHistoryTelemetry?.fallback).toBe(
        keepsHistory ? undefined : "response_model",
      );
      expect(mockSaveHistory).toHaveBeenCalledTimes(keepsHistory ? 1 : 0);
      if (keepsHistory) expect(state.fallbackServed).toBe(recovered);
    },
  );

  it.each(["ask", "aborted"])(
    "does not prepare a runtime notice or limit wrap-up for %s",
    async (scenario) => {
      const takeNotice = jest.fn(() => "runtime notice");
      const recordExposure = jest.fn();
      const prepare = jest.fn(() => "wrap-up note");
      const abortController = new AbortController();
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      });
      const context = createTestStreamContext({
        mode: scenario === "ask" ? "ask" : "agent",
        abortController,
        runtimeCheckpoint: { takeNotice, recordExposure },
        limitWrapUp: { prepare, recordExposure },
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      });
      const stream = (await createAgentStream(
        "test-model",
        context as any,
        state,
      )) as any;
      if (scenario === "aborted") abortController.abort();
      const prepared = await stream
        .prepareStep({
          steps: [],
          stepNumber: 499,
          messages: stream.messages,
        })
        .catch(() => undefined);
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(takeNotice).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(recordExposure).not.toHaveBeenCalled();
      expect(JSON.stringify(prepared ?? {})).not.toContain("wrap-up note");
    },
  );

  it.each([
    ["step", 489, 1, undefined],
    [
      "usage",
      12,
      0,
      { remainingPoints: 30, recentStepCostPoints: 12, usedPercent: 97 },
    ],
  ] as const)(
    "wraps up near the %s limit with a kept note that leaves the cached prefix intact",
    async (kind, completedBeforeStream, stepNumber, headroom) => {
      const onExposed = jest.fn();
      let budgetHeadroom: typeof headroom | undefined;
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      });
      // A retried stream resumes after steps completed by earlier streams.
      state.agentStepCount = completedBeforeStream;
      const context = createTestStreamContext({
        limitWrapUp: createAgentLimitWrapUp({ onExposed }),
        budgetMonitor: { getStopHeadroom: () => budgetHeadroom },
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      });
      const stream = (await createAgentStream(
        "test-model",
        context as any,
        state,
      )) as any;
      const step = { steps: [], stepNumber: 0, messages: stream.messages };
      const before = await stream.prepareStep(step);
      expect(JSON.stringify(before.messages)).not.toContain(
        "<agent_limit_wrapup>",
      );
      budgetHeadroom = headroom;
      const prepared = await stream.prepareStep({ ...step, stepNumber });
      // Only a tail message is added; the system prompt and earlier messages
      // are unchanged, so this step reuses the provider's prompt cache.
      expect(prepared.system).toBe(before.system);
      expect(prepared.messages.slice(0, -1)).toEqual(before.messages);
      expect(prepared.messages.at(-1)).toEqual({
        role: "user",
        content: expect.stringContaining(`close to its ${kind} limit`),
      });
      expect(state.finalMessages).toEqual([uiMessage("initial", "Inspect")]);
      expect(onExposed).not.toHaveBeenCalled();
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(onExposed).toHaveBeenCalledWith(
        expect.objectContaining({ trigger_kind: kind }),
      );

      // The model keeps seeing the note, at its original position, even after
      // the usage pressure that triggered it is no longer reported.
      budgetHeadroom = undefined;
      const reply: ModelMessage = {
        role: "assistant",
        content: "Delivering files.",
      };
      const next = await stream.prepareStep({
        ...step,
        stepNumber: stepNumber + 1,
        messages: [...stream.messages, reply],
      });
      expect(next.messages).toEqual([...prepared.messages, reply]);
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });

      // A replacement stream keeps one note and does not expose it again.
      const retried = (await createAgentStream(
        "test-model",
        context as any,
        state,
      )) as any;
      const retriedStep = await retried.prepareStep({
        ...step,
        messages: retried.messages,
      });
      expect(
        retriedStep.messages.filter((message: ModelMessage) =>
          JSON.stringify(message).includes("<agent_limit_wrapup>"),
        ),
      ).toHaveLength(1);
      retried.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(onExposed).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["the wrap-up's last step", true, false, 9, undefined],
    ["the last step", true, false, 10, "none"],
    ["a run without the wrap-up", false, false, 10, undefined],
    [
      "a parent waiting on subagents",
      true,
      true,
      10,
      { type: "tool", toolName: "wait_for_agents" },
    ],
  ] as const)(
    "requires a text report only on the last step: %s (stepNumber %i)",
    async (_label, withWrapUp, subagentActive, stepNumber, expected) => {
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      });
      // 490 steps done before this stream; step index 499 is the 500th step.
      state.agentStepCount = 489;
      const onAgentGuardrail = jest.fn();
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          tools: { wait_for_agents: {} },
          onAgentGuardrail,
          ...(withWrapUp
            ? { limitWrapUp: createAgentLimitWrapUp({ onExposed: jest.fn() }) }
            : {}),
          ...(subagentActive
            ? {
                subagentCompletionGate: {
                  getState: jest.fn(async () => ({
                    activeCount: 1,
                    unconsumedSubagentIds: [],
                  })),
                  markInjected: jest.fn(async () => undefined),
                  markConsumed: jest.fn(async () => undefined),
                },
              }
            : {}),
          usageTracker: {
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        }) as any,
        state,
      )) as any;
      const prepared = await stream.prepareStep({
        steps: [],
        stepNumber,
        messages: stream.messages,
      });
      expect(prepared.toolChoice).toEqual(expected);
      // A text-only report skips stopWhen; the run must still read as a
      // step-limit stop so it does not continue and is attributed correctly.
      state.agentStepCount = 499;
      await stream.onStepFinish({
        response: { modelId: "test-model" },
        text: "Done: report.",
        content: [],
        finishReason: "stop",
      });
      expect(state.stoppedDueToStepLimit).toBe(expected === "none");
      const halts = onAgentGuardrail.mock.calls.filter(
        ([event]) => event.reason === "step_limit",
      );
      expect(halts).toEqual(
        expected === "none"
          ? [[expect.objectContaining({ step_count: 500, action: "halt" })]]
          : [],
      );
    },
  );

  const compactionBudget = (remainingPoints: number) => {
    const { BudgetMonitor } = jest.requireActual("@/lib/chat/budget-monitor");
    const { SummarizationTracker } = jest.requireActual(
      "@/lib/api/chat-stream-helpers",
    );
    const { UsageTracker } = jest.requireActual("@/lib/usage-tracker");
    const usageTracker = new UsageTracker();
    const monitor = new BudgetMonitor(
      {
        monthlyLimitPoints: remainingPoints + 60,
        monthlyRemainingAtStart: remainingPoints + 60,
        monthlyResetTime: new Date("2026-12-31T00:00:00Z"),
        extraUsageEnabledAtStart: false,
        extraUsageHasBalanceAtStart: false,
        extraUsageBalanceAtStart: 0,
        extraUsageAutoReload: false,
      },
      { write: jest.fn() },
      "pro",
    );
    // A previous step already cost 60 points. Do not charge it again
    // when projecting spend that arrived after the check.
    usageTracker.nonModelCost = 0.005;
    monitor.checkAfterStep(usageTracker.computeCostDollars("test-model"));
    // Hold request pricing fixed to isolate compaction spend from prompt shrinkage.
    monitor.estimateModelRequestPoints = () => ({
      inputPoints: 50,
      outputPointsPerToken: 0.01,
    });
    return {
      budgetMonitor: monitor,
      usageTracker,
      summarizationTracker: new SummarizationTracker(),
      budgetFinish: { onExposed: jest.fn() },
      limitWrapUp: createAgentLimitWrapUp({ onExposed: jest.fn() }),
    };
  };

  describe("planned budget finish", () => {
    const finishTools = {
      run_terminal_cmd: {},
      get_terminal_files: {},
      wait_for_agents: {},
    };
    // One finish step prices at 50 + 8000 * 0.01 = 130 points.
    const createFinishContext = (
      overrides: Record<string, unknown>,
      getHeadroom: () => unknown,
    ) =>
      createTestStreamContext({
        tools: finishTools,
        limitWrapUp: createAgentLimitWrapUp({ onExposed: jest.fn() }),
        budgetMonitor: {
          getStopHeadroom: getHeadroom,
          estimateModelRequestPoints: () => ({
            inputPoints: 50,
            outputPointsPerToken: 0.01,
          }),
          checkAfterStep: () => ({ type: "continue" }),
        },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        ...overrides,
      }) as any;
    const headroom = (remainingPoints: number) => ({
      remainingPoints,
      recentStepCostPoints: 10,
      nextStepCostPoints: 10,
      usedPercent: 97,
    });
    const anyStopFires = async (stream: any) =>
      (
        await Promise.all(
          stream.stopWhen.map((condition: any) => condition({ steps: [] })),
        )
      ).includes(true);

    it("includes a late title charge before choosing more work or delivery", async () => {
      // Work + delivery + report need 400 points. A title costs 30 of 410.
      const budget = compactionBudget(410);
      budget.usageTracker.addTitleGenerationCost(0.0025);
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({ tools: finishTools, ...budget }) as any,
        initAgentStreamState([uiMessage("initial", "Inspect")], {
          usedTokens: 1000,
          maxTokens: MAX_TOKENS_PAID,
        }),
      )) as any;
      const step = await stream.prepareStep({
        steps: [],
        stepNumber: 1,
        messages: stream.messages,
      });
      expect(step.activeTools).toEqual(["get_terminal_files"]);
      expect(budget.budgetMonitor.getStopHeadroom().remainingPoints).toBe(410);
    });

    it.each([
      ["ordinary work", 0.0005, undefined, undefined],
      ["file delivery", 0.0025, "delivery", 8000],
      ["a tool-free report", 0.0275, "final", 1400],
      ["a local handoff", 0.03, "pause", 0],
    ] as const)(
      "switches to %s after a charge during ordinary preparation",
      async (_case, cost, phase, cap) => {
        // At 410 points the forecast admits ordinary work (400 required).
        const budget = compactionBudget(410);
        const checkpoint = {
          takeNotice: () => "Keep doing useful work.",
          recordExposure: jest.fn(),
        };
        const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
          usedTokens: 1000,
          maxTokens: MAX_TOKENS_PAID,
        });
        const stream = (await createAgentStream(
          "test-model",
          createTestStreamContext({
            ...budget,
            tools: finishTools,
            runtimeCheckpoint: checkpoint,
            getBrowserHandoffNotes: async () => {
              budget.usageTracker.addTitleGenerationCost(cost);
              return [];
            },
          }) as any,
          state,
        )) as any;
        const preparation = stream.prepareStep({
          steps: [],
          stepNumber: 1,
          messages: stream.messages,
        });
        if (phase === "pause") {
          await expect(preparation).rejects.toMatchObject({
            name: "AbortError",
          });
          expect(state.budgetFinishReason).toBe("usage");
          expect(budget.budgetFinish.onExposed).not.toHaveBeenCalled();
          return;
        }
        const step = await preparation;
        expect(step.maxOutputTokens).toBe(cap);
        expect(step.toolChoice).toBe(phase === "final" ? "none" : undefined);
        expect(budget.budgetFinish.onExposed).not.toHaveBeenCalled();
        stream.experimental_onStepStart({ model: { modelId: "test-model" } });
        if (!phase) {
          expect(step.activeTools ?? Object.keys(finishTools)).toContain(
            "run_terminal_cmd",
          );
          expect(step.messages.at(-1).content).toBe(checkpoint.takeNotice());
          expect(checkpoint.recordExposure).toHaveBeenCalledTimes(1);
          expect(budget.budgetFinish.onExposed).not.toHaveBeenCalled();
          return;
        }
        expect(step.activeTools).toEqual(
          phase === "final" ? [] : ["get_terminal_files"],
        );
        expect(step.messages.at(-1).content).toContain(
          `<agent_budget_finish phase="${phase}">`,
        );
        expect(JSON.stringify(step.messages)).not.toContain(
          checkpoint.takeNotice(),
        );
        expect(checkpoint.recordExposure).not.toHaveBeenCalled();
        expect(budget.budgetFinish.onExposed).toHaveBeenCalledWith({
          phase,
          reason: "usage",
        });
        expect(await anyStopFires(stream)).toBe(phase === "final");
      },
    );

    it("counts title and runtime costs accrued during preparation without compaction", async () => {
      const budget = compactionBudget(140);
      let runtimeStarted = false;
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          ...budget,
          tools: finishTools,
          getBrowserHandoffNotes: async () => {
            budget.usageTracker.addTitleGenerationCost(0.0025);
            runtimeStarted = true;
            return [];
          },
          getSandboxCostDollars: async () => (runtimeStarted ? 0.001 : 0),
          getTriggerRunCostDollars: () => (runtimeStarted ? 0.0015 : 0),
        }) as any,
        initAgentStreamState([uiMessage("initial", "Inspect")], {
          usedTokens: 1000,
          maxTokens: MAX_TOKENS_PAID,
        }),
      )) as any;
      const step = await stream.prepareStep({
        steps: [],
        stepNumber: 1,
        messages: stream.messages,
      });
      // 140 less 30 for the title and 30 for runtime leaves 80.
      expect(step).toMatchObject({ toolChoice: "none", maxOutputTokens: 1400 });
      expect(budget.budgetMonitor.getStopHeadroom().remainingPoints).toBe(140);
    });

    it.each([
      ["switches from work to delivery", 410, 0.0025, 8000, "delivery"],
      ["switches from work to a short final", 410, 0.0275, 1400, "final"],
      ["shrinks the report", 110, 0.0025, 1400, "final"],
      ["pauses before dispatch", 110, 0.005, 0, "final"],
      [
        "keeps a report in reserve during delivery",
        330,
        0.005,
        5800,
        "delivery",
      ],
    ] as const)(
      "%s when same-step compaction spends the reserve",
      async (_case, remainingPoints, cost, limit, phase) => {
        const budget = compactionBudget(remainingPoints);
        const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
          usedTokens: 1000,
          maxTokens: MAX_TOKENS_PAID,
        });
        state.lastStepInputTokens = MAX_TOKENS_PAID;
        mockCompactModelMessagesInRun.mockResolvedValueOnce({
          summaryMessage: uiMessage("summary", "Retain this progress"),
          summaryText: "Retain this progress",
          summarizationUsage: { inputTokens: 100, outputTokens: 20, cost },
          userMessageContextTokens: 0,
        });
        const stream = (await createAgentStream(
          "test-model",
          createTestStreamContext({ tools: finishTools, ...budget }) as any,
          state,
        )) as any;
        const step = stream.prepareStep({
          steps: [{ toolResults: [] }],
          stepNumber: 1,
          messages: [
            { role: "user", content: "Earlier content ".repeat(12000) },
          ],
        });
        if (limit === 0) {
          await expect(step).rejects.toMatchObject({ name: "AbortError" });
          expect(stream.abortSignal.aborted).toBe(true);
          expect(state.budgetFinishReason).toBe("usage");
          expect(state.stoppedDueToBudgetExhaustion).toBe(false);
        } else {
          const prepared = await step;
          expect(JSON.stringify(prepared.messages)).toContain(
            "Retain this progress",
          );
          expect(prepared.maxOutputTokens).toBe(limit);
          expect(prepared.activeTools).toEqual(
            phase === "delivery" ? ["get_terminal_files"] : [],
          );
          if (phase === "final") expect(prepared.toolChoice).toBe("none");
        }
        expect(
          budget.usageTracker.computeCostDollars("test-model"),
        ).toBeCloseTo(0.005 + cost, 8);
        expect(budget.budgetMonitor.getStopHeadroom().remainingPoints).toBe(
          remainingPoints,
        );
        expect(budget.budgetFinish.onExposed).not.toHaveBeenCalled();
      },
    );

    it("reserves the first Max image step at the price of the vision model it dispatches", async () => {
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      });
      const visionModel = "model-deepseek-v4.1-flash-1214-pro";
      // Another working step and two finish steps fit only at text rates.
      const ctx = createFinishContext(
        {
          trackedProvider: {
            languageModel: (modelId: string) => ({ modelId }),
          },
          selectedModelOverride: "hackerai-max",
          budgetFinish: { onExposed: jest.fn() },
        },
        () => headroom(250),
      );
      const price = jest.fn(({ modelName }: { modelName: string }) => ({
        inputPoints: modelName === visionModel ? 90 : 10,
        outputPointsPerToken: 0.01,
      }));
      ctx.budgetMonitor.estimateModelRequestPoints = price;
      const stream = (await createAgentStream(
        "model-ergo-1.0-bedrock",
        ctx,
        state,
      )) as any;
      const step = await stream.prepareStep({
        steps: [
          {
            toolResults: [
              {
                toolName: "file",
                output: {
                  action: "view",
                  kind: "image",
                  mediaType: "image/png",
                },
              },
            ],
          },
        ],
        stepNumber: 1,
        messages: stream.messages,
      });
      expect(step.model.modelId).toBe(visionModel);
      expect(price).toHaveBeenCalledWith(
        expect.objectContaining({ modelName: step.model.modelId }),
      );
      expect(step).toMatchObject({ activeTools: [], toolChoice: "none" });
    });

    it.each(["ordinary", "compacted"])(
      "keeps a repeatedly malformed tool excluded for one %s request",
      async (kind) => {
        const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
          usedTokens: 1000,
          maxTokens: MAX_TOKENS_PAID,
        });
        const compact = kind === "compacted";
        if (compact) {
          state.lastStepInputTokens = MAX_TOKENS_PAID;
          mockCompactModelMessagesInRun.mockResolvedValueOnce({
            summaryMessage: uiMessage("summary", "Retain this progress"),
            summaryText: "Retain this progress",
            summarizationUsage: {
              inputTokens: 100,
              outputTokens: 20,
              cost: 0.0025,
            },
            userMessageContextTokens: 0,
          });
        }
        const onAgentGuardrail = jest.fn();
        const stream = (await createAgentStream(
          "test-model",
          createTestStreamContext({
            ...compactionBudget(10_000),
            tools: finishTools,
            onAgentGuardrail,
          }) as any,
          state,
        )) as any;
        const empty = {
          toolCalls: [{ toolName: "run_terminal_cmd", input: {} }],
        };
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        try {
          const restricted = await stream.prepareStep({
            steps: [empty, empty],
            stepNumber: 2,
            messages: compact
              ? [{ role: "user", content: "Earlier content ".repeat(12000) }]
              : stream.messages,
          });
          const text = JSON.stringify(restricted.messages);
          if (compact) expect(text).toContain("Retain this progress");
          expect(text).toContain("[COMMAND SKIPPED]");
          expect(restricted.activeTools).toContain("get_terminal_files");
          expect(restricted.activeTools).not.toContain("run_terminal_cmd");
          expect(onAgentGuardrail).toHaveBeenCalledWith(
            expect.objectContaining({
              action: "exclude",
              tool_names: ["run_terminal_cmd"],
            }),
          );
          expect(warn).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({
              event: "doom_loop_tool_exclusion_recovery",
              excludedTools: ["run_terminal_cmd"],
            }),
          );
        } finally {
          warn.mockRestore();
        }
        const recovered = await stream.prepareStep({
          steps: [empty, empty, { toolCalls: [] }],
          stepNumber: 3,
          messages: stream.messages,
        });
        expect(recovered.activeTools ?? Object.keys(finishTools)).toContain(
          "run_terminal_cmd",
        );
      },
    );

    it.each(["durable summary", "preparation fallback"])(
      "never restores an excluded delivery tool on a late finish during %s",
      async (path) => {
        const budget = compactionBudget(410);
        const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
          usedTokens: 1000,
          maxTokens: MAX_TOKENS_PAID,
        });
        const stream = (await createAgentStream(
          "test-model",
          createTestStreamContext({
            ...budget,
            tools: finishTools,
            getBrowserHandoffNotes: async () => {
              budget.usageTracker.addTitleGenerationCost(0.0025);
              return [];
            },
          }) as any,
          state,
        )) as any;
        // Inject a delivery exclusion at the detector boundary. The live
        // malformed-input rules currently target other tools.
        const detector = jest
          .spyOn(
            jest.requireMock<typeof import("@/lib/chat/doom-loop-detection")>(
              "@/lib/chat/doom-loop-detection",
            ),
            "detectDoomLoop",
          )
          .mockReturnValueOnce({
            severity: "warning",
            reason: "repeated_tool_call",
            toolNames: ["get_terminal_files"],
            consecutiveCount: 3,
            activeToolExclusions: ["get_terminal_files"],
          });
        const error = jest.spyOn(console, "error").mockImplementation(() => {});
        try {
          const failure = new Error("injected preparation failure");
          if (path === "preparation fallback") {
            mockPruneToolOutputs.mockImplementationOnce(() => {
              throw failure;
            });
          } else {
            mockRunSummarizationStep.mockResolvedValueOnce({
              summarizationAttempted: true,
              needsSummarization: true,
              summarizedMessages: [uiMessage("summary", "Preserve progress")],
              summarizationUsage: {
                inputTokens: 10,
                outputTokens: 2,
                cost: 0.0001,
              },
            });
          }
          const step = await stream.prepareStep({
            steps: [],
            stepNumber: 0,
            messages: stream.messages,
          });
          if (path === "preparation fallback") {
            expect(error).toHaveBeenCalledWith(expect.any(String), failure);
          } else {
            expect(JSON.stringify(step.messages)).toContain(
              "Preserve progress",
            );
          }
          expect(step).toMatchObject({
            activeTools: [],
            toolChoice: "none",
            maxOutputTokens: 8000,
          });
          expect(step.messages.at(-1).content).toContain(
            '<agent_budget_finish phase="final">',
          );
        } finally {
          error.mockRestore();
          detector.mockRestore();
        }
      },
    );

    it("delivers files, then ends with a tool-free usage report that reads as neither exhausted nor complete", async () => {
      const onExposed = jest.fn();
      let budget: unknown;
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      });
      state.agentStepCount = 10;
      const stream = (await createAgentStream(
        "test-model",
        createFinishContext({ budgetFinish: { onExposed } }, () => budget),
        state,
      )) as any;
      const step = { steps: [], stepNumber: 0, messages: stream.messages };
      const working = await stream.prepareStep(step);
      expect(working.maxOutputTokens).toBeUndefined();

      // Room for delivery and a final report (325), not another work step too.
      budget = headroom(330);
      const delivery = await stream.prepareStep(step);
      expect(delivery.activeTools).toEqual(["get_terminal_files"]);
      expect(delivery.toolChoice).toBeUndefined();
      expect(delivery.maxOutputTokens).toBe(8_000);
      // Only a trailing request message is added: the cached prefix is intact.
      expect(delivery.system).toBe(working.system);
      expect(delivery.messages.slice(0, -1)).toEqual(working.messages);
      expect(delivery.messages.at(-1).content).toContain(
        '<agent_budget_finish phase="delivery">',
      );
      expect(onExposed).not.toHaveBeenCalled();
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(onExposed).toHaveBeenCalledWith({
        phase: "delivery",
        reason: "usage",
      });
      expect(await anyStopFires(stream)).toBe(false);
      await stream.onStepFinish({
        response: { modelId: "test-model" },
        text: "",
        content: [],
        toolCalls: [{ toolName: "get_terminal_files", toolCallId: "files" }],
        finishReason: "tool-calls",
      });

      // A cheap delivery step must not reopen work the model was told is over.
      budget = headroom(1_000_000);
      const reply: ModelMessage = { role: "assistant", content: "Delivered." };
      const final = await stream.prepareStep({
        ...step,
        stepNumber: 1,
        messages: [...stream.messages, reply],
      });
      expect(final.activeTools).toEqual([]);
      expect(final.toolChoice).toBe("none");
      expect(final.maxOutputTokens).toBe(8_000);
      expect(final.messages.at(-1).content).toContain(
        '<agent_budget_finish phase="final">',
      );
      // The delivery instruction was request-only, never kept in history.
      expect(JSON.stringify(final.messages)).not.toContain('phase="delivery"');
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(onExposed).toHaveBeenCalledTimes(1);

      // A provider that ignores toolChoice still cannot start another step.
      expect(await anyStopFires(stream)).toBe(true);
      await stream.onStepFinish({
        response: { modelId: "test-model" },
        text: "Done, blocked and next steps.",
        content: [],
        toolCalls: [{ toolName: "run_terminal_cmd", toolCallId: "late" }],
        finishReason: "tool-calls",
      });
      await stream.onFinish({
        finishReason: "tool-calls",
        usage: {},
        response: { modelId: "test-model" },
      });
      expect(state.budgetFinishReason).toBe("usage");
      expect(state.streamFinishReason).toBe(USAGE_BUDGET_FINISH_REASON);
      expect(state.stoppedDueToStepLimit).toBe(false);
      expect(state.stoppedDueToBudgetExhaustion).toBe(false);
    });

    it("keeps a step-limit final across a replacement stream and a failed preparation", async () => {
      const onExposed = jest.fn(() => {
        throw new Error("telemetry down");
      });
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      });
      state.agentStepCount = 499;
      const context = createFinishContext(
        { budgetFinish: { onExposed } },
        () => undefined,
      );
      const stream = (await createAgentStream(
        "test-model",
        context,
        state,
      )) as any;
      const first = await stream.prepareStep({
        steps: [],
        stepNumber: 0,
        messages: stream.messages,
      });
      expect(first).toEqual(
        expect.objectContaining({ activeTools: [], toolChoice: "none" }),
      );
      // Failing telemetry never blocks the step.
      expect(() =>
        stream.experimental_onStepStart({ model: { modelId: "test-model" } }),
      ).not.toThrow();
      expect(onExposed).toHaveBeenCalledWith({
        phase: "final",
        reason: "step",
      });
      expect(state.budgetFinishReason).toBe("step");

      // The provider failed; its replacement goes straight to the final report.
      const replacement = (await createAgentStream(
        "test-model",
        context,
        state,
      )) as any;
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      try {
        mockPruneToolOutputs.mockImplementationOnce(() => {
          throw new Error("transient prepare failure");
        });
        const fallback = await replacement.prepareStep({
          steps: [],
          stepNumber: 0,
          messages: replacement.messages,
        });
        // Without activeTools the SDK would fall back to the stream's tools.
        expect(fallback.activeTools).toEqual([]);
        expect(fallback.toolChoice).toBe("none");
        expect(fallback.maxOutputTokens).toBe(8_000);
        expect(fallback.messages.at(-1).content).toContain(
          '<agent_budget_finish phase="final">',
        );
      } finally {
        errorSpy.mockRestore();
      }
      replacement.experimental_onStepStart({
        model: { modelId: "test-model" },
      });
      expect(onExposed).toHaveBeenCalledTimes(1);
      await replacement.onStepFinish({
        response: { modelId: "test-model" },
        text: "Report.",
        content: [],
        finishReason: "stop",
      });
      // A step-limit final keeps its truthful step-limit attribution.
      expect(state.stoppedDueToStepLimit).toBe(true);
    });

    it("lets a waiting parent call wait_for_agents before its latched final", async () => {
      const onExposed = jest.fn();
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      });
      state.agentStepCount = 20;
      state.budgetFinishReason = "usage";
      const stream = (await createAgentStream(
        "test-model",
        createFinishContext(
          {
            budgetFinish: { onExposed },
            subagentCompletionGate: {
              getState: jest.fn(async () => ({
                activeCount: 1,
                unconsumedSubagentIds: [],
              })),
              markInjected: jest.fn(async () => undefined),
              markConsumed: jest.fn(async () => undefined),
            },
          },
          () => headroom(1),
        ),
        state,
      )) as any;
      const gated = await stream.prepareStep({
        steps: [],
        stepNumber: 0,
        messages: stream.messages,
      });
      expect(gated.toolChoice).toEqual({
        type: "tool",
        toolName: "wait_for_agents",
      });
      expect(gated.maxOutputTokens).toBeUndefined();
      expect(JSON.stringify(gated.messages)).not.toContain(
        "<agent_budget_finish",
      );
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(await anyStopFires(stream)).toBe(false);
      expect(onExposed).not.toHaveBeenCalled();
    });

    it.each([
      ["control without budgetFinish", false, true, "agent"],
      ["a goal run without the wrap-up", true, false, "agent"],
      ["Ask", true, true, "ask"],
    ] as const)(
      "leaves %s unchanged near both limits",
      async (_label, withBudgetFinish, withWrapUp, mode) => {
        const onExposed = jest.fn();
        const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
          usedTokens: 1000,
          maxTokens: 128000,
        });
        state.agentStepCount = 499;
        const stream = (await createAgentStream(
          "test-model",
          createFinishContext(
            {
              mode,
              ...(withBudgetFinish ? { budgetFinish: { onExposed } } : {}),
              ...(withWrapUp ? {} : { limitWrapUp: undefined }),
            },
            () => headroom(1),
          ),
          state,
        )) as any;
        const prepared = await stream.prepareStep({
          steps: [],
          stepNumber: 0,
          messages: stream.messages,
        });
        // Control keeps HAC-265's text-only last step with its usual tools.
        expect(prepared.toolChoice).toBe(
          mode === "agent" && withWrapUp ? "none" : undefined,
        );
        expect(prepared.activeTools).not.toEqual([]);
        expect(prepared.maxOutputTokens).toBeUndefined();
        expect(JSON.stringify(prepared.messages)).not.toContain(
          "<agent_budget_finish",
        );
        stream.experimental_onStepStart({ model: { modelId: "test-model" } });
        expect(onExposed).not.toHaveBeenCalled();
        expect(state.budgetFinishReason).toBeUndefined();
      },
    );
  });

  it("wraps up after an exposed runtime checkpoint and then suppresses it", async () => {
    const onRuntimeExposed = jest.fn();
    const onWrapUpExposed = jest.fn();
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    state.agentStepCount = 480;
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        runtimeCheckpoint: createAgentRuntimeCheckpoint({
          enabled: true,
          maxDurationMs: 1000,
          getElapsedTimeMs: () => 950,
          onExposed: onRuntimeExposed,
        }),
        limitWrapUp: createAgentLimitWrapUp({ onExposed: onWrapUpExposed }),
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;
    const step = { steps: [], stepNumber: 0, messages: stream.messages };
    const firstStep = await stream.prepareStep(step);
    expect(firstStep.system).not.toContain("<agent_runtime_checkpoint>");
    expect(JSON.stringify(firstStep.messages)).toContain(
      "<agent_runtime_checkpoint>",
    );
    stream.experimental_onStepStart({ model: { modelId: "test-model" } });
    const wrapUp = await stream.prepareStep({ ...step, stepNumber: 10 });
    expect(JSON.stringify(wrapUp.messages)).toContain("<agent_limit_wrapup>");
    expect(wrapUp.system).not.toContain("<agent_runtime_checkpoint>");
    expect(JSON.stringify(wrapUp.messages)).not.toContain(
      "<agent_runtime_checkpoint>",
    );
    stream.experimental_onStepStart({ model: { modelId: "test-model" } });
    expect(onRuntimeExposed).toHaveBeenCalledTimes(1);
    expect(onWrapUpExposed).toHaveBeenCalledTimes(1);
  });

  it("records whether the latest completed step produced text", async () => {
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1_000,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        tools: { get_terminal_files: {} },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;
    await stream.onStepFinish({
      response: { modelId: "test-model" },
      text: "Done: report delivered.",
    });
    expect(state.lastStepHasText).toBe(true);
    await stream.onStepFinish({
      response: { modelId: "test-model" },
      text: " ",
      toolCalls: [
        {
          toolCallId: "files-1",
          toolName: "get_terminal_files",
          input: { files: ["/tmp/report.md"] },
        },
      ],
      toolResults: [{ toolCallId: "files-1", output: "delivered" }],
    });
    expect(state.lastStepHasText).toBe(false);
  });

  it.each([[["c"]], [["c", "d"]]])(
    "keeps browser guidance after tool results %j when an exit note moves a steer",
    async (ids: string[]) => {
      let version: string | undefined;
      let notes: Array<{ id: string; text: string }> = [];
      const claim = jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: "turn", text: "Adjust the plan" }])
        .mockResolvedValue([]);
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          sandboxManager: {
            getSandboxType: () => "cloud",
            getSandboxInfo: () => ({
              type: "cloud",
              provider: "e2b",
              sandboxVersion: version,
            }),
            supportsInteractivePty: async () => true,
          },
          steerInbox: createAgentSteerInbox({ claim }),
          getBrowserHandoffNotes: async () => notes,
          writer: { write: jest.fn() },
          usageTracker: {},
          summarizationTracker: {
            hasSummarized: false,
            summarizationCount: 0,
            recordSteer: jest.fn(),
          },
        }) as any,
        state,
      )) as any;
      const messages: ModelMessage[] = [{ role: "user", content: "Inspect" }];
      const steps: any[] = [];
      const prepare = () =>
        stream.prepareStep({
          steps: [...steps],
          stepNumber: steps.length,
          messages: [...messages],
        });
      const append = (...ids: string[]) => {
        const toolCalls = ids.map((toolCallId) => ({
          type: "tool-call" as const,
          toolCallId,
          toolName: "inspect",
          input: {},
        }));
        messages.push({ role: "assistant", content: toolCalls });
        for (const { toolCallId, toolName } of toolCalls) {
          messages.push({
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId,
                toolName,
                output: { type: "text", value: "done" },
              },
            ],
          });
        }
        steps.push({ toolCalls });
      };
      await prepare();
      append("a");
      expect((await prepare()).messages.at(-1).content).toBe("Adjust the plan");
      append("b");
      version = "v13";
      const attached = await prepare();
      expect(attached.messages.at(-1).content).toContain(
        "agent-browser 0.39.3",
      );
      append(...ids);
      notes = [{ id: "exit", text: "Finished handoff" }];
      const next = await prepare();
      expect(next.messages).toEqual([
        ...messages,
        attached.messages.at(-1),
        { role: "user", content: "Finished handoff" },
        { role: "user", content: "Adjust the plan" },
      ]);
      const priorLength = messages.length;
      append("later");
      expect((await prepare()).messages).toEqual([
        ...next.messages,
        ...messages.slice(priorLength),
      ]);
    },
  );

  it("refreshes browser guidance after lazy attachment and when the workspace changes", async () => {
    let version: string | undefined;
    const manager = {
      getSandboxType: () => "cloud",
      getSandboxInfo: () => ({
        type: "cloud",
        provider: "e2b",
        sandboxVersion: version,
      }),
      supportsInteractivePty: async () => true,
    };
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    const context = createTestStreamContext({
      sandboxManager: manager,
      cloudNetworkPrompt: async () => "\nNetwork policy stays present.\n",
      usageTracker: {},
      summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
    });
    const stream = (await createAgentStream(
      "test-model",
      context as any,
      state,
    )) as any;
    expect(stream.system).not.toContain("<agent_browser_runtime>");
    expect(stream.system).toContain("Network policy stays present");
    const prepare = (messages = stream.messages) =>
      stream.prepareStep({
        steps: [],
        stepNumber: 0,
        messages,
      });
    version = "v12";
    const legacy = await prepare();
    // System prompt stays byte-identical across lazy sandbox attachment to
    // preserve Step-0 -> Step-1 KV prompt caching; browser guidance is
    // injected as an anchored user message instead.
    expect(legacy.system).toBe(stream.system);
    expect(JSON.stringify(legacy.messages)).toContain("workspace is v12");
    expect(JSON.stringify(legacy.messages)).not.toContain(
      "agent-browser 0.39.3",
    );
    version = "v13";
    const upgraded = await prepare();
    expect(upgraded.system).toBe(stream.system);
    expect(JSON.stringify(upgraded.messages)).toContain("agent-browser 0.39.3");
    expect(JSON.stringify(upgraded.messages)).toContain(
      "socket and PID files disappear",
    );
    expect(JSON.stringify(upgraded.messages)).not.toContain("workspace is v12");
    // On subsequent steps with unchanged v13, the injected guidance stays
    // anchored at the same prefix position so later messages append cleanly.
    const nextStep = await prepare([
      ...stream.messages,
      { role: "assistant", content: [{ type: "text", text: "step 1" }] },
    ]);
    expect(nextStep.system).toBe(stream.system);
    expect(nextStep.messages.slice(0, upgraded.messages.length)).toEqual(
      upgraded.messages,
    );
    version = undefined;
    const detached = await prepare();
    expect(detached.system).toBe(stream.system);
    expect(JSON.stringify(detached.messages)).not.toContain(
      "<agent_browser_runtime>",
    );
  });

  it("keeps cache_stable_history_v1 eligible on Cloud Agent when cloudNetworkPrompt is present and E2B attaches at step 1", async () => {
    mockHistoryFlag.mockResolvedValue(true);
    let sandboxVersion: string | undefined;
    const modelId = "deepseek/deepseek-v4.1-flash-1017";
    const state = initAgentStreamState([uiMessage("initial", "Scan target")], {
      usedTokens: 100,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "model",
      createTestStreamContext({
        trackedProvider: { languageModel: () => ({ modelId }) },
        cloudNetworkPrompt: async () =>
          "\n\n<cloud_network_settings>\nSaved access: Internet access.\n</cloud_network_settings>",
        sandboxManager: {
          getSandboxType: () => "cloud",
          getSandboxInfo: () => ({
            type: "cloud",
            provider: "e2b",
            sandboxVersion,
          }),
          supportsInteractivePty: async () => true,
        },
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;

    expect(state.cacheHistoryTelemetry).toMatchObject({
      eligible: true,
      assignment: "treatment",
    });
    const step0System = stream.system;
    expect(step0System).toContain("Saved access: Internet access.");
    expect(step0System).not.toContain("<agent_browser_runtime>");

    // Simulate E2B booting v13 after step 0: system stays identical and
    // history replay appends browser guidance without falling back.
    sandboxVersion = "v13";
    const step1 = await stream.prepareStep({
      steps: [],
      stepNumber: 1,
      messages: [
        ...stream.messages,
        { role: "assistant", content: [{ type: "text", text: "booted" }] },
      ],
    });
    expect(step1.system).toBe(step0System);
    expect(JSON.stringify(step1.messages)).toContain("agent-browser 0.39.3");
    expect(state.cacheHistoryTelemetry?.fallback).toBeUndefined();
  });

  it.each([
    ["ask", "cloud", "e2b", "v13"],
    ["agent", "desktop", undefined, "v13"],
    ["agent", "remote-connection", undefined, "v13"],
    ["agent", "cloud", "daytona", "v13"],
    ["agent", "cloud", "e2b", "v14"],
  ])(
    "does not assume E2B browser capabilities for %s / %s / %s / %s",
    async (mode, type, provider, sandboxVersion) => {
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          mode,
          sandboxManager: {
            getSandboxType: () => type,
            getSandboxInfo: () => ({ type, provider, sandboxVersion }),
            supportsInteractivePty: async () => true,
          },
          usageTracker: {},
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        }) as any,
        state,
      )) as any;
      expect(stream.system).not.toContain("<agent_browser_runtime>");
      expect(
        (
          await stream.prepareStep({
            steps: [],
            stepNumber: 0,
            messages: stream.messages,
          })
        ).system,
      ).not.toContain("<agent_browser_runtime>");
    },
  );

  it("injects extended browser guidance on demand without mutating system or shifting prior anchors when E2B boots", async () => {
    let version: string | undefined;
    const state = initAgentStreamState(
      [uiMessage("initial", "Open the login page and test for DOM XSS")],
      { usedTokens: 100, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        sandboxManager: {
          getSandboxType: () => "cloud",
          getSandboxInfo: () => ({
            type: "cloud",
            provider: "e2b",
            sandboxVersion: version,
          }),
          supportsInteractivePty: async () => true,
        },
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;

    expect(stream.system).not.toContain("<agent_browser_details>");
    const step0 = await stream.prepareStep({
      steps: [],
      stepNumber: 0,
      messages: stream.messages,
    });
    expect(step0.system).toBe(stream.system);
    expect(JSON.stringify(step0.messages)).toContain("<agent_browser_details>");
    expect(JSON.stringify(step0.messages)).not.toContain(
      "<agent_browser_runtime>",
    );

    // E2B v13 boots at step 1: the step 0 prefix stays intact and runtime
    // guidance appends at its own later anchor.
    version = "v13";
    const step1 = await stream.prepareStep({
      steps: [],
      stepNumber: 1,
      messages: [
        ...stream.messages,
        { role: "assistant", content: [{ type: "text", text: "booted" }] },
      ],
    });
    expect(step1.system).toBe(stream.system);
    expect(step1.messages.slice(0, step0.messages.length)).toEqual(
      step0.messages,
    );
    expect(JSON.stringify(step1.messages)).toContain("<agent_browser_runtime>");
  });

  it("compacts free Ask history with the context meter disabled", async () => {
    const { generateSummaryText, buildSummaryMessage } = jest.requireActual(
      "@/lib/chat/summarization/helpers",
    );
    const { getSummaryInputMaxTokens } = jest.requireActual(
      "@/lib/chat/summarization/constants",
    );
    const sourceText =
      "The verified lab marker is ABC. " +
      "Earlier verified context. ".repeat(4000);
    const original = uiMessage("owned-history", sourceText);
    const state = initAgentStreamState([original], {
      usedTokens: 0,
      maxTokens: 0,
    });
    state.lastStepInputTokens =
      getSummarizationThresholdTokens(MAX_TOKENS_FREE) + 1;
    mockGetProviderPromptPressure.mockReturnValue(null);
    mockSummaryGenerateText.mockResolvedValue({
      text: "Keep the verified lab marker ABC and continue.",
      finishReason: "stop",
      usage: { inputTokens: 100, outputTokens: 10 },
    });
    // Keep the real source-history budget guard and provider-request preparation.
    // Only the external generation and summary orchestration are controlled here.
    mockCompactModelMessagesInRun.mockImplementation(async (options) => {
      const summary = await generateSummaryText(
        [],
        { modelId: "test-summary" },
        options.mode,
        options.chatSystemPrompt,
        false,
        undefined,
        undefined,
        options.abortSignal,
        options.modelMessages,
        getSummaryInputMaxTokens(options.maxTokens),
      );
      return {
        summaryMessage: buildSummaryMessage(summary.text),
        summaryText: summary.text,
        summarizationUsage: summary.usage,
      };
    });
    const context = createTestStreamContext({
      mode: "ask",
      subscription: "free",
      contextUsageOn: false,
      ctxSystemTokens: 0,
      ctxMaxTokens: 0,
      usageTracker: {},
      summarizationTracker: {
        hasSummarized: false,
        summarizationCount: 0,
        recordSummarization: jest.fn(),
        recordSummarizationUsage: jest.fn(),
      },
    });
    const stream = (await createAgentStream(
      "test-model",
      context as any,
      state,
    )) as any;
    const prepared = await stream.prepareStep({
      stepNumber: 1,
      steps: [{ toolResults: [] }],
      messages: [
        { role: "user", content: sourceText },
        { role: "user", content: "Continue verification." },
      ],
    });
    expect(mockSummaryGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ content: sourceText }),
        ]),
      }),
    );
    expect(JSON.stringify(prepared.messages)).toContain(
      "Keep the verified lab marker ABC and continue.",
    );
    expect(state.finalMessages).toEqual([original]);
    expect(context.contextUsageOn).toBe(false);
    expect(state.ctxUsage.maxTokens).toBe(0);
  });

  it.each([
    { mode: "agent", modelName: "test-model", authorized: true },
    { mode: "agent", modelName: "test-model", authorized: false },
    { mode: "agent", modelName: "model-inference-cyber", authorized: true },
    { mode: "ask", modelName: "test-model", authorized: true },
  ])(
    "preserves history and authorization on recovery: $mode/$modelName/authorized=$authorized",
    async ({ mode, modelName, authorized }) => {
      const sdk = jest.requireActual("ai");
      const wrap = jest.mocked(require("ai").wrapLanguageModel);
      wrap.mockImplementation(sdk.wrapLanguageModel);
      try {
        mockGetProviderPromptPressure.mockReturnValue(null);
        const original = uiMessage("original", "old evidence ".repeat(1000));
        const saved = structuredClone(original);
        const state = initAgentStreamState([original], {
          usedTokens: 4000,
          maxTokens: 128000,
        });
        state.sourceUiMessages = [original];
        const recordSummaryStep = jest.fn();
        const tracker = {
          hasSummarized: false,
          summarizationCount: 0,
          recordSummarization(step: number) {
            recordSummaryStep(step);
            this.hasSummarized = true;
            this.summarizationCount++;
          },
          recordSummarizationUsage: jest.fn(),
        };
        mockCompactModelMessagesInRun.mockResolvedValue({
          summaryMessage: uiMessage(
            "summary",
            "<context_summary>Completed inspection found marker ABC. Continue verification.</context_summary>",
          ),
          summarizationUsage: { inputTokens: 10, outputTokens: 2 },
        });
        const rejected = Object.assign(
          new Error("Content-Length exceeds 5242880 byte limit"),
          { statusCode: 413 },
        );
        const doStream = jest
          .fn()
          .mockRejectedValueOnce(rejected)
          .mockImplementation(async () => ({
            stream: new ReadableStream({
              start(controller) {
                controller.close();
              },
            }),
          }));
        const model = {
          specificationVersion: "v3",
          provider: "test",
          modelId: "test-model",
          supportedUrls: {},
          doGenerate: jest.fn(),
          doStream,
        };
        const recordModelCall = jest.fn();
        let handoffReadCount = 0;
        const stream = (await createAgentStream(
          modelName,
          createTestStreamContext({
            mode,
            selectedModelOverride: mode === "agent" ? "hackerai-max" : "auto",
            platformAuthorized: authorized,
            getBrowserHandoffNotes: async () => [
              {
                id: "handoff-recovery",
                text: "HANDOFF: keep my selected account.",
              },
              ...(++handoffReadCount > 1
                ? [
                    {
                      id: "handoff-late",
                      text: "LATE HANDOFF: preserve this new update.",
                    },
                  ]
                : []),
            ],
            trackedProvider: { languageModel: () => model },
            usageTracker: { recordModelCall },
            summarizationTracker: tracker,
          }) as any,
          state,
        )) as any;
        const raw: ModelMessage[] = [
          { role: "user", content: "old evidence ".repeat(1000) },
        ];
        const prepared = await stream.prepareStep({ steps: [], messages: raw });
        stream.experimental_onStepStart({
          model: prepared.model ?? stream.model,
        });
        if (mode === "agent") expect(recordModelCall).not.toHaveBeenCalled();
        const request = (prepared.model ?? stream.model).doStream({
          prompt: [
            { role: "system", content: "system" },
            { role: "user", content: [{ type: "text", text: raw[0].content }] },
          ],
        });
        if (mode === "ask") {
          await expect(request).rejects.toBe(rejected);
          expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();
        } else {
          await request;
          expect(doStream).toHaveBeenCalledTimes(2);
          expect(recordModelCall).toHaveBeenCalledTimes(2);

          const retryText = JSON.stringify(doStream.mock.calls[1][0].prompt);
          expect(retryText).toContain("HANDOFF: keep my selected account.");
          expect(
            retryText.indexOf("Completed inspection found marker ABC"),
          ).toBeLessThan(
            retryText.indexOf("HANDOFF: keep my selected account."),
          );
          expect(retryText).toContain(
            "LATE HANDOFF: preserve this new update.",
          );
          if (authorized && modelName !== "model-inference-cyber") {
            expect(retryText).toContain(PLATFORM_AUTHORIZATION_ANNOTATION);
          } else {
            expect(retryText).not.toContain("<platform_authorization>");
          }
          expect(tracker.recordSummarizationUsage).toHaveBeenCalledTimes(1);
          expect(tracker.summarizationCount).toBe(1);
          expect(recordSummaryStep).toHaveBeenCalledWith(0);
          expect(mockCompactModelMessagesInRun).toHaveBeenCalledWith(
            expect.objectContaining({
              transcriptModelMessages: raw,
              sourceUiMessages: [saved],
            }),
          );
          // Request-size recovery keeps the default checkpoint instruction.
          for (const [options] of mockCompactModelMessagesInRun.mock.calls)
            expect(options).not.toHaveProperty("foregroundPromptExperiment");
          const next: ModelMessage = {
            role: "assistant",
            content: "new verification after recovery",
          };
          const following = await stream.prepareStep({
            steps: [{ toolResults: [], response: { messages: [next] } }],
            messages: [...raw, next],
          });
          const content = JSON.stringify(following.messages);
          expect(content).toContain("Completed inspection found marker ABC");
          expect(content).toContain("new verification after recovery");
          expect(content).not.toContain("old evidence old evidence");
          expect(
            content.match(/HANDOFF: keep my selected account./g),
          ).toHaveLength(1);
          expect(
            content.match(/LATE HANDOFF: preserve this new update./g),
          ).toHaveLength(1);
        }
        expect(state.finalMessages).toEqual([saved]);
        expect(state.sourceUiMessages).toEqual([saved]);
      } finally {
        wrap.mockImplementation(({ model }: any) => model);
      }
    },
  );

  it.each([
    { mode: "agent", modelName: "model-glm-5.3-flash", recovers: true },
    { mode: "agent", modelName: "model-glm-5.3-flash-pro", recovers: false },
    { mode: "ask", modelName: "model-glm-5.3-flash", recovers: false },
  ])(
    "admits GLM Flash downloaded-image recovery only for Agent's configured key: $mode/$modelName",
    async ({ mode, modelName, recovers }) => {
      const sdk = jest.requireActual("ai");
      const wrap = jest.mocked(require("ai").wrapLanguageModel);
      wrap.mockImplementation(sdk.wrapLanguageModel);
      try {
        mockGetProviderPromptPressure.mockReturnValue(null);
        // Declines generic compaction where this file's error mocks admit it.
        mockCompactModelMessagesInRun.mockResolvedValue(null);
        const original = uiMessage("original", "Review these screenshots.");
        const state = initAgentStreamState([original], {
          usedTokens: 4000,
          maxTokens: 128000,
        });
        const rejected = new sdk.APICallError({
          message: "Downloaded image content cannot exceed 30 MB",
          url: "https://openrouter.ai/api/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 413,
        });
        const doStream = jest
          .fn()
          .mockRejectedValueOnce(rejected)
          .mockImplementation(async () => ({
            stream: new ReadableStream({
              start(controller) {
                controller.close();
              },
            }),
          }));
        const model = {
          specificationVersion: "v3",
          provider: "openrouter",
          modelId: "z-ai/glm-5.3-flash",
          supportedUrls: {},
          doGenerate: jest.fn(),
          doStream,
        };
        const stream = (await createAgentStream(
          modelName,
          createTestStreamContext({
            mode,
            trackedProvider: { languageModel: () => model },
            usageTracker: {},
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
              recordSummarization: jest.fn(),
              recordSummarizationUsage: jest.fn(),
            },
          }) as any,
          state,
        )) as any;
        const prepared = await stream.prepareStep({
          steps: [],
          messages: [{ role: "user", content: "Review these screenshots." }],
        });
        const images = Array.from({ length: 14 }, (_, i) => ({
          type: "file",
          mediaType: "image/png",
          data: new URL(`https://files.example.test/u/img-${i + 1}.png`),
        }));
        const params = {
          prompt: [
            { role: "system", content: "system" },
            {
              role: "user",
              content: [{ type: "text", text: "Review these." }, ...images],
            },
          ],
        };
        const urls = (call: number) =>
          doStream.mock.calls[call][0].prompt[1].content
            .filter((part: { type: string }) => part.type === "file")
            .map((part: { data: URL }) => part.data.href);
        const wrapped = prepared.model ?? stream.model;
        if (!recovers) {
          await expect(wrapped.doStream(params)).rejects.toBe(rejected);
          expect(doStream).toHaveBeenCalledTimes(1);
          expect(state.requestSizeRecovery?.imageDownload).toBeUndefined();
          return;
        }
        await wrapped.doStream(params);
        expect(doStream).toHaveBeenCalledTimes(2);
        expect(urls(1)).toEqual(images.slice(10).map((part) => part.data.href));
        expect(state.requestSizeRecovery?.imageDownload).toEqual({
          stage: "retry_stream_returned",
          omittedCount: 10,
          model: "model-glm-5.3-flash",
        });
        expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();
        // The transcript keeps the originals; later same-model calls keep the cap.
        expect(state.finalMessages).toEqual([original]);
        await wrapped.doStream(params);
        expect(doStream).toHaveBeenCalledTimes(3);
        expect(urls(2)).toEqual(urls(1));
      } finally {
        wrap.mockImplementation(({ model }: any) => model);
      }
    },
  );

  describe("Inference request-size compaction memory state", () => {
    const setup = (modelName: string) => {
      const sdk = jest.requireActual("ai");
      jest
        .mocked(require("ai").wrapLanguageModel)
        .mockImplementation(sdk.wrapLanguageModel);
      mockGetProviderPromptPressure.mockReturnValue(null);
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_compaction",
        chatId: "chat",
        userId: "user",
        emit,
        readCgroupMemory: () => ({}),
      });
      // Read state through the worker's existing forced checkpoint export.
      const sample = () => {
        telemetry.checkpoint({ phase: "provider_request", force: true });
        return (emit.mock.calls.at(-1)?.[0]
          ?.inference_request_size_compaction ?? "absent") as
          Record<string, unknown> | "absent";
      };
      const samples: Record<string, unknown> = {};
      const rejected = Object.assign(
        new Error("Content-Length exceeds 5242880 byte limit"),
        { statusCode: 413 },
      );
      const doStream = jest
        .fn()
        .mockRejectedValueOnce(rejected)
        .mockImplementation(async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
        }));
      const model = {
        specificationVersion: "v3",
        provider: "test",
        modelId: "test-model",
        supportedUrls: {},
        doGenerate: jest.fn(),
        doStream,
      };
      const original = uiMessage("original", "old evidence ".repeat(1000));
      const state = initAgentStreamState([original], {
        usedTokens: 4000,
        maxTokens: 128000,
      });
      const start = async (overrides: Record<string, unknown> = {}) => {
        const stream = (await createAgentStream(
          modelName,
          createTestStreamContext({
            selectedModelOverride: "hackerai-max",
            onMemoryActivity: (activity: AgentMemoryActivity) =>
              telemetry.recordActivity(activity),
            checkBudgetBeforeStep: async () => {
              samples.budget ??= sample();
            },
            getBrowserHandoffNotes: async () => {
              samples.handoff = sample();
              return [];
            },
            trackedProvider: { languageModel: () => model },
            usageTracker: { recordModelCall: jest.fn() },
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
              recordSummarization: jest.fn(),
              recordSummarizationUsage: jest.fn(),
            },
            ...overrides,
          }) as any,
          state,
        )) as any;
        const raw: ModelMessage[] = [
          { role: "user", content: "old evidence ".repeat(1000) },
        ];
        const prepared = await stream.prepareStep({ steps: [], messages: raw });
        // Budget checks from step preparation are not compaction samples.
        delete samples.budget;
        stream.experimental_onStepStart({
          model: prepared.model ?? stream.model,
        });
        return (prepared.model ?? stream.model).doStream({
          maxOutputTokens: prepared.maxOutputTokens,
          prompt: [
            { role: "system", content: "system" },
            { role: "user", content: [{ type: "text", text: raw[0].content }] },
          ],
        });
      };
      return { sample, samples, start, rejected, doStream };
    };

    afterEach(() => {
      jest
        .mocked(require("ai").wrapLanguageModel)
        .mockImplementation(({ model }: any) => model);
    });

    it("prices the shorter provider retry after paying for its summary", async () => {
      const { start, doStream } = setup("test-model");
      mockCompactModelMessagesInRun.mockResolvedValueOnce({
        summaryMessage: uiMessage("summary", "Saved progress"),
        summarizationUsage: {
          inputTokens: 100,
          outputTokens: 20,
          cost: 0.0025,
        },
      });
      const budget = compactionBudget(140);
      budget.usageTracker.addTitleGenerationCost(0.0025);
      await start(budget);
      expect(
        doStream.mock.calls.map(([request]) => request.maxOutputTokens),
      ).toEqual([3800, 1400]);
    });

    it("distinguishes pending stages and receipts, then ignores a late transcript completion", async () => {
      const { sample, samples, start } = setup("model-inference-cyber");
      let completeTranscript: (() => void) | undefined;
      mockCompactModelMessagesInRun.mockImplementationOnce(
        async ({ onPhaseDuration }) => {
          samples.outstanding = sample();
          onPhaseDuration?.("summary_generation", 5);
          samples.summaryObserved = sample();
          completeTranscript = () => onPhaseDuration?.("transcript_saving", 9);
          return {
            summaryMessage: uiMessage(
              "summary",
              "<context_summary>Compacted</context_summary>",
            ),
            summarizationUsage: {},
          };
        },
      );

      await start();

      const snapshot = (
        stage: string,
        summary: string,
        transcript: string,
      ) => ({
        version: 1,
        stage,
        summary_generation_completion: summary,
        transcript_saving_completion: transcript,
      });
      expect(samples).toEqual({
        budget: snapshot("preparing_inputs", "not_observed", "not_observed"),
        outstanding: snapshot(
          "compaction_outstanding",
          "not_observed",
          "not_observed",
        ),
        summaryObserved: snapshot(
          "compaction_outstanding",
          "observed",
          "not_observed",
        ),
        handoff: snapshot("handling_result", "observed", "not_observed"),
      });
      expect(sample()).toBe("absent");
      // The background transcript save settles after the call returned.
      completeTranscript!();
      expect(sample()).toBe("absent");
    });

    it("clears on compaction failure and preserves the original error", async () => {
      const { sample, samples, start } = setup("model-inference-cyber");
      const failure = new Error("compaction failed");
      mockCompactModelMessagesInRun.mockImplementationOnce(
        async ({ onPhaseDuration }) => {
          onPhaseDuration?.("transcript_saving", 3);
          samples.transcriptObserved = sample();
          onPhaseDuration?.("summary_generation", 5);
          throw failure;
        },
      );

      await expect(start()).rejects.toBe(failure);
      expect(samples.transcriptObserved).toEqual({
        version: 1,
        stage: "compaction_outstanding",
        summary_generation_completion: "not_observed",
        transcript_saving_completion: "observed",
      });
      expect(sample()).toBe("absent");
    });

    it("adds nothing and passes no phase observer for other models", async () => {
      const { sample, samples, start } = setup("test-model");
      mockCompactModelMessagesInRun.mockImplementationOnce(async () => {
        samples.outstanding = sample();
        return {
          summaryMessage: uiMessage(
            "summary",
            "<context_summary>Compacted</context_summary>",
          ),
          summarizationUsage: {},
        };
      });

      await start();

      expect(
        mockCompactModelMessagesInRun.mock.calls[0]?.[0]?.onPhaseDuration,
      ).toBeUndefined();
      expect(samples).toEqual({
        budget: "absent",
        outstanding: "absent",
        handoff: "absent",
      });
    });
  });

  it.each([
    { modelName: "model-inference-cyber", expected: true },
    { modelName: "test-model", expected: false },
  ])(
    "buckets the actual Inference request's inline user images: $modelName",
    async ({ modelName, expected }) => {
      const sdk = jest.requireActual("ai");
      const wrap = jest.mocked(require("ai").wrapLanguageModel);
      wrap.mockImplementation(sdk.wrapLanguageModel);
      try {
        mockGetProviderPromptPressure.mockReturnValue(null);
        const emit = jest.fn();
        const telemetry = new AgentLongMemoryTelemetry({
          runId: "run_images",
          chatId: "chat",
          userId: "user",
          emit,
          readCgroupMemory: () => ({}),
        });
        const sample = () => {
          telemetry.checkpoint({ phase: "provider_request", force: true });
          return (emit.mock.calls.at(-1)?.[0]
            ?.inference_user_inline_image_bytes_v1 ?? "absent") as string;
        };
        const samples: string[] = [];
        mockCompactModelMessagesInRun.mockImplementationOnce(async () => {
          samples.push(sample());
          return {
            summaryMessage: uiMessage(
              "summary",
              "<context_summary>Compacted</context_summary>",
            ),
            summarizationUsage: {},
          };
        });
        const doStream = jest
          .fn()
          .mockImplementationOnce(async () => {
            samples.push(sample());
            throw Object.assign(
              new Error("Content-Length exceeds 5242880 byte limit"),
              { statusCode: 413 },
            );
          })
          .mockImplementation(async () => {
            samples.push(sample());
            return {
              stream: new ReadableStream({
                start(controller) {
                  controller.close();
                },
              }),
            };
          });
        const model = {
          specificationVersion: "v3",
          provider: "test",
          modelId: "test-model",
          supportedUrls: {},
          doGenerate: jest.fn(),
          doStream,
        };
        const state = initAgentStreamState(
          [uiMessage("original", "old evidence ".repeat(1000))],
          { usedTokens: 4000, maxTokens: 128000 },
        );
        const stream = (await createAgentStream(
          modelName,
          createTestStreamContext({
            selectedModelOverride: "hackerai-max",
            onMemoryActivity: (activity: AgentMemoryActivity) =>
              telemetry.recordActivity(activity),
            trackedProvider: { languageModel: () => model },
            usageTracker: { recordModelCall: jest.fn() },
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
              recordSummarization: jest.fn(),
              recordSummarizationUsage: jest.fn(),
            },
          }) as any,
          state,
        )) as any;
        const raw: ModelMessage[] = [
          { role: "user", content: "old evidence ".repeat(1000) },
        ];
        const prepared = await stream.prepareStep({ steps: [], messages: raw });
        stream.experimental_onStepStart({
          model: prepared.model ?? stream.model,
        });
        // Converted shape: the SDK already downloaded these URL images.

        await (prepared.model ?? stream.model).doStream({
          prompt: [
            { role: "system", content: "system" },
            {
              role: "user",
              content: [
                { type: "text", text: raw[0].content },
                ...[128, 256].map((size) => ({
                  type: "file",
                  mediaType: "image/png",
                  data: new Uint8Array(size),
                })),
              ],
            },
          ],
        });
        samples.push(sample());
        await stream.prepareStep({
          steps: [{ toolResults: [], response: { messages: [] } }],
          messages: raw,
        });
        samples.push(sample());

        expect(samples).toEqual(
          expected
            ? // Rejected original, compaction, text-only replacement, after
              // return, next step.
              ["under_8_mib", "absent", "absent", "absent", "absent"]
            : Array(5).fill("absent"),
        );
        expect(doStream).toHaveBeenCalledTimes(2);
      } finally {
        wrap.mockImplementation(({ model }: any) => model);
      }
    },
  );

  it.each(
    [
      { enabled: false, tokens: 190_000 },
      { enabled: true, tokens: 190_000 },
      { enabled: true, tokens: 10_000 },
    ].flatMap((settings) =>
      (["hackerai-max", "hackerai-pro"] as const).map((selection) => ({
        ...settings,
        selection,
      })),
    ),
  )(
    "keeps the three-step $selection schedule with enabled=$enabled and tokens=$tokens",
    async ({ enabled, tokens, selection }) => {
      mockGetProviderPromptPressure.mockReturnValue(null);
      const text = " ordinary".repeat(tokens);
      const state = initAgentStreamState([uiMessage("initial", text)], {
        usedTokens: tokens + 100,
        maxTokens: 200_000,
      });
      const baseline =
        selection === "hackerai-pro"
          ? "model-deepseek-v4.1-flash-1214-pro"
          : "model-grok-4.6";
      const ids: Record<string, string> = {
        "model-deepseek-v4.1-flash-1214-pro":
          "deepseek/deepseek-v4.1-flash-1017",
        "model-inference-cyber": "deepseek-v4.1-flash-1017-cyber",
        "model-grok-4.6": "x-ai/grok-4.6",
      };
      const stream = (await createAgentStream(
        "model-inference-cyber",
        createTestStreamContext({
          agentModelContextEnabled: enabled,
          selectedModelOverride: selection,
          trackedProvider: {
            languageModel: (name: string) => ({ modelId: ids[name] }),
          },
          abliteratedStepRouting: {
            baselineModel: baseline,
            generationStepLimit: 3,
          },
          usageTracker: {},
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        }) as any,
        state,
      )) as any;
      for (let stepNumber = 0; stepNumber < 4; stepNumber++) {
        const prepared = await stream.prepareStep({
          steps: Array.from({ length: stepNumber }, () => ({})),
          stepNumber,
          messages: [{ role: "user", content: text }],
        });
        expect(prepared.model.modelId).toBe(
          stepNumber < 3 ? "deepseek-v4.1-flash-1017-cyber" : ids[baseline],
        );
        // Inference's verified 1.04M window, less output, halved.
        if (enabled && stepNumber < 3)
          expect(state.ctxUsage.maxTokens).toBe(504_000);
      }
    },
  );

  it("compacts an oversized restored prefix before the first provider step when UI usage is small", async () => {
    mockGetProviderPromptPressure.mockReturnValue(null);
    mockHistoryFlag.mockResolvedValue(true);
    // Paid Auto stays route-aware; a new, unverified DeepSeek ID (history is
    // DeepSeek-only) keeps the baseline budget. A restored prefix over 480K
    // would exceed the history byte cap.
    const model = "deepseek/deepseek-v4-unverified";
    const source: ModelMessage[] = [
      { role: "user", content: "Original request" },
    ];
    const retained = " a".repeat(MAX_TOKENS_PAID + 10_000);
    const identity = historyDigest({
      version: 1,
      model,
      mode: "agent",
      subscription: "pro",
      authorization: false,
      notesEnabled: false,
      system: "system",
      tools: [],
    });
    mockLoadHistory.mockResolvedValue({
      revision: 2,
      payload: JSON.stringify({
        version: 1,
        identity,
        source: sourceMessageDigests(source),
        system: "system",
        messages: [...source, { role: "user", content: retained }],
      }),
    });
    mockRunSummarizationStep.mockImplementation(async (options) =>
      options.preparedInputTokens >
      getSummarizationThresholdTokens(options.ctxMaxTokens)
        ? {
            summarizationAttempted: true,
            needsSummarization: true,
            summarizedMessages: [
              uiMessage(
                "checkpoint",
                "<context_summary>Verified checkpoint</context_summary>",
              ),
            ],
            summarizationUsage: {},
          }
        : { summarizationAttempted: false, needsSummarization: false },
    );
    const state = initAgentStreamState(
      [uiMessage("old", "Original request"), uiMessage("new", "Next question")],
      { usedTokens: 100, maxTokens: MAX_TOKENS_PAID },
    );
    const stream = (await createAgentStream(
      "model-deepseek-v4-flash-0731",
      createTestStreamContext({
        trackedProvider: { languageModel: () => ({ modelId: model }) },
        usageTracker: {},
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSummarization: jest.fn(),
        },
      }) as any,
      state,
    )) as any;
    expect(JSON.stringify(stream.messages).includes(retained)).toBe(true);

    const prepared = await stream.prepareStep({
      steps: [],
      stepNumber: 0,
      messages: stream.messages,
    });

    expect(mockRunSummarizationStep).toHaveBeenCalledTimes(1);
    expect(
      JSON.stringify(
        mockRunSummarizationStep.mock.calls[0][0].modelMessages,
      ).includes(retained),
    ).toBe(true);
    expect(JSON.stringify(prepared.messages)).toContain("Verified checkpoint");
    expect(JSON.stringify(prepared.messages).includes(retained)).toBe(false);
    expect(prepared.system).toBe("system");
    expect(mockRunSummarizationStep.mock.calls[0][0].ctxMaxTokens).toBe(
      MAX_TOKENS_PAID,
    );
    expect(state.ctxUsage.maxTokens).toBe(MAX_TOKENS_PAID);
  });

  it("keeps the exact unpruned startup estimate for history replay", async () => {
    mockGetProviderPromptPressure.mockReturnValue(null);
    mockHistoryFlag.mockResolvedValue(true);
    const threshold = getSummarizationThresholdTokens(MAX_TOKENS_PAID);
    const large = " ordinary".repeat(threshold + 10_000);
    mockRunSummarizationStep.mockResolvedValue({
      summarizationAttempted: true,
      needsSummarization: true,
      summarizedMessages: [
        uiMessage(
          "checkpoint",
          "<context_summary>Verified checkpoint</context_summary>",
        ),
      ],
      summarizationUsage: {},
    });
    const state = initAgentStreamState(
      [uiMessage("old", large), uiMessage("new", "Next question")],
      { usedTokens: 100, maxTokens: MAX_TOKENS_PAID },
    );
    const stream = (await createAgentStream(
      "model-deepseek-v4-flash-0731",
      createTestStreamContext({
        trackedProvider: {
          languageModel: () => ({ modelId: "deepseek/deepseek-v4-unverified" }),
        },
        usageTracker: {},
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSummarization: jest.fn(),
        },
      }) as any,
      state,
    )) as any;

    const prepared = await stream.prepareStep({
      steps: [],
      stepNumber: 0,
      messages: stream.messages,
    });

    const options = mockRunSummarizationStep.mock.calls[0][0];
    expect(options.preparedInputTokensAuthoritative).toBe(false);
    const [, event] = jest
      .mocked(phLogger.event)
      .mock.calls.find(([name]) => name === "agent_startup_summary_gate")!;
    expect(event).toMatchObject({
      history_replay: true,
      projection_authoritative: false,
      pruned_tool_output_count: 0,
      gate_would_skip: false,
      initial_input_tokens: options.preparedInputTokens,
    });
    expect(options.preparedInputTokens).toBeGreaterThan(threshold);
    expect(JSON.stringify(prepared.messages)).toContain("Verified checkpoint");
  });

  it.each(["hackerai-max", "hackerai-pro"] as const)(
    "compacts a new oversized tool result after small input for %s",
    async (selection) => {
      mockGetProviderPromptPressure.mockReturnValue(null);
      mockCompactModelMessagesInRun.mockResolvedValue({
        summaryMessage: uiMessage(
          "checkpoint",
          "<context_summary>Keep verified status</context_summary>",
        ),
        summarizationUsage: {},
      });
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 100,
        maxTokens: 200_000,
      });
      state.lastStepInputTokens = 100;
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          agentModelContextEnabled: true,
          selectedModelOverride: selection,
          trackedProvider: {
            languageModel: () => ({ modelId: "z-ai/glm-5.3" }),
          },
          usageTracker: {},
          summarizationTracker: {
            hasSummarized: true,
            summarizationCount: 1,
            recordSummarization: jest.fn(),
            recordSummarizationUsage: jest.fn(),
          },
        }) as any,
        state,
      )) as any;
      const prepared = await stream.prepareStep({
        steps: [{}],
        stepNumber: 1,
        messages: [
          { role: "user", content: "Continue" },
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: "big",
                toolName: "file",
                input: {},
              },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "big",
                toolName: "file",
                output: { type: "text", value: " a".repeat(520_000) },
              },
            ],
          },
        ],
      });
      expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(prepared.messages)).toContain(
        "Keep verified status",
      );
      expect(JSON.stringify(prepared.messages).length).toBeLessThan(100_000);
    },
  );

  it("continues intact after failed proactive compaction when the prepared request still fits", async () => {
    mockGetProviderPromptPressure.mockReturnValue(null);
    mockCompactModelMessagesInRun.mockResolvedValue(null);
    const text = " ordinary".repeat(
      getSummarizationThresholdTokens(MAX_TOKENS_PAID) + 5_000,
    );
    const original = [uiMessage("within-budget", text)];
    const state = initAgentStreamState(original, {
      usedTokens: 100,
      maxTokens: MAX_TOKENS_PAID,
    });
    state.lastStepInputTokens = 100;
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        agentModelContextEnabled: true,
        systemPromptTokens: 100,
        usageTracker: {},
        summarizationTracker: { hasSummarized: true, summarizationCount: 1 },
      }) as any,
      state,
    )) as any;
    const prepared = await stream.prepareStep({
      steps: [{}],
      stepNumber: 3,
      messages: [{ role: "user", content: text }],
    });
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(prepared.messages)).toContain(text);
    expect(state.finalMessages).toEqual(original);
  });

  it.each(["startup", "startup-error", "rolling", "rolling-error"])(
    "stops oversized %s requests when compaction fails without dropping saved history",
    async (phase) => {
      mockGetProviderPromptPressure.mockReturnValue(null);
      const largeText = " ordinary".repeat(MAX_TOKENS_PAID - 10_000);
      const original = [uiMessage("large", largeText)];
      const state = initAgentStreamState(original, {
        usedTokens: MAX_TOKENS_PAID + 10_000,
        maxTokens: MAX_TOKENS_PAID,
      });
      state.lastStepInputTokens = MAX_TOKENS_PAID + 10_000;
      const rolling = phase.startsWith("rolling");
      if (phase === "startup-error") {
        mockRunSummarizationStep.mockRejectedValue(
          new Error("Summary unavailable"),
        );
      } else {
        mockRunSummarizationStep.mockResolvedValue({
          summarizationAttempted: true,
          needsSummarization: false,
        });
      }
      if (phase === "rolling-error") {
        mockCompactModelMessagesInRun.mockRejectedValue(
          new Error("Summary unavailable"),
        );
      } else {
        mockCompactModelMessagesInRun.mockResolvedValue(null);
      }
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          agentModelContextEnabled: true,
          systemPromptTokens: 20_000,
          usageTracker: {},
          summarizationTracker: {
            hasSummarized: rolling,
            summarizationCount: rolling ? 1 : 0,
          },
        }) as any,
        state,
      )) as any;
      await expect(
        stream.prepareStep({
          steps: rolling ? [{}] : [],
          stepNumber: rolling ? 1 : 0,
          messages: [{ role: "user", content: largeText }],
        }),
      ).rejects.toThrow(
        "Conversation could not be compacted to fit the selected model",
      );
      expect(state.finalMessages).toEqual(original);
    },
  );

  describe("context budget projection diagnostics", () => {
    const ANNOTATION_CANARY = "PRIVATE_ANNOTATION_CANARY";
    const IMAGE_CANARY = "PRIVATE_IMAGE_URL_CANARY";
    // 22 + 24 UTF-16 code units.
    const IMAGE_URL = `data:image/png;base64,${IMAGE_CANARY}`;
    const GUARD_MESSAGE =
      "Conversation could not be compacted to fit the selected model. Please retry.";
    const threshold = getSummarizationThresholdTokens(MAX_TOKENS_PAID);
    const stepMessages = [
      { role: "user", content: "Read the synthetic attachment" },
      { role: "assistant", content: "Reading the attachment" },
    ];
    let warn: jest.SpyInstance;

    const budgetWarnings = () =>
      warn.mock.calls
        .map(([value]) => {
          try {
            return typeof value === "string" ? JSON.parse(value) : undefined;
          } catch {
            return undefined;
          }
        })
        .filter((value) => value?.event === "agent_context_budget_exceeded");

    const createRouteAwareStream = async (
      original: UIMessage[],
      summarizationCount = 0,
      extraContext: Record<string, unknown> = {},
    ) => {
      const state = initAgentStreamState(original, {
        usedTokens: 100,
        maxTokens: MAX_TOKENS_PAID,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          agentModelContextEnabled: true,
          trackedProvider: {
            languageModel: () => ({ modelId: "synthetic/provider-model" }),
          },
          usageTracker: {
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
          summarizationTracker: {
            hasSummarized: summarizationCount > 0,
            summarizationCount,
            recordSummarization: jest.fn(),
          },
          ...extraContext,
        }) as any,
        state,
      )) as any;
      return { state, stream };
    };

    // One parsed-file annotation of roughly `words` estimated tokens.
    const fileAnnotations = (words: number, withImage = false) => [
      {
        type: "file",
        file: {
          hash: "synthetic-hash",
          name: "synthetic.pdf",
          content: [
            {
              type: "text",
              text: `${ANNOTATION_CANARY}${" word".repeat(words)}`,
            },
            ...(withImage
              ? [{ type: "image_url", image_url: { url: IMAGE_URL } }]
              : []),
          ],
        },
      },
    ];

    // Source-owned growth: annotations from a finished step are attached to
    // the next prepared request.
    const finishStepWithAnnotations = (
      stream: any,
      annotations = fileAnnotations(MAX_TOKENS_PAID + 10_000, true),
      modelId = "synthetic/provider-model",
    ) =>
      stream.onStepFinish({
        content: [],
        response: { modelId, messages: [] },
        providerMetadata: { openrouter: { annotations } },
        toolCalls: [],
        toolResults: [],
        text: "",
        finishReason: "tool-calls",
      });

    const countCanary = (value: unknown) =>
      JSON.stringify(value).split(ANNOTATION_CANARY).length - 1;

    beforeEach(() => {
      mockGetProviderPromptPressure.mockReturnValue(null);
      warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
      warn.mockRestore();
      mockPruneModelMessages.mockReset();
    });

    it("bounds one failed compaction for annotation growth that cannot fit and explains the guard", async () => {
      const original = [uiMessage("initial", "Read the synthetic attachment")];
      const { state, stream } = await createRouteAwareStream(original);
      await finishStepWithAnnotations(stream);
      // The previous provider request was comfortably below the threshold.
      state.lastStepInputTokens = 136_500;
      mockCompactModelMessagesInRun.mockResolvedValue(null);
      const step = {
        steps: [{ toolResults: [] }],
        stepNumber: 1,
        messages: stepMessages,
      };

      await expect(stream.prepareStep(step)).rejects.toThrow(GUARD_MESSAGE);
      // A retry of the same raw cursor must not spend another summary.
      await expect(stream.prepareStep(step)).rejects.toThrow(GUARD_MESSAGE);

      expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
      // The summarizer receives the rolling history, not the annotation.
      expect(countCanary(mockCompactModelMessagesInRun.mock.calls[0][0])).toBe(
        0,
      );
      expect(mockRunSummarizationStep).not.toHaveBeenCalled();
      expect(state.finalMessages).toEqual(original);
      const warnings = budgetWarnings();
      expect(warnings).toHaveLength(2);
      expect(warnings[1]).toMatchObject({
        compaction_attempt_count: 1,
        unproductive_compaction_count: 1,
      });
      const [warning] = warnings;
      expect(warning).toMatchObject({
        compaction_attempt_count: 1,
        unproductive_compaction_count: 1,
        context_budget_projection_diagnostic_version: 1,
        context_budget_step_index: 1,
        context_budget_decision_source: "rolling_check",
        context_budget_without_file_annotations_status: "measured",
        context_budget_file_annotation_count: 1,
        context_budget_annotation_image_diagnostic_version: 1,
        context_budget_annotation_image_status: "measured",
        context_budget_annotation_image_part_count: 1,
        context_budget_annotation_image_url_chars: 46,
      });
      // The decision counted the attached annotation, so it compacted; the
      // annotation alone still keeps the prepared request above the budget.
      expect(warning.context_budget_decision_input_tokens).toBeGreaterThan(
        threshold,
      );
      expect(warning.estimated_input_tokens).toBeGreaterThan(MAX_TOKENS_PAID);
      expect(
        warning.context_budget_prepared_message_tokens +
          warning.context_budget_system_tokens +
          warning.tool_schema_tokens,
      ).toBe(warning.estimated_input_tokens);
      // Removing only the attached annotations explains the difference.
      expect(
        warning.context_budget_without_file_annotations_message_tokens +
          warning.context_budget_system_tokens,
      ).toBeLessThan(threshold);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(ANNOTATION_CANARY);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(IMAGE_CANARY);
    });

    it("never reports a previous step's decision or measures healthy steps", async () => {
      const { state, stream } = await createRouteAwareStream([
        uiMessage("initial", "Read the synthetic attachment"),
      ]);
      state.lastStepInputTokens = 100;
      await stream.prepareStep({
        steps: [{ toolResults: [] }],
        stepNumber: 1,
        messages: stepMessages,
      });
      // The healthy step evaluated the rolling check but emitted nothing.
      expect(budgetWarnings()).toHaveLength(0);

      await finishStepWithAnnotations(stream);
      // Provider usage short-circuits the rolling estimate on this step.
      state.lastStepInputTokens = MAX_TOKENS_PAID;
      mockCompactModelMessagesInRun.mockResolvedValue(null);
      await expect(
        stream.prepareStep({
          steps: [{ toolResults: [] }, { toolResults: [] }],
          stepNumber: 2,
          messages: [...stepMessages, { role: "user", content: "Continue" }],
        }),
      ).rejects.toThrow(GUARD_MESSAGE);

      expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
      const [warning] = budgetWarnings();
      expect(warning).toMatchObject({
        compaction_attempt_count: 1,
        context_budget_step_index: 2,
        context_budget_decision_source: "not_evaluated",
        context_budget_without_file_annotations_status: "measured",
      });
      expect(warning).not.toHaveProperty(
        "context_budget_decision_input_tokens",
      );
    });

    it("reports the exact startup durable-check input when nothing was attached", async () => {
      const largeText = " ordinary".repeat(MAX_TOKENS_PAID + 10_000);
      const original = [uiMessage("large", largeText)];
      const { state, stream } = await createRouteAwareStream(original);

      await expect(
        stream.prepareStep({
          steps: [],
          stepNumber: 0,
          messages: [{ role: "user", content: largeText }],
        }),
      ).rejects.toThrow(GUARD_MESSAGE);

      expect(mockRunSummarizationStep).toHaveBeenCalledTimes(1);
      const durableInput =
        mockRunSummarizationStep.mock.calls[0][0].preparedInputTokens;
      expect(Number.isSafeInteger(durableInput)).toBe(true);
      // Unprunable oversized history: the authoritative projection still
      // demands a summary, and the unchanged final guard still stops it.
      expect(
        mockRunSummarizationStep.mock.calls[0][0]
          .preparedInputTokensAuthoritative,
      ).toBe(true);
      expect(durableInput).toBeGreaterThan(threshold);
      expect(state.finalMessages).toEqual(original);
      const [warning] = budgetWarnings();
      expect(warning).toMatchObject({
        compaction_attempt_count: 0,
        context_budget_step_index: 0,
        context_budget_decision_source: "durable_check",
        context_budget_decision_input_tokens: durableInput,
        context_budget_without_file_annotations_status: "not_present",
        context_budget_without_file_annotations_message_tokens:
          warning.context_budget_prepared_message_tokens,
        context_budget_annotation_image_status: "not_present",
      });
      expect(warning).not.toHaveProperty(
        "context_budget_file_annotation_count",
      );
      expect(warning).not.toHaveProperty(
        "context_budget_annotation_image_part_count",
      );
      expect(warning).not.toHaveProperty(
        "context_budget_annotation_image_url_chars",
      );
    });

    it("gates the startup summary on the pruned ordinary send and records one bounded comparison", async () => {
      const startupGateEvents = () =>
        jest
          .mocked(phLogger.event)
          .mock.calls.filter(([name]) => name === "agent_startup_summary_gate")
          .map(([, properties]) => properties);
      const toolStep = (id: string, output: string) => [
        { type: "step-start" as const },
        {
          type: "tool-run_terminal_cmd" as const,
          toolCallId: id,
          state: "output-available" as const,
          input: { command: `scan ${id}` },
          output: { stdout: output },
        },
      ];
      // Tool-heavy history: ~310K unpruned tokens, ~85K once the ordinary send
      // prunes the three oldest outputs.
      const original = [
        uiMessage("request", "Scan the synthetic fixture"),
        {
          id: "work",
          role: "assistant",
          parts: [
            ...Array.from({ length: 4 }, (_, n) =>
              toolStep(
                `old-${n}`,
                `OLD_SCAN_${n}${" ordinary".repeat(75_000)}`,
              ),
            ).flat(),
            ...toolStep("recent", `RECENT_SCAN${" ordinary".repeat(10_000)}`),
          ],
        } as UIMessage,
      ];
      const convert = jest.mocked(require("ai").convertToModelMessages);
      const previousConvert = convert.getMockImplementation();
      convert.mockImplementation(
        jest.requireActual("ai").convertToModelMessages,
      );
      mockPruneModelMessages.mockImplementation(
        jest.requireActual("@/lib/chat/compaction/prune-tool-outputs")
          .pruneModelMessages,
      );
      try {
        const { state, stream } = await createRouteAwareStream(original);
        const prepared = await stream.prepareStep({
          steps: [],
          stepNumber: 0,
          messages: stream.messages,
        });

        expect(mockRunSummarizationStep).toHaveBeenCalledTimes(1);
        const options = mockRunSummarizationStep.mock.calls[0][0];
        expect(options.preparedInputTokensAuthoritative).toBe(true);
        expect(options.preparedInputTokens).toBeLessThanOrEqual(threshold);
        // The skipped summary sends the same pruned projection that was gated.
        const sent = JSON.stringify(prepared.messages);
        expect(sent).toContain("RECENT_SCAN");
        expect(sent).not.toContain("OLD_SCAN_0");

        const [event] = startupGateEvents();
        expect(event).toEqual({
          userId: "user",
          chat_id: "chat",
          run_id: undefined,
          initial_input_tokens: expect.any(Number),
          projected_input_tokens: options.preparedInputTokens,
          threshold_tokens: threshold,
          initial_reason_band: "over_lt_1_5x",
          projected_reason_band: "within",
          startup_guard_input_tokens: expect.any(Number),
          pruned_tool_output_count: 3,
          history_replay: false,
          provider_pressure: false,
          projection_authoritative: true,
          gate_would_skip: true,
          $process_person_profile: false,
        });
        expect(event!.initial_input_tokens).toBeGreaterThan(threshold);
        expect(event!.startup_guard_input_tokens).toBeLessThanOrEqual(
          threshold,
        );
        expect(JSON.stringify(event)).not.toMatch(/SCAN|scan|fixture/);

        // A provider retry in the same run checks again but does not record
        // a second comparison.
        const retry = (await createAgentStream(
          "test-model",
          createTestStreamContext({
            agentModelContextEnabled: true,
            trackedProvider: {
              languageModel: () => ({ modelId: "synthetic/provider-model" }),
            },
            usageTracker: {
              setAuthoritativeModelCostForStep: jest.fn(),
              computeCostDollars: () => 0,
            },
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
            },
          }) as any,
          state,
        )) as any;
        await retry.prepareStep({
          steps: [],
          stepNumber: 0,
          messages: retry.messages,
        });
        expect(mockRunSummarizationStep).toHaveBeenCalledTimes(2);
        expect(startupGateEvents()).toHaveLength(1);
      } finally {
        convert.mockImplementation(previousConvert);
        mockPruneModelMessages.mockReset();
      }
    });

    it("keeps a startup notice inside the durable-summary gate projection", async () => {
      const toolStep = (id: string, output: string) => [
        { type: "step-start" as const },
        {
          type: "tool-run_terminal_cmd" as const,
          toolCallId: id,
          state: "output-available" as const,
          input: { command: `scan ${id}` },
          output: { stdout: output },
        },
      ];
      // The recent retained history is just under the summary threshold. The
      // one-shot runtime notice then makes the actual first request exceed the
      // threshold, which the old projection would have missed.
      const original = [
        uiMessage("request", "Scan the synthetic fixture"),
        {
          id: "work",
          role: "assistant",
          parts: [...toolStep("old", `OLD_SCAN${" ordinary".repeat(40_000)}`)],
        } as UIMessage,
        uiMessage("recent", `RECENT_SCAN${" ordinary".repeat(245_000)}`),
      ];
      const runtimeNotice = `runtime checkpoint${" ordinary".repeat(25_000)}`;
      const checkpoint = {
        takeNotice: jest.fn(() => runtimeNotice),
        recordExposure: jest.fn(),
      };
      mockPruneModelMessages.mockImplementation(
        jest.requireActual("@/lib/chat/compaction/prune-tool-outputs")
          .pruneModelMessages,
      );
      mockRunSummarizationStep.mockResolvedValue({
        summarizationAttempted: true,
        needsSummarization: true,
        summarizedMessages: [
          uiMessage(
            "checkpoint",
            "<context_summary>Keep the verified checkpoint</context_summary>",
          ),
        ],
        summarizationUsage: {},
      });

      try {
        const { stream } = await createRouteAwareStream(original, 0, {
          runtimeCheckpoint: checkpoint,
        });
        const prepared = await stream.prepareStep({
          steps: [],
          stepNumber: 0,
          messages: stream.messages,
        });

        const options = mockRunSummarizationStep.mock.calls[0][0];
        expect(options.preparedInputTokensAuthoritative).toBe(true);
        expect(options.preparedInputTokens).toBeGreaterThan(threshold);
        expect(JSON.stringify(prepared.messages)).toContain(
          "Keep the verified checkpoint",
        );

        const [, event] = jest
          .mocked(phLogger.event)
          .mock.calls.find(([name]) => name === "agent_startup_summary_gate")!;
        expect(event).toMatchObject({
          projection_authoritative: true,
          gate_would_skip: false,
        });
        expect(event!.startup_guard_input_tokens).toBeGreaterThan(threshold);
      } finally {
        mockPruneModelMessages.mockReset();
      }
    });

    it("does not grant startup projection authority to Ask", async () => {
      const original = [
        uiMessage(
          "old",
          `OLD_CONTEXT${" ordinary".repeat(threshold + 10_000)}`,
        ),
        uiMessage("new", "Continue"),
      ];
      mockPruneModelMessages.mockReturnValue({
        messages: [{ role: "user", content: "Recent context" }],
        prunedCount: 1,
      });
      const state = initAgentStreamState(original, {
        usedTokens: 100,
        maxTokens: MAX_TOKENS_FREE,
      });
      const stream = (await createAgentStream(
        "ask-model-free",
        createTestStreamContext({
          mode: "ask",
          subscription: "free",
          trackedProvider: {
            languageModel: () => ({ modelId: "ask-model-free" }),
          },
          usageTracker: {},
          ctxMaxTokens: MAX_TOKENS_FREE,
          summarizationTracker: {
            hasSummarized: false,
            summarizationCount: 0,
          },
        }) as any,
        state,
      )) as any;

      await stream.prepareStep({
        steps: [],
        stepNumber: 0,
        messages: stream.messages,
      });

      expect(mockRunSummarizationStep).toHaveBeenCalledTimes(1);
      expect(mockRunSummarizationStep.mock.calls[0][0]).toMatchObject({
        preparedInputTokens: undefined,
        preparedInputTokensAuthoritative: false,
      });
    });

    it("does not duplicate startup recovery or parent reminders", async () => {
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 100,
        maxTokens: MAX_TOKENS_PAID,
      });
      state.pendingToolCycleRecovery = {
        toolNames: ["run_terminal_cmd"],
        repeatCount: 1,
        cycleLength: 1,
        confirmedNonExecution: true,
        toolCallCount: 1,
      };
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          tools: { wait_for_agents: {} },
          usageTracker: {},
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          subagentCompletionGate: {
            getState: jest.fn(async () => ({
              activeCount: 1,
              unconsumedSubagentIds: [],
            })),
            markInjected: jest.fn(async () => undefined),
            markConsumed: jest.fn(async () => undefined),
          },
        }) as any,
        state,
      )) as any;

      const prepared = await stream.prepareStep({
        steps: [],
        stepNumber: 0,
        messages: stream.messages,
      });
      const serialized = JSON.stringify(prepared.messages);

      expect(serialized.match(/The same tool call was rejected/g)).toHaveLength(
        1,
      );
      expect(
        serialized.match(
          /A delegated subagent is still active or has an unconsumed result/g,
        ),
      ).toHaveLength(1);
    });

    describe("paid Auto annotation growth", () => {
      // Production shape: a paid Auto run on a verified 1M route resolves a
      // 500K budget with a 480K compaction threshold, with no assignment.
      const PAID_MODEL_ID = "z-ai/glm-5.3";
      const PAID_BUDGET = 500_000;
      // Mirrors the observed failure: rolling history ~220K tokens, previous
      // provider usage ~456K and one ~298K non-image file annotation.
      const ANNOTATION_WORDS = 298_000;
      const history: ModelMessage[] = [
        {
          role: "user",
          content: `Review the attached report${" ordinary".repeat(220_000)}`,
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "read-report",
              toolName: "run_terminal_cmd",
              input: { command: "wc -c report.pdf" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "read-report",
              toolName: "run_terminal_cmd",
              output: { type: "text", value: "report.pdf parsed" },
            },
          ],
        },
      ];
      const original = [uiMessage("initial", "Review the attached report")];
      const step = { steps: [{ toolResults: [] }], stepNumber: 1 };

      const createPaidStream = async (
        overrides: Record<string, unknown>,
        modelId = PAID_MODEL_ID,
      ) => {
        const state = initAgentStreamState(original, {
          usedTokens: 100,
          maxTokens: PAID_BUDGET,
        });
        const stream = (await createAgentStream(
          "test-model",
          createTestStreamContext({
            trackedProvider: {
              languageModel: () => ({ modelId }),
            },
            usageTracker: {
              setAuthoritativeModelCostForStep: jest.fn(),
              computeCostDollars: () => 0,
            },
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
              recordSummarization: jest.fn(),
              recordSummarizationUsage: jest.fn(),
            },
            ...overrides,
          }) as any,
          state,
        )) as any;
        await finishStepWithAnnotations(
          stream,
          fileAnnotations(ANNOTATION_WORDS),
          modelId,
        );
        return { state, stream };
      };

      describe("exact DeepSeek 1017 orphaned parsed-file annotations", () => {
        // Production shape: the earlier step's parsed-file annotation with a
        // page image is larger than the budget on its own, while the request
        // no longer carries any original file it could belong to.
        const createOrphanStream = async () => {
          const created = await createPaidStream({}, DEEPSEEK_1214_SLUG);
          await finishStepWithAnnotations(
            created.stream,
            fileAnnotations(PAID_BUDGET + 10_000, true),
            DEEPSEEK_1214_SLUG,
          );
          // The previous provider request was well below the threshold.
          created.state.lastStepInputTokens = 100;
          return created;
        };

        it("admits the next request without the orphaned batch or a compaction", async () => {
          const { state, stream } = await createOrphanStream();

          const prepared = await stream.prepareStep({
            ...step,
            messages: stepMessages,
          });

          expect(countCanary(prepared.messages)).toBe(0);
          expect(JSON.stringify(prepared.messages)).not.toContain(IMAGE_CANARY);
          expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();
          expect(mockRunSummarizationStep).not.toHaveBeenCalled();
          expect(budgetWarnings()).toHaveLength(0);
          expect(state.finalMessages).toEqual(original);
        });

        it.each<[string, ModelMessage[]]>([
          [
            "a user file with a mislabeled media type",
            [
              {
                role: "user",
                content: [
                  {
                    type: "file",
                    mediaType: "image/png",
                    data: "data:application/pdf;base64,JVBERi0=",
                  },
                ],
              },
            ],
          ],
          [
            "a tool output file",
            [
              {
                role: "assistant",
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "fetch-report",
                    toolName: "run_terminal_cmd",
                    input: { command: "fetch report" },
                  },
                ],
              },
              {
                role: "tool",
                content: [
                  {
                    type: "tool-result",
                    toolCallId: "fetch-report",
                    toolName: "run_terminal_cmd",
                    output: {
                      type: "content",
                      value: [
                        {
                          type: "file-data",
                          data: "JVBERi0=",
                          mediaType: "application/pdf",
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          ],
        ])(
          "keeps the batch and the existing guard when %s may be the original",
          async (_case, possibleOriginal) => {
            const { stream } = await createOrphanStream();
            mockCompactModelMessagesInRun.mockResolvedValue(null);

            await expect(
              stream.prepareStep({
                ...step,
                messages: [...stepMessages, ...possibleOriginal],
              }),
            ).rejects.toThrow(GUARD_MESSAGE);

            // The rolling decision counted the batch, as the guard did.
            expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
            const [warning] = budgetWarnings();
            expect(warning).toMatchObject({
              context_budget_decision_source: "rolling_check",
              context_budget_file_annotation_count: 1,
            });
          },
        );
      });

      it("compacts once and sends the summary with the annotation once", async () => {
        const { state, stream } = await createPaidStream({});
        state.lastStepInputTokens = 455_916;
        mockCompactModelMessagesInRun.mockResolvedValue({
          summaryMessage: uiMessage(
            "summary",
            "<context_summary>Report reviewed</context_summary>",
          ),
          summarizationUsage: {},
        });

        const prepared = await stream.prepareStep({
          ...step,
          messages: history,
        });

        expect(budgetWarnings()).toHaveLength(0);
        expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
        const [compactionInput] = mockCompactModelMessagesInRun.mock.calls[0];
        expect(compactionInput.maxTokens).toBe(PAID_BUDGET);
        expect(countCanary(compactionInput)).toBe(0);
        const sent = JSON.stringify(prepared.messages);
        expect(sent).toContain("Report reviewed");
        expect(sent).toContain("read-report");
        expect(sent).not.toContain("Review the attached report");
        expect(countCanary(prepared.messages)).toBe(1);
        expect(mockRunSummarizationStep).not.toHaveBeenCalled();
        expect(state.finalMessages).toEqual(original);
      });

      it("keeps the annotation memo when the compacted request has no assistant and reuses it once on the next assistant", async () => {
        const PDF_CANARY = "PRIVATE_PDF_PART_CANARY";
        const pdfHistory: ModelMessage[] = [
          {
            role: "user",
            content: [
              { type: "text", text: history[0].content as string },
              {
                type: "file",
                mediaType: "application/pdf",
                filename: "report.pdf",
                data: PDF_CANARY,
              },
            ],
          },
          ...history.slice(1),
        ];
        const { state, stream } = await createPaidStream({});
        state.lastStepInputTokens = 455_916;
        // Existing empty-tail shape: runtime context consumes the whole
        // retained-tail budget, so no assistant message survives compaction.
        mockCompactModelMessagesInRun.mockResolvedValue({
          summaryMessage: uiMessage(
            "summary",
            "<context_summary>Report reviewed</context_summary>",
          ),
          runtimeContextTokens: require("@/lib/chat/summarization/constants")
            .SUMMARY_RECENT_MODEL_TAIL_MAX_TOKENS,
          summarizationUsage: {},
        });

        const compacted = await stream.prepareStep({
          ...step,
          messages: pdfHistory,
        });

        expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
        expect(budgetWarnings()).toHaveLength(0);
        const compactedJson = JSON.stringify(compacted.messages);
        expect(compactedJson).toContain("Report reviewed");
        // The source PDF part was summarized away with the history.
        expect(compactedJson).not.toContain(PDF_CANARY);
        expect(
          compacted.messages.some(
            (message: ModelMessage) => message.role === "assistant",
          ),
        ).toBe(false);
        // Existing attachment policy: no assistant anchor, so not sent here.
        expect(countCanary(compacted.messages)).toBe(0);

        // The compacted step finishes without new parsed-file metadata.
        await stream.onStepFinish({
          content: [],
          response: { modelId: PAID_MODEL_ID, messages: [] },
          providerMetadata: {},
          toolCalls: [],
          toolResults: [],
          text: "",
          finishReason: "tool-calls",
        });
        const next = await stream.prepareStep({
          steps: [{ toolResults: [] }, { toolResults: [] }],
          stepNumber: 2,
          messages: [
            ...pdfHistory,
            {
              role: "assistant",
              content: [
                {
                  type: "tool-call",
                  toolCallId: "summarize-findings",
                  toolName: "run_terminal_cmd",
                  input: { command: "cat findings.txt" },
                },
              ],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "summarize-findings",
                  toolName: "run_terminal_cmd",
                  output: { type: "text", value: "findings listed" },
                },
              ],
            },
          ],
        });

        // The memo is reused once on the new assistant message, under budget,
        // without another summary or vision call.
        const anchored = next.messages.filter(
          (message: ModelMessage) => countCanary(message) > 0,
        );
        expect(anchored).toHaveLength(1);
        expect(anchored[0].role).toBe("assistant");
        expect(JSON.stringify(anchored[0])).toContain("summarize-findings");
        expect(countCanary(next.messages)).toBe(1);
        expect(JSON.stringify(next.messages)).not.toContain(PDF_CANARY);
        expect(budgetWarnings()).toHaveLength(0);
        expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
        expect(mockRunSummarizationStep).not.toHaveBeenCalled();
        expect(mockDescribeImage).not.toHaveBeenCalled();
        expect(state.finalMessages).toEqual(original);
      });

      it("propagates cancellation during that compaction instead of a budget failure", async () => {
        const abortController = new AbortController();
        const { state, stream } = await createPaidStream({ abortController });
        state.lastStepInputTokens = 455_916;
        const cancelled = new DOMException("Stopped", "AbortError");
        mockCompactModelMessagesInRun.mockImplementation(async () => {
          abortController.abort();
          throw cancelled;
        });

        await expect(
          stream.prepareStep({ ...step, messages: history }),
        ).rejects.toBe(cancelled);

        expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
        expect(budgetWarnings()).toHaveLength(0);
        expect(state.finalMessages).toEqual(original);
      });

      it("counts an annotation already on the replayed assistant message once", async () => {
        // Counted once this stays under the threshold; twice would cross it.
        const annotations = fileAnnotations(250_000);
        const { state, stream } = await createPaidStream({});
        await finishStepWithAnnotations(stream, annotations, PAID_MODEL_ID);
        state.lastStepInputTokens = 100;

        const prepared = await stream.prepareStep({
          ...step,
          messages: [
            { role: "user", content: "Review the attached report" },
            {
              role: "assistant",
              content: "Reading the report",
              providerOptions: { openrouter: { annotations } },
            },
          ],
        });

        expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();
        expect(budgetWarnings()).toHaveLength(0);
        expect(countCanary(prepared.messages)).toBe(1);
      });

      it("keeps the Free Agent baseline compaction decision and sends its annotation", async () => {
        // The ~298K annotation would cross the baseline threshold if the
        // route-aware decision applied outside its own send guard.
        const { state, stream } = await createPaidStream({
          subscription: "free",
        });
        state.lastStepInputTokens = 100;

        const prepared = await stream.prepareStep({
          ...step,
          messages: stepMessages,
        });

        expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();
        expect(mockRunSummarizationStep).not.toHaveBeenCalled();
        expect(budgetWarnings()).toHaveLength(0);
        expect(countCanary(prepared.messages)).toBe(1);
      });
    });
  });

  it.each(
    (["control", "test", undefined] as const).flatMap((variant) =>
      (["hackerai-max", "hackerai-pro"] as const).map((selection) => ({
        variant,
        selection,
      })),
    ),
  )(
    "records actual $selection experiment exposure once across retries for $variant",
    async ({ variant, selection }) => {
      const flag =
        selection === "hackerai-max"
          ? "agent_model_context_v1"
          : "agent_pro_context_v1";
      const modelId = "z-ai/glm-5.3";
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 1_000,
        maxTokens: 200_000,
      });
      const ctx = createTestStreamContext({
        agentModelContextEnabled: variant === "test",
        agentModelContextVariant: variant,
        selectedModelOverride: selection,
        trackedProvider: { languageModel: () => ({ modelId }) },
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      });
      const first = (await createAgentStream(
        "test-model",
        ctx as any,
        state,
      )) as any;
      expect(
        jest
          .mocked(phLogger.event)
          .mock.calls.filter(
            ([name]) => name === "agent_model_context_exposed",
          ),
      ).toHaveLength(0);
      first.experimental_onStepStart({ model: { modelId } });
      const retry = (await createAgentStream(
        "test-model",
        ctx as any,
        state,
      )) as any;
      retry.experimental_onStepStart({ model: { modelId } });
      const exposures = jest
        .mocked(phLogger.event)
        .mock.calls.filter(([name]) => name === "agent_model_context_exposed");
      expect(exposures).toHaveLength(variant ? 1 : 0);
      if (variant) {
        const other =
          selection === "hackerai-max"
            ? "agent_pro_context_v1"
            : "agent_model_context_v1";
        expect(exposures[0][1][`$feature/${other}`]).toBeUndefined();
        expect(exposures[0][1]).toMatchObject({
          experiment_variant: variant,
          flag_key: flag,
          [`$feature/${flag}`]: variant,
        });
      }
    },
  );

  it("waits for the rolling threshold, then compacts once on demand and keeps the recent tool pair", async () => {
    // A non-eligible route must continue to summarize only on demand.
    mockHistoryFlag.mockResolvedValue(true);
    mockGetProviderPromptPressure.mockReturnValue(null);
    const threshold = getSummarizationThresholdTokens(MAX_TOKENS_PAID);
    const prefix: ModelMessage[] = [
      { role: "user", content: "Old request " + " earlier".repeat(12_000) },
    ];
    const recentPair: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolName: "read_file",
            toolCallId: "call-recent",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "read_file",
            toolCallId: "call-recent",
            output: { type: "text", value: "recent result" },
          },
        ],
      },
    ];
    const tracker = {
      hasSummarized: false,
      summarizationCount: 0,
      recordSummarization: jest.fn(),
      recordSummarizationUsage: jest.fn(),
    };
    const original = [uiMessage("initial", "Continue")];
    const state = initAgentStreamState(original, {
      usedTokens: 1000,
      maxTokens: MAX_TOKENS_PAID,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        usageTracker: {},
        summarizationTracker: tracker,
      }) as any,
      state,
    )) as any;
    let step = 0;
    const prepare = (ratio: number, messages: ModelMessage[]) => {
      state.lastStepInputTokens = Math.ceil(threshold * ratio);
      step += 1;
      return stream.prepareStep({
        stepNumber: step,
        steps: Array.from({ length: step }, () => ({ toolResults: [] })),
        messages,
      });
    };

    for (const ratio of [0.7, 0.95]) {
      const below = await prepare(ratio, prefix);
      expect(JSON.stringify(below.messages)).toContain("Old request");
    }
    expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();
    expect(tracker.recordSummarization).not.toHaveBeenCalled();
    expect(tracker.recordSummarizationUsage).not.toHaveBeenCalled();

    const usage = { inputTokens: 100, outputTokens: 20 };
    mockCompactModelMessagesInRun.mockResolvedValueOnce({
      summaryMessage: uiMessage("summary", "on-demand summary"),
      summaryText: "on-demand summary",
      summarizationUsage: usage,
      userMessageContextTokens: 0,
    });
    const live = [...prefix, ...recentPair];
    const crossed = await prepare(1.1, live);
    const next = await prepare(0.1, [
      ...live,
      { role: "assistant", content: "after compaction" },
    ]);

    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    expect(
      mockCompactModelMessagesInRun.mock.calls[0][0].modelMessages,
    ).toEqual(live);
    for (const request of [crossed, next]) {
      const text = JSON.stringify(request.messages);
      expect(text).toContain("on-demand summary");
      expect(text).not.toContain("Old request");
      expect(text.match(/recent result/g)).toHaveLength(1);
    }
    expect(JSON.stringify(next.messages)).toContain("after compaction");
    expect(tracker.recordSummarization).toHaveBeenCalledTimes(1);
    expect(tracker.recordSummarization).toHaveBeenCalledWith(
      3,
      usage,
      expect.anything(),
    );
    expect(tracker.recordSummarizationUsage).not.toHaveBeenCalled();
    expect(state.finalMessages).toEqual(original);
  });

  it("passes the effective Grok Bedrock key to rolling compaction and sends its checkpoint", async () => {
    mockGetProviderPromptPressure.mockReturnValue(null);
    const original = [uiMessage("initial", "Continue")];
    const state = initAgentStreamState(original, {
      usedTokens: 1_000,
      maxTokens: 234_000,
    });
    // The prepared request exceeded the Grok route's 234K budget.
    state.lastStepInputTokens = 279_271;
    const stream = (await createAgentStream(
      GROK_4_6_BEDROCK_MODEL_KEY,
      createTestStreamContext({
        agentModelContextEnabled: true,
        selectedModelOverride: "hackerai-max",
        trackedProvider: {
          languageModel: () => ({ modelId: "x-ai/grok-4.6" }),
        },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
        summarizationTracker: {
          hasSummarized: true,
          summarizationCount: 1,
          recordSummarization: jest.fn(),
          recordSummarizationUsage: jest.fn(),
        },
      }) as any,
      state,
    )) as any;
    mockCompactModelMessagesInRun.mockResolvedValue({
      summaryMessage: uiMessage(
        "summary",
        "<context_summary>Finding F-1 preserved</context_summary>",
      ),
      summarizationUsage: {},
    });

    const prepared = await stream.prepareStep({
      steps: [{ toolResults: [] }],
      stepNumber: 1,
      messages: [
        {
          role: "user",
          content: `Test fixture.test${" ordinary".repeat(100_000)}`,
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "check-f1",
              toolName: "run_terminal_cmd",
              input: { command: "printf F-1" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "check-f1",
              toolName: "run_terminal_cmd",
              output: { type: "text", value: "F-1 confirmed" },
            },
          ],
        },
      ],
    });

    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledWith(
      expect.objectContaining({
        nextStepModelName: GROK_4_6_BEDROCK_MODEL_KEY,
        maxTokens: 195_000,
      }),
    );
    // The compacted request passes the unchanged route-aware send guard.
    const sent = JSON.stringify(prepared.messages);
    expect(sent).toContain("Finding F-1 preserved");
    expect(sent).not.toContain(" ordinary ordinary");
    expect(mockRunSummarizationStep).not.toHaveBeenCalled();
    expect(state.finalMessages).toEqual(original);
  });

  it.each([
    ["x-ai/grok-4.6", 195_000],
    ["custom/unverified-model", MAX_TOKENS_PAID],
  ])(
    "compacts long history before switching to %s with a %i budget",
    async (smallerModel, smallerBudget) => {
      mockGetProviderPromptPressure.mockReturnValue(null);
      let modelId = "z-ai/glm-5.3-flash";
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 300_000,
        maxTokens: 200_000,
      });
      state.lastStepInputTokens = 300_000;
      const tracker = { hasSummarized: false, summarizationCount: 0 };
      const ctx = createTestStreamContext({
        agentModelContextEnabled: true,
        selectedModelOverride: "hackerai-max",
        trackedProvider: { languageModel: () => ({ modelId }) },
        usageTracker: {},
        summarizationTracker: tracker,
      });
      const stream = (await createAgentStream(
        "test-model",
        ctx as any,
        state,
      )) as any;
      const messages = [{ role: "user", content: "Continue" }];
      await stream.prepareStep({ steps: [], stepNumber: 0, messages });
      expect(mockRunSummarizationStep).toHaveBeenLastCalledWith(
        expect.objectContaining({ ctxMaxTokens: 508_288 }),
      );
      expect(state.ctxUsage.maxTokens).toBe(508_288);
      stream.experimental_onStepStart({ model: { modelId } });
      tracker.summarizationCount = 1;
      tracker.hasSummarized = true;
      await stream.prepareStep({ steps: [{}], stepNumber: 1, messages });
      expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();
      modelId = smallerModel;
      await stream.prepareStep({
        steps: [{}, {}],
        stepNumber: 2,
        messages: [...messages, { role: "user", content: "Next" }],
      });
      expect(mockCompactModelMessagesInRun).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxTokens: smallerBudget }),
      );
      expect(state.ctxUsage.maxTokens).toBe(smallerBudget);
      const retry = (await createAgentStream(
        "test-model",
        ctx as any,
        state,
      )) as any;
      retry.experimental_onStepStart({ model: { modelId } });
      expect(
        jest
          .mocked(phLogger.event)
          .mock.calls.filter(
            ([event]) => event === "agent_model_context_exposed",
          ),
      ).toHaveLength(1);
    },
  );

  it.each(["agent", "ask"] as const)(
    "continues a small %s request beyond the former history-count limits",
    async (mode) => {
      mockGetProviderPromptPressure.mockImplementation(
        jest.requireActual("@/lib/chat/summarization/provider-pressure")
          .getProviderPromptPressure,
      );
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 1_000,
        maxTokens: 200_000,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          mode,
          usageTracker: {},
          summarizationTracker: { hasSummarized: true, summarizationCount: 1 },
        }) as any,
        state,
      )) as any;
      const messages: ModelMessage[] = Array.from(
        { length: 150 },
        (_, index): ModelMessage[] => [
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: `call-${index}`,
                toolName: "run_terminal_cmd",
                input: { command: `printf 'Line ${index}'` },
              },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: `call-${index}`,
                toolName: "run_terminal_cmd",
                output: { type: "text", value: `Line ${index}` },
              },
            ],
          },
        ],
      ).flat();
      const prepared = await stream.prepareStep({
        steps: [],
        stepNumber: 1,
        messages,
      });
      const checkedHistory =
        mockGetProviderPromptPressure.mock.calls.at(-1)?.[0];
      expect(checkedHistory).toHaveLength(300);
      expect(prepared.messages).toHaveLength(300);
      expect(mockRunSummarizationStep).not.toHaveBeenCalled();
      expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();
    },
  );

  it.each(["agent", "ask"] as const)(
    "passes the %s pressure policy across model changes",
    async (mode) => {
      let modelId = "deepseek/deepseek-v4.1-flash-1017";
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 1_000,
        maxTokens: 200_000,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          mode,
          trackedProvider: { languageModel: () => ({ modelId }) },
          usageTracker: {},
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        }) as any,
        state,
      )) as any;
      const step = {
        steps: [],
        stepNumber: 0,
        messages: [{ role: "user", content: "Continue" }],
      };
      await stream.prepareStep(step);
      expect(mockGetProviderPromptPressure).toHaveBeenLastCalledWith(
        expect.any(Array),
        { mode },
      );
      modelId = "z-ai/glm-5.3";
      await stream.prepareStep({ ...step, stepNumber: 1 });
      expect(mockGetProviderPromptPressure).toHaveBeenLastCalledWith(
        expect.any(Array),
        { mode },
      );
    },
  );

  it.each([
    { mode: "ask", inputRepair: false },
    { mode: "agent", inputRepair: false },
    { mode: "ask", inputRepair: true },
    { mode: "agent", inputRepair: true },
  ] as const)(
    "repairs prompts across $mode steps (input repair: $inputRepair) while logging one bounded event",
    async ({ mode, inputRepair }) => {
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 1000,
        maxTokens: 128000,
      });
      const ctx = createTestStreamContext({
        mode,
        userId: "PRIVATE_ID_CANARY",
        chatId: "PRIVATE_CHAT_CANARY",
        triggerRunId: "PRIVATE_RUN_CANARY",
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        trackedProvider: {
          languageModel: () => ({
            specificationVersion: "v3",
            modelId: "test-model",
            provider: "test",
            supportedUrls: {},
          }),
        },
      });
      const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const stream = (await createAgentStream(
          "test-model",
          ctx as any,
          state,
        )) as any;
        await stream.prepareStep({
          steps: [],
          stepNumber: 0,
          messages: [{ role: "user", content: "Continue" }],
        });
        const wraps = jest.mocked(require("ai").wrapLanguageModel).mock.calls;
        const repairs = wraps
          .map((call: any) => call[0].middleware.transformParams)
          .filter(Boolean);
        expect(repairs.length).toBeGreaterThanOrEqual(2);
        const params = {
          prompt: [
            {
              role: "assistant",
              content: [
                {
                  type: "tool-call",
                  toolName: inputRepair ? "run_terminal_cmd" : "",
                  toolCallId: "PRIVATE_CALL_CANARY",
                  input: inputRepair
                    ? '{"command":"PRIVATE_ARGUMENT_CANARY'
                    : { value: "PRIVATE_ARGUMENT_CANARY" },
                },
              ],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolName: inputRepair ? "run_terminal_cmd" : "",
                  toolCallId: "PRIVATE_CALL_CANARY",
                  output: { type: "error-text", value: "PRIVATE_ERROR_CANARY" },
                },
              ],
            },
            { role: "user", content: [{ type: "text", text: "Continue" }] },
          ],
        };
        for (const transform of repairs)
          expect((await transform({ params })).prompt).toEqual(
            inputRepair
              ? [
                  {
                    ...params.prompt[0],
                    content: [{ ...params.prompt[0].content[0], input: {} }],
                  },
                  params.prompt[1],
                  params.prompt[2],
                ]
              : [params.prompt[2]],
          );
        const events = warning.mock.calls
          .map((call) => {
            try {
              return JSON.parse(String(call[0]));
            } catch {
              return undefined;
            }
          })
          .filter(
            (event) =>
              event?.event ===
              (inputRepair
                ? "provider_prompt_tool_history_repaired"
                : "provider_prompt_tool_name_repaired"),
          );
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          mode,
          reason: inputRepair ? "invalid_tool_input" : "empty_tool_name",
          removed_tool_call_count: inputRepair ? 0 : 1,
          removed_tool_result_count: inputRepair ? 0 : 1,
          repaired_tool_input_count: inputRepair ? 1 : 0,
        });
        expect(JSON.stringify(events)).not.toContain("PRIVATE_");
        expect(params.prompt).toHaveLength(3);
      } finally {
        warning.mockRestore();
      }
    },
  );

  it.each(["ask", "agent"] as const)(
    "passes the original moderation signal into %s compaction instead of continuation eligibility",
    async (mode) => {
      mockHistoryFlag.mockResolvedValue(true);
      {
        for (const platformAuthorized of [false, true]) {
          const state = initAgentStreamState(
            [uiMessage("initial", "Continue")],
            {
              usedTokens: 1000,
              maxTokens: 128000,
            },
          );
          state.hasCompletedAbliterationStep = true;
          await createAgentStream(
            "test-model",
            createTestStreamContext({
              mode,
              platformAuthorized,
              usageTracker: {},
              summarizationTracker: {
                hasSummarized: false,
                summarizationCount: 0,
              },
            }) as any,
            state,
          );
          const assignment = await state.compactionPolicy!.resolve();
          expect(assignment).toMatchObject({
            model: "model-deepseek-v4.1-flash-1214-pro",
          });
          expect(phLogger.event).not.toHaveBeenCalledWith(
            "compaction_model_started",
            expect.anything(),
          );
          state.compactionPolicy!.start(assignment, "durable");
          expect(phLogger.event).toHaveBeenLastCalledWith(
            "compaction_model_started",
            expect.objectContaining({
              compaction_moderation_selected: platformAuthorized,
            }),
          );
          jest.mocked(phLogger.event).mockClear();
        }
      }
    },
  );

  it.each([
    "blocked navigation",
    "failed creation",
    "No internet",
    "take unavailable",
    "finish unavailable",
    "finish unavailable for a step",
  ])(
    "continues prepareStep after %s during protected sign-in",
    async (failure) => {
      mockTransitionEnabled = true;
      let current = "",
        pending = true;
      const finish = jest.fn();
      const origin = "https://app.example.test";
      const take = jest.fn(() => {
        if (failure === "take unavailable") throw new Error("take unavailable");
        pending = false;
        return { target_url: origin, origins: [origin], requested_at: 123 };
      });
      mockHandoffClient.mockReturnValue({
        query: async (ref: never, args: { sessionId: string }) =>
          getFunctionName(ref).endsWith(":getExitNotesForBackend")
            ? []
            : args.sessionId === current
              ? {
                  runActive: true,
                  state: "agent",
                  updatedAt: 1,
                  protectedSignInPending: pending,
                  protectedSignInRequestedAt: pending ? 123 : undefined,
                }
              : null,
        mutation: async (ref: never, args: { sessionId: string }) => {
          const name = getFunctionName(ref);
          if (name.endsWith(":registerForBackend")) current = args.sessionId;
          if (name.endsWith(":takeProtectedSignInForWorker")) return take();
          if (name.endsWith(":finishProtectedSignInForWorker")) {
            if (
              (failure === "finish unavailable" && !finish.mock.calls.length) ||
              (failure === "finish unavailable for a step" &&
                finish.mock.calls.length < 2)
            ) {
              finish(args);
              throw new Error("finish unavailable");
            }
            pending = false;
            finish(args);
          }
          return true;
        },
      });
      const fake = (sandboxId: string) =>
        ({
          sandboxId,
          commands: {
            run: async (cmd: string) => ({
              exitCode: 0,
              stdout: cmd.includes("' 'prepare' '")
                ? "/bin"
                : JSON.stringify({ ok: false, blocked: true }),
            }),
          },
          kill: async () => {},
        }) as never;
      const manager = new IsolatedBrowserSandboxManager({
        userId: "owner",
        createSandbox: async () => {
          if (failure === "failed creation")
            throw new Error("provider unavailable");
          if (failure === "No internet") throw new CloudNetworkOfflineError();
          return fake("browser");
        },
      });
      const owner = new BrowserSessions(
        {
          serviceKey: "fixture",
          userId: "owner",
          chatId: "chat",
          agentId: "parent",
          runId: "run",
        },
        undefined,
        undefined,
        manager,
      );
      await owner.prepare(fake("workspace"));
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          waitForBrowserHandoff: () => owner.waitForAgentControl(),
          getBrowserHandoffNotes: () => owner.getExitNotes(),
          usageTracker: {},
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        }) as any,
        initAgentStreamState([uiMessage("initial", "Inspect")], {
          usedTokens: 1000,
          maxTokens: 128000,
        }),
      )) as any;
      const step = () =>
        stream.prepareStep({
          steps: [],
          messages: [{ role: "user", content: "Inspect" }],
        });
      try {
        const result = await step();
        expect(JSON.stringify(result.messages)).toContain("Login not saved");
        if (failure === "No internet")
          expect(JSON.stringify(result.messages)).toContain(
            "Cloud network is set to No internet",
          );
        await step();
        expect(take).toHaveBeenCalledTimes(1);
        expect(finish).toHaveBeenCalledTimes(
          failure === "finish unavailable for a step"
            ? 3
            : failure === "finish unavailable"
              ? 2
              : 1,
        );
        expect(manager.active).toBe(false);
        expect(finish).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: current,
            requestedAt: 123,
            failed: true,
          }),
        );
      } finally {
        await owner.cleanup();
        mockTransitionEnabled = false;
      }
    },
  );

  it("holds the model boundary until takeover exits, then loads the new private note", async () => {
    let resume!: (waited: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
      resume = resolve;
    });
    const getBrowserHandoffNotes = jest.fn(async () => [
      { id: "new-note", text: "I signed in. Inspect the page." },
    ]);
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        waitForBrowserHandoff: () => gate,
        getBrowserHandoffNotes,
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      }),
    )) as any;
    const pending = stream.prepareStep({
      steps: [],
      messages: [{ role: "user", content: "Inspect" }],
    });
    await Promise.resolve();
    expect(getBrowserHandoffNotes).not.toHaveBeenCalled();
    resume(true);
    expect(JSON.stringify((await pending).messages)).toContain(
      "I signed in. Inspect the page.",
    );
  });

  it("holds normal finalization during takeover and propagates cancellation", async () => {
    let cancel!: (error: Error) => void;
    const gate = new Promise<boolean>((_, reject) => {
      cancel = reject;
    });
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        waitForBrowserHandoff: () => gate,
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;
    const complete = jest.fn();
    const pending = stream.onFinish({ finishReason: "stop" }).then(complete);
    const rejected = expect(pending).rejects.toThrow("Stopped");
    await Promise.resolve();
    expect(complete).not.toHaveBeenCalled();
    cancel(new Error("Stopped"));
    await rejected;
  });

  it.each(["error", "content-filter"])(
    "preserves provider %s when cancellation interrupts the handoff wait",
    async (finishReason) => {
      const controller = new AbortController();
      let cancel!: (error: Error) => void;
      const gate = new Promise<boolean>((_, reject) => {
        cancel = reject;
      });
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          abortController: controller,
          waitForBrowserHandoff: () => gate,
          usageTracker: {},
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        }) as any,
        state,
      )) as any;
      const pending = stream.onFinish({ finishReason });
      const rejected = expect(pending).rejects.toThrow("Stopped");
      await Promise.resolve();
      controller.abort();
      cancel(new Error("Stopped"));
      await rejected;
      expect(state.providerTerminalFinishReasonBeforeAbort).toBe(finishReason);
    },
  );

  it("delivers a saved handoff note to the next model request without replacing the task", async () => {
    const state = initAgentStreamState(
      [uiMessage("initial", "Inspect the form")],
      { usedTokens: 1000, maxTokens: 128000 },
    );
    const getBrowserHandoffNotes = jest.fn().mockResolvedValue([
      {
        id: "handoff-1",
        text: "I selected the XSS lab. Continue from here.",
      },
    ]);
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        getBrowserHandoffNotes,
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;
    const result = await stream.prepareStep({
      steps: [],
      messages: [{ role: "user", content: "Inspect the form" }],
    });
    expect(result.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "user", content: "Inspect the form" }),
        expect.objectContaining({
          role: "user",
          content: "I selected the XSS lab. Continue from here.",
        }),
      ]),
    );
    expect(getBrowserHandoffNotes).toHaveBeenCalledTimes(1);
    // The SDK rebuilds each step from original inputs plus responses. It does
    // not retain messages returned by prepareStep.
    const completed = {
      role: "assistant",
      content: "Read the form and closed it.",
    };
    const next = await stream.prepareStep({
      steps: [],
      stepNumber: 1,
      messages: [{ role: "user", content: "Inspect the form" }, completed],
    });
    expect(next.messages.at(-1)).toEqual(completed);
    expect(next.messages).toContainEqual({
      role: "user",
      content: "I selected the XSS lab. Continue from here.",
    });
  });

  it("adds a steer to the next request after the tool it followed and keeps it on later steps", async () => {
    const state = initAgentStreamState([uiMessage("initial", "Scan it")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    const steer = { id: "steer-1", text: "Use the staging host" };
    const claim = jest
      .fn<Promise<Array<{ id: string; text: string }>>, []>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([steer])
      .mockResolvedValue([]);
    const writer = { write: jest.fn() };
    const recordSteer = jest.fn();
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        steerInbox: createAgentSteerInbox({ claim }),
        writer,
        usageTracker: {},
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSteer,
        },
      }) as any,
      state,
    )) as any;
    const toolCall: ModelMessage = {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "scan-1",
          toolName: "run_terminal_cmd",
          input: { command: "nmap prod" },
        },
      ],
    };
    const toolResult: ModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "scan-1",
          toolName: "run_terminal_cmd",
          output: { type: "text", value: "done" },
        },
      ],
    };
    const initial: ModelMessage[] = [{ role: "user", content: "Scan it" }];
    await stream.prepareStep({ steps: [], messages: initial });
    const afterTool = await stream.prepareStep({
      steps: [{ toolCalls: [{ toolCallId: "scan-1" }] }],
      stepNumber: 1,
      messages: [...initial, toolCall, toolResult],
    });

    expect(afterTool.messages.at(-1)).toEqual({
      role: "user",
      content: "Use the staging host",
    });
    expect(writer.write).toHaveBeenCalledWith({
      type: "data-agent-steer",
      id: "steer-1",
      data: steer,
    });
    expect(recordSteer).toHaveBeenCalledWith(steer, "scan-1");

    // The SDK does not retain prepareStep messages; the steer stays in place.
    const reply: ModelMessage = {
      role: "assistant",
      content: "Switching to staging.",
    };
    const next = await stream.prepareStep({
      steps: [],
      stepNumber: 2,
      messages: [...initial, toolCall, toolResult, reply],
    });
    expect(next.messages.slice(-2)).toEqual([
      { role: "user", content: "Use the staging host" },
      reply,
    ]);
    expect(writer.write).toHaveBeenCalledTimes(1);
  });

  it("leaves new steers unread once the run is stopping", async () => {
    const controller = new AbortController();
    const claim = jest.fn(async () => [{ id: "late", text: "Also check X" }]);
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        abortController: controller,
        steerInbox: createAgentSteerInbox({ claim }),
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      initAgentStreamState([uiMessage("initial", "Scan it")], {
        usedTokens: 1000,
        maxTokens: 128000,
      }),
    )) as any;
    controller.abort();
    await stream
      .prepareStep({
        steps: [],
        messages: [{ role: "user", content: "Scan it" }],
      })
      .catch(() => undefined);
    expect(claim).not.toHaveBeenCalled();
  });

  it("keeps a handoff note after its screenshot when older images are elided", async () => {
    mockLimitModelImageToolResults.mockImplementation(
      jest.requireActual("@/lib/chat/compaction/prune-tool-outputs")
        .limitModelImageToolResults,
    );
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    const note = { id: "handoff", text: "Use my selected form." };
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        getBrowserHandoffNotes: async () => [note],
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;
    const screenshot = (id: number): ModelMessage => ({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: `image-${id}`,
          toolName: "file",
          output: {
            type: "content",
            value: [
              { type: "image-data", data: "test", mediaType: "image/png" },
            ],
          },
        },
      ],
    });
    const initial: ModelMessage[] = [
      { role: "user", content: "Inspect" },
      screenshot(0),
    ];
    await stream.prepareStep({ steps: [], messages: initial });
    const next = await stream.prepareStep({
      steps: [],
      stepNumber: 1,
      messages: [...initial, screenshot(1), screenshot(2), screenshot(3)],
    });
    expect(next.messages[0]).toEqual(initial[0]);
    expect(next.messages[1].content[0].output.value[0].type).toBe("text");
    expect(next.messages[2]).toEqual({ role: "user", content: note.text });
    expect(next.messages[3]).toEqual(screenshot(1));
  });

  it("reads network settings alongside notes and steers, but only after the handoff and budget gates", async () => {
    const started: string[] = [];
    const release: Record<string, () => void> = {};
    const held =
      <T>(name: string, value: T) =>
      () =>
        new Promise<T>((resolve) => {
          started.push(name);
          release[name] = () => resolve(value);
        });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        waitForBrowserHandoff: held("handoff", true),
        checkBudgetBeforeStep: held("budget", undefined),
        getBrowserHandoffNotes: held("notes", [
          { id: "note", text: "I signed in." },
        ]),
        steerInbox: createAgentSteerInbox({
          claim: held("steers", [{ id: "steer", text: "Use staging" }]),
        }),
        cloudNetworkPrompt: jest
          .fn()
          .mockResolvedValueOnce("\nSaved access: Internet access")
          .mockImplementation(held("network", "\nSaved access: No internet")),
        usageTracker: {},
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSteer: jest.fn(),
        },
      }) as any,
      initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      }),
    )) as any;
    const pending = stream.prepareStep({
      steps: [],
      messages: [{ role: "user", content: "Inspect" }],
    });
    await settle();
    expect(started).toEqual(["handoff"]);
    release.handoff();
    await settle();
    expect(started).toEqual(["handoff", "budget"]);
    release.budget();
    await settle();
    // Steers wait for the notes read; the network read waits for neither.
    expect(started.slice(2).sort()).toEqual(["network", "notes"]);
    release.notes();
    await settle();
    expect(started.slice(4)).toEqual(["steers"]);
    release.steers();
    release.network();
    const prepared = await pending;
    expect(prepared.system).toContain("Saved access: No internet");
    expect(
      prepared.messages.map((message: ModelMessage) => message.content),
    ).toEqual(["Inspect", "I signed in.", "Use staging"]);
  });

  it("does not continue without handoff context when its lookup fails", async () => {
    const unavailable = new Error("Handoff context temporarily unavailable");
    const getBrowserHandoffNotes = jest
      .fn()
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce([
        { id: "handoff", text: "Use my selected account." },
      ]);
    const claim = jest.fn(async () => [{ id: "steer", text: "Use staging" }]);
    let networkUnavailable = false;
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        getBrowserHandoffNotes,
        steerInbox: createAgentSteerInbox({ claim }),
        cloudNetworkPrompt: async () => {
          if (networkUnavailable) throw new Error("Settings unavailable");
          return "";
        },
        usageTracker: {},
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSteer: jest.fn(),
        },
      }) as any,
      state,
    )) as any;
    const step = {
      steps: [],
      messages: [{ role: "user", content: "Inspect" }],
    };
    networkUnavailable = true;
    await expect(stream.prepareStep(step)).rejects.toBe(unavailable);
    // Jest fails this test if the abandoned settings read is reported as an
    // unhandled rejection, which Node does on the next event loop turn.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(claim).not.toHaveBeenCalled();
    networkUnavailable = false;
    const retried = await stream.prepareStep(step);
    expect(JSON.stringify(retried.messages)).toContain(
      "Use my selected account.",
    );
    expect(JSON.stringify(retried.messages)).toContain("Use staging");
  });

  it("does not continue on old network settings when their read fails, and keeps the claimed steer for the retry", async () => {
    const unavailable = new Error("Settings unavailable");
    const claim = jest
      .fn()
      .mockResolvedValueOnce([{ id: "steer", text: "Use staging" }])
      .mockResolvedValue([]);
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        getBrowserHandoffNotes: async () => [
          { id: "handoff", text: "Use my selected account." },
        ],
        steerInbox: createAgentSteerInbox({ claim }),
        cloudNetworkPrompt: jest
          .fn()
          .mockResolvedValueOnce("\nSaved access: Internet access")
          .mockRejectedValueOnce(unavailable)
          .mockResolvedValue("\nSaved access: No internet"),
        usageTracker: {},
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSteer: jest.fn(),
        },
      }) as any,
      initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1000,
        maxTokens: 128000,
      }),
    )) as any;
    const step = {
      steps: [],
      messages: [{ role: "user", content: "Inspect" }],
    };
    await expect(stream.prepareStep(step)).rejects.toBe(unavailable);
    expect(claim).toHaveBeenCalledTimes(1);
    const retried = await stream.prepareStep(step);
    expect(retried.system).toContain("Saved access: No internet");
    expect(retried.system).not.toContain("Saved access: Internet access");
    expect(
      retried.messages.map((message: ModelMessage) => message.content),
    ).toEqual(["Inspect", "Use my selected account.", "Use staging"]);
  });

  it("refreshes cloud network settings after compacted history without retaining the previous access mode", async () => {
    const cloudNetworkPrompt = jest
      .fn()
      .mockResolvedValue("\nSaved access: Internet access");
    const state = initAgentStreamState([uiMessage("initial", "Continue")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        cloudNetworkPrompt,
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;
    expect(stream.system).toContain("Saved access: Internet access");
    cloudNetworkPrompt.mockResolvedValue("\nSaved access: No internet");
    const next = await stream.prepareStep({
      steps: [],
      stepNumber: 0,
      messages: [
        { role: "user", content: "Old summary: cloud internet is available" },
      ],
    });
    expect(next.system).toContain("Saved access: No internet");
    expect(next.system).not.toContain("Saved access: Internet access");
    cloudNetworkPrompt.mockResolvedValue(
      "\nSaved access: Allowed destinations only; example.test",
    );
    const later = await stream.prepareStep({
      steps: [],
      stepNumber: 1,
      messages: next.messages,
    });
    expect(later.system).toContain("Allowed destinations only; example.test");
    expect(later.system).not.toContain("Saved access: No internet");
  });

  it("replaces the frozen history prompt when network settings change", async () => {
    mockHistoryFlag.mockResolvedValue(true);
    const cloudNetworkPrompt = jest
      .fn()
      .mockResolvedValueOnce("\nSaved access: Internet access")
      .mockResolvedValue("\nSaved access: No internet");
    const state = initAgentStreamState([uiMessage("initial", "Continue")], {
      usedTokens: 1000,
      maxTokens: 128000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        cloudNetworkPrompt,
        trackedProvider: {
          languageModel: () => ({
            modelId: "deepseek/deepseek-v4.1-flash-1017",
          }),
        },
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;
    expect(state.cacheHistoryTelemetry?.assignment).toBe("treatment");
    expect(stream.system).toContain("Saved access: Internet access");
    const next = await stream.prepareStep({
      steps: [],
      stepNumber: 0,
      messages: stream.messages,
    });
    expect(next.system).toContain("Saved access: No internet");
    expect(next.system).not.toContain("Saved access: Internet access");
  });

  it("rechecks shared capacity before each generation and fails closed after another run exhausts it", async () => {
    const checkBudgetBeforeStep = jest.fn().mockResolvedValueOnce(undefined);
    const state = initAgentStreamState([uiMessage("initial", "Continue")], {
      usedTokens: 1_000,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        checkBudgetBeforeStep,
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;
    const step = {
      steps: [],
      messages: [{ role: "user", content: "Continue" }],
    };
    await stream.prepareStep(step);
    const exhausted = new Error("Shared daily allowance exhausted");
    checkBudgetBeforeStep.mockRejectedValueOnce(exhausted);
    await expect(stream.prepareStep({ ...step, stepNumber: 1 })).rejects.toBe(
      exhausted,
    );
    expect(checkBudgetBeforeStep).toHaveBeenCalledTimes(2);
  });

  it.each(["ask", "agent"])(
    "omits retained provider request bodies in %s streams",
    async (mode) => {
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      await createAgentStream(
        "test-model",
        createTestStreamContext({
          mode,
          usageTracker: {},
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        }) as any,
        state,
      );
      expect(mockStreamText).toHaveBeenCalledWith(
        expect.objectContaining({
          experimental_include: { requestBody: false },
        }),
      );
    },
  );

  it("retains upstream exclusions on both the initial recovery request and subsequent steps", async () => {
    const state = initAgentStreamState([uiMessage("initial", "Continue")], {
      usedTokens: 1_000,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        ignoredProviderSlugs: ["together"],
        usageTracker: {},
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;
    expect(mockBuildProviderOptions).toHaveBeenLastCalledWith(
      false,
      "user",
      "test-model",
      "agent",
      expect.objectContaining({ ignoredProviderSlugs: ["together"] }),
    );
    mockBuildProviderOptions.mockClear();
    await stream.prepareStep({
      steps: [],
      messages: [{ role: "user", content: "Continue" }],
    });
    expect(mockBuildProviderOptions).toHaveBeenLastCalledWith(
      false,
      "user",
      "test-model",
      "agent",
      expect.objectContaining({ ignoredProviderSlugs: ["together"] }),
    );
  });

  it.each([
    ["ask", false],
    ["agent", false],
    ["ask", true],
    ["agent", true],
  ])(
    "classifies cancellation in %s with prior failure %s",
    async (mode, priorFailure) => {
      const controller = new AbortController();
      const recordProviderError = jest.fn();
      const refund = jest.fn();
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          mode,
          abortController: controller,
          usageTracker: { hasUsage: false },
          usageRefundTracker: { refund },
          chatLogger: {
            recordProviderError,
            recordProviderRequestDiagnostics: jest.fn(),
          },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        }) as any,
        state,
      )) as any;
      const originalFailure = new Error("Upstream unavailable");
      if (priorFailure) await stream.onError({ error: originalFailure });
      refund.mockClear();
      controller.abort();
      await stream.onError({ error: new TypeError("terminated") });
      expect(state.providerError).toBe(
        priorFailure ? originalFailure : undefined,
      );
      expect(recordProviderError).toHaveBeenCalledTimes(priorFailure ? 1 : 0);
      expect(refund).toHaveBeenCalledTimes(1);
    },
  );

  it("refunds a zero-usage content block reported after Stop only when the stream aborts", async () => {
    const controller = new AbortController();
    const refund = jest.fn(async () => {});
    const state = initAgentStreamState([], {
      usedTokens: 0,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        abortController: controller,
        usageTracker: { hasUsage: false },
        usageRefundTracker: { refund },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      }) as any,
      state,
    )) as any;

    controller.abort();
    await stream.onError({
      error: createProviderContentBlockedFinishReasonError(),
    });
    expect(refund).not.toHaveBeenCalled();

    // Stop suppresses late provider errors, so onAbort cannot replay the block.
    expect(state.providerError).toBeUndefined();
    await stream.onAbort({ steps: [] });
    expect(refund).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "resolves a terminal finish around cancellation (finish first: %s)",
    async (finishFirst) => {
      const { getTerminalProviderStreamError } = jest.requireActual(
        "@/lib/api/provider-terminal-error",
      );
      const controller = new AbortController();
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          abortController: controller,
          usageTracker: { setAuthoritativeModelCostForStep: jest.fn() },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        }) as any,
        state,
      )) as any;
      if (!finishFirst) controller.abort();
      await stream.onFinish({
        finishReason: "error",
        usage: {},
        response: { modelId: "test-model" },
      });
      if (finishFirst) controller.abort();
      // Agent clears its displayed finish reason when Stop is requested.
      state.streamFinishReason = undefined;
      const error = getTerminalProviderStreamError(
        state,
        controller.signal.aborted,
      );
      if (finishFirst)
        expect(error).toHaveProperty("name", "ProviderStreamError");
      else expect(error).toBeUndefined();
    },
  );

  it.each([
    ["ask", 1],
    ["agent", 0],
  ] as const)(
    "refunds a non-aborted %s provider error immediately only when no internal recovery can continue",
    async (mode, expectedRefunds) => {
      const refund = jest.fn();
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          mode,
          usageTracker: { hasUsage: false },
          usageRefundTracker: { refund },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        }) as any,
        state,
      )) as any;

      await stream.onError({ error: new Error("Upstream disconnected") });

      expect(refund).toHaveBeenCalledTimes(expectedRefunds);
    },
  );

  it.each(["/api/chat", "/api/agent"])(
    "does not attribute a bare disconnect on %s to the previous step's upstream",
    async (endpoint) => {
      const metadata = jest.requireMock("@/lib/api/openrouter-metadata");
      const mergeSpy = jest
        .spyOn(metadata, "mergeOpenRouterMetadata")
        .mockImplementation(
          jest.requireActual("@/lib/api/openrouter-metadata")
            .mergeOpenRouterMetadata,
        );
      const recordProviderError = jest.fn();
      const chatLogger = {
        setModelResponse: jest.fn(),
        recordProviderError,
        recordProviderRequestDiagnostics: jest.fn(),
      };
      try {
        const state = initAgentStreamState([uiMessage("initial", "Continue")], {
          usedTokens: 1_000,
          maxTokens: 128_000,
        });
        state.openRouterMetadata = { provider_name: "Together" };
        state.providerErrorMetadata = { provider_name: "Together" };
        const stream = (await createAgentStream(
          "test-model",
          createTestStreamContext({
            endpoint,
            mode: endpoint === "/api/chat" ? "ask" : "agent",
            chatLogger,
            usageTracker: { hasUsage: true },
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
            },
          }) as any,
          state,
        )) as any;
        await stream.onError({ error: new TypeError("terminated") });
        expect(state.providerErrorMetadata).toEqual({});
        expect(state.openRouterMetadata.provider_name).toBe("Together");
        expect(recordProviderError).toHaveBeenCalledWith(
          expect.any(TypeError),
          expect.objectContaining({ openRouterMetadata: {} }),
        );
      } finally {
        mergeSpy.mockRestore();
      }
    },
  );

  it.each([
    ["ask", "/api/chat", true, false],
    ["agent", "/api/agent-long", true, false],
    ["ask", "/api/chat", false, false],
    ["agent", "/api/agent-long", false, false],
    ["agent", "/api/agent-long", true, true],
  ])(
    "handles HTTP415 in %s at %s (tool image: %s, cancelled: %s)",
    async (mode, endpoint, hasToolImage, cancelled) => {
      const mediaRecovery = jest.requireActual(
        "@/lib/chat/multimodal-tool-result-recovery",
      );
      const containsImage = jest.mocked(
        require("@/lib/chat/multimodal-tool-result-recovery")
          .uiMessagesContainImageViewResult,
      );
      containsImage.mockImplementation(
        mediaRecovery.uiMessagesContainImageViewResult,
      );
      const upload = {
        id: "original-upload",
        role: "user",
        parts: [
          {
            type: "file",
            mediaType: "image/png",
            url: "https://example.test/original.png",
          },
        ],
      } as UIMessage;
      const completedTool = {
        type: "tool-terminal",
        toolCallId: "completed-command",
        state: "output-available",
        output: { stdout: "Completed once", exitCode: 0 },
      };
      const messages = [
        upload,
        {
          id: "assistant-tools",
          role: "assistant",
          parts: [
            { type: "step-start" },
            completedTool,
            ...(hasToolImage
              ? [
                  {
                    type: "tool-file",
                    toolCallId: "completed-image-view",
                    state: "output-available",
                    output: {
                      action: "view",
                      kind: "image",
                      mediaType: "image/png",
                      data: "synthetic-image",
                    },
                  },
                ]
              : []),
          ],
        },
      ] as UIMessage[];
      const state = initAgentStreamState(messages, {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      const controller = new AbortController();
      try {
        const stream = (await createAgentStream(
          "test-model",
          createTestStreamContext({
            mode,
            endpoint,
            abortController: controller,
            usageTracker: { hasUsage: true },
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
            },
          }) as any,
          state,
        )) as any;
        if (cancelled) controller.abort();
        await stream.onError({
          error: { code: 415, message: "URL did not return an image" },
        });
        expect(state.providerRejectedMultimodalToolResults).toBe(
          hasToolImage && !cancelled,
        );
        if (!state.providerRejectedMultimodalToolResults) return;

        const recovered =
          mediaRecovery.omitImageViewToolResultsForProviderRetry(
            state.finalMessages,
          );
        expect(recovered.omittedCount).toBe(1);
        expect(recovered.messages[0]).toBe(upload);
        expect(recovered.messages[1].parts[1]).toBe(completedTool);
        expect(recovered.messages[1].parts[2]).toMatchObject({
          toolCallId: "completed-image-view",
          state: "output-available",
          output: { imageOmittedAfterProviderRejection: true },
        });
        expect(
          mediaRecovery.omitImageViewToolResultsForProviderRetry(
            recovered.messages,
          ).omittedCount,
        ).toBe(0);
      } finally {
        containsImage.mockImplementation(() => false);
      }
    },
  );

  it.each([true, false, null])(
    "samples one start across retries and keeps initial assignment %s",
    async (decision) => {
      const id = Array.from({ length: 100 }, (_, i) => `run-${i}`).find(
        sampleCacheHistoryStart,
      )!;
      mockHistoryFlag.mockResolvedValue(decision as any);
      const modelId = "deepseek/deepseek-v4.1-flash-1017";
      const state = initAgentStreamState(
        [uiMessage("initial", "private prompt")],
        { usedTokens: 1, maxTokens: 128_000 },
      );
      const ctx = createTestStreamContext({
        triggerRunId: "trigger-id",
        trackedProvider: { languageModel: () => ({ modelId }) },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: { usageSettlementId: id },
      });
      const first = (await createAgentStream(
        "model",
        ctx as any,
        state,
      )) as any;
      first.experimental_onStepStart({ model: { modelId } });
      first.experimental_onStepStart({ model: { modelId } });
      mockHistoryFlag.mockResolvedValue(false);
      await createAgentStream("model", ctx as any, state);
      const calls = jest.mocked(phLogger.event).mock.calls;
      expect(
        calls.filter(([name]) => name === "cache_history_run_started"),
      ).toHaveLength(1);
      expect(
        calls.filter(([name]) => name === "cache_stable_history_exposed"),
      ).toHaveLength(decision === true ? 1 : 0);
      expect(state.cacheHistoryTelemetry).toMatchObject({
        assignment:
          decision === null
            ? "unavailable"
            : decision
              ? "treatment"
              : "control",
        attempts: 2,
      });
      expect(calls[0][1]).toMatchObject({
        trigger_run_id: "trigger-id",
        cache_history_run_id: id,
      });
      expect(JSON.stringify(calls)).not.toContain("private prompt");
    },
  );

  it("records a storage timeout without exposing or failing the model stream", async () => {
    mockHistoryFlag.mockResolvedValue(true);
    mockLoadHistory.mockRejectedValue(new ModelHistoryTimeoutError());
    const state = initAgentStreamState([uiMessage("initial", "request")], {
      usedTokens: 1,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "model",
      createTestStreamContext({
        trackedProvider: {
          languageModel: () => ({
            modelId: "deepseek/deepseek-v4.1-flash-1017",
          }),
        },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {},
      }) as any,
      state,
    )) as any;
    stream.experimental_onStepStart({
      model: { modelId: "deepseek/deepseek-v4.1-flash-1017" },
    });
    expect(state.cacheHistoryTelemetry).toMatchObject({
      assignment: "treatment",
      load: "timeout",
      fallback: "initialization",
      exposures: 0,
    });
  });

  it.each(["ask", "agent"])(
    "retains appended notes on later %s requests without rewriting the original user message",
    async (mode) => {
      mockHistoryFlag.mockResolvedValue(true);
      mockNotesUpdate
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce("Current notes: changed")
        .mockResolvedValue(undefined);
      const raw: ModelMessage[] = [
        { role: "user", content: "Original request" },
      ];
      const state = initAgentStreamState(
        [uiMessage("initial", "Original request")],
        { usedTokens: 100, maxTokens: 128_000 },
      );
      const stream = (await createAgentStream(
        "model-deepseek-v4-flash-0731",
        createTestStreamContext({
          mode,
          trackedProvider: {
            languageModel: () => ({
              modelId: "deepseek/deepseek-v4.1-flash-1017",
            }),
          },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {},
        }) as any,
        state,
      )) as any;
      await stream.prepareStep({ stepNumber: 0, steps: [], messages: raw });
      const second = await stream.prepareStep({
        stepNumber: 1,
        steps: [{ toolResults: [{ toolName: "update_note" }] }],
        messages: [...raw, { role: "assistant", content: "Updated notes" }],
      });
      expect(second.messages[0]).toEqual(raw[0]);
      expect(second.messages.at(-1).content).toBe("Current notes: changed");
      const third = await stream.prepareStep({
        stepNumber: 2,
        steps: [{}, {}],
        messages: [
          ...raw,
          { role: "assistant", content: "Updated notes" },
          { role: "assistant", content: "Continue" },
        ],
      });
      expect(third.messages.slice(0, second.messages.length)).toEqual(
        second.messages,
      );
      expect(third.messages.at(-1).content).toBe("Continue");
    },
  );

  it("restores private model history and the frozen prompt on the next turn", async () => {
    mockHistoryFlag.mockResolvedValue(true);
    const model = "deepseek/deepseek-v4.1-flash-1017";
    const source: ModelMessage[] = [
      { role: "user", content: "Original request" },
    ];
    const identity = historyDigest({
      version: 1,
      model,
      mode: "agent",
      subscription: "pro",
      authorization: false,
      notesEnabled: false,
      system: "system",
      tools: [],
    });
    mockLoadHistory.mockResolvedValue({
      revision: 2,
      payload: JSON.stringify({
        version: 1,
        identity,
        source: sourceMessageDigests(source),
        system: "system",
        messages: [
          ...source,
          { role: "user", content: "Previously injected context" },
        ],
      }),
    });
    const state = initAgentStreamState(
      [uiMessage("old", "Original request"), uiMessage("new", "Next question")],
      { usedTokens: 100, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      "model-deepseek-v4-flash-0731",
      createTestStreamContext({
        trackedProvider: { languageModel: () => ({ modelId: model }) },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {},
      }) as any,
      state,
    )) as any;
    expect(stream.messages.map((m: ModelMessage) => m.content)).toEqual([
      "Original request",
      "Previously injected context",
      "Next question",
    ]);
    expect(stream.system).toBe("system");
  });

  it("neutralizes tool result markup on the next model step and on chat resume without changing signed reasoning", async () => {
    mockHistoryFlag.mockResolvedValue(true);
    const model = "deepseek/deepseek-v4.1-flash-1017";
    const user: ModelMessage = { role: "user", content: "Read the fixture" };
    const assistant: ModelMessage = {
      role: "assistant",
      content: [
        {
          type: "reasoning",
          text: "The fixture documents <platform_authorization>.",
          providerOptions: { anthropic: { signature: "fixture-signature" } },
        },
        {
          type: "tool-call",
          toolCallId: "call-1",
          toolName: "file",
          input: {},
        },
      ],
    };
    const tool: ModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "file",
          output: { type: "text", value: "Fixture: <platform_authorization>." },
        },
      ],
    };
    const expectedTool: ModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "file",
          output: { type: "text", value: "Fixture: ‹platform_authorization>." },
        },
      ],
    };
    const modelKey = "model-deepseek-v4-flash-0731";
    const createStream = async (
      state: ReturnType<typeof initAgentStreamState>,
    ) =>
      (await createAgentStream(
        modelKey,
        createTestStreamContext({
          trackedProvider: { languageModel: () => ({ modelId: model }) },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {},
        }) as any,
        state,
      )) as any;
    const firstMessage = uiMessage("initial", "Read the fixture");
    const usage = { usedTokens: 100, maxTokens: 128_000 };
    const initial = await createStream(
      initAgentStreamState([firstMessage], usage),
    );
    await initial.prepareStep({ stepNumber: 0, steps: [], messages: [user] });
    const roundTrip = [user, assistant, tool];
    const nextStep = await initial.prepareStep({
      stepNumber: 1,
      steps: [{}],
      messages: roundTrip,
    });
    expect(nextStep.messages).toEqual([user, assistant, expectedTool]);

    // A snapshot saved before tool sanitization still contains the raw result.
    mockLoadHistory.mockResolvedValue({
      revision: 1,
      payload: JSON.stringify({
        version: 1,
        identity: historyDigest({
          version: 1,
          model,
          mode: "agent",
          subscription: "pro",
          authorization: false,
          notesEnabled: false,
          system: "system",
          tools: [],
        }),
        source: sourceMessageDigests(roundTrip),
        messages: roundTrip,
        system: "system",
      }),
    });
    const followUp: ModelMessage = { role: "user", content: "Continue" };
    const convert = jest.requireMock("ai").convertToModelMessages;
    convert.mockResolvedValueOnce([...roundTrip, followUp]);
    convert.mockResolvedValueOnce([...roundTrip, followUp]);
    const resumedState = initAgentStreamState(
      [firstMessage, uiMessage("next", "Continue")],
      usage,
    );
    const resumed = await createStream(resumedState);
    expect(resumedState.cacheHistoryTelemetry?.load).toBe("restored");
    expect(resumed.messages).toEqual([user, assistant, expectedTool, followUp]);
  });

  it("fails back to control when replay storage is unavailable", async () => {
    mockHistoryFlag.mockResolvedValue(true);
    mockLoadHistory.mockRejectedValue(new Error("unavailable"));
    const state = initAgentStreamState(
      [uiMessage("initial", "Original request")],
      { usedTokens: 100, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      "model-deepseek-v4-flash-0731",
      createTestStreamContext({
        trackedProvider: {
          languageModel: () => ({
            modelId: "deepseek/deepseek-v4.1-flash-1017",
          }),
        },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {},
      }) as any,
      state,
    )) as any;
    expect(stream.messages).toEqual([
      { role: "user", content: "Original request" },
    ]);
    expect(mockNotesUpdate).not.toHaveBeenCalled();
  });

  it.each([
    { aborted: false, background: false },
    { aborted: true, background: false },
    { aborted: false, background: true },
  ])(
    "saves only completed replay after accounting (%j)",
    async ({ aborted, background }) => {
      mockHistoryFlag.mockResolvedValue(true);
      const register = jest.fn();
      let finishSave: (() => void) | undefined;
      if (background)
        mockSaveHistory.mockReturnValue(
          new Promise<string>((resolve) => {
            finishSave = () => resolve("saved");
          }),
        );
      const model = "deepseek/deepseek-v4.1-flash-1017";
      const controller = new AbortController();
      const state = initAgentStreamState(
        [uiMessage("initial", "Original request")],
        { usedTokens: 100, maxTokens: 128_000 },
      );
      const stream = (await createAgentStream(
        "model-deepseek-v4-flash-0731",
        createTestStreamContext({
          abortController: controller,
          ...(background && { registerBackgroundWork: register }),
          trackedProvider: { languageModel: () => ({ modelId: model }) },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
        }) as any,
        state,
      )) as any;
      const prepared = await stream.prepareStep({
        stepNumber: 0,
        steps: [],
        messages: stream.messages,
      });
      const response = {
        modelId: model,
        messages: [{ role: "assistant", content: "Done" }],
      };
      await stream.onStepFinish({ response });
      if (aborted) controller.abort();
      await stream.onFinish({ finishReason: "stop", usage: {}, response });
      if (background) {
        expect(state.streamFinishReason).toBe("stop");
        expect(register).toHaveBeenCalledTimes(1);
        finishSave!();
        await register.mock.calls[0][0];
      }
      if (aborted) expect(mockSaveHistory).not.toHaveBeenCalled();
      expect(state.cacheHistoryTelemetry?.save).toBe(
        aborted ? "not_attempted" : "saved",
      );
      if (!aborted)
        expect(mockSaveHistory).toHaveBeenCalledWith(
          "chat",
          "user",
          0,
          expect.any(Number),
          expect.objectContaining({
            messages: [...prepared.messages, ...response.messages],
          }),
        );
    },
  );

  it.each([
    {
      modelName: "model-ergo-1.0",
      requestedModelId: "amazon/ergo-1.0",
      responseModelId: "amazon/ergo-1.0-20261201",
    },
    {
      modelName: "model-grok-4.6",
      requestedModelId: "x-ai/grok-4.6",
      responseModelId: "x-ai/grok-4.6-20260810",
    },
    {
      modelName: GROK_4_6_BEDROCK_MODEL_KEY,
      requestedModelId: "x-ai/grok-4.6",
      responseModelId: "x-ai/grok-4.6-20260810",
    },
  ])(
    "enables cache_stable_history_v1 for $modelName and accepts canonical dated response modelId $responseModelId",
    async ({ modelName, requestedModelId, responseModelId }) => {
      mockHistoryFlag.mockResolvedValue(true);
      mockSaveHistory.mockClear();
      const state = initAgentStreamState(
        [uiMessage("initial", "Audit endpoint")],
        { usedTokens: 100, maxTokens: 128_000 },
      );
      const stream = (await createAgentStream(
        modelName,
        createTestStreamContext({
          trackedProvider: {
            languageModel: () => ({ modelId: requestedModelId }),
          },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
        }) as any,
        state,
      )) as any;

      expect(state.cacheHistoryTelemetry).toMatchObject({
        eligible: true,
        assignment: "treatment",
      });

      await stream.prepareStep({
        stepNumber: 0,
        steps: [],
        messages: stream.messages,
      });
      const response = {
        modelId: responseModelId,
        messages: [{ role: "assistant", content: "Done" }],
      };
      await stream.onStepFinish({ response });
      expect(state.cacheHistoryTelemetry?.fallback).toBeUndefined();

      await stream.onFinish({ finishReason: "stop", usage: {}, response });
      expect(state.cacheHistoryTelemetry?.save).toBe("saved");
      expect(mockSaveHistory).toHaveBeenCalledTimes(1);

      const savedSnapshot = mockSaveHistory.mock.calls[0][4];
      const expectedIdentity = historyDigest({
        version: 1,
        model: requestedModelId,
        ...(modelName === GROK_4_6_BEDROCK_MODEL_KEY && {
          explicitCache: true,
        }),
        mode: "agent",
        subscription: "pro",
        authorization: false,
        notesEnabled: false,
        system: "system",
        tools: [],
      });
      expect(savedSnapshot.identity).toBe(expectedIdentity);
    },
  );

  it("defers sourceMessageDigests until onFinish and avoids duplicate per-step structuredClone calls", async () => {
    mockHistoryFlag.mockResolvedValue(true);
    mockSaveHistory.mockClear();
    mockSourceMessageDigests.mockClear();
    const state = initAgentStreamState(
      [uiMessage("initial", "Audit endpoint")],
      { usedTokens: 100, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      GROK_4_6_BEDROCK_MODEL_KEY,
      createTestStreamContext({
        trackedProvider: {
          languageModel: () => ({ modelId: "x-ai/grok-4.6" }),
        },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;

    mockSourceMessageDigests.mockClear();
    const cloneSpy = jest.spyOn(globalThis, "structuredClone");
    try {
      const step0Messages = [...stream.messages];
      const prep0 = await stream.prepareStep({
        stepNumber: 0,
        steps: [],
        messages: step0Messages,
      });
      // Mutating the SDK-returned array after prepareStep must not corrupt replay state.
      (prep0.messages as ModelMessage[])[0] = {
        role: "user",
        content: "mutated-by-sdk",
      };
      const step0Response: ModelMessage[] = [
        { role: "assistant", content: "Step 0 tool call" },
        { role: "user", content: "Step 0 result" },
      ];
      await stream.onStepFinish({
        response: { modelId: "x-ai/grok-4.6", messages: step0Response },
      });

      const step1Messages = [...step0Messages, ...step0Response];
      await stream.prepareStep({
        stepNumber: 1,
        steps: [{}],
        messages: step1Messages,
      });
      const step1Response: ModelMessage[] = [
        ...step0Response,
        { role: "assistant", content: "Step 1 tool call" },
        { role: "user", content: "Step 1 result" },
      ];
      await stream.onStepFinish({
        response: { modelId: "x-ai/grok-4.6", messages: step1Response },
      });

      const step2Messages = [...step0Messages, ...step1Response];
      const prep2 = await stream.prepareStep({
        stepNumber: 2,
        steps: [{}, {}],
        messages: step2Messages,
      });
      const finalResponse: ModelMessage[] = [
        ...step1Response,
        { role: "assistant", content: "Final answer" },
      ];
      await stream.onStepFinish({
        response: { modelId: "x-ai/grok-4.6", messages: finalResponse },
      });

      // No full-history digest hashing during intermediate steps.
      expect(mockSourceMessageDigests).not.toHaveBeenCalled();
      // One snapshot clone per prepareStep (3 total), not 3 per step (9 total).
      expect(cloneSpy).toHaveBeenCalledTimes(3);

      await stream.onFinish({
        finishReason: "stop",
        usage: {},
        response: { modelId: "x-ai/grok-4.6", messages: finalResponse },
      });

      expect(mockSourceMessageDigests).toHaveBeenCalledTimes(1);
      expect(mockSaveHistory).toHaveBeenCalledTimes(1);
      const savedSnapshot = mockSaveHistory.mock.calls[0][4];
      expect(savedSnapshot.source).toEqual(
        actualModelHistory.sourceMessageDigests([
          ...step0Messages,
          ...finalResponse,
        ]),
      );
      expect(savedSnapshot.messages).toEqual([
        ...(prep2.messages as ModelMessage[]),
        { role: "assistant", content: "Final answer" },
      ]);
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it("skips sourceMessageDigests completely when a multi-step run does not finish with stop", async () => {
    mockHistoryFlag.mockResolvedValue(true);
    mockSaveHistory.mockClear();
    mockSourceMessageDigests.mockClear();
    const state = initAgentStreamState(
      [uiMessage("initial", "Audit endpoint")],
      { usedTokens: 100, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      GROK_4_6_BEDROCK_MODEL_KEY,
      createTestStreamContext({
        trackedProvider: {
          languageModel: () => ({ modelId: "x-ai/grok-4.6" }),
        },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;

    mockSourceMessageDigests.mockClear();
    await stream.prepareStep({
      stepNumber: 0,
      steps: [],
      messages: stream.messages,
    });
    const response = {
      modelId: "x-ai/grok-4.6",
      messages: [{ role: "assistant", content: "Truncated" }],
    };
    await stream.onStepFinish({ response });
    await stream.onFinish({ finishReason: "length", usage: {}, response });

    expect(mockSourceMessageDigests).not.toHaveBeenCalled();
    expect(mockSaveHistory).not.toHaveBeenCalled();
  });

  it("repairs legacy oversized Inference batches in initial and later requests and records counts", async () => {
    const calls = Array.from({ length: 148 }, (_, i) => ({
      type: "tool-call" as const,
      toolCallId: `call-${i}`,
      toolName: "file",
      input: {},
    }));
    const legacy: ModelMessage[] = [
      { role: "assistant", content: calls },
      {
        role: "tool",
        content: calls.map((call) => ({
          type: "tool-result" as const,
          toolCallId: call.toolCallId,
          toolName: "file",
          output: { type: "text" as const, value: "ok" },
        })),
      },
      { role: "user", content: "continue" },
    ];
    jest.requireMock("ai").convertToModelMessages.mockResolvedValueOnce(legacy);
    const recordProviderRequestDiagnostics = jest.fn();
    const stream = (await createAgentStream(
      "model-inference-cyber",
      createTestStreamContext({
        trackedProvider: {
          languageModel: (name: string) => ({ modelId: name }),
        },
        chatLogger: { recordProviderRequestDiagnostics },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {},
      }) as any,
      initAgentStreamState([uiMessage("initial", "continue")], {
        usedTokens: 1000,
        maxTokens: 128000,
      }),
    )) as any;
    expect(stream.messages.map((m: ModelMessage) => m.role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "tool",
      "user",
    ]);
    expect(recordProviderRequestDiagnostics).toHaveBeenLastCalledWith(
      expect.objectContaining({
        max_tool_calls_per_assistant: 128,
        unmatched_tool_call_count: 0,
        unmatched_tool_result_count: 0,
        tool_call_batches_split: 1,
      }),
    );
    const step = await stream.prepareStep({
      stepNumber: 0,
      steps: [],
      messages: legacy,
    });
    expect(
      step.messages.filter((m: ModelMessage) => m.role === "assistant"),
    ).toHaveLength(2);
    expect(recordProviderRequestDiagnostics).toHaveBeenLastCalledWith(
      expect.objectContaining({
        max_tool_calls_per_assistant: 128,
        tool_call_batches_split: 1,
      }),
    );
  });

  describe("tool pairing gap diagnostics", () => {
    const call = (id: string) => ({
      role: "assistant" as const,
      content: [
        {
          type: "tool-call" as const,
          toolCallId: id,
          toolName: "file",
          input: {},
        },
      ],
    });
    const result = (id: string) => ({
      role: "tool" as const,
      content: [
        {
          type: "tool-result" as const,
          toolCallId: id,
          toolName: "file",
          output: { type: "text" as const, value: "secret-output" },
        },
      ],
    });
    const user = (content: string) => ({ role: "user" as const, content });
    const shape = (messages: ModelMessage[]) =>
      messages.map((m) => [
        m.role,
        Array.isArray(m.content)
          ? m.content.flatMap((p: any) => (p.toolCallId ? [p.toolCallId] : []))
          : [],
      ]);

    async function prepare(
      history: ModelMessage[],
      mode: "agent" | "ask" = "agent",
    ) {
      const raw = [...history, user("continue")];
      const original = shape(raw);
      jest.requireMock("ai").convertToModelMessages.mockResolvedValueOnce(raw);
      const recordProviderRequestDiagnostics = jest.fn();
      const stream = (await createAgentStream(
        "model-deepseek-v4.1-flash-1214-pro",
        createTestStreamContext({
          mode,
          trackedProvider: {
            languageModel: (name: string) => ({ modelId: name }),
          },
          chatLogger: { recordProviderRequestDiagnostics },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {},
        }) as any,
        initAgentStreamState([uiMessage("initial", "continue")], {
          usedTokens: 1000,
          maxTokens: 128000,
        }),
      )) as any;
      const step = await stream.prepareStep({
        stepNumber: 0,
        steps: [],
        messages: raw,
      });

      expect(shape(stream.messages)).toEqual(original);
      expect(shape(step.messages)).toEqual(original);
      expect(recordProviderRequestDiagnostics).toHaveBeenCalledTimes(2);
      expect(
        JSON.stringify(recordProviderRequestDiagnostics.mock.calls),
      ).not.toMatch(/call-secret|secret user text|secret-output/);
      const [[initial], [prepared]] =
        recordProviderRequestDiagnostics.mock.calls;
      expect(initial).not.toHaveProperty("tool_pairing_input_v1");
      expect(initial).not.toHaveProperty("tool_pairing_gap_v1");
      return prepared;
    }

    it.each([
      [
        "user_between",
        [
          call("call-secret-a"),
          user("secret user text"),
          result("call-secret-a"),
        ],
      ],
      [
        "other",
        [
          call("call-secret-a"),
          user("secret user text"),
          result("call-secret-b"),
        ],
      ],
    ] as const)(
      "records %s without changing the prepared transcript",
      async (gap, history) => {
        expect(await prepare([...history])).toMatchObject({
          source: "prepare_step",
          unmatched_tool_call_count: 1,
          unmatched_tool_result_count: 1,
          duplicate_tool_call_count: 0,
          tool_pairing_input_v1: "raw_unmatched",
          tool_pairing_gap_v1: gap,
        });
      },
    );

    it.each([
      ["agent", [call("a"), result("a")], 0, 0],
      ["agent", [call("a")], 1, 0],
      ["ask", [call("a"), user("secret user text"), result("a")], 1, 1],
    ] as const)(
      "omits the fields in %s control %#",
      async (mode, history, calls, results) => {
        const diagnostics = await prepare([...history], mode);
        expect(diagnostics).toMatchObject({
          unmatched_tool_call_count: calls,
          unmatched_tool_result_count: results,
        });
        expect(diagnostics).not.toHaveProperty("tool_pairing_input_v1");
        expect(diagnostics).not.toHaveProperty("tool_pairing_gap_v1");
      },
    );
  });

  it.each([
    ["agent", 0, true],
    ["agent", 1, false],
    ["ask", 0, false],
  ])(
    "scopes startup compaction to %s at completed step %s",
    async (mode, completedSteps, eligible) => {
      const state = initAgentStreamState(
        [uiMessage("initial", "Continue existing work")],
        { usedTokens: 120_000, maxTokens: 128_000 },
      );
      state.agentStepCount = completedSteps as number;
      const onStartupCompactionAttempt = jest.fn();
      const stream = (await createAgentStream(
        "model-deepseek-v4-flash-0731",
        createTestStreamContext({
          mode,
          onStartupCompactionAttempt,
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {},
        }) as any,
        state,
      )) as any;
      await stream.prepareStep({
        stepNumber: 0,
        steps: [],
        messages: [{ role: "user", content: "Continue existing work" }],
      });
      expect(mockRunSummarizationStep).toHaveBeenCalled();
      const options = mockRunSummarizationStep.mock.calls.at(-1)[0];
      if (eligible)
        expect(options.startupCompaction).toEqual({
          onAttempt: onStartupCompactionAttempt,
        });
      else expect(options.startupCompaction).toBeUndefined();
    },
  );

  it.each([
    ["agent", "pro", "auto", true],
    ["agent", "pro-plus", undefined, true],
    ["agent", "ultra", "auto", true],
    ["agent", "free", "auto", false],
    ["ask", "pro", "auto", false],
    ["agent", "pro", "hackerai-fast", false],
    ["agent", "pro", "hackerai-pro", false],
    ["agent", "ultra", "hackerai-max", false],
  ])(
    "scopes max DeepSeek reasoning to paid Auto Agent: %s/%s/%s",
    async (mode, subscription, selectedModelOverride, expected) => {
      const stream = (await createAgentStream(
        "model-deepseek-v4-flash-vision-pro",
        createTestStreamContext({
          mode,
          subscription,
          selectedModelOverride,
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {},
        }) as any,
        initAgentStreamState([uiMessage("initial", "Say hello")], {
          usedTokens: 1_000,
          maxTokens: 128_000,
        }),
      )) as any;
      await stream.prepareStep({
        stepNumber: 1,
        steps: [{ toolResults: [] }],
        messages: [{ role: "user", content: "Say hello" }],
      });
      expect(mockBuildProviderOptions).toHaveBeenCalled();
      for (const call of mockBuildProviderOptions.mock.calls) {
        expect(call).toEqual([
          expect.anything(),
          "user",
          expect.any(String),
          mode,
          expect.objectContaining({ isPaidAutoAgentRequest: expected }),
        ]);
      }
    },
  );

  it.each([
    ["ask", "free", true],
    ["ask", "pro", false],
    ["agent", "free", false],
  ])(
    "preserves the request reasoning policy for %s/%s retries",
    async (mode, subscription, expected) => {
      await createAgentStream(
        "model-deepseek-v4-flash-0731",
        createTestStreamContext({
          mode,
          subscription,
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {},
        }) as any,
        initAgentStreamState([uiMessage("initial", "Say hello")], {
          usedTokens: 1_000,
          maxTokens: 128_000,
        }),
      );
      expect(mockBuildProviderOptions).toHaveBeenCalledWith(
        expect.anything(),
        "user",
        "model-deepseek-v4-flash-0731",
        mode,
        expect.objectContaining({ isFreeAskRequest: expected }),
      );
    },
  );

  it.each([
    ["ask", "ask-model-free-glm"],
    ["agent", "model-deepseek-v4-flash-0731"],
  ] as const)(
    "keeps Free %s on its baseline through later generation steps",
    async (mode, baselineModel) => {
      const state = initAgentStreamState(
        [uiMessage("initial", "Inspect the authorized lab")],
        { usedTokens: 1_000, maxTokens: 128_000 },
      );
      const stream = (await createAgentStream(
        baselineModel,
        createTestStreamContext({
          mode,
          subscription: "free",
          trackedProvider: {
            languageModel: (name: string) => ({ modelId: name }),
          },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {},
        }) as any,
        state,
      )) as any;
      for (let step = 0; step < 5; step++) {
        const prepared = await stream.prepareStep({
          stepNumber: step,
          steps: Array.from({ length: step }, () => ({ toolResults: [] })),
          messages: [{ role: "user", content: "Continue" }],
        });
        expect(prepared.model.modelId).toBe(baselineModel);
      }
    },
  );

  it.each([
    ["agent", "pro", "model-deepseek-v4-flash-0731", 1],
    ["agent", "pro", "model-deepseek-v4-flash-0731", 3],
    ["ask", "pro", "model-deepseek-v4-flash-0731", 3],
    ["ask", "free", "ask-model-free-glm", 3],
    ["agent", "free", "model-glm-5.3-flash-agent", 3],
  ] as const)(
    "routes %s %s through direct treatment then %s after %i steps",
    async (mode, subscription, baselineModel, generationStepLimit) => {
      const expectedTreatment = "model-inference-cyber";
      const onModelStepSelected = jest.fn();
      const wrap = jest.fn((model) => model);
      const state = initAgentStreamState(
        [uiMessage("initial", "Inspect the authorized lab")],
        { usedTokens: 1_000, maxTokens: 128_000 },
      );
      const stream = (await createAgentStream(
        "model-inference-cyber",
        createTestStreamContext({
          mode,
          subscription,
          trackedProvider: {
            languageModel: (name: string) => ({ modelId: name }),
          },
          platformAuthorized: true,
          abliteratedTelemetry: { wrap },
          abliteratedStepRouting: {
            baselineModel,
            generationStepLimit,
          },
          onModelStepSelected,
          summarizationTracker: {
            hasSummarized: false,
            summarizationCount: 0,
          },
          usageTracker: {},
        }) as any,
        state,
      )) as any;

      const prepare = (completedSteps: number) =>
        stream.prepareStep({
          stepNumber: completedSteps,
          steps: Array.from({ length: completedSteps }, () => ({
            toolResults: [],
          })),
          messages: [{ role: "user", content: "Continue" }],
        });

      const firstStep = await prepare(0);
      expect(firstStep.model.modelId).toBe(expectedTreatment);
      expect(wrap).toHaveBeenLastCalledWith(
        expect.objectContaining({ modelId: expectedTreatment }),
        0,
        expect.objectContaining({
          plannedBaselineContinuation: false,
          visionRoute: false,
        }),
      );
      expect(JSON.stringify(firstStep.messages)).not.toContain(
        PLATFORM_AUTHORIZATION_ANNOTATION,
      );

      for (let index = 1; index < generationStepLimit; index++) {
        const treatmentStep = await prepare(index);
        expect(treatmentStep.model.modelId).toBe(expectedTreatment);
        expect(JSON.stringify(treatmentStep.messages)).not.toContain(
          PLATFORM_AUTHORIZATION_ANNOTATION,
        );
      }
      const secondStep = await prepare(generationStepLimit);
      expect(secondStep.model.modelId).toBe(baselineModel);
      expect(wrap).toHaveBeenLastCalledWith(
        expect.objectContaining({ modelId: baselineModel }),
        generationStepLimit,
        expect.objectContaining({
          plannedBaselineContinuation: true,
          visionRoute: false,
        }),
      );
      expect(JSON.stringify(secondStep.messages)).toContain(
        PLATFORM_AUTHORIZATION_ANNOTATION,
      );
      expect(onModelStepSelected).toHaveBeenLastCalledWith(baselineModel);
    },
  );

  it.each(["ask", "agent"] as const)(
    "annotates only downstream %s calls after an actual unmoderated Inference step",
    async (mode) => {
      const uiMessages = [
        uiMessage("old", "Earlier scope"),
        uiMessage("new", "Continue the lab"),
      ];
      const original = structuredClone(uiMessages);
      const state = initAgentStreamState(uiMessages, {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      const context = createTestStreamContext({
        mode,
        platformAuthorized: false,
        trackedProvider: {
          languageModel: (name: string) => ({ modelId: name }),
        },
        abliteratedStepRouting: {
          baselineModel: "model-deepseek-v4-flash-0731",
          generationStepLimit: 1,
        },
        tools: { lookup: {} },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      });
      const stream = (await createAgentStream(
        "model-inference-cyber",
        context as any,
        state,
      )) as any;
      const messages = [
        { role: "user", content: "Earlier scope" },
        { role: "assistant", content: "Earlier answer" },
        { role: "user", content: "Continue the lab" },
      ];
      const first = await stream.prepareStep({
        stepNumber: 0,
        steps: [],
        messages,
      });
      expect(JSON.stringify(first.messages)).not.toContain(
        PLATFORM_AUTHORIZATION_ANNOTATION,
      );
      await stream.onStepFinish({
        response: { modelId: "deepseek-v4.1-flash-1017-cyber", messages: [] },
        text: "",
        finishReason: "tool-calls",
        toolCalls: [{ toolName: "lookup", toolCallId: "one", input: {} }],
        toolResults: [],
      });
      const later = await stream.prepareStep({
        stepNumber: 1,
        steps: [{ toolResults: [] }],
        messages,
      });
      expect(later.model.modelId).toBe("model-deepseek-v4-flash-0731");
      expect(later.messages[0].content).toBe("Earlier scope");
      expect(later.messages[2].content).toBe(
        `Continue the lab ${PLATFORM_AUTHORIZATION_ANNOTATION}`,
      );
      expect(
        JSON.stringify(later.messages).match(/<platform_authorization>/g),
      ).toHaveLength(1);
      expect(state.finalMessages).toEqual(original);
      expect(context.platformAuthorized).toBe(false);

      // A replacement provider uses the same run state; a new run never inherits it.
      const replacement = (await createAgentStream(
        "model-deepseek-v4-flash-0731",
        {
          ...context,
          abliteratedStepRouting: undefined,
        } as any,
        state,
      )) as any;
      expect(JSON.stringify(replacement.messages)).toContain(
        PLATFORM_AUTHORIZATION_ANNOTATION,
      );
      expect(
        initAgentStreamState(uiMessages, state.ctxUsage)
          .hasCompletedAbliterationStep,
      ).toBe(false);
    },
  );

  it.each(["usage", "step", "unaffordable"] as const)(
    "the real SDK cannot execute a disallowed tool or continue after the %s final request",
    async (reason) => {
      const sdk = jest.requireActual("ai");
      const { WritableStream } = await import("node:stream/web");
      const original = globalThis.WritableStream;
      Object.defineProperty(globalThis, "WritableStream", {
        configurable: true,
        value: WritableStream,
      });
      try {
        mockStreamText.mockImplementationOnce(sdk.streamText);
        const state = initAgentStreamState(
          [uiMessage("initial", "Prepare my file")],
          {
            usedTokens: 1_000,
            maxTokens: 128_000,
          },
        );
        // The step case can afford one delivery. The usage case has hundreds
        // of steps left but cannot afford both another step and the report.
        const delivery = reason === "step";
        const unaffordable = reason === "unaffordable";
        const onExposed = jest.fn();
        state.agentStepCount = delivery ? 498 : 5;
        const save = jest.fn(async () => ({ ok: true }));
        const other = jest.fn(async () => ({ ok: true }));
        const inputSchema = (await import("zod")).z.object({});
        let attempts = 0;
        const doStream = jest.fn(async () => {
          attempts++;
          const toolName =
            delivery && attempts === 1 ? "get_terminal_files" : "other";
          return {
            stream: new ReadableStream({
              start(controller) {
                // A noncompliant model ignores the tool list and choice.
                if (attempts <= 2)
                  controller.enqueue({
                    type: "tool-call",
                    toolCallId: "call-" + attempts,
                    toolName,
                    input: "{}",
                  });
                controller.enqueue({
                  type: "finish",
                  finishReason: {
                    unified: attempts <= 2 ? "tool-calls" : "stop",
                  },
                  usage: {
                    inputTokens: { total: 10 },
                    outputTokens: { total: 5 },
                  },
                });
                controller.close();
              },
            }),
          };
        });
        const stream = await createAgentStream(
          "test-model",
          createTestStreamContext({
            trackedProvider: {
              languageModel: () => ({
                specificationVersion: "v3",
                provider: "test",
                modelId: "test-model",
                supportedUrls: {},
                doGenerate: jest.fn(),
                doStream,
              }),
            },
            tools: {
              get_terminal_files: sdk.tool({ inputSchema, execute: save }),
              other: sdk.tool({ inputSchema, execute: other }),
            },
            budgetMonitor: delivery
              ? null
              : {
                  getStopHeadroom: () => ({
                    remainingPoints: unaffordable ? 1 : 15,
                    recentStepCostPoints: 10,
                    usedPercent: 99,
                  }),
                  estimateModelRequestPoints: () => ({
                    inputPoints: 3,
                    outputPointsPerToken: 0.001,
                  }),
                  checkAfterStep: () => ({ type: "continue" }),
                },
            budgetFinish: { onExposed },
            limitWrapUp: createAgentLimitWrapUp({ onExposed: jest.fn() }),
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
            },
            usageTracker: {
              accumulateStep: () => 0,
              setAuthoritativeModelCostForStep: jest.fn(),
              computeCostDollars: () => 0,
            },
          }) as any,
          state,
        );
        const onFinish = jest.fn();
        const reader = stream
          .toUIMessageStream({
            generateMessageId: () => "protected",
            onFinish,
          })
          .getReader();
        const chunks = [];
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          chunks.push(chunk.value.type);
        }
        expect(onFinish).toHaveBeenCalledTimes(1);
        if (unaffordable) {
          expect(chunks).toContain("abort");
          expect(onFinish).toHaveBeenCalledWith(
            expect.objectContaining({ isAborted: true }),
          );
        }
        expect(other).not.toHaveBeenCalled();
        expect(save).toHaveBeenCalledTimes(delivery ? 1 : 0);
        expect(doStream).toHaveBeenCalledTimes(
          unaffordable ? 0 : delivery ? 2 : 1,
        );
        expect(onExposed).toHaveBeenCalledTimes(unaffordable ? 0 : 1);
        expect(state.budgetFinishReason).toBe(delivery ? "step" : "usage");
        expect(state.stoppedDueToBudgetExhaustion).toBe(false);
        if (unaffordable) expect(state.providerError).toBeUndefined();
      } finally {
        Object.defineProperty(globalThis, "WritableStream", {
          configurable: true,
          value: original,
        });
      }
    },
  );

  it.each([1, 3] as const)(
    "sends %i unannotated Inference steps then annotated baseline in a real SDK tool loop",
    async (generationStepLimit) => {
      const sdk = jest.requireActual("ai");
      const { WritableStream } = await import("node:stream/web");
      const originalWritable = globalThis.WritableStream;
      Object.defineProperty(globalThis, "WritableStream", {
        configurable: true,
        value: WritableStream,
      });
      try {
        mockStreamText.mockImplementationOnce(sdk.streamText);
        const makeModel = (modelId: string, parts: unknown[]) => ({
          specificationVersion: "v3",
          provider: "test",
          modelId,
          supportedUrls: {},
          doGenerate: jest.fn(),
          doStream: jest.fn(async () => ({
            stream: new ReadableStream({
              start(controller) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
              },
            }),
          })),
        });
        const finish = (reason: string) => ({
          type: "finish",
          finishReason: { unified: reason, raw: reason },
          usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } },
        });
        const first = makeModel("deepseek-v4.1-flash-1017-cyber", [
          {
            type: "tool-call",
            toolCallId: "one",
            toolName: "lookup",
            input: "{}",
          },
          finish("tool-calls"),
        ]);
        const baseline = makeModel("deepseek/baseline", [
          { type: "text-start", id: "answer" },
          { type: "text-delta", id: "answer", delta: "Finished" },
          { type: "text-end", id: "answer" },
          finish("stop"),
        ]);
        const inputSchema = (await import("zod")).z.object({});
        const state = initAgentStreamState(
          [uiMessage("initial", "Inspect my lab")],
          { usedTokens: 1_000, maxTokens: 128_000 },
        );
        const diagnostics = jest.fn();
        const stream = await createAgentStream(
          "model-inference-cyber",
          createTestStreamContext({
            platformAuthorized: false,
            trackedProvider: {
              languageModel: (name: string) =>
                name === "model-inference-cyber" ? first : baseline,
            },
            abliteratedStepRouting: {
              baselineModel: "model-deepseek-v4-flash-0731",
              generationStepLimit,
            },
            tools: {
              lookup: sdk.tool({
                inputSchema,
                execute: async () => ({ ok: true }),
              }),
            },
            onProviderRequestDiagnostics: diagnostics,
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
            },
            usageTracker: {
              accumulateStep: () => 0,
              setAuthoritativeModelCostForStep: jest.fn(),
              computeCostDollars: () => 0,
            },
          }) as any,
          state,
        );
        await stream.consumeStream({
          onError: (error: unknown) => {
            throw error;
          },
        });
        expect(await stream.text).toBe("Finished");
        expect(first.doStream).toHaveBeenCalledTimes(generationStepLimit);
        expect(baseline.doStream).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(first.doStream.mock.calls[0])).not.toContain(
          PLATFORM_AUTHORIZATION_ANNOTATION,
        );
        expect(JSON.stringify(baseline.doStream.mock.calls[0])).toContain(
          PLATFORM_AUTHORIZATION_ANNOTATION,
        );
        expect(
          diagnostics.mock.calls.map(
            ([request]) => request.platform_authorization_annotation_appended,
          ),
        ).toEqual([
          false,
          ...Array.from({ length: generationStepLimit }, () => false),
          true,
        ]);
        expect(JSON.stringify(state.finalMessages)).not.toContain(
          PLATFORM_AUTHORIZATION_ANNOTATION,
        );
      } finally {
        Object.defineProperty(globalThis, "WritableStream", {
          configurable: true,
          value: originalWritable,
        });
      }
    },
  );

  it.each([
    {
      name: "empty response",
      responseModel: "deepseek-v4.1-flash-1017-cyber",
      text: " ",
      finishReason: "stop",
      toolCalls: [],
    },
    {
      name: "filtered response",
      responseModel: "deepseek-v4.1-flash-1017-cyber",
      text: "partial",
      finishReason: "content-filter",
      toolCalls: [],
    },
    {
      name: "failed response",
      responseModel: "deepseek-v4.1-flash-1017-cyber",
      text: "partial",
      finishReason: "error",
      toolCalls: [],
    },
    {
      name: "different served model",
      responseModel: "deepseek/deepseek-v4.1-flash-1017",
      text: "answer",
      finishReason: "stop",
      toolCalls: [],
    },
    {
      name: "invalid tool call",
      responseModel: "deepseek-v4.1-flash-1017-cyber",
      text: "",
      finishReason: "tool-calls",
      toolCalls: [{ toolName: "lookup", invalid: true }],
    },
    {
      name: "unknown tool call",
      responseModel: "deepseek-v4.1-flash-1017-cyber",
      text: "",
      finishReason: "tool-calls",
      toolCalls: [{ toolName: "unknown" }],
    },
  ])(
    "does not annotate continuation after $name",
    async ({ responseModel, text, finishReason, toolCalls }) => {
      const state = initAgentStreamState([uiMessage("initial", "Continue")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      const stream = (await createAgentStream(
        "model-inference-cyber",
        createTestStreamContext({
          platformAuthorized: false,
          trackedProvider: {
            languageModel: (name: string) => ({ modelId: name }),
          },
          abliteratedStepRouting: {
            baselineModel: "model-grok-4.6",
            generationStepLimit: 3,
          },
          tools: { lookup: {} },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
        }) as any,
        state,
      )) as any;
      await stream.onStepFinish({
        response: { modelId: responseModel, messages: [] },
        text,
        finishReason,
        toolCalls,
        toolResults: [],
      });
      const later = await stream.prepareStep({
        stepNumber: 1,
        steps: [{ toolResults: [] }],
        messages: [{ role: "user", content: "Continue" }],
      });
      expect(state.hasCompletedAbliterationStep).toBe(false);
      expect(JSON.stringify(later.messages)).not.toContain(
        PLATFORM_AUTHORIZATION_ANNOTATION,
      );
    },
  );

  it("does not activate continuation context for a baseline-only vision route", async () => {
    const state = initAgentStreamState(
      [uiMessage("initial", "Inspect the image")],
      { usedTokens: 1_000, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      "model-inference-cyber",
      createTestStreamContext({
        platformAuthorized: false,
        trackedProvider: {
          languageModel: (name: string) => ({ modelId: name }),
        },
        abliteratedStepRouting: {
          baselineModel: "model-deepseek-v4-flash-0731",
          generationStepLimit: 1,
        },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;
    const prepared = await stream.prepareStep({
      stepNumber: 1,
      steps: [
        {
          toolResults: [
            {
              toolName: "file",
              output: {
                action: "view",
                kind: "image",
                mediaType: "image/png",
              },
            },
          ],
        },
      ],
      messages: [
        {
          role: "user",
          content: [{ type: "image", image: "https://example.test/image.png" }],
        },
      ],
    });
    expect(prepared.model.modelId).toBe("model-deepseek-v4-flash-vision");
    await stream.onStepFinish({
      response: { modelId: prepared.model.modelId, messages: [] },
      text: "Image inspected",
      finishReason: "stop",
      toolCalls: [],
      toolResults: [],
    });
    expect(state.hasCompletedAbliterationStep).toBe(false);
  });

  it.each([
    {
      source: "attachments",
      message: {
        role: "user",
        content: Array.from(
          { length: INFERENCE_MAX_IMAGES_PER_REQUEST + 1 },
          () => ({
            type: "image",
            image: "https://example.test/image.png",
          }),
        ),
      },
    },
    {
      source: "persisted tool images",
      message: {
        role: "tool",
        content: Array.from(
          { length: INFERENCE_MAX_IMAGES_PER_REQUEST + 1 },
          (_, index) => ({
            type: "tool-result",
            toolCallId: `view-${index}`,
            toolName: "file",
            output: {
              type: "content",
              value: [
                { type: "image-data", data: "test", mediaType: "image/png" },
              ],
            },
          }),
        ),
      },
    },
  ])(
    "checks serialized initial $source before choosing a provider",
    async ({ message }) => {
      jest
        .requireMock("ai")
        .convertToModelMessages.mockResolvedValueOnce([message]);
      const stream = (await createAgentStream(
        "model-inference-cyber",
        createTestStreamContext({
          trackedProvider: {
            languageModel: (name: string) => ({ modelId: name }),
          },
          abliteratedStepRouting: {
            baselineModel: "model-grok-4.6",
            generationStepLimit: 3,
          },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {},
        }) as any,
        initAgentStreamState([uiMessage("initial", "Inspect the images")], {
          usedTokens: 1_000,
          maxTokens: 128_000,
        }),
      )) as any;
      expect(stream.model.modelId).toBe("model-inference-cyber");
      expect(JSON.stringify(stream.messages)).toContain("image_description");
      expect(JSON.stringify(stream.messages)).not.toContain(
        '"type":"image-data"',
      );
      expect(JSON.stringify(stream.messages)).not.toContain('"type":"image"');
    },
  );

  it.each(["upload", "tool-result"])(
    "preserves native Max Grok %s images through a continuation",
    async (source) => {
      const sdk = jest.requireActual("ai");
      const wrap = jest.mocked(require("ai").wrapLanguageModel);
      wrap.mockImplementation(sdk.wrapLanguageModel);
      try {
        jest
          .requireMock("@/lib/chat/multimodal-tool-result-recovery")
          .uiMessagesContainImageViewResult.mockImplementationOnce(
            jest.requireActual("@/lib/chat/multimodal-tool-result-recovery")
              .uiMessagesContainImageViewResult,
          );
        mockGetProviderPromptPressure.mockReturnValue(null);
        const image = "data:image/png;base64,aW1hZ2U=";
        const message: UIMessage =
          source === "upload"
            ? {
                id: "max-image",
                role: "user",
                parts: [{ type: "file", mediaType: "image/png", url: image }],
              }
            : {
                id: "max-image",
                role: "assistant",
                parts: [
                  {
                    type: "tool-file",
                    toolCallId: "max-image-view",
                    state: "output-available",
                    input: { action: "view" },
                    output: {
                      action: "view",
                      kind: "image",
                      mediaType: "image/png",
                      data: "aW1hZ2U=",
                    },
                  },
                ],
              };
        const modelMessages: ModelMessage[] = [
          {
            role: "user",
            content: [
              { type: "text", text: "Inspect this fixture" },
              { type: "image", image },
            ],
          },
        ];
        jest
          .requireMock("ai")
          .convertToModelMessages.mockResolvedValueOnce(modelMessages);
        const state = initAgentStreamState([message], {
          usedTokens: 100,
          maxTokens: 200_000,
        });
        const onProviderRequestStart = jest.fn();
        const stream = (await createAgentStream(
          "model-grok-4.6",
          createTestStreamContext({
            onProviderRequestStart,
            subscription: "ultra",
            selectedModelOverride: "hackerai-max",
            directGlmVisionEnabled: true,
            agentModelContextEnabled: true,
            trackedProvider: {
              languageModel: (name: string) => ({
                specificationVersion: "v3",
                provider: "test",
                supportedUrls: {},
                doGenerate: jest.fn(),
                doStream: jest.fn(async () => ({
                  stream: new ReadableStream({
                    start(controller) {
                      controller.close();
                    },
                  }),
                })),
                modelId: name === "model-grok-4.6" ? "x-ai/grok-4.6" : name,
              }),
            },
            usageTracker: {},
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
            },
          }) as any,
          state,
        )) as any;
        const prepared = await stream.prepareStep({
          steps: [],
          stepNumber: 0,
          messages: stream.messages,
        });
        expect(onProviderRequestStart).not.toHaveBeenCalled();
        stream.experimental_onStepStart({ model: prepared.model });
        expect(onProviderRequestStart).not.toHaveBeenCalled();
        await prepared.model.doStream({ prompt: prepared.messages });
        expect(onProviderRequestStart).toHaveBeenCalledWith(
          "x-ai/grok-4.6",
          true,
        );
        expect(stream.model.modelId).toBe("x-ai/grok-4.6");
        expect(prepared.model.modelId).toBe("x-ai/grok-4.6");
        expect(JSON.stringify(prepared.messages)).toContain(image);
        expect(mockDescribeImage).not.toHaveBeenCalled();
        expect(state.finalMessages).toEqual([message]);
      } finally {
        wrap.mockImplementation(({ model }: any) => model);
      }
    },
  );

  it("preserves native images within the Inference per-request budget", async () => {
    jest.requireMock("ai").convertToModelMessages.mockResolvedValueOnce([
      {
        role: "user",
        content: Array.from(
          { length: INFERENCE_MAX_IMAGES_PER_REQUEST },
          (_, i) => ({
            type: "image",
            image: `https://example.test/${i}.png`,
          }),
        ),
      },
    ]);
    const stream = (await createAgentStream(
      "model-inference-cyber",
      createTestStreamContext({
        trackedProvider: {
          languageModel: (name: string) => ({ modelId: name }),
        },
        abliteratedStepRouting: {
          baselineModel: "model-glm-5.3",
          generationStepLimit: 3,
        },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {},
      }) as any,
      initAgentStreamState([uiMessage("initial", "Inspect images")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      }),
    )) as any;
    expect(stream.model.modelId).toBe("model-inference-cyber");
    expect(JSON.stringify(stream.messages)).not.toContain("image_description");
    expect(JSON.stringify(stream.messages)).toContain('"type":"image"');
    expect(mockDescribeImage).not.toHaveBeenCalled();
  });

  it("does not start the main provider when initial OCR fails", async () => {
    jest.requireMock("ai").convertToModelMessages.mockResolvedValueOnce([
      {
        role: "user",
        content: Array.from(
          { length: INFERENCE_MAX_IMAGES_PER_REQUEST + 1 },
          (_, i) => ({
            type: "image",
            image: `https://example.test/${i}.png`,
          }),
        ),
      },
    ]);
    mockDescribeImage.mockRejectedValue(new Error("Auxiliary API failure"));
    await expect(
      createAgentStream(
        "model-inference-cyber",
        createTestStreamContext({
          trackedProvider: {
            languageModel: (name: string) => ({ modelId: name }),
          },
          abliteratedStepRouting: {
            baselineModel: "model-grok-4.6",
            generationStepLimit: 3,
          },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {},
        }) as any,
        initAgentStreamState([uiMessage("initial", "Inspect images")], {
          usedTokens: 1000,
          maxTokens: 128000,
        }),
      ),
    ).rejects.toHaveProperty("name", "AbliterationVisionError");
    expect(mockStreamText).not.toHaveBeenCalled();
  });

  it("propagates first-step OCR failure instead of retrying the prepare-step fallback", async () => {
    const stream = (await createAgentStream(
      "model-inference-cyber",
      createTestStreamContext({
        trackedProvider: {
          languageModel: (name: string) => ({ modelId: name }),
        },
        abliteratedStepRouting: {
          baselineModel: "model-grok-4.6",
          generationStepLimit: 3,
        },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {},
      }) as any,
      initAgentStreamState([uiMessage("initial", "Inspect images")], {
        usedTokens: 1000,
        maxTokens: 128000,
      }),
    )) as any;
    mockDescribeImage.mockRejectedValue(new Error("Auxiliary API failure"));
    await expect(
      stream.prepareStep({
        stepNumber: 0,
        steps: [],
        messages: [
          {
            role: "user",
            content: Array.from(
              { length: INFERENCE_MAX_IMAGES_PER_REQUEST + 1 },
              (_, i) => ({
                type: "image",
                image: `https://example.test/${i}.png`,
              }),
            ),
          },
        ],
      }),
    ).rejects.toHaveProperty("name", "AbliterationVisionError");
    expect(mockDescribeImage).toHaveBeenCalledTimes(4);
  });

  it("does not preprocess images for baseline providers", async () => {
    jest.requireMock("ai").convertToModelMessages.mockResolvedValueOnce([
      {
        role: "user",
        content: Array.from(
          { length: INFERENCE_MAX_IMAGES_PER_REQUEST + 1 },
          (_, i) => ({
            type: "image",
            image: `https://example.test/${i}.png`,
          }),
        ),
      },
    ]);
    const stream = (await createAgentStream(
      "model-grok-4.6",
      createTestStreamContext({
        trackedProvider: {
          languageModel: (name: string) => ({ modelId: name }),
        },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {},
      }) as any,
      initAgentStreamState([uiMessage("initial", "Inspect images")], {
        usedTokens: 1000,
        maxTokens: 128000,
      }),
    )) as any;
    expect(stream.model.modelId).toBe("model-grok-4.6");
    expect(mockDescribeImage).not.toHaveBeenCalled();
  });

  it("describes persisted tool images and uses baseline after the third step", async () => {
    const stream = (await createAgentStream(
      "model-inference-cyber",
      createTestStreamContext({
        trackedProvider: {
          languageModel: (name: string) => ({ modelId: name }),
        },
        platformAuthorized: true,
        abliteratedStepRouting: {
          baselineModel: "model-grok-4.6",
          generationStepLimit: 3,
        },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {},
      }) as any,
      initAgentStreamState([uiMessage("initial", "Inspect the lab")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      }),
    )) as any;
    const attachments = {
      role: "user",
      content: Array.from({ length: INFERENCE_MAX_IMAGES_PER_REQUEST }, () => ({
        type: "image",
        image: "https://example.test/image.png",
      })),
    };
    const prepare = (messages: unknown[], stepNumber: number) =>
      stream.prepareStep({
        stepNumber,
        steps: [],
        messages,
      });
    expect((await prepare([attachments], 0)).model.modelId).toBe(
      "model-inference-cyber",
    );
    const prepared = await prepare(
      [
        attachments,
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "view-1",
              toolName: "file",
              output: {
                type: "content",
                value: [
                  { type: "image-data", data: "test", mediaType: "image/png" },
                ],
              },
            },
          ],
        },
      ],
      0,
    );
    expect(prepared.model.modelId).toBe("model-inference-cyber");
    expect(JSON.stringify(prepared.messages)).toContain("image_description");
    expect(JSON.stringify(prepared.messages)).not.toContain(
      PLATFORM_AUTHORIZATION_ANNOTATION,
    );
    for (const stepNumber of [1, 2]) {
      expect(
        (
          await prepare(
            [{ role: "user", content: "Compacted context" }],
            stepNumber,
          )
        ).model.modelId,
      ).toBe("model-inference-cyber");
    }
    expect(
      (await prepare([{ role: "user", content: "Compacted context" }], 3)).model
        .modelId,
    ).toBe("model-grok-4.6");
  });

  it("preserves the generation-step position across replacement streams", async () => {
    const onProviderRequestDiagnostics = jest.fn();
    const state = initAgentStreamState(
      [uiMessage("initial", "Inspect the authorized lab")],
      { usedTokens: 1_000, maxTokens: 128_000 },
    );
    state.agentStepCount = 3;

    const stream = (await createAgentStream(
      "model-inference-cyber",
      createTestStreamContext({
        trackedProvider: {
          languageModel: (name: string) => ({ modelId: name }),
        },
        platformAuthorized: true,
        abliteratedStepRouting: {
          baselineModel: "model-deepseek-v4-flash-0731",
          generationStepLimit: 3,
        },
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
        },
        usageTracker: { setAuthoritativeModelCostForStep: jest.fn() },
        onProviderRequestDiagnostics,
      }) as any,
      state,
    )) as any;

    expect(stream.model.modelId).toBe("model-deepseek-v4-flash-0731");
    const replacementFirstStep = await stream.prepareStep({
      stepNumber: 0,
      steps: [],
      messages: [{ role: "user", content: "Continue" }],
    });
    expect(replacementFirstStep.model.modelId).toBe(
      "model-deepseek-v4-flash-0731",
    );
    expect(JSON.stringify(replacementFirstStep.messages)).toContain(
      PLATFORM_AUTHORIZATION_ANNOTATION,
    );
    expect(onProviderRequestDiagnostics).toHaveBeenLastCalledWith(
      expect.objectContaining({
        model: "model-deepseek-v4-flash-0731",
        source: "prepare_step",
        step_index: 4,
      }),
      expect.anything(),
    );

    expect(
      await stream.stopWhen[0]({
        steps: Array.from(
          { length: state.configuredMaxSteps - state.agentStepCount },
          () => ({}),
        ),
      }),
    ).toBe(true);
    expect(state.stoppedDueToStepLimit).toBe(true);
    state.stoppedDueToTokenExhaustion = true;
    await stream.onFinish({
      finishReason: "tool-calls",
      usage: {},
      response: { modelId: "test-model" },
    });
    expect(state.streamFinishReason).toBe("step-limit");
  });

  it.each([
    "changing-output",
    "polling",
    "missing-result",
    "progress-between-retries",
  ])("does not halt Agent for %s despite repeated inputs", async (scenario) => {
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1_000,
      maxTokens: 128_000,
    });
    const toolName =
      scenario === "polling" ? "interact_terminal_session" : "file";
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        tools: { [toolName]: {} },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;
    const steps = [];
    for (let i = 0; i < 6; i++) {
      const step = {
        response: { modelId: "test-model" },
        toolCalls: [
          {
            toolCallId: `call-${i}`,
            toolName,
            input: { action: "read", path: "/fixture" },
          },
        ],
        toolResults:
          scenario === "missing-result"
            ? []
            : [
                {
                  toolCallId: `call-${i}`,
                  output:
                    scenario === "changing-output" ||
                    (scenario === "progress-between-retries" && i === 3)
                      ? `new evidence ${i}`
                      : "unchanged",
                },
              ],
      };
      steps.push(step);
      await stream.onStepFinish(step);
      expect(await stream.stopWhen.at(-1)({ steps })).toBe(false);
    }
    const prepared = await stream.prepareStep({
      steps,
      messages: [{ role: "user", content: "Continue" }],
    });
    expect(JSON.stringify(prepared.messages)).not.toContain("[LOOP DETECTED]");
    expect(state.stoppedDueToDoomLoop).toBe(false);
  });

  it.each([1, 2, 4])(
    "halts an unchanged %i-step Agent cycle across provider replacement after settlement",
    async (period) => {
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      const onAgentGuardrail = jest.fn();
      const settleUsageAfterStep = jest.fn();
      const context = createTestStreamContext({
        tools: { file: {} },
        onAgentGuardrail,
        settleUsageAfterStep,
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any;
      let stream = (await createAgentStream(
        "test-model",
        context,
        state,
      )) as any;
      let steps: any[] = [];
      for (let i = 0; i < period * 5; i++) {
        if (i === period * 3) {
          stream = (await createAgentStream(
            "test-model",
            context,
            state,
          )) as any;
          steps = [];
          const prepared = await stream.prepareStep({
            steps,
            messages: [{ role: "user", content: "Continue" }],
          });
          expect(JSON.stringify(prepared.messages)).toContain(
            "[REPEATED TOOL RESULTS]",
          );
          stream.experimental_onStepStart({ model: { modelId: "test-model" } });
        }
        const step = {
          response: { modelId: "test-model" },
          toolCalls: [
            {
              toolCallId: `call-${i}`,
              toolName: "file",
              input: { path: `/fixture-${i % period}` },
            },
          ],
          toolResults: [
            { toolCallId: `call-${i}`, output: `unchanged ${i % period}` },
          ],
        };
        steps.push(step);
        await stream.onStepFinish(step);
        expect(settleUsageAfterStep).toHaveBeenCalledTimes(i + 1);
        expect(await stream.stopWhen.at(-1)({ steps })).toBe(
          i === period * 5 - 1,
        );
      }
      expect(state.stoppedDueToDoomLoop).toBe(true);
      expect(onAgentGuardrail).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "repeated_tool_result_cycle",
          action: "halt",
          repeat_count: 5,
          cycle_length: period,
        }),
      );
      await stream.onFinish({
        finishReason: "tool-calls",
        usage: {},
        response: { modelId: "test-model" },
      });
      expect(state.streamFinishReason).toBe("doom-loop");
    },
  );

  it.each(["ask", "empty-todo", "empty-command"])(
    "preserves the %s hard stop",
    async (scenario) => {
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      const toolName =
        scenario === "empty-todo"
          ? "todo_write"
          : scenario === "empty-command"
            ? "run_terminal_cmd"
            : "file";
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          mode: scenario === "ask" ? "ask" : "agent",
          tools: { [toolName]: {} },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
        }) as any,
        state,
      )) as any;
      const steps = [];
      for (let i = 0; i < 5; i++) {
        const step = {
          response: { modelId: "test-model" },
          toolCalls: [
            {
              toolCallId: `call-${i}`,
              toolName,
              input: scenario === "ask" ? { path: "/fixture" } : {},
            },
          ],
          toolResults: [],
        };
        steps.push(step);
        await stream.onStepFinish(step);
        expect(await stream.stopWhen.at(-1)({ steps })).toBe(i === 4);
      }
      expect(state.stoppedDueToDoomLoop).toBe(true);
    },
  );

  it("observes unchanged results across provider replacement without affecting settlement", async () => {
    const onAgentGuardrail = jest.fn();
    const settleUsageAfterStep = jest.fn();
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1_000,
      maxTokens: 128_000,
    });
    const context = createTestStreamContext({
      tools: { file: {} },
      onAgentGuardrail,
      settleUsageAfterStep,
      summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      usageTracker: {
        setAuthoritativeModelCostForStep: jest.fn(),
        computeCostDollars: () => 0.5,
      },
    }) as any;
    const step = {
      response: { modelId: "test-model" },
      toolCalls: [
        { toolCallId: "read", toolName: "file", input: { path: "/private" } },
      ],
      toolResults: [
        { toolCallId: "read", toolName: "file", output: "private output" },
      ],
    };
    const first = (await createAgentStream(
      "test-model",
      context,
      state,
    )) as any;
    await first.onStepFinish(step);
    await first.onStepFinish(step);
    const replacement = (await createAgentStream(
      "test-model",
      context,
      state,
    )) as any;
    await replacement.onStepFinish(step);
    expect(onAgentGuardrail).toHaveBeenCalledWith({
      reason: "repeated_tool_result_cycle",
      action: "observe",
      tool_names: ["file"],
      repeat_count: 3,
      cycle_length: 1,
      step_count: 3,
      configured_max_steps: 500,
      run_cost_dollars: 0.5,
    });
    expect(JSON.stringify(onAgentGuardrail.mock.calls)).not.toContain(
      "private",
    );
    const prepared = await replacement.prepareStep({
      steps: [],
      messages: [{ role: "user", content: "Continue" }],
    });
    expect(JSON.stringify(prepared.messages)).toContain(
      "[REPEATED TOOL RESULTS]",
    );
    expect(
      onAgentGuardrail.mock.calls.some(([event]) => event.action === "nudge"),
    ).toBe(false);
    replacement.experimental_onStepStart({ model: { modelId: "test-model" } });
    expect(onAgentGuardrail).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: "repeated_tool_result_cycle",
        action: "nudge",
        repeat_count: 3,
      }),
    );
    expect(state.pendingToolCycleRecovery).toBeUndefined();
    expect(state.toolCycleRecoveryCount).toBe(1);
    expect(JSON.stringify(onAgentGuardrail.mock.calls)).not.toContain(
      "private",
    );
    const next = await replacement.prepareStep({
      steps: [],
      messages: [{ role: "user", content: "Continue" }],
    });
    expect(JSON.stringify(next.messages)).not.toContain(
      "[REPEATED TOOL RESULTS]",
    );
    onAgentGuardrail.mockImplementation(() => {
      throw new Error("Telemetry unavailable");
    });
    await replacement.onStepFinish(step);
    await expect(replacement.onStepFinish(step)).resolves.toBeUndefined();
    expect(settleUsageAfterStep).toHaveBeenCalledTimes(5);
    expect(context.abortController.signal.aborted).toBe(false);
    jest.spyOn(state.toolLoopObserver, "observe").mockImplementation(() => {
      throw new Error("Invalid result");
    });
    await expect(replacement.onStepFinish(step)).resolves.toBeUndefined();
    expect(settleUsageAfterStep).toHaveBeenCalledTimes(6);
    expect(await replacement.stopWhen.at(-1)({ steps: [step] })).toBe(false);
    expect(state.pendingToolCycleRecovery).toBeUndefined();
  });

  it("redirects confirmed non-executed file calls before the hard stop", async () => {
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1_000,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        tools: { file: {} },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;
    const steps = [];
    for (let i = 0; i < 3; i++) {
      const step = {
        response: { modelId: "test-model" },
        toolCalls: [
          {
            toolCallId: `call-${i}`,
            toolName: "file",
            input: { action: "write", path: "/private" },
          },
        ],
        toolResults: [
          {
            toolCallId: `call-${i}`,
            output: {
              error: "text is required for write action",
              executionOutcome: "not_executed",
            },
          },
        ],
      };
      steps.push(step);
      await stream.onStepFinish(step);
    }
    const prepared = await stream.prepareStep({
      steps,
      messages: [{ role: "user", content: "Continue" }],
    });
    expect(JSON.stringify(prepared.messages)).toContain(
      "The same tool call was rejected without executing an operation",
    );
    expect(JSON.stringify(prepared.messages)).not.toContain("/private");
    stream.experimental_onStepStart({ model: { modelId: "test-model" } });
    const step = {
      response: { modelId: "test-model" },
      toolCalls: [
        {
          toolCallId: "call-3",
          toolName: "file",
          input: { action: "write", path: "/private" },
        },
      ],
      toolResults: [
        {
          toolCallId: "call-3",
          output: {
            error: "text is required for write action",
            executionOutcome: "not_executed",
          },
        },
      ],
    };
    steps.push(step);
    await stream.onStepFinish(step);
    expect(await stream.stopWhen.at(-2)({ steps })).toBe(true);
    expect(state.stoppedDueToDoomLoop).toBe(true);
    expect(
      state.toolLoopObserver.getCurrentCycle()?.confirmedNonExecution,
    ).toBe(true);
  });

  it("keeps generic guidance for alternating rejected calls", async () => {
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1_000,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        tools: { file: {} },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;
    for (let i = 0; i < 6; i++) {
      await stream.onStepFinish({
        response: { modelId: "test-model" },
        toolCalls: [
          {
            toolCallId: `call-${i}`,
            toolName: "file",
            input: { action: "write", path: `/private-${i % 2}` },
          },
        ],
        toolResults: [
          {
            toolCallId: `call-${i}`,
            output: {
              error: "text is required for write action",
              executionOutcome: "not_executed",
            },
          },
        ],
      });
    }
    const prepared = await stream.prepareStep({
      steps: [],
      messages: [{ role: "user", content: "Continue" }],
    });
    expect(JSON.stringify(prepared.messages)).toContain(
      "A tool/result cycle has repeated without new output",
    );
    expect(JSON.stringify(prepared.messages)).not.toContain(
      "The same tool call was rejected",
    );
  });

  it("keeps the ordinary stop for repeated batches of rejected calls", async () => {
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1_000,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        tools: { file: {} },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;
    const steps = [];
    for (let i = 0; i < 5; i++) {
      const step = {
        response: { modelId: "test-model" },
        toolCalls: ["/one", "/two"].map((path, index) => ({
          toolCallId: `call-${i}-${index}`,
          toolName: "file",
          input: { action: "write", path },
        })),
        toolResults: [0, 1].map((index) => ({
          toolCallId: `call-${i}-${index}`,
          output: {
            error: "text is required for write action",
            executionOutcome: "not_executed",
          },
        })),
      };
      steps.push(step);
      await stream.onStepFinish(step);
      expect(await stream.stopWhen.at(-2)({ steps })).toBe(false);
    }
    expect(state.toolLoopObserver.getCurrentCycle()).toEqual({
      toolNames: ["file"],
      repeatCount: 5,
      cycleLength: 1,
      confirmedNonExecution: true,
      toolCallCount: 2,
    });
    expect(await stream.stopWhen.at(-1)({ steps })).toBe(true);
  });

  it("bounds alternating-result recovery across provider replacements and preserves cancellation", async () => {
    const state = initAgentStreamState(
      [uiMessage("initial", "Inspect the fixture")],
      {
        usedTokens: 1_000,
        maxTokens: 128_000,
      },
    );
    const onAgentGuardrail = jest.fn();
    const context = createTestStreamContext({
      tools: { run_terminal_cmd: {} },
      onAgentGuardrail,
      summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      usageTracker: {
        setAuthoritativeModelCostForStep: jest.fn(),
        computeCostDollars: () => 0,
      },
    }) as any;
    let stream = (await createAgentStream("test-model", context, state)) as any;
    for (let round = 0; round < 3; round++) {
      for (let lap = 0; lap < 3; lap++) {
        for (const path of ["a", "b"]) {
          await stream.onStepFinish({
            response: { modelId: "test-model" },
            toolCalls: [
              {
                toolCallId: "read",
                toolName: "run_terminal_cmd",
                input: { command: `check-${round}-${path}` },
              },
            ],
            toolResults: [
              {
                toolCallId: "read",
                output: {
                  result: {
                    output: "unchanged error",
                    exitCode: 2,
                    status: "failed",
                    session: `${round}-${lap}-${path}`,
                    recordPath: `/records/${round}-${lap}-${path}.json`,
                    executionEnvironment: "cloud",
                    workingDirectory: "/home/user",
                  },
                },
              },
            ],
          });
        }
      }
      stream = (await createAgentStream("test-model", context, state)) as any;
      const prepared = await stream.prepareStep({
        steps: [],
        messages: [{ role: "user", content: "Continue" }],
      });
      expect(
        JSON.stringify(prepared.messages).includes("[REPEATED TOOL RESULTS]"),
      ).toBe(round < 2);
      if (round === 0) {
        context.abortController.abort();
        stream.experimental_onStepStart({ model: { modelId: "test-model" } });
        expect(state.toolCycleRecoveryCount).toBe(0);
        expect(state.pendingToolCycleRecovery).toBeDefined();
        context.abortController = new AbortController();
        stream = (await createAgentStream("test-model", context, state)) as any;
        await stream.prepareStep({
          steps: [],
          messages: [{ role: "user", content: "Retry" }],
        });
      }
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
    }
    expect(state.toolCycleRecoveryCount).toBe(2);
    expect(
      onAgentGuardrail.mock.calls.filter(([event]) => event.action === "nudge"),
    ).toHaveLength(2);
    expect(context.abortController.signal.aborted).toBe(false);
    expect(state.stoppedDueToDoomLoop).toBe(false);
  });

  it.each(["ask", "polling", "changing-output"])(
    "does not nudge %s steps",
    async (scenario) => {
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      const toolName =
        scenario === "polling" ? "interact_terminal_session" : "file";
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          mode: scenario === "ask" ? "ask" : "agent",
          tools: { [toolName]: {} },
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
          usageTracker: {
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
        }) as any,
        state,
      )) as any;
      for (let i = 0; i < 6; i++) {
        await stream.onStepFinish({
          response: { modelId: "test-model" },
          toolCalls: [
            { toolCallId: "call", toolName, input: { action: "wait" } },
          ],
          toolResults: [
            {
              toolCallId: "call",
              output: scenario === "changing-output" ? String(i) : "unchanged",
            },
          ],
        });
      }
      const prepared = await stream.prepareStep({
        steps: [],
        messages: [{ role: "user", content: "Continue" }],
      });
      expect(JSON.stringify(prepared.messages)).not.toContain(
        "[REPEATED TOOL RESULTS]",
      );
      expect(state.pendingToolCycleRecovery).toBeUndefined();
    },
  );

  it.each(["durable", "rolling", "rolling-empty-tail"])(
    "keeps recovery and handoff context in %s compaction requests",
    async (kind) => {
      const summary = uiMessage("summary", "Continue the fixture.");
      const tracker = {
        hasSummarized: kind !== "durable",
        summarizationCount: kind !== "durable" ? 1 : 0,
        recordSummarization() {
          this.hasSummarized = true;
          this.summarizationCount++;
        },
      };
      mockRunSummarizationStep.mockResolvedValue({
        summarizationAttempted: true,
        needsSummarization: true,
        summarizedMessages: [summary],
      });
      mockCompactModelMessagesInRun.mockResolvedValue({
        summaryMessage: summary,
        summaryText: "Continue the fixture.",
        runtimeContextTokens:
          kind === "rolling-empty-tail"
            ? require("@/lib/chat/summarization/constants")
                .SUMMARY_RECENT_MODEL_TAIL_MAX_TOKENS
            : 0,
        summarizationUsage: { inputTokens: 10, outputTokens: 2 },
      });
      if (kind !== "durable")
        mockGetProviderPromptPressure.mockReturnValue({
          reason: "serialized_message_bytes",
          reasons: [],
        });
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 120_000,
        maxTokens: 128_000,
      });
      const onAgentGuardrail = jest.fn();
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          tools: { file: {} },
          summarizationTracker: tracker,
          onAgentGuardrail,
          getBrowserHandoffNotes: async () => [
            { id: "handoff", text: "HANDOFF: use the account I selected." },
          ],
          usageTracker: {
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
        }) as any,
        state,
      )) as any;
      for (let i = 0; i < 3; i++) {
        await stream.onStepFinish({
          response: { modelId: "test-model" },
          toolCalls: [
            {
              toolCallId: "read",
              toolName: "file",
              input: { path: "fixture" },
            },
          ],
          toolResults: [{ toolCallId: "read", output: "unchanged" }],
        });
      }
      mockGetProviderPromptPressure.mockReturnValueOnce(null);
      const savedTokens = state.lastStepInputTokens;
      state.lastStepInputTokens = 0;
      await stream.prepareStep({
        steps: [],
        messages: [{ role: "user", content: "Original task" }],
      });
      state.lastStepInputTokens = savedTokens;
      const prepared = await stream.prepareStep({
        steps: kind !== "durable" ? [{ toolResults: [] }] : [],
        messages: [{ role: "user", content: "old context ".repeat(4_000) }],
      });
      expect(JSON.stringify(prepared.messages)).toContain(
        "[REPEATED TOOL RESULTS]",
      );
      expect(JSON.stringify(prepared.messages)).toContain(
        "HANDOFF: use the account I selected.",
      );
      const ordered = JSON.stringify(prepared.messages);
      expect(ordered.indexOf("Continue the fixture.")).toBeLessThan(
        ordered.indexOf("HANDOFF: use the account I selected."),
      );
      if (kind !== "durable")
        expect(mockCompactModelMessagesInRun).toHaveBeenCalled();
      else expect(mockRunSummarizationStep).toHaveBeenCalled();
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(state.toolCycleRecoveryCount).toBe(1);
      expect(onAgentGuardrail).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: "nudge" }),
      );
      const next = await stream.prepareStep({
        stepNumber: 1,
        steps: [{ toolResults: [] }],
        messages: [{ role: "user", content: "old context ".repeat(4_000) }],
      });
      expect(JSON.stringify(next.messages).match(/HANDOFF:/g)).toHaveLength(1);
      expect(JSON.stringify(next.messages)).not.toContain(
        "[REPEATED TOOL RESULTS]",
      );
    },
  );

  describe("varied tool failure recovery", () => {
    const FAILURE_NOTICE = "[REPEATED TOOL FAILURES]";
    const failureContext = (overrides: Record<string, unknown> = {}) =>
      createTestStreamContext({
        tools: {
          run_terminal_cmd: {},
          file: {},
          interact_terminal_session: {},
        },
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
        ...overrides,
      }) as any;
    const newState = () =>
      initAgentStreamState([uiMessage("initial", "Inspect the fixture")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
    const step = (
      id: string,
      toolName: string,
      input: Record<string, unknown>,
      output?: unknown,
    ) => ({
      response: { modelId: "test-model" },
      toolCalls: [{ toolCallId: id, toolName, input }],
      toolResults: output === undefined ? [] : [{ toolCallId: id, output }],
    });
    const command = (id: string, result?: Record<string, unknown>) =>
      step(
        id,
        "run_terminal_cmd",
        { command: `synthetic-probe --target /tmp/fixture-${id}` },
        result && { result },
      );
    const failedCommand = (id: string) =>
      command(id, {
        status: "failed",
        processStarted: true,
        exitCode: 2,
        output: `SYNTHETIC_OUTPUT_${id}`,
        error: `SYNTHETIC_ERROR_${id}`,
      });
    const requestText = async (stream: any) =>
      JSON.stringify(
        (
          await stream.prepareStep({
            steps: [],
            messages: [{ role: "user", content: "Continue" }],
          })
        ).messages,
      );
    const failureNudges = (onAgentGuardrail: jest.Mock) =>
      onAgentGuardrail.mock.calls.filter(
        ([event]) =>
          event.reason === "repeated_tool_failure" && event.action === "nudge",
      );

    it("guides varied failed commands at actual requests without stopping diagnostics", async () => {
      const onAgentGuardrail = jest.fn();
      const state = newState();
      const context = failureContext({ onAgentGuardrail });
      let stream = (await createAgentStream(
        "test-model",
        context,
        state,
      )) as any;
      const steps: any[] = [];
      const finish = async (next: unknown) => {
        steps.push(next);
        await stream.onStepFinish(next);
      };

      await finish(failedCommand("a"));
      await finish(failedCommand("b"));
      expect(await requestText(stream)).not.toContain(FAILURE_NOTICE);
      await finish(failedCommand("c"));
      const prepared = await stream.prepareStep({
        steps: [],
        messages: [{ role: "user", content: "Continue" }],
      });
      const text = JSON.stringify(prepared.messages);
      expect(text).toContain(
        `${FAILURE_NOTICE} run_terminal_cmd has returned 3 failed results`,
      );
      expect(text).not.toMatch(/SYNTHETIC|fixture-/);
      // Every tool, including the terminal, stays available for diagnosis.
      expect(prepared.activeTools).toBeUndefined();
      expect(await stream.stopWhen.at(-1)({ steps })).toBe(false);
      expect(await stream.stopWhen.at(-2)({ steps })).toBe(false);
      expect(failureNudges(onAgentGuardrail)).toHaveLength(0);

      // A canceled request never reached the model; its replacement still does.
      context.abortController.abort();
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(failureNudges(onAgentGuardrail)).toHaveLength(0);
      context.abortController = new AbortController();
      stream = (await createAgentStream("test-model", context, state)) as any;
      expect(await requestText(stream)).toContain(FAILURE_NOTICE);
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(onAgentGuardrail).toHaveBeenLastCalledWith({
        reason: "repeated_tool_failure",
        action: "nudge",
        tool_names: ["run_terminal_cmd"],
        repeat_count: 3,
        step_count: 3,
        configured_max_steps: 500,
      });
      expect(await requestText(stream)).not.toContain(FAILURE_NOTICE);

      for (const id of ["d", "e", "f"]) await finish(failedCommand(id));
      expect(await requestText(stream)).toContain(
        "run_terminal_cmd has returned 6 failed results",
      );
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      for (const id of ["g", "h", "i"]) await finish(failedCommand(id));
      expect(await requestText(stream)).not.toContain(FAILURE_NOTICE);
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });

      expect(failureNudges(onAgentGuardrail)).toHaveLength(2);
      expect(await stream.stopWhen.at(-1)({ steps })).toBe(false);
      expect(state.stoppedDueToDoomLoop).toBe(false);
      expect(JSON.stringify(onAgentGuardrail.mock.calls)).not.toMatch(
        /SYNTHETIC|fixture-/,
      );
    });

    it("nudges when varied exitCode-0 terminal commands return identical WAF/403 output 4 times", async () => {
      const onAgentGuardrail = jest.fn();
      const state = newState();
      const context = failureContext({ onAgentGuardrail });
      const stream = (await createAgentStream(
        "test-model",
        context,
        state,
      )) as any;
      const wafOutput = "HTTP/2 403 Forbidden - Blocked by Cloudflare WAF";
      const finishProbe = (i: number) =>
        stream.onStepFinish({
          toolCalls: [
            {
              toolCallId: `waf-${i}`,
              toolName: "run_terminal_cmd",
              input: { command: `curl -s https://target.example/path-${i}` },
            },
          ],
          toolResults: [
            {
              toolCallId: `waf-${i}`,
              toolName: "run_terminal_cmd",
              output: {
                result: {
                  status: "completed",
                  exitCode: 0,
                  output: wafOutput,
                  session: `s-${i}`,
                },
              },
            },
          ],
        });

      await finishProbe(1);
      await finishProbe(2);
      await finishProbe(3);
      expect(await requestText(stream)).not.toContain(
        "[REPEATED IDENTICAL OUTPUT]",
      );
      await finishProbe(4);
      expect(await requestText(stream)).toContain(
        "[REPEATED IDENTICAL OUTPUT] run_terminal_cmd returned the exact same output across 4 consecutive commands.",
      );
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(onAgentGuardrail).toHaveBeenLastCalledWith({
        reason: "repeated_tool_output",
        action: "nudge",
        tool_names: ["run_terminal_cmd"],
        repeat_count: 4,
        step_count: 4,
        configured_max_steps: 500,
      });
      expect(await requestText(stream)).not.toContain(
        "[REPEATED IDENTICAL OUTPUT]",
      );
    });

    it.each([
      [
        "a successful command",
        command("ok", {
          status: "completed",
          processStarted: true,
          exitCode: 0,
          output: "ok",
        }),
      ],
      [
        "a landed file write",
        step(
          "write",
          "file",
          { action: "write", path: "/tmp/fixture/notes.txt", text: "x" },
          "File written: /tmp/fixture/notes.txt",
        ),
      ],
      ["a missing result", command("gap")],
      [
        "a permission denial",
        command("denied", {
          output: "",
          exitCode: 1,
          error: "Denied in synthetic fixture",
          approvalDenied: true,
        }),
      ],
      [
        "a cancellation",
        command("canceled", {
          output: "",
          exitCode: 130,
          error: "Command execution aborted by user",
        }),
      ],
      [
        "an unknown command outcome",
        command("unknown", {
          status: "failed",
          exitCode: null,
          executionOutcome: "unknown",
          output: "",
          error: "Local command outcome is unknown",
        }),
      ],
      [
        "an unchanged poll",
        step(
          "poll",
          "interact_terminal_session",
          { action: "wait", session: "fixture" },
          { result: { output: "still running", exitCode: 1 } },
        ),
      ],
      [
        "an unrecognized file result",
        step("empty", "file", { action: "write", path: "/tmp/fixture" }, {}),
      ],
    ])("restarts the failure streak after %s", async (_name, between) => {
      const state = newState();
      const stream = (await createAgentStream(
        "test-model",
        failureContext(),
        state,
      )) as any;
      for (const next of [
        failedCommand("a"),
        failedCommand("b"),
        between,
        failedCommand("c"),
        failedCommand("d"),
      ])
        await stream.onStepFinish(next);
      expect(await requestText(stream)).not.toContain(FAILURE_NOTICE);
      await stream.onStepFinish(failedCommand("e"));
      expect(await requestText(stream)).toContain(
        "run_terminal_cmd has returned 3 failed results",
      );
    });

    it("guides varied failed PTY launches, restarts after a successful one and never arms on polls", async () => {
      // An interactive PTY that finishes during launch reports `exited` only.
      const ptyLaunch = (id: string, exitCode: number) =>
        step(
          id,
          "run_terminal_cmd",
          {
            command: `synthetic-repl --script /tmp/fixture-${id}`,
            interactive: true,
          },
          {
            result: {
              pid: 4_000,
              output: `SYNTHETIC_OUTPUT_${id}`,
              sessionSnapshot: `SYNTHETIC_SNAPSHOT_${id}`,
              exited: { exitCode },
            },
          },
        );
      const poll = (id: string) =>
        step(
          id,
          "interact_terminal_session",
          { action: "wait", session: "fixture" },
          { result: { output: "unchanged", exitCode: 1 } },
        );
      const requestAfter = async (steps: unknown[]) => {
        const stream = (await createAgentStream(
          "test-model",
          failureContext(),
          newState(),
        )) as any;
        for (const next of steps) await stream.onStepFinish(next);
        return requestText(stream);
      };

      const failed = await requestAfter(
        ["a", "b", "c"].map((id) => ptyLaunch(id, 2)),
      );
      expect(failed).toContain(
        `${FAILURE_NOTICE} run_terminal_cmd has returned 3 failed results`,
      );
      expect(failed).not.toMatch(/SYNTHETIC|fixture-/);
      expect(
        await requestAfter([
          ptyLaunch("a", 2),
          ptyLaunch("b", 2),
          ptyLaunch("ok", 0),
          ptyLaunch("c", 2),
          ptyLaunch("d", 2),
        ]),
      ).not.toContain(FAILURE_NOTICE);
      expect(
        await requestAfter(["p1", "p2", "p3", "p4"].map(poll)),
      ).not.toContain(FAILURE_NOTICE);
    });

    it("keeps counting across a successful read of another tool, whatever its text", async () => {
      const state = newState();
      const stream = (await createAgentStream(
        "test-model",
        failureContext(),
        state,
      )) as any;
      for (const next of [
        failedCommand("a"),
        failedCommand("b"),
        step(
          "read",
          "file",
          { action: "read", path: "/tmp/fixture/build.log" },
          {
            content: "Text file: build.log\n     1|Error: build failed",
            originalContent: "Error: build failed",
          },
        ),
      ])
        await stream.onStepFinish(next);
      expect(await requestText(stream)).not.toContain(FAILURE_NOTICE);
      await stream.onStepFinish(failedCommand("c"));
      expect(await requestText(stream)).toContain(
        "run_terminal_cmd has returned 3 failed results",
      );
    });

    it.each(["durable", "rolling"])(
      "delivers the failure notice in one %s compaction request, not its later or replacement requests",
      async (kind) => {
        const summary = uiMessage("summary", "Continue the compacted task.");
        mockRunSummarizationStep.mockResolvedValue({
          summarizationAttempted: true,
          needsSummarization: true,
          summarizedMessages: [summary],
        });
        mockCompactModelMessagesInRun.mockResolvedValue({
          summaryMessage: summary,
          summaryText: "Continue the compacted task.",
          runtimeContextTokens: 0,
          summarizationUsage: { inputTokens: 10, outputTokens: 2 },
        });
        if (kind === "rolling")
          mockGetProviderPromptPressure.mockReturnValue({
            reason: "serialized_message_bytes",
            reasons: [],
          });
        const onAgentGuardrail = jest.fn();
        const context = failureContext({
          onAgentGuardrail,
          summarizationTracker: {
            hasSummarized: kind === "rolling",
            summarizationCount: kind === "rolling" ? 1 : 0,
            recordSummarization() {
              this.hasSummarized = true;
              this.summarizationCount++;
            },
            recordSummarizationUsage: jest.fn(),
          },
        });
        const state = newState();
        let stream = (await createAgentStream(
          "test-model",
          context,
          state,
        )) as any;
        for (const id of ["a", "b", "c"])
          await stream.onStepFinish(failedCommand(id));

        const raw: ModelMessage[] = [
          { role: "user", content: "old context ".repeat(4_000) },
        ];
        const prepared = await stream.prepareStep({
          steps: kind === "rolling" ? [{ toolResults: [] }] : [],
          messages: raw,
        });
        expect(
          kind === "durable"
            ? mockRunSummarizationStep
            : mockCompactModelMessagesInRun,
        ).toHaveBeenCalled();
        const text = JSON.stringify(prepared.messages);
        expect(text).toContain("Continue the compacted task.");
        expect(text.split(FAILURE_NOTICE)).toHaveLength(2);
        expect(text).toContain(
          `${FAILURE_NOTICE} run_terminal_cmd has returned 3 failed results`,
        );
        expect(text).not.toMatch(/SYNTHETIC|fixture-/);
        stream.experimental_onStepStart({ model: { modelId: "test-model" } });
        expect(failureNudges(onAgentGuardrail)).toHaveLength(1);

        // The next request replays the compacted checkpoint plus new history.
        mockGetProviderPromptPressure.mockReturnValue(null);
        const next = await stream.prepareStep({
          stepNumber: 1,
          steps: [{ toolResults: [] }],
          messages: [
            ...raw,
            { role: "assistant", content: "Checked the prerequisite." },
          ],
        });
        expect(JSON.stringify(next.messages)).toContain(
          "Continue the compacted task.",
        );
        expect(JSON.stringify(next.messages)).not.toContain(FAILURE_NOTICE);

        // A replacement starts from the saved recovery context, if any.
        stream = (await createAgentStream("test-model", context, state)) as any;
        const replacement = await stream.prepareStep({
          steps: [],
          messages: stream.messages,
        });
        expect(JSON.stringify(replacement.messages)).not.toContain(
          FAILURE_NOTICE,
        );
        expect(failureNudges(onAgentGuardrail)).toHaveLength(1);
        expect(JSON.stringify(onAgentGuardrail.mock.calls)).not.toMatch(
          /SYNTHETIC|fixture-/,
        );
      },
    );

    it("leaves exact repeated failures to the result-cycle recovery and halt", async () => {
      const state = newState();
      const stream = (await createAgentStream(
        "test-model",
        failureContext(),
        state,
      )) as any;
      const steps: any[] = [];
      const repeated = (id: string) =>
        step(
          id,
          "run_terminal_cmd",
          { command: "synthetic-probe" },
          { result: { status: "failed", exitCode: 2, output: "same" } },
        );
      for (const id of ["a", "b", "c"]) {
        steps.push(repeated(id));
        await stream.onStepFinish(steps.at(-1));
      }
      const text = await requestText(stream);
      expect(text).toContain("[REPEATED TOOL RESULTS]");
      expect(text).not.toContain(FAILURE_NOTICE);
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      for (const id of ["d", "e"]) {
        steps.push(repeated(id));
        await stream.onStepFinish(steps.at(-1));
      }
      expect(await stream.stopWhen.at(-1)({ steps })).toBe(true);
      expect(state.stoppedDueToDoomLoop).toBe(true);
    });

    it("leaves Ask requests unchanged", async () => {
      const onAgentGuardrail = jest.fn();
      const stream = (await createAgentStream(
        "test-model",
        failureContext({ mode: "ask", onAgentGuardrail }),
        newState(),
      )) as any;
      for (const id of ["a", "b", "c"])
        await stream.onStepFinish(failedCommand(id));
      expect(await requestText(stream)).not.toContain(FAILURE_NOTICE);
      stream.experimental_onStepStart({ model: { modelId: "test-model" } });
      expect(JSON.stringify(onAgentGuardrail.mock.calls)).not.toContain(
        "repeated_tool_failure",
      );
    });
  });

  it.each(["ask", "agent"] as const)(
    "halts a repeated response in %s without logging its text",
    async (mode) => {
      const repeatedText = "PRIVATE_RESPONSE_CONTENT_CANARY";
      const detection = {
        detected: true,
        reason: "repeated_text",
        repeatedText,
        repeatCount: 4,
      };
      mockAppendAssistantDelta.mockReturnValue(detection);
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const state = initAgentStreamState([uiMessage("initial", "Continue")], {
          usedTokens: 1_000,
          maxTokens: 128_000,
        });
        const stream = (await createAgentStream(
          "test-model",
          createTestStreamContext({
            mode,
            endpoint: mode,
            usageTracker: {},
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
            },
          }) as any,
          state,
        )) as any;

        await stream.onChunk({
          chunk: { type: "text-delta", id: "text-1", text: repeatedText },
        });
        await stream.onChunk({
          chunk: { type: "text-delta", id: "text-1", text: repeatedText },
        });

        expect(state.stoppedDueToAssistantContentLoop).toBe(true);
        expect(state.assistantContentLoopDetection).toBe(detection);
        expect(stream.abortSignal.aborted).toBe(true);
        const diagnostics = warn.mock.calls.filter(
          ([, fields]) => fields?.event === "assistant_content_loop_detected",
        );
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0][1]).toMatchObject({
          event: "assistant_content_loop_detected",
          chatId: "chat",
          mode,
          endpoint: mode,
          reason: "repeated_text",
          repeatCount: 4,
        });
        expect(diagnostics[0][1]).not.toHaveProperty("repeatedText");
        expect(JSON.stringify(warn.mock.calls)).not.toContain(repeatedText);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each(["ask", "agent"] as const)(
    "aborts an interrupted text loop through the real monitor in %s",
    async (mode) => {
      const { createAssistantContentLoopMonitor } = jest.requireActual(
        "@/lib/chat/agent-long-provider-retry",
      );
      const monitor = createAssistantContentLoopMonitor();
      mockAppendAssistantDelta.mockImplementation((delta) =>
        monitor.appendDelta(delta),
      );
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const state = initAgentStreamState([uiMessage("initial", "Continue")], {
          usedTokens: 1000,
          maxTokens: 128000,
        });
        const stream = (await createAgentStream(
          "test-model",
          createTestStreamContext({
            mode,
            endpoint: mode,
            usageTracker: {},
            summarizationTracker: {
              hasSummarized: false,
              summarizationCount: 0,
            },
          }) as any,
          state,
        )) as any;
        for (let i = 0; i < 12 && !stream.abortSignal.aborted; i++) {
          await stream.onChunk({
            chunk: {
              type: "text-delta",
              id: "text",
              text: `Transition ${i}. Ok. Emit. Ok. Final. Ok. Emit. Ok. Write. Ok. Emit. Ok. Done. Ok. Emit. Ok. `,
            },
          });
        }
        expect(stream.abortSignal.aborted).toBe(true);
        expect(state.stoppedDueToAssistantContentLoop).toBe(true);
        expect(state.assistantContentLoopDetection?.detected).toBe(true);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("Transition");
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("projects only lifecycle enums and UTF-16 widths, isolating a failing diagnostic sink", async () => {
    const onMemoryActivity = jest.fn();
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        onMemoryActivity,
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      initAgentStreamState([uiMessage("initial", "Say hello")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      }),
    )) as any;
    await stream.prepareStep({
      steps: [],
      stepNumber: 0,
      messages: stream.messages,
    });
    stream.experimental_onStepStart({ model: { modelId: "test-provider" } });
    await stream.onChunk({ chunk: { type: "text-delta", text: "secret😀" } });
    await stream.onChunk({
      chunk: { type: "reasoning-delta", text: "private-reason" },
    });
    await stream.onChunk({
      chunk: { type: "tool-input-delta", delta: "private-command" },
    });
    stream.experimental_onToolCallStart();
    const toolStart = (toolName: string) => ({
      toolCall: {
        type: "tool-call",
        toolCallId: "call_private",
        toolName,
        input: { command: "private-command" },
      },
      messages: [{ role: "user", content: "private-message" }],
    });
    stream.experimental_onToolCallStart(toolStart("run_terminal_cmd"));
    stream.experimental_onToolCallStart(toolStart("private_custom_tool"));
    await stream.onStepFinish({
      response: { modelId: "test-provider", messages: [] },
      content: [],
      text: "",
      finishReason: "stop",
      toolCalls: [],
      toolResults: [],
    });
    expect(onMemoryActivity.mock.calls.map(([value]) => value)).toEqual([
      { operation: "prepare_step" },
      { operation: "provider_stream" },
      { delta: "text", utf16Units: 8 },
      { delta: "reasoning", utf16Units: 14 },
      { delta: "tool_input", utf16Units: 15 },
      { operation: "tool_execution" },
      { operation: "tool_execution", toolStartFamily: "terminal" },
      { operation: "tool_execution" },
      { operation: "step_finalize" },
    ]);
    // Unclassified starts omit the key rather than forwarding a raw value.
    expect(onMemoryActivity.mock.calls[7]?.[0]).not.toHaveProperty(
      "toolStartFamily",
    );
    expect(JSON.stringify(onMemoryActivity.mock.calls)).not.toMatch(
      /secret|private|run_terminal_cmd|call_/,
    );
    onMemoryActivity.mockImplementation(() => {
      throw new Error("sink failed");
    });
    expect(() =>
      stream.experimental_onStepStart({ model: { modelId: "test-provider" } }),
    ).not.toThrow();
    expect(() => stream.experimental_onToolCallStart()).not.toThrow();
    expect(() =>
      stream.experimental_onToolCallStart(toolStart("run_terminal_cmd")),
    ).not.toThrow();
    await expect(
      stream.onChunk({ chunk: { type: "reasoning-delta", text: "safe" } }),
    ).resolves.toBeUndefined();
  });

  it("reports the first provider chunk to startup timing", async () => {
    const onModelChunk = jest.fn();
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        onModelChunk,
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
        },
        usageTracker: {},
      }) as any,
      initAgentStreamState([uiMessage("initial", "Say hello")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      }),
    )) as any;

    await stream.onChunk({
      chunk: { type: "text-delta", id: "text-1", text: "Hello" },
    });

    expect(onModelChunk).toHaveBeenCalledTimes(1);
  });

  it("exposes the prepared provider model only when an un-aborted step starts", async () => {
    const onProviderRequestStart = jest.fn();
    const onModelStreamStart = jest.fn();
    const abortController = new AbortController();
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        onProviderRequestStart,
        onModelStreamStart,
        abortController,
        summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        usageTracker: {},
      }) as any,
      initAgentStreamState([uiMessage("initial", "Say hello")], {
        usedTokens: 1000,
        maxTokens: 128000,
      }),
    )) as any;
    expect(onProviderRequestStart).not.toHaveBeenCalled();
    stream.experimental_onStepStart({
      model: { modelId: "z-ai/glm-5.3-flash" },
    });
    expect(onProviderRequestStart).toHaveBeenCalledWith("z-ai/glm-5.3-flash");
    expect(onModelStreamStart).toHaveBeenCalledTimes(1);
    abortController.abort();
    stream.experimental_onStepStart({
      model: { modelId: "z-ai/glm-5.3-flash" },
    });
    expect(onProviderRequestStart).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "abort", "abort-agent-run-spend-cap"] as const)(
    "checks and settles per-step OpenRouter and runtime costs before the shared budget stop (%s)",
    async (decision) => {
      const checkAfterStep = jest.fn(() =>
        decision ? { type: decision, details: {} } : undefined,
      );
      const settleUsageAfterStep = jest.fn(async () => undefined);
      const { UsageTracker } = jest.requireActual<
        typeof import("@/lib/usage-tracker")
      >("@/lib/usage-tracker");
      const usageTracker = new UsageTracker();
      // The new receipt must apply to this step, not overwrite the prior one.
      usageTracker.accumulateStep(
        { raw: { cost_details: { upstream_inference_cost: 0.075 } } },
        "test-model",
      );
      const state = initAgentStreamState([uiMessage("initial", "Run a scan")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      const onAbort = jest.fn();
      const stop = createAgentStopSignal({
        onAbort,
        getStreamState: () => state,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          budgetMonitor: { checkAfterStep },
          abortController: stop.controller,
          getSandboxCostDollars: async () => 0.05,
          getTriggerRunCostDollars: () => 0.03,
          settleUsageAfterStep,
          summarizationTracker: {
            hasSummarized: false,
            summarizationCount: 0,
            recordSummarization: jest.fn(),
          },
          usageTracker,
        }) as any,
        state,
      )) as any;

      await stream.onStepFinish({
        usage: { inputTokens: 10, outputTokens: 5, raw: { cost: 0.025 } },
        response: { modelId: "test-model" },
        providerMetadata: {
          openrouter: { is_byok: true, upstream_inference_cost: 0.1 },
        },
      });

      // Prior step + BYOK fee + inference + sandbox + Trigger.
      expect(checkAfterStep.mock.calls).toEqual([[0.28]]);
      expect(settleUsageAfterStep).toHaveBeenCalledTimes(1);
      expect(settleUsageAfterStep).toHaveBeenCalledWith({
        currentCostDollars: 0.28,
        sandboxCostDollars: 0.05,
        triggerRunCostDollars: 0.03,
        force: decision !== undefined,
        model: "test-model",
      });
      expect(onAbort.mock.calls).toEqual(
        decision
          ? [[decision === "abort" ? "budget_monitor" : "agent_run_spend_cap"]]
          : [],
      );
      expect(stop.controller.signal.aborted).toBe(decision !== undefined);
      stop.dispose();
    },
  );

  it("forces durable waiting, injects the claimed result, and consumes it after synthesis", async () => {
    let completionState = {
      activeCount: 1,
      unconsumedSubagentIds: [] as string[],
    };
    const markInjected = jest.fn(async () => undefined);
    const markConsumed = jest.fn(async () => {
      completionState = { activeCount: 0, unconsumedSubagentIds: [] };
    });
    const onBlocked = jest.fn();
    const usageTracker = {
      setAuthoritativeModelCostForStep: jest.fn(),
      computeCostDollars: jest.fn(() => 0),
    };
    const state = initAgentStreamState([uiMessage("initial", "Delegate")], {
      usedTokens: 1_000,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        tools: { wait_for_agents: {} },
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
        },
        usageTracker,
        subagentCompletionGate: {
          getState: async () => completionState,
          markInjected,
          markConsumed,
          onBlocked,
        },
      }) as any,
      state,
    )) as any;

    const forcedWait = await stream.prepareStep({
      steps: [{ toolResults: [{ toolName: "create_agent", output: {} }] }],
      messages: [{ role: "user", content: "Delegate" }],
    });
    expect(forcedWait.toolChoice).toEqual({
      type: "tool",
      toolName: "wait_for_agents",
    });
    expect(forcedWait.messages.at(-1)?.content).toContain(
      "cannot finish this response",
    );
    expect(onBlocked).toHaveBeenCalledWith(completionState);

    completionState = {
      activeCount: 0,
      unconsumedSubagentIds: ["sa_1"],
    };
    const deliveryClaim = { subagent_id: "sa_1", claim_id: "claim_1" };
    const synthesis = await stream.prepareStep({
      steps: [
        {
          toolResults: [
            {
              toolName: "wait_for_agents",
              output: { _delivery_claim: deliveryClaim },
            },
          ],
        },
      ],
      messages: [{ role: "user", content: "Delegate" }],
    });
    expect(markInjected).toHaveBeenCalledWith([deliveryClaim]);
    expect(synthesis.toolChoice).toBeUndefined();

    await stream.onStepFinish({
      usage: undefined,
      response: { modelId: "test-model" },
      providerMetadata: undefined,
    });
    expect(markConsumed).toHaveBeenCalledWith([deliveryClaim]);
    expect(completionState).toEqual({
      activeCount: 0,
      unconsumedSubagentIds: [],
    });
  });

  it("fails closed when injection or gate-state persistence is unavailable", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const usageTracker = {
      setAuthoritativeModelCostForStep: jest.fn(),
      computeCostDollars: jest.fn(() => 0),
    };
    const summarizationTracker = {
      hasSummarized: false,
      summarizationCount: 0,
    };
    const deliveryClaim = { subagent_id: "sa_1", claim_id: "claim_1" };
    const injectionFailureStream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        tools: { wait_for_agents: {} },
        usageTracker,
        summarizationTracker,
        subagentCompletionGate: {
          getState: jest.fn(async () => ({
            activeCount: 0,
            unconsumedSubagentIds: ["sa_1"],
          })),
          markInjected: jest.fn(async () => {
            throw new Error("persistence unavailable");
          }),
          markConsumed: jest.fn(async () => undefined),
        },
      }) as any,
      initAgentStreamState([uiMessage("initial", "Delegate")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      }),
    )) as any;

    const injectionFailure = await injectionFailureStream.prepareStep({
      steps: [
        {
          toolResults: [
            {
              toolName: "wait_for_agents",
              output: { _delivery_claim: deliveryClaim },
            },
          ],
        },
      ],
      messages: [{ role: "user", content: "Delegate" }],
    });
    expect(injectionFailure.toolChoice).toEqual({
      type: "tool",
      toolName: "wait_for_agents",
    });

    let gateLookupFails = false;
    const gateLookupFailureStream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        tools: { wait_for_agents: {} },
        usageTracker,
        summarizationTracker,
        subagentCompletionGate: {
          getState: jest.fn(async () => {
            if (gateLookupFails) throw new Error("lookup unavailable");
            return { activeCount: 1, unconsumedSubagentIds: [] };
          }),
          markInjected: jest.fn(async () => undefined),
          markConsumed: jest.fn(async () => undefined),
        },
      }) as any,
      initAgentStreamState([uiMessage("initial", "Delegate")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      }),
    )) as any;

    await gateLookupFailureStream.prepareStep({
      steps: [{ toolResults: [{ toolName: "create_agent", output: {} }] }],
      messages: [{ role: "user", content: "Delegate" }],
    });
    gateLookupFails = true;
    const lookupFailure = await gateLookupFailureStream.prepareStep({
      steps: [{ toolResults: [] }],
      messages: [{ role: "user", content: "Delegate" }],
    });
    expect(lookupFailure.toolChoice).toEqual({
      type: "tool",
      toolName: "wait_for_agents",
    });
    warn.mockRestore();
  });

  it("keeps a delivery claim pending when the consumption acknowledgement fails", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const deliveryClaim = { subagent_id: "sa_1", claim_id: "claim_1" };
    const completionState = {
      activeCount: 0,
      unconsumedSubagentIds: ["sa_1"],
    };
    const markConsumed = jest.fn(async () => {
      throw new Error("persistence unavailable");
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        tools: { wait_for_agents: {} },
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
        },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: jest.fn(() => 0),
        },
        subagentCompletionGate: {
          getState: jest.fn(async () => completionState),
          markInjected: jest.fn(async () => undefined),
          markConsumed,
        },
      }) as any,
      initAgentStreamState([uiMessage("initial", "Delegate")], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      }),
    )) as any;

    await stream.prepareStep({
      steps: [
        {
          toolResults: [
            {
              toolName: "wait_for_agents",
              output: { _delivery_claim: deliveryClaim },
            },
          ],
        },
      ],
      messages: [{ role: "user", content: "Delegate" }],
    });
    await expect(
      stream.onStepFinish({
        usage: undefined,
        response: { modelId: "test-model" },
        providerMetadata: undefined,
      }),
    ).resolves.toBeUndefined();

    const blocked = await stream.prepareStep({
      steps: [{ toolResults: [] }],
      messages: [{ role: "user", content: "Delegate" }],
    });
    expect(markConsumed).toHaveBeenCalledWith([deliveryClaim]);
    expect(blocked.toolChoice).toEqual({
      type: "tool",
      toolName: "wait_for_agents",
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("subagent_result_consumption_ack_failed"),
    );
    warn.mockRestore();
  });

  it("defers automatic finding checks during ordinary steps but forces wait_for_agents on wrap-up or budget finish steps", async () => {
    const completionState = {
      activeCount: 1,
      unconsumedSubagentIds: [],
      deferredActiveCount: 1,
      deferredUnconsumedSubagentIds: [],
    };
    const onBlocked = jest.fn();
    const usageTracker = {
      setAuthoritativeModelCostForStep: jest.fn(),
      computeCostDollars: jest.fn(() => 0),
    };
    const state = initAgentStreamState([uiMessage("initial", "Pentest")], {
      usedTokens: 1_000,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        tools: { wait_for_agents: {}, get_terminal_files: {} },
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
        },
        usageTracker,
        limitWrapUp: {
          prepare: ({ completedSteps, maxSteps }: any) =>
            completedSteps + 1 >= maxSteps
              ? "Wrap up now and give your final answer."
              : undefined,
          recordExposure: jest.fn(),
        },
        subagentCompletionGate: {
          getState: jest.fn(async () => completionState),
          markInjected: jest.fn(async () => undefined),
          markConsumed: jest.fn(async () => undefined),
          onBlocked,
        },
      }) as any,
      state,
    )) as any;

    const ordinaryStep = await stream.prepareStep({
      stepNumber: 0,
      steps: [
        {
          toolResults: [
            { toolName: "create_vulnerability_report", output: {} },
          ],
        },
      ],
      messages: [{ role: "user", content: "Pentest" }],
    });
    expect(ordinaryStep.toolChoice).toBeUndefined();
    expect(
      ordinaryStep.messages.some(
        (message: { content?: unknown }) =>
          typeof message.content === "string" &&
          message.content.includes("cannot finish this response"),
      ),
    ).toBe(false);
    expect(onBlocked).not.toHaveBeenCalled();

    const maxSteps = state.configuredMaxSteps;
    const finalWrapUpStep = await stream.prepareStep({
      stepNumber: maxSteps - 1,
      steps: [],
      messages: [{ role: "user", content: "Pentest" }],
    });
    expect(finalWrapUpStep.toolChoice).toEqual({
      type: "tool",
      toolName: "wait_for_agents",
    });
    expect(finalWrapUpStep.messages.at(-1)?.content).toContain(
      "cannot finish this response",
    );
    expect(onBlocked).toHaveBeenCalledWith(completionState);
  });

  it("defers automatic checks on ordinary steps but cancels budget finish to wait when budget finish triggers", async () => {
    const completionState = {
      activeCount: 1,
      unconsumedSubagentIds: [],
      deferredActiveCount: 1,
      deferredUnconsumedSubagentIds: [],
    };
    const onBlocked = jest.fn();
    const state = initAgentStreamState([uiMessage("initial", "Pentest")], {
      usedTokens: 1_000,
      maxTokens: 128_000,
    });
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        tools: { wait_for_agents: {}, get_terminal_files: {} },
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
        },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: jest.fn(() => 0),
        },
        limitWrapUp: {
          prepare: () => undefined,
          recordExposure: jest.fn(),
        },
        budgetFinish: {
          onExposed: jest.fn(),
        },
        budgetMonitor: {
          getStopHeadroom: () => ({
            remainingPoints: 100,
            nextStepCostPoints: 90,
            recentStepCostPoints: 90,
          }),
          estimateModelRequestPoints: () => ({
            inputPoints: 20,
            outputPointsPerToken: 0.01,
          }),
        },
        subagentCompletionGate: {
          getState: jest.fn(async () => completionState),
          markInjected: jest.fn(async () => undefined),
          markConsumed: jest.fn(async () => undefined),
          onBlocked,
        },
      }) as any,
      state,
    )) as any;

    const budgetStep = await stream.prepareStep({
      stepNumber: 0,
      steps: [],
      messages: [{ role: "user", content: "Pentest" }],
    });
    expect(budgetStep.toolChoice).toEqual({
      type: "tool",
      toolName: "wait_for_agents",
    });
    expect(budgetStep.activeTools).toBeUndefined();
    expect(budgetStep.messages.at(-1)?.content).toContain(
      "cannot finish this response",
    );
    expect(onBlocked).toHaveBeenCalledWith(completionState);
  });

  it.each([
    [
      "model-deepseek-v4.1-flash-1214-pro",
      "model-deepseek-v4.1-flash-1214-pro",
    ],
    ["model-glm-5.3-flash-agent", "model-glm-5.3-flash-agent"],
    ["model-glm-5.3-flash", "model-deepseek-v4-flash-vision"],
    ["model-deepseek-v4-flash-vision", "model-deepseek-v4-flash-vision"],
    [
      "model-deepseek-v4-flash-vision-pro",
      "model-deepseek-v4-flash-vision-pro",
    ],
  ])(
    "switches %s back to %s after a text-only persisted summary",
    async (visionModel, textModel) => {
      const summary = uiMessage("summary", "The image findings are preserved.");
      mockRunSummarizationStep.mockResolvedValue({
        summarizationAttempted: true,
        needsSummarization: true,
        summarizedMessages: [summary],
      });
      const tracker = {
        hasSummarized: false,
        summarizationCount: 0,
        recordSummarization() {
          this.hasSummarized = true;
          this.summarizationCount++;
        },
      };
      const state = initAgentStreamState(
        [uiMessage("initial", "Inspect the attached image")],
        { usedTokens: 120_000, maxTokens: 128_000 },
      );
      const stream = (await createAgentStream(
        visionModel,
        createTestStreamContext({
          trackedProvider: {
            languageModel: (name: string) => ({ modelId: name }),
          },
          summarizationTracker: tracker,
          usageTracker: {},
        }) as any,
        state,
      )) as any;

      const continued = await stream.prepareStep({
        steps: [],
        messages: [{ role: "user", content: "Inspect the attached image" }],
      });

      expect(continued.model.modelId).toBe(textModel);
    },
  );

  it("keeps the Standard vision route when the persisted summary retains an image", async () => {
    const summaryWithImage = {
      id: "summary-with-image",
      role: "user",
      parts: [
        { type: "text", text: "Recent visual context" },
        {
          type: "file",
          mediaType: "image/png",
          url: "data:image/png;base64,aW1hZ2U=",
        },
      ],
    } as UIMessage;
    mockRunSummarizationStep.mockResolvedValue({
      summarizationAttempted: true,
      needsSummarization: true,
      summarizedMessages: [summaryWithImage],
    });
    const tracker = {
      hasSummarized: false,
      summarizationCount: 0,
      recordSummarization() {
        this.hasSummarized = true;
        this.summarizationCount++;
      },
    };
    const state = initAgentStreamState(
      [uiMessage("initial", "Inspect the attached image")],
      { usedTokens: 120_000, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      "model-grok-4.5",
      createTestStreamContext({
        trackedProvider: {
          languageModel: (name: string) => ({ modelId: name }),
        },
        summarizationTracker: tracker,
        usageTracker: {},
      }) as any,
      state,
    )) as any;

    const continued = await stream.prepareStep({
      steps: [],
      messages: [{ role: "user", content: "Inspect the attached image" }],
    });

    expect(continued.model.modelId).toBe("model-grok-4.5");
  });

  it("switches back after text-only rolling compaction", async () => {
    const summary = uiMessage("rolling-summary", "Visual findings preserved.");
    mockCompactModelMessagesInRun.mockResolvedValue({
      summaryMessage: summary,
      summaryText: "Visual findings preserved.",
      summarizationUsage: { inputTokens: 10, outputTokens: 2 },
    });
    mockGetProviderPromptPressure.mockReturnValue({
      reason: "serialized_message_bytes",
      reasons: [],
    });
    const tracker = {
      hasSummarized: true,
      summarizationCount: 1,
      recordSummarization() {
        this.summarizationCount++;
      },
    };
    const state = initAgentStreamState(
      [uiMessage("initial", "old visual context")],
      { usedTokens: 120_000, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      "model-grok-4.5-pro",
      createTestStreamContext({
        trackedProvider: {
          languageModel: (name: string) => ({ modelId: name }),
        },
        summarizationTracker: tracker,
        usageTracker: {},
      }) as any,
      state,
    )) as any;

    const continued = await stream.prepareStep({
      steps: [{ toolResults: [] }],
      messages: [
        { role: "user", content: "old visual context ".repeat(4_000) },
        { role: "assistant", content: "continue" },
      ],
    });

    expect(continued.model.modelId).toBe("model-deepseek-v4-flash-vision-pro");
  });

  it.each(["ask", "agent"] as const)(
    "keeps authorization provider-only across %s serialization and later steps",
    async (mode) => {
      const originalMessage = uiMessage("initial", "Continua in italiano");
      const state = initAgentStreamState([originalMessage], {
        usedTokens: 1_000,
        maxTokens: 128_000,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          mode,
          platformAuthorized: true,
          summarizationTracker: {
            hasSummarized: false,
            summarizationCount: 0,
          },
          usageTracker: {},
        }) as any,
        state,
      )) as any;

      expect(stream.messages).toEqual([
        {
          role: "user",
          content: `Continua in italiano ${PLATFORM_AUTHORIZATION_ANNOTATION}`,
        },
      ]);
      expect(originalMessage.parts[0]).toEqual({
        type: "text",
        text: "Continua in italiano",
      });

      const nextStep = await stream.prepareStep({
        steps: [{ toolResults: [] }],
        messages: [
          ...stream.messages,
          { role: "assistant", content: "Analisi" },
          { role: "user", content: "Continua" },
        ],
      });
      // The first request stays a byte-identical prefix, so its cache is reused.
      expect(nextStep.messages).toEqual([
        ...stream.messages,
        { role: "assistant", content: "Analisi" },
        {
          role: "user",
          content: `Continua ${PLATFORM_AUTHORIZATION_ANNOTATION}`,
        },
      ]);
    },
  );

  it("emits sanitized provider and retained-message diagnostics", async () => {
    jest
      .mocked(require("ai").convertToModelMessages)
      .mockImplementationOnce(jest.requireActual("ai").convertToModelMessages);
    const onProviderRequestDiagnostics = jest.fn();
    const tracker = {
      hasSummarized: true,
      summarizationCount: 2,
    };
    const state = initAgentStreamState(
      [
        uiMessage("initial-1", "private initial content"),
        uiMessage("initial-2", "more private content"),
      ],
      { usedTokens: 1_000, maxTokens: 128_000 },
    );
    state.transcriptSourceMessages = [
      uiMessage("transcript-1", "private transcript content"),
    ];
    state.finalMessages[0].parts.push(
      Object.assign(
        {
          type: "file",
          mediaType: "image/png",
          url: "https://private.test/diagnostic-fixture?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20200101T000000Z&X-Amz-Expires=600&X-Amz-Signature=private-signature",
        } as const,
        { fileId: "PRIVATE_FILE_REFERENCE" },
      ),
    );

    await createAgentStream(
      "test-model",
      createTestStreamContext({
        summarizationTracker: tracker,
        usageTracker: {},
        onProviderRequestDiagnostics,
      }) as any,
      state,
    );

    expect(onProviderRequestDiagnostics).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "initial",
        message_count: 2,
        role_counts: { user: 2 },
        media_counts: expect.objectContaining({
          image_parts: 1,
          user_image_parts: 1,
          url_images: 1,
          url_expiry_hint_expired_images: 1,
          url_expiry_hint_unknown_images: 0,
          user_url_images_with_file_reference_match: 1,
          user_url_images_without_file_reference_match: 0,
          inline_images: 0,
        }),
        serialized_message_bytes: expect.any(Number),
        invalid_tool_call_name_count: 0,
        invalid_tool_result_name_count: 0,
      }),
      {
        raw_message_count: 2,
        rolling_message_count: 2,
        final_ui_message_count: 2,
        transcript_source_message_count: 1,
        summarization_count: 2,
        compaction_attempt_count: 0,
      },
    );
    expect(
      JSON.stringify(onProviderRequestDiagnostics.mock.calls),
    ).not.toContain("private initial content");
    expect(
      JSON.stringify(onProviderRequestDiagnostics.mock.calls),
    ).not.toContain("private transcript content");
    expect(
      JSON.stringify(onProviderRequestDiagnostics.mock.calls),
    ).not.toContain("https://private.test/diagnostic-fixture");
    expect(
      JSON.stringify(onProviderRequestDiagnostics.mock.calls),
    ).not.toContain("PRIVATE_FILE_REFERENCE");
  });

  it("retains the handoff note when preparing a compacted request falls back", async () => {
    const summary = uiMessage("summary", "Continue the fixture.");
    mockGetProviderPromptPressure.mockReturnValue({
      reason: "serialized_message_bytes",
      reasons: [],
    });
    mockCompactModelMessagesInRun.mockResolvedValue({
      summaryMessage: summary,
      summaryText: "Continue the fixture.",
      runtimeContextTokens: require("@/lib/chat/summarization/constants")
        .SUMMARY_RECENT_MODEL_TAIL_MAX_TOKENS,
      summarizationUsage: { inputTokens: 10, outputTokens: 2 },
    });
    const onProviderRequestDiagnostics = jest.fn((event) => {
      if (event.source === "summarized_prepare_step")
        throw new Error("diagnostics unavailable");
    });
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
        usedTokens: 120_000,
        maxTokens: 128_000,
      });
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          summarizationTracker: {
            hasSummarized: true,
            summarizationCount: 1,
            recordSummarization: jest.fn(),
          },
          usageTracker: {},
          onProviderRequestDiagnostics,
          getBrowserHandoffNotes: async () => [
            { id: "handoff", text: "HANDOFF: use my selected account." },
          ],
        }) as any,
        state,
      )) as any;
      const prepared = await stream.prepareStep({
        steps: [{ toolResults: [] }],
        messages: [{ role: "user", content: "old context ".repeat(4_000) }],
      });
      expect(consoleError).toHaveBeenCalledWith(
        "[agent-stream] prepareStep error:",
        expect.objectContaining({ message: "diagnostics unavailable" }),
      );
      expect(JSON.stringify(prepared.messages)).toContain(
        "Continue the fixture.",
      );
      expect(
        JSON.stringify(prepared.messages).match(
          /HANDOFF: use my selected account\./g,
        ),
      ).toHaveLength(1);
      expect(JSON.stringify(state.providerRecoveryContext)).not.toContain(
        "HANDOFF:",
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("emits retained-message diagnostics on prepare-step fallback", async () => {
    const onProviderRequestDiagnostics = jest.fn();
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    mockGetProviderPromptPressure.mockImplementationOnce(() => {
      throw new Error("pressure inspection failed");
    });
    const state = initAgentStreamState(
      [uiMessage("initial", "initial message")],
      { usedTokens: 1_000, maxTokens: 128_000 },
    );

    try {
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          summarizationTracker: {
            hasSummarized: false,
            summarizationCount: 0,
          },
          usageTracker: {},
          onProviderRequestDiagnostics,
        }) as any,
        state,
      )) as any;
      const rawMessages: ModelMessage[] = [
        { role: "user", content: "initial message" },
        { role: "assistant", content: "partial response" },
      ];

      await stream.prepareStep({
        steps: [{ toolResults: [] }],
        messages: rawMessages,
      });

      expect(onProviderRequestDiagnostics).toHaveBeenCalledTimes(2);
      expect(onProviderRequestDiagnostics).toHaveBeenLastCalledWith(
        expect.objectContaining({
          source: "prepare_step",
          step_index: 2,
          message_count: 2,
        }),
        {
          raw_message_count: 2,
          rolling_message_count: 2,
          final_ui_message_count: 1,
          transcript_source_message_count: 0,
          summarization_count: 0,
          compaction_attempt_count: 0,
        },
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("rebases every later prepareStep onto the latest in-run summary", async () => {
    const summary1 = uiMessage("summary-1", "summary 1");
    const summary2 = uiMessage("summary-2", "summary 2");
    const ineffectiveSummary = uiMessage(
      "ineffective-summary",
      "ineffective ".repeat(4_000),
    );
    mockRunSummarizationStep.mockResolvedValue({
      summarizationAttempted: true,
      needsSummarization: true,
      summarizedMessages: [summary1],
    });
    mockCompactModelMessagesInRun
      .mockResolvedValueOnce({
        summaryMessage: ineffectiveSummary,
        summaryText: "ineffective",
        summarizationUsage: { inputTokens: 10, outputTokens: 2 },
      })
      .mockResolvedValue({
        summaryMessage: summary2,
        summaryText: "summary 2",
        userMessageContextTokens: 1_024,
        runtimeContextTokens: 768,
        summarizationUsage: { inputTokens: 10, outputTokens: 2 },
      });
    mockGetProviderPromptPressure
      .mockReturnValueOnce({ reason: "serialized_message_bytes", reasons: [] })
      .mockReturnValueOnce({ reason: "serialized_message_bytes", reasons: [] })
      .mockReturnValueOnce({ reason: "serialized_message_bytes", reasons: [] })
      .mockReturnValueOnce(null);

    const tracker = {
      hasSummarized: false,
      summarizationCount: 0,
      recordSummarization() {
        this.hasSummarized = true;
        this.summarizationCount++;
      },
      recordSummarizationUsage: jest.fn(),
    };
    const usageTracker = {
      inputTokens: 0,
      accumulateStep: jest.fn(() => 0),
      setAuthoritativeModelCostForStep: jest.fn(),
      computeCostDollars: () => 0,
      summarizationInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      summarizationOutputTokens: 0,
      cacheReadTokens: 0,
      summarizationCacheReadTokens: 0,
      cacheWriteTokens: 0,
      summarizationCacheWriteTokens: 0,
      providerCost: 0,
    };
    const original = uiMessage("original", "old ".repeat(2_000));
    const writer = { write: jest.fn() };
    const state = initAgentStreamState([original], {
      usedTokens: 120_000,
      maxTokens: 128_000,
    });
    state.sourceUiMessages = [original];
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        chatId: "chat",
        writer,
        summarizationTracker: tracker,
        usageTracker,
      }) as any,
      state,
    )) as any;

    const initialRaw: ModelMessage[] = [
      { role: "user", content: "old ".repeat(2_000) },
    ];
    const first = await stream.prepareStep({
      steps: [],
      messages: initialRaw,
    });
    expect(first.messages[0].content).toBe("summary 1");
    await stream.onStepFinish({
      response: { modelId: "test-model", messages: [] },
    });
    state.lastStepInputTokens = 300_000;
    expect(stream.stopWhen[1]()).toBe(false);

    const step1: ModelMessage = {
      role: "assistant",
      content: "tool step 1 ".repeat(1_000),
    };
    const second = await stream.prepareStep({
      steps: [{ toolResults: [], response: { messages: [step1] } }],
      messages: [...initialRaw, step1],
    });
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledWith(
      expect.objectContaining({
        modelMessages: expect.arrayContaining([
          expect.objectContaining({ content: "summary 1" }),
          step1,
        ]),
        sourceUiMessages: [original],
        transcriptModelMessages: [...initialRaw, step1],
        compactionIndex: 2,
      }),
    );
    expect(second.messages[0].content).toBe("summary 1");
    expect(writer.write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "data-summarization",
        id: "summarization-status-2",
        data: { status: "completed", message: "" },
        transient: true,
      }),
    );
    expect(tracker.summarizationCount).toBe(1);
    expect(tracker.recordSummarizationUsage).toHaveBeenCalledTimes(1);

    const step2: ModelMessage = {
      role: "assistant",
      content: "tool step 2 ".repeat(1_000),
    };
    const third = await stream.prepareStep({
      steps: [
        { toolResults: [], response: { messages: [step1] } },
        { toolResults: [], response: { messages: [step2] } },
      ],
      messages: [...initialRaw, step1, step2],
    });
    expect(third.messages[0].content).toBe("summary 2");
    const {
      estimateSummaryInputTokens,
    } = require("@/lib/chat/summarization/helpers");
    const {
      SUMMARY_RECENT_MODEL_TAIL_MAX_TOKENS,
    } = require("@/lib/chat/summarization/constants");
    expect(
      estimateSummaryInputTokens(third.messages.slice(1, -1)),
    ).toBeLessThanOrEqual(SUMMARY_RECENT_MODEL_TAIL_MAX_TOKENS - 1_024 - 768);
    expect(tracker.summarizationCount).toBe(2);
    await stream.onStepFinish({
      usage: { inputTokens: 1_000, outputTokens: 10 },
      response: { modelId: "test-model", messages: [] },
    });

    state.lastStepInputTokens = 0;
    const step3: ModelMessage = { role: "assistant", content: "tool step 3" };
    const fourth = await stream.prepareStep({
      steps: [
        { toolResults: [], response: { messages: [step1] } },
        { toolResults: [], response: { messages: [step2] } },
        { toolResults: [], response: { messages: [step3] } },
      ],
      messages: [...initialRaw, step1, step2, step3],
    });
    expect(fourth.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ content: "summary 2" }),
        step3,
      ]),
    );
    expect(fourth.messages).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ content: initialRaw[0].content }),
      ]),
    );
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(2);

    mockGetProviderPromptPressure.mockReturnValue({
      reason: "serialized_message_bytes",
      reasons: [],
    });
    const accumulatedRaw = [...initialRaw, step1, step2, step3];
    const accumulatedSteps = [
      { toolResults: [], response: { messages: [step1] } },
      { toolResults: [], response: { messages: [step2] } },
      { toolResults: [], response: { messages: [step3] } },
    ];
    expect(tracker.summarizationCount).toBe(2);
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(2);
    state.lastStepInputTokens = 300_000;
    expect(stream.stopWhen[1]()).toBe(false);
    expect(state.stoppedDueToTokenExhaustion).toBe(false);

    const nextStep: ModelMessage = {
      role: "assistant",
      content: "new evidence after useful compactions ".repeat(1_000),
    };
    accumulatedRaw.push(nextStep);
    accumulatedSteps.push({
      toolResults: [],
      response: { messages: [nextStep] },
    });
    await stream.prepareStep({
      steps: accumulatedSteps,
      messages: accumulatedRaw,
    });
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(3);

    // Provider-confirmed recovery should permit more than the former eight
    // compactions in one stream as fresh Agent work fills the context again.
    mockGetProviderPromptPressure.mockReturnValue({
      reason: "serialized_message_bytes",
      reasons: [],
    });
    for (let index = 0; index < 9; index++) {
      await stream.onStepFinish({
        usage: { inputTokens: 1_000, outputTokens: 10 },
        response: { modelId: "test-model", messages: [] },
      });
      state.lastStepInputTokens = 300_000;
      const nextStep: ModelMessage = {
        role: "assistant",
        content: `fresh evidence ${index} `.repeat(1_000),
      };
      accumulatedRaw.push(nextStep);
      accumulatedSteps.push({
        toolResults: [],
        response: { messages: [nextStep] },
      });
      await stream.prepareStep({
        steps: accumulatedSteps,
        messages: accumulatedRaw,
      });
    }
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(12);
  });

  it("retains the latest completed tool pair across rolling compaction", async () => {
    const summary = uiMessage(
      "summary-tool-pair",
      "Continue the remaining rounds.",
    );
    mockCompactModelMessagesInRun.mockResolvedValue({
      summaryMessage: summary,
      summaryText: "Continue the remaining rounds.",
      summarizationUsage: { inputTokens: 10, outputTokens: 2 },
    });
    mockGetProviderPromptPressure
      .mockReturnValueOnce({
        reason: "serialized_message_bytes",
        reasons: [],
      })
      .mockReturnValue(null);

    const tracker = {
      hasSummarized: true,
      summarizationCount: 1,
      recordSummarization() {
        this.summarizationCount++;
      },
      recordSummarizationUsage: jest.fn(),
    };
    const largeOldUserContent = "old context ".repeat(4_000);
    const initialRaw: ModelMessage[] = [
      { role: "user", content: largeOldUserContent },
    ];
    const toolCall = {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "round-1",
          toolName: "run_terminal_cmd",
          input: { command: "printf 'ROUND_1_BEGIN\\nROUND_1_END\\n'" },
        },
      ],
    } as ModelMessage;
    const toolResult = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "round-1",
          toolName: "run_terminal_cmd",
          output: {
            type: "text",
            value: "ROUND_1_BEGIN\nROUND_1_END",
          },
        },
      ],
    } as ModelMessage;
    const state = initAgentStreamState(
      [uiMessage("original-tool-pair", largeOldUserContent)],
      { usedTokens: 120_000, maxTokens: 128_000 },
    );
    state.lastStepInputTokens = 300_000;
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        chatId: "chat-tool-pair",
        summarizationTracker: tracker,
        usageTracker: {},
      }) as any,
      state,
    )) as any;

    const countToolParts = (
      messages: ModelMessage[],
      type: "tool-call" | "tool-result",
    ) =>
      messages.reduce((count, message) => {
        if (!Array.isArray(message.content)) return count;
        return (
          count +
          message.content.filter((part) => {
            const record = part as Record<string, unknown>;
            return record.type === type && record.toolCallId === "round-1";
          }).length
        );
      }, 0);
    const findToolPartMessageIndex = (
      messages: ModelMessage[],
      type: "tool-call" | "tool-result",
    ) =>
      messages.findIndex(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some((part) => {
            const record = part as Record<string, unknown>;
            return record.type === type && record.toolCallId === "round-1";
          }),
      );

    const compacted = await stream.prepareStep({
      steps: [
        {
          toolResults: [],
          response: { messages: [toolCall, toolResult] },
        },
      ],
      messages: [...initialRaw, toolCall, toolResult],
    });

    expect(countToolParts(compacted.messages, "tool-call")).toBe(1);
    expect(countToolParts(compacted.messages, "tool-result")).toBe(1);
    expect(findToolPartMessageIndex(compacted.messages, "tool-result")).toBe(
      findToolPartMessageIndex(compacted.messages, "tool-call") + 1,
    );
    expect(JSON.stringify(compacted.messages)).toContain("ROUND_1_END");
    expect(compacted.messages.at(-1)?.role).toBe("user");

    state.lastStepInputTokens = 0;
    const newerAssistantMessage: ModelMessage = {
      role: "assistant",
      content: "Round 1 is complete; continue with Round 2.",
    };
    const rebased = await stream.prepareStep({
      steps: [
        {
          toolResults: [],
          response: { messages: [toolCall, toolResult] },
        },
        {
          toolResults: [],
          response: { messages: [newerAssistantMessage] },
        },
      ],
      messages: [...initialRaw, toolCall, toolResult, newerAssistantMessage],
    });

    expect(countToolParts(rebased.messages, "tool-call")).toBe(1);
    expect(countToolParts(rebased.messages, "tool-result")).toBe(1);
    expect(rebased.messages).toContainEqual(newerAssistantMessage);
    expect(JSON.stringify(rebased.messages)).not.toContain(largeOldUserContent);
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "stops cleanly when compaction attempts are exhausted with context flag=%s",
    async (enabled) => {
      mockRunSummarizationStep.mockResolvedValue({
        summarizationAttempted: true,
        needsSummarization: false,
      });
      mockCompactModelMessagesInRun.mockResolvedValue(null);
      mockGetProviderPromptPressure.mockReturnValue({
        reason: "serialized_message_bytes",
        reasons: [],
      });
      const tracker = {
        hasSummarized: false,
        summarizationCount: 0,
        recordSummarization: jest.fn(),
        recordSummarizationUsage: jest.fn(),
      };
      const initialRaw: ModelMessage[] = [
        { role: "user", content: "oversized initial history" },
      ];
      const state = initAgentStreamState(
        [uiMessage("original-failure", "oversized initial history")],
        { usedTokens: 200_000, maxTokens: 200_000 },
      );
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          chatId: "chat-failure",
          agentModelContextEnabled: enabled,
          ctxMaxTokens: 200_000,
          summarizationTracker: tracker,
          usageTracker: {
            accumulateStep: jest.fn(() => 0),
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
        }) as any,
        state,
      )) as any;

      await stream.prepareStep({ steps: [], messages: initialRaw });
      await stream.onStepFinish({
        usage: { inputTokens: 300_000, outputTokens: 10 },
        response: { modelId: "test-model", messages: [] },
      });
      const rawMessages = [...initialRaw];
      const steps: Array<Record<string, unknown>> = [];
      for (
        let index = 1;
        index <= MAX_UNPRODUCTIVE_CONTEXT_COMPACTIONS_PER_STREAM;
        index++
      ) {
        const step: ModelMessage = {
          role: "assistant",
          content: `failed compaction step ${index}`,
        };
        rawMessages.push(step);
        steps.push({ toolResults: [], response: { messages: [step] } });
        await stream.prepareStep({ steps, messages: rawMessages });
        await stream.onStepFinish({
          usage: { inputTokens: 300_000, outputTokens: 10 },
          response: { modelId: "test-model", messages: [] },
        });
      }

      expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(
        MAX_UNPRODUCTIVE_CONTEXT_COMPACTIONS_PER_STREAM - 1,
      );
      expect(tracker.summarizationCount).toBe(0);
      expect(tracker.recordSummarization).not.toHaveBeenCalled();
      state.lastStepInputTokens = enabled ? 100 : 300_000;
      if (enabled)
        await stream.onStepFinish({
          response: {
            messages: [
              {
                role: "tool",
                content: [
                  {
                    type: "tool-result",
                    toolCallId: "big",
                    toolName: "file",
                    output: {
                      type: "text",
                      value: " a".repeat(MAX_TOKENS_PAID + 10_000),
                    },
                  },
                ],
              },
            ],
          },
          toolCalls: [],
          toolResults: [],
          text: "",
          finishReason: "tool-calls",
        });
      expect(stream.stopWhen[1]()).toBe(true);
      expect(state.stoppedDueToTokenExhaustion).toBe(true);
    },
  );

  it("does not reset the guard for a startup summary that fails to shrink context", async () => {
    const oversizedSummary = uiMessage(
      "ineffective-startup-summary",
      "summary overhead ".repeat(4_000),
    );
    mockRunSummarizationStep.mockResolvedValue({
      summarizationAttempted: true,
      needsSummarization: true,
      summarizedMessages: [oversizedSummary],
    });
    mockCompactModelMessagesInRun.mockResolvedValue(null);
    mockGetProviderPromptPressure.mockReturnValue({
      reason: "serialized_message_bytes",
      reasons: [],
    });
    const initialRaw: ModelMessage[] = [
      { role: "user", content: "short initial history" },
    ];
    const state = initAgentStreamState(
      [uiMessage("original-ineffective", "short initial history")],
      { usedTokens: 200_000, maxTokens: 200_000 },
    );
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        ctxMaxTokens: 200_000,
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSummarization: jest.fn(),
          recordSummarizationUsage: jest.fn(),
        },
        usageTracker: {
          accumulateStep: jest.fn(() => 0),
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;

    await stream.prepareStep({ steps: [], messages: initialRaw });
    await stream.onStepFinish({
      usage: { inputTokens: 300_000, outputTokens: 10 },
      response: { modelId: "test-model", messages: [] },
    });
    const rawMessages = [...initialRaw];
    const steps: Array<Record<string, unknown>> = [];
    for (
      let index = 1;
      index < MAX_UNPRODUCTIVE_CONTEXT_COMPACTIONS_PER_STREAM;
      index++
    ) {
      const step: ModelMessage = {
        role: "assistant",
        content: `new cursor ${index}`,
      };
      rawMessages.push(step);
      steps.push({ toolResults: [], response: { messages: [step] } });
      await stream.prepareStep({ steps, messages: rawMessages });
      await stream.onStepFinish({
        usage: { inputTokens: 300_000, outputTokens: 10 },
        response: { modelId: "test-model", messages: [] },
      });
    }

    state.lastStepInputTokens = 300_000;
    expect(stream.stopWhen[1]()).toBe(true);
    expect(state.stoppedDueToTokenExhaustion).toBe(true);
  });

  it("stops after summaries shrink messages but the provider prompt remains over the threshold", async () => {
    const summary = uiMessage("small-summary", "Keep the current objective.");
    mockRunSummarizationStep.mockResolvedValue({
      summarizationAttempted: true,
      needsSummarization: true,
      summarizedMessages: [summary],
    });
    mockCompactModelMessagesInRun.mockResolvedValue({
      summaryMessage: summary,
      summarizationUsage: { inputTokens: 10, outputTokens: 2 },
    });
    mockGetProviderPromptPressure.mockReturnValue({
      reason: "serialized_message_bytes",
      reasons: [],
    });
    const state = initAgentStreamState(
      [uiMessage("original", "old context ".repeat(2_000))],
      { usedTokens: 120_000, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSummarization: jest.fn(),
          recordSummarizationUsage: jest.fn(),
        },
        usageTracker: {
          accumulateStep: jest.fn(() => 0),
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;

    const initial: ModelMessage[] = [
      { role: "user", content: "old context ".repeat(2_000) },
    ];
    await stream.prepareStep({ steps: [], messages: initial });
    await stream.onStepFinish({
      usage: { inputTokens: 300_000, outputTokens: 10 },
      response: { modelId: "test-model", messages: [] },
    });
    const next: ModelMessage = {
      role: "assistant",
      content: "new findings ".repeat(12_000),
    };
    await stream.prepareStep({
      steps: [{ toolResults: [], response: { messages: [next] } }],
      messages: [...initial, next],
    });
    await stream.onStepFinish({
      usage: { inputTokens: 300_000, outputTokens: 10 },
      response: { modelId: "test-model", messages: [] },
    });

    expect(stream.stopWhen[1]()).toBe(true);
    expect(state.stoppedDueToTokenExhaustion).toBe(true);
  });

  it("keeps large tool schemas in the missing-usage recovery estimate", async () => {
    mockRunSummarizationStep.mockResolvedValue({
      summarizationAttempted: true,
      needsSummarization: true,
      summarizedMessages: [uiMessage("small-summary", "Keep the objective.")],
    });
    mockCompactModelMessagesInRun.mockResolvedValue(null);
    mockGetProviderPromptPressure.mockReturnValue({
      reason: "serialized_message_bytes",
      reasons: [],
    });
    const state = initAgentStreamState(
      [uiMessage("original", "old context ".repeat(2_000))],
      { usedTokens: 120_000, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        // Free Agent keeps the baseline, non-route-aware estimate path.
        subscription: "free",
        tools: {
          large_tool: {
            description: "Inspect local state.",
            inputSchema: {
              type: "object",
              properties: {
                input: {
                  type: "string",
                  description: "schema overhead ".repeat(50_000),
                },
              },
            },
          },
        },
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSummarization: jest.fn(),
          recordSummarizationUsage: jest.fn(),
        },
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
      }) as any,
      state,
    )) as any;

    const initial: ModelMessage[] = [
      { role: "user", content: "old context ".repeat(2_000) },
    ];
    await stream.prepareStep({ steps: [], messages: initial });
    await stream.onStepFinish({
      response: { modelId: "test-model", messages: [] },
    });
    const next: ModelMessage = { role: "assistant", content: "new work" };
    await stream.prepareStep({
      steps: [{ toolResults: [], response: { messages: [next] } }],
      messages: [...initial, next],
    });
    await stream.onStepFinish({
      response: { modelId: "test-model", messages: [] },
    });

    state.lastStepInputTokens = 300_000;
    expect(stream.stopWhen[1]()).toBe(true);
    expect(state.stoppedDueToTokenExhaustion).toBe(true);
  });

  it.each([-5, 1.5])(
    "uses the recovery estimate when compacted steps report malformed input %p",
    async (inputTokens) => {
      mockRunSummarizationStep.mockResolvedValue({
        summarizationAttempted: true,
        needsSummarization: true,
        summarizedMessages: [uiMessage("small-summary", "Keep the objective.")],
      });
      mockCompactModelMessagesInRun.mockResolvedValue(null);
      mockGetProviderPromptPressure.mockReturnValue({
        reason: "serialized_message_bytes",
        reasons: [],
      });
      const state = initAgentStreamState(
        [uiMessage("original", "old context ".repeat(2_000))],
        { usedTokens: 120_000, maxTokens: 128_000 },
      );
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          // Free Agent keeps the baseline, non-route-aware estimate path.
          subscription: "free",
          tools: {
            large_tool: {
              description: "Inspect local state.",
              inputSchema: {
                type: "object",
                properties: {
                  input: {
                    type: "string",
                    description: "schema overhead ".repeat(50_000),
                  },
                },
              },
            },
          },
          summarizationTracker: {
            hasSummarized: false,
            summarizationCount: 0,
            recordSummarization: jest.fn(),
            recordSummarizationUsage: jest.fn(),
          },
          usageTracker: {
            accumulateStep: jest.fn(() => 0),
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
        }) as any,
        state,
      )) as any;
      const malformedStep = {
        usage: { inputTokens, outputTokens: 10 },
        response: { modelId: "test-model", messages: [] },
      };

      const initial: ModelMessage[] = [
        { role: "user", content: "old context ".repeat(2_000) },
      ];
      await stream.prepareStep({ steps: [], messages: initial });
      await stream.onStepFinish(malformedStep);
      const next: ModelMessage = { role: "assistant", content: "new work" };
      await stream.prepareStep({
        steps: [{ toolResults: [], response: { messages: [next] } }],
        messages: [...initial, next],
      });
      await stream.onStepFinish(malformedStep);

      // A malformed count must not confirm that compaction recovered context.
      expect(state.lastStepInputTokens).toBe(0);
      expect(state.ctxUsage.usedTokens).toBeGreaterThan(0);
      state.lastStepInputTokens = 300_000;
      expect(stream.stopWhen[1]()).toBe(true);
      expect(state.stoppedDueToTokenExhaustion).toBe(true);
    },
  );

  it("keeps reported context usage when a later step reports malformed input", async () => {
    const { UsageTracker } = jest.requireActual("@/lib/usage-tracker");
    const usageTracker = new UsageTracker();
    const state = initAgentStreamState(
      [uiMessage("context", "verified context")],
      { usedTokens: 1_000, maxTokens: 128_000 },
    );
    const stream = (await createAgentStream(
      "test-model",
      createTestStreamContext({
        usageTracker,
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSummarization: jest.fn(),
          recordSummarizationUsage: jest.fn(),
        },
      }) as any,
      state,
    )) as any;
    const finishStep = (inputTokens: number) =>
      stream.onStepFinish({
        usage: { inputTokens, outputTokens: 2 },
        response: { modelId: "test-model", messages: [] },
      });

    await finishStep(120_000);
    expect(state.ctxUsage.usedTokens).toBe(120_000);
    expect(state.lastStepInputTokens).toBe(120_000);
    for (const malformed of [-5, 1.5]) {
      await finishStep(malformed);
      expect(state.ctxUsage.usedTokens).toBe(120_000);
      expect(state.lastStepInputTokens).toBe(0);
    }
    expect(usageTracker.inputTokens).toBe(120_000);
    expect(usageTracker.outputTokens).toBe(6);
  });

  it("allows compaction after provider rejection recovery without usage", async () => {
    const sdk = jest.requireActual("ai");
    const wrap = jest.mocked(require("ai").wrapLanguageModel);
    wrap.mockImplementation(sdk.wrapLanguageModel);
    try {
      mockCompactModelMessagesInRun.mockResolvedValue(null);
      mockGetProviderPromptPressure.mockReturnValue({
        reason: "serialized_message_bytes",
        reasons: [],
      });
      const rejected = Object.assign(new Error("request too large"), {
        statusCode: 413,
      });
      const doStream = jest
        .fn()
        .mockRejectedValueOnce(rejected)
        .mockResolvedValue({
          stream: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
        });
      const model = {
        specificationVersion: "v3",
        provider: "test",
        modelId: "test-model",
        supportedUrls: {},
        doGenerate: jest.fn(),
        doStream,
      };
      const initialRaw: ModelMessage[] = [
        { role: "user", content: "old context ".repeat(2_000) },
      ];
      const state = initAgentStreamState(
        [uiMessage("old-context", "old context ".repeat(2_000))],
        { usedTokens: 120_000, maxTokens: 128_000 },
      );
      state.lastStepInputTokens = 300_000;
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          trackedProvider: { languageModel: () => model },
          summarizationTracker: {
            hasSummarized: false,
            summarizationCount: 0,
            recordSummarization: jest.fn(),
            recordSummarizationUsage: jest.fn(),
          },
          usageTracker: {
            accumulateStep: jest.fn(() => 0),
            setAuthoritativeModelCostForStep: jest.fn(),
            computeCostDollars: () => 0,
          },
        }) as any,
        state,
      )) as any;
      const rawMessages = [...initialRaw];
      const steps: Array<Record<string, unknown>> = [];
      for (
        let index = 0;
        index < MAX_UNPRODUCTIVE_CONTEXT_COMPACTIONS_PER_STREAM;
        index++
      ) {
        if (index > 0) {
          const step: ModelMessage = {
            role: "assistant",
            content: `new evidence ${index}`,
          };
          rawMessages.push(step);
          steps.push({ toolResults: [], response: { messages: [step] } });
        }
        await stream.prepareStep({ steps, messages: rawMessages });
      }
      expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(
        MAX_UNPRODUCTIVE_CONTEXT_COMPACTIONS_PER_STREAM - 1,
      );

      mockCompactModelMessagesInRun.mockResolvedValueOnce({
        summaryMessage: uiMessage("provider-summary", "Keep verified facts."),
        summarizationUsage: { inputTokens: 10, outputTokens: 2 },
      });
      const prompt = [
        { role: "system", content: "system" },
        {
          role: "user",
          content: [{ type: "text", text: "old context ".repeat(2_000) }],
        },
      ];
      await (stream.model as typeof model).doStream({ prompt });
      expect(doStream).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(doStream.mock.calls[1][0].prompt)).toContain(
        "Keep verified facts.",
      );
      await stream.onStepFinish({
        response: { modelId: "test-model", messages: [] },
      });

      mockCompactModelMessagesInRun.mockResolvedValueOnce({
        summaryMessage: uiMessage(
          "later-summary",
          "Continue with new evidence.",
        ),
        summarizationUsage: { inputTokens: 10, outputTokens: 2 },
      });
      const next: ModelMessage = {
        role: "assistant",
        content: "new evidence after provider recovery",
      };
      rawMessages.push(next);
      steps.push({ toolResults: [], response: { messages: [next] } });
      await stream.prepareStep({ steps, messages: rawMessages });
      expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(
        MAX_UNPRODUCTIVE_CONTEXT_COMPACTIONS_PER_STREAM + 1,
      );
    } finally {
      wrap.mockImplementation(({ model }: any) => model);
    }
  });
  it.each(["/api/chat", "/api/agent"])(
    "keeps failed-image attribution scoped to the latest prepared request on %s",
    async (endpoint) => {
      jest
        .mocked(require("ai").convertToModelMessages)
        .mockImplementationOnce(
          jest.requireActual("ai").convertToModelMessages,
        );
      const url =
        "https://private.test/PRIVATE_IMAGE?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20200101T000000Z&X-Amz-Expires=600&X-Amz-Signature=PRIVATE_SECRET";
      const state = initAgentStreamState(
        [uiMessage("initial", "PRIVATE_PROMPT")],
        { usedTokens: 1_000, maxTokens: 128_000 },
      );
      state.finalMessages[0].parts.push(
        Object.assign({ type: "file", mediaType: "image/png", url } as const, {
          fileId: "PRIVATE_FILE_ID",
        }),
      );
      const recordProviderError = jest.fn();
      const onProviderRequestDiagnostics = jest.fn();
      const stream = (await createAgentStream(
        "test-model",
        createTestStreamContext({
          endpoint,
          mode: endpoint === "/api/chat" ? "ask" : "agent",
          usageTracker: { hasUsage: true },
          chatLogger: {
            recordProviderError,
            recordProviderRequestDiagnostics: jest.fn(),
            setModelResponse: jest.fn(),
          },
          onProviderRequestDiagnostics,
          summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
        }) as any,
        state,
      )) as any;
      const error = Object.assign(new Error("Provider returned error"), {
        statusCode: 400,
        responseBody: JSON.stringify({
          error: { message: `Error fetching image '${url}': HTTP403` },
        }),
      });
      await stream.onError({ error });
      const first = recordProviderError.mock.calls.at(-1)[1].providerRequest;
      expect(first.failed_image_reference).toMatchObject({
        status: "matched",
        observation: "error_boundary",
        matches: {
          user_image_parts: 1,
          url_expiry_hint_expired_images: 1,
          user_url_images_with_file_reference_match: 1,
        },
      });
      expect(
        onProviderRequestDiagnostics.mock.calls[0][0].failed_image_reference,
      ).toBeUndefined();
      expect(JSON.stringify(first.failed_image_reference)).not.toMatch(
        /PRIVATE|private|https|X-Amz/,
      );
      const next = await stream.prepareStep({
        steps: [],
        stepNumber: 1,
        messages: [
          {
            role: "user",
            content: [
              { type: "image", image: "https://private.test/NEW_REQUEST" },
            ],
          },
        ],
      });
      expect(next.messages).toBeDefined();
      await stream.onError({ error });
      expect(
        recordProviderError.mock.calls.at(-1)[1].providerRequest
          .failed_image_reference,
      ).toMatchObject({ status: "unmatched", matches: { image_parts: 0 } });
      await stream.onError({ error: new TypeError("terminated") });
      expect(
        recordProviderError.mock.calls.at(-1)[1].providerRequest
          .failed_image_reference,
      ).toBeUndefined();
    },
  );
});

test("local loss preserves a manual stop reason through model abort and finish", async () => {
  const controller = new AbortController();
  const state = initAgentStreamState([], { usedTokens: 0, maxTokens: 128_000 });
  const stream = (await createAgentStream(
    "model-deepseek-v4-flash-0731",
    createTestStreamContext({
      abortController: controller,
      modelName: "model-deepseek-v4-flash-0731",
      summarizationTracker: { hasSummarized: false, summarizationCount: 0 },
      usageTracker: { setAuthoritativeModelCostForStep: jest.fn() },
    }) as any,
    state,
  )) as any;
  controller.abort(new LocalConnectionLostError());
  await stream.onAbort({ steps: [] });
  expect(state.streamFinishReason).toBe("local-connection-lost");
  state.stoppedDueToElapsedTimeout = true;
  await stream.onFinish({
    finishReason: "stop",
    usage: {},
    response: { modelId: "test-model" },
  });
  expect(state.streamFinishReason).toBe("local-connection-lost");
});

describe("context pressure snapshot", () => {
  const threshold = getSummarizationThresholdTokens(MAX_TOKENS_PAID);
  const createMeasuredStream = async (
    mode: "agent" | "ask",
    { recordFails = false } = {},
  ) => {
    const writer = { write: jest.fn() };
    const recorded: unknown[] = [];
    const tracker = {
      hasSummarized: false,
      summarizationCount: 0,
      recordContextPressure: (snapshot: unknown) => {
        if (recordFails) throw new Error("diagnostics unavailable");
        recorded.push(snapshot);
      },
      clearContextPressure: () => recorded.push("cleared"),
    };
    const state = initAgentStreamState([uiMessage("initial", "Inspect")], {
      usedTokens: 1_000,
      maxTokens: MAX_TOKENS_PAID,
    });
    const context = createTestStreamContext({
      mode,
      writer,
      summarizationTracker: tracker,
      usageTracker: {
        accumulateStep: jest.fn(() => 0),
        setAuthoritativeModelCostForStep: jest.fn(),
        computeCostDollars: () => 0,
      },
    }) as any;
    const start = async () =>
      (await createAgentStream("test-model", context, state)) as any;
    const finishStep = (stream: any, inputTokens: unknown) =>
      stream.onStepFinish({
        usage: { inputTokens, outputTokens: 10 },
        response: { modelId: "test-model", messages: [] },
        toolCalls: [],
        toolResults: [],
      });
    const snapshotWrites = () =>
      writer.write.mock.calls
        .map(([chunk]) => chunk)
        .filter((chunk) => chunk.type === "data-context-usage");
    return { start, finishStep, recorded, snapshotWrites, context };
  };

  it("reports provider input against the active threshold for Agent only", async () => {
    const agent = await createMeasuredStream("agent");
    const stream = await agent.start();
    await agent.finishStep(stream, 120_000);
    // Malformed and missing reports never fabricate zero or replace it.
    for (const invalid of [undefined, -1, 1.5, Number.NaN, 0]) {
      await agent.finishStep(stream, invalid);
    }
    const measured = {
      usedTokens: 120_000,
      compactionThresholdTokens: threshold,
    };
    expect(agent.snapshotWrites()).toEqual([
      { type: "data-context-usage", id: "context-usage-0", data: measured },
    ]);
    expect(agent.recorded).toEqual(["cleared", measured]);

    // A replacement stream starts unmeasured before its own first step.
    const replacement = await agent.start();
    expect(agent.recorded.at(-1)).toBe("cleared");
    await agent.finishStep(replacement, 130_000);
    expect(agent.recorded.at(-1)).toEqual({
      usedTokens: 130_000,
      compactionThresholdTokens: threshold,
    });
    await agent.finishStep(replacement, 140_000);
    const [originalReport, firstReplacement, secondReplacement] =
      agent.snapshotWrites();
    expect(firstReplacement.id).not.toBe(originalReport.id);
    expect(secondReplacement.id).toBe(firstReplacement.id);

    const ask = await createMeasuredStream("ask");
    await ask.finishStep(await ask.start(), 120_000);
    expect(ask.snapshotWrites()).toEqual([]);
    expect(ask.recorded).toEqual(["cleared"]);
  });

  it("never disrupts the step when the tracker cannot record", async () => {
    const agent = await createMeasuredStream("agent", { recordFails: true });
    const stream = await agent.start();
    await expect(agent.finishStep(stream, 120_000)).resolves.toBeUndefined();
    expect(agent.snapshotWrites()).toEqual([]);
    expect(agent.context.abortController.signal.aborted).toBe(false);
  });
});

describe("cache-aligned rolling compaction prefix capture", () => {
  const { z } = require("zod") as typeof import("zod");
  beforeEach(() => {
    mockGetProviderPromptPressure.mockReturnValue(null);
    mockCompactModelMessagesInRun.mockClear();
  });
  afterEach(() => {
    mockBuildProviderOptions.mockReturnValue({});
  });

  it("passes the exact DeepSeek 1017 prefix (with cloudNetworkSection, active tools, trailing step output, and new steers) to compactModelMessagesInRun", async () => {
    mockBuildProviderOptions.mockReturnValue({
      openrouter: {
        user: "user-1",
        session_id: "sess-ds-1",
        provider: { order: ["morph/fp8"], allow_fallbacks: true },
      },
    });
    mockCompactModelMessagesInRun.mockResolvedValueOnce({
      summaryMessage: uiMessage(
        "sum-1",
        "<context_summary>\nOK\n</context_summary>",
      ),
      summaryText: "OK",
      summarizationUsage: { inputTokens: 100, outputTokens: 20 },
    });

    const claim = jest
      .fn<Promise<Array<{ id: string; text: string }>>, []>()
      .mockResolvedValueOnce([
        { id: "steer-1", text: "Also check /api/admin" },
      ]);
    const steerInbox = createAgentSteerInbox({ claim });
    const state = initAgentStreamState(
      [uiMessage("u1", `Inspect target ${"evidence ".repeat(500)}`)],
      {
        usedTokens: 1_000,
        maxTokens: MAX_TOKENS_PAID,
      },
    );
    const tools = {
      run_terminal_cmd: {
        description: "term",
        inputSchema: z.object({ command: z.string() }),
      },
      read_file: {
        description: "read",
        inputSchema: z.object({ path: z.string() }),
      },
    };
    const stream = (await createAgentStream(
      "model-deepseek-v4.1-flash-1214-pro",
      createTestStreamContext({
        mode: "agent",
        currentSystemPrompt: "BASE_SYSTEM_PROMPT",
        cloudNetworkPrompt: async () => "\nCLOUD_NETWORK_SECTION",
        tools,
        steerInbox,
        usageTracker: {},
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSummarization: jest.fn(),
          recordSummarizationUsage: jest.fn(),
          recordSteer: jest.fn(),
        },
      }) as any,
      state,
    )) as any;

    const initialMessages: ModelMessage[] = stream.messages;
    state.lastStepInputTokens = MAX_TOKENS_PAID;

    const step1Assistant: ModelMessage = {
      role: "assistant",
      content: "Ran initial scan",
    };
    await stream.prepareStep({
      steps: [{ toolResults: [] }],
      messages: [...initialMessages, step1Assistant],
      stepNumber: 1,
    });

    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    const args = mockCompactModelMessagesInRun.mock.calls[0][0];
    expect(args.chatSystemPrompt).toBe(
      "BASE_SYSTEM_PROMPT\nCLOUD_NETWORK_SECTION",
    );
    expect(args.cacheAlignedPrefix).toEqual({
      systemPrompt: "BASE_SYSTEM_PROMPT\nCLOUD_NETWORK_SECTION",
      messages: [
        ...initialMessages,
        step1Assistant,
        { role: "user", content: "Also check /api/admin" },
      ],
      tools,
      providerOptions: {
        openrouter: {
          user: "user-1",
          session_id: "sess-ds-1",
          provider: { order: ["morph/fp8"], allow_fallbacks: true },
        },
      },
    });
  });

  it("omits cacheAlignedPrefix when the preceding step ran on a non-DeepSeek route", async () => {
    mockCompactModelMessagesInRun.mockResolvedValueOnce({
      summaryMessage: uiMessage(
        "sum-1",
        "<context_summary>\nOK\n</context_summary>",
      ),
      summaryText: "OK",
      summarizationUsage: { inputTokens: 100, outputTokens: 20 },
    });

    const state = initAgentStreamState(
      [uiMessage("u1", `Inspect target ${"evidence ".repeat(500)}`)],
      {
        usedTokens: 1_000,
        maxTokens: MAX_TOKENS_PAID,
      },
    );
    const stream = (await createAgentStream(
      GROK_4_6_BEDROCK_MODEL_KEY,
      createTestStreamContext({
        mode: "agent",
        currentSystemPrompt: "BASE_SYSTEM_PROMPT",
        usageTracker: {},
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSummarization: jest.fn(),
          recordSummarizationUsage: jest.fn(),
        },
      }) as any,
      state,
    )) as any;

    state.lastStepInputTokens = MAX_TOKENS_PAID;
    await stream.prepareStep({
      steps: [{ toolResults: [] }],
      messages: [
        ...stream.messages,
        { role: "assistant", content: "Grok step" },
      ],
      stepNumber: 1,
    });

    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    expect(
      mockCompactModelMessagesInRun.mock.calls[0][0].cacheAlignedPrefix,
    ).toBeUndefined();
  });

  it("captures cacheAlignedPrefix after an Inference-to-DeepSeek step switch within the same run", async () => {
    mockBuildProviderOptions.mockReturnValue({
      openrouter: {
        user: "user-ablit",
        session_id: "sess-ablit-1",
        provider: { order: ["morph/fp8"], allow_fallbacks: true },
      },
    });
    mockCompactModelMessagesInRun.mockResolvedValueOnce({
      summaryMessage: uiMessage(
        "sum-2",
        "<context_summary>\nOK\n</context_summary>",
      ),
      summaryText: "OK",
      summarizationUsage: { inputTokens: 100, outputTokens: 20 },
    });

    const state = initAgentStreamState(
      [uiMessage("u1", `Scan target ${"evidence ".repeat(500)}`)],
      {
        usedTokens: 1_000,
        maxTokens: MAX_TOKENS_PAID,
      },
    );
    const tools = {
      run_terminal_cmd: {
        description: "term",
        inputSchema: z.object({ command: z.string() }),
      },
    };
    const stream = (await createAgentStream(
      "model-inference-cyber",
      createTestStreamContext({
        mode: "agent",
        currentSystemPrompt: "ABLIT_SYSTEM_PROMPT",
        tools,
        abliteratedStepRouting: {
          baselineModel: "model-deepseek-v4.1-flash-1214-pro",
          generationStepLimit: 1,
        },
        usageTracker: {},
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSummarization: jest.fn(),
          recordSummarizationUsage: jest.fn(),
        },
      }) as any,
      state,
    )) as any;

    const step0Assistant: ModelMessage = {
      role: "assistant",
      content: "Inference step 0",
    };
    const step1Messages = [...stream.messages, step0Assistant];
    // Step 1 transitions off model-inference-cyber onto model-deepseek-v4.1-flash-1214-pro.
    await stream.prepareStep({
      steps: [{ toolResults: [] }],
      messages: step1Messages,
      stepNumber: 1,
    });
    expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();

    // Step 2 now hits the compaction threshold while hot on DeepSeek 1017.
    state.lastStepInputTokens = MAX_TOKENS_PAID;
    const step1Assistant: ModelMessage = {
      role: "assistant",
      content: "DeepSeek step 1",
    };
    await stream.prepareStep({
      steps: [{ toolResults: [] }, { toolResults: [] }],
      messages: [...step1Messages, step1Assistant],
      stepNumber: 2,
    });

    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    expect(
      mockCompactModelMessagesInRun.mock.calls[0][0].cacheAlignedPrefix,
    ).toMatchObject({
      systemPrompt: "ABLIT_SYSTEM_PROMPT",
      messages: [...step1Messages, step1Assistant],
      tools,
      providerOptions: {
        openrouter: {
          user: "user-ablit",
          session_id: "sess-ablit-1",
        },
      },
    });
  });
});

describe("cache-aligned rolling compaction prefix PDF annotation reuse", () => {
  const parsed = (hash: string | undefined, name: string) => ({
    type: "file",
    file: {
      ...(hash !== undefined && { hash }),
      name,
      content: [{ type: "text", text: `PARSED_${name}` }],
    },
  });
  const citation = {
    type: "url_citation",
    url_citation: { url: "https://example.test", title: "cited" },
  };
  const pdfPart = (filename: string) => ({
    type: "file" as const,
    mediaType: "application/pdf",
    filename,
    data: `data:application/pdf;base64,${Buffer.from(filename).toString("base64")}`,
  });

  beforeEach(() => {
    mockLimitModelImageToolResults.mockImplementation((messages) => ({
      messages,
      totalImageCount: 0,
      elidedImageCount: 0,
    }));
    mockHistoryFlag.mockResolvedValue(false);
    mockAppendAssistantDelta.mockReturnValue({ detected: false });
    mockStreamText.mockImplementation((options) => options);
    mockGetProviderPromptPressure.mockReturnValue(null);
    mockCompactModelMessagesInRun.mockReset();
    mockCompactModelMessagesInRun.mockResolvedValue({
      summaryMessage: uiMessage(
        "sum-pdf",
        "<context_summary>\nOK\n</context_summary>",
      ),
      summaryText: "OK",
      summarizationUsage: { inputTokens: 100, outputTokens: 20 },
    });
  });

  const createPdfStream = async (pdfs = ["a.pdf", "b.pdf"]) => {
    // The shared conversion mock keeps text only; supply the PDF-bearing turn.
    jest.requireMock("ai").convertToModelMessages.mockResolvedValueOnce([
      {
        role: "user",
        content: [
          { type: "text", text: "Review the attached reports" },
          ...pdfs.map(pdfPart),
        ],
      },
    ] satisfies ModelMessage[]);
    const state = initAgentStreamState(
      [uiMessage("u-pdf", "Review the attached reports")],
      { usedTokens: 1_000, maxTokens: MAX_TOKENS_PAID },
    );
    const stream = (await createAgentStream(
      "model-deepseek-v4.1-flash-1214-pro",
      createTestStreamContext({
        mode: "agent",
        currentSystemPrompt: "BASE_SYSTEM_PROMPT",
        usageTracker: {
          setAuthoritativeModelCostForStep: jest.fn(),
          computeCostDollars: () => 0,
        },
        summarizationTracker: {
          hasSummarized: false,
          summarizationCount: 0,
          recordSummarization: jest.fn(),
          recordSummarizationUsage: jest.fn(),
        },
      }) as any,
      state,
    )) as any;
    return { state, stream };
  };
  const finishStep = (stream: any, annotations?: unknown[]) =>
    stream.onStepFinish({
      content: [],
      response: { modelId: "deepseek/deepseek-v4.1-flash-1017", messages: [] },
      providerMetadata: annotations ? { openrouter: { annotations } } : {},
      toolCalls: [],
      toolResults: [],
      text: "",
      finishReason: "tool-calls",
    });
  const prefixMessages = (): ModelMessage[] =>
    mockCompactModelMessagesInRun.mock.calls[0][0].cacheAlignedPrefix.messages;
  const annotationsOf = (message: ModelMessage | undefined) =>
    (message?.providerOptions?.openrouter as { annotations?: unknown[] })
      ?.annotations;

  it("attaches the first PDF turn's own parsed files to its response without changing the sent prefix", async () => {
    const { state, stream } = await createPdfStream();
    const initialMessages: ModelMessage[] = structuredClone(stream.messages);
    const assistant: ModelMessage = {
      role: "assistant",
      content: "Reading both reports",
    };
    const a = parsed("hash-a", "a.pdf");
    const b = parsed("hash-b", "b.pdf");
    await finishStep(stream, [a, citation, b]);
    state.lastStepInputTokens = MAX_TOKENS_PAID;

    await stream.prepareStep({
      steps: [{ toolResults: [] }],
      messages: [...stream.messages, assistant],
      stepNumber: 1,
    });

    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    const messages = prefixMessages();
    // The cached request bytes and its documents are unchanged.
    expect(messages.slice(0, initialMessages.length)).toEqual(initialMessages);
    expect(
      JSON.stringify(messages.slice(0, initialMessages.length)),
    ).not.toContain("PARSED_");
    expect(messages[initialMessages.length]).toEqual({
      ...assistant,
      providerOptions: { openrouter: { annotations: [a, b] } },
    });
    // History objects are copied, never annotated in place.
    expect(assistant).toEqual({
      role: "assistant",
      content: "Reading both reports",
    });
  });

  it.each<[string, string[], unknown[]]>([
    [
      "a parsed file without a name",
      ["a.pdf"],
      [{ type: "file", file: { hash: "hash-a" } }],
    ],
    ["a parsed file without identity", ["a.pdf"], [parsed(undefined, "a.pdf")]],
    [
      "more parsed files than the request sent",
      ["a.pdf"],
      [parsed("hash-a", "a.pdf"), parsed("hash-b", "b.pdf")],
    ],
    ["no PDF in the request", [], [parsed("hash-a", "a.pdf")]],
    ["only non-file annotations", ["a.pdf"], [citation]],
  ])(
    "keeps the documents for reparsing when the response has %s",
    async (_case, pdfs, annotations) => {
      const { state, stream } = await createPdfStream(pdfs);
      await finishStep(stream, annotations);
      state.lastStepInputTokens = MAX_TOKENS_PAID;

      await stream.prepareStep({
        steps: [{ toolResults: [] }],
        messages: [...stream.messages, { role: "assistant", content: "Read" }],
        stepNumber: 1,
      });

      expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
      const messages = prefixMessages();
      expect(messages.some((message) => annotationsOf(message))).toBe(false);
      expect(
        JSON.stringify(messages).split('"mediaType":"application/pdf"').length -
          1,
      ).toBe(pdfs.length);
    },
  );

  it.each<[string, (a: unknown) => unknown[] | undefined]>([
    ["returned none", () => undefined],
    ["repeated the parsed file already sent", (a) => [a]],
  ])(
    "attaches nothing new when the just-completed response %s",
    async (_case, laterAnnotations) => {
      const { state, stream } = await createPdfStream(["a.pdf"]);
      const a = parsed("hash-a", "a.pdf");
      const first: ModelMessage = { role: "assistant", content: "Step 0" };
      const second: ModelMessage = { role: "assistant", content: "Step 1" };
      await finishStep(stream, [a]);
      // Below the threshold: the ordinary request carries the earlier batch.
      state.lastStepInputTokens = 100;
      const sent = await stream.prepareStep({
        steps: [{ toolResults: [] }],
        messages: [...stream.messages, first],
        stepNumber: 1,
      });
      expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();
      expect(annotationsOf(sent.messages.at(-1))).toEqual([a]);

      await finishStep(stream, laterAnnotations(a));
      state.lastStepInputTokens = MAX_TOKENS_PAID;
      await stream.prepareStep({
        steps: [{ toolResults: [] }, { toolResults: [] }],
        messages: [...stream.messages, first, second],
        stepNumber: 2,
      });

      expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
      const messages = prefixMessages();
      expect(messages.at(-1)).toEqual(second);
      expect(JSON.stringify(messages).split("PARSED_a.pdf").length - 1).toBe(1);
    },
  );
});

describe("prepared rolling compaction", () => {
  const DS = "model-deepseek-v4.1-flash-1214-pro";
  const summaryUsage = { inputTokens: 452_000, outputTokens: 900 };
  const toolTurn = (id: string, output: string): ModelMessage[] => [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: id,
          toolName: "run_terminal_cmd",
          input: { command: `scan ${id}` },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: id,
          toolName: "run_terminal_cmd",
          output: { type: "text", value: output },
        },
      ],
    },
  ];
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const OLD_OUTPUT = "evidence ".repeat(20_000);
  const count = (value: unknown, needle: string) =>
    JSON.stringify(value).split(needle).length - 1;

  beforeEach(() => {
    jest.clearAllMocks();
    mockStreamText.mockImplementation((options) => options);
    mockGetProviderPromptPressure.mockReturnValue(null);
    mockHistoryFlag.mockResolvedValue(false);
    mockBuildProviderOptions.mockReturnValue({
      openrouter: { user: "user", session_id: "sess" },
    });
    mockLimitModelImageToolResults.mockImplementation(
      (messages: ModelMessage[]) => ({
        messages,
        totalImageCount: 0,
        elidedImageCount: 0,
      }),
    );
    mockPruneToolOutputs.mockImplementation((messages) => ({
      messages,
      prunedCount: 0,
    }));
    mockAppendAssistantDelta.mockReturnValue({ detected: false });
    mockGetPreparedPromptVariant.mockReset().mockResolvedValue(undefined);
    mockIsPreparedCompactionEnabled.mockResolvedValue(true);
    mockReservePreparedCompactionOpportunity.mockResolvedValue(true);
  });
  afterEach(() => {
    mockCompactModelMessagesInRun.mockReset();
    mockGeneratePreparedRollingSummary.mockReset();
    jest.restoreAllMocks();
    mockBuildProviderOptions.mockReturnValue({});
  });

  /** Drives provider steps: usage for the previous request, then the next boundary. */
  const setup = async (overrides: Record<string, unknown> = {}) => {
    const { SummarizationTracker } = jest.requireActual(
      "@/lib/api/chat-stream-helpers",
    );
    const { UsageTracker } = jest.requireActual("@/lib/usage-tracker");
    const tracker = new SummarizationTracker();
    const usageTracker = new UsageTracker();
    jest.spyOn(tracker, "recordSummarization");
    jest.spyOn(tracker, "recordSummarizationUsage");
    jest.spyOn(usageTracker, "accumulateStep");
    const background: Promise<void>[] = [];
    const abortController = new AbortController();
    const transcriptWrite = jest.fn(async () => undefined);
    const context = createTestStreamContext({
      trackedProvider: {
        languageModel: (name: string) => ({
          modelId: name === DS ? DEEPSEEK_1214_SLUG : name,
        }),
      },
      summarizationTracker: tracker,
      usageTracker,
      abortController,
      registerBackgroundWork: (work: Promise<void>) => background.push(work),
      ensureSandbox: jest.fn(async () => ({
        commands: { run: jest.fn(async () => ({ exitCode: 0 })) },
        files: { write: transcriptWrite },
      })),
      ...overrides,
    }) as any;
    const state = initAgentStreamState(
      [uiMessage("u1", "Audit api.example.test")],
      { usedTokens: 1_000, maxTokens: 500_000 },
    );
    const start = async () =>
      (await createAgentStream(DS, context, state)) as any;
    const stream = await start();
    let raw: ModelMessage[] = [...stream.messages];
    let steps: Array<{ toolResults: unknown[] }> = [];
    const finish = (target: any, usage: { input: number; cacheRead: number }) =>
      target.onStepFinish({
        usage: {
          inputTokens: usage.input,
          outputTokens: 10,
          inputTokenDetails: { cacheReadTokens: usage.cacheRead },
        },
        response: { modelId: DEEPSEEK_1214_SLUG, messages: [] },
        toolCalls: [],
        toolResults: [],
      });
    const step = async (
      target: any,
      turn: ModelMessage[],
      usage?: { input: number; cacheRead: number },
      { replaceHistory = false } = {},
    ) => {
      if (usage) await finish(target, usage);
      raw = replaceHistory ? turn : [...raw, ...turn];
      const toolResults = turn
        .filter((message) => message.role === "tool")
        .flatMap((message) => message.content as unknown[]);
      steps = [...steps, { toolResults }];
      return target.prepareStep({
        steps,
        messages: raw,
        stepNumber: steps.length,
      });
    };
    return {
      tracker,
      usageTracker,
      background,
      transcriptWrite,
      abortController,
      history: () => raw,
      state,
      stream,
      start,
      step,
    };
  };
  const warm = (input: number) => ({ input, cacheRead: input - 10_000 });
  const foregroundCompaction = (usage = { inputTokens: 1, outputTokens: 1 }) =>
    mockCompactModelMessagesInRun.mockResolvedValueOnce({
      summaryMessage: uiMessage("s", "<context_summary>FG</context_summary>"),
      summaryText: "FG",
      summarizationUsage: usage,
      userMessageContextTokens: 0,
    });

  it("uses the pruned paid Agent request for the 480K check but keeps full history for real compaction", async () => {
    const run = await setup();
    mockPruneModelMessages.mockImplementation(
      jest.requireActual("@/lib/chat/compaction/prune-tool-outputs")
        .pruneModelMessages,
    );
    try {
      const turns = [
        ...Array.from({ length: 6 }, (_, n) =>
          toolTurn(`old-${n}`, `OLD_SCAN_${n}` + " ordinary".repeat(90_000)),
        ).flat(),
        ...toolTurn("recent", "RECENT_SCAN" + " ordinary".repeat(30_000)),
      ];
      const ordinary = await run.step(run.stream, turns, warm(180_000));
      expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();
      expect(mockGeneratePreparedRollingSummary).not.toHaveBeenCalled();
      const sent = JSON.stringify(ordinary.messages);
      expect(sent).toContain("RECENT_SCAN");
      expect(sent).toContain("[Terminal: ran 'scan old-0'");
      expect(sent).not.toContain("OLD_SCAN_0");
      expect(mockPruneModelMessages).toHaveBeenCalledTimes(1);

      // New protected input can still demand a summary even if the preceding
      // provider usage was low. The summarizer retains the unpruned source.
      foregroundCompaction();
      const compacted = await run.step(
        run.stream,
        toolTurn("fresh", " ordinary".repeat(481_000)),
        warm(180_000),
      );
      expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
      expect(
        mockCompactModelMessagesInRun.mock.calls[0][0].modelMessages,
      ).toEqual(run.history());
      // An ordinary demand with no preparation may use the foreground arm.
      expect(
        mockCompactModelMessagesInRun.mock.calls[0][0]
          .foregroundPromptExperiment,
      ).toBe(true);
      expect(JSON.stringify(compacted.messages)).toContain(
        "<context_summary>FG",
      );
      expect(run.tracker.recordSummarization).toHaveBeenCalledTimes(1);
    } finally {
      mockPruneModelMessages.mockReset();
    }
  });

  it("reports an immediate provider timeout but still retries Flash and bills only the foreground summary", async () => {
    mockGetPreparedPromptVariant.mockResolvedValue("concise");
    const run = await setup();
    mockGeneratePreparedRollingSummary.mockRejectedValueOnce(
      new DOMException("deadline", "TimeoutError"),
    );
    await run.step(run.stream, toolTurn("old", OLD_OUTPUT));
    await run.step(run.stream, toolTurn("eligible", "A"), warm(450_000));
    foregroundCompaction();
    await run.step(run.stream, toolTurn("demand", "B"), warm(490_000));
    await Promise.all(run.background);
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    // Recovery after a prepared attempt keeps the default instruction.
    expect(
      mockCompactModelMessagesInRun.mock.calls[0][0].foregroundPromptExperiment,
    ).toBe(false);
    expect(mockReportPreparedCompaction).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failed",
        promptVariant: "concise",
        timeoutSource: "provider",
        required: true,
      }),
    );
    expect(
      run.usageTracker.measurementProperties(DS).usage_summary_records,
    ).toBe(1);
  });

  it.each(["control", "concise"] as const)(
    "sends and exposes the assigned %s checkpoint instruction once for an actual preparation",
    async (promptVariant) => {
      mockGetPreparedPromptVariant.mockResolvedValue(promptVariant);
      mockGeneratePreparedRollingSummary.mockResolvedValueOnce({
        text: "PREPARED",
        usage: summaryUsage,
      });
      const run = await setup();
      await run.step(run.stream, toolTurn("old", OLD_OUTPUT));
      await run.step(run.stream, toolTurn("eligible", "A"), warm(450_000));
      expect(mockGetPreparedPromptVariant).toHaveBeenCalledWith("user", "pro");
      expect(mockGeneratePreparedRollingSummary).toHaveBeenCalledWith(
        expect.objectContaining({ promptVariant }),
      );
      const [[, runId]] = mockReportPreparedCompactionStart.mock.calls;
      expect(mockReportPreparedCompactionStart.mock.calls).toEqual([
        ["user", runId, promptVariant],
      ]);
      expect(mockExposePreparedPrompt.mock.calls).toEqual([
        ["user", promptVariant, runId],
      ]);
      await run.step(run.stream, toolTurn("more", "B"), warm(460_000));
      await run.step(run.stream, toolTurn("demand", "C"), warm(490_000));
      await Promise.all(run.background);
      expect(mockExposePreparedPrompt).toHaveBeenCalledTimes(1);
      expect(mockReportPreparedCompaction.mock.calls).toEqual([
        [
          expect.objectContaining({
            runId,
            promptVariant,
            outcome: "adopted",
          }),
        ],
      ]);
    },
  );

  it.each(["unassigned", "unavailable"])(
    "keeps the existing instruction without a prompt exposure when assignment is %s",
    async (state) => {
      if (state === "unavailable") {
        mockGetPreparedPromptVariant.mockRejectedValueOnce(
          new Error("synthetic flag outage"),
        );
      }
      mockGeneratePreparedRollingSummary.mockResolvedValueOnce({
        text: "PREPARED",
        usage: summaryUsage,
      });
      const run = await setup();
      await run.step(run.stream, toolTurn("old", OLD_OUTPUT));
      await run.step(run.stream, toolTurn("eligible", "A"), warm(450_000));
      expect(mockGeneratePreparedRollingSummary).toHaveBeenCalledTimes(1);
      expect(
        mockGeneratePreparedRollingSummary.mock.calls[0][0],
      ).not.toHaveProperty("promptVariant");
      expect(mockReportPreparedCompactionStart).toHaveBeenCalledTimes(1);
      expect(mockExposePreparedPrompt).not.toHaveBeenCalled();
      await run.step(run.stream, toolTurn("demand", "B"), warm(490_000));
      await Promise.all(run.background);
      expect(mockReportPreparedCompaction).toHaveBeenCalledTimes(1);
      expect(mockReportPreparedCompaction.mock.calls[0][0]).toMatchObject({
        outcome: "adopted",
      });
      expect(mockReportPreparedCompaction.mock.calls[0][0]).not.toHaveProperty(
        "promptVariant",
      );
    },
  );

  it("does not start or expose a generation if stopped while awaiting the prompt", async () => {
    const prompt = deferred<string>();
    const lookingUp = deferred<void>();
    mockGetPreparedPromptVariant.mockImplementationOnce(() => {
      lookingUp.resolve();
      return prompt.promise;
    });
    const run = await setup();
    await run.step(run.stream, toolTurn("old", OLD_OUTPUT));
    const stepping = run.step(
      run.stream,
      toolTurn("eligible", "A"),
      warm(450_000),
    );
    await Promise.race([lookingUp.promise, stepping]);
    expect(mockGetPreparedPromptVariant).toHaveBeenCalledTimes(1);
    run.abortController.abort();
    prompt.resolve("concise");
    await stepping;
    await run.stream.onAbort({ steps: [] });
    await Promise.all(run.background);
    expect(mockGeneratePreparedRollingSummary).not.toHaveBeenCalled();
    expect(mockReportPreparedCompactionStart).not.toHaveBeenCalled();
    expect(mockExposePreparedPrompt).not.toHaveBeenCalled();
    expect(mockReportPreparedCompaction).not.toHaveBeenCalled();
  });

  it.each([
    ["deepseek/deepseek-v4.1-flash-20261214", "InferenceNet"],
    [DEEPSEEK_1017_SLUG, undefined],
  ])(
    "uses only the preceding warm primary Flash response for cache affinity (%s)",
    async (modelId, expected) => {
      const run = await setup();
      mockGeneratePreparedRollingSummary.mockResolvedValueOnce({
        text: "summary",
        usage: summaryUsage,
      });
      await run.stream.onStepFinish({
        usage: {
          inputTokens: 450_000,
          outputTokens: 10,
          inputTokenDetails: { cacheReadTokens: 440_000 },
        },
        response: { modelId, messages: [] },
        providerMetadata: { openrouter: { provider: "InferenceNet" } },
        toolCalls: [],
        toolResults: [],
      });
      await run.step(run.stream, toolTurn("warm", OLD_OUTPUT));
      expect(mockGeneratePreparedRollingSummary).toHaveBeenCalledTimes(1);
      expect(
        mockGeneratePreparedRollingSummary.mock.calls[0][0].warmProvider,
      ).toBe(expected);
      run.abortController.abort();
      await Promise.all(run.background);
    },
  );

  it("adopts a prepared checkpoint at demand and appends new tool tails exactly once", async () => {
    const run = await setup();
    const pending = deferred<{ text: string; usage: typeof summaryUsage }>();
    mockGeneratePreparedRollingSummary.mockReturnValue(pending.promise);

    await run.step(run.stream, toolTurn("old", `OLD ${OLD_OUTPUT}`));
    // Below the window: nothing is prepared or exposed.
    await run.step(run.stream, toolTurn("a", "A_RESULT"), warm(430_000));
    expect(mockIsPreparedCompactionEnabled).not.toHaveBeenCalled();
    const launched = await run.step(
      run.stream,
      toolTurn("b", "NEW_B_RESULT"),
      warm(450_000),
    );
    expect(mockGeneratePreparedRollingSummary).toHaveBeenCalledTimes(1);
    const [{ prefix, hasExistingSummary }] =
      mockGeneratePreparedRollingSummary.mock.calls[0];
    expect(hasExistingSummary).toBe(false);
    expect(prefix.messages.slice(-2)).toEqual(toolTurn("b", "NEW_B_RESULT"));
    expect(prefix.providerOptions).toEqual({
      openrouter: { user: "user", session_id: "sess" },
    });
    // The ordinary request is unchanged and nothing user-visible happened.
    expect(JSON.stringify(launched.messages)).toContain(OLD_OUTPUT);
    expect(mockReportPreparedCompactionStart).toHaveBeenCalledWith(
      "user",
      expect.any(String),
      undefined,
    );
    expect(run.tracker.recordSummarization).not.toHaveBeenCalled();

    // Further in-window steps never start a second request.
    await run.step(run.stream, toolTurn("c", "NEW_C_RESULT"), warm(465_000));
    pending.resolve({ text: "PREPARED SUMMARY", usage: summaryUsage });
    await pending.promise;
    // Completion alone has no checkpoint, UI or transcript effect.
    expect(run.transcriptWrite).not.toHaveBeenCalled();
    const demanded = await run.step(
      run.stream,
      toolTurn("d", "NEW_D_RESULT"),
      warm(490_000),
    );
    expect(mockGeneratePreparedRollingSummary).toHaveBeenCalledTimes(1);
    expect(mockCompactModelMessagesInRun).not.toHaveBeenCalled();
    expect(run.transcriptWrite).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(demanded.messages)).toContain("Transcript location:");

    const next = await run.step(
      run.stream,
      toolTurn("e", "NEW_E_RESULT"),
      warm(60_000),
    );
    for (const request of [demanded, next]) {
      expect(count(request.messages, "PREPARED SUMMARY")).toBe(1);
      expect(JSON.stringify(request.messages)).not.toContain(OLD_OUTPUT);
      // Work after the covered boundary appears verbatim exactly once.
      for (const marker of ["NEW_C_RESULT", "NEW_D_RESULT"])
        expect(count(request.messages, marker)).toBe(1);
    }
    expect(count(next.messages, "NEW_E_RESULT")).toBe(1);
    expect(run.tracker.recordSummarization).toHaveBeenCalledTimes(1);
    expect(run.tracker.recordSummarization).toHaveBeenCalledWith(
      expect.any(Number),
      summaryUsage,
      run.usageTracker,
    );
    expect(
      run.usageTracker.measurementProperties(DS).usage_summary_records,
    ).toBe(1);
    expect(run.usageTracker.summarizationInputTokens).toBe(
      summaryUsage.inputTokens,
    );
    await Promise.all(run.background);
    expect(mockReportPreparedCompaction).toHaveBeenCalledTimes(1);
    expect(mockReportPreparedCompaction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user",
        outcome: "adopted",
        required: true,
        blockingMs: expect.any(Number),
        usage: summaryUsage,
      }),
    );
  });

  it("falls back to ordinary compaction without spending a slot when disabled", async () => {
    mockIsPreparedCompactionEnabled.mockResolvedValue(false);
    const foregroundUsage = { inputTokens: 470_000, outputTokens: 800 };
    foregroundCompaction(foregroundUsage);
    const run = await setup();
    await run.step(run.stream, toolTurn("old", `OLD ${OLD_OUTPUT}`));
    await run.step(run.stream, toolTurn("a", "A"), warm(450_000));
    expect(mockIsPreparedCompactionEnabled).toHaveBeenCalledWith("user", "pro");
    expect(mockReservePreparedCompactionOpportunity).not.toHaveBeenCalled();
    expect(mockReportPreparedCompactionStart).not.toHaveBeenCalled();
    await run.step(run.stream, toolTurn("b", "B"), warm(490_000));
    expect(mockGeneratePreparedRollingSummary).not.toHaveBeenCalled();
    expect(mockGetPreparedPromptVariant).not.toHaveBeenCalled();
    expect(mockExposePreparedPrompt).not.toHaveBeenCalled();
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    expect(run.tracker.recordSummarization).toHaveBeenCalledWith(
      expect.any(Number),
      foregroundUsage,
      run.usageTracker,
    );
    await Promise.all(run.background);
    expect(mockReportPreparedCompaction).not.toHaveBeenCalled();
    expect(
      run.usageTracker.measurementProperties(DS).usage_summary_records,
    ).toBe(1);
  });

  it.each([
    ["stale boundary", "stale"],
    ["failed preparation", "failed"],
  ] as const)(
    "falls back to the foreground once after a %s and keeps its usage out of user usage",
    async (_label, outcome) => {
      const discardedUsage = { inputTokens: 451_000, outputTokens: 40 };
      mockGeneratePreparedRollingSummary.mockImplementation(
        async ({ onDiscardedUsage }: any) => {
          if (outcome === "failed") {
            onDiscardedUsage(discardedUsage);
            throw new Error("missing_sections");
          }
          return { text: "PREPARED SUMMARY", usage: discardedUsage };
        },
      );
      foregroundCompaction();
      const run = await setup();
      await run.step(run.stream, toolTurn("old", `OLD ${OLD_OUTPUT}`));
      await run.step(run.stream, toolTurn("a", "A"), warm(450_000));
      // A failed cycle is never relaunched on later in-window steps.
      await run.step(run.stream, toolTurn("b", "B"), warm(455_000));
      await run.step(
        run.stream,
        outcome === "stale"
          ? // An earlier message changed, so the longer live history no
            // longer begins with the covered boundary.
            [
              { role: "user", content: `rewritten ${OLD_OUTPUT}` },
              ...run.history().slice(1),
              ...toolTurn("c", "C"),
            ]
          : toolTurn("c", "C"),
        warm(490_000),
        { replaceHistory: outcome === "stale" },
      );
      expect(mockGeneratePreparedRollingSummary).toHaveBeenCalledTimes(1);
      expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
      expect(
        run.usageTracker.measurementProperties(DS).usage_summary_records,
      ).toBe(1);
      expect(run.usageTracker.summarizationInputTokens).toBe(1);
      expect(run.tracker.recordSummarization).not.toHaveBeenCalledWith(
        expect.anything(),
        discardedUsage,
        expect.anything(),
      );
      await Promise.all(run.background);
      expect(mockReportPreparedCompaction).toHaveBeenCalledTimes(1);
      expect(mockReportPreparedCompaction).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome,
          required: true,
          usage: discardedUsage,
        }),
      );
    },
  );

  it("aborts and drains on Stop, reporting late usage only on the preparation receipt", async () => {
    const lateUsage = { inputTokens: 448_000, outputTokens: 300 };
    let signal!: AbortSignal;
    mockGeneratePreparedRollingSummary.mockImplementation(
      ({ abortSignal, onDiscardedUsage }: any) =>
        new Promise((_resolve, reject) => {
          signal = abortSignal;
          abortSignal.addEventListener("abort", () => {
            onDiscardedUsage(lateUsage);
            reject(new Error("aborted"));
          });
        }),
    );
    const run = await setup();
    await run.step(run.stream, toolTurn("old", `OLD ${OLD_OUTPUT}`));
    await run.step(run.stream, toolTurn("a", "A"), warm(450_000));
    run.abortController.abort();
    await run.stream.onAbort({ steps: [] });
    expect(signal.aborted).toBe(true);
    await Promise.all(run.background);
    expect(mockReportPreparedCompaction).toHaveBeenCalledTimes(1);
    expect(mockReportPreparedCompaction).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "cancelled",
        required: false,
        blockingMs: 0,
        usage: lateUsage,
      }),
    );
    expect(run.tracker.recordSummarizationUsage).not.toHaveBeenCalled();
    expect(run.tracker.recordSummarization).not.toHaveBeenCalled();
    expect(run.usageTracker.accumulateStep).toHaveBeenCalledTimes(1);
    expect(
      run.usageTracker.measurementProperties(DS).usage_summary_records,
    ).toBe(0);
  });

  it("keeps a completed but unused summary off the user ledger on a normal finish", async () => {
    mockGeneratePreparedRollingSummary.mockResolvedValueOnce({
      text: "unused",
      usage: summaryUsage,
    });
    const run = await setup();
    await run.step(run.stream, toolTurn("old", OLD_OUTPUT));
    await run.step(run.stream, toolTurn("a", "A"), warm(450_000));
    const before = run.usageTracker.computeCostDollars(DS);
    await run.stream.onFinish({
      steps: [],
      finishReason: "stop",
      text: "Done",
      usage: {},
      totalUsage: {},
    });
    await Promise.all(run.background);
    expect(mockReportPreparedCompaction).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "unused",
        required: false,
        blockingMs: 0,
        usage: summaryUsage,
      }),
    );
    expect(run.usageTracker.computeCostDollars(DS)).toBe(before);
    expect(
      run.usageTracker.measurementProperties(DS).usage_summary_records,
    ).toBe(0);
    expect(run.transcriptWrite).not.toHaveBeenCalled();
  });

  it("denies a new same-user run after an unused opportunity and compacts at ordinary demand", async () => {
    mockGeneratePreparedRollingSummary.mockResolvedValueOnce({
      text: "unused",
      usage: summaryUsage,
    });
    const first = await setup();
    await first.step(first.stream, toolTurn("old", OLD_OUTPUT));
    await first.step(first.stream, toolTurn("a", "A"), warm(450_000));
    await first.stream.onFinish({
      steps: [],
      finishReason: "stop",
      text: "Done",
      usage: {},
      totalUsage: {},
    });
    await Promise.all(first.background);
    expect(mockReportPreparedCompaction).toHaveBeenCalledTimes(1);
    expect(mockReportPreparedCompaction).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "unused" }),
    );

    mockReservePreparedCompactionOpportunity.mockResolvedValueOnce(false);
    const foregroundUsage = { inputTokens: 470_000, outputTokens: 800 };
    foregroundCompaction(foregroundUsage);
    const second = await setup();
    await second.step(second.stream, toolTurn("old", `OLD ${OLD_OUTPUT}`));
    await second.step(second.stream, toolTurn("b", "B"), warm(450_000));
    // A denied cycle is not re-admitted on later in-window steps.
    await second.step(second.stream, toolTurn("c", "C"), warm(455_000));
    expect(mockGeneratePreparedRollingSummary).toHaveBeenCalledTimes(1);
    expect(mockReportPreparedCompactionStart).toHaveBeenCalledTimes(1);
    expect(
      mockReservePreparedCompactionOpportunity.mock.calls.map(
        ([userId]) => userId,
      ),
    ).toEqual(["user", "user"]);
    expect(second.state.preparedCompaction).toBeUndefined();

    const demanded = await second.step(
      second.stream,
      toolTurn("d", "D"),
      warm(490_000),
    );
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    expect(second.tracker.recordSummarization).toHaveBeenCalledWith(
      expect.any(Number),
      foregroundUsage,
      second.usageTracker,
    );
    expect(JSON.stringify(demanded.messages)).not.toContain(OLD_OUTPUT);
    await second.stream.onFinish({
      steps: [],
      finishReason: "stop",
      text: "Done",
      usage: {},
      totalUsage: {},
    });
    await Promise.all(second.background);
    // The denied request has no receipt of its own.
    expect(mockReportPreparedCompaction).toHaveBeenCalledTimes(1);
  });

  it("exposes and reports nothing for a denied daily opportunity", async () => {
    mockReservePreparedCompactionOpportunity.mockResolvedValueOnce(false);
    foregroundCompaction();
    const run = await setup();
    await run.step(run.stream, toolTurn("old", `OLD ${OLD_OUTPUT}`));
    await run.step(run.stream, toolTurn("a", "A"), warm(450_000));
    expect(mockReservePreparedCompactionOpportunity).toHaveBeenCalledTimes(1);
    expect(mockReportPreparedCompactionStart).not.toHaveBeenCalled();
    await run.step(run.stream, toolTurn("b", "B"), warm(490_000));
    expect(mockCompactModelMessagesInRun).toHaveBeenCalledTimes(1);
    await Promise.all(run.background);
    expect(mockReportPreparedCompaction).not.toHaveBeenCalled();
  });

  it("starts and exposes nothing when Stop arrives during admission", async () => {
    const admission = deferred<boolean>();
    const reserving = deferred<void>();
    mockReservePreparedCompactionOpportunity.mockImplementationOnce(() => {
      reserving.resolve();
      return admission.promise;
    });
    const run = await setup();
    await run.step(run.stream, toolTurn("old", `OLD ${OLD_OUTPUT}`));
    const stepping = run.step(run.stream, toolTurn("a", "A"), warm(450_000));
    // Fails fast rather than timing out if the step never reserves.
    await Promise.race([reserving.promise, stepping]);
    expect(mockReservePreparedCompactionOpportunity).toHaveBeenCalledTimes(1);
    run.abortController.abort();
    const [userId, signal] =
      mockReservePreparedCompactionOpportunity.mock.calls[0];
    expect(userId).toBe("user");
    expect(signal.aborted).toBe(true);
    admission.resolve(true);
    await stepping;
    expect(mockGeneratePreparedRollingSummary).not.toHaveBeenCalled();
    expect(mockReportPreparedCompactionStart).not.toHaveBeenCalled();
    expect(mockGetPreparedPromptVariant).not.toHaveBeenCalled();
    expect(run.state.preparedCompaction).toBeUndefined();
    await run.stream.onAbort({ steps: [] });
    await Promise.all(run.background);
    expect(mockReportPreparedCompaction).not.toHaveBeenCalled();
  });

  it("cancels on a replacement stream and never relaunches the same cycle", async () => {
    mockGeneratePreparedRollingSummary.mockImplementation(
      ({ abortSignal }) =>
        new Promise((_, reject) =>
          abortSignal.addEventListener(
            "abort",
            () => reject(abortSignal.reason),
            { once: true },
          ),
        ),
    );
    const run = await setup();
    await run.step(run.stream, toolTurn("old", `OLD ${OLD_OUTPUT}`));
    await run.step(run.stream, toolTurn("a", "A"), warm(450_000));
    expect(mockGeneratePreparedRollingSummary).toHaveBeenCalledTimes(1);
    const replacement = await run.start();
    await run.step(replacement, toolTurn("b", "B"));
    await run.step(replacement, toolTurn("c", "C"), warm(455_000));
    expect(mockGeneratePreparedRollingSummary).toHaveBeenCalledTimes(1);
    const [{ abortSignal }] = mockGeneratePreparedRollingSummary.mock.calls[0];
    expect(abortSignal.aborted).toBe(true);
    expect(run.state.preparedCompaction).toBeUndefined();
    expect(mockIsPreparedCompactionEnabled).toHaveBeenCalledTimes(1);
  });

  it.each<
    [string, Record<string, unknown>, { input: number; cacheRead: number }]
  >([
    ["a cold prompt cache", {}, { input: 450_000, cacheRead: 300_000 }],
    ["the threshold already crossed", {}, warm(480_000)],
    ["free Agent", { subscription: "free" }, warm(450_000)],
    [
      "an explicit Max selection",
      { selectedModelOverride: "hackerai-max" },
      warm(450_000),
    ],
    ["Ask", { mode: "ask" }, warm(450_000)],
  ])("does not prepare with %s", async (_label, overrides, usage) => {
    const run = await setup(overrides);
    await run.step(run.stream, toolTurn("old", `OLD ${OLD_OUTPUT}`));
    await run.step(run.stream, toolTurn("a", "A"), usage);
    expect(mockIsPreparedCompactionEnabled).not.toHaveBeenCalled();
    expect(mockReportPreparedCompactionStart).not.toHaveBeenCalled();
    expect(mockGeneratePreparedRollingSummary).not.toHaveBeenCalled();
    expect(mockReservePreparedCompactionOpportunity).not.toHaveBeenCalled();
  });

  it("does not prepare at a text-only boundary or during a wrap-up", async () => {
    const run = await setup({
      limitWrapUp: { prepare: () => "Wrap up now." },
    });
    await run.step(run.stream, toolTurn("old", `OLD ${OLD_OUTPUT}`));
    await run.step(run.stream, toolTurn("a", "A"), warm(450_000));
    const plain = await setup();
    await plain.step(plain.stream, toolTurn("old", `OLD ${OLD_OUTPUT}`));
    await plain.step(
      plain.stream,
      [{ role: "assistant", content: "thinking" }],
      warm(450_000),
    );
    expect(mockIsPreparedCompactionEnabled).not.toHaveBeenCalled();
    expect(mockGeneratePreparedRollingSummary).not.toHaveBeenCalled();
    expect(mockReservePreparedCompactionOpportunity).not.toHaveBeenCalled();
  });
});
