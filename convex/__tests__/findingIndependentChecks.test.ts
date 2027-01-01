/** @jest-environment node */

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
const mockBlocked = jest.fn();
jest.mock("../lib/suspensionGuards", () => ({
  isUserBlockedFromChatHistory: (...args: unknown[]) => mockBlocked(...args),
}));
jest.mock("../_generated/api", () => ({
  internal: {
    subagents: {
      reconcileQueuedReservation: "reconcileQueuedReservation",
      reconcileAttachedRun: "reconcileAttachedRun",
    },
    findingIndependentChecks: { deleteForFinding: "deleteForFinding" },
  },
}));

import * as subagents from "../subagents";
import { findingClaimRevision } from "../../lib/findings/claim-revision";
import {
  deleteFindingChecksForChatBatch,
  deleteForFinding,
  getCheckStates,
  getLatestCheck,
  getLatestCheckForBackend,
} from "../findingIndependentChecks";

type Row = { _id: string; [key: string]: any };
type Tables = Record<string, Row[]>;

/** Minimal in-memory Convex database. Unknown rows and ids fail loudly. */
function createCtx(tables: Tables, userId: string | null = "user-1") {
  let nextId = 1;
  const query = (table: string) => ({
    withIndex: (_index: string, build?: (q: any) => any) => {
      const filters: Array<(row: Row) => boolean> = [];
      const q: any = {
        eq: (field: string, value: unknown) => {
          filters.push((row) => row[field] === value);
          return q;
        },
      };
      build?.(q);
      let descending = false;
      const rows = () => {
        const matched = (tables[table] ?? []).filter((row) =>
          filters.every((filter) => filter(row)),
        );
        return descending ? [...matched].reverse() : matched;
      };
      const result: any = {
        order: (direction: string) => {
          descending = direction === "desc";
          return result;
        },
        first: async () => rows()[0] ?? null,
        unique: async () => {
          if (rows().length > 1) throw new Error("not unique");
          return rows()[0] ?? null;
        },
        take: async (n: number) => rows().slice(0, n),
        collect: async () => rows(),
      };
      return result;
    },
  });
  const find = (id: string) => {
    const row = Object.values(tables)
      .flat()
      .find(({ _id }) => _id === id);
    if (!row) throw new Error(`missing row ${id}`);
    return row;
  };
  return {
    auth: {
      getUserIdentity: async () => (userId ? { subject: userId } : null),
    },
    db: {
      query,
      insert: async (table: string, value: Record<string, unknown>) => {
        const row = { _id: `${table}:${nextId++}`, ...value };
        (tables[table] ??= []).push(row);
        return row._id;
      },
      patch: async (id: string, value: Record<string, unknown>) => {
        Object.assign(find(id), value);
      },
      delete: async (id: string) => {
        for (const [table, rows] of Object.entries(tables))
          tables[table] = rows.filter((row) => row._id !== id);
      },
    },
    scheduler: { runAfter: jest.fn() },
  } as any;
}

const finding = (id: string, overrides: Record<string, unknown> = {}): Row => ({
  _id: `doc-${id}`,
  finding_id: id,
  user_id: "user-1",
  chat_id: "chat-1",
  message_id: "message-1",
  tool_call_id: `tool-${id}`,
  title: "Invoice IDOR",
  target: `https://${id}.example.test`,
  cwe: "CWE-639",
  cvss_vector: "CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N",
  severity: "high",
  status: "open",
  evidence: "HTTP 200",
  updated_at: 100,
  ...overrides,
});

const seed = (...findings: Row[]): Tables => ({
  findings,
  chats: [{ _id: "c1", id: "chat-1", user_id: "user-1" }],
  user_customization: [],
  user_deletion_fences: [],
  subagent_runs: [],
  subagent_work_items: [],
  finding_independent_checks: [],
});

let nextRun = 1;
const reserve = (
  ctx: any,
  findingId: string,
  { check = {}, ...overrides }: Record<string, any> = {},
) =>
  (subagents.reserveForBackend as any).handler(ctx, {
    serviceKey: "k",
    subagentId: `sa_${nextRun++}`,
    userId: "user-1",
    chatId: "chat-1",
    parentMessageId: "message-1",
    parentToolCallId: `tool-${findingId}`,
    parentTriggerRunId: "run-1",
    profile: "security_validation",
    objective: "Try to refute this claim",
    candidateFingerprint: `fingerprint-${nextRun}`,
    permissionMode: "full_access",
    billingPolicy: "included_or_extra",
    subscription: "pro",
    findingCheck: {
      findingId,
      origin: "automatic",
      expectedUpdatedAt: 100,
      ...check,
    },
    ...overrides,
  });

const verdict = (overrides: Record<string, unknown> = {}) => ({
  verdict: "confirmed",
  confidence: "high",
  summary: "Account A read account B's invoice; the control returned 403.",
  reproduction_steps: ["Read own invoice", "Read the other invoice"],
  evidence_refs: ["/tmp/check/pair.txt"],
  limitations: ["One tenant tested"],
  recommended_severity: "high",
  evidence_verification: {
    checked_refs: ["/tmp/check/pair.txt"],
    unavailable_refs: [],
  },
  ...overrides,
});

const finish = (
  ctx: any,
  subagentId: string,
  overrides: Record<string, unknown> = {},
) =>
  (subagents.finishForBackend as any).handler(ctx, {
    serviceKey: "k",
    subagentId,
    triggerRunId: "child-run",
    status: "completed",
    summary: "Done",
    structuredResult: verdict(),
    ...overrides,
  });

const latest = (ctx: any, findingId = "f1") =>
  (getLatestCheck as any).handler(ctx, { findingId });

/** Reserve an automatic check of f1 and return what a test needs of it. */
const startCheck = async (tables = seed(finding("f1"))) => {
  const ctx = createCtx(tables);
  const { subagentId } = await reserve(ctx, "f1");
  return { ctx, tables, subagentId: subagentId as string };
};

beforeEach(() => mockBlocked.mockResolvedValue(false));

describe("reserving an independent check", () => {
  it("creates the capped run and the checking record together, without touching the finding", async () => {
    const tables = seed(finding("f1"));
    const before = structuredClone(tables.findings);
    const ctx = createCtx(tables);

    const reserved = await reserve(ctx, "f1");

    expect(reserved).toMatchObject({ outcome: "created", status: "queued" });
    expect(tables.subagent_runs[0]).toMatchObject({
      profile: "security_validation",
      cost_limit_dollars: 0.5,
      finding_check: { finding_id: "f1", key: expect.any(String) },
    });
    expect(tables.finding_independent_checks).toEqual([
      expect.objectContaining({
        finding_id: "f1",
        subagent_id: reserved.subagentId,
        origin: "automatic",
        status: "checking",
      }),
    ]);
    expect(tables.findings).toEqual(before);
  });

  it("never starts a third automatic check in a run, even after the first two end", async () => {
    const tables = seed(finding("f1"), finding("f2"), finding("f3"));
    const ctx = createCtx(tables);
    for (const id of ["f1", "f2"]) {
      const { subagentId } = await reserve(ctx, id);
      await finish(ctx, subagentId);
    }

    await expect(reserve(ctx, "f3")).resolves.toEqual({
      outcome: "check_refused",
      reason: "run_limit",
    });
    expect(tables.finding_independent_checks).toHaveLength(2);
    // Another Agent run has its own two slots.
    await expect(
      reserve(ctx, "f3", { parentTriggerRunId: "run-2" }),
    ).resolves.toMatchObject({ outcome: "created" });
  });

  it("checks the same weakness on a host once per run", async () => {
    const same = { target: "https://shop.example.test" };
    const ctx = createCtx(
      seed(
        finding("f1", { ...same, endpoint: "/invoices" }),
        finding("f2", { ...same, endpoint: "/orders" }),
        finding("f3", { ...same, cwe: "CWE-89" }),
      ),
    );
    await reserve(ctx, "f1");
    await expect(reserve(ctx, "f2")).resolves.toMatchObject({
      reason: "same_weakness_on_host",
    });
    await expect(reserve(ctx, "f3")).resolves.toMatchObject({
      outcome: "created",
    });
  });

  it("returns the same check when the report call is retried", async () => {
    const { ctx, tables, subagentId } = await startCheck();
    await expect(reserve(ctx, "f1")).resolves.toMatchObject({
      outcome: "existing",
      subagentId,
    });
    expect(tables.finding_independent_checks).toHaveLength(1);
  });

  it.each<[string, Record<string, unknown>, Record<string, any>]>([
    ["free_plan", {}, { subscription: "free" }],
    ["ask_approval", {}, { permissionMode: "ask_approval" }],
    ["ask_approval", {}, { permissionMode: undefined }],
    ["severity", { severity: "medium" }, {}],
    ["repeated_occurrence", { tool_call_id: "earlier-call" }, {}],
    ["repeated_occurrence", { message_id: "earlier-message" }, {}],
    ["finding_changed", { updated_at: 101 }, {}],
    ["finding_missing", { user_id: "user-2" }, {}],
    ["finding_missing", { chat_id: "chat-2" }, {}],
  ])(
    "refuses with %s and writes nothing (%j, %j)",
    async (reason, saved, args) => {
      const tables = seed(finding("f1", saved));
      await expect(reserve(createCtx(tables), "f1", args)).resolves.toEqual({
        outcome: "check_refused",
        reason,
      });
      expect(tables.subagent_runs).toEqual([]);
      expect(tables.finding_independent_checks).toEqual([]);
    },
  );

  it("follows the user's setting for automatic checks only", async () => {
    const tables = seed(finding("f1"));
    tables.user_customization = [
      { _id: "p1", user_id: "user-1", auto_check_high_findings: false },
    ];
    const ctx = createCtx(tables);
    await expect(reserve(ctx, "f1")).resolves.toMatchObject({
      reason: "disabled_by_user",
    });
    await expect(
      reserve(ctx, "f1", { check: { origin: "on_demand" } }),
    ).resolves.toMatchObject({ outcome: "created" });
  });

  it("lets a paid user ask for a check in approval mode, outside the automatic limit", async () => {
    const onDemand = {
      check: { origin: "on_demand" },
      permissionMode: "ask_approval",
      // A later message asks for it, not the call that created the finding.
      parentMessageId: "message-2",
      parentToolCallId: "ask-1",
    };
    const tables = seed(finding("f1"), finding("f2"), finding("f3"));
    const ctx = createCtx(tables);
    const first = await reserve(ctx, "f1", onDemand);
    expect(first.outcome).toBe("created");
    expect(tables.subagent_runs[0].cost_limit_dollars).toBe(0.5);
    await finish(ctx, first.subagentId);

    // It used no automatic slot: two automatic checks still fit.
    const second = await reserve(ctx, "f2");
    await finish(ctx, second.subagentId);
    await expect(reserve(ctx, "f3")).resolves.toMatchObject({
      outcome: "created",
    });
  });

  it("refuses a check on demand for Free, and a second one while the first runs", async () => {
    const onDemand = { check: { origin: "on_demand" } };
    const ctx = createCtx(seed(finding("f1")));
    await expect(
      reserve(ctx, "f1", { ...onDemand, subscription: "free" }),
    ).resolves.toMatchObject({ reason: "free_plan" });
    await reserve(ctx, "f1", { ...onDemand, parentToolCallId: "ask-1" });
    await expect(
      reserve(ctx, "f1", { ...onDemand, parentToolCallId: "ask-2" }),
    ).resolves.toMatchObject({ reason: "already_checking" });
  });

  it("keeps the parent from sending the first Agent's proof to a check", async () => {
    const { ctx, tables, subagentId } = await startCheck();
    await expect(
      (subagents.sendMessageForBackend as any).handler(ctx, {
        serviceKey: "k",
        targetAgentId: subagentId,
        userId: "user-1",
        chatId: "chat-1",
        parentTriggerRunId: "run-1",
        parentToolCallId: "tool-9",
        messageId: "m1",
        message: "The working payload is ...",
        messageType: "information",
        priority: "normal",
      }),
    ).resolves.toMatchObject({ outcome: "independent_check" });
    expect(tables.subagent_messages ?? []).toEqual([]);
  });
});

describe("saving the result", () => {
  it("saves a confirmed verdict backed by verified evidence", async () => {
    const { ctx, subagentId } = await startCheck();
    await finish(ctx, subagentId);
    await expect(latest(ctx)).resolves.toMatchObject({
      status: "confirmed",
      steps: ["Read own invoice", "Read the other invoice"],
      evidence_refs: ["/tmp/check/pair.txt"],
      limitations: ["One tenant tested"],
      subagent_id: subagentId,
      finished_at: expect.any(Number),
      outdated: false,
    });
  });

  it("saves a refuted verdict and leaves the finding exactly as it was", async () => {
    const { ctx, tables, subagentId } = await startCheck();
    const before = structuredClone(tables.findings);
    await finish(ctx, subagentId, {
      structuredResult: verdict({
        verdict: "rejected",
        summary: "The other invoice returned 403 while the control worked.",
      }),
    });
    await expect(latest(ctx)).resolves.toMatchObject({
      status: "refuted",
      summary: "The other invoice returned 403 while the control worked.",
      evidence_refs: ["/tmp/check/pair.txt"],
    });
    expect(tables.findings).toEqual(before);
  });

  it.each(["confirmed", "rejected"])(
    "turns a %s verdict into inconclusive when the finding changed meanwhile",
    async (value) => {
      const { ctx, tables, subagentId } = await startCheck();
      tables.findings[0].evidence = "New capture";
      await finish(ctx, subagentId, {
        structuredResult: verdict({ verdict: value }),
      });
      await expect(latest(ctx)).resolves.toMatchObject({
        status: "inconclusive",
        reason: "finding_changed",
        outdated: true,
      });
    },
  );

  const run = (name: string, args: Record<string, unknown>) => (ctx: any) =>
    (subagents as any)[name].handler(ctx, { serviceKey: "k", ...args });
  const child = { subagentId: "sa_x", parentTriggerRunId: "run-1" };
  const row = { user_id: "user-1", chat_id: "chat-1" };
  it.each<
    [string, string, Record<string, unknown>, (ctx: any) => Promise<any>]
  >([
    [
      "trigger failure",
      "child_trigger_failed",
      {},
      run("failUnattachedForBackend", {
        ...child,
        failureCode: "child_trigger_failed",
        summary: "x",
      }),
    ],
    [
      "queue timeout",
      "queue_timeout",
      {},
      run("reconcileQueuedReservation", {
        subagentId: "sa_x",
        expectedCreatedAt: 5,
      }),
    ],
    [
      "cancellation",
      "user_canceled_child",
      {},
      run("cancelForBackend", {
        subagentId: "sa_x",
        userId: "user-1",
        reason: "user_canceled_child",
      }),
    ],
    [
      "parent end",
      "parent_ended",
      {},
      run("cancelForParentBackend", {
        parentTriggerRunId: "run-1",
        reason: "parent_ended",
      }),
    ],
    ...(
      [
        ["failed", "spend_cap"],
        ["failed", "billing_limit"],
        ["failed", "structured_result_missing"],
        ["timed_out", "active_time_limit"],
        ["canceled", "parent_or_user_canceled"],
      ] as const
    ).map(
      ([status, code]): [
        string,
        string,
        Record<string, unknown>,
        (ctx: any) => Promise<any>,
      ] => [
        `${status} worker`,
        code,
        { status: "running", trigger_run_id: "child-run" },
        // Even a confirmed draft does not survive a run that did not complete.
        (ctx) => finish(ctx, "sa_x", { status, failureCode: code }),
      ],
    ),
  ])(
    "ends as not_checked after a %s (%s)",
    async (_name, reason, state, end) => {
      const { ctx, tables } = await startCheck();
      Object.assign(tables.subagent_runs[0], {
        ...row,
        subagent_id: "sa_x",
        created_at: 5,
        ...state,
      });
      tables.finding_independent_checks[0].subagent_id = "sa_x";
      await end(ctx);
      await expect(latest(ctx)).resolves.toMatchObject({
        status: "not_checked",
        reason,
        finished_at: expect.any(Number),
      });
    },
  );

  it.each([
    [
      "attachTriggerRunForBackend",
      { subagentId: "sa_x", triggerRunId: "child-run" },
      {},
    ],
    [
      "reconcileAttachedRun",
      { subagentId: "sa_x", triggerRunId: "child-run" },
      { status: "running", trigger_run_id: "child-run", started_at: 1 },
    ],
  ])("ends as not_checked when %s stops the run", async (name, args, state) => {
    const { ctx, tables } = await startCheck();
    Object.assign(tables.subagent_runs[0], { subagent_id: "sa_x", ...state });
    tables.finding_independent_checks[0].subagent_id = "sa_x";
    // A restricted account cancels the run as its worker attaches.
    if (name === "attachTriggerRunForBackend")
      mockBlocked.mockResolvedValueOnce(true);
    await run(name, args)(ctx);
    expect(tables.finding_independent_checks[0].status).toBe("not_checked");
  });

  it("keeps the first result when a canceled worker reports its usage later", async () => {
    const { ctx, tables, subagentId } = await startCheck();
    Object.assign(tables.subagent_runs[0], {
      status: "running",
      trigger_run_id: "child-run",
    });
    await run("cancelForBackend", {
      subagentId,
      userId: "user-1",
      triggerRunId: "child-run",
      reason: "user_canceled_child",
    })(ctx);
    tables.finding_independent_checks[0].finished_at = 1;
    const saved = structuredClone(tables.finding_independent_checks);
    await finish(ctx, subagentId, { status: "canceled", costDollars: 0.2 });
    expect(tables.subagent_runs[0].cost_dollars).toBe(0.2);
    expect(tables.finding_independent_checks).toEqual(saved);
  });
});

describe("telling the parent Agent about a finished check", () => {
  const claim = (ctx: any) =>
    (subagents.claimNextTerminalForParentBackend as any).handler(ctx, {
      serviceKey: "k",
      userId: "user-1",
      chatId: "chat-1",
      parentTriggerRunId: "run-1",
      deliveryClaimId: "claim-1",
    });

  it.each<
    [
      string,
      {
        submitted?: Record<string, unknown>;
        edited?: "during the check" | "after the check";
      },
      { status: string; reason?: string; outdated: boolean },
      string | undefined,
    ]
  >([
    [
      "refuted",
      { submitted: { verdict: "rejected" } },
      { status: "refuted", outdated: false },
      "rejected",
    ],
    [
      "confirmed for a claim that was edited meanwhile",
      { edited: "during the check" },
      { status: "inconclusive", reason: "finding_changed", outdated: true },
      "inconclusive",
    ],
    [
      "confirmed on evidence that is not a saved file",
      { submitted: { evidence_refs: ["https://f1.example.test/invoices/2"] } },
      {
        status: "inconclusive",
        reason: "evidence_unverified",
        outdated: false,
      },
      "inconclusive",
    ],
    [
      "confirmed without the steps a verdict needs",
      { submitted: { reproduction_steps: [] } },
      { status: "not_checked", reason: "result_unreadable", outdated: false },
      undefined,
    ],
    [
      "confirmed, then the finding was edited",
      { edited: "after the check" },
      { status: "confirmed", outdated: true },
      "confirmed",
    ],
  ])(
    "gives it the result on the finding, not the one submitted: %s",
    async (_name, { submitted, edited }, shown, runVerdict) => {
      const tables = seed(finding("f1"));
      const ctx = createCtx(tables);
      const { subagentId } = await reserve(ctx, "f1", {
        name: "Independent check",
      });
      if (edited === "during the check")
        tables.findings[0].evidence = "New capture";
      const structuredResult = verdict(submitted);
      await finish(ctx, subagentId, {
        verdict: structuredResult.verdict,
        structuredResult,
      });
      if (edited === "after the check")
        tables.findings[0].evidence = "New capture";

      const { terminal, findingCheck } = await claim(ctx);

      expect(terminal.subagent_id).toBe(subagentId);
      expect(findingCheck).toEqual(shown);
      await expect(latest(ctx)).resolves.toMatchObject(shown);
      // The list of helpers in the chat reads the verdict of the run.
      expect(tables.subagent_runs[0].verdict).toBe(runVerdict);
    },
  );
});

describe("reading and deleting checks", () => {
  it.each([
    ["title", "Invoice IDOR in exports"],
    ["evidence", "New capture"],
    ["cwe", "CWE-862"],
    ["cve", "CVE-2026-12345"],
    ["cvss_vector", "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N"],
  ])(
    "marks the check outdated after its %s is edited, but not after the finding is closed",
    async (field, value) => {
      const { ctx, tables, subagentId } = await startCheck();
      await finish(ctx, subagentId);
      Object.assign(tables.findings[0], { status: "closed", updated_at: 200 });
      await expect(latest(ctx)).resolves.toMatchObject({ outdated: false });
      tables.findings[0][field] = value;
      await expect(latest(ctx)).resolves.toMatchObject({
        status: "confirmed",
        outdated: true,
      });
    },
  );

  it("shows not_checked without a record, and nothing to anyone else", async () => {
    const tables = seed(finding("f1"));
    await expect(latest(createCtx(tables))).resolves.toEqual({
      status: "not_checked",
      outdated: false,
    });
    await expect(latest(createCtx(tables, "user-2"))).resolves.toBeNull();
    await expect(latest(createCtx(tables, null))).resolves.toBeNull();
    mockBlocked.mockResolvedValue(true);
    await expect(latest(createCtx(tables))).resolves.toBeNull();
  });

  it("lists the latest state of the owner's checked findings only", async () => {
    const { ctx, tables, subagentId } = await startCheck(
      seed(finding("f1"), finding("f2"), finding("f3", { user_id: "user-2" })),
    );
    await finish(ctx, subagentId);
    tables.findings[0].title = "Edited after the check";
    tables.finding_independent_checks.push({
      _id: "other",
      finding_id: "f3",
      user_id: "user-2",
      status: "refuted",
    });
    const list = (reader: any, findingIds: string[]) =>
      (getCheckStates as any).handler(reader, { findingIds });
    // f2 was never checked, f3 belongs to someone else, f4 does not exist.
    await expect(list(ctx, ["f1", "f1", "f2", "f3", "f4"])).resolves.toEqual([
      { finding_id: "f1", status: "confirmed", outdated: true },
    ]);
    await expect(list(createCtx(tables, null), ["f1"])).resolves.toEqual([]);
    await expect(
      list(
        ctx,
        Array.from({ length: 26 }, (_, i) => `f${i}`),
      ),
    ).rejects.toThrow();
  });

  it("gives a service the check of the named owner's finding only", async () => {
    const { ctx, subagentId } = await startCheck();
    await finish(ctx, subagentId);
    const read = (userId: string) =>
      (getLatestCheckForBackend as any).handler(ctx, {
        serviceKey: "k",
        userId,
        findingId: "f1",
      });
    await expect(read("user-1")).resolves.toMatchObject({
      status: "confirmed",
      outdated: false,
    });
    await expect(read("user-2")).resolves.toBeNull();
  });

  it("deletes a chat's checks but moves those of a finding kept elsewhere", async () => {
    const { ctx, tables } = await startCheck(
      seed(finding("f1"), finding("f2")),
    );
    await reserve(ctx, "f2");
    tables.findings[1].chat_id = "chat-2";
    await expect(
      deleteFindingChecksForChatBatch(ctx, "user-1", "chat-1"),
    ).resolves.toBe(false);
    expect(tables.finding_independent_checks).toEqual([
      expect.objectContaining({ finding_id: "f2", chat_id: "chat-2" }),
    ]);
  });

  it("deletes every check of a deleted finding in batches", async () => {
    const tables = seed();
    tables.finding_independent_checks = Array.from({ length: 51 }, (_, i) => ({
      _id: `check-${i}`,
      finding_id: "f1",
      user_id: "user-1",
    }));
    const ctx = createCtx(tables);
    const args = { findingId: "f1", userId: "user-1" };
    await (deleteForFinding as any).handler(ctx, args);
    expect(tables.finding_independent_checks).toHaveLength(1);
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "deleteForFinding",
      args,
    );
    await (deleteForFinding as any).handler(ctx, args);
    expect(tables.finding_independent_checks).toEqual([]);
  });

  it("stops rescheduling deleteForFinding when remaining rows belong to another user", async () => {
    const tables = seed();
    tables.finding_independent_checks = Array.from({ length: 51 }, (_, i) => ({
      _id: `check-${i}`,
      finding_id: "f1",
      user_id: "user-2",
    }));
    const ctx = createCtx(tables);
    await (deleteForFinding as any).handler(ctx, {
      findingId: "f1",
      userId: "user-1",
    });
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
    expect(tables.finding_independent_checks).toHaveLength(51);
  });

  it("enforces validator isolation invariants and caps on-demand checks to one per finding per run", async () => {
    const tables = seed(
      finding("f1", { cwe: "CWE-89", title: "SQL injection in search" }),
      finding("f2", {
        target: "https://f1.example.test",
        cwe: undefined,
        title: "SQL injection in filters",
      }),
    );
    const ctx = createCtx(tables);
    // Unknown permissionMode fails closed for automatic checks.
    await expect(
      reserve(ctx, "f1", { permissionMode: "custom_mode" }),
    ).resolves.toEqual({ outcome: "check_refused", reason: "ask_approval" });

    // Caller attempting to pass general profile, inherited context, refs, or model override is forced isolated.
    const first = await reserve(ctx, "f1", {
      profile: "general",
      inheritContext: true,
      contextRefs: [{ kind: "message_part", message_id: "m1", part_index: 0 }],
      selectedModelOverride: "hackerai-max",
    });
    expect(first.outcome).toBe("created");
    expect(tables.subagent_runs[0]).toMatchObject({
      profile: "security_validation",
      inherit_context: false,
      context_refs: [],
      selected_model_override: undefined,
    });

    // Mixed CWE-89 + untagged SQL injection on same host deduplicates via PR 1 gate.
    await expect(reserve(ctx, "f2")).resolves.toEqual({
      outcome: "check_refused",
      reason: "same_weakness_on_host",
    });

    // Finish the automatic check, then verify at most one on-demand check per finding per run.
    await finish(ctx, first.subagentId);
    const onDemand1 = await reserve(ctx, "f1", {
      parentToolCallId: "tool-od-1",
      check: { origin: "on_demand" },
    });
    expect(onDemand1.outcome).toBe("created");
    await finish(ctx, onDemand1.subagentId);

    await expect(
      reserve(ctx, "f1", {
        parentToolCallId: "tool-od-2",
        check: { origin: "on_demand" },
      }),
    ).resolves.toEqual({
      outcome: "check_refused",
      reason: "already_checked_in_run",
    });
  });

  it("getCheckStates skips reading full findings documents for unchecked findings", async () => {
    const currentFinding = {
      _id: "findings:current",
      finding_id: "checked-current",
      user_id: "user-1",
      chat_id: "chat-1",
      title: "Current SSRF",
      severity: "high",
      description: "z".repeat(20_000),
      updated_at: 100,
    };
    const tables: Tables = {
      findings: [
        {
          _id: "findings:1",
          finding_id: "checked-1",
          user_id: "user-1",
          chat_id: "chat-1",
          title: "SQLi",
          severity: "high",
          description: "x".repeat(20_000),
          updated_at: 100,
        },
        currentFinding,
        ...Array.from({ length: 10 }, (_, idx) => ({
          _id: `findings:${idx + 2}`,
          finding_id: `unchecked-${idx + 1}`,
          user_id: "user-1",
          chat_id: "chat-1",
          title: `Unchecked ${idx + 1}`,
          severity: "medium",
          description: "y".repeat(20_000),
          updated_at: 100,
        })),
      ],
      finding_independent_checks: [
        {
          _id: "check:1",
          finding_id: "checked-1",
          user_id: "user-1",
          chat_id: "chat-1",
          subagent_id: "sa-1",
          origin: "automatic",
          status: "confirmed",
          claim_revision: "rev-old",
          started_at: 200,
        },
        {
          _id: "check:2",
          finding_id: "checked-current",
          user_id: "user-1",
          chat_id: "chat-1",
          subagent_id: "sa-2",
          origin: "automatic",
          status: "confirmed",
          claim_revision: await findingClaimRevision(currentFinding),
          started_at: 201,
        },
      ],
    };
    const ctx = createCtx(tables, "user-1");
    const queriedTables: string[] = [];
    const origQuery = ctx.db.query;
    ctx.db.query = (table: string) => {
      queriedTables.push(table);
      return origQuery(table);
    };
    mockBlocked.mockResolvedValue(false);

    const states = await (getCheckStates as any).handler(ctx, {
      findingIds: [
        "checked-1",
        "checked-current",
        ...Array.from({ length: 10 }, (_, idx) => `unchecked-${idx + 1}`),
      ],
    });
    expect(states).toEqual([
      { finding_id: "checked-1", status: "confirmed", outdated: true },
      { finding_id: "checked-current", status: "confirmed", outdated: false },
    ]);
    // Only the 2 checked findings should have been read from the findings table.
    expect(queriedTables.filter((t) => t === "findings")).toHaveLength(2);
    expect(
      queriedTables.filter((t) => t === "finding_independent_checks"),
    ).toHaveLength(12);
  });
});
