import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isInputlessProviderContinuation } from "../agent-long-provider-continuation";

/** Run an actual agent-long task entry point without its worker registration. */
function taskEntry(name: string, dependencies: Record<string, unknown>) {
  const source = ts.createSourceFile(
    "agent-long.ts",
    fs.readFileSync(path.resolve(__dirname, "../agent-long.ts"), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  let entry: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === "agentLongTask" &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      const options = node.initializer.arguments[0];
      if (ts.isObjectLiteralExpression(options)) {
        const property = options.properties.find(
          (p) => ts.isPropertyAssignment(p) && p.name.getText(source) === name,
        );
        if (property && ts.isPropertyAssignment(property))
          entry = property.initializer;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!entry) throw new Error(`agent-long ${name} not found`);
  const body = ts.transpileModule(`return (${entry.getText(source)});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const withPredicate = { isInputlessProviderContinuation, ...dependencies };
  return new Function(...Object.keys(withPredicate), body)(
    ...Object.values(withPredicate),
  );
}

/** Any use of this dependency is a side effect the quiet path must not reach. */
const forbidden = (label: string) =>
  jest.fn(() => {
    throw new Error(`forbidden side effect: ${label}`);
  });

const PREVIOUS_RUN_ID = "run_cmowned0000000000000000a";

/** A valid app payload as the routes and dispatchers trigger it. */
function appPayload(extra: Record<string, unknown> = {}) {
  return {
    chatId: "CHAT_CANARY",
    userId: "USER_CANARY",
    subscription: "pro",
    approvalSessionId: "APPROVAL_CANARY",
    baseTodos: [],
    userLocation: { country: "US" },
    messages: [],
    ...extra,
  };
}

/**
 * The replacement Trigger Sessions sends after a dead run, built the way
 * v4.9.10 `ensureRunForSession` merges its overrides onto the base payload.
 */
function providerReplacement(base: Record<string, unknown> = appPayload()) {
  return JSON.parse(
    JSON.stringify({
      ...base,
      sessionId: "SESSION_CANARY",
      continuation: true,
      previousRunId: PREVIOUS_RUN_ID,
      message: undefined,
      messages: undefined,
      trigger: undefined,
    }),
  );
}

/** Real app flags that must neither enable nor defeat the provider path. */
const RETAINED_APP_FLAGS = {
  goalGeneration: 4,
  isAutoContinue: true,
  isAutomaticContinuation: true,
  resumeFromFinishReason: "length",
  resumeTrigger: "server",
  localAutoContinueOfRunId: "run_cmlocal00000000000000000a",
  regenerate: true,
  isNewChat: true,
};

afterEach(() => jest.restoreAllMocks());

describe("isInputlessProviderContinuation", () => {
  it("matches the serialized provider replacement, with or without retained app flags", () => {
    expect(isInputlessProviderContinuation(providerReplacement())).toBe(true);
    expect(
      isInputlessProviderContinuation(
        providerReplacement(appPayload(RETAINED_APP_FLAGS)),
      ),
    ).toBe(true);
    // Before serialization the stripped keys are present but undefined.
    expect(
      isInputlessProviderContinuation({
        ...appPayload(),
        sessionId: "SESSION_CANARY",
        continuation: true,
        previousRunId: PREVIOUS_RUN_ID,
        message: undefined,
        messages: undefined,
        trigger: undefined,
      }),
    ).toBe(true);
  });

  it.each([
    ["empty messages", appPayload()],
    ["one message", appPayload({ messages: [{ id: "m", role: "user" }] })],
    ["app flags with empty messages", appPayload(RETAINED_APP_FLAGS)],
    [
      "app flags without messages",
      { ...appPayload(RETAINED_APP_FLAGS), messages: undefined },
    ],
    [
      "provider markers with input-owning empty messages",
      { ...providerReplacement(), messages: [] },
    ],
    [
      "provider markers with a message",
      { ...providerReplacement(), message: { id: "m" } },
    ],
    [
      "provider markers with a submit trigger",
      { ...providerReplacement(), trigger: "submit-message" },
    ],
    ["null messages", { ...providerReplacement(), messages: null }],
    ["string continuation", { ...providerReplacement(), continuation: "true" }],
    ["numeric continuation", { ...providerReplacement(), continuation: 1 }],
    ["no continuation", { ...providerReplacement(), continuation: undefined }],
    ["no session", { ...providerReplacement(), sessionId: undefined }],
    ["empty session", { ...providerReplacement(), sessionId: "" }],
    ["numeric session", { ...providerReplacement(), sessionId: 7 }],
    ["no previous run", { ...providerReplacement(), previousRunId: undefined }],
    [
      "internal run id",
      { ...providerReplacement(), previousRunId: "cmowned0000000000000000a" },
    ],
    [
      "uppercase run id",
      {
        ...providerReplacement(),
        previousRunId: "run_CMOWNED0000000000000000A",
      },
    ],
    ["short run id", { ...providerReplacement(), previousRunId: "run_abc" }],
    [
      "padded run id",
      { ...providerReplacement(), previousRunId: ` ${PREVIOUS_RUN_ID}` },
    ],
    ["null payload", null],
    ["string payload", "continuation"],
  ])("does not match %s", (_label, payload) => {
    expect(isInputlessProviderContinuation(payload)).toBe(false);
  });
});

describe("agent-long run", () => {
  function run(dependencies: Record<string, unknown>) {
    return taskEntry("run", {
      triggerLogger: { info: jest.fn(), warn: forbidden("warn") },
      assertTriggerRunRegion: forbidden("region"),
      setConvexUrl: forbidden("convex"),
      DEFAULT_TRIGGER_RUN_REGION: "us-east-1",
      EUROPE_TRIGGER_RUN_REGION: "eu-central-1",
      ...dependencies,
    });
  }
  const options = {
    ctx: {
      run: { id: "run_cmcurrent000000000000000a", region: "us-east-1" },
      environment: { type: "PRODUCTION" },
      deployment: { version: "deployed-version" },
    },
    signal: new AbortController().signal,
  };

  it("ends an inputless provider replacement before any side effect, with one closed log", async () => {
    const info = jest.fn();
    const payload = providerReplacement(
      appPayload({ ...RETAINED_APP_FLAGS, convexUrl: "https://owned" }),
    );
    const before = JSON.stringify(payload);
    await expect(
      run({ triggerLogger: { info, warn: forbidden("warn") } })(
        payload,
        options,
      ),
    ).resolves.toBeUndefined();
    expect(JSON.stringify(payload)).toBe(before);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      "[agent-long] inputless provider continuation ended",
      {
        event: "agent_long_inputless_provider_continuation_ended",
        trigger_run_id: "run_cmcurrent000000000000000a",
      },
    );
    expect(JSON.stringify(info.mock.calls)).not.toMatch(
      /CANARY|PRIVATE|https:\/\/owned/,
    );
  });

  it.each([
    ["empty messages", appPayload(RETAINED_APP_FLAGS)],
    ["null messages", { ...providerReplacement(), messages: null }],
    ["no previous run", { ...providerReplacement(), previousRunId: undefined }],
  ])("keeps %s on the existing path", async (_label, payload) => {
    const info = jest.fn();
    const proceeded = new Error("reached region assertion");
    const assertTriggerRunRegion = jest.fn(() => {
      throw proceeded;
    });
    await expect(
      run({ triggerLogger: { info }, assertTriggerRunRegion })(
        payload,
        options,
      ),
    ).rejects.toBe(proceeded);
    expect(assertTriggerRunRegion).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
  });
});

describe("agent-long lifecycle hooks", () => {
  const ctx = {
    run: { id: "run_cmcurrent000000000000000a" },
    attempt: { number: 1 },
    deployment: { version: "deployed-version" },
  };
  const replacement = () => providerReplacement(appPayload(RETAINED_APP_FLAGS));

  it("onSuccess schedules no goal or queued follow-up for the replacement", async () => {
    const hook = taskEntry("onSuccess", {
      getAgentRunClockContext: forbidden("clock"),
      trace: { getActiveSpan: forbidden("span") },
      readAgentCgroupMemory: forbidden("cgroup"),
      scheduleGoalContinuation: forbidden("goal"),
      scheduleQueuedMessageDispatch: forbidden("queue"),
    });
    await expect(
      hook({ payload: replacement(), ctx }),
    ).resolves.toBeUndefined();
  });

  it("onSuccess still schedules both for an input-owning payload", async () => {
    const goal = jest.fn(async () => undefined);
    const queue = jest.fn(async () => undefined);
    const hook = taskEntry("onSuccess", {
      getAgentRunClockContext: () => undefined,
      trace: { getActiveSpan: () => undefined },
      readAgentCgroupMemory: () => ({}),
      scheduleGoalContinuation: goal,
      scheduleQueuedMessageDispatch: queue,
    });
    const payload = appPayload(RETAINED_APP_FLAGS);
    await hook({ payload, ctx });
    expect(goal).toHaveBeenCalledWith(
      { ...payload, goalWorkerVersion: "deployed-version" },
      ctx.run.id,
    );
    expect(queue).toHaveBeenCalledWith(payload, ctx.run.id);
  });

  it("onFailure settles no goal for the replacement", async () => {
    const hook = taskEntry("onFailure", {
      finishGoalRun: forbidden("finish goal"),
      goalConvex: forbidden("goal convex"),
      goalServiceKey: forbidden("service key"),
    });
    await expect(
      hook({ payload: replacement(), ctx }),
    ).resolves.toBeUndefined();
  });

  it("onFailure still fails an unsettled goal dispatch for an input-owning payload", async () => {
    const finishGoalRun = jest.fn(async () => false);
    const mutation = jest.fn(async () => undefined);
    const hook = taskEntry("onFailure", {
      finishGoalRun,
      goalConvex: () => ({ mutation }),
      goalServiceKey: () => "service-key",
      goalApi: { agentGoals: { failDispatch: "failDispatch" } },
    });
    await hook({ payload: appPayload(RETAINED_APP_FLAGS), ctx });
    expect(finishGoalRun).toHaveBeenCalledTimes(1);
    expect(mutation).toHaveBeenCalledWith(
      "failDispatch",
      expect.objectContaining({ generation: 4 }),
    );
  });

  it("onCancel touches no goal or run cleanup for the replacement", async () => {
    const hook = taskEntry("onCancel", {
      runCleanupMap: {
        get: forbidden("cleanup"),
        delete: forbidden("cleanup"),
      },
      finishGoalRun: forbidden("finish goal"),
      triggerLogger: { warn: forbidden("warn") },
    });
    await expect(
      hook({ payload: replacement(), ctx, runPromise: Promise.resolve() }),
    ).resolves.toBeUndefined();
  });

  it("onCancel still settles the goal for an input-owning payload", async () => {
    const finishGoalRun = jest.fn(async () => true);
    const get = jest.fn(() => undefined);
    const hook = taskEntry("onCancel", {
      runCleanupMap: { get },
      finishGoalRun,
      triggerLogger: { warn: jest.fn() },
    });
    await hook({
      payload: appPayload(RETAINED_APP_FLAGS),
      ctx,
      runPromise: Promise.resolve(),
    });
    expect(get).toHaveBeenCalledWith(ctx.run.id);
    expect(finishGoalRun).toHaveBeenCalledWith(
      expect.objectContaining({ goalGeneration: 4 }),
      ctx.run.id,
      expect.objectContaining({ canceled: true }),
    );
  });
});
