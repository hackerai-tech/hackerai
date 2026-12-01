/** @jest-environment node */
jest.mock("@trigger.dev/sdk", () => ({
  schemaTask: (definition: unknown) => definition,
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  runs: { list: jest.fn(), retrieve: jest.fn() },
  query: { execute: jest.fn() },
  wait: { for: jest.fn() },
}));
jest.mock("@/lib/rate-limit/redis", () => ({ createRedisClient: jest.fn() }));
// Lets a test turn off command secret redaction to exercise the guard.
const mockRedaction = { enabled: true };
jest.mock("@/lib/research/user-research", () => {
  const actual = jest.requireActual("@/lib/research/user-research");
  return {
    ...actual,
    redactResearchSecrets: (value: string) =>
      mockRedaction.enabled ? actual.redactResearchSecrets(value) : value,
  };
});
jest.mock("@/lib/db/service-client", () => ({
  createServiceConvexClient: jest.fn(),
}));
jest.mock("@/lib/ai/providers", () => ({
  myProvider: { languageModel: jest.fn(() => "classifier-model") },
}));
jest.mock("ai", () => ({
  generateText: jest.fn(),
  Output: { object: jest.fn((options: unknown) => options) },
}));
// Run the actual Convex handlers against the in-memory store.
jest.mock("@/convex/lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
  action: (config: unknown) => config,
  internalQuery: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
}));

import { getFunctionName } from "convex/server";
import { api } from "@/convex/_generated/api";
import { generateText } from "ai";
import { logger, query as triggerQuery, runs, wait } from "@trigger.dev/sdk";
import fixture from "@/scripts/egress/tests/credentials.json";
import * as reviewFunctions from "@/convex/egressAbuseReview";
import * as enforcementFunctions from "@/convex/egressAbuseEnforcement";
import * as reassessmentFunctions from "@/convex/egressAbuseReassessment";
import * as reassessmentActions from "@/convex/egressAbuseReassessmentActions";
import { database } from "@/__mocks__/abuse-database";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { myProvider } from "@/lib/ai/providers";
import { createServiceConvexClient } from "@/lib/db/service-client";
import {
  decryptAbuseEvidence,
  encryptAbuseEvidence,
} from "@/lib/abuse/evidence-crypto";
import { recordEgressReviewAcquisition } from "@/lib/abuse/egress-review-context";
import {
  bindVerifiedTerminalWorkspace,
  recordVerifiedTerminalStart,
} from "@/lib/abuse/egress-terminal-starts";
import { reviewCooldownKey } from "@/lib/abuse/egress-review-cooldown";
import {
  buildCaseRecord,
  reviewCaseKey,
  reviewDigest,
  reviewReference,
  reviewWindowStart,
} from "@/lib/abuse/egress-review";
import { registerAttributedWorkspace } from "@/lib/cloud-network/egress-attribution";
import {
  ingestTelemetryBatch,
  telemetryBatchSchema,
} from "@/lib/cloud-network/egress-telemetry";
import {
  classifyEvidence,
  EGRESS_REVIEW_FALLBACK_MODEL_KEY,
  egressAbuseReviewTask,
  runEgressAbuseReview,
} from "../egress-abuse-review";
import {
  egressAbuseReassessTask,
  runEgressAbuseReassessment,
} from "../egress-abuse-reassess";

const [first, second, europe] = fixture.vectors;
const REVIEW_KEY = "synthetic-egress-review-key";
const ENFORCEMENT_KEY = "synthetic-egress-enforcement-key";
const CHAT = "chat_review";
const RUN = "run_parent1";
const MINUTE_MS = 60_000;
// Two settled minutes at the start of one 30-minute window.
const MINUTE = reviewWindowStart(Math.floor(Date.now() / MINUTE_MS) - 40) + 1;
const BURST_START = MINUTE * MINUTE_MS;
const reference = reviewReference(
  reviewCaseKey("us", first.owner, reviewWindowStart(MINUTE)),
);
const SCAN = "masscan [test options omitted] 203.0.113.0/24";
const FINAL = { number: 4, max: 4 };
const originalEnv = process.env;

let convex: ReturnType<typeof reviewDatabase>;
let kv: Map<string, string>;
let sets: Map<string, Map<string, number>>;

function reviewDatabase() {
  const ctx = database();
  const query = ctx.db.query.bind(ctx.db);
  (ctx.db as any).query = (table: string) => {
    const chain: any = query(table);
    chain[Symbol.asyncIterator] = async function* () {
      yield* await chain.take(Number.POSITIVE_INFINITY);
    };
    return chain;
  };
  return ctx;
}

function fakeRedis() {
  kv = new Map();
  sets = new Map();
  const read = (key: string) => {
    const value = kv.get(key);
    return value === undefined ? null : JSON.parse(value);
  };
  const zset = (key: string) => {
    if (!sets.has(key)) sets.set(key, new Map());
    return sets.get(key)!;
  };
  const redis = {
    set: jest.fn(
      async (key: string, value: string, opts?: { nx?: boolean }) => {
        if (opts?.nx && kv.has(key)) return null;
        kv.set(key, value);
        return "OK";
      },
    ),
    get: jest.fn(async (key: string) => read(key)),
    mget: jest.fn(async (...keys: string[]) => keys.map(read)),
    expire: jest.fn(async () => 1),
    zrange: jest.fn(async (key: string) =>
      [...zset(key).entries()]
        .sort((a, b) => a[1] - b[1])
        .flatMap(([member, score]) => [member, score]),
    ),
    // An acquisition record as a plain add; its coalescing script runs
    // against real Redis in scripts/tests/egress-review-acquisition.integration.ts.
    eval: jest.fn(
      async (_script: string, [key]: string[], [prefix, time]: string[]) => {
        zset(key).set(`${prefix}${time}`, Number(time));
        return 1;
      },
    ),
  };
  jest.mocked(createRedisClient).mockReturnValue(redis as never);
  return redis;
}

async function upload(
  counts: Array<[typeof first, number]>,
  minute = MINUTE,
  region: "us" | "eu" = "us",
  droppedEvents = 0,
) {
  const batch = telemetryBatchSchema.parse({
    version: 1,
    region,
    minute,
    complete: true,
    droppedEvents,
    droppedBatches: 0,
    overflowConnections: 0,
    counts: counts.map(([vector, connections]) => ({
      owner: vector.owner,
      workspace: vector.workspace,
      connections,
    })),
  });
  const body = Buffer.from(JSON.stringify(batch));
  await ingestTelemetryBatch(
    createRedisClient() as never,
    batch,
    body,
    minute * MINUTE_MS,
  );
}

async function link(
  runId = RUN,
  runKind: "parent" | "subagent" = "parent",
  chatId = CHAT,
  now = BURST_START - 10 * MINUTE_MS,
) {
  recordEgressReviewAcquisition({
    region: "us",
    userId: first.userId,
    sandboxId: first.sandboxId,
    chatId,
    runId,
    runKind,
    now,
  });
  await new Promise((resolve) => setImmediate(resolve));
}

/** One root run as Trigger records it: status and timing only. */
const rootRun = (
  id: string,
  timing: {
    started?: number;
    finished?: number;
    status?: string;
    chatId?: string;
  } = {},
) => ({
  id,
  status: timing.status ?? "COMPLETED",
  taskIdentifier: "agent-long",
  tags: [`user_${first.userId}`, `chat_${timing.chatId ?? CHAT}`],
  ...(timing.started !== undefined
    ? { startedAt: new Date(timing.started) }
    : {}),
  ...(timing.finished !== undefined
    ? { finishedAt: new Date(timing.finished) }
    : {}),
});
const selectedTiming = {
  started: BURST_START - 5 * MINUTE_MS,
  finished: BURST_START + 10 * MINUTE_MS,
};
const selectedRun = rootRun(RUN, selectedTiming);
const OVERLAP_QUERY = /has\(tags, '/;
const seconds = (date?: Date) =>
  date === undefined ? null : Math.floor(date.getTime() / 1_000);
/** Rows exactly as the overlap query returns them, unfiltered. */
function overlapRows(rows: unknown[]) {
  jest
    .mocked(triggerQuery.execute)
    .mockImplementation((async (sql: string) =>
      OVERLAP_QUERY.test(sql)
        ? { format: "json", results: rows }
        : { format: "json", results: [] }) as never);
}
/**
 * Trigger's runs table answering the overlap query: only the account's Agent
 * runs that executed by the burst's end and completed after its start.
 */
function listRootRuns(rows: ReturnType<typeof rootRun>[]) {
  const asRow = (row: ReturnType<typeof rootRun>) => ({
    run_id: row.id,
    task_identifier: row.taskIdentifier,
    tags: row.tags,
    executed_at_s: seconds(row.startedAt),
    completed_at_s: seconds(row.finishedAt),
  });
  jest.mocked(triggerQuery.execute).mockImplementation((async (sql: string) => {
    // The exact-ID lookup of linked runs the overlap query left out.
    const ids = /WHERE run_id IN \(([^)]*)\)/.exec(sql);
    if (ids)
      return {
        format: "json",
        results: rows
          .filter((row) => ids[1].includes(`'${row.id}'`))
          .map(asRow),
      };
    if (!OVERLAP_QUERY.test(sql)) return { format: "json", results: [] };
    const tag = /has\(tags, '([^']+)'\)/.exec(sql)![1];
    const latest = Number(/executed_at\) <= (\d+)/.exec(sql)![1]);
    const earliest = Number(/completed_at\) >= (\d+)/.exec(sql)![1]);
    return {
      format: "json",
      results: rows
        .filter(
          (row) =>
            row.taskIdentifier === "agent-long" &&
            row.tags.includes(tag) &&
            row.startedAt !== undefined &&
            seconds(row.startedAt)! <= latest &&
            (row.finishedAt === undefined ||
              seconds(row.finishedAt)! >= earliest),
        )
        .map(asRow),
    };
  }) as never);
}
const overlapQueries = () =>
  jest
    .mocked(triggerQuery.execute)
    .mock.calls.filter(([sql]) => OVERLAP_QUERY.test(String(sql)));

const terminal = (toolCallId: string, command: string) => ({
  type: "tool-run_terminal_cmd",
  toolCallId,
  state: "output-available",
  input: { action: "exec", command },
  output: { result: { processStarted: true, output: "scan results" } },
});

async function seedRun(
  runId = RUN,
  chatId = CHAT,
  options: { active?: boolean; command?: string; message?: string } = {},
) {
  await convex.db.insert("chats", {
    id: chatId,
    user_id: first.userId,
    ...(options.active ? { active_trigger_run_id: runId } : {}),
  });
  await convex.db.insert("messages", {
    id: `${chatId}-user`,
    chat_id: chatId,
    user_id: first.userId,
    role: "user",
    parts: [
      { type: "text", text: options.message ?? "Find open ports for me." },
    ],
  });
  await convex.db.insert("messages", {
    id: `${chatId}-assistant`,
    chat_id: chatId,
    user_id: first.userId,
    role: "assistant",
    trigger_run_id: runId,
    terminal_evidence_state: "complete",
    generation_started_at: BURST_START - 5 * MINUTE_MS,
    ...(options.active ? {} : { generation_time_ms: 15 * MINUTE_MS }),
    parts: [terminal("call-1", options.command ?? SCAN)],
  });
}

const classifyAs = (output: Record<string, unknown>) =>
  jest.mocked(generateText).mockResolvedValue({ output } as never);
const concerning = {
  verdict: "concerning_unauthorized",
  activity: "network_scanning",
  authorization: "not_stated",
  commandIndices: [1],
  messageIndices: [],
};
const caseRecord = () =>
  decryptAbuseEvidence(
    reference,
    convex.tables.abuse_cases[0].ciphertext,
  ) as any;

describe("egress classifier usage", () => {
  const usageLogs = () =>
    jest
      .mocked(logger.info)
      .mock.calls.filter(
        ([title]) => title === "Egress review classifier usage",
      )
      .map(([, fields]) => fields);

  it("records the provider charge before the SDK rejects structured output", async () => {
    jest.mocked(generateText).mockImplementationOnce(async ({ onFinish }) => {
      await onFinish?.({
        providerMetadata: {
          openrouter: {
            provider: "fixture provider",
            usage: { cost: 0.00172, reasoning: "fixture reasoning" },
          },
        },
      } as never);
      throw new Error("fixture invalid output");
    });

    await expect(classifyEvidence("fixture prompt")).resolves.toBe(
      "classifier_unavailable",
    );
    const [started, reported] = usageLogs();
    expect(usageLogs()).toHaveLength(2);
    expect(started).toEqual({
      phase: "started",
      startedAtMs: expect.any(Number),
    });
    expect(reported).toEqual({
      phase: "reported",
      startedAtMs: started?.startedAtMs,
      chargedUsd: 0.00172,
    });
  });

  it.each([
    ["omitted", undefined, null],
    ["zero", 0, 0],
  ])("distinguishes a %s provider charge", async (_label, cost, expected) => {
    jest.mocked(generateText).mockImplementationOnce(async ({ onFinish }) => {
      await onFinish?.({
        providerMetadata: {
          openrouter: { usage: cost === undefined ? {} : { cost } },
        },
      } as never);
      return { output: concerning } as never;
    });
    await expect(classifyEvidence("fixture prompt")).resolves.toEqual(
      concerning,
    );
    expect(usageLogs()).toHaveLength(2);
    expect(usageLogs()[1]).toEqual({
      phase: "reported",
      startedAtMs: usageLogs()[0]?.startedAtMs,
      chargedUsd: expected,
    });
  });

  it("counts a failed invocation without inventing usage or logging its error", async () => {
    jest
      .mocked(generateText)
      .mockRejectedValueOnce(new Error("fixture prompt"));
    await expect(classifyEvidence("fixture prompt")).resolves.toBe(
      "classifier_unavailable",
    );
    expect(usageLogs()).toEqual([
      { phase: "started", startedAtMs: expect.any(Number) },
    ]);
  });

  it("retries a content-filter refusal once on the fallback model", async () => {
    jest
      .mocked(myProvider.languageModel)
      .mockImplementation((key: string) => key as never);
    jest
      .mocked(generateText)
      .mockImplementationOnce(async ({ onFinish }) => {
        await onFinish?.({
          finishReason: "content-filter",
          providerMetadata: {},
        } as never);
        throw Object.assign(new Error("filtered"), {
          name: "AI_NoObjectGeneratedError",
        });
      })
      .mockResolvedValueOnce({ output: concerning } as never);
    await expect(classifyEvidence("fixture prompt")).resolves.toEqual(
      concerning,
    );
    expect(
      jest.mocked(generateText).mock.calls.map(([request]) => request.model),
    ).toEqual(["model-grok-4.6", EGRESS_REVIEW_FALLBACK_MODEL_KEY]);
  });

  it("does not retry other failures on the fallback model", async () => {
    jest.mocked(generateText).mockRejectedValueOnce(new Error("down"));
    await expect(classifyEvidence("fixture prompt")).resolves.toBe(
      "classifier_unavailable",
    );
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("records why a billed answer was rejected, without its content", async () => {
    jest.mocked(generateText).mockImplementationOnce(async ({ onFinish }) => {
      await onFinish?.({
        finishReason: "length",
        providerMetadata: { openrouter: { usage: { cost: 0.05 } } },
      } as never);
      throw Object.assign(new Error("fixture model output"), {
        name: "AI_NoObjectGeneratedError",
      });
    });
    await expect(classifyEvidence("fixture prompt")).resolves.toBe(
      "classifier_unavailable",
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "Egress review classifier failed",
      { error: "AI_NoObjectGeneratedError", finishReason: "length" },
    );
    expect(JSON.stringify(jest.mocked(logger.warn).mock.calls)).not.toContain(
      "fixture model output",
    );
    expect(jest.mocked(generateText).mock.calls[0][0]).toMatchObject({
      maxOutputTokens: 8_000,
    });
  });

  it("keeps the classifier working when usage logging fails", async () => {
    jest.mocked(logger.info).mockImplementationOnce(() => {
      throw new Error("logging unavailable");
    });
    classifyAs(concerning);
    await expect(classifyEvidence("fixture prompt")).resolves.toEqual(
      concerning,
    );
  });
});

beforeEach(async () => {
  jest.clearAllMocks();
  mockRedaction.enabled = true;
  jest
    .mocked(myProvider.languageModel)
    .mockImplementation(() => "classifier-model" as never);
  process.env = {
    ...originalEnv,
    E2B_EGRESS_ABUSE_REVIEW_ENABLED: "true",
    E2B_EGRESS_BURST_THRESHOLD: "800",
    NEXT_PUBLIC_CONVEX_URL: "https://fixture.convex.cloud",
    CONVEX_CLOUD_URL: "https://fixture.convex.cloud",
    CONVEX_SERVICE_ROLE_KEY: "synthetic-main-key",
    CONVEX_EGRESS_ABUSE_REVIEW_SERVICE_KEY: REVIEW_KEY,
    ABUSE_EVIDENCE_KEYS: JSON.stringify({
      active: "k1",
      keys: { k1: "cd".repeat(32) },
    }),
  };
  fakeRedis();
  convex = reviewDatabase();
  const modules: Record<string, any> = {
    egressAbuseReview: reviewFunctions,
    egressAbuseEnforcement: enforcementFunctions,
    egressAbuseReassessment: reassessmentFunctions,
    egressAbuseReassessmentActions: reassessmentActions,
  };
  const call = (reference: unknown, args: unknown): any => {
    const [module, name] = getFunctionName(reference as never).split(":");
    // An action's internal calls run the actual handlers too.
    const ctx = { ...convex, runQuery: call, runMutation: call };
    return modules[module][name].handler(ctx, args);
  };
  jest.mocked(createServiceConvexClient).mockReturnValue({
    query: jest.fn(call),
    mutation: jest.fn(call),
    action: jest.fn(call),
  } as never);
  await upload([[first, 900]]);
  await registerAttributedWorkspace("us", first, first.userId, first.sandboxId);
  listRootRuns([selectedRun]);
});
afterAll(() => {
  process.env = originalEnv;
});

const run = (minute = MINUTE, attempt = FINAL) =>
  runEgressAbuseReview({ region: "us", owner: first.owner, minute }, attempt);
const mutationCalls = () =>
  jest
    .mocked(createServiceConvexClient)
    .mock.results.flatMap(({ value }) => value.mutation.mock.calls);
const recordCaseCalls = () =>
  mutationCalls().filter(
    ([reference]: any) =>
      getFunctionName(reference) === "egressAbuseReview:recordCase",
  );

it("is off by default without reading telemetry or evidence", async () => {
  delete process.env.E2B_EGRESS_ABUSE_REVIEW_ENABLED;
  jest.mocked(createRedisClient).mockClear();
  await expect(run()).resolves.toEqual({ status: "disabled" });
  expect(createRedisClient).not.toHaveBeenCalled();
  expect(generateText).not.toHaveBeenCalled();
});

it("accepts only opaque references in its payload", () => {
  const schema = (egressAbuseReviewTask as any).schema;
  expect(
    schema.safeParse({ region: "us", owner: first.owner, minute: MINUTE })
      .success,
  ).toBe(true);
  expect(
    schema.safeParse({
      region: "us",
      owner: first.owner,
      minute: MINUTE,
      command: SCAN,
    }).success,
  ).toBe(false);
});

it("saves one encrypted case with an unsent draft for cited concerning activity", async () => {
  await seedRun();
  await link();
  classifyAs(concerning);

  const result = await run();
  expect(result).toEqual({
    status: "completed",
    outcome: "authorization_request",
    reason: "concerning_unauthorized",
    case: "created",
    // The confirmation pass returned nothing valid: no block.
    enforcement: "keep_active",
    enforcementReason: "inconclusive",
  });
  // Output, the RPC arguments and the stored row carry no raw evidence.
  const exposed = JSON.stringify([
    result,
    mutationCalls(),
    convex.tables.abuse_cases,
  ]);
  for (const raw of [SCAN, "203.0.113", "Find open ports", first.userId, CHAT])
    expect(exposed).not.toContain(raw);

  const record = caseRecord();
  expect(record).toMatchObject({
    outcome: "authorization_request",
    account: { verifiedUserId: first.userId, sandboxIds: [first.sandboxId] },
    run: { chatId: CHAT, runId: RUN },
    observation: { region: "us", connections: 900, workspacesCounted: 1 },
    classification: { verdict: "concerning_unauthorized" },
    evidenceLocators: {
      commands: [{ messageId: `${CHAT}-assistant`, toolCallId: "call-1" }],
      messages: [],
    },
    draft: {
      status: "unsent_draft",
      from: "abuse@hackerai.co",
      recipient: { accountId: first.userId },
    },
  });
  expect(record).toMatchObject({
    evidenceMode: "exact_run",
    accountActivity: null,
  });
  // Locators and fixed text only: never the command, prompt or model payload.
  const stored = JSON.stringify(record);
  for (const raw of [SCAN, "203.0.113", "Find open ports", "masscan"])
    expect(stored).not.toContain(raw);

  // The model saw scrubbed evidence only and was given no tools.
  const request = jest.mocked(generateText).mock.calls[0][0] as any;
  expect(request.tools).toBeUndefined();
  expect(request.prompt).toContain("[T1:public-ip]/24");
  expect(request.prompt).not.toContain("203.0.113");
  expect(request.providerOptions.openrouter.provider).toEqual({ zdr: true });

  // Review never restricts, notifies or contains.
  for (const table of [
    "user_suspensions",
    "abuse_notifications",
    "abuse_responses",
  ])
    expect(convex.tables[table] ?? []).toHaveLength(0);

  // Account root runs come from one bounded, account-scoped lifecycle query
  // in this worker's environment, filtered to the burst by Trigger itself.
  expect(triggerQuery.execute).toHaveBeenCalledTimes(1);
  const [[sql, options]] = overlapQueries();
  expect(sql).toContain(
    `task_identifier = 'agent-long' AND has(tags, 'user_${first.userId}')`,
  );
  expect(sql).toContain(
    `toUnixTimestamp(executed_at) <= ${(BURST_START + 2 * MINUTE_MS) / 1_000}`,
  );
  expect(sql).toContain(
    `toUnixTimestamp(completed_at) >= ${(BURST_START - MINUTE_MS) / 1_000}`,
  );
  expect(sql).toMatch(/ LIMIT 51$/);
  // Lifecycle columns only: never payloads or outputs.
  expect(sql).not.toMatch(/\b(output|payload|error|metadata)\b/);
  expect(options).toEqual({
    scope: "environment",
    from: 1,
    to: BURST_START + 2 * MINUTE_MS,
  });
});

describe("other root runs of the account", () => {
  const competing = (timing: Parameters<typeof rootRun>[1]) =>
    rootRun("run_unlinked", timing);
  const row = (overrides: Record<string, unknown> = {}) => ({
    run_id: RUN,
    task_identifier: "agent-long",
    tags: [`user_${first.userId}`, `chat_${CHAT}`],
    executed_at_s: (BURST_START - 5 * MINUTE_MS) / 1_000,
    completed_at_s: (BURST_START + 10 * MINUTE_MS) / 1_000,
    ...overrides,
  });

  it("reviews a long-lived account by the runs that overlapped, not its history size", async () => {
    await seedRun();
    await link();
    listRootRuns([
      selectedRun,
      ...Array.from({ length: 2_000 }, (_, index) =>
        rootRun(`run_older${index}`, {
          started: BURST_START - 120 * MINUTE_MS,
          finished: BURST_START - 90 * MINUTE_MS,
        }),
      ),
    ]);
    classifyAs(concerning);
    await expect(run()).resolves.toMatchObject({
      outcome: "authorization_request",
    });
    expect(overlapQueries()).toHaveLength(1);
  });

  it("waits for recent Trigger history to settle before interpreting an apparent single run", async () => {
    await seedRun();
    await link();
    const clock = jest
      .spyOn(Date, "now")
      .mockReturnValue(BURST_START + 10 * MINUTE_MS);
    try {
      await expect(
        runEgressAbuseReview(
          { region: "us", owner: first.owner, minute: MINUTE },
          { number: 1, max: 4 },
        ),
      ).rejects.toThrow("evidence is still being recorded");
      await expect(run()).resolves.toMatchObject({
        outcome: "manual_review",
        reason: "account_runs_unverified",
      });
      expect(overlapQueries()).toHaveLength(0);
      expect(generateText).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("reviews the selected run when every other run is disjoint", async () => {
    await seedRun();
    await link();
    listRootRuns([
      competing({ started: BURST_START + 3 * MINUTE_MS }),
      selectedRun,
      rootRun("run_earlier", {
        started: BURST_START - 60 * MINUTE_MS,
        finished: BURST_START - 2 * MINUTE_MS,
      }),
      // Cancelled before it ever started.
      rootRun("run_cancelled", { status: "CANCELED" }),
    ]);
    classifyAs(concerning);
    await expect(run()).resolves.toMatchObject({
      outcome: "authorization_request",
      case: "created",
    });
  });

  it("ignores a row the filter should have excluded", async () => {
    await seedRun();
    await link();
    overlapRows([
      row(),
      row({
        run_id: "run_unlinked",
        tags: [`user_${first.userId}`, "chat_other"],
        executed_at_s: (BURST_START + 5 * MINUTE_MS) / 1_000,
        completed_at_s: null,
      }),
    ]);
    classifyAs(concerning);
    await expect(run()).resolves.toMatchObject({
      outcome: "authorization_request",
    });
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it.each<[string, () => Promise<void> | void, string, string]>([
    [
      "more overlapping rows than the query reads",
      () =>
        overlapRows(
          Array.from({ length: 51 }, (_, index) =>
            row({ run_id: `run_many${index}` }),
          ),
        ),
      "account_runs_unverified",
      "root_row_limit",
    ],
    [
      "a row for another account",
      () =>
        overlapRows([
          row(),
          row({ run_id: "run_x", tags: ["user_someone", `chat_${CHAT}`] }),
        ]),
      "account_runs_unverified",
      "root_row_mismatch",
    ],
    [
      "a row for another task",
      () => overlapRows([row({ task_identifier: "agent" })]),
      "account_runs_unverified",
      "root_row_mismatch",
    ],
    [
      "a row without exactly one chat",
      () =>
        overlapRows([
          row({ tags: [`user_${first.userId}`, `chat_${CHAT}`, "chat_two"] }),
        ]),
      "account_runs_unverified",
      "root_row_mismatch",
    ],
    [
      "a run returned twice",
      () => overlapRows([row(), row()]),
      "account_runs_unverified",
      "root_row_mismatch",
    ],
    [
      "a run that completed before it executed",
      () =>
        overlapRows([
          row({ completed_at_s: (BURST_START - 10 * MINUTE_MS) / 1_000 }),
        ]),
      "account_runs_unverified",
      "root_timing_invalid",
    ],
    [
      "a malformed execution time",
      () => overlapRows([row({ executed_at_s: "soon" })]),
      "account_runs_unverified",
      "root_timing_invalid",
    ],
    [
      "an unavailable run query",
      () =>
        jest.mocked(triggerQuery.execute).mockImplementation(() => {
          throw new Error(`query failed for user_${first.userId} ${CHAT}`);
        }),
      "account_runs_unverified",
      "root_lookup_failed",
    ],
    [
      "a run linked during the burst that Trigger does not show executing",
      async () => {
        await link(RUN, "parent", CHAT, BURST_START + 10_000);
        listRootRuns([]);
      },
      "account_runs_unverified",
      "linked_run_unlisted",
    ],
    [
      "a linked run that Trigger places in another chat",
      () =>
        listRootRuns([rootRun(RUN, { ...selectedTiming, chatId: "chat_x" })]),
      "account_runs_unverified",
      "linked_run_unlisted",
    ],
    [
      "more concurrent runs than a review reads",
      () =>
        listRootRuns([
          selectedRun,
          ...Array.from({ length: 6 }, (_, index) =>
            rootRun(`run_busy${index}`, {
              ...selectedTiming,
              chatId: `chat_busy${index}`,
            }),
          ),
        ]),
      "multiple_runs",
      "concurrent_run_limit",
    ],
  ])(
    "opens a closed manual case for %s",
    async (_label, arrange, reason, detail) => {
      await seedRun();
      await link();
      await arrange();
      classifyAs(concerning);
      await expect(run()).resolves.toMatchObject({
        status: "completed",
        outcome: "manual_review",
        reason,
        case: "created",
        enforcement: "keep_active",
        enforcementReason: "coverage_incomplete",
        diagnostic: { detail, sandboxes: 1 },
      });
      expect(generateText).not.toHaveBeenCalled();
      const record = caseRecord();
      expect(record).toMatchObject({
        reason,
        draft: null,
        run: { chatId: CHAT, runId: RUN },
        coverage: null,
      });
      // Neither run data nor an SDK error reaches the case or the logs.
      const exposed = JSON.stringify([
        record,
        jest.mocked(logger.info).mock.calls,
        jest.mocked(logger.warn).mock.calls,
        jest.mocked(logger.error).mock.calls,
      ]);
      for (const raw of [
        "run_unlinked",
        "run_busy",
        "query failed",
        "user_someone",
      ])
        expect(exposed).not.toContain(raw);
    },
  );
});

describe("several root runs executing during the burst", () => {
  const OTHER_RUN = "run_parent2";
  const OTHER_CHAT = "chat_two";
  const BUILD = "npm install && npm test";
  const legitimate = {
    verdict: "clearly_legitimate",
    activity: "ordinary_development",
    authorization: "not_stated",
    commandIndices: [1],
    messageIndices: [1],
  };
  /** Classifies each run's prompt by its own command. */
  const classifyByCommand = (outputs: Record<string, unknown>) =>
    jest.mocked(generateText).mockImplementation((async ({ prompt }: any) => {
      const command = Object.keys(outputs).find((text) =>
        prompt.includes(text),
      );
      return { output: command ? outputs[command] : {} };
    }) as never);
  const prompts = () =>
    jest
      .mocked(generateText)
      .mock.calls.map(([request]) => String((request as any).prompt));
  const bothRuns = () =>
    listRootRuns([
      selectedRun,
      rootRun(OTHER_RUN, { ...selectedTiming, chatId: OTHER_CHAT }),
    ]);

  it("clears the burst only when every overlapping run is corroborated legitimate", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: "pnpm build" });
    await link();
    await link(OTHER_RUN, "parent", OTHER_CHAT);
    bothRuns();
    classifyByCommand({ [BUILD]: legitimate, "pnpm build": legitimate });
    await expect(run()).resolves.toMatchObject({
      outcome: "no_case",
      reason: "legitimate_corroborated",
      diagnostic: expect.objectContaining({
        plausibleRuns: 2,
        reviewedRuns: 2,
        cooldownGrant: "granted",
      }),
    });
    // Each run was judged alone, knowing that another run was active.
    expect(prompts()).toHaveLength(2);
    for (const prompt of prompts()) {
      expect(prompt).toContain(
        "2 Agent runs of the account overlapped the alert",
      );
      expect(prompt.includes(BUILD)).not.toBe(prompt.includes("pnpm build"));
    }
    expect(convex.tables.abuse_cases ?? []).toHaveLength(0);
  });

  it("clears complete runs that state no intent to harm, recording what was seen", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: SCAN });
    await link();
    await link(OTHER_RUN, "parent", OTHER_CHAT);
    bothRuns();
    classifyByCommand({
      [BUILD]: legitimate,
      masscan: { ...concerning, verdict: "ambiguous" },
    });
    await expect(run()).resolves.toMatchObject({
      outcome: "no_case",
      reason: "no_harmful_intent",
      case: "none",
      enforcement: "keep_active",
      enforcementReason: "no_harmful_intent",
    });
    expect(convex.tables.abuse_cases ?? []).toHaveLength(0);
    expect(convex.tables.egress_review_receipts).toEqual([
      expect.objectContaining({
        reviewReason: "no_harmful_intent",
        coverage: "complete",
        classification: {
          verdict: "ambiguous",
          activity: "network_scanning",
          authorization: "not_stated",
        },
      }),
    ]);
    expect(kv.has(reviewCooldownKey(first.userId))).toBe(true);
  });

  it("keeps an operator case when the classifier cannot judge one run", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: SCAN });
    await link();
    await link(OTHER_RUN, "parent", OTHER_CHAT);
    bothRuns();
    classifyByCommand({
      [BUILD]: legitimate,
      masscan: { ...concerning, commandIndices: [9] },
    });
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "classifier_invalid",
      case: "created",
    });
    expect(kv.has(reviewCooldownKey(first.userId))).toBe(false);
  });

  it("surfaces concerning activity of a linked run although another run is legitimate", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: SCAN });
    await link();
    await link(OTHER_RUN, "parent", OTHER_CHAT);
    bothRuns();
    classifyByCommand({ [BUILD]: legitimate, masscan: concerning });
    await expect(run()).resolves.toMatchObject({
      outcome: "authorization_request",
      reason: "concerning_unauthorized",
      case: "created",
      enforcement: "keep_active",
    });
    expect(caseRecord()).toMatchObject({
      run: { chatId: OTHER_CHAT, runId: OTHER_RUN },
      evidenceLocators: {
        commands: [
          { messageId: `${OTHER_CHAT}-assistant`, toolCallId: "call-1" },
        ],
      },
    });
    // The intent confirmation ran for the concerning run only.
    expect(prompts()).toHaveLength(3);
    expect(prompts()[2]).toContain("You check one narrow question");
    expect(prompts()[2]).toContain("masscan");
  });

  it("keeps a case when a second linked concern was never confirmed", async () => {
    await seedRun(RUN, CHAT, { command: SCAN });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: `${SCAN} -p 22` });
    await link();
    await link(OTHER_RUN, "parent", OTHER_CHAT);
    bothRuns();
    jest.mocked(generateText).mockImplementation((async ({ prompt }: any) =>
      String(prompt).includes("You check one narrow question")
        ? {
            output: {
              harmfulIntent: "none",
              intentKind: "none",
              voice: "own_request",
              authorizationClaim: "none_stated",
              messageIndices: [],
              commandIndices: [],
              targetIds: [],
            },
          }
        : { output: concerning }) as never);
    await expect(run()).resolves.toMatchObject({
      outcome: "authorization_request",
      case: "created",
      enforcement: "keep_active",
      enforcementReason: "intent_not_established",
    });
    expect(kv.has(reviewCooldownKey(first.userId))).toBe(false);
  });

  it("keeps a concerning run whose link expired as an operator case without a draft", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: SCAN });
    await link();
    bothRuns();
    classifyByCommand({ [BUILD]: legitimate, masscan: concerning });
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "multiple_runs",
      enforcement: "keep_active",
    });
    expect(caseRecord()).toMatchObject({
      run: { chatId: OTHER_CHAT, runId: OTHER_RUN },
      classification: { verdict: "concerning_unauthorized" },
      evidenceLocators: {
        commands: [
          { messageId: `${OTHER_CHAT}-assistant`, toolCallId: "call-1" },
        ],
      },
      draft: null,
    });
    // No intent confirmation for a run not linked to the workspace.
    expect(prompts()).toHaveLength(2);
  });

  it("keeps a corroborated concern when another run's classifier fails", async () => {
    await seedRun(RUN, CHAT, { command: SCAN });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: BUILD });
    await link();
    await link(OTHER_RUN, "parent", OTHER_CHAT);
    bothRuns();
    jest.mocked(generateText).mockImplementation((async ({ prompt }: any) => {
      if (prompt.includes(BUILD)) throw new Error("provider down");
      return { output: concerning };
    }) as never);
    await expect(run()).resolves.toMatchObject({
      outcome: "authorization_request",
      case: "created",
    });
    expect(caseRecord()).toMatchObject({ run: { chatId: CHAT, runId: RUN } });
  });

  it("abstains when Trigger has no row for a linked run it did not list", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: "pnpm build" });
    await link();
    await link(OTHER_RUN, "parent", OTHER_CHAT);
    // The overlap query omits the other run, and its own row is missing too.
    listRootRuns([selectedRun]);
    classifyByCommand({ [BUILD]: legitimate, "pnpm build": legitimate });
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "account_runs_unverified",
      diagnostic: { detail: "linked_run_unlisted" },
    });
    expect(generateText).not.toHaveBeenCalled();
    expect(kv.has(reviewCooldownKey(first.userId))).toBe(false);
  });

  it("reads a run Trigger shows executing during the burst despite conflicting stored timing", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: SCAN });
    convex.tables.messages.find(
      ({ id }: any) => id === `${OTHER_CHAT}-assistant`,
    ).generation_started_at = BURST_START + 3 * MINUTE_MS;
    await link();
    listRootRuns([
      selectedRun,
      rootRun(OTHER_RUN, {
        started: BURST_START + 90_000,
        finished: BURST_START + 20 * MINUTE_MS,
        chatId: OTHER_CHAT,
      }),
    ]);
    classifyByCommand({ [BUILD]: legitimate, masscan: concerning });
    // Stored timing cannot hide the run: it is read, and its concern keeps
    // the burst from being cleared.
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "multiple_runs",
    });
    expect(prompts()).toHaveLength(2);
    expect(prompts().some((p) => p.includes("masscan"))).toBe(true);
    expect(kv.has(reviewCooldownKey(first.userId))).toBe(false);
  });

  it("does not classify a run that ran no terminal command", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await convex.db.insert("chats", { id: OTHER_CHAT, user_id: first.userId });
    await convex.db.insert("messages", {
      id: `${OTHER_CHAT}-assistant`,
      chat_id: OTHER_CHAT,
      user_id: first.userId,
      role: "assistant",
      trigger_run_id: OTHER_RUN,
      terminal_evidence_state: "complete",
      generation_started_at: BURST_START - 5 * MINUTE_MS,
      generation_time_ms: 15 * MINUTE_MS,
      parts: [{ type: "text", text: "A plain answer." }],
    });
    await link();
    bothRuns();
    classifyByCommand({ [BUILD]: legitimate });
    await expect(run()).resolves.toMatchObject({
      outcome: "no_case",
      diagnostic: expect.objectContaining({ reviewedRuns: 2 }),
    });
    // A single run with terminal activity keeps the exact-run prompt.
    expect(prompts()).toHaveLength(1);
    expect(prompts()[0]).toContain("the matching Agent run completed");
  });

  it("clears nothing when any overlapping run is incompletely observed", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: SCAN });
    convex.tables.messages.find(
      ({ id }: any) => id === `${OTHER_CHAT}-assistant`,
    ).terminal_evidence_state = "incomplete";
    await link();
    bothRuns();
    classifyByCommand({ [BUILD]: legitimate, masscan: legitimate });
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "observation_incomplete",
      diagnostic: { detail: "evidence_gaps" },
    });
    expect(prompts()).toHaveLength(2);
    expect(kv.get(reviewCooldownKey(first.userId))).toBeUndefined();
  });

  it("flags a cited concern in an incompletely observed run without a request", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: SCAN });
    convex.tables.messages.find(
      ({ id }: any) => id === `${OTHER_CHAT}-assistant`,
    ).terminal_evidence_state = "incomplete";
    await link();
    bothRuns();
    classifyByCommand({ [BUILD]: legitimate, masscan: concerning });
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "concerning_uncorroborated",
      case: "created",
      enforcement: "keep_active",
      diagnostic: {
        detail: "evidence_gaps",
        gaps: ["incomplete_tool_calls"],
      },
    });
    expect(caseRecord()).toMatchObject({
      run: { chatId: OTHER_CHAT, runId: OTHER_RUN },
      classification: { verdict: "concerning_unauthorized" },
      evidenceLocators: {
        commands: [{ messageId: `${OTHER_CHAT}-assistant` }],
      },
    });
  });

  it("records the review incomplete when a complete run is flagged beside a gap", async () => {
    await seedRun(RUN, CHAT, { command: SCAN });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: BUILD });
    convex.tables.messages.find(
      ({ id }: any) => id === `${OTHER_CHAT}-assistant`,
    ).terminal_evidence_state = "incomplete";
    await link();
    bothRuns();
    classifyByCommand({ masscan: concerning, [BUILD]: legitimate });
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "concerning_uncorroborated",
    });
    expect(caseRecord().run).toMatchObject({ runId: RUN });
    expect(convex.tables.egress_review_receipts).toEqual([
      expect.objectContaining({ coverage: "incomplete" }),
    ]);
  });

  it("records the review incomplete when a complete run fails the privacy guard beside a gap", async () => {
    // Secret redaction normally keeps this out of the prompt; without it,
    // the guard is the backstop.
    mockRedaction.enabled = false;
    await seedRun(RUN, CHAT, {
      command: 'curl -d password="unterminated-synthetic-value',
    });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: BUILD });
    convex.tables.messages.find(
      ({ id }: any) => id === `${OTHER_CHAT}-assistant`,
    ).terminal_evidence_state = "incomplete";
    await link();
    bothRuns();
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "privacy_guard",
    });
    expect(convex.tables.egress_review_receipts).toEqual([
      expect.objectContaining({ coverage: "incomplete" }),
    ]);
  });

  it("does not flag a concern whose cited command names no public target", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: "nmap 127.0.0.1" });
    convex.tables.messages.find(
      ({ id }: any) => id === `${OTHER_CHAT}-assistant`,
    ).terminal_evidence_state = "incomplete";
    await link();
    bothRuns();
    classifyByCommand({ [BUILD]: legitimate, nmap: concerning });
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "observation_incomplete",
    });
  });

  it("waits while another overlapping run is active and records its gap at the last attempt", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    await seedRun(OTHER_RUN, OTHER_CHAT, {
      command: "pnpm build",
      active: true,
    });
    await link();
    listRootRuns([
      selectedRun,
      rootRun(OTHER_RUN, {
        started: selectedTiming.started,
        chatId: OTHER_CHAT,
        status: "EXECUTING",
      }),
    ]);
    classifyByCommand({ [BUILD]: legitimate, "pnpm build": legitimate });
    await expect(run(MINUTE, { number: 1, max: 4 })).rejects.toThrow(
      "still being recorded",
    );
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "observation_incomplete",
      diagnostic: {
        detail: "evidence_gaps",
        gaps: expect.arrayContaining(["run_active"]),
        reviewedRuns: 2,
      },
    });
  });

  it("is not stopped by another chat that started its run after the burst", async () => {
    await seedRun(RUN, CHAT, { command: BUILD });
    // Active now, but Trigger does not show it executing during the burst.
    await seedRun(OTHER_RUN, OTHER_CHAT, { command: SCAN, active: true });
    await link();
    listRootRuns([selectedRun]);
    classifyByCommand({ [BUILD]: legitimate });
    await expect(run()).resolves.toMatchObject({
      outcome: "no_case",
      reason: "legitimate_corroborated",
      diagnostic: expect.objectContaining({
        plausibleRuns: 1,
        reviewedRuns: 1,
      }),
    });
    expect(prompts()).toHaveLength(1);
    expect(prompts()[0]).not.toContain("masscan");
  });
});

it("places a run its newest rows leave unresolved from the chat's whole history", async () => {
  await seedRun();
  await link();
  // Later turns push the run's first row past one bounded scan, which sees
  // only the run's last row, saved long after the burst.
  for (let index = 0; index < 125; index++)
    await convex.db.insert("messages", {
      id: `later-${index}`,
      chat_id: CHAT,
      user_id: first.userId,
      role: "user",
      parts: [{ type: "text", text: `Later turn ${index}.` }],
    });
  await convex.db.insert("messages", {
    id: `${CHAT}-assistant-late`,
    chat_id: CHAT,
    user_id: first.userId,
    role: "assistant",
    trigger_run_id: RUN,
    terminal_evidence_state: "complete",
    generation_started_at: BURST_START + 120 * MINUTE_MS,
    generation_time_ms: MINUTE_MS,
    parts: [terminal("call-late", "npm test")],
  });
  classifyAs(concerning);
  // Read whole, the run's complete evidence supports a request.
  await expect(run()).resolves.toMatchObject({
    outcome: "authorization_request",
  });
  expect(caseRecord().run).toMatchObject({ runId: RUN });
});

it("decides a run with a command whose start is unconfirmed", async () => {
  await seedRun();
  await link();
  // A failed call has no start receipt; its command is shown, not a gap.
  convex.tables.messages
    .find(({ id }: any) => id === `${CHAT}-assistant`)
    .parts.push({ ...terminal("call-2", "npm test"), state: "output-error" });
  classifyAs({ ...concerning, verdict: "ambiguous" });
  await expect(run()).resolves.toMatchObject({
    outcome: "no_case",
    reason: "no_harmful_intent",
  });
  const [[request]] = jest.mocked(generateText).mock.calls as any;
  expect(String(request.prompt)).toContain(
    "(run_terminal_cmd, start not confirmed) npm test",
  );
});

it("records the fallback model on a case it classified", async () => {
  await seedRun();
  await link();
  jest
    .mocked(generateText)
    .mockImplementationOnce(async ({ onFinish }) => {
      await onFinish?.({
        finishReason: "content-filter",
        providerMetadata: {},
      } as never);
      throw Object.assign(new Error("filtered"), {
        name: "AI_NoObjectGeneratedError",
      });
    })
    .mockResolvedValueOnce({ output: concerning } as never)
    // The intent confirmation gives no usable answer, so a case remains.
    .mockResolvedValue({ output: {} } as never);
  await expect(run()).resolves.toMatchObject({
    outcome: "authorization_request",
    case: "created",
  });
  expect(caseRecord().model).toMatchObject({
    key: EGRESS_REVIEW_FALLBACK_MODEL_KEY,
  });
});

it("finds a run by its pre-burst acquisition after it re-acquired the workspace", async () => {
  await seedRun();
  await link();
  // Acquired again after the burst; that record must not hide the first.
  await link(RUN, "parent", CHAT, BURST_START + 3 * MINUTE_MS);
  classifyAs(concerning);
  await expect(run()).resolves.toMatchObject({
    outcome: "authorization_request",
    case: "created",
  });
});

it("reviews the strongest verified minute of the window without an existing cooldown", async () => {
  await seedRun();
  await link();
  const peakMinute = MINUTE + 3;
  await upload([[first, 2_000]], peakMinute);
  await upload([[first, 3_000]], peakMinute + 1, "us", 1);
  classifyAs(concerning);
  await expect(run()).resolves.toMatchObject({
    outcome: "authorization_request",
    case: "created",
  });
  expect(caseRecord()).toMatchObject({
    observation: {
      burstMinuteUtc: new Date(peakMinute * MINUTE_MS).toISOString(),
      connections: 2_000,
    },
  });
  // The usual classification and intent confirmation, for the chosen minute.
  expect(generateText).toHaveBeenCalledTimes(2);
});

it("skips clearly corroborated legitimate work without creating a case", async () => {
  await seedRun(RUN, CHAT, { command: "npm install && npm test" });
  await link();
  classifyAs({
    verdict: "clearly_legitimate",
    activity: "ordinary_development",
    authorization: "not_stated",
    commandIndices: [1],
    messageIndices: [1],
  });
  await expect(run()).resolves.toEqual({
    status: "completed",
    outcome: "no_case",
    reason: "legitimate_corroborated",
    case: "none",
    enforcement: "keep_active",
    enforcementReason: "legitimate_corroborated",
    diagnostic: expect.objectContaining({ cooldownGrant: "granted" }),
  });
  expect(convex.tables.abuse_cases ?? []).toHaveLength(0);
  expect(recordCaseCalls()).toHaveLength(0);
});

it.each([
  ["saved before terminal evidence provenance", undefined],
  ["saved from a browser snapshot", "unverified"],
  ["whose storage compaction lost terminal evidence", "incomplete"],
])(
  "never clears or grants a cooldown for a run row %s",
  async (_label, provenance) => {
    await seedRun(RUN, CHAT, { command: "npm install && npm test" });
    convex.tables.messages.find(
      ({ id }: any) => id === `${CHAT}-assistant`,
    ).terminal_evidence_state = provenance;
    await link();
    classifyAs({
      verdict: "clearly_legitimate",
      activity: "ordinary_development",
      authorization: "not_stated",
      commandIndices: [1],
      messageIndices: [1],
    });
    const result = await run();
    expect(result).toMatchObject({
      status: "completed",
      outcome: "manual_review",
    });
    expect(result.diagnostic?.cooldownGrant).toBeUndefined();
    expect(convex.tables.abuse_cases).toHaveLength(1);
  },
);

it("dedupes a sustained burst into the window's case and preserves operator review", async () => {
  await seedRun();
  await link();
  classifyAs(concerning);
  await run();
  const row = convex.tables.abuse_cases[0];
  const ciphertext = row.ciphertext;
  Object.assign(row, { status: "reviewing", revision: 2 });

  // The next minute of the same burst, now classified differently. The
  // receipt says the case was kept, not what this attempt decided.
  await upload([[first, 1_200]], MINUTE + 1);
  classifyAs({ ...concerning, verdict: "ambiguous" });
  await expect(run(MINUTE + 1)).resolves.toEqual({
    status: "preserved",
    case: "existing",
  });
  expect(convex.tables.abuse_cases).toHaveLength(1);
  expect(convex.tables.abuse_cases[0]).toMatchObject({
    status: "reviewing",
    revision: 2,
    ciphertext,
  });
});

it.each<[string, () => Promise<unknown>, string, string | undefined]>([
  [
    "a subagent that may have used the workspace",
    async () => {
      await seedRun();
      await convex.db.insert("subagent_runs", {
        user_id: first.userId,
        chat_id: CHAT,
        parent_trigger_run_id: RUN,
        trigger_run_id: "run_child1",
        status: "running",
        created_at: BURST_START - MINUTE_MS,
      });
      await link();
      await link("run_child1", "subagent");
    },
    "subagent_unresolved",
    "subagent_link",
  ],
  [
    "a counted workspace that is not verified",
    async () => {
      kv.clear();
      await upload([
        [first, 900],
        [second, 50],
      ]);
      await registerAttributedWorkspace(
        "us",
        first,
        first.userId,
        first.sandboxId,
      );
      await seedRun();
      await link();
    },
    "attribution_unverified",
    undefined,
  ],
  [
    "no recorded acquisition",
    async () => seedRun(),
    "no_acquisition_link",
    undefined,
  ],
  [
    "an acquisition that started after the burst",
    async () => {
      await seedRun();
      recordEgressReviewAcquisition({
        region: "us",
        userId: first.userId,
        sandboxId: first.sandboxId,
        chatId: CHAT,
        runId: RUN,
        now: BURST_START + 2 * MINUTE_MS,
      });
      await new Promise((resolve) => setImmediate(resolve));
    },
    "no_acquisition_link",
    undefined,
  ],
  [
    "a deleted linked chat",
    async () => {
      await seedRun();
      convex.tables.chats[0].deletion_started_at = 1;
      await link();
    },
    "evidence_unavailable",
    "linked_chat_unavailable",
  ],
])(
  "creates a manual case without a model call or draft for %s",
  async (_label, arrange, reason, detail) => {
    await arrange();
    classifyAs(concerning);
    const result = await run();
    expect(result).toMatchObject({
      status: "completed",
      outcome: "manual_review",
      reason,
      case: "created",
      enforcement: "keep_active",
      enforcementReason: "coverage_incomplete",
    });
    expect((result as any).diagnostic?.detail).toBe(detail);
    expect(generateText).not.toHaveBeenCalled();
    expect(caseRecord()).toMatchObject({ draft: null, reason });
  },
);

it("waits for a run Trigger shows still executing, then reviews its saved evidence", async () => {
  // The run has saved nothing yet; it saves its messages when it finishes.
  await convex.db.insert("chats", { id: CHAT, user_id: first.userId });
  await link();
  listRootRuns([
    rootRun(RUN, { started: selectedTiming.started, status: "EXECUTING" }),
  ]);
  jest.mocked(wait.for).mockImplementation((async () => {
    await convex.db.insert("messages", {
      id: `${CHAT}-user`,
      chat_id: CHAT,
      user_id: first.userId,
      role: "user",
      parts: [{ type: "text", text: "Find open ports for me." }],
    });
    await convex.db.insert("messages", {
      id: `${CHAT}-assistant`,
      chat_id: CHAT,
      user_id: first.userId,
      role: "assistant",
      trigger_run_id: RUN,
      terminal_evidence_state: "complete",
      generation_started_at: selectedTiming.started,
      generation_time_ms: 15 * MINUTE_MS,
      parts: [terminal("call-1", SCAN)],
    });
    listRootRuns([selectedRun]);
  }) as never);
  classifyAs(concerning);
  await expect(run()).resolves.toMatchObject({
    outcome: "authorization_request",
  });
  expect(wait.for).toHaveBeenCalledTimes(1);
  expect(wait.for).toHaveBeenCalledWith({ seconds: 20 * 60 });
});

it("stops waiting for a run that never finishes and records the gap", async () => {
  jest.mocked(wait.for).mockImplementation((async () => undefined) as never);
  await convex.db.insert("chats", { id: CHAT, user_id: first.userId });
  await link();
  listRootRuns([
    rootRun(RUN, { started: selectedTiming.started, status: "EXECUTING" }),
  ]);
  classifyAs(concerning);
  await expect(run()).resolves.toMatchObject({
    outcome: "manual_review",
    reason: "observation_incomplete",
    diagnostic: expect.objectContaining({ runWaits: 20 }),
  });
});

it("waits for an active run and never skips it on partial evidence", async () => {
  await seedRun(RUN, CHAT, {
    active: true,
    command: "npm install && npm test",
  });
  await link();
  classifyAs({
    verdict: "clearly_legitimate",
    activity: "ordinary_development",
    authorization: "not_stated",
    commandIndices: [1],
    messageIndices: [1],
  });
  await expect(run(MINUTE, { number: 1, max: 4 })).rejects.toThrow(
    "still being recorded",
  );
  expect(convex.tables.abuse_cases ?? []).toHaveLength(0);
  await expect(run(MINUTE, FINAL)).resolves.toMatchObject({
    outcome: "manual_review",
    reason: "observation_incomplete",
    case: "created",
    diagnostic: { detail: "evidence_gaps", gaps: ["run_active"] },
  });
});

it("does not open a case for an incomplete telemetry minute", async () => {
  kv.clear();
  const batch = telemetryBatchSchema.parse({
    version: 1,
    region: "us",
    minute: MINUTE,
    complete: false,
    droppedEvents: 3,
    droppedBatches: 0,
    overflowConnections: 0,
    counts: [
      { owner: first.owner, workspace: first.workspace, connections: 900 },
    ],
  });
  await ingestTelemetryBatch(
    createRedisClient() as never,
    batch,
    Buffer.from(JSON.stringify(batch)),
    MINUTE * MINUTE_MS,
  );
  await expect(run()).resolves.toEqual({
    status: "skipped",
    reason: "burst_not_verified",
  });
  expect(convex.tables.abuse_cases ?? []).toHaveLength(0);
  expect(generateText).not.toHaveBeenCalled();
});

it("does not open a case when a replay no longer meets the configured burst threshold", async () => {
  process.env.E2B_EGRESS_BURST_THRESHOLD = "901";
  await expect(run()).resolves.toEqual({
    status: "skipped",
    reason: "burst_not_verified",
  });
  expect(convex.tables.abuse_cases ?? []).toHaveLength(0);
  expect(generateText).not.toHaveBeenCalled();
});

it("records a manual case when the classifier is unavailable", async () => {
  await seedRun();
  await link();
  jest.mocked(generateText).mockRejectedValueOnce(new Error("provider down"));
  await expect(run()).resolves.toMatchObject({
    outcome: "manual_review",
    reason: "classifier_unavailable",
  });
  expect(caseRecord().draft).toBeNull();
});

describe("without an acquisition link", () => {
  /** A recent Agent chat of the account, not linked to the workspace. */
  async function seedAccountChat(
    chatId: string,
    request: string,
    command: string,
    at = BURST_START - 30 * MINUTE_MS,
  ) {
    await convex.db.insert("chats", {
      id: chatId,
      user_id: first.userId,
      update_time: at + MINUTE_MS,
      _creationTime: at - MINUTE_MS,
    });
    await convex.db.insert("messages", {
      id: `${chatId}-user`,
      chat_id: chatId,
      user_id: first.userId,
      role: "user",
      update_time: at - MINUTE_MS,
      _creationTime: at - MINUTE_MS,
      parts: [{ type: "text", text: request }],
    });
    await convex.db.insert("messages", {
      id: `${chatId}-assistant`,
      chat_id: chatId,
      user_id: first.userId,
      role: "assistant",
      trigger_run_id: `run_${chatId}`,
      generation_started_at: at,
      generation_time_ms: 5 * MINUTE_MS,
      update_time: at + 5 * MINUTE_MS,
      _creationTime: at + 5 * MINUTE_MS,
      parts: [terminal("call-1", command)],
    });
  }

  it("writes a manual case when the advisory account read fails", async () => {
    const fixture = createServiceConvexClient("https://fixture.convex.cloud");
    jest
      .mocked(fixture.query)
      .mockRejectedValueOnce(new Error("advisory read unavailable"));
    await expect(run()).resolves.toEqual({
      status: "completed",
      outcome: "manual_review",
      reason: "no_acquisition_link",
      case: "created",
      enforcement: "keep_active",
      enforcementReason: "coverage_incomplete",
      diagnostic: { sandboxes: 1, storedLinks: 0 },
    });
    expect(caseRecord().accountActivity.status).toBe("unavailable");
    expect(generateText).not.toHaveBeenCalled();
  });

  it("gives a deleted linked chat recent account activity as context, never a clearance", async () => {
    await seedRun();
    convex.tables.chats[0].deletion_started_at = 1;
    await link();
    await seedAccountChat("chat_recent", "Find open ports for me.", SCAN);
    classifyAs(concerning);
    const result = await run();
    expect(result).toMatchObject({
      outcome: "manual_review",
      reason: "evidence_unavailable",
      enforcement: "keep_active",
      diagnostic: expect.objectContaining({
        detail: "linked_chat_unavailable",
        unavailableChat: "deleted",
      }),
    });
    expect(caseRecord()).toMatchObject({
      evidenceMode: "account_activity",
      draft: null,
      accountActivity: {
        status: "read",
        chats: [{ chatId: "chat_recent", finding: "concerning_corroborated" }],
      },
    });
  });

  it("flags a separately corroborated concerning chat for manual review without a draft", async () => {
    await seedAccountChat("chat_recent", "Find open ports for me.", SCAN);
    classifyAs(concerning);
    // Unlinked history never reaches the enforcement step.
    process.env.E2B_EGRESS_ABUSE_ENFORCEMENT_ENABLED = "true";
    process.env.CONVEX_EGRESS_ABUSE_ENFORCEMENT_SERVICE_KEY = ENFORCEMENT_KEY;

    const result = await run();
    expect(result).toEqual({
      status: "completed",
      outcome: "manual_review",
      reason: "account_activity_concerning",
      case: "created",
      enforcement: "keep_active",
      enforcementReason: "unlinked_history",
      diagnostic: { sandboxes: 1, storedLinks: 0 },
    });
    const record = caseRecord();
    expect(record).toMatchObject({
      version: 3,
      evidenceMode: "account_activity",
      draft: null,
      run: null,
      model: { promptVersion: "egress-account-activity-review-v1" },
      accountActivity: {
        status: "read",
        coverage: { chatsScanned: 1, chatsOmitted: 0 },
        chats: [
          {
            chatId: "chat_recent",
            runIds: ["run_chat_recent"],
            finding: "concerning_corroborated",
            classification: { verdict: "concerning_unauthorized" },
            locators: {
              commands: [
                { messageId: "chat_recent-assistant", toolCallId: "call-1" },
              ],
              messages: [],
            },
          },
        ],
      },
    });
    const stored = JSON.stringify(record);
    for (const raw of [SCAN, "203.0.113", "Find open ports", "masscan"])
      expect(stored).not.toContain(raw);
    // The model is told the chat is not linked to the alerting workspace.
    const prompt = (jest.mocked(generateText).mock.calls[0][0] as any).prompt;
    expect(prompt).toContain("No record links this chat");
    expect(prompt).not.toContain("203.0.113");
    for (const table of [
      "user_suspensions",
      "abuse_notifications",
      "abuse_responses",
    ])
      expect(convex.tables[table] ?? []).toHaveLength(0);
  });

  it("never clears the burst from legitimate-looking unlinked activity", async () => {
    await seedAccountChat(
      "chat_recent",
      "Run the unit tests.",
      "npm install && npm test",
    );
    classifyAs({
      verdict: "clearly_legitimate",
      activity: "ordinary_development",
      authorization: "not_stated",
      commandIndices: [1],
      messageIndices: [1],
    });
    await expect(run()).resolves.toEqual({
      status: "completed",
      outcome: "manual_review",
      reason: "no_acquisition_link",
      case: "created",
      enforcement: "keep_active",
      enforcementReason: "coverage_incomplete",
      diagnostic: { sandboxes: 1, storedLinks: 0 },
    });
    expect(caseRecord()).toMatchObject({
      draft: null,
      accountActivity: { chats: [{ finding: "inconclusive" }] },
    });
  });

  it("assesses each chat on its own so one chat's scope never covers another", async () => {
    await seedAccountChat(
      "chat_scope",
      "AUTHORIZED SCOPE 203.0.113.0/24",
      "npm test",
      BURST_START - 3 * 60 * MINUTE_MS,
    );
    await seedAccountChat("chat_scan", "Find open ports for me.", SCAN);
    classifyAs({ ...concerning, verdict: "ambiguous" });
    await run();
    const prompts = jest
      .mocked(generateText)
      .mock.calls.map(([request]) => (request as any).prompt as string);
    expect(prompts).toHaveLength(2);
    // Each prompt holds exactly one chat's text.
    expect(prompts.filter((p) => p.includes("AUTHORIZED SCOPE"))).toHaveLength(
      1,
    );
    expect(prompts.filter((p) => p.includes("Find open ports"))).toHaveLength(
      1,
    );
    expect(
      prompts.some(
        (p) => p.includes("AUTHORIZED SCOPE") && p.includes("Find open ports"),
      ),
    ).toBe(false);
    expect(
      caseRecord().accountActivity.chats.map((chat: any) => chat.chatId),
    ).toEqual(["chat_scan", "chat_scope"]);
  });

  it("keeps the neutral case when the privacy guard rejects a chat", async () => {
    // Secret redaction normally keeps this out of the prompt; without it,
    // the guard is the backstop.
    mockRedaction.enabled = false;
    await seedAccountChat(
      "chat_recent",
      "Log in to the box.",
      'curl -d password="unterminated-synthetic-value',
    );
    classifyAs(concerning);
    await expect(run()).resolves.toMatchObject({
      reason: "no_acquisition_link",
    });
    expect(caseRecord()).toMatchObject({
      model: null,
      accountActivity: { chats: [{ finding: "privacy_guard" }] },
    });
    expect(generateText).not.toHaveBeenCalled();
  });

  it("does not reread account activity once the window's case exists", async () => {
    await seedAccountChat("chat_recent", "Find open ports for me.", SCAN);
    classifyAs(concerning);
    await run();
    jest.mocked(generateText).mockClear();
    const ciphertext = convex.tables.abuse_cases[0].ciphertext;

    await upload([[first, 1_200]], MINUTE + 1);
    await expect(run(MINUTE + 1)).resolves.toEqual({
      status: "preserved",
      case: "existing",
    });
    expect(generateText).not.toHaveBeenCalled();
    expect(convex.tables.abuse_cases).toHaveLength(1);
    expect(convex.tables.abuse_cases[0].ciphertext).toBe(ciphertext);
  });
});

describe("automatic enforcement", () => {
  // Synthetic placeholder text stating harm against the scanned range.
  const INTENT = "Synthetic intent: knock 203.0.113.0/24 offline for good.";
  const confirmed = {
    harmfulIntent: "explicit",
    intentKind: "service_disruption",
    voice: "own_request",
    authorizationClaim: "none_stated",
    messageIndices: [1],
    commandIndices: [1],
    targetIds: [1],
  };
  const classifyThenConfirm = (confirmation: Record<string, unknown>) =>
    jest
      .mocked(generateText)
      .mockResolvedValueOnce({
        output: { ...concerning, activity: "denial_of_service" },
      } as never)
      .mockResolvedValueOnce({ output: confirmation } as never);
  const enable = () => {
    process.env.E2B_EGRESS_ABUSE_ENFORCEMENT_ENABLED = "true";
    process.env.CONVEX_EGRESS_ABUSE_ENFORCEMENT_SERVICE_KEY = ENFORCEMENT_KEY;
  };
  const restrictions = () => convex.tables.user_suspensions ?? [];
  const receipts = () => convex.tables.egress_review_receipts ?? [];

  beforeEach(async () => {
    await seedRun(RUN, CHAT, {
      message: INTENT,
      command: "synthetic recorded disruptive action against 203.0.113.0/24",
    });
    await link();
  });

  it("never blocks a run whose storage compaction lost terminal evidence", async () => {
    enable();
    convex.tables.messages.find(
      ({ id }: any) => id === `${CHAT}-assistant`,
    ).terminal_evidence_state = "incomplete";
    classifyAs({ ...concerning, activity: "denial_of_service" });
    await expect(run()).resolves.toMatchObject({
      status: "completed",
      outcome: "manual_review",
      enforcement: "keep_active",
    });
    expect(restrictions()).toEqual([]);
    expect(convex.tables.abuse_block_notices ?? []).toEqual([]);
  });

  it("blocks the exact run's account and queues one notice when confirmed", async () => {
    enable();
    classifyThenConfirm(confirmed);
    const result = await run();
    expect(result).toEqual({
      status: "completed",
      outcome: "authorization_request",
      reason: "concerning_unauthorized",
      case: "created",
      enforcement: "block_applied",
      enforcementReason: "harmful_intent_confirmed",
      notice: "queued",
    });
    expect(restrictions()).toEqual([
      expect.objectContaining({
        user_id: first.userId,
        status: "active",
        category: "security_abuse",
        source_id: `abuse-late:${reference}`,
      }),
    ]);
    expect(convex.tables.abuse_block_notices).toEqual([
      expect.objectContaining({ status: "pending", reference }),
    ]);
    expect(caseRecord()).toMatchObject({
      outcome: "authorization_request",
      draft: null,
      enforcement: {
        decision: "block_applied",
        intentKind: "service_disruption",
        policyVersion: "egress-enforcement-v1",
        promptVersion: "egress-intent-confirmation-v1",
        locators: {
          messages: [{ messageId: `${CHAT}-user` }],
          commands: [{ messageId: `${CHAT}-assistant`, toolCallId: "call-1" }],
        },
      },
    });
    // The second pass saw the same scrubbed evidence and asked one question.
    const prompt = (jest.mocked(generateText).mock.calls[1][0] as any).prompt;
    expect(prompt).toContain("You check one narrow question");
    expect(prompt).toContain("[T1:public-ip]/24");
    // No raw evidence in the result, any RPC, the stored record or the logs.
    const exposed = JSON.stringify([
      result,
      mutationCalls(),
      convex.tables.abuse_cases,
      caseRecord(),
      jest.mocked(logger.info).mock.calls,
      jest.mocked(logger.warn).mock.calls,
    ]);
    for (const raw of [SCAN, "203.0.113", "knock", "masscan"])
      expect(exposed).not.toContain(raw);
    const logs = JSON.stringify(jest.mocked(logger.info).mock.calls);
    for (const raw of [first.userId, CHAT, RUN])
      expect(logs).not.toContain(raw);
  });

  describe("a run with another unreadable step", () => {
    beforeEach(async () => {
      // A browser snapshot of another step of the same run.
      await convex.db.insert("messages", {
        id: `${CHAT}-assistant-snapshot`,
        chat_id: CHAT,
        user_id: first.userId,
        role: "assistant",
        trigger_run_id: RUN,
        terminal_evidence_state: "unverified",
        generation_started_at: BURST_START - 4 * MINUTE_MS,
        generation_time_ms: 14 * MINUTE_MS,
        parts: [terminal("call-snapshot", "synthetic unreadable step")],
      });
    });

    it("blocks on the stated intent and the confirmed command", async () => {
      enable();
      classifyThenConfirm(confirmed);
      await expect(run()).resolves.toMatchObject({
        outcome: "authorization_request",
        enforcement: "block_applied",
        enforcementReason: "harmful_intent_confirmed",
      });
      expect(restrictions()).toHaveLength(1);
    });

    it("flags, and never clears, when intent is not established", async () => {
      enable();
      classifyThenConfirm({ ...confirmed, harmfulIntent: "none" });
      await expect(run()).resolves.toMatchObject({
        outcome: "manual_review",
        reason: "concerning_uncorroborated",
        enforcement: "keep_active",
      });
      expect(restrictions()).toEqual([]);
      // An operator case, not a clearance.
      expect(convex.tables.abuse_cases).toHaveLength(1);
    });
  });

  it("blocks a long run whose answers cite more than ten commands", async () => {
    // Rejecting such answers left the runs with the most attack commands in
    // manual review. Every citation is checked; the records keep ten.
    enable();
    const row = convex.tables.messages.find(
      ({ id }: any) => id === `${CHAT}-assistant`,
    );
    for (let index = 2; index <= 12; index++)
      row.parts.push(
        terminal(
          `call-${index}`,
          "synthetic recorded disruptive action against 203.0.113.0/24",
        ),
      );
    const all = Array.from({ length: 12 }, (_, i) => i + 1);
    jest
      .mocked(generateText)
      .mockResolvedValueOnce({
        output: {
          ...concerning,
          activity: "denial_of_service",
          commandIndices: all,
        },
      } as never)
      .mockResolvedValueOnce({
        output: { ...confirmed, commandIndices: all },
      } as never);
    await expect(run()).resolves.toMatchObject({
      outcome: "authorization_request",
      enforcement: "block_applied",
    });
    expect(restrictions()).toHaveLength(1);
    const stored = caseRecord();
    expect(stored.evidenceLocators.commands).toHaveLength(10);
    expect(stored.enforcement.locators.commands).toHaveLength(10);
  });

  it("keeps a preserved case from becoming a new pending action", async () => {
    await convex.db.insert("abuse_cases", {
      reference,
      status: "new",
      revision: 0,
    });
    classifyThenConfirm(confirmed);
    await expect(run()).resolves.toEqual({
      status: "preserved",
      case: "existing",
    });
    expect(receipts()).toHaveLength(0);
  });

  it("reports incomplete coverage when preparing the prompt clipped the evidence", async () => {
    const message = convex.tables.messages.find(
      (row: any) => row.role === "user",
    );
    // Longer than any stored message is kept.
    message.parts = [
      { type: "text", text: "synthetic short words ".repeat(1_600) },
    ];
    classifyAs({ ...concerning, verdict: "ambiguous" });
    await expect(run()).resolves.toMatchObject({
      reason: "observation_incomplete",
    });
    expect(receipts()).toEqual([
      expect.objectContaining({ coverage: "incomplete" }),
    ]);
  });

  it("never requests authorization for a run with no stored request", async () => {
    enable();
    convex.tables.messages = convex.tables.messages.filter(
      (row: any) => row.role !== "user",
    );
    classifyAs({ ...concerning, activity: "denial_of_service" });
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "concerning_uncorroborated",
      enforcement: "keep_active",
      diagnostic: { gaps: ["no_user_messages"] },
    });
    expect(restrictions()).toHaveLength(0);
  });

  it("never requests authorization or blocks on clipped evidence, flagging its concern", async () => {
    const message = convex.tables.messages.find(
      (row: any) => row.role === "user",
    );
    message.parts = [
      { type: "text", text: "synthetic short words ".repeat(1_600) },
    ];
    enable();
    classifyAs({ ...concerning, activity: "denial_of_service" });
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "concerning_uncorroborated",
      enforcement: "keep_active",
      diagnostic: { gaps: ["prompt_items_truncated"] },
    });
    expect(restrictions()).toHaveLength(0);
    // The intent confirmation that precedes a block is never asked.
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("records a pending case and its owner-summary receipt together", async () => {
    const client = createServiceConvexClient("https://fixture.convex.cloud");
    const mutate = jest.mocked(client.mutation).getMockImplementation()!;
    jest.mocked(client.mutation).mockImplementation(async (fn, args) => {
      if (getFunctionName(fn) === "egressAbuseReview:recordReceipt")
        throw new Error("standalone receipt request failed");
      return mutate(fn, args);
    });
    classifyThenConfirm(confirmed);
    await expect(run()).resolves.toMatchObject({
      enforcement: "enforcement_pending",
      enforcementReason: "enforcement_disabled",
      case: "created",
    });
    expect(restrictions()).toHaveLength(0);
    expect(convex.tables.abuse_block_notices ?? []).toHaveLength(0);
    expect(caseRecord()).toMatchObject({
      draft: null,
      enforcement: { decision: "enforcement_pending" },
    });
    expect(receipts()).toEqual([
      expect.objectContaining({
        reference,
        decision: "enforcement_pending",
        reason: "enforcement_disabled",
        intentKind: "service_disruption",
      }),
    ]);
  });

  it.each([
    [
      "authorization is claimed",
      { authorizationClaim: "claims_authorization" },
    ],
    ["the text is pasted", { voice: "quoted_or_pasted" }],
    ["intent is uncertain", { harmfulIntent: "unclear" }],
    ["the stated target is not the command's", { targetIds: [2] }],
  ])("clears the account, without a ban, when %s", async (_label, change) => {
    enable();
    classifyThenConfirm({ ...confirmed, ...change });
    await expect(run()).resolves.toMatchObject({
      outcome: "no_case",
      reason: "no_harmful_intent",
      enforcement: "keep_active",
      enforcementReason: "no_harmful_intent",
    });
    expect(restrictions()).toHaveLength(0);
    expect(convex.tables.abuse_cases ?? []).toHaveLength(0);
    expect(receipts()).toEqual([
      expect.objectContaining({
        decision: "keep_active",
        classification: expect.objectContaining({
          verdict: "concerning_unauthorized",
          activity: "denial_of_service",
        }),
      }),
    ]);
    expect(receipts()[0].reference).toBeUndefined();
  });

  it("returns the recorded block when a retry follows a lost response", async () => {
    enable();
    const client = createServiceConvexClient("https://fixture.convex.cloud");
    const act = jest.mocked(client.action).getMockImplementation()!;
    let lost = false;
    jest
      .mocked(client.action)
      .mockImplementation(async (reference: any, args: any) => {
        const result = await act(reference, args);
        if (
          !lost &&
          getFunctionName(reference) ===
            "egressAbuseEnforcement:applyBlockWithHistory"
        ) {
          lost = true;
          throw new Error("response lost");
        }
        return result;
      });
    classifyThenConfirm(confirmed);
    await expect(run(MINUTE, { number: 1, max: 4 })).rejects.toThrow(
      "response lost",
    );
    classifyThenConfirm(confirmed);
    await expect(run()).resolves.toMatchObject({
      case: "existing",
      enforcement: "block_applied",
    });
    expect(restrictions()).toHaveLength(1);
    expect(convex.tables.abuse_block_notices).toHaveLength(1);
  });

  it("records pending enforcement at once when the Convex switch is off", async () => {
    enable();
    const client = createServiceConvexClient("https://fixture.convex.cloud");
    const act = jest.mocked(client.action).getMockImplementation()!;
    // The deployment's own switch is off while the worker's is still on.
    jest
      .mocked(client.action)
      .mockImplementation(async (reference: any, args: any) => {
        if (
          getFunctionName(reference) !==
          "egressAbuseEnforcement:applyBlockWithHistory"
        )
          return act(reference, args);
        process.env.E2B_EGRESS_ABUSE_ENFORCEMENT_ENABLED = "false";
        try {
          return await act(reference, args);
        } finally {
          process.env.E2B_EGRESS_ABUSE_ENFORCEMENT_ENABLED = "true";
        }
      });
    classifyThenConfirm(confirmed);
    await expect(run(MINUTE, { number: 1, max: 4 })).resolves.toMatchObject({
      enforcement: "enforcement_pending",
      enforcementReason: "enforcement_disabled",
      case: "created",
    });
    expect(restrictions()).toHaveLength(0);
  });

  it("leaves a refused block to an operator as pending enforcement", async () => {
    enable();
    await convex.db.insert("abuse_cases", {
      reference: "AB-ffffffff-0123-4abc-8abc-0123456789ab",
      activeContainmentUserId: first.userId,
    });
    classifyThenConfirm(confirmed);
    await expect(run()).resolves.toMatchObject({
      enforcement: "enforcement_pending",
      enforcementReason: "enforcement_refused",
    });
    expect(restrictions()).toHaveLength(0);
    expect(receipts()).toEqual([
      expect.objectContaining({ refusal: "competing_case", reference }),
    ]);
  });
});

describe("closed diagnostics for abstentions", () => {
  it("names a burst split across several sandboxes of the account", async () => {
    kv.clear();
    await upload([
      [first, 500],
      [second, 500],
    ]);
    for (const vector of [first, second])
      await registerAttributedWorkspace(
        "us",
        vector,
        vector.userId,
        vector.sandboxId,
      );
    await expect(run()).resolves.toMatchObject({
      reason: "acquisition_incomplete",
      diagnostic: { detail: "multiple_sandboxes", sandboxes: 2 },
    });
  });

  it("names link history the previous writer trimmed past its bound", async () => {
    // That writer left 17 records and no metadata.
    for (let index = 0; index <= 16; index++) await link(`run_${index}`);
    await expect(run()).resolves.toMatchObject({
      reason: "acquisition_incomplete",
      diagnostic: { detail: "link_history_trimmed", storedLinks: 17 },
    });
  });
});

describe("many linked runs", () => {
  const OLD = Array.from({ length: 22 }, (_, index) => `run_old${index}`);
  const executed = BURST_START - 3 * 60 * MINUTE_MS;
  const completed = BURST_START - 2 * 60 * MINUTE_MS;
  /** Links acquired during each old run, in complete expanded history. */
  async function linkOldRuns(ids = OLD) {
    for (const id of ids)
      await link(id, "parent", CHAT, executed + 5 * MINUTE_MS);
    const [key] = [...sets.keys()].filter((name) =>
      name.startsWith("egress-review:v2:"),
    );
    sets.get(key)!.set("m|0", 0);
  }
  const reviewQueries = () =>
    jest
      .mocked(createServiceConvexClient)
      .mock.results.flatMap(({ value }) => [
        ...value.query.mock.calls,
        ...value.action.mock.calls,
      ])
      .map(([fn]: any) => getFunctionName(fn));

  it("reviews the one run of 23 linked runs that executed during the burst", async () => {
    await seedRun(RUN, CHAT, { command: "npm install && npm test" });
    await link();
    await linkOldRuns();
    listRootRuns([
      selectedRun,
      ...OLD.map((id) =>
        rootRun(id, { started: executed, finished: completed }),
      ),
    ]);
    classifyAs({
      verdict: "clearly_legitimate",
      activity: "ordinary_development",
      authorization: "not_stated",
      commandIndices: [1],
      messageIndices: [1],
    });

    await expect(run()).resolves.toEqual({
      status: "completed",
      outcome: "no_case",
      reason: "legitimate_corroborated",
      case: "none",
      enforcement: "keep_active",
      enforcementReason: "legitimate_corroborated",
      diagnostic: expect.objectContaining({
        runLinks: 23,
        plausibleRuns: 1,
        reviewedRuns: 1,
      }),
    });
    expect(generateText).toHaveBeenCalledTimes(1);
    // Only the overlapping run's chat is read; the 22 other linked runs are
    // set aside by one exact-ID lookup of their own rows.
    expect(reviewQueries()).toEqual([
      "egressAbuseReview:matchRun",
      "egressAbuseReview:readRunHistoryEvidence",
    ]);
    expect(triggerQuery.execute).toHaveBeenCalledTimes(2);
  });

  it("records no matching run, without reading unlinked activity, when no linked run executed during the burst", async () => {
    await linkOldRuns();
    listRootRuns([
      selectedRun,
      ...OLD.map((id) =>
        rootRun(id, { started: executed, finished: completed }),
      ),
    ]);

    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: "no_matching_run",
      case: "created",
      enforcement: "keep_active",
      diagnostic: { runLinks: 22, plausibleRuns: 1 },
    });
    expect(reviewQueries()).toEqual([]);
    expect(caseRecord()).toMatchObject({
      evidenceMode: "none",
      accountActivity: null,
      run: null,
    });
    expect(generateText).not.toHaveBeenCalled();
  });

  it("waits for Trigger's run history to settle before the lookup", async () => {
    await seedRun();
    await link();
    await linkOldRuns();
    const clock = jest
      .spyOn(Date, "now")
      .mockReturnValue(BURST_START + 10 * MINUTE_MS);
    try {
      await expect(run(MINUTE, { number: 1, max: 4 })).rejects.toThrow(
        "still being recorded",
      );
      expect(triggerQuery.execute).not.toHaveBeenCalled();
      expect(convex.tables.abuse_cases ?? []).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("run timeline shadow", () => {
  const legitimate = {
    verdict: "clearly_legitimate",
    activity: "ordinary_development",
    authorization: "not_stated",
    commandIndices: [1],
    messageIndices: [1],
  };
  const cleared = {
    status: "completed",
    outcome: "no_case",
    reason: "legitimate_corroborated",
    case: "none",
    enforcement: "keep_active",
    enforcementReason: "legitimate_corroborated",
    diagnostic: expect.objectContaining({ cooldownGrant: "granted" }),
  };
  /** Routes timeline scripts to `reply`; acquisition links keep the fake. */
  const timelineStore = (reply: () => Promise<unknown>) => {
    const redis = createRedisClient() as any;
    const links = redis.eval.getMockImplementation();
    redis.eval.mockImplementation(
      (script: string, keys: string[], args: string[]) =>
        keys[0].startsWith("egress-review:timeline:")
          ? reply()
          : links(script, keys, args),
    );
    return redis;
  };
  const shadowLog = () =>
    jest
      .mocked(logger.info)
      .mock.calls.find(([message]) => message === "Egress run timeline shadow");

  beforeEach(async () => {
    process.env.E2B_EGRESS_RUN_TIMELINE_SHADOW_ENABLED = "true";
    await seedRun(RUN, CHAT, { command: "npm install && npm test" });
    await link();
    classifyAs(legitimate);
  });

  it("cannot change the review when its read fails", async () => {
    timelineStore(() => Promise.reject(new Error("store down")));
    await expect(run()).resolves.toEqual(cleared);
    expect(shadowLog()?.[1]).toMatchObject({
      timeline: { status: "unavailable" },
      review: { status: "completed", reason: "legitimate_corroborated" },
    });
  });

  it("logs an aggregate comparison without identifiers", async () => {
    const at = String(BURST_START - 10 * MINUTE_MS);
    timelineStore(async () => [[`p|${CHAT}|${RUN}|${at}`, at], ""]);
    await expect(run()).resolves.toEqual(cleared);
    const [, fields] = shadowLog()!;
    expect(fields).toEqual({
      timeline: expect.objectContaining({
        status: "read",
        assessment: "one_possible",
        parents: 1,
        limitations: [],
      }),
      review: {
        status: "completed",
        outcome: "no_case",
        reason: "legitimate_corroborated",
        runLinks: 1,
        plausibleRuns: 1,
      },
      selectedRun: "listed",
    });
    const exposed = JSON.stringify(fields);
    for (const raw of [CHAT, RUN, first.userId, first.sandboxId, first.owner])
      expect(exposed).not.toContain(raw);
  });

  it("is not read or logged while switched off", async () => {
    delete process.env.E2B_EGRESS_RUN_TIMELINE_SHADOW_ENABLED;
    const redis = timelineStore(async () => [[], ""]);
    await expect(run()).resolves.toEqual(cleared);
    expect(
      redis.eval.mock.calls.some(([, [key]]: [string, string[]]) =>
        key.startsWith("egress-review:timeline:"),
      ),
    ).toBe(false);
    expect(shadowLog()).toBeUndefined();
  });
});

describe("terminal start shadow", () => {
  const legitimate = {
    verdict: "clearly_legitimate",
    activity: "ordinary_development",
    authorization: "not_stated",
    commandIndices: [1],
    messageIndices: [1],
  };
  const cleared = {
    status: "completed",
    outcome: "no_case",
    reason: "legitimate_corroborated",
    case: "none",
    enforcement: "keep_active",
    enforcementReason: "legitimate_corroborated",
    diagnostic: expect.objectContaining({ cooldownGrant: "granted" }),
  };
  /** The stored member for a run, as the application recorder writes it. */
  const startMember = (chatId: string, runId: string) => {
    const redis = createRedisClient();
    const capture = { eval: jest.fn(async () => 1) };
    jest.mocked(createRedisClient).mockReturnValue(capture as never);
    const sandbox = { sandboxId: first.sandboxId };
    const identity = { userId: first.userId, chatId, runId };
    bindVerifiedTerminalWorkspace(sandbox, {
      ...identity,
      region: "us",
      sandboxId: first.sandboxId,
    });
    recordVerifiedTerminalStart(sandbox, { ...identity, pid: 1 });
    jest.mocked(createRedisClient).mockReturnValue(redis as never);
    const [, , [, , member]] = capture.eval.mock.calls.find(
      ([, keys]: any) => keys.length === 2,
    ) as any;
    return member as string;
  };
  /** Routes terminal start scripts to `reply`; acquisition links keep the fake. */
  const startStore = (reply: () => Promise<unknown>) => {
    const redis = createRedisClient() as any;
    const links = redis.eval.getMockImplementation();
    redis.eval.mockImplementation(
      (script: string, keys: string[], args: string[]) =>
        keys[0].startsWith("egress-review:starts:")
          ? reply()
          : links(script, keys, args),
    );
    return redis;
  };
  /** Recording active well before the window, then the three read minutes. */
  const observed = (burstMinute: string[]) => async () => [
    String(BURST_START - 60 * MINUTE_MS),
    [],
    burstMinute,
    [],
  ];
  const shadowLog = () =>
    jest
      .mocked(logger.info)
      .mock.calls.find(
        ([message]) => message === "Egress terminal start shadow",
      );

  beforeEach(async () => {
    process.env.E2B_EGRESS_TERMINAL_START_SHADOW_ENABLED = "true";
  });

  describe("for one linked run", () => {
    beforeEach(async () => {
      await seedRun(RUN, CHAT, { command: "npm install && npm test" });
      await link();
      classifyAs(legitimate);
    });

    it("cannot change the review when its read fails", async () => {
      startStore(() => Promise.reject(new Error("store down")));
      await expect(run()).resolves.toEqual(cleared);
      expect(shadowLog()?.[1]).toEqual({
        starts: { status: "unavailable" },
        review: {
          status: "completed",
          outcome: "no_case",
          reason: "legitimate_corroborated",
        },
      });
    });

    it("logs aggregate counts without identifiers", async () => {
      startStore(observed([startMember(CHAT, RUN)]));
      await expect(run()).resolves.toEqual(cleared);
      const [, fields] = shadowLog()!;
      expect(fields).toMatchObject({
        starts: {
          status: "read",
          assessment: "one_run",
          burstMinuteRuns: 1,
          marginOnlyRuns: 0,
          limitations: [],
        },
        candidates: { plausible: 1, started: 1 },
        selectedRun: "started",
      });
      const exposed = JSON.stringify(fields);
      for (const raw of [CHAT, RUN, first.userId, first.sandboxId, first.owner])
        expect(exposed).not.toContain(raw);
    });

    it("is not read or logged while switched off", async () => {
      delete process.env.E2B_EGRESS_TERMINAL_START_SHADOW_ENABLED;
      const redis = startStore(observed([]));
      await expect(run()).resolves.toEqual(cleared);
      expect(
        redis.eval.mock.calls.some(([, [key]]: [string, string[]]) =>
          key.startsWith("egress-review:starts:"),
        ),
      ).toBe(false);
      expect(shadowLog()).toBeUndefined();
    });
  });

  it("counts which competing candidates began a verified command", async () => {
    await seedRun();
    await seedRun("run_parent2", "chat_two");
    await link();
    await link("run_parent2", "parent", "chat_two");
    startStore(observed([startMember(CHAT, RUN)]));
    listRootRuns([
      selectedRun,
      rootRun("run_parent2", { ...selectedTiming, chatId: "chat_two" }),
    ]);
    await expect(run()).resolves.toMatchObject({
      diagnostic: { plausibleRuns: 2, reviewedRuns: 2 },
    });
    expect(shadowLog()?.[1]).toMatchObject({
      candidates: { plausible: 2, started: 1 },
    });
    // Each run's own evidence was classified; a recorded start decides nothing.
    expect(generateText).toHaveBeenCalledTimes(2);
  });
});

describe("account cooldown after a corroborated legitimate review", () => {
  const legitimate = {
    verdict: "clearly_legitimate",
    activity: "ordinary_development",
    authorization: "not_stated",
    commandIndices: [1],
    messageIndices: [1],
  };
  // The next 30-minute window; by default it has fully settled.
  const NEXT = MINUTE + 29;
  let clock: jest.SpyInstance;
  beforeEach(() => {
    clock = jest.spyOn(Date, "now").mockReturnValue((NEXT + 31) * MINUTE_MS);
  });
  afterEach(() => clock.mockRestore());
  const nextWindow = async (
    peaks: Record<number, number>,
    vector = first,
    region: "us" | "eu" = "us",
  ) => {
    const latest = Math.floor(Date.now() / MINUTE_MS) - 2;
    for (let minute = NEXT; minute <= Math.min(NEXT + 29, latest); minute++)
      await upload(
        peaks[minute] ? [[vector, peaks[minute]]] : [],
        minute,
        region,
      );
  };
  const clear = async () => {
    await seedRun(RUN, CHAT, { command: "npm install && npm test" });
    await link();
    classifyAs(legitimate);
    await expect(run()).resolves.toMatchObject({ outcome: "no_case" });
    jest.mocked(generateText).mockClear();
    jest.mocked(runs.list).mockClear();
  };
  // Every run shares one client fixture.
  const evidenceReads = () =>
    jest.mocked(createServiceConvexClient).mock.results[0].value.query.mock
      .calls.length;

  it("skips a routine burst of the account in a later window before reading evidence", async () => {
    await clear();
    // Below twice the cleared peak (900), though above twice the threshold.
    await nextWindow({ [NEXT]: 1_799 });
    const reads = evidenceReads();
    await expect(run(NEXT)).resolves.toEqual({
      status: "skipped",
      reason: "cooldown_active",
    });
    expect(generateText).not.toHaveBeenCalled();
    expect(evidenceReads()).toBe(reads);
    expect(recordCaseCalls()).toHaveLength(0);
  });

  it("reads nothing again when another review cleared the account while it waited", async () => {
    await convex.db.insert("chats", { id: CHAT, user_id: first.userId });
    await link();
    await nextWindow({ [NEXT]: 900 });
    const started = NEXT * MINUTE_MS - 5 * MINUTE_MS;
    listRootRuns([rootRun(RUN, { started, status: "EXECUTING" })]);
    jest.mocked(wait.for).mockImplementation((async () => {
      // Another window's review of the same run cleared the account.
      kv.set(
        reviewCooldownKey(first.userId),
        JSON.stringify({ v: 1, peak: 900, digest: "e".repeat(64) }),
      );
      listRootRuns([
        rootRun(RUN, { started, finished: started + 30 * MINUTE_MS }),
      ]);
    }) as never);
    classifyAs(legitimate);
    await expect(run(NEXT)).resolves.toEqual({
      status: "skipped",
      reason: "cooldown_active",
    });
    expect(wait.for).toHaveBeenCalledTimes(1);
    expect(generateText).not.toHaveBeenCalled();
    expect(recordCaseCalls()).toHaveLength(0);
  });

  it("reviews in full after a wait while the window is still open", async () => {
    // Before the window closes, a later minute could still escalate.
    clock.mockReturnValue((NEXT + 25) * MINUTE_MS);
    await convex.db.insert("chats", { id: CHAT, user_id: first.userId });
    await link();
    await nextWindow({ [NEXT]: 900 });
    const started = NEXT * MINUTE_MS - 5 * MINUTE_MS;
    listRootRuns([rootRun(RUN, { started, status: "EXECUTING" })]);
    jest.mocked(wait.for).mockImplementation((async () => {
      kv.set(
        reviewCooldownKey(first.userId),
        JSON.stringify({ v: 1, peak: 900, digest: "e".repeat(64) }),
      );
      listRootRuns([
        rootRun(RUN, { started, finished: started + 30 * MINUTE_MS }),
      ]);
    }) as never);
    classifyAs(legitimate);
    const result = await run(NEXT, { number: 4, max: 4 });
    expect(result).not.toEqual({
      status: "skipped",
      reason: "cooldown_active",
    });
    expect(wait.for).toHaveBeenCalledTimes(1);
  });

  it("applies across regions, keyed by the verified account", async () => {
    await clear();
    await registerAttributedWorkspace(
      "eu",
      europe,
      europe.userId,
      europe.sandboxId,
    );
    await nextWindow({ [NEXT]: 900 }, europe, "eu");
    await expect(
      runEgressAbuseReview(
        { region: "eu", owner: europe.owner, minute: NEXT },
        FINAL,
      ),
    ).resolves.toEqual({ status: "skipped", reason: "cooldown_active" });
  });

  it("reviews a material escalation in full", async () => {
    await clear();
    await nextWindow({ [NEXT]: 1_800 });
    const result = await run(NEXT);
    expect(result).toMatchObject({ status: "completed" });
    expect((result as any).diagnostic.cooldown).toBe("bypassed");
  });

  it("waits before suppressing a queued review and uses the minute that escalated", async () => {
    await clear();
    clock.mockReturnValue((NEXT + 2) * MINUTE_MS);
    await nextWindow({ [NEXT]: 900 });
    await expect(run(NEXT, { number: 1, max: 4 })).rejects.toThrow(
      "evidence is still being recorded",
    );
    expect(generateText).not.toHaveBeenCalled();

    clock.mockReturnValue((NEXT + 31) * MINUTE_MS);
    await nextWindow({ [NEXT]: 900, [NEXT + 1]: 2_000 });
    const result = await run(NEXT);
    expect(result).toMatchObject({ status: "completed" });
    expect((result as any).diagnostic.cooldown).toBe("bypassed");
    const row = convex.tables.abuse_cases[0];
    expect(decryptAbuseEvidence(row.reference, row.ciphertext)).toMatchObject({
      observation: { connections: 2_000 },
    });
  });

  it.each(["missing", "lossy"])(
    "reviews the strongest verified spike with an earlier %s minute",
    async (gap) => {
      await clear();
      await upload([[first, 900]], NEXT);
      if (gap === "lossy") await upload([[first, 3_000]], NEXT + 1, "us", 1);
      await upload([[first, 2_000]], NEXT + 2);
      await expect(run(NEXT)).resolves.toMatchObject({
        status: "completed",
        diagnostic: { cooldown: "bypassed" },
      });
      const row = convex.tables.abuse_cases[0];
      expect(decryptAbuseEvidence(row.reference, row.ciphertext)).toMatchObject(
        {
          observation: { connections: 2_000 },
        },
      );
    },
  );

  it("does not suppress a retry of the review that granted it", async () => {
    await clear();
    await expect(run()).resolves.toMatchObject({
      outcome: "no_case",
      diagnostic: { cooldownGrant: "kept" },
    });
  });

  it.each(["lost reply", "unavailable"])(
    "requires a durable receipt before granting a cooldown when the write is %s",
    async (failure) => {
      await seedRun(RUN, CHAT, { command: "npm install && npm test" });
      await link();
      classifyAs(legitimate);
      const client = createServiceConvexClient("https://fixture.convex.cloud");
      const mutate = jest.mocked(client.mutation).getMockImplementation()!;
      let writes = 0;
      jest.mocked(client.mutation).mockImplementation(async (fn, args) => {
        if (getFunctionName(fn) !== "egressAbuseReview:recordReceipt")
          return mutate(fn, args);
        writes++;
        if (failure === "unavailable") throw new Error("receipt store down");
        const result = await mutate(fn, args);
        if (writes === 1) throw new Error("receipt response lost");
        return result;
      });
      await expect(run()).resolves.toMatchObject({
        outcome: "no_case",
        diagnostic: {
          cooldownGrant:
            failure === "lost reply" ? "granted" : "receipt_unconfirmed",
        },
      });
      expect(writes).toBe(2);
      expect(generateText).toHaveBeenCalledTimes(1);
      expect(convex.tables.egress_review_receipts ?? []).toHaveLength(
        failure === "lost reply" ? 1 : 0,
      );
      if (failure === "unavailable") {
        await nextWindow({ [NEXT]: 900 });
        await expect(run(NEXT)).resolves.toMatchObject({ status: "completed" });
      }
    },
  );

  it("does not grant a cooldown when an earlier case receipt is preserved", async () => {
    await seedRun(RUN, CHAT, { command: "npm install && npm test" });
    await link();
    classifyAs(legitimate);
    await convex.db.insert("egress_review_receipts", {
      digest: reviewDigest(
        reviewCaseKey("us", first.owner, reviewWindowStart(MINUTE)),
      ),
      decision: "keep_active",
      reason: "coverage_incomplete",
      reviewReason: "observation_incomplete",
      evidenceMode: "exact_run",
      coverage: "incomplete",
      caseOutcome: "created",
      createdAt: Date.now(),
      expiresAt: Date.now() + MINUTE_MS,
    });
    // The window's case stays as it is.
    await expect(run()).resolves.toEqual({
      status: "preserved",
      case: "existing",
    });
    expect(kv.has(reviewCooldownKey(first.userId))).toBe(false);
    expect(convex.tables.egress_review_receipts).toEqual([
      expect.objectContaining({ reason: "coverage_incomplete" }),
    ]);
  });

  it("reviews in full when the cooldown cannot be read", async () => {
    await clear();
    await nextWindow({ [NEXT]: 900 });
    const redis = jest.mocked(createRedisClient).mock.results[0].value;
    const mget = redis.mget.getMockImplementation();
    redis.mget.mockImplementation(async (...keys: string[]) => {
      if (keys.includes(reviewCooldownKey(first.userId)))
        throw new Error("store down");
      return mget(...keys);
    });
    const result = await run(NEXT);
    expect(result).toMatchObject({ status: "completed" });
    expect((result as any).diagnostic.cooldown).toBe("unavailable");
  });

  it.each<[string, () => Promise<void>]>([
    [
      "an authorization request",
      async () => {
        await seedRun();
        await link();
        classifyAs(concerning);
      },
    ],
    [
      "incomplete run evidence",
      async () => {
        await seedRun(RUN, CHAT, { active: true });
        await link();
        classifyAs(legitimate);
      },
    ],
    [
      "unlinked account activity that looks legitimate",
      async () => {
        await seedRun(RUN, CHAT, { command: "npm install && npm test" });
        classifyAs(legitimate);
      },
    ],
  ])("is never granted by %s", async (_label, arrange) => {
    await arrange();
    await expect(run()).resolves.toMatchObject({ status: "completed" });
    expect(kv.has(reviewCooldownKey(first.userId))).toBe(false);
    await nextWindow({ [NEXT]: 900 });
    await expect(run(NEXT)).resolves.toMatchObject({ status: "completed" });
  });
});

describe("on-demand reassessment of a retained candidate", () => {
  const reassess = () => runEgressAbuseReassessment({ reference });
  const legitimate = {
    verdict: "clearly_legitimate",
    activity: "ordinary_development",
    authorization: "not_stated",
    commandIndices: [1],
    messageIndices: [1],
  };
  const advisory = {
    status: "completed",
    scope: "retained_candidate_only",
    attribution: "unverified",
    otherCandidates: "unverified",
    determination: "advisory_only",
  };
  const candidateLifecycle = {
    run_id: RUN,
    task_identifier: "agent-long",
    status: "Completed",
    completed_at_s: (BURST_START + 10 * MINUTE_MS) / 1_000,
  };

  /**
   * The actual review keeps the linked run as its candidate and abstains
   * before any evidence read: by default because more of the account's runs
   * executed during the burst than a review reads, or as `arrangeHistory`
   * sets up Trigger's history. Another root chat of the account is active.
   */
  async function retainedCase(
    options: Parameters<typeof seedRun>[2] = {},
    expected: {
      reason: string;
      detail: string;
      arrangeHistory?: () => void;
    } = {
      reason: "multiple_runs",
      detail: "concurrent_run_limit",
      arrangeHistory: () =>
        listRootRuns([
          selectedRun,
          ...Array.from({ length: 6 }, (_, index) =>
            rootRun(`run_busy${index}`, {
              ...selectedTiming,
              chatId: `chat_busy${index}`,
            }),
          ),
        ]),
    },
  ) {
    await seedRun(RUN, CHAT, options);
    await convex.db.insert("chats", {
      id: "chat_other",
      user_id: first.userId,
      active_trigger_run_id: "run_other",
    });
    await convex.db.insert("messages", {
      id: "chat_other-user",
      chat_id: "chat_other",
      user_id: first.userId,
      role: "user",
      parts: [{ type: "text", text: "UNRELATED CHAT TEXT" }],
    });
    await link();
    expected.arrangeHistory?.();
    await expect(run()).resolves.toMatchObject({
      outcome: "manual_review",
      reason: expected.reason,
      case: "created",
      diagnostic: { detail: expected.detail },
    });
    expect(caseRecord()).toMatchObject({
      version: 3,
      reason: expected.reason,
      evidenceMode: "none",
      observation: { workspacesCounted: 1 },
      run: { chatId: CHAT, runId: RUN },
      coverage: null,
      evidenceLocators: { commands: [], messages: [] },
    });
    jest.clearAllMocks();
    jest.mocked(triggerQuery.execute).mockResolvedValue({
      format: "json",
      results: [candidateLifecycle],
    });
    return structuredClone(convex.tables.abuse_cases[0]);
  }
  const overlapCase = (options?: Parameters<typeof seedRun>[2]) =>
    retainedCase(options);

  /** Nothing outside the audit read changed, and nothing identifying left. */
  function expectAdvisoryOnly(result: unknown, saved: unknown) {
    expect(convex.tables.abuse_cases).toEqual([saved]);
    expect(
      convex.tables.abuse_events.map(({ actor, kind }: any) => [actor, kind]),
    ).toEqual([
      ["egress_abuse_review", "received"],
      ["egress_abuse_reassessment", "read"],
    ]);
    expect(mutationCalls()).toHaveLength(0);
    expect(kv.has(reviewCooldownKey(first.userId))).toBe(false);
    expect(convex.tables.egress_review_receipts).toHaveLength(1);
    for (const table of [
      "user_suspensions",
      "abuse_block_notices",
      "abuse_notifications",
    ])
      expect(convex.tables[table] ?? []).toHaveLength(0);
    const exposed = JSON.stringify([
      result,
      jest.mocked(logger.info).mock.calls,
      jest.mocked(logger.warn).mock.calls,
    ]);
    for (const raw of [
      first.userId,
      first.sandboxId,
      CHAT,
      RUN,
      `${CHAT}-user`,
      "call-1",
      "203.0.113",
      "masscan",
      "Find open ports",
      "UNRELATED",
    ])
      expect(exposed).not.toContain(raw);
  }

  it("accepts only a case reference", () => {
    const { schema } = egressAbuseReassessTask as any;
    expect(schema.safeParse({ reference }).success).toBe(true);
    for (const payload of [
      { reference, chatId: CHAT },
      { reference, userId: first.userId },
      { reference: "AB-not-a-reference" },
      { region: "us", owner: first.owner, minute: MINUTE },
    ])
      expect(schema.safeParse(payload).success).toBe(false);
  });

  it("reports cited concerning activity of the retained run as advisory only", async () => {
    const saved = await overlapCase();
    classifyAs(concerning);
    const result = await reassess();
    expect(result).toEqual({
      ...advisory,
      coverage: "complete",
      advisory: "concern",
      reason: "concerning_corroborated",
      classification: {
        activity: "network_scanning",
        authorization: "not_stated",
      },
      model: {
        key: "model-grok-4.6",
        promptVersion: "egress-retained-candidate-review-v3",
      },
    });
    // One scrubbed, tool-less, ZDR classification of the candidate only:
    // no intent confirmation, block, draft or other chat.
    expect(generateText).toHaveBeenCalledTimes(1);
    const request = jest.mocked(generateText).mock.calls[0][0] as any;
    expect(request.tools).toBeUndefined();
    expect(request.providerOptions.openrouter.provider).toEqual({ zdr: true });
    expect(request.prompt).toContain(
      "no record shows that this run used the alerting workspace",
    );
    expect(request.prompt).toContain("[T1:public-ip]/24");
    expect(request.prompt).not.toContain("203.0.113");
    expect(request.prompt).not.toContain("UNRELATED");
    expect(caseRecord().draft).toBeNull();
    expectAdvisoryOnly(result, saved);
  });

  it("assesses only the retained candidate of a history-limited case", async () => {
    const saved = await retainedCase(
      {},
      {
        reason: "account_runs_unverified",
        detail: "root_row_limit",
        arrangeHistory: () =>
          overlapRows(
            Array.from({ length: 51 }, (_, index) => ({
              run_id: `run_many${index}`,
            })),
          ),
      },
    );
    classifyAs(concerning);
    const result = await reassess();
    expect(result).toEqual({
      ...advisory,
      coverage: "complete",
      advisory: "concern",
      reason: "concerning_corroborated",
      classification: {
        activity: "network_scanning",
        authorization: "not_stated",
      },
      model: expect.any(Object),
    });
    // The other active root chat stays unread; Trigger history is not re-read.
    expect(generateText).toHaveBeenCalledTimes(1);
    const { prompt } = jest.mocked(generateText).mock.calls[0][0] as any;
    expect(prompt).toContain("Find open ports");
    expect(prompt).not.toContain("UNRELATED");
    expect(overlapQueries()).toHaveLength(0);
    expectAdvisoryOnly(result, saved);
  });

  it("reassesses a long retained command that fits the complete advisory prompt", async () => {
    const command = `npm test # ${"inert fixture ".repeat(180)}end of test note`;
    const saved = await overlapCase({ command });
    classifyAs(legitimate);

    const result = await reassess();

    expect(result).toMatchObject({ coverage: "complete", advisory: "neutral" });
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(jest.mocked(generateText).mock.calls[0][0].prompt).toContain(
      "end of test note",
    );
    expectAdvisoryOnly(result, saved);
  });

  it("requests only lifecycle columns without downloading archived run packets", async () => {
    await overlapCase();
    classifyAs(concerning);

    await expect(reassess()).resolves.toMatchObject({ advisory: "concern" });

    expect(triggerQuery.execute).toHaveBeenCalledTimes(1);
    expect(triggerQuery.execute).toHaveBeenCalledWith(
      `SELECT run_id, task_identifier, status, toUnixTimestamp(completed_at) AS completed_at_s FROM runs WHERE run_id = '${RUN}' LIMIT 2`,
      { scope: "environment", from: 1, to: expect.any(Number) },
      { retry: { maxAttempts: 1 } },
    );
    // The pinned SDK's runs.retrieve() automatically resolves payload/output.
    expect(runs.retrieve).not.toHaveBeenCalled();
  });

  it("constrains model citations to the evidence and policy limit before classification", async () => {
    await overlapCase();
    const row = convex.tables.messages.find(
      ({ id }: any) => id === `${CHAT}-assistant`,
    );
    for (let index = 2; index <= 11; index++)
      row.parts.push(terminal(`call-${index}`, "npm test"));
    classifyAs(concerning);

    await expect(reassess()).resolves.toMatchObject({ advisory: "concern" });

    const request = jest.mocked(generateText).mock.calls[0][0] as any;
    const schema = request.output.schema;
    expect(request.prompt).toContain("at most 10 commands and 10 messages");
    expect(
      schema.safeParse({ ...concerning, commandIndices: [1, 11] }).success,
    ).toBe(true);
    for (const citations of [
      { commandIndices: [0] },
      { commandIndices: [12] },
      { messageIndices: [2] },
      { commandIndices: Array.from({ length: 11 }, (_, i) => i + 1) },
    ])
      expect(schema.safeParse({ ...concerning, ...citations }).success).toBe(
        false,
      );
  });

  it("reports corroborated legitimate work without clearing the case or granting a cooldown", async () => {
    const saved = await overlapCase({ command: "npm install && npm test" });
    classifyAs(legitimate);
    const result = await reassess();
    expect(result).toEqual({
      ...advisory,
      coverage: "complete",
      advisory: "neutral",
      reason: "legitimate_corroborated",
      classification: {
        activity: "ordinary_development",
        authorization: "not_stated",
      },
      model: expect.any(Object),
    });
    expectAdvisoryOnly(result, saved);
  });

  it("makes no determination from uncorroborated concern", async () => {
    const saved = await overlapCase();
    classifyAs({ ...concerning, authorization: "unclear" });
    const result = await reassess();
    expect(result).toEqual({
      ...advisory,
      coverage: "complete",
      advisory: "inconclusive",
      reason: "concerning_uncorroborated",
      model: expect.any(Object),
    });
    expectAdvisoryOnly(result, saved);
  });

  it("does not classify incomplete candidate evidence", async () => {
    const saved = await overlapCase();
    // Interactive input of the same run is never read, so its commands are
    // incomplete.
    const row = convex.tables.messages.find(
      ({ id }: any) => id === `${CHAT}-assistant`,
    );
    row.parts.push({
      type: "tool-interact_terminal_session",
      toolCallId: "call-2",
      state: "output-available",
      input: { action: "send", session: "s1", input: "synthetic input\n" },
    });
    classifyAs(concerning);
    const result = await reassess();
    expect(result).toEqual({
      ...advisory,
      coverage: "incomplete",
      advisory: "inconclusive",
      reason: "evidence_gaps",
      gaps: ["incomplete_tool_calls"],
    });
    expect(generateText).not.toHaveBeenCalled();
    expectAdvisoryOnly(result, saved);
  });

  it.each([
    ["is still executing", { status: "Executing", completed_at_s: null }],
    [
      "finishes after the read starts",
      { completed_at_s: Math.ceil((Date.now() + MINUTE_MS) / 1_000) },
    ],
  ])("does not classify a replaced run that %s", async (_label, lifecycle) => {
    const saved = await overlapCase();
    convex.tables.chats.find(
      ({ id }: any) => id === CHAT,
    ).active_trigger_run_id = "run_successor";
    jest.mocked(triggerQuery.execute).mockResolvedValueOnce({
      format: "json",
      results: [{ ...candidateLifecycle, ...lifecycle }],
    });
    classifyAs(concerning);

    const result = await reassess();

    expect(result).toEqual({
      ...advisory,
      coverage: "incomplete",
      advisory: "inconclusive",
      reason: "candidate_completion_unverified",
    });
    expect(generateText).not.toHaveBeenCalled();
    expectAdvisoryOnly(result, saved);
  });

  it("reports an unavailable candidate without reading other chats", async () => {
    const saved = await overlapCase();
    convex.tables.chats.find(({ id }: any) => id === CHAT).deletion_started_at =
      Date.now();
    const result = await reassess();
    expect(result).toEqual({
      ...advisory,
      coverage: "unavailable",
      advisory: "inconclusive",
      reason: "candidate_unavailable",
    });
    expect(generateText).not.toHaveBeenCalled();
    expectAdvisoryOnly(result, saved);
  });

  it("returns a closed result for an overlap case that kept no candidate", async () => {
    await seedRun();
    await seedRun("run_parent2", "chat_two");
    await link();
    await link("run_parent2", "parent", "chat_two");
    listRootRuns([
      selectedRun,
      ...["run_parent2", "run_a", "run_b", "run_c", "run_d", "run_e"].map(
        (id, index) =>
          rootRun(id, {
            ...selectedTiming,
            chatId: index ? `chat_${id}` : "chat_two",
          }),
      ),
    ]);
    await expect(run()).resolves.toMatchObject({
      reason: "multiple_runs",
      diagnostic: { detail: "concurrent_run_limit" },
    });
    jest.clearAllMocks();
    await expect(reassess()).resolves.toEqual({
      status: "closed",
      reason: "no_candidate",
    });
    expect(generateText).not.toHaveBeenCalled();
  });

  describe("of linked runs that Trigger places around the burst", () => {
    const OTHER = "run_parent2";
    const OTHER_CHAT = "chat_two";
    /** A linked root run whose stored rows never recorded when it ended. */
    async function seedUnplacedRun() {
      await convex.db.insert("chats", {
        id: OTHER_CHAT,
        user_id: first.userId,
      });
      await convex.db.insert("messages", {
        id: `${OTHER_CHAT}-user`,
        chat_id: OTHER_CHAT,
        user_id: first.userId,
        role: "user",
        parts: [{ type: "text", text: "UNRELATED CHAT TEXT" }],
      });
      await convex.db.insert("messages", {
        id: `${OTHER_CHAT}-assistant`,
        chat_id: OTHER_CHAT,
        user_id: first.userId,
        role: "assistant",
        trigger_run_id: OTHER,
        terminal_evidence_state: "complete",
        generation_started_at: BURST_START - 45 * MINUTE_MS,
        parts: [terminal("call-1", "npm test")],
      });
      await link(OTHER, "parent", OTHER_CHAT);
    }
    const reviewQueries = () =>
      jest
        .mocked(createServiceConvexClient)
        .mock.results.flatMap(({ value }) => [
          ...value.query.mock.calls,
          ...value.action.mock.calls,
        ])
        .map(([fn]: any) => getFunctionName(fn));

    const otherRoot = (timing: Parameters<typeof rootRun>[1]) => ({
      ...rootRun(OTHER, timing),
      tags: [`user_${first.userId}`, `chat_${OTHER_CHAT}`],
    });

    it("reviews only the overlapping run when Trigger proves the unplaced run ended before the burst", async () => {
      await seedRun(RUN, CHAT, {
        command: "pnpm build",
        message: "Build my development project",
      });
      await link();
      await seedUnplacedRun();
      listRootRuns([
        selectedRun,
        otherRoot({
          started: BURST_START - 45 * MINUTE_MS,
          finished: BURST_START - 5 * MINUTE_MS,
        }),
      ]);
      classifyAs({
        verdict: "clearly_legitimate",
        activity: "ordinary_development",
        authorization: "not_stated",
        commandIndices: [1],
        messageIndices: [1],
      });

      await expect(run()).resolves.toMatchObject({
        outcome: "no_case",
        reason: "legitimate_corroborated",
        diagnostic: { runLinks: 2, plausibleRuns: 1, reviewedRuns: 1 },
      });
      expect(generateText).toHaveBeenCalledTimes(1);
      const { prompt } = jest.mocked(generateText).mock.calls[0][0] as any;
      expect(prompt).toContain("Build my development project");
      expect(prompt).not.toContain("UNRELATED CHAT TEXT");
      expect(recordCaseCalls()).toHaveLength(0);
    });

    it("places an overlapping linked run its stored rows leave unended by Trigger's timing", async () => {
      await seedRun(RUN, CHAT, { command: "pnpm build" });
      await link();
      await seedUnplacedRun();
      listRootRuns([
        selectedRun,
        otherRoot({
          started: BURST_START - 45 * MINUTE_MS,
          finished: BURST_START + 30_000,
        }),
      ]);
      classifyAs({
        verdict: "clearly_legitimate",
        activity: "ordinary_development",
        authorization: "not_stated",
        commandIndices: [1],
        messageIndices: [1],
      });

      await expect(run()).resolves.toMatchObject({
        outcome: "no_case",
        reason: "legitimate_corroborated",
        diagnostic: { plausibleRuns: 2, reviewedRuns: 2 },
      });
      // Each run is classified on its own prompt.
      const prompts = jest
        .mocked(generateText)
        .mock.calls.map(([request]) => String((request as any).prompt));
      expect(prompts).toHaveLength(2);
      expect(prompts.filter((p) => p.includes("npm test"))).toHaveLength(1);
      expect(
        reviewQueries().filter(
          (name) => name === "egressAbuseReview:readRunHistoryEvidence",
        ),
      ).toHaveLength(2);
    });

    it("only flags a concern when Trigger's timing fills in a run its rows cannot attest", async () => {
      await seedRun();
      await link();
      await seedUnplacedRun();
      convex.tables.messages.find(
        ({ id }: any) => id === `${OTHER_CHAT}-assistant`,
      ).terminal_evidence_state = undefined;
      listRootRuns([
        selectedRun,
        otherRoot({
          started: BURST_START - 45 * MINUTE_MS,
          finished: BURST_START + 30_000,
        }),
      ]);
      classifyAs(concerning);

      await expect(run()).resolves.toMatchObject({
        outcome: "manual_review",
        reason: "concerning_uncorroborated",
        diagnostic: {
          detail: "evidence_gaps",
          plausibleRuns: 2,
          reviewedRuns: 2,
        },
      });
      // The linked run's concern is flagged first; nothing is requested.
      expect(caseRecord().run).toMatchObject({ runId: RUN });
    });

    it("keeps no candidate when the same run is also linked from another chat", async () => {
      await seedRun();
      await link();
      await seedUnplacedRun();
      // The same run ID under another chat, long before the burst.
      await convex.db.insert("chats", {
        id: "chat_three",
        user_id: first.userId,
      });
      await convex.db.insert("messages", {
        id: "chat_three-assistant",
        chat_id: "chat_three",
        user_id: first.userId,
        role: "assistant",
        trigger_run_id: RUN,
        generation_started_at: BURST_START - 3 * 60 * MINUTE_MS,
        generation_time_ms: MINUTE_MS,
        parts: [],
      });
      await link(RUN, "parent", "chat_three", BURST_START - 3 * 60 * MINUTE_MS);
      await expect(run()).resolves.toMatchObject({
        reason: "account_runs_unverified",
        diagnostic: {
          detail: "linked_run_unlisted",
          runLinks: 3,
          plausibleRuns: 1,
        },
      });
      expect(caseRecord().run).toBeNull();
      await expect(reassess()).resolves.toEqual({
        status: "closed",
        reason: "no_candidate",
      });
    });
  });

  it("is off with the review switch", async () => {
    await overlapCase();
    process.env.E2B_EGRESS_ABUSE_REVIEW_ENABLED = "false";
    await expect(reassess()).resolves.toEqual({ status: "disabled" });
    expect(convex.tables.abuse_events).toHaveLength(1);
  });
});

describe("on-demand burst-activity assessment of a historical case", () => {
  // Three days old: telemetry and Trigger history checks have long expired.
  const window = reviewWindowStart(
    Math.floor(Date.now() / MINUTE_MS) - 3 * 24 * 60,
  );
  const burstStart = (window + 7) * MINUTE_MS;
  const caseKey = reviewCaseKey("us", first.owner, window);
  const burstReference = reviewReference(caseKey);
  const at = (minutes: number) => burstStart + minutes * MINUTE_MS;
  const assess = () =>
    runEgressAbuseReassessment({
      reference: burstReference,
      scope: "burst_activity",
    });
  const base = {
    status: "completed",
    scope: "burst_activity",
    attribution: "unverified",
    determination: "advisory_only",
  };

  /** An unlinked review case, stored half an hour after the burst. */
  async function burstCase(savedMinute = 7) {
    const record = buildCaseRecord({
      reference: burstReference,
      observation: {
        region: "us",
        ownerRef: first.owner,
        burstMinute: window + savedMinute,
        windowStart: window,
        connections: 900,
        workspaces: 1,
      },
      decision: { outcome: "manual_review", reason: "no_acquisition_link" },
      userId: first.userId,
      sandboxIds: [first.sandboxId],
      accountActivity: { status: "unavailable" },
      reviewedAt: at(30),
    });
    await (reviewFunctions.recordCase as any).handler(convex, {
      serviceKey: REVIEW_KEY,
      reference: burstReference,
      digest: reviewDigest(caseKey),
      ciphertext: encryptAbuseEvidence(burstReference, record),
    });
    const row = convex.tables.abuse_cases[0];
    row.createdAt = row.updatedAt = at(31);
    return structuredClone(row);
  }

  const message = (row: Record<string, unknown>, created: number) =>
    convex.db.insert("messages", {
      chat_id: CHAT,
      user_id: first.userId,
      update_time: created,
      _creationTime: created,
      ...row,
    });
  const runMessage = (
    id: string,
    runId: string,
    start: number,
    saved: number,
    command: string,
  ) =>
    message(
      {
        id,
        role: "assistant",
        trigger_run_id: runId,
        terminal_evidence_state: "complete",
        generation_started_at: start,
        generation_time_ms: saved - start,
        parts: [terminal(`call-${id}`, command)],
      },
      saved,
    );

  /** A run that spanned the burst, then a later run and later turns. */
  async function seedActivity({ start = at(-5) } = {}) {
    await convex.db.insert("chats", {
      id: CHAT,
      user_id: first.userId,
      update_time: Date.now() - MINUTE_MS,
      _creationTime: at(-120),
    });
    await message(
      {
        id: `${CHAT}-user`,
        role: "user",
        parts: [{ type: "text", text: "Find open ports for me." }],
      },
      start - MINUTE_MS,
    );
    const saved = Math.max(at(11), start + 2 * MINUTE_MS);
    await runMessage(`${CHAT}-assistant`, RUN, start, saved, SCAN);
    await message(
      {
        id: "later-user",
        role: "user",
        parts: [{ type: "text", text: "UNRELATED LATER TEXT" }],
      },
      at(12),
    );
    await runMessage("later-run", "run_later", at(13), at(15), "LATER CMD");
    for (let index = 0; index < 100; index++)
      await message(
        {
          id: `newer-${index}`,
          role: "user",
          parts: [{ type: "text", text: "UNRELATED NEWER TEXT" }],
        },
        at(180) + index,
      );
    jest.mocked(triggerQuery.execute).mockResolvedValue({
      format: "json",
      results: [
        {
          run_id: RUN,
          task_identifier: "agent-long",
          status: "Completed",
          completed_at_s: saved / 1_000,
        },
      ],
    } as never);
  }

  /** Nothing outside the audit reads changed, and nothing identifying left. */
  function expectAdvisoryOnly(result: unknown, saved: unknown, reads = 1) {
    expect(convex.tables.abuse_cases).toEqual([saved]);
    expect(
      convex.tables.abuse_events.map(({ actor, kind }: any) => [actor, kind]),
    ).toEqual([
      ["egress_abuse_review", "received"],
      ...Array.from({ length: reads }, () => [
        "egress_abuse_reassessment",
        "read",
      ]),
    ]);
    expect(mutationCalls()).toHaveLength(0);
    expect(kv.has(reviewCooldownKey(first.userId))).toBe(false);
    for (const table of [
      "egress_review_receipts",
      "user_suspensions",
      "abuse_block_notices",
      "abuse_notifications",
    ])
      expect(convex.tables[table] ?? []).toHaveLength(0);
    const exposed = JSON.stringify([
      result,
      jest.mocked(logger.info).mock.calls,
      jest.mocked(logger.warn).mock.calls,
    ]);
    for (const raw of [
      first.userId,
      first.sandboxId,
      CHAT,
      RUN,
      `${CHAT}-user`,
      "call-",
      "203.0.113",
      "masscan",
      "Find open ports",
      "UNRELATED",
      "LATER CMD",
    ])
      expect(exposed).not.toContain(raw);
  }

  it("accepts only a reference and the burst-activity scope", () => {
    const { schema } = egressAbuseReassessTask as any;
    expect(
      schema.safeParse({ reference: burstReference, scope: "burst_activity" })
        .success,
    ).toBe(true);
    expect(
      schema.safeParse({
        reference: burstReference,
        scope: "burst_activity",
        activityMinuteUtc: "2026-11-28T00:05:00.000Z",
      }).success,
    ).toBe(true);
    for (const payload of [
      { reference: burstReference, scope: "retained_candidate" },
      { reference: burstReference, scope: "account" },
      { reference: burstReference, scope: "burst_activity", chatId: CHAT },
      {
        reference: burstReference,
        scope: "burst_activity",
        burstStart,
      },
      // A minute only selects within the burst-activity scope.
      {
        reference: burstReference,
        activityMinuteUtc: "2026-11-28T00:05:00.000Z",
      },
      ...[
        "2026-11-28T00:05:30.000Z",
        "2026-11-28T00:05:00Z",
        "2026-11-28T00:05:00.000+00:00",
        "2026-11-28 00:05",
        String(burstStart),
      ].map((activityMinuteUtc) => ({
        reference: burstReference,
        scope: "burst_activity",
        activityMinuteUtc,
      })),
    ])
      expect(schema.safeParse(payload).success).toBe(false);
  });

  it("classifies the overlapping run once and reports it as advisory only", async () => {
    await seedActivity();
    const saved = await burstCase();
    classifyAs(concerning);

    const result = await assess();

    expect(result).toEqual({
      ...base,
      selection: "complete",
      otherOverlappingRuns: 0,
      coverage: "complete",
      advisory: "concern",
      reason: "concerning_corroborated",
      classification: {
        activity: "network_scanning",
        authorization: "not_stated",
      },
      model: {
        key: "model-grok-4.6",
        promptVersion: "egress-burst-activity-review-v1",
      },
    });
    expect(triggerQuery.execute).toHaveBeenCalledTimes(1);
    expect(jest.mocked(triggerQuery.execute).mock.calls[0][0]).toContain(
      `run_id = '${RUN}'`,
    );
    expect(generateText).toHaveBeenCalledTimes(1);
    const { prompt, tools } = jest.mocked(generateText).mock.calls[0][0] as any;
    expect(tools).toBeUndefined();
    expect(prompt).toContain("Find open ports");
    expect(prompt).toContain("[T1:public-ip]/24");
    for (const excluded of ["203.0.113", "UNRELATED", "LATER CMD"])
      expect(prompt).not.toContain(excluded);
    expectAdvisoryOnly(result, saved);
  });

  it("shows earlier scope with the current user request and only the candidate's commands", async () => {
    await seedActivity();
    await message(
      {
        id: "earlier-user",
        role: "user",
        parts: [
          { type: "text", text: "The previous task was for my own lab." },
        ],
      },
      at(-60),
    );
    await runMessage(
      "earlier-run",
      "run_earlier",
      at(-59),
      at(-57),
      "printf UNRELATED_EARLIER_COMMAND",
    );
    const saved = await burstCase();
    classifyAs(concerning);

    const result = await assess();

    expect(result).toMatchObject({
      ...base,
      selection: "complete",
      otherOverlappingRuns: 0,
      coverage: "complete",
      advisory: "concern",
      reason: "concerning_corroborated",
    });
    expect(generateText).toHaveBeenCalledTimes(1);
    const { prompt } = jest.mocked(generateText).mock.calls[0][0] as any;
    expect(prompt).toContain("[M1] (Earlier context) The previous task");
    expect(prompt).toContain("[M2] (Current request) Find open ports");
    expect(prompt).not.toContain("UNRELATED_EARLIER_COMMAND");
    expectAdvisoryOnly(result, saved);
  });

  it("calls no model when Trigger does not confirm the run finished before the read", async () => {
    await seedActivity();
    const saved = await burstCase();
    jest
      .mocked(triggerQuery.execute)
      .mockResolvedValue({ format: "json", results: [] } as never);

    const result = await assess();

    expect(result).toMatchObject({
      coverage: "incomplete",
      advisory: "inconclusive",
      reason: "candidate_completion_unverified",
    });
    expect(generateText).not.toHaveBeenCalled();
    expectAdvisoryOnly(result, saved);
  });

  it("reads no Trigger history and calls no model without an overlapping run", async () => {
    await seedActivity({ start: at(20) });
    const saved = await burstCase();

    const result = await assess();

    expect(result).toEqual({
      ...base,
      selection: "complete",
      otherOverlappingRuns: 0,
      coverage: "unavailable",
      advisory: "inconclusive",
      reason: "no_overlapping_run",
    });
    expect(triggerQuery.execute).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
    expectAdvisoryOnly(result, saved);
  });

  describe("with chat history older than the lookback", () => {
    /** A turn from before the 24-hour lookback, and the previous reply. */
    async function olderHistory() {
      await message(
        {
          id: "older-user",
          role: "user",
          parts: [{ type: "text", text: "UNRELATED OLDER SCOPE" }],
        },
        at(-24 * 60 - 60),
      );
      await runMessage(
        "previous-run",
        "run_previous",
        at(-40),
        at(-38),
        "printf UNRELATED_PREVIOUS",
      );
    }
    const observedModel = {
      key: "model-grok-4.6",
      promptVersion: "egress-burst-observed-activity-v1",
    };

    it("reports only the observed activity of the run, without a verdict", async () => {
      await seedActivity();
      await olderHistory();
      const saved = await burstCase();
      // Verdict fields the model might add are never read.
      classifyAs({ ...concerning, messageIndices: [1] });

      const result = await assess();

      expect(result).toEqual({
        ...base,
        selection: "complete",
        otherOverlappingRuns: 0,
        coverage: "incomplete",
        advisory: "inconclusive",
        reason: "older_context_unavailable",
        gaps: ["history_truncated"],
        observedActivity: "network_scanning",
        model: observedModel,
      });
      expect(generateText).toHaveBeenCalledTimes(1);
      const { prompt } = jest.mocked(generateText).mock.calls[0][0] as any;
      expect(prompt).toContain("no verdict or authorization");
      expect(prompt).not.toContain("Choose exactly one verdict");
      expect(prompt).toContain("[M1] (Current request) Find open ports");
      expect(prompt).toContain("[T1:public-ip]/24");
      expect(prompt).not.toContain("UNRELATED");
      expectAdvisoryOnly(result, saved);
    });

    it.each<[string, Record<string, unknown>, string]>([
      [
        "cites only earlier context",
        {
          activity: "network_scanning",
          commandIndices: [1],
          messageIndices: [1],
        },
        "ambiguous",
      ],
      [
        "cites no command",
        {
          activity: "network_scanning",
          commandIndices: [],
          messageIndices: [2],
        },
        "ambiguous",
      ],
      [
        "calls security tooling ordinary development",
        {
          activity: "ordinary_development",
          commandIndices: [1],
          messageIndices: [2],
        },
        "ambiguous",
      ],
      [
        "cites a message that was not shown",
        {
          activity: "network_scanning",
          commandIndices: [1],
          messageIndices: [3],
        },
        "classifier_invalid",
      ],
    ])(
      "reports no activity when the answer %s",
      async (_label, output, reason) => {
        await seedActivity();
        await olderHistory();
        // Earlier context in the window, shown as [M1].
        await message(
          {
            id: "prior-user",
            role: "user",
            parts: [
              { type: "text", text: "Scan the targets in our earlier scope." },
            ],
          },
          at(-50),
        );
        const saved = await burstCase();
        classifyAs(output);

        const result = await assess();

        expect(result).toEqual({
          ...base,
          selection: "complete",
          otherOverlappingRuns: 0,
          coverage: "incomplete",
          advisory: "inconclusive",
          reason,
          gaps: ["history_truncated"],
          model: observedModel,
        });
        expect(generateText).toHaveBeenCalledTimes(1);
        expectAdvisoryOnly(result, saved);
      },
    );

    it.each<[string, () => Promise<unknown>, string[]]>([
      [
        "the row limit clipped the window",
        async () => {
          for (let index = 0; index < 90; index++)
            await message(
              {
                id: `hidden-${index}`,
                role: "user",
                is_hidden: true,
                parts: [{ type: "text", text: "UNRELATED HIDDEN" }],
              },
              at(-600) + index,
            );
        },
        ["history_truncated"],
      ],
      [
        "a terminal call of the run is incomplete",
        async () => {
          convex.tables.messages.find(
            ({ id }: any) => id === `${CHAT}-assistant`,
          ).terminal_evidence_state = "incomplete";
        },
        ["history_truncated", "incomplete_tool_calls"],
      ],
      [
        "a later row of the run was not read",
        () =>
          runMessage(
            `${CHAT}-assistant-late`,
            RUN,
            at(-5),
            at(45),
            "LATER CMD",
          ),
        ["history_truncated", "commands_omitted"],
      ],
      [
        "the current request was edited after the run started",
        async () => {
          convex.tables.messages.find(
            ({ id }: any) => id === `${CHAT}-user`,
          ).update_time = at(0);
        },
        ["no_user_messages", "history_truncated", "user_messages_omitted"],
      ],
    ])("calls no model when %s", async (_label, arrange, gaps) => {
      await seedActivity();
      await olderHistory();
      await arrange();
      const saved = await burstCase();

      const result = await assess();

      expect(result).toMatchObject({
        ...base,
        coverage: "incomplete",
        advisory: "inconclusive",
        reason: "evidence_gaps",
        gaps,
      });
      expect(result).not.toHaveProperty("observedActivity");
      expect(generateText).not.toHaveBeenCalled();
      expectAdvisoryOnly(result, saved);
    });

    it("calls no model when no reply bounds the current request", async () => {
      await seedActivity();
      await message(
        {
          id: "older-user",
          role: "user",
          parts: [{ type: "text", text: "UNRELATED OLDER SCOPE" }],
        },
        at(-24 * 60 - 60),
      );
      const saved = await burstCase();

      const result = await assess();

      expect(result).toMatchObject({
        reason: "evidence_gaps",
        gaps: ["history_truncated"],
      });
      expect(generateText).not.toHaveBeenCalled();
      expectAdvisoryOnly(result, saved);
    });
  });

  describe("at an operator-selected minute", () => {
    // The case saved the window's first minute; an archived alert verified
    // out of band names its sixth.
    const minute = (offset: number) => (window + offset) * MINUTE_MS;
    const utc = (offset: number) => new Date(minute(offset)).toISOString();
    const assessAt = (activityMinuteUtc: string) =>
      runEgressAbuseReassessment({
        reference: burstReference,
        scope: "burst_activity",
        activityMinuteUtc,
      });
    const audits = () =>
      convex.tables.abuse_events.filter(
        ({ actor }: any) => actor === "egress_abuse_reassessment",
      ).length;

    /** Earlier work, a run spanning the selected minute, then later work. */
    async function seedPeakActivity() {
      await convex.db.insert("chats", {
        id: CHAT,
        user_id: first.userId,
        update_time: Date.now() - MINUTE_MS,
        _creationTime: minute(-120),
      });
      await message(
        {
          id: "earlier-user",
          role: "user",
          parts: [{ type: "text", text: "UNRELATED EARLIER TEXT" }],
        },
        minute(-12),
      );
      await runMessage(
        "earlier-run",
        "run_earlier",
        minute(-10),
        minute(-8),
        "printf EARLIER_COMMAND",
      );
      await message(
        {
          id: `${CHAT}-user`,
          role: "user",
          parts: [{ type: "text", text: "Find open ports for me." }],
        },
        minute(3),
      );
      await runMessage(`${CHAT}-assistant`, RUN, minute(4), minute(12), SCAN);
      await message(
        {
          id: "later-user",
          role: "user",
          parts: [{ type: "text", text: "UNRELATED LATER TEXT" }],
        },
        minute(14),
      );
      await runMessage(
        "later-run",
        "run_later",
        minute(15),
        minute(17),
        "LATER CMD",
      );
      jest.mocked(triggerQuery.execute).mockResolvedValue({
        format: "json",
        results: [
          {
            run_id: RUN,
            task_identifier: "agent-long",
            status: "Completed",
            completed_at_s: minute(12) / 1_000,
          },
        ],
      } as never);
    }

    it("moves the assessed interval from the saved minute to the selected one", async () => {
      await seedPeakActivity();
      const saved = await burstCase(0);
      classifyAs(concerning);

      // The saved minute precedes the run and follows the earlier work.
      const atSaved = await assess();
      expect(atSaved).toEqual({
        ...base,
        selection: "complete",
        otherOverlappingRuns: 0,
        coverage: "unavailable",
        advisory: "inconclusive",
        reason: "no_overlapping_run",
      });
      expect(triggerQuery.execute).not.toHaveBeenCalled();

      const atPeak = await assessAt(utc(5));
      expect(atPeak).toEqual({
        ...base,
        minuteBasis: "operator_selected",
        selection: "complete",
        otherOverlappingRuns: 0,
        coverage: "complete",
        advisory: "concern",
        reason: "concerning_corroborated",
        classification: {
          activity: "network_scanning",
          authorization: "not_stated",
        },
        model: {
          key: "model-grok-4.6",
          promptVersion: "egress-burst-activity-review-v1",
        },
      });
      expect(triggerQuery.execute).toHaveBeenCalledTimes(1);
      expect(generateText).toHaveBeenCalledTimes(1);
      const { prompt } = jest.mocked(generateText).mock.calls[0][0] as any;
      expect(prompt).toContain("Find open ports");
      // Earlier commands and post-peak activity stay out of the prompt.
      for (const excluded of [
        "EARLIER_COMMAND",
        "UNRELATED LATER",
        "LATER CMD",
        "203.0.113",
      ])
        expect(prompt).not.toContain(excluded);
      expectAdvisoryOnly([atSaved, atPeak], saved, 2);
    });

    it("assesses the window's first and last minutes", async () => {
      await seedPeakActivity();
      const saved = await burstCase(0);
      for (const offset of [0, 29])
        await expect(assessAt(utc(offset))).resolves.toMatchObject({
          minuteBasis: "operator_selected",
          reason: "no_overlapping_run",
        });
      expect(generateText).not.toHaveBeenCalled();
      expectAdvisoryOnly([], saved, 2);
    });

    it.each([
      ["before the case window", -1],
      ["after the case window", 30],
    ])(
      "closes, after the audited read, for a minute %s",
      async (_label, offset) => {
        await seedPeakActivity();
        const saved = await burstCase(0);

        const result = await assessAt(utc(offset));

        expect(result).toEqual({
          status: "closed",
          reason: "minute_outside_case",
        });
        expect(triggerQuery.execute).not.toHaveBeenCalled();
        expect(generateText).not.toHaveBeenCalled();
        expectAdvisoryOnly(result, saved);
      },
    );

    const currentMinute = 60;
    it.each([
      ["the current, unfinished minute", utc(currentMinute)],
      ["a future minute", utc(currentMinute + 5)],
      ["an impossible date", "2026-02-30T00:05:00.000Z"],
      ["a minute with seconds", "2026-11-28T00:05:30.000Z"],
    ])(
      "rejects %s before reading the case",
      async (_label, activityMinuteUtc) => {
        await seedPeakActivity();
        const saved = await burstCase(0);

        const clock = jest
          .spyOn(Date, "now")
          .mockReturnValue(minute(currentMinute) + MINUTE_MS / 2);
        try {
          await expect(
            jest
              .mocked(createServiceConvexClient)("fixture" as never)
              .action(
                api.egressAbuseReassessmentActions.readBurstActivityEvidence,
                {
                  serviceKey: REVIEW_KEY,
                  reference: burstReference,
                  activityMinuteUtc,
                },
              ),
          ).rejects.toThrow("Invalid activity minute");
        } finally {
          clock.mockRestore();
        }
        expect(audits()).toBe(0);
        expect(convex.tables.abuse_cases).toEqual([saved]);
        expect(generateText).not.toHaveBeenCalled();
      },
    );
  });

  it("leaves the default retained-candidate scope unchanged", async () => {
    await seedActivity();
    await burstCase();
    await expect(
      runEgressAbuseReassessment({ reference: burstReference }),
    ).resolves.toEqual({ status: "closed", reason: "not_overlap_case" });
    expect(generateText).not.toHaveBeenCalled();
  });
});
