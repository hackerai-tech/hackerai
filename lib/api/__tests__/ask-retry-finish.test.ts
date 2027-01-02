/** @jest-environment node */
/**
 * The finish of an Ask fallback follows the rules of a normal finish: what a
 * stopped or replaced answer saves, and when a provider failure is an error.
 * The handler cannot reach a provider here, so its own callback is run as
 * written.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { UIMessage } from "ai";
import { isTrustedBrowserHandoffReadFailure } from "@/lib/ai/browser-handoff/read-error";
import {
  isFinalAssistantSaveReceipt,
  persistAskResponse,
} from "@/lib/api/ask-regeneration";
import { getTerminalProviderStreamError } from "@/lib/api/provider-terminal-error";
import {
  hasVisibleAssistantContent,
  shouldSkipAbortedMessageSave,
  shouldUseUpdateOnlyForAbortedSave,
} from "@/lib/chat/abort-persistence";
import { isTerminalEmptyAssistantResponse } from "@/lib/chat/agent-long-provider-retry";
import { summarizeIncompleteToolParts } from "@/lib/chat/tool-abort-utils";
import {
  createProviderContentBlockedFinishReasonError,
  isProviderContentFilterFinishReason,
} from "@/lib/utils/error-utils";

const file = path.resolve(__dirname, "../chat-handler.ts");
const source = ts.createSourceFile(
  file,
  fs.readFileSync(file, "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const callbacks: string[] = [];
const visit = (node: ts.Node) => {
  if (
    ts.isPropertyAssignment(node) &&
    node.name.getText(source) === "onFinish" &&
    ts.isArrowFunction(node.initializer) &&
    node.initializer.parameters[0]?.getText(source).includes("retryMessages")
  )
    callbacks.push(node.initializer.getText(source));
  ts.forEachChild(node, visit);
};
visit(source);
const code = ts.transpileModule(`return (${callbacks[0]});`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const text = { type: "text", text: "Use a parameterized query." };
const checkpoint = { checkpointText: "CHECKPOINT" };

async function finish({
  parts = [text],
  aborted = false,
  replaced = false,
  timedOut = false,
  files = [],
  state: stateOverrides = {},
}: {
  parts?: unknown[];
  aborted?: boolean;
  /** An edit, regenerate or retry already discarded this answer. */
  replaced?: boolean;
  timedOut?: boolean;
  files?: { fileId: string }[];
  state?: Record<string, unknown>;
}) {
  const state: Record<string, unknown> = {
    streamFinishReason: "stop",
    latestInRunCompaction: checkpoint,
    ...stateOverrides,
  };
  const saves: Record<string, unknown>[] = [];
  const nothing = () => undefined;
  const checkpoints = jest.fn();
  const updateChat = jest.fn();
  const analytics = jest.fn();
  const sentFiles = jest.fn();
  const released = jest.fn();
  const commitRegenerate = jest.fn();
  const chatLogger = {
    setSandbox: nothing,
    setCacheMetrics: nothing,
    emitSuccess: jest.fn(),
    emitUnexpectedError: jest.fn(),
  };
  const scope: Record<string, unknown> = {
    // What decides the save and the outcome.
    state,
    hasVisibleAssistantContent,
    shouldSkipAbortedMessageSave,
    shouldUseUpdateOnlyForAbortedSave,
    summarizeIncompleteToolParts,
    getTerminalProviderStreamError,
    isTerminalEmptyAssistantResponse,
    isTrustedBrowserHandoffReadFailure,
    isProviderContentFilterFinishReason,
    createProviderContentBlockedFinishReasonError,
    isFinalAssistantSaveReceipt,
    persistAskResponse,
    preemptiveTimeout: { clear: nothing, isPreemptive: () => timedOut },
    cancellationSubscriber: {
      stop: async () => undefined,
      shouldSkipSave: () => replaced,
    },
    userStopSignal: { signal: { aborted: aborted && !timedOut } },
    // What the finish produces.
    saveMessage: async (save: {
      message: UIMessage;
      onPersistedParts?: (parts: UIMessage["parts"]) => void;
    }) => {
      saves.push(save);
      save.onPersistedParts?.(save.message.parts);
      return null;
    },
    persistLatestInRunCompactionAfterSave: checkpoints,
    updateChat,
    prepareForNewStream: updateChat,
    captureAgentCompletionAnalytics: analytics,
    chatLogger,
    sendFileMetadataToStream: sentFiles,
    releaseFreeRunLockOnce: released,
    commitDeferredRegenerate: () => commitRegenerate,
    // The request around it.
    observeFinish: (_step: string, run: () => unknown) => run(),
    subscriberStopped: false,
    chatId: "chat",
    userId: "user",
    mode: "ask",
    subscription: "free",
    endpoint: "/api/chat",
    retryMessageId: "retry",
    assistantMessageId: "first",
    fallbackStartTime: 0,
    retryModel: "fallback",
    selectedModel: "model",
    usageTracker: {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      measurementProperties: nothing,
    },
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
    getFileAccumulator: () => ({ getAll: () => files }),
    getTodoManager: () => ({ mergeWith: () => [], getRunMetrics: nothing }),
    phLogger: { info: nothing },
    imageRecovery: { omittedCount: 0 },
    baseTodos: [],
    ctxMaxTokens: 200_000,
    ...Object.fromEntries(
      [
        "appendProviderEmptyResponseFailure",
        "buildAgentStepLimitTelemetry",
        "captureToolCalls",
        "deductAccumulatedUsage",
        "drainBackgroundStreamWork",
        "getMaxTokensForSubscription",
        "hasCompletedAssistantText",
        "registerBackgroundStreamWork",
        "resolveAgentAbortSource",
        "shutdownPostHog",
      ].map((name) => [name, nothing]),
    ),
    ...Object.fromEntries(
      [
        "abliteratedTelemetry",
        "configuredModelId",
        "isAutoContinue",
        "posthog",
        "retryReason",
        "retryUsedFallbackModel",
        "routingExperimentContext",
        "selectedModelOverride",
        "titlePromise",
        "writer",
      ].map((name) => [name, undefined]),
    ),
  };
  const onFinish = new Function(...Object.keys(scope), code)(
    ...Object.values(scope),
  );
  await onFinish({
    messages: [{ id: "retry", role: "assistant", parts }],
    isAborted: aborted,
  });
  expect(released).toHaveBeenCalledTimes(1);
  return {
    saves,
    checkpoints,
    updateChat,
    sentFiles,
    chatLogger,
    commitRegenerate,
    outcome: analytics.mock.calls[0][0].outcome,
  };
}

it("runs the one fallback finish of the Ask route", () => {
  expect(callbacks).toHaveLength(1);
});

describe("what a stopped fallback answer saves", () => {
  it("saves nothing when an edit or regenerate replaced it", async () => {
    const { saves, checkpoints, sentFiles } = await finish({
      aborted: true,
      replaced: true,
      files: [{ fileId: "file" }],
    });
    expect(saves).toEqual([]);
    expect(checkpoints).not.toHaveBeenCalled();
    expect(sentFiles).not.toHaveBeenCalled();
  });

  it("only updates the saved answer on Stop, with no finish reason", async () => {
    const { saves, checkpoints, updateChat, outcome } = await finish({
      aborted: true,
      state: { streamFinishReason: "length" },
    });
    expect(outcome).toBe("aborted");
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({
      updateOnly: true,
      userInitiatedAbort: true,
    });
    expect(saves[0].finishReason).toBeUndefined();
    expect(updateChat.mock.calls[0][0].finishReason).toBeUndefined();
    // The answer may not exist, so nothing can point a checkpoint at it.
    expect(checkpoints).not.toHaveBeenCalled();
  });

  it.each([
    [
      "the budget",
      {
        state: {
          stoppedDueToBudgetExhaustion: true,
          streamFinishReason: "budget-exhausted",
        },
      },
      "budget-exhausted",
    ],
    [
      "the time limit",
      { timedOut: true, state: { streamFinishReason: "preemptive-timeout" } },
      "preemptive-timeout",
    ],
  ])(
    "saves the whole answer when %s stops it",
    async (_, options, finishReason) => {
      const { saves, checkpoints } = await finish({
        aborted: true,
        ...options,
      });
      expect(saves).toHaveLength(1);
      expect(saves[0]).toMatchObject({
        finishReason,
        userInitiatedAbort: false,
      });
      expect(saves[0].updateOnly).toBeUndefined();
      expect(checkpoints).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["keeps", "the time limit", true, 1],
    ["skips", "Stop", false, 0],
  ])("%s reasoning alone after %s", async (_, __, timedOut, count) => {
    const { saves } = await finish({
      aborted: true,
      timedOut,
      parts: [{ type: "reasoning", text: "Checking the query." }],
    });
    expect(saves).toHaveLength(count);
  });
});

describe("how a fallback answer is reported", () => {
  const overloaded = new Error("provider unavailable");

  it.each([
    ["with no finish reason", undefined],
    ["with an error finish reason", "error"],
    ["after a completed step", "tool-calls"],
  ])("reports a provider failure %s as an error", async (_, finishReason) => {
    const { outcome, chatLogger, saves, commitRegenerate } = await finish({
      state: { providerError: overloaded, streamFinishReason: finishReason },
    });
    expect(outcome).toBe("error");
    expect(chatLogger.emitSuccess).not.toHaveBeenCalled();
    expect(chatLogger.emitUnexpectedError.mock.calls).toEqual([[overloaded]]);
    // The partial answer stays, and the one it would replace is kept too.
    expect(saves).toHaveLength(1);
    expect(commitRegenerate).not.toHaveBeenCalled();
  });

  it.each([
    ["an error", "error"],
    ["a content block", "content-filter"],
  ])("reports %s with no provider error as an error", async (_, reason) => {
    const { outcome, chatLogger } = await finish({
      state: { streamFinishReason: reason },
    });
    expect(outcome).toBe("error");
    expect(chatLogger.emitSuccess).not.toHaveBeenCalled();
  });

  it("still reports a good answer as a success and saves it in full", async () => {
    const { outcome, chatLogger, saves, checkpoints } = await finish({});
    expect(outcome).toBe("success");
    expect(chatLogger.emitUnexpectedError).not.toHaveBeenCalled();
    expect(chatLogger.emitSuccess).toHaveBeenCalledTimes(1);
    expect(saves[0]).toMatchObject({ finishReason: "stop" });
    expect(saves[0].updateOnly).toBeUndefined();
    expect(checkpoints).toHaveBeenCalledTimes(1);
  });
});
