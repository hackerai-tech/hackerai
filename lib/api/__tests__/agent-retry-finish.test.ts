/** @jest-environment node */
/**
 * The finish of an Agent recovery leg follows the rules of a normal finish:
 * what a stopped or empty leg saves, and when the run continues by itself.
 * The task cannot be booted here, so its own finish function is run as written.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { UIMessage } from "ai";
import {
  hasVisibleAssistantContent,
  shouldSkipAbortedMessageSave,
  shouldUseUpdateOnlyForAbortedSave,
} from "@/lib/chat/abort-persistence";
import { createAgentCancellationReporting } from "@/lib/analytics/agent-cancellation-reporting";
import { stripAgentLongHeartbeatParts } from "@/lib/chat/agent-long-heartbeat";
import {
  createAgentStopSignal,
  type AgentStopSignalSource,
} from "@/lib/chat/agent-stop-signal";
import { getAgentAutoContinueStopSource } from "@/lib/chat/stop-conditions";
import { summarizeIncompleteToolParts } from "@/lib/chat/tool-abort-utils";
import { writeAutoContinue } from "@/lib/utils/stream-writer-utils";

const file = path.resolve(__dirname, "../../../trigger/agent-long.ts");
const source = ts.createSourceFile(
  file,
  fs.readFileSync(file, "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const closures = ["offerAutoContinue", "finalizeRetryStream"];
const declarations: string[] = [];
const visit = (node: ts.Node) => {
  if (
    ts.isVariableDeclaration(node) &&
    closures.includes(node.name.getText(source))
  )
    declarations.push(`const ${node.getText(source)};`);
  ts.forEachChild(node, visit);
};
visit(source);
const code = ts.transpileModule(
  `${declarations.join("\n")} return { offerAutoContinue, finalizeRetryStream };`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

const text = { type: "text", text: "Found an open port." };
const runningTool = {
  type: "tool-run_terminal_cmd",
  toolCallId: "call",
  state: "input-available",
  input: {},
};
const checkpoint = { checkpointText: "CHECKPOINT" };

async function finish({
  parts = [text],
  aborted = false,
  cancelled = false,
  whileBilling,
  stoppedBy,
  normalFinish = false,
  files = [],
  state: stateOverrides = {},
  ...overrides
}: {
  parts?: unknown[];
  aborted?: boolean;
  cancelled?: boolean;
  whileBilling?: "trigger signal" | "cancel hook";
  stoppedBy?: Exclude<
    AgentStopSignalSource,
    "agent_run_spend_cap" | "budget_monitor" | "unattributed"
  >;
  /** Make the decision as the normal finish does, after its own save. */
  normalFinish?: boolean;
  files?: { fileId: string }[];
  state?: Record<string, unknown>;
  activeGoal?: object;
  isAutomaticContinuation?: boolean;
  budgetTerminal?: () => boolean;
  manualResumeFinishReason?: () => string | undefined;
}) {
  const state: Record<string, unknown> = {
    streamFinishReason: "stop",
    latestInRunCompaction: checkpoint,
    ...stateOverrides,
  };
  const order: string[] = [];
  const saves: Record<string, unknown>[] = [];
  const written: string[] = [];
  const checkpoints = jest.fn();
  const updateChat = jest.fn();
  const nothing = () => undefined;
  const signal = { aborted: cancelled };
  const stopSignal = createAgentStopSignal({
    onAbort: nothing,
    getStreamState: nothing,
  });
  if (stoppedBy) stopSignal.abort(stoppedBy);
  const cancellationReporting = createAgentCancellationReporting({
    posthog: null,
  } as never);
  const scope: Record<string, unknown> = {
    // What decides the save and the continuation.
    state,
    hasVisibleAssistantContent,
    shouldSkipAbortedMessageSave,
    shouldUseUpdateOnlyForAbortedSave,
    summarizeIncompleteToolParts,
    getAgentAutoContinueStopSource,
    writeAutoContinue,
    stripAgentLongHeartbeatParts,
    cancellationReporting,
    deductAccumulatedUsage: async () => {
      if (whileBilling === "trigger signal") signal.aborted = true;
      if (whileBilling === "cancel hook") cancellationReporting.begin();
    },
    isTerminalProviderStreamError: (value: typeof state) =>
      value.providerError != null || value.streamFinishReason === "error",
    triggerSignal: signal,
    userStopSignal: { signal },
    activeGoal: undefined,
    budgetTerminal: () => false,
    isAutomaticContinuation: false,
    manualResumeFinishReason: nothing,
    // What the finish produces.
    writer: {
      write: ({ type }: { type: string }) => {
        written.push(type);
        order.push(type);
      },
    },
    saveMessage: async (save: {
      message: UIMessage;
      onPersistedParts?: (parts: UIMessage["parts"]) => void;
    }) => {
      saves.push(save);
      order.push("save");
      save.onPersistedParts?.(save.message.parts);
    },
    persistLatestInRunCompactionAfterSave: checkpoints,
    updateChat,
    prepareForNewStream: updateChat,
    sendFileMetadataToStream: nothing,
    // The run around it.
    chatId: "chat",
    userId: "user",
    ctx: { run: { id: "run" } },
    mode: "agent",
    subscription: "pro",
    endpoint: "/api/agent-long",
    usageTracker: { cacheReadTokens: 0, cacheWriteTokens: 0 },
    preFallbackCacheRead: 0,
    preFallbackCacheWrite: 0,
    sandboxManager: {
      getSandboxInfo: nothing,
      getEffectivePreference: nothing,
    },
    summarizationTracker: {
      hasSummarized: false,
      processMessageForSave: (message: UIMessage) => message,
    },
    markExpiredApprovalTools: (message: UIMessage) => message,
    getFileAccumulator: () => ({ getAll: () => files }),
    getTodoManager: () => ({ mergeWith: () => [], getRunMetrics: nothing }),
    runReporting: { captureTerminal: nothing },
    runCompactionReporter: { flush: nothing },
    triggerLogger: { info: nothing },
    phLogger: { info: nothing, event: nothing },
    attachmentCounts: {},
    messagesForAccounting: [],
    baseTodos: [],
    titlePromise: undefined,
    stopSignal,
    providerRecoveryAttempts: 0,
    ctxMaxTokens: 200_000,
    goalFinalMessages: [],
    goalRunMessageIds: new Set(),
    retainGoalRunMessages: (messages: unknown) => messages,
    isTrustedBrowserHandoffReadFailure: () => false,
    ...Object.fromEntries(
      [
        "appendAgentFinishContinuationLimit",
        "appendProviderEmptyResponseFailure",
        "buildAgentStepLimitTelemetry",
        "captureAgentCompletionAnalytics",
        "captureToolCalls",
        "classifyAgentRetryFinalization",
        "drainBackgroundRunWork",
        "endLocalConnectionWatch",
        "getMaxTokensForSubscription",
        "getProviderRecoveryAnalytics",
        "getTriggerRunTelemetry",
        "hasCompletedAssistantText",
        "publishBudgetHandoff",
        "recordAgentLongChatMetadataUpdateFailure",
        "registerBackgroundRunWork",
        "resolveAgentAbortSource",
      ].map((name) => [name, nothing]),
    ),
    ...Object.fromEntries(
      [
        "abliteratedTelemetry",
        "agentPermissionMode",
        "budgetFinish",
        "budgetFinishAssignment",
        "chatLogger",
        "configuredModelId",
        "estimatedInputTokens",
        "expiredApprovalToolCallIds",
        "finishContinuationAttempted",
        "goalFinalMessageId",
        "handledToolFailureCount",
        "isAutoContinue",
        "isNewChat",
        "observeUsageMeasurement",
        "posthog",
        "retryUsedFallbackModel",
        "routingExperimentContext",
        "selectedModel",
        "selectedModelOverride",
      ].map((name) => [name, undefined]),
    ),
    ...overrides,
  };
  const { offerAutoContinue, finalizeRetryStream } = new Function(
    ...Object.keys(scope),
    code,
  )(...Object.values(scope));
  if (normalFinish) {
    offerAutoContinue("answer");
    return { state, order, saves, written, checkpoints, updateChat };
  }
  await finalizeRetryStream({
    retryMessages: [{ id: "retry", role: "assistant", parts }],
    retryAborted: aborted || stoppedBy !== undefined,
    retryMessageId: "retry",
    retryStartTime: 0,
    retryProviderErrors: { release: () => order.push("release") },
  });
  return { state, order, saves, written, checkpoints, updateChat };
}

describe("automatic continuation after a recovery leg", () => {
  it.each([
    ["the context limit", { streamFinishReason: "context-limit" }],
    ["the output limit", { streamFinishReason: "length" }],
    ["a tool call", { streamFinishReason: "tool-calls" }],
    [
      "a context overflow reported as an error",
      {
        streamFinishReason: "context-limit",
        stoppedDueToTokenExhaustion: true,
        providerError: new Error("prompt is too long"),
      },
    ],
  ])("continues once the work is saved after %s", async (_, state) => {
    const { order } = await finish({ state });
    expect(order.slice(-3)).toEqual([
      "message-metadata",
      "release",
      "data-auto-continue",
    ]);
    expect(order).toContain("save");
  });

  it.each([
    ["the work is done", {}],
    ["this run is already a continuation", { isAutomaticContinuation: true }],
    ["a goal decides what runs next", { activeGoal: {} }],
    ["the budget ended the run", { budgetTerminal: () => true }],
    ...(
      [
        ["time limit", "stoppedDueToElapsedTimeout"],
        ["budget", "stoppedDueToBudgetExhaustion"],
        ["spend cap", "stoppedDueToAgentRunSpendCap"],
      ] as const
    ).map(
      ([limit, flag]) =>
        [
          `the ${limit} was reached along with the context limit`,
          { state: { [flag]: true, stoppedDueToTokenExhaustion: true } },
        ] as const,
    ),
    ...(["trigger signal", "cancel hook"] as const).map(
      (whileBilling) =>
        [
          `the user cancels while usage is billed (${whileBilling})`,
          { whileBilling },
        ] as const,
    ),
    [
      "the computer was lost",
      { manualResumeFinishReason: () => "local-connection-lost" },
    ],
    [
      "the provider failed after a completed tool call",
      { state: { providerError: new Error("provider unavailable") } },
    ],
  ])("does not continue when %s", async (reason, options) => {
    const { written } = await finish({
      ...options,
      state: {
        streamFinishReason:
          reason === "the work is done" ? "stop" : "tool-calls",
        ...("state" in options ? options.state : {}),
      },
    });
    expect(written).not.toContain("data-auto-continue");
  });
});

describe.each([
  ["a normal run", true],
  ["a recovery leg", false],
])("when %s stops to wait for the user", (_, normalFinish) => {
  // The step that asked is complete, so each stop still reads "tool-calls".
  const state = { streamFinishReason: "tool-calls" };

  it.each(["approval_timeout", "wait_for_user_timeout"] as const)(
    "does not continue without them after %s",
    async (stoppedBy) => {
      const { written } = await finish({ normalFinish, stoppedBy, state });
      expect(written).not.toContain("data-auto-continue");
    },
  );

  it("continues when they replied but the wait failed", async () => {
    const { written } = await finish({
      normalFinish,
      stoppedBy: "wait_for_user",
      state,
    });
    expect(written).toContain("data-auto-continue");
  });
});

it("still continues a normal run after a context overflow", async () => {
  const { written } = await finish({
    normalFinish: true,
    state: {
      streamFinishReason: "context-limit",
      stoppedDueToTokenExhaustion: true,
      providerError: new Error("prompt is too long"),
    },
  });
  expect(written).toContain("data-auto-continue");
});

describe("what a stopped recovery leg saves", () => {
  it("only updates the saved answer when the user cancels, with no finish reason", async () => {
    const { saves, checkpoints, updateChat, written } = await finish({
      aborted: true,
      cancelled: true,
      state: { streamFinishReason: "tool-calls" },
    });
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ updateOnly: true });
    expect(saves[0].finishReason).toBeUndefined();
    expect(updateChat.mock.calls[0][0].finishReason).toBeUndefined();
    expect(written).not.toContain("data-auto-continue");
    // The answer may not exist, so nothing can point a checkpoint at it.
    expect(checkpoints).not.toHaveBeenCalled();
  });

  it.each([
    ["the budget", { stoppedDueToBudgetExhaustion: true }, "budget-exhausted"],
    [
      "the time limit",
      { stoppedDueToElapsedTimeout: true },
      "preemptive-timeout",
    ],
  ])(
    "saves the whole answer when %s stops it",
    async (_, stop, streamFinishReason) => {
      const { saves, checkpoints } = await finish({
        aborted: true,
        cancelled: true,
        state: { ...stop, streamFinishReason },
      });
      expect(saves).toHaveLength(1);
      expect(saves[0].updateOnly).toBeUndefined();
      expect(saves[0].finishReason).toBe(streamFinishReason);
      expect(checkpoints).toHaveBeenCalledTimes(1);
    },
  );

  it("saves the whole answer when the computer is lost", async () => {
    const { saves } = await finish({
      manualResumeFinishReason: () => "local-connection-lost",
    });
    expect(saves[0].updateOnly).toBeUndefined();
    expect(saves[0].finishReason).toBe("local-connection-lost");
  });

  it.each([
    ["a stopped leg with no content", [{ type: "step-start" }], true],
    ["a leg with no parts", [], false],
  ])("saves nothing for %s", async (_, parts, aborted) => {
    const { saves, written, order } = await finish({ parts, aborted });
    expect(saves).toEqual([]);
    expect(written).not.toContain("message-metadata");
    expect(order).toContain("release");
  });

  it.each([
    ["an unfinished tool call", { parts: [runningTool] }],
    ["a new file", { parts: [], files: [{ fileId: "file" }] }],
    ["usage", { parts: [{ type: "step-start" }], state: { streamUsage: {} } }],
  ])("still saves a stopped leg that only has %s", async (_, options) => {
    const { saves } = await finish({ aborted: true, ...options });
    expect(saves).toHaveLength(1);
  });
});

it("saves a finished leg in full, with its checkpoint", async () => {
  const { saves, checkpoints, written } = await finish({});
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({ finishReason: "stop" });
  expect(saves[0].updateOnly).toBeUndefined();
  expect(checkpoints).toHaveBeenCalledTimes(1);
  expect(written).toEqual(["message-metadata"]);
});
