/**
 * The worker's own stop wiring and finalization statements for an abandoned
 * parent browser handoff, executed without booting Trigger or remote services.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { createAgentCancellationReporting } from "@/lib/analytics/agent-cancellation-reporting";
import { finishAgentBudgetTurn } from "@/lib/chat/agent-budget-handoff";
import { createAgentStopSignal } from "@/lib/chat/agent-stop-signal";
import { LocalConnectionLostError } from "@/lib/chat/local-connection-stop";
import {
  BrowserHandoffAbandonedError,
  manualAgentResumeFinishReason,
} from "@/lib/chat/manual-agent-resume";
import { getAgentAutoContinueStopSource } from "@/lib/chat/stop-conditions";
import { resolveGoalOutcome } from "@/lib/goals/contracts";
import { getResumeSection } from "@/lib/system-prompt/resume";

jest.mock("server-only", () => ({}));

const source = ts.createSourceFile(
  "agent-long.ts",
  fs.readFileSync(path.resolve(__dirname, "../agent-long.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const text = (node: ts.Node) => node.getText(source);
const declares = (statement: ts.Statement, name: string) =>
  ts.isVariableStatement(statement) &&
  statement.declarationList.declarations.some((d) => text(d.name) === name);
const calls = (statement: ts.Statement, callee: string) =>
  ts.isExpressionStatement(statement) &&
  ts.isCallExpression(statement.expression) &&
  text(statement.expression.expression) === callee;

let stopSetup: ts.Statement[] | undefined;
let abandonCallback: ts.Expression | undefined;
let goalCanceled: ts.Expression | undefined;
let recoveryDecisionLog: ts.CallExpression | undefined;
const budgetSetup: ts.Statement[] = [];
const finalizations: Record<string, ts.Statement[]> = {};
function visit(node: ts.Node) {
  if (ts.isBlock(node)) {
    const statements = [...node.statements];
    const start = statements.findIndex((s) =>
      declares(s, "terminalAgentState"),
    );
    const end = statements.findIndex(
      (s) =>
        ts.isIfStatement(s) && text(s.expression) === "triggerSignal.aborted",
    );
    if (start >= 0 && end > start) stopSetup = statements.slice(start, end + 1);
    for (const statement of statements) {
      if (
        declares(statement, "budgetTerminal") ||
        declares(statement, "publishBudgetHandoff")
      )
        budgetSetup.push(statement);
    }
    // Main and retry finalization: first stop check through the terminal
    // outcome, ending before the completion analytics capture.
    for (const marker of ["finalManualResume", "manualResume"]) {
      const from = statements.findIndex((s) => declares(s, marker));
      const to = statements.findIndex((s) =>
        calls(s, "runReporting.captureTerminal"),
      );
      if (from >= 0 && to > from)
        finalizations[marker] = statements.slice(from, to);
    }
  }
  if (
    ts.isPropertyAssignment(node) &&
    text(node.name) === "onBrowserHandoffAbandoned"
  )
    abandonCallback = node.initializer;
  if (
    ts.isCallExpression(node) &&
    text(node.expression) === "finishGoalRun" &&
    ts.isObjectLiteralExpression(node.arguments[2])
  ) {
    const canceled = node.arguments[2].properties.find(
      (p) => p.name && text(p.name) === "canceled",
    );
    if (canceled && ts.isPropertyAssignment(canceled))
      goalCanceled = canceled.initializer;
  }
  if (
    ts.isCallExpression(node) &&
    text(node.expression) === "triggerLogger.info" &&
    node.arguments.length > 0 &&
    ts.isStringLiteral(node.arguments[0]) &&
    node.arguments[0].text === "Provider recovery decision"
  )
    recoveryDecisionLog = node;
  ts.forEachChild(node, visit);
}
visit(source);

const compile = (body: string, names: string[]) =>
  new Function(
    ...names,
    ts.transpileModule(body, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
  );

/** The worker's actual stop setup plus its actual abandonment callback. */
function startRun() {
  if (!stopSetup || !abandonCallback)
    throw new Error("Agent stop wiring not found");
  const trigger = new AbortController();
  const setup = compile(
    `${stopSetup.map(text).join("\n")}
     return { userStopSignal, stopSignal, manualResumeFinishReason };`,
    [
      "createAgentStopSignal",
      "triggerSignal",
      "triggerLogger",
      "ctx",
      "chatId",
      "LocalConnectionLostError",
      "manualAgentResumeFinishReason",
    ],
  )(
    createAgentStopSignal,
    trigger.signal,
    { warn: jest.fn() },
    { run: { id: "run-test" } },
    "chat-test",
    LocalConnectionLostError,
    manualAgentResumeFinishReason,
  );
  const onAbandoned = compile(`return (${text(abandonCallback)});`, [
    "stopSignal",
    "BrowserHandoffAbandonedError",
  ])(setup.stopSignal, BrowserHandoffAbandonedError) as () => void;
  return { ...setup, trigger, onAbandoned };
}

/** Run one finalization's stop check, settlement, restore and outcome. */
async function finalize(
  marker: "finalManualResume" | "manualResume",
  run: ReturnType<typeof startRun>,
) {
  const statements = finalizations[marker];
  if (!statements) throw new Error(`${marker} finalization not found`);
  const aborted = marker === "manualResume" ? "retryAborted" : "isAborted";
  const state = {
    streamFinishReason: "stop" as string | undefined,
    stoppedDueToBudgetExhaustion: false,
  };
  const deductAccumulatedUsage = jest.fn(async () => {
    // Final billing reconciliation can find a usage limit at the same time.
    state.streamFinishReason = "budget-exhausted";
    state.stoppedDueToBudgetExhaustion = true;
  });
  const dependencies = {
    manualResumeFinishReason: run.manualResumeFinishReason,
    userStopSignal: run.userStopSignal,
    triggerSignal: run.trigger.signal,
    state,
    budgetFinish: { onExposed: jest.fn() },
    finishAgentBudgetTurn,
    exposeBudgetFinish: jest.fn(),
    stopSignal: run.stopSignal,
    isProviderContentFilterFinishReason: () => false,
    streamError: undefined,
    isTerminalProviderStreamError: () => false,
    getFileAccumulator: () => ({ getAll: () => [] }),
    getTodoManager: () => ({
      getRunMetrics: () => ({ currentRunUnfinishedTodoCount: 0 }),
    }),
    retryProviderErrors: { release: jest.fn() },
    primaryProviderErrors: { release: jest.fn() },
    deductAccumulatedUsage,
    runCompactionReporter: { flush: jest.fn() },
    drainBackgroundRunWork: jest.fn(async () => undefined),
    terminalEmptyResponse: false,
    isTrustedBrowserHandoffReadFailure: () => false,
    appendProviderEmptyResponseFailure: jest.fn(),
    classifyAgentRetryFinalization: () => undefined,
    appendAgentFinishContinuationLimit: jest.fn(),
    stripAgentLongHeartbeatParts: (message: unknown) => message,
    finishContinuationAttempted: false,
    retryMessages: [],
    retryMessageId: "retry",
    finishedMessages: [],
    assistantMessageId: "assistant",
    writer: { write: jest.fn() },
    sandboxManager: { getSandboxInfo: () => null },
    chatLogger: undefined,
    usageTracker: {
      cacheHitRate: null,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    preFallbackCacheRead: 0,
    preFallbackCacheWrite: 0,
    captureToolCalls: jest.fn(),
    posthog: undefined,
    userId: "user-test",
    mode: "agent",
    ctx: { run: { id: "run-test" } },
    observeUsageMeasurement: undefined,
    cancellationReporting: createAgentCancellationReporting({
      posthog: null,
      reporting: { finalize: jest.fn() },
    }),
  };
  const result = (await compile(
    `return (async () => {
       let ${aborted} = false;
       ${budgetSetup.map(text).join("\n")}
       ${statements.map(text).join("\n")}
       return { aborted: ${aborted}, outcome };
     })();`,
    Object.keys(dependencies),
  )(...Object.values(dependencies))) as { aborted: boolean; outcome: string };
  return {
    ...result,
    state,
    deductAccumulatedUsage,
    dependencies,
  };
}

const goalCanceledFor = (
  run: ReturnType<typeof startRun>,
  terminalAgentState: Record<string, boolean>,
) => {
  if (!goalCanceled) throw new Error("Goal settlement not found");
  return compile(`return (${text(goalCanceled)});`, [
    "manualResumeFinishReason",
    "triggerSignal",
    "userStopSignal",
    "terminalAgentState",
  ])(
    run.manualResumeFinishReason,
    run.trigger.signal,
    run.userStopSignal,
    terminalAgentState,
  ) as boolean;
};

/** Emit the worker's actual provider recovery log for a terminal failure. */
function logRecoveryDecision(run: ReturnType<typeof startRun>) {
  if (!recoveryDecisionLog) throw new Error("Recovery decision log not found");
  const info = jest.fn();
  const scope = {
    triggerLogger: { info },
    ctx: { environment: { type: "PRODUCTION" }, run: { id: "run-test" } },
    chatId: "chat-test",
    stopSignal: run.stopSignal,
    userStopSignal: run.userStopSignal,
    // The provider failure itself is eligible for an automatic retry.
    shouldAttemptProviderRetry: true,
    providerRecoveryDecision: { attempt: true, reason: "eligible" },
    visionSummaryRecoveryFailure: undefined,
    failure: { category: "provider_unavailable", statusCode: 503 },
    selectedModel: "model-test",
    state: {},
    isRetryWithFallback: false,
    isAborted: false,
    terminalEmptyResponse: false,
    shouldContinueAfterProviderDisconnect: false,
    providerDisconnectContinuation: undefined,
    continuationRejection: undefined,
    plannedGrokContextRecovery: undefined,
    grokContextWire: undefined,
    deepSeekImageDownloadPriorParts: undefined,
    lastAssistantMessageParts: [],
    getProviderRequestSizeRecoveryDiagnostics: () => ({}),
    getProviderOutputDiagnostics: () => ({}),
  };
  compile(
    `${text(recoveryDecisionLog)};`,
    Object.keys(scope),
  )(...Object.values(scope));
  expect(info).toHaveBeenCalledTimes(1);
  return info.mock.calls[0][1] as Record<string, unknown>;
}

describe("a committed parent handoff abandonment in the worker", () => {
  it.each(["finalManualResume", "manualResume"] as const)(
    "saves %s progress as an aborted, resumable stop after billing settles",
    async (marker) => {
      const run = startRun();
      run.onAbandoned();
      expect(run.stopSignal.source).toBe("browser_handoff_abandoned");
      expect(run.userStopSignal.signal.reason).toBeInstanceOf(
        BrowserHandoffAbandonedError,
      );
      const result = await finalize(marker, run);
      expect(result.deductAccumulatedUsage).toHaveBeenCalledTimes(1);
      expect(result.aborted).toBe(true);
      expect(result.outcome).toBe("aborted");
      expect(result.dependencies.writer.write).not.toHaveBeenCalled();
      // A concurrent usage-limit reason cannot replace the manual boundary.
      expect(result.state.streamFinishReason).toBe("browser-handoff-abandoned");
      expect(
        getAgentAutoContinueStopSource({
          finishReason: result.state.streamFinishReason,
          stoppedDueToTokenExhaustion: true,
          stoppedDueToPostSummarizationIncomplete: true,
        }),
      ).toBeNull();
      run.stopSignal.dispose();
    },
  );

  it.each(["finalManualResume", "manualResume"] as const)(
    "publishes one saved handoff when only the final debit reveals a usage stop (%s)",
    async (marker) => {
      const run = startRun();
      const { dependencies } = await finalize(marker, run);
      const retry = marker === "manualResume";
      const messages = retry
        ? dependencies.retryMessages
        : dependencies.finishedMessages;
      expect(messages).toEqual([
        expect.objectContaining({
          id: retry ? "retry" : "assistant",
          parts: [
            expect.objectContaining({
              text: expect.stringContaining("usage limit"),
            }),
          ],
        }),
      ]);
      expect(dependencies.exposeBudgetFinish).toHaveBeenCalledTimes(1);
      expect(dependencies.writer.write).toHaveBeenCalledWith(
        expect.objectContaining({ type: "text-delta" }),
      );
      expect(dependencies.primaryProviderErrors.release).not.toHaveBeenCalled();
      expect(dependencies.retryProviderErrors.release).not.toHaveBeenCalled();
      run.stopSignal.dispose();
    },
  );

  it("pauses an active Goal through its existing settlement", () => {
    const run = startRun();
    run.onAbandoned();
    const canceled = goalCanceledFor(run, {
      stoppedDueToBudgetExhaustion: true,
    });
    expect(canceled).toBe(true);
    expect(
      resolveGoalOutcome({
        canceled,
        failed: false,
        usageExhausted: false,
        noProgressRuns: 0,
        allCriteriaVerified: false,
        finishReason: "browser-handoff-abandoned",
      }),
    ).toBe("paused");
    run.stopSignal.dispose();
  });

  it.each([
    [
      "a user Stop",
      (run: ReturnType<typeof startRun>) => run.trigger.abort("stop"),
    ],
    [
      "a usage stop",
      (run: ReturnType<typeof startRun>) =>
        run.stopSignal.abort("usage_settlement_uncovered"),
    ],
  ])("keeps an earlier %s authoritative", async (_name, stopFirst) => {
    const run = startRun();
    stopFirst(run);
    const earlier = run.userStopSignal.signal.reason;
    run.onAbandoned();
    expect(run.userStopSignal.signal.reason).toBe(earlier);
    expect(run.manualResumeFinishReason()).toBeUndefined();
    const result = await finalize("finalManualResume", run);
    expect(result.state.streamFinishReason).toBe("budget-exhausted");
    run.stopSignal.dispose();
  });

  it("asks a manual resume to inspect saved and current state before repeating work", () => {
    const section = getResumeSection("browser-handoff-abandoned");
    expect(section).toMatch(/inspect the current state/i);
    expect(section).toMatch(/without repeating completed work/i);
    expect(section).toMatch(/request a new handoff and wait for the user/i);
  });
});

describe("the provider recovery decision for a stopped run", () => {
  const privateReason = "private customer reason";
  it.each([
    [
      "usage_settlement_uncovered",
      (run: ReturnType<typeof startRun>) =>
        run.stopSignal.abort(
          "usage_settlement_uncovered",
          new Error(privateReason),
        ),
    ],
    [
      "trigger_platform",
      (run: ReturnType<typeof startRun>) => run.trigger.abort(privateReason),
    ],
  ])(
    "attributes the skip to the first stop, %s",
    (expectedSource, stopFirst) => {
      const run = startRun();
      stopFirst(run);
      // Later, different stops carry their own private reasons.
      run.trigger.abort(`${privateReason} later`);
      run.stopSignal.abort(
        "approval_timeout",
        new Error(`${privateReason} later`),
      );
      run.onAbandoned();

      const log = logRecoveryDecision(run);
      expect(log).toMatchObject({
        decision: "skip",
        reason: "user_cancelled",
        user_cancelled: true,
        stop_source: expectedSource,
      });
      expect(JSON.stringify(log)).not.toContain(privateReason);
      run.stopSignal.dispose();
    },
  );

  it("does not invent a stop source when recovery proceeds", () => {
    const run = startRun();
    const log = logRecoveryDecision(run);
    expect(log).toMatchObject({
      decision: "attempt",
      reason: "eligible",
      user_cancelled: false,
    });
    expect(log.stop_source).toBeUndefined();
    run.stopSignal.dispose();
  });
});
