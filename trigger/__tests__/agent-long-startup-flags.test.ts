/** @jest-environment node */

import fs from "node:fs";
import path from "node:path";
import { PostHog } from "posthog-node";
import ts from "typescript";
import { captureAgentRun } from "@/lib/api/chat-logger";
import { AGENT_BUDGET_FINISH_FLAG } from "@/lib/chat/agent-budget-handoff";
import * as checkpoint from "@/lib/chat/agent-runtime-checkpoint";
import { AGENT_PRUNE_REPLAY_FLAG } from "@/lib/chat/compaction/prune-replay";
import * as bounty from "@/lib/findings/bounty-policy";
import * as independentCheck from "@/lib/findings/independent-check-policy";
import * as occurrences from "@/lib/findings/project-occurrences-policy";
import * as recall from "@/lib/notes/recall";
import * as server from "@/lib/posthog/server";
import * as savedLogins from "@/lib/saved-logins/shared/policy";
import { hasSavedLoginRuntimeIsolation } from "@/lib/security/saved-login-runtime-isolation";

// The pinned SDK with a fake network, so its request count, failure handling
// and exposure events are the real ones.
type Reply = Record<string, { enabled: boolean; failed?: boolean }> | number;
const flagRequests: { user: string; keys: string[] }[] = [];
const captureRequests: string[] = [];
let reply: (keys: string[]) => Reply | Promise<Reply>;
const mockClient = new PostHog("test-project-key", {
  host: "https://posthog.test",
  flushAt: 1,
  flushInterval: 0,
  featureFlagsRequestMaxRetries: 0,
  fetch: async (url, options) => {
    const answer = (status: number, body: object) => ({
      status,
      text: async () => JSON.stringify(body),
      json: async () => body,
    });
    if (!url.includes("/flags")) {
      captureRequests.push(url);
      return answer(200, {});
    }
    const request = JSON.parse(options.body as string);
    const keys: string[] = request.flag_keys_to_evaluate;
    flagRequests.push({ user: request.distinct_id, keys });
    const flags = await reply(keys);
    if (typeof flags === "number") return answer(flags, {});
    return answer(200, {
      flags: Object.fromEntries(
        Object.entries(flags).map(([key, flag]) => [key, { key, ...flag }]),
      ),
    });
  },
});
jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: () => mockClient,
}));
jest.mock("@/lib/db/actions", () => ({}));

const NOTES = recall.NOTES_RELEVANT_RECALL_FLAG;
const CHECKPOINT = checkpoint.AGENT_RUNTIME_CHECKPOINT_FLAG;
const PROJECT = occurrences.FINDING_PROJECT_OCCURRENCES_FLAG;
const LATE = [
  independentCheck.FINDING_INDEPENDENT_CHECK_FLAG,
  savedLogins.SAVED_TEST_LOGINS_FLAG,
  bounty.FINDING_BOUNTY_REPORT_FLAG,
  AGENT_PRUNE_REPLAY_FLAG,
  PROJECT,
];
const BUDGET = AGENT_BUDGET_FINISH_FLAG;

// Execute the worker's own flag and message-preparation statements in source
// order without loading the Trigger SDK/services.
const source = ts.createSourceFile(
  "agent-long.ts",
  fs.readFileSync(path.resolve(__dirname, "../agent-long.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const DECLARATIONS = new Set([
  "notesEnabled",
  "earlyRunFlags",
  "notesRecallAssignment",
  "budgetFinishEligible",
  "lateRunFlags",
  "findingCheckAssignment",
  "savedLoginAssignment",
  "findingBountyReportAssignment",
  "projectFindingsAssignment",
  "pruneReplayAssignment",
  "budgetFinishDecision",
  "runtimeCheckpoint",
]);
const statements: string[] = [];
let streamState = "";
function visit(node: ts.Node) {
  if (ts.isVariableStatement(node)) {
    const [{ name, initializer }] = node.declarationList.declarations;
    if (
      DECLARATIONS.has(name.getText(source)) ||
      initializer?.getText(source).startsWith("await processChatMessages(")
    )
      statements.push(node.getText(source));
  }
  if (
    ts.isExpressionStatement(node) &&
    node.getText(source).startsWith("state.pruneReplay =")
  )
    streamState = node.getText(source);
  ts.forEachChild(node, visit);
}
visit(source);
if (statements.length !== DECLARATIONS.size + 1 || !streamState)
  throw new Error("Agent startup flags not found");
const body = ts.transpileModule(
  `return (async () => {
    ${statements.join("\n")}
    await accountChecks();
    const state = {};
    ${streamState}
    return {
      notesRecall: await notesRecallAssignment,
      findingCheck: await findingCheckAssignment,
      savedLogins: await savedLoginAssignment,
      bountyReport: await findingBountyReportAssignment,
      projectFindings: await projectFindingsAssignment,
      pruneReplay: state.pruneReplay.assignment,
      budgetFinish: await budgetFinishDecision,
      runtimeCheckpoint: runtimeCheckpoint.enabled,
    };
  })();`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

const allOn = (keys: string[]): Reply =>
  Object.fromEntries(keys.map((key) => [key, { enabled: true }]));
const ALL_ON = {
  notesRecall: true,
  findingCheck: true,
  savedLogins: true,
  bountyReport: true,
  projectFindings: true,
  pruneReplay: true,
  budgetFinish: true,
  runtimeCheckpoint: true,
};
const UNKNOWN = {
  notesRecall: false,
  findingCheck: false,
  savedLogins: false,
  bountyReport: false,
  projectFindings: false,
  pruneReplay: null,
  budgetFinish: null,
  runtimeCheckpoint: false,
};

/** Message preparation and the later account checks take 150 ms each. */
async function start({
  goal = false,
  scheduled = false,
  notes = true,
  project = true,
  subscription = "pro",
  subagentsEnabled = true,
  userId = "user-1",
  stop = new AbortController(),
  processChatMessages = () => after(150, {}),
}: {
  goal?: boolean;
  scheduled?: boolean;
  notes?: boolean;
  project?: boolean;
  subscription?: "free" | "pro";
  subagentsEnabled?: boolean;
  userId?: string;
  stop?: AbortController;
  processChatMessages?: () => Promise<object>;
} = {}): Promise<typeof ALL_ON & { elapsedMs: number }> {
  const dependencies = {
    ...checkpoint,
    ...bounty,
    ...independentCheck,
    ...occurrences,
    ...recall,
    ...server,
    ...savedLogins,
    AGENT_BUDGET_FINISH_FLAG,
    AGENT_PRUNE_REPLAY_FLAG,
    hasSavedLoginRuntimeIsolation,
    subagentsEnabled,
    createAgentRuntimeCheckpoint: (options: object) => options,
    processChatMessages,
    accountChecks: () => after(150, undefined),
    isDesktopPreference: () => false,
    userId,
    activeGoal: goal ? { generation: 1 } : null,
    payload: scheduled ? { scheduledRun: {} } : {},
    userStopSignal: stop,
    userCustomization: { include_notes: notes },
    projectContext: project ? { projectId: "project-1" } : {},
    agentLongMaxDurationMs: 1_000,
    runtimeBudget: {},
    ctx: { run: { id: "run-1" } },
    chatId: "chat-1",
    messagesForProcessing: [],
    mode: "agent",
    subscription,
    uploadBasePath: undefined,
    selectedModelOverride: undefined,
    extraUsageAvailable: false,
    sandboxPreference: "e2b",
    directGlmVisionEnabled: false,
  };
  const startedAt = Date.now();
  const flags = await new Function(...Object.keys(dependencies), body)(
    ...Object.values(dependencies),
  );
  return { ...flags, elapsedMs: Date.now() - startedAt };
}

const requestedKeys = () => flagRequests.map(({ keys }) => keys);
const unhandled = jest.fn();

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["setImmediate"] });
  flagRequests.length = 0;
  captureRequests.length = 0;
  reply = (keys) => after(100, allOn(keys));
  unhandled.mockReset();
  process.on("unhandledRejection", unhandled);
});

afterEach(async () => {
  // Node reports an unhandled rejection only after the microtask queue drains.
  await new Promise((resolve) => setImmediate(resolve));
  process.off("unhandledRejection", unhandled);
  jest.useRealTimers();
  expect(unhandled).not.toHaveBeenCalled();
});

it("asks twice instead of once per flag, without adding a wait or an exposure", async () => {
  const startup = start();
  await jest.runAllTimersAsync();

  // 300 ms is the surrounding work alone.
  expect(await startup).toEqual({ ...ALL_ON, elapsedMs: 300 });
  expect(flagRequests).toEqual([
    { user: "user-1", keys: [NOTES, CHECKPOINT] },
    { user: "user-1", keys: [...LATE, BUDGET] },
  ]);
  await mockClient.flush();
  expect(captureRequests).toEqual([]);

  // Control: the SDK's default read does send one through this client.
  reply = allOn;
  await server.getPostHogBooleanFlagDecisionForUser(BUDGET, "user-1");
  await mockClient.flush();
  expect(captureRequests).toHaveLength(1);
});

it.each([
  ["a goal", { goal: true }, [[NOTES], LATE]],
  [
    "a scheduled run",
    { scheduled: true },
    [
      [NOTES, CHECKPOINT],
      LATE.filter(
        (flag) => flag !== independentCheck.FINDING_INDEPENDENT_CHECK_FLAG,
      ),
    ],
  ],
  [
    "a free run",
    { subscription: "free" as const },
    [
      [NOTES, CHECKPOINT],
      [
        ...LATE.filter(
          (flag) => flag !== independentCheck.FINDING_INDEPENDENT_CHECK_FLAG,
        ),
        BUDGET,
      ],
    ],
  ],
  [
    "a run without subagents",
    { subagentsEnabled: false },
    [
      [NOTES, CHECKPOINT],
      [
        ...LATE.filter(
          (flag) => flag !== independentCheck.FINDING_INDEPENDENT_CHECK_FLAG,
        ),
        BUDGET,
      ],
    ],
  ],
  ["notes off", { notes: false }, [[CHECKPOINT], [...LATE, BUDGET]]],
  ["a goal with notes off", { goal: true, notes: false }, [LATE]],
  [
    "a chat outside a project",
    { project: false },
    [
      [NOTES, CHECKPOINT],
      [...LATE.filter((flag) => flag !== PROJECT), BUDGET],
    ],
  ],
  ["a blank user ID", { userId: " " }, []],
])("asks only for the flags %s uses", async (_, run, expected) => {
  const startup = start(run);
  await jest.runAllTimersAsync();
  const flags = await startup;
  const asked = expected.flat();

  expect(requestedKeys()).toEqual(expected);
  expect(flags.notesRecall).toBe(asked.includes(NOTES));
  expect(flags.runtimeCheckpoint).toBe(asked.includes(CHECKPOINT));
  expect(flags.projectFindings).toBe(asked.includes(PROJECT));
  expect(flags.pruneReplay).toBe(
    asked.includes(AGENT_PRUNE_REPLAY_FLAG) || null,
  );
  // Undefined leaves the run out of budget-finish reporting; null is unknown.
  expect(flags.budgetFinish).toBe(
    "goal" in run || "scheduled" in run
      ? undefined
      : asked.includes(BUDGET) || null,
  );
});

it.each([
  ["failed on the server", { [BUDGET]: { enabled: false, failed: true } }],
  ["missing from the answer", {}],
])(
  "keeps a flag that is %s unknown without affecting the others",
  async (_, budget) => {
    reply = (keys) => ({
      ...allOn(keys.filter((key) => key !== BUDGET)),
      ...(keys.includes(BUDGET) && budget),
    });
    const startup = start();
    await jest.runAllTimersAsync();
    const flags = await startup;
    expect(flags).toMatchObject({ ...ALL_ON, budgetFinish: null });

    const capture = jest.fn();
    captureAgentRun({
      posthog: { capture } as never,
      userId: "user-1",
      chatId: "chat-1",
      mode: "agent",
      subscription: "pro",
      sandboxInfo: null,
      outcome: "success",
      selectedModel: "agent-model",
      budgetFinishAssignment: flags.budgetFinish,
    });
    expect(capture.mock.calls[0][0].properties.budget_finish_assignment).toBe(
      "unknown",
    );
  },
);

it("reports an explicit off as false", async () => {
  reply = (keys) =>
    Object.fromEntries(keys.map((key) => [key, { enabled: false }]));
  const startup = start();
  await jest.runAllTimersAsync();
  expect(await startup).toMatchObject({
    ...UNKNOWN,
    budgetFinish: false,
    pruneReplay: false,
  });
});

it.each([
  ["an error status", () => 500],
  ["a network failure", () => Promise.reject(new Error("unavailable"))],
])("continues with every flag unknown after %s", async (_, failure) => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  reply = failure;
  const startup = start();
  await jest.runAllTimersAsync();
  expect(await startup).toMatchObject(UNKNOWN);
});

it("waits at most 1 s in total for flags that never arrive", async () => {
  reply = () => new Promise(() => {});
  const startup = start({ processChatMessages: async () => ({}) });
  await jest.advanceTimersByTimeAsync(1_150);
  // The limit, then the 150 ms of account checks.
  expect(await startup).toEqual({ ...UNKNOWN, elapsedMs: 1_150 });
});

it("ends both waits at once on Stop", async () => {
  reply = () => new Promise(() => {});
  const stop = new AbortController();
  const startup = start({ stop, processChatMessages: async () => ({}) });
  await jest.advanceTimersByTimeAsync(10);
  stop.abort();
  await jest.advanceTimersByTimeAsync(150);
  expect(await startup).toEqual({ ...UNKNOWN, elapsedMs: 160 });
});

it("asks for nothing more when the run ends during message preparation", async () => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  reply = () => Promise.reject(new Error("unavailable"));
  const ended = new Error("no messages to process");
  const startup = expect(
    start({
      processChatMessages: async () => {
        await after(150, undefined);
        throw ended;
      },
    }),
  ).rejects.toBe(ended);
  await jest.runAllTimersAsync();
  await startup;
  expect(requestedKeys()).toEqual([[NOTES, CHECKPOINT]]);
});

it("leaves the bounty report tool's later check fresh", async () => {
  const startup = start();
  await jest.runAllTimersAsync();
  expect((await startup).bountyReport).toBe(true);

  reply = (keys) =>
    Object.fromEntries(keys.map((key) => [key, { enabled: false }]));
  await expect(bounty.isFindingBountyReportEnabled("user-1")).resolves.toBe(
    false,
  );
  expect(flagRequests).toHaveLength(3);
});
