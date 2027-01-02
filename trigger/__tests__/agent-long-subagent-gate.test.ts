/** @jest-environment node */
/**
 * The worker's own subagent wiring (flag, tools, gate, stream factory and
 * settlement) driven through the real runner, AI SDK and subagent tools. Only
 * the provider, Convex rows and Trigger calls are fakes.
 */
import fs from "node:fs";
import path from "node:path";
import { jsonSchema, type LanguageModel, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import ts from "typescript";
import type { PersistedSubagent } from "@/lib/db/subagents";

jest.mock("server-only", () => ({}));
jest.mock("@/lib/db/actions", () => ({
  getReport: async () => ({
    success: true,
    report: {
      finding_id: "finding-1",
      title: "Invoice IDOR",
      target: "https://app.example.test",
      endpoint: "/invoices",
      method: "GET",
      cwe: "CWE-639",
      cvss_breakdown: { privileges_required: "L", user_interaction: "N" },
      updated_at: 100,
    },
  }),
}));
jest.mock("@/lib/ai/tools/utils/pty-session-manager", () => ({
  ptySessionManager: { closeAll: jest.fn(async () => undefined) },
}));
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(async () => false),
  phLogger: {
    event: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    flush: jest.fn(async () => undefined),
  },
}));
jest.mock("@/lib/ai/tools/utils/sandbox-fallback", () => ({
  getSandboxWithFallbackGuard: async () => ({ sandbox: {} }),
}));
jest.mock("@/lib/ai/subagents/sandbox-identity", () => ({
  getSubagentSandboxIdentity: () => "e2b:sbx",
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexUrl: () => "https://convex.test",
}));
let mockMaxSteps = 500;
jest.mock("@/lib/chat/chat-processor", () => ({
  ...jest.requireActual("@/lib/chat/chat-processor"),
  getMaxStepsForUser: () => mockMaxSteps,
}));
jest.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: { create: async () => "key" },
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
  tasks: {
    trigger: async (_id: string, { subagentId }: { subagentId: string }) => {
      const row = mockRows.find((child) => child.subagent_id === subagentId)!;
      Object.assign(row, { status: "running", trigger_run_id: "run_child" });
    },
  },
  wait: {
    for: async () => {
      throw new Error("The parent waited without a child to report");
    },
  },
}));

// The persisted rows, with the transitions Convex makes on them.
const mockRows: PersistedSubagent[] = [];
const mockReservedObjectives: string[] = [];
const mockReservedAuthorization: unknown[] = [];
/** How many waits each child answers with progress before it finishes. */
let mockProgressBeforeFinish = 0;
let mockProgressLeft = 0;
let mockLoseReservationReply = false;
let mockPreferNonDeferredCompletion = false;
const mockLookups = jest.fn();
const mockActive = (row: PersistedSubagent) =>
  row.status === "queued" || row.status === "running";
jest.mock("@/lib/db/subagents", () => ({
  reserveSubagent: async (args: {
    subagentId: string;
    name: string;
    profile?: string;
    objective?: string;
    autoReviewAuthorizationContext?: { text: string };
    autoReviewHistoryChars?: number;
    findingCheck?: {
      findingId: string;
      origin: "automatic" | "on_demand";
      expectedUpdatedAt: number;
    };
  }) => {
    mockProgressLeft = mockProgressBeforeFinish;
    if (args.objective) mockReservedObjectives.push(args.objective);
    const words = args.autoReviewAuthorizationContext;
    mockReservedAuthorization.push({
      ...words,
      beforeRun: words?.text.slice(0, args.autoReviewHistoryChars),
    });
    mockRows.push({
      subagent_id: args.subagentId,
      name: args.name,
      profile: args.profile ?? "general",
      status: "queued",
      parent_message_id: "run_parent",
      ...(args.findingCheck && {
        finding_check: {
          finding_id: args.findingCheck.findingId,
          ...(args.findingCheck.origin === "automatic"
            ? { key: `${args.findingCheck.findingId}:${args.subagentId}` }
            : {}),
        },
      }),
    } as PersistedSubagent);
    if (mockLoseReservationReply) throw new Error("fetch failed");
    return {
      outcome: "created",
      subagentId: args.subagentId,
      status: "queued",
    };
  },
  resumeSubagentForParent: async () => {
    mockProgressLeft = mockProgressBeforeFinish;
    const [row] = mockRows;
    Object.assign(row, {
      status: "queued",
      summary: undefined,
      parent_result_consumed_at: undefined,
    });
    return { outcome: "resumed", subagentId: row.subagent_id };
  },
  getSubagent: async (id: string) =>
    mockRows.find((row) => row.subagent_id === id) ?? null,
  listSubagentsForParent: async () => {
    mockLookups();
    return mockRows;
  },
  consumeSubagentEventsForParent: async () => {
    const row = mockPreferNonDeferredCompletion
      ? (mockRows.find((r) => mockActive(r) && !r.finding_check?.key) ??
        mockRows.find(mockActive))
      : mockRows.find(mockActive);
    if (!row) return [];
    if (mockProgressLeft-- > 0)
      return [
        {
          agentId: row.subagent_id,
          agentName: row.name,
          eventType: "progress",
          message: "Still working",
          refs: [],
          createdAt: 1,
        },
      ];
    if (row.status === "queued" && !row.trigger_run_id) {
      Object.assign(row, {
        status: "failed",
        failure_code: "queue_timeout",
        summary: "Subagent could not start within the queue limit.",
      });
      return [];
    }
    Object.assign(row, { status: "completed", summary: "CHILD RESULT" });
    return [];
  },
  claimNextTerminalSubagentForParent: async (args: {
    deliveryClaimId: string;
  }) => {
    const pending = mockRows.filter(
      (row) =>
        !mockActive(row) &&
        !row.parent_result_consumed_at &&
        (!row.parent_delivery_claim_id ||
          row.parent_delivery_claim_id === args.deliveryClaimId),
    );
    const terminal = pending[0] ?? null;
    if (terminal) terminal.parent_delivery_claim_id = args.deliveryClaimId;
    return {
      terminal,
      active: mockRows.filter(mockActive),
      unmatchedTargetAgentIds: [],
      pendingDeliveryCount: mockRows.filter(
        (row) => !mockActive(row) && !row.parent_result_consumed_at,
      ).length,
      deliveryClaimId: terminal && args.deliveryClaimId,
    };
  },
}));

import {
  createAgentStream,
  initAgentStreamState,
  recordExplicitModelFallback,
  resetAgentStreamStateForRetry,
  retryUsesDifferentModel,
  type AgentStreamContext,
} from "@/lib/api/agent-stream-runner";
import { SUBAGENT_ACTIVE_STATUSES } from "@/lib/ai/subagents/contracts";
import {
  settleParentSubagents,
  summarizeParentSubagentSettlement,
} from "@/lib/ai/subagents/parent-settlement";
import {
  createContinueAgentTool,
  createDelegateTaskTool,
  createWaitForAgentsTool,
} from "@/lib/ai/tools/subagent-tools";
import { createCheckFindingIndependently } from "@/lib/ai/tools/check-finding-independently";
import {
  currentUserRequest,
  findingCheckUserScope,
  startFindingCheck,
} from "@/lib/ai/tools/finding-check";
import { findingFollowupPrompt } from "@/lib/findings/followup";
import {
  extractAgentAutoReviewAuthorizationContext,
  USER_INSTRUCTION_SEPARATOR,
} from "@/lib/chat/agent-auto-review";
import { createAgentSteerInbox, type AgentSteer } from "@/lib/chat/agent-steer";
import { SummarizationTracker } from "@/lib/api/chat-stream-helpers";
import { UsageTracker } from "@/lib/usage-tracker";

const source = ts.createSourceFile(
  "agent-long.ts",
  fs.readFileSync(path.resolve(__dirname, "../agent-long.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
/** Source text of the only node that matches. */
function find(label: string, matches: (node: ts.Node) => boolean): string {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (matches(node)) found.push(node.getText(source));
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (found.length !== 1) throw new Error(`agent-long: ${label} not found`);
  return found[0];
}
const declaration = (name: string) =>
  find(
    name,
    (node) =>
      ts.isVariableStatement(node) &&
      node.declarationList.declarations[0].name.getText(source) === name,
  );
const property = (name: string) =>
  find(
    name,
    (node) =>
      ts.isPropertyAssignment(node) &&
      node.name.getText(source) === name &&
      ts.isCallExpression(node.initializer),
  );
const namedProperty = (name: string) =>
  find(
    name,
    (node) =>
      ts.isPropertyAssignment(node) && node.name.getText(source) === name,
  );
const settlement = (reason: string) =>
  find(
    reason,
    (node) =>
      ts.isIfStatement(node) &&
      ts.isBlock(node.thenStatement) &&
      node.thenStatement.statements.length === 1 &&
      node.thenStatement.getText(source).includes(`"${reason}"`),
  );
const body = ts.transpileModule(
  `let activeModelName, terminalRequestedModelSlug;
  ${declaration("settleSubagentsForParentRun")}
  ${declaration("subagentMayExist")}
  ${declaration("runScopeUpdates")}
  ${declaration("runScopeUpdateSeq")}
  ${declaration("seenHandoffNoteIds")}
  ${declaration("steerClaimIncomplete")}
  ${declaration("recordRunScopeUpdate")}
  ${declaration("recordBrowserHandoffNotes")}
  ${declaration("orderedUserFollowUps")}
  ${declaration("readBrowserHandoffNotes")}
  streamCtx.getBrowserHandoffNotes = readBrowserHandoffNotes;
  const steerInbox = streamCtx.steerInbox = createSteerInbox(
    recordRunScopeUpdate,
    (incomplete) => {
      steerClaimIncomplete = incomplete;
    },
  );
  ${declaration("readAutoReviewAuthorizationContext")}
  ${declaration("delegationConfig")}
  ${declaration("startCheck")}
  const config = delegationConfig();
  const { checkCreatedFinding, checkFindingOnDemand } = {
    ${namedProperty("checkCreatedFinding")},
    ${namedProperty("checkFindingOnDemand")},
  };
  const tools = {
    ...otherTools,
    record_follow_up: createFollowUpTool(recordRunScopeUpdate),
    create_vulnerability_report: createFindingTool(checkCreatedFinding),
    check_finding_independently: createCheckFindingIndependently(
      toolContext,
      checkFindingOnDemand,
    ),
    ${property("delegate_task")},
    ${property("continue_agent")},
  };
  const getToolsForModel = () => tools;
  ${declaration("parentFinishBlockedObserved")}
  ${declaration("retryParentDeliveryTransition")}
  ${declaration("subagentCompletionGate")}
  streamCtx.subagentCompletionGate = subagentCompletionGate;
  ${declaration("lastStreamModel")}
  ${declaration("createStream")}
  return {
    createStream,
    endRun: async () => { ${settlement("parent_run_ended")} },
    cancelRun: async () => { ${settlement("parent_canceled")} },
  };`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

type Call = { tool: string; input: Record<string, unknown> };
const work = (n: number): Call => ({ tool: "work", input: { n } });
const delegate: Call = {
  tool: "delegate_task",
  input: { name: "Recon", task: "Check headers" },
};
const continueAgent: Call = {
  tool: "continue_agent",
  input: { target_agent_id: "sa", follow_up: "Check cookies" },
};
const createFinding: Call = {
  tool: "create_vulnerability_report",
  input: {},
};
const checkFindingOnDemand: Call = {
  tool: "check_finding_independently",
  input: { finding_id: "finding-1" },
};
const onDemandPrompt = findingFollowupPrompt(
  { finding_id: "finding-1", updated_at: 100 },
  "check",
);
const recordFollowUp = (text: string, createdAt?: number): Call => ({
  tool: "record_follow_up",
  input: { text, ...(createdAt !== undefined ? { createdAt } : {}) },
});

/**
 * One Agent run. The model makes the scripted calls, then answers, but always
 * obeys a forced tool like a provider does. `requests` is what it was asked.
 */
function startRun(
  script: Call[],
  failRequest?: number,
  options?: {
    historyTruncated?: boolean;
    /** What the model reads when a saved summary shortened the history. */
    modelHistory?: UIMessage[];
    userText?: string;
    isAutoContinue?: boolean;
    isAutomaticContinuation?: boolean;
    getBrowserHandoffNotes?: () => Promise<
      Array<{
        id: string;
        text: string;
        createdAt?: number;
        isStatus?: boolean;
      }>
    >;
    claimSteers?: () => Promise<AgentSteer[]>;
    /** Follow-ups sent to the run, whether or not the Agent has read them. */
    openSteers?: () => Promise<AgentSteer[]>;
  },
) {
  const requests: Array<{
    forced?: string;
    sawResult: boolean;
    sawFailedStart: boolean;
  }> = [];
  const models: string[] = [];
  const executedTools: string[] = [];
  const pending = [...script];
  const model = (modelId: string) =>
    new MockLanguageModelV3({
      modelId,
      doStream: async ({ prompt, toolChoice }) => {
        const forced =
          toolChoice?.type === "tool" ? toolChoice.toolName : undefined;
        models.push(modelId);
        const serializedPrompt = JSON.stringify(prompt);
        requests.push({
          forced,
          sawResult: serializedPrompt.includes("CHILD RESULT"),
          sawFailedStart: serializedPrompt.includes(
            "Subagent could not start within the queue limit.",
          ),
        });
        const failed = requests.length === failRequest;
        const next = forced ? { tool: forced, input: {} } : pending.shift();
        const parts = next
          ? [
              {
                type: "tool-call",
                toolCallId: `call-${requests.length}`,
                toolName: next.tool,
                input: JSON.stringify(next.input),
              },
            ]
          : [
              { type: "text-start", id: "text" },
              { type: "text-delta", id: "text", delta: "Finished." },
              { type: "text-end", id: "text" },
            ];
        const reason = next ? "tool-calls" : "stop";
        return {
          stream: new ReadableStream({
            start(controller) {
              if (failed) return controller.error(new Error("terminated"));
              for (const part of parts) controller.enqueue(part as never);
              controller.enqueue({
                type: "finish",
                finishReason: { unified: reason, raw: reason },
                usage: {
                  inputTokens: {
                    total: 10,
                    noCache: 10,
                    cacheRead: 0,
                    cacheWrite: 0,
                  },
                  outputTokens: { total: 1, text: 1, reasoning: 0 },
                },
              });
              controller.close();
            },
          }),
        };
      },
    });

  const history: UIMessage[] = [
    {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: options?.userText ?? "Go" }],
    },
  ];
  const state = initAgentStreamState(history, {
    usedTokens: 0,
    maxTokens: 480_000,
  });
  const writer = { write: jest.fn() };
  const sandboxManager = {
    getSandboxType: () => undefined,
    getEffectivePreference: () => "e2b",
    supportsInteractivePty: async () => true,
  };
  const toolContext = {
    userID: "user",
    chatId: "chat",
    triggerRunId: "run_parent",
    assistantMessageId: "run_parent",
    writer,
    sandboxManager,
  } as never;
  const trackedProvider = {
    languageModel: (name: string) => model(name) as LanguageModel,
  };
  const streamCtx = {
    trackedProvider,
    currentSystemPrompt: "You are a security agent.",
    tools: {},
    mode: "agent",
    endpoint: "/api/agent-long",
    userId: "user",
    subscription: "pro",
    selectedModelOverride: "auto",
    chatId: "chat",
    fileTokens: {},
    noteInjectionOpts: {
      userId: "user",
      subscription: "pro",
      shouldIncludeNotes: false,
    },
    systemPromptTokens: 10,
    ctxSystemTokens: 10,
    ctxMaxTokens: 480_000,
    streamStartTime: Date.now(),
    contextUsageOn: false,
    isReasoningModel: false,
    platformAuthorized: false,
    maxDurationMs: 600_000,
    writer,
    abortController: new AbortController(),
    summarizationTracker: new SummarizationTracker(),
    usageTracker: new UsageTracker(),
    budgetMonitor: null,
    sandboxManager,
    getTodoManager: () => ({ getAllTodos: () => [] }),
    ensureSandbox: jest.fn(),
    usageRefundTracker: { refund: jest.fn(async () => undefined) },
    getHardTimeoutReason: () => null,
  } as unknown as AgentStreamContext;
  const settled = {
    cancelSubagentsForParent: jest.fn(async () => 1),
    cancelAgentTriggerRun: jest.fn(async () => undefined),
  };
  const dependencies: Record<string, unknown> = {
    ...settled,
    ctx: { run: { id: "run_parent" }, deployment: undefined },
    userId: "user",
    chatId: "chat",
    subagentsEnabled: true,
    cleanup: { subagentsEnabled: true, userId: "user", chatId: "chat" },
    selectedModel: MODEL,
    state,
    streamCtx,
    trackedProvider,
    toolContext,
    otherTools: {
      work: {
        inputSchema: jsonSchema({ type: "object", properties: {} }),
        execute: async () => {
          executedTools.push("work");
          return "done";
        },
      },
      wait_for_agents: (() => {
        const real = createWaitForAgentsTool(toolContext);
        return {
          ...real,
          execute: async (input: unknown, execution: unknown) => {
            executedTools.push("wait_for_agents");
            return (real.execute as any)(input, execution);
          },
        };
      })(),
    },
    createDelegateTaskTool,
    createContinueAgentTool,
    createSteerInbox: (
      recordScope: (text: string, createdAt?: number) => void,
      setIncomplete: (incomplete: boolean) => void,
    ) =>
      createAgentSteerInbox({
        claim: options?.claimSteers ?? (async () => []),
        onError: () => setIncomplete(true),
        onClaimed: (steers) => {
          for (const steer of steers) recordScope(steer.text, steer.createdAt);
        },
        onClaimSuccess: () => setIncomplete(false),
      }),
    readOpenRunSteers: options?.openSteers ?? (async () => []),
    createFollowUpTool: (
      recordScope: (text: string, createdAt?: number) => void,
    ) => ({
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          text: { type: "string" },
          createdAt: { type: "number" },
        },
      }),
      execute: async (input: { text: string; createdAt?: number }) => {
        recordScope(input.text, input.createdAt);
        return "recorded";
      },
    }),
    createFindingTool: (
      checkCreatedFinding: (
        ctx: never,
        created: { findingId: string; toolCallId: string },
      ) => Promise<unknown>,
    ) => ({
      inputSchema: jsonSchema({ type: "object", properties: {} }),
      execute: async (_input: unknown, execution: { toolCallId: string }) => {
        executedTools.push("create_vulnerability_report");
        const check = await checkCreatedFinding(toolContext, {
          findingId: "finding-1",
          toolCallId: execution.toolCallId,
        }).catch(() => undefined);
        return { success: true, finding_id: "finding-1", check };
      },
    }),
    createCheckFindingIndependently: (
      toolCtx: Parameters<typeof createCheckFindingIndependently>[0],
      startCheck: Parameters<typeof createCheckFindingIndependently>[1],
    ) => {
      const real = createCheckFindingIndependently(toolCtx, startCheck);
      return {
        ...real,
        execute: async (input: unknown, execution: unknown) => {
          executedTools.push("check_finding_independently");
          return (real.execute as any)(input, execution);
        },
      };
    },
    startFindingCheck,
    findingCheckUserScope,
    currentUserRequest,
    isAutoContinue: options?.isAutoContinue ?? false,
    isAutomaticContinuation: options?.isAutomaticContinuation ?? false,
    getBrowserHandoffNotes: options?.getBrowserHandoffNotes ?? (async () => []),
    fetched: {
      historyTruncated:
        options?.historyTruncated ?? options?.modelHistory !== undefined,
    },
    authorizationHistory: {
      messages: history,
      historyTruncated: options?.historyTruncated ?? false,
    },
    activeAbliteratedExperiment: undefined,
    paidDailyFreeAllowanceReservation: undefined,
    selectedModelOverride: "auto",
    createAgentStream,
    recordExplicitModelFallback,
    retryUsesDifferentModel,
    setCurrentModelName: jest.fn(),
    retry: { onThrow: (transition: () => unknown) => transition() },
    triggerLogger: { info: jest.fn(), warn: jest.fn() },
    phLogger: { flush: async () => undefined },
    SUBAGENT_ACTIVE_STATUSES,
    settleParentSubagents,
    summarizeParentSubagentSettlement,
    listActiveSubagentsForParent: async () => mockRows.filter(mockActive),
    listSubagentsForParent:
      jest.requireMock("@/lib/db/subagents").listSubagentsForParent,
    markSubagentResultInjectedForParent: async () => "updated",
    markSubagentResultConsumedForParent: async (args: {
      subagentId: string;
    }) => {
      const row = mockRows.find((r) => r.subagent_id === args.subagentId)!;
      row.parent_result_consumed_at = 1;
      return "updated";
    },
    captureSubagentLifecycleEvent: jest.fn(),
    subagentResultInjectedEventUuid: () => "uuid",
    subagentResultDeliveredEventUuid: () => "uuid",
    subagentParentFinishBlockedEventUuid: () => "uuid",
    subagentParentSettlementEventUuid: () => "uuid",
    // Child configuration the parent only forwards.
    organizationId: undefined,
    sandboxPreference: "e2b",
    localConnectionPin: undefined,
    agentPermissionMode: "full_access",
    subscription: "pro",
    parentSubagentModel: MODEL,
    parentSubagentSelectedModel: "auto",
    subagentBillingPolicyFromParent: () => "included_or_extra",
    extraUsageConfig: undefined,
    freeQuotaSubject: undefined,
    freeAllowance: undefined,
    triggerRegion: "us-east-1",
    approvalSessionId: undefined,
    autoReviewAssignment: undefined,
    extractAgentAutoReviewAuthorizationContext,
    extractAgentAutoReviewConversationContext: () => undefined,
    messagesForProcessing: options?.modelHistory ?? history,
  };
  const worker = new Function(...Object.keys(dependencies), body)(
    ...Object.values(dependencies),
  ) as {
    createStream: (
      model: string,
    ) => Promise<Awaited<ReturnType<typeof createAgentStream>>>;
    endRun: () => Promise<void>;
    cancelRun: () => Promise<void>;
  };
  const stream = async (modelName = MODEL) => {
    const result = await worker.createStream(modelName);
    await result.consumeStream({ onError: () => undefined });
  };
  return {
    ...worker,
    ...settled,
    stream,
    state,
    requests,
    models,
    executedTools,
  };
}

const MODEL = "model-deepseek-v4.1-flash-1214-pro";
const FALLBACK_MODEL = "model-grok-4.6";
const WAIT = "wait_for_agents";
const forced = (run: ReturnType<typeof startRun>) =>
  run.requests.map((request) => request.forced);

beforeEach(() => {
  mockRows.length = 0;
  mockReservedObjectives.length = 0;
  mockReservedAuthorization.length = 0;
  mockLookups.mockClear();
  mockMaxSteps = 500;
  mockProgressBeforeFinish = 0;
  mockLoseReservationReply = false;
  mockPreferNonDeferredCompletion = false;
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it("never looks up subagents in a run that did not try to create one", async () => {
  const run = startRun(Array.from({ length: 9 }, (_, n) => work(n)));
  await run.stream();
  expect(run.requests).toHaveLength(10);
  expect(mockLookups).not.toHaveBeenCalled();
});

describe("the parent waits for its subagent", () => {
  it("after a normal start", async () => {
    const run = startRun([work(1), delegate]);
    await run.stream();
    expect(forced(run)).toEqual([undefined, undefined, WAIT, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
  });

  it("when the reservation was saved but its reply was lost", async () => {
    mockLoseReservationReply = true;
    const run = startRun([delegate]);
    await run.stream();
    expect(forced(run)).toEqual([undefined, WAIT, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(false);
    expect(run.requests.at(-1)?.sawFailedStart).toBe(true);
    expect(mockRows[0]).toMatchObject({
      status: "failed",
      failure_code: "queue_timeout",
    });
  });

  it("when the child is still running at the step limit", async () => {
    mockMaxSteps = 2;
    mockProgressBeforeFinish = 1;
    const run = startRun([delegate]);
    await run.stream();
    expect(forced(run)).toEqual([undefined, WAIT, WAIT, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
  });

  it("when a fallback model takes over", async () => {
    const run = startRun([delegate], 2);
    await run.stream();
    resetAgentStreamStateForRetry(run.state);
    await run.stream(FALLBACK_MODEL);
    expect(run.models).toEqual([
      MODEL,
      MODEL,
      ...Array(2).fill(FALLBACK_MODEL),
    ]);
    expect(forced(run)).toEqual([undefined, WAIT, WAIT, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
  });

  it("again after continue_agent resumes a finished child", async () => {
    const run = startRun([delegate, continueAgent]);
    await run.stream();
    expect(forced(run)).toEqual([undefined, WAIT, undefined, WAIT, undefined]);
    expect(mockRows[0].parent_result_consumed_at).toBeDefined();
  });

  it("after an automatic finding check starts, lets the Agent keep working and waits only at finish", async () => {
    const run = startRun([createFinding, work(1), createFinding]);
    await run.stream();
    expect(run.executedTools).toEqual([
      "create_vulnerability_report",
      "work",
      "create_vulnerability_report",
      WAIT,
      WAIT,
    ]);
    expect(forced(run)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      WAIT,
      undefined,
    ]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
    expect(mockRows).toHaveLength(2);
    expect(
      mockRows.every((row) => row.parent_result_consumed_at !== undefined),
    ).toBe(true);
  });

  it("keeps waiting at finish when an automatic finding check reports progress before finishing", async () => {
    mockProgressBeforeFinish = 1;
    const run = startRun([createFinding, work(1)]);
    await run.stream();
    expect(run.executedTools).toEqual([
      "create_vulnerability_report",
      "work",
      WAIT,
      WAIT,
    ]);
    expect(forced(run)).toEqual([
      undefined,
      undefined,
      undefined,
      WAIT,
      undefined,
    ]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
    expect(mockRows[0].parent_result_consumed_at).toBeDefined();
  });

  it("does not pause work when an automatic finding check already finished mid-run, then delivers it at finish", async () => {
    const origList =
      jest.requireMock("@/lib/db/subagents").listSubagentsForParent;
    let firstSawRow = false;
    jest
      .spyOn(jest.requireMock("@/lib/db/subagents"), "listSubagentsForParent")
      .mockImplementation(async () => {
        const rows = await origList();
        if (!firstSawRow && rows.length > 0) {
          firstSawRow = true;
          Object.assign(rows[0], {
            status: "completed",
            summary: "CHILD RESULT",
          });
        }
        return rows;
      });
    const run = startRun([createFinding, work(1)]);
    await run.stream();
    expect(firstSawRow).toBe(true);
    expect(run.executedTools).toEqual([
      "create_vulnerability_report",
      "work",
      WAIT,
    ]);
    expect(forced(run)).toEqual([undefined, undefined, undefined, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
    expect(mockRows[0].parent_result_consumed_at).toBeDefined();
  });

  it("waits for an automatic finding check at the step limit within the reserve", async () => {
    mockMaxSteps = 2;
    mockProgressBeforeFinish = 1;
    const run = startRun([createFinding, work(1)]);
    await run.stream();
    expect(run.executedTools).toEqual([
      "create_vulnerability_report",
      "work",
      WAIT,
      WAIT,
    ]);
    expect(forced(run)).toEqual([undefined, undefined, WAIT, WAIT, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
    expect(mockRows[0].parent_result_consumed_at).toBeDefined();
  });

  it("when a finding check reservation was saved but its reply was lost", async () => {
    mockLoseReservationReply = true;
    const run = startRun([createFinding, work(1)]);
    await run.stream();
    expect(run.executedTools).toEqual([
      "create_vulnerability_report",
      "work",
      WAIT,
    ]);
    expect(forced(run)).toEqual([undefined, undefined, undefined, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(false);
    expect(run.requests.at(-1)?.sawFailedStart).toBe(true);
    expect(mockRows[0]).toMatchObject({
      status: "failed",
      failure_code: "queue_timeout",
    });
  });

  it("waits for an automatic finding check at finish across a fallback model takeover", async () => {
    const run = startRun([createFinding, work(1), work(2)], 2);
    await run.stream();
    resetAgentStreamStateForRetry(run.state);
    await run.stream(FALLBACK_MODEL);
    expect(run.executedTools).toEqual([
      "create_vulnerability_report",
      "work",
      WAIT,
    ]);
    expect(run.models).toEqual([
      MODEL,
      MODEL,
      FALLBACK_MODEL,
      FALLBACK_MODEL,
      FALLBACK_MODEL,
    ]);
    expect(forced(run)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
    expect(mockRows[0].parent_result_consumed_at).toBeDefined();
  });

  it("preserves deferred finish-gating across a provider retry after a progress wait", async () => {
    mockProgressBeforeFinish = 1;
    const run = startRun([createFinding], 3);
    await run.stream();
    expect(run.state.finishingDeferredSubagents).toBe(true);
    resetAgentStreamStateForRetry(run.state);
    expect(run.state.finishingDeferredSubagents).toBe(true);
    await run.stream(FALLBACK_MODEL);
    expect(run.models).toEqual([
      MODEL,
      MODEL,
      MODEL,
      FALLBACK_MODEL,
      FALLBACK_MODEL,
    ]);
    expect(forced(run)).toEqual([undefined, undefined, WAIT, WAIT, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
    expect(run.state.finishingDeferredSubagents).toBe(false);
    expect(mockRows[0].parent_result_consumed_at).toBeDefined();
  });

  it("still blocks immediately for an on-demand finding check", async () => {
    const run = startRun([checkFindingOnDemand, work(1)], undefined, {
      userText: onDemandPrompt,
    });
    await run.stream();
    expect(run.executedTools).toEqual([
      "check_finding_independently",
      WAIT,
      "work",
    ]);
    expect(forced(run)).toEqual([undefined, WAIT, undefined, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
  });

  it("gates delegated subagents immediately while letting automatic checks wait until finish", async () => {
    mockPreferNonDeferredCompletion = true;
    const run = startRun([createFinding, delegate, work(1)]);
    await run.stream();
    expect(run.executedTools).toEqual([
      "create_vulnerability_report",
      WAIT,
      "work",
      WAIT,
    ]);
    expect(forced(run)).toEqual([
      undefined,
      undefined,
      WAIT,
      undefined,
      undefined,
      undefined,
    ]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
    expect(mockRows).toHaveLength(2);
    expect(
      mockRows.every((row) => row.parent_result_consumed_at !== undefined),
    ).toBe(true);
  });

  it("preserves chronological order between browser handoff notes and later user follow-ups", async () => {
    const olderNote = "Test staging.example.test only.";
    const newerRestriction = "Do not touch staging.example.test; test prod.";
    const run = startRun(
      [recordFollowUp(newerRestriction, 2_000), createFinding],
      undefined,
      {
        getBrowserHandoffNotes: async () => [
          { id: "note-1", text: olderNote, createdAt: 1_000 },
        ],
      },
    );
    await run.stream();
    expect(mockReservedObjectives).toHaveLength(1);
    const [objective] = mockReservedObjectives;
    expect(objective.indexOf(olderNote)).toBeGreaterThan(-1);
    expect(objective.indexOf(newerRestriction)).toBeGreaterThan(
      objective.indexOf(olderNote),
    );
    expect(objective.split(olderNote)).toHaveLength(2);
  });

  it("preserves chronological order when an older steer is claimed after a newer handoff note is read", async () => {
    const olderSteer = "Test staging.example.test only.";
    const newerNote = "Do not touch staging.example.test; test prod.";
    const run = startRun([createFinding], undefined, {
      getBrowserHandoffNotes: async () => [
        { id: "note-2", text: newerNote, createdAt: 2_000 },
      ],
      claimSteers: async () => [
        { id: "steer-1", text: olderSteer, createdAt: 1_000 },
      ],
    });
    await run.stream();
    expect(mockReservedObjectives).toHaveLength(1);
    const [objective] = mockReservedObjectives;
    expect(objective.indexOf(olderSteer)).toBeGreaterThan(-1);
    expect(objective.indexOf(newerNote)).toBeGreaterThan(
      objective.indexOf(olderSteer),
    );
  });

  it("preserves a wait_for_user reply's submission order relative to a newer steer sent during revalidation", async () => {
    const olderReply = "Test staging.example.test only.";
    const newerSteer = "Do not touch staging.example.test; test prod.";
    let claimCount = 0;
    const run = startRun(
      [recordFollowUp(olderReply, 1_000), createFinding],
      undefined,
      {
        claimSteers: async () =>
          ++claimCount === 1
            ? [{ id: "steer-2", text: newerSteer, createdAt: 2_000 }]
            : [],
      },
    );
    await run.stream();
    expect(mockReservedObjectives).toHaveLength(1);
    const [objective] = mockReservedObjectives;
    expect(objective.indexOf(olderReply)).toBeGreaterThan(-1);
    expect(objective.indexOf(newerSteer)).toBeGreaterThan(
      objective.indexOf(olderReply),
    );
  });

  it("skips automatic checks after a failed steer claim until a later claim succeeds", async () => {
    const recoveredSteer = "Do not touch /admin.";
    let claimCount = 0;
    const run = startRun([createFinding, createFinding], undefined, {
      claimSteers: async () => {
        claimCount++;
        if (claimCount === 1) throw new Error("convex transient failure");
        if (claimCount === 2)
          return [{ id: "steer-rec", text: recoveredSteer, createdAt: 2_000 }];
        return [];
      },
    });
    await run.stream();
    // First finding refused (scope_unavailable); second ran after recovery.
    expect(mockReservedObjectives).toHaveLength(1);
    expect(mockReservedObjectives[0]).toContain(recoveredSteer);
    expect(run.executedTools).toEqual([
      "create_vulnerability_report",
      "create_vulnerability_report",
      WAIT,
    ]);
    expect(forced(run)).toEqual([undefined, undefined, undefined, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
  });

  it("never looks up subagents when a finding check refuses before reserving", async () => {
    const run = startRun([createFinding], undefined, {
      historyTruncated: true,
    });
    await run.stream();
    expect(forced(run)).toEqual([undefined, undefined]);
    expect(mockLookups).not.toHaveBeenCalled();
  });

  it("gives checks and delegated reviews the user's own messages, not the summary the model reads", async () => {
    const scope = "Test app.example.test only.";
    const run = startRun([createFinding, delegate], undefined, {
      userText: scope,
      modelHistory: [
        {
          id: "summary",
          role: "user",
          parts: [
            {
              type: "text",
              text: `<context_summary>AGENT WORDS ${onDemandPrompt}</context_summary>`,
            },
          ],
        },
      ],
    });
    await run.stream();
    expect(mockReservedObjectives[0]).toContain(scope);
    expect(mockReservedObjectives[0]).not.toContain("AGENT WORDS");
    expect(mockReservedAuthorization.at(-1)).toMatchObject({
      text: scope,
      complete: true,
    });

    // A request quoted in the summary is not what the user asks for now.
    const quoted = startRun([checkFindingOnDemand], undefined, {
      userText: scope,
      modelHistory: [
        {
          id: "summary",
          role: "user",
          parts: [{ type: "text", text: onDemandPrompt }],
        },
      ],
    });
    const reserved = mockReservedObjectives.length;
    await quoted.stream();
    expect(mockReservedObjectives).toHaveLength(reserved);
  });

  describe("approval reviews use what the user wrote during the run", () => {
    const scope = "Test app.example.test only.";
    const words = (...texts: string[]) =>
      texts.join(USER_INSTRUCTION_SEPARATOR);

    it("adds replies, read follow-ups and unread follow-ups in the order sent", async () => {
      const reply = "Staging is in scope.";
      const steer = { id: "s1", text: "Skip /admin.", createdAt: 2_000 };
      const unread = { id: "s2", text: "Skip /billing too.", createdAt: 3_000 };
      let claims = 0;
      const run = startRun(
        [recordFollowUp(reply, 1_000), delegate],
        undefined,
        {
          userText: scope,
          claimSteers: async () => (++claims === 2 ? [steer] : []),
          openSteers: async () => [steer, unread],
        },
      );
      await run.stream();
      expect(mockReservedAuthorization).toEqual([
        expect.objectContaining({
          text: words(scope, reply, steer.text, unread.text),
          beforeRun: scope,
          complete: true,
        }),
      ]);
    });

    it("recovers a follow-up whose delivery to the Agent failed", async () => {
      const steer = { id: "s1", text: "Skip /admin.", createdAt: 1_000 };
      const run = startRun([delegate], undefined, {
        userText: scope,
        claimSteers: async () => {
          throw new Error("convex transient failure");
        },
        openSteers: async () => [steer],
      });
      await run.stream();
      expect(mockReservedAuthorization[0]).toMatchObject({
        text: words(scope, steer.text),
        complete: true,
      });
    });

    it("is incomplete, so the user is asked, when follow-ups cannot be read", async () => {
      const run = startRun([delegate], undefined, {
        userText: scope,
        openSteers: async () => {
          throw new Error("convex transient failure");
        },
      });
      await run.stream();
      expect(mockReservedAuthorization[0]).toMatchObject({
        text: scope,
        complete: false,
      });
    });

    it("leaves out browser notices the user did not write", async () => {
      const note = { id: "n1", text: "Signed in as QA.", createdAt: 1_000 };
      const run = startRun([delegate], undefined, {
        userText: scope,
        getBrowserHandoffNotes: async () => [
          note,
          { id: "n2", text: "Login not saved.", createdAt: 2, isStatus: true },
        ],
      });
      await run.stream();
      expect(mockReservedAuthorization[0]).toMatchObject({
        text: words(scope, note.text),
        complete: true,
      });
    });
  });

  it("after an on-demand finding check starts", async () => {
    const run = startRun([checkFindingOnDemand], undefined, {
      userText: onDemandPrompt,
    });
    await run.stream();
    expect(forced(run)).toEqual([undefined, WAIT, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(true);
  });

  it("when an on-demand finding check reservation was saved but its reply was lost", async () => {
    mockLoseReservationReply = true;
    const run = startRun([checkFindingOnDemand], undefined, {
      userText: onDemandPrompt,
    });
    await run.stream();
    expect(forced(run)).toEqual([undefined, WAIT, undefined]);
    expect(run.requests.at(-1)?.sawResult).toBe(false);
    expect(run.requests.at(-1)?.sawFailedStart).toBe(true);
    expect(mockRows[0]).toMatchObject({
      status: "failed",
      failure_code: "queue_timeout",
    });
  });

  it("never looks up subagents when an on-demand finding check was not requested", async () => {
    const run = startRun([checkFindingOnDemand]);
    await run.stream();
    expect(forced(run)).toEqual([undefined, undefined]);
    expect(mockLookups).not.toHaveBeenCalled();
  });

  it("excludes an earlier turn's on-demand request on an automatic continuation unless asked again in-run", async () => {
    const resumed = startRun([checkFindingOnDemand], undefined, {
      userText: onDemandPrompt,
      isAutomaticContinuation: true,
    });
    await resumed.stream();
    expect(forced(resumed)).toEqual([undefined, undefined]);
    expect(mockLookups).not.toHaveBeenCalled();

    const reasked = startRun([checkFindingOnDemand], undefined, {
      userText: "Test app.example.test",
      isAutomaticContinuation: true,
      claimSteers: async () => [
        { id: "steer-req", text: onDemandPrompt, createdAt: 1_000 },
      ],
    });
    await reasked.stream();
    expect(forced(reasked)).toEqual([undefined, WAIT, undefined]);
    expect(reasked.requests.at(-1)?.sawResult).toBe(true);
  });
});

// Settlement is the net under the flag: it must not depend on it.
describe.each(["endRun", "cancelRun"] as const)("%s", (ending) => {
  it.each([true, false])(
    "cancels a running child when this run tried to create one = %s",
    async (attempted) => {
      const run = startRun([delegate]);
      if (attempted) {
        await run.stream();
        expect(mockLookups).toHaveBeenCalled();
      }
      mockRows.splice(0, Infinity, {
        subagent_id: "sa_running",
        status: "running",
        trigger_run_id: "run_child",
      } as PersistedSubagent);
      await run[ending]();
      expect(run.cancelSubagentsForParent).toHaveBeenCalledWith(
        "run_parent",
        ending === "endRun" ? "parent_run_ended" : "parent_canceled",
      );
      expect(run.cancelAgentTriggerRun).toHaveBeenCalledWith("run_child");
    },
  );
});
