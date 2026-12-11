/** @jest-environment node */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn(async () => undefined),
}));
jest.mock("../_generated/api", () => ({
  internal: {
    findingBountyReports: { deleteForFinding: "deleteForFinding" },
  },
}));

type Row = { _id: string; [key: string]: any };
type Tables = Record<string, Row[]>;

/** Minimal in-memory Convex reader/writer for index equality/range reads. */
function createCtx(tables: Tables) {
  let nextId = 1;
  // Bytes and report-row counts returned to the transaction, as Convex counts reads.
  const reads = { bytes: 0, reportRows: 0 };
  const counted = <T>(value: T, table?: string): T => {
    for (const row of [value].flat()) {
      if (row) {
        reads.bytes += Buffer.byteLength(JSON.stringify(row));
        if (table === "finding_bounty_reports") reads.reportRows += 1;
      }
    }
    return value;
  };
  const query = (table: string) => ({
    withIndex: (index: string, build?: (q: any) => any) => {
      const filters: Array<(row: Row) => boolean> = [];
      const q: any = {
        eq: (field: string, value: unknown) => {
          filters.push((row) => row[field] === value);
          return q;
        },
        lte: (field: string, value: number) => {
          filters.push((row) => row[field] <= value);
          return q;
        },
      };
      build?.(q);
      let direction: "asc" | "desc" = "asc";
      const rows = () => {
        const matched = (tables[table] ?? []).filter((row) =>
          filters.every((filter) => filter(row)),
        );
        if (index === "by_finding_and_version")
          matched.sort((a, b) => a.version - b.version);
        return direction === "desc" ? [...matched].reverse() : matched;
      };
      const result: any = {
        order: (d: "asc" | "desc") => {
          direction = d;
          return result;
        },
        first: async () => counted(rows()[0] ?? null, table),
        unique: async () => {
          const all = rows();
          if (all.length > 1) throw new Error("not unique");
          return counted(all[0] ?? null, table);
        },
        take: async (n: number) => counted(rows().slice(0, n), table),
      };
      return result;
    },
  });
  const find = (id: string) =>
    Object.values(tables)
      .flat()
      .find((row) => row._id === id) ?? null;
  return {
    db: {
      query,
      get: async (id: string) => counted(find(id)),
      insert: async (table: string, value: Record<string, unknown>) => {
        const row = { _id: `${table}:${nextId++}`, ...value };
        (tables[table] ??= []).push(row);
        return row._id;
      },
      patch: async (id: string, value: Record<string, unknown>) => {
        Object.assign(find(id)!, value);
      },
      delete: async (id: string) => {
        for (const [table, rows] of Object.entries(tables))
          tables[table] = rows.filter((row) => row._id !== id);
      },
    },
    scheduler: { runAfter: jest.fn() },
    reads,
  } as any;
}

// The possible secret sits in the finding's evidence at offset 10.
const KEPT_VALUE = "Zt4Kq9Lm2Np7Rs1Vx8Wb3Yc6Hd0Jf5Gk2Mn9Pq4X";

const seed = (): Tables => ({
  findings: [
    {
      _id: "f1",
      finding_id: "finding-1",
      user_id: "user-1",
      chat_id: "chat-1",
      updated_at: 100,
      evidence: `build was ${KEPT_VALUE} at deploy.`,
    },
    {
      _id: "f2",
      finding_id: "finding-other",
      user_id: "user-2",
      chat_id: "chat-2",
      updated_at: 100,
    },
  ],
  chats: [
    { _id: "c1", id: "chat-1", user_id: "user-1", title: "Invoices" },
    { _id: "c2", id: "chat-2", user_id: "user-2", title: "Other" },
  ],
  user_deletion_fences: [],
  finding_bounty_reports: [],
});

const HASH_A = createHash("sha256").update(KEPT_VALUE).digest("hex");
const HASH_B = "b".repeat(64);
const pointer = { field: "evidence" as const, offset: 10, length: 40 };

const lowSecret = (overrides: Record<string, unknown> = {}) => ({
  id: "high_entropy-1",
  kind: "high_entropy",
  confidence: "low" as const,
  steps: [1],
  at: [{ field: 0, offset: 4 }],
  value_sha256: HASH_A,
  restore: pointer,
  ...overrides,
});
const highSecret = {
  id: "credential-1",
  kind: "credential",
  confidence: "high" as const,
  steps: [2],
  at: [{ field: 3, offset: 0 }],
};

const compose = (overrides: Record<string, unknown> = {}) => ({
  serviceKey: "k",
  userId: "user-1",
  chatId: "chat-1",
  findingId: "finding-1",
  assistantMessageId: "message-1",
  triggerRunId: "run_1",
  expectedUpdatedAt: 100,
  report: JSON.stringify({ title: "IDOR <REDACTED_HIGH_ENTROPY_1>" }),
  markdown: "# IDOR <REDACTED_HIGH_ENTROPY_1>\n",
  secrets: [lowSecret(), highSecret],
  ...overrides,
});

describe("Finding bug bounty report versions", () => {
  let tables: Tables;
  let ctx: any;
  let mod: any;

  beforeEach(async () => {
    jest.resetModules();
    tables = seed();
    ctx = createCtx(tables);
    mod = await import("../findingBountyReports");
  });

  const composeReport = (overrides: Record<string, unknown> = {}) =>
    mod.composeForBackend.handler(ctx, compose(overrides));
  const decide = (secretId: string, decision: string, version = 1) =>
    mod.setDecisionForBackend.handler(ctx, {
      serviceKey: "k",
      userId: "user-1",
      findingId: "finding-1",
      version,
      secretId,
      decision,
    });
  const read = (
    version?: number,
    userId = "user-1",
    includeVersions?: boolean,
  ) =>
    mod.getForBackend.handler(ctx, {
      serviceKey: "k",
      userId,
      findingId: "finding-1",
      ...(version !== undefined && { version }),
      ...(includeVersions !== undefined && { includeVersions }),
    });

  it("composes only the owner's finding in its source chat at the read revision", async () => {
    expect(await composeReport({ chatId: "chat-2" })).toMatchObject({
      error: "not_found",
    });
    expect(await composeReport({ userId: "user-2" })).toMatchObject({
      error: "not_found",
    });
    expect(await composeReport({ expectedUpdatedAt: 99 })).toMatchObject({
      error: "conflict",
    });
    expect(tables.finding_bounty_reports).toHaveLength(0);

    expect(await composeReport()).toMatchObject({ success: true, version: 1 });
    expect(tables.finding_bounty_reports[0]).toMatchObject({
      user_id: "user-1",
      chat_id: "chat-1",
      finding_id: "finding-1",
      assistant_message_id: "message-1",
      trigger_run_id: "run_1",
      version: 1,
      finding_updated_at: 100,
      schema_version: 1,
    });
  });

  it("numbers each compose n+1 and keeps the five newest versions", async () => {
    for (let n = 1; n <= 6; n++)
      expect(await composeReport()).toMatchObject({ version: n });
    expect(
      tables.finding_bounty_reports.map((row) => row.version).sort(),
    ).toEqual([2, 3, 4, 5, 6]);
    expect(await read()).toMatchObject({
      versions: [6, 5, 4, 3, 2],
      report: { version: 6 },
    });
    expect(await read(1)).toEqual({ available: false });
    expect(await read(3)).toMatchObject({ report: { version: 3 } });
  });

  it("ignores caller decisions and carries earlier ones forward by value hash", async () => {
    // A decision in the compose input is never trusted.
    const first = await composeReport({
      secrets: [lowSecret({ decision: "keep" }), highSecret],
    });
    expect(first.secrets[0].decision).toBeUndefined();

    await decide("high_entropy-1", "keep");
    const kept = await composeReport();
    expect(kept.secrets[0]).toMatchObject({ decision: "keep" });

    // The same value without a restore pointer can't stay kept.
    const unplaced = await composeReport({
      secrets: [lowSecret({ restore: undefined }), highSecret],
    });
    expect(unplaced.secrets[0].decision).toBeUndefined();

    await decide("high_entropy-1", "redact", 3);
    const redacted = await composeReport({
      secrets: [
        lowSecret({ restore: undefined }),
        lowSecret({ id: "high_entropy-2", value_sha256: HASH_B }),
      ],
    });
    expect(redacted.secrets.map((secret: any) => secret.decision)).toEqual([
      "redact",
      undefined,
    ]);
  });

  it("refuses a malformed secret list or a report too large to store", async () => {
    for (const secrets of [
      [{ ...highSecret, value_sha256: HASH_A }],
      [lowSecret({ value_sha256: undefined })],
      [lowSecret({ value_sha256: "not-a-hash" })],
      [lowSecret({ restore: { ...pointer, length: 0 } })],
      [lowSecret(), lowSecret()],
      [lowSecret({ at: [] })],
      [lowSecret({ at: [{ field: 0, offset: -1 }] })],
    ])
      expect(await composeReport({ secrets })).toMatchObject({
        error: "invalid",
      });

    expect(
      await composeReport({
        markdown: "x".repeat(mod.MAX_STORED_BOUNTY_REPORT_BYTES),
      }),
    ).toMatchObject({ error: "too_large" });
    expect(tables.finding_bounty_reports).toHaveLength(0);
  });

  it("changes only the decision of a possible secret", async () => {
    await composeReport();
    const before = structuredClone(tables.finding_bounty_reports[0]);

    expect(await decide("credential-1", "keep")).toMatchObject({
      error: "invalid",
    });
    expect(await decide("missing", "redact")).toMatchObject({
      error: "invalid",
    });
    expect(await decide("high_entropy-1", "keep", 2)).toMatchObject({
      error: "not_found",
    });

    expect(await decide("high_entropy-1", "keep")).toMatchObject({
      success: true,
    });
    const after = tables.finding_bounty_reports[0];
    expect(after.secrets[0].decision).toBe("keep");
    expect({
      ...after,
      secrets: after.secrets.map(({ decision: _d, ...rest }: any) => rest),
    }).toEqual(before);
  });

  it("refuses Keep for a value that is not in the finding", async () => {
    await composeReport({
      secrets: [lowSecret({ restore: undefined })],
    });
    expect(await decide("high_entropy-1", "keep")).toMatchObject({
      error: "invalid",
    });
    expect(await decide("high_entropy-1", "redact")).toMatchObject({
      success: true,
    });
  });

  it("refuses Keep and stores nothing once the finding's value changed", async () => {
    await composeReport();
    tables.findings[0].evidence = tables.findings[0].evidence.replace(
      KEPT_VALUE,
      "Hc3Wq8Ln5Rv2Kx7Tb4Ym9Pd6Js1Fg0Za5Ue8Mo3",
    );
    const before = structuredClone(tables.finding_bounty_reports);
    expect(await decide("high_entropy-1", "keep")).toMatchObject({
      success: false,
      error: "conflict",
    });
    expect(tables.finding_bounty_reports).toEqual(before);
    // Redact needs no value, so it is still recorded.
    expect(await decide("high_entropy-1", "redact")).toMatchObject({
      success: true,
    });
  });

  it("serves reports to their owner only", async () => {
    await composeReport();
    expect(await read(undefined, "user-2")).toEqual({ available: false });
    expect(
      await mod.setDecisionForBackend.handler(ctx, {
        serviceKey: "k",
        userId: "user-2",
        findingId: "finding-1",
        version: 1,
        secretId: "high_entropy-1",
        decision: "redact",
      }),
    ).toMatchObject({ error: "not_found" });

    tables.chats[0].deletion_started_at = 1;
    expect(await read()).toEqual({ available: false });
  });

  /** The user deletion byte budget, well inside one transaction's reads. */
  const READ_BUDGET = 4 * 1024 * 1024;
  /** A stored row at the largest size compose accepts. */
  const maxSizeRow = (
    index: number,
    overrides: Record<string, unknown> = {},
  ) => ({
    _id: `r${index}`,
    user_id: "user-1",
    chat_id: "chat-1",
    finding_id: "finding-1",
    version: index + 1,
    report: "{}",
    markdown: "x".repeat(mod.MAX_STORED_BOUNTY_REPORT_BYTES - 2),
    secrets: [],
    ...overrides,
  });

  it("deletes a chat's maximum-size reports in batches that fit the read budget", async () => {
    tables.finding_bounty_reports = [
      ...Array.from({ length: 21 }, (_, index) => maxSizeRow(index)),
      maxSizeRow(99, { _id: "other", user_id: "user-2" }),
    ];
    let batches = 0;
    for (;;) {
      const before = tables.finding_bounty_reports.length;
      ctx.reads.bytes = 0;
      const more = await mod.deleteFindingBountyReportsForChatBatch(
        ctx,
        "user-1",
        "chat-1",
      );
      expect(ctx.reads.bytes).toBeLessThanOrEqual(READ_BUDGET);
      if (!more) {
        // The last batch found nothing, so nothing reschedules.
        expect(tables.finding_bounty_reports.length).toBe(before);
        break;
      }
      expect(tables.finding_bounty_reports.length).toBeLessThan(before);
      expect(++batches).toBeLessThan(21);
    }
    expect(tables.finding_bounty_reports.map((row) => row._id)).toEqual([
      "other",
    ]);
  });

  it("continues deleting a removed finding's maximum-size reports, each batch in budget", async () => {
    tables.finding_bounty_reports = Array.from({ length: 20 }, (_, index) =>
      maxSizeRow(index),
    );
    const args = { findingId: "finding-1", userId: "user-1" };
    let runs = 0;
    do {
      const before = tables.finding_bounty_reports.length;
      ctx.scheduler.runAfter.mockClear();
      ctx.reads.bytes = 0;
      await mod.deleteForFinding.handler(ctx, args);
      expect(ctx.reads.bytes).toBeLessThanOrEqual(READ_BUDGET);
      if (ctx.scheduler.runAfter.mock.calls.length > 0) {
        expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
          0,
          "deleteForFinding",
          args,
        );
        expect(tables.finding_bounty_reports.length).toBeLessThan(before);
      }
      expect(++runs).toBeLessThan(20);
    } while (ctx.scheduler.runAfter.mock.calls.length > 0);
    expect(runs).toBeGreaterThan(1);
    expect(tables.finding_bounty_reports).toHaveLength(0);
  });

  it("does not reschedule a finding cleanup batch that deleted nothing", async () => {
    tables.finding_bounty_reports = Array.from({ length: 60 }, (_, index) => ({
      _id: `foreign${index}`,
      user_id: "user-2",
      chat_id: "chat-2",
      finding_id: "finding-1",
      version: index + 1,
    }));
    await mod.deleteForFinding.handler(ctx, {
      findingId: "finding-1",
      userId: "user-1",
    });
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
    expect(tables.finding_bounty_reports).toHaveLength(60);
  });

  it("uses kept_versions on compose to bound getForBackend reads on latest, older and pruned versions", async () => {
    const bigMarkdown = "m".repeat(100 * 1024);
    for (let n = 1; n <= 6; n++) {
      expect(await composeReport({ markdown: bigMarkdown })).toMatchObject({
        version: n,
      });
    }
    const latestRow = tables.finding_bounty_reports.find(
      (row) => row.version === 6,
    );
    expect(latestRow?.kept_versions).toEqual([6, 5, 4, 3, 2]);

    // Latest-version path (omitted version): strictly 1 report row read.
    ctx.reads.bytes = 0;
    ctx.reads.reportRows = 0;
    expect(await read()).toMatchObject({
      available: true,
      versions: [6, 5, 4, 3, 2],
      report: { version: 6 },
    });
    expect(ctx.reads.reportRows).toBe(1);
    expect(ctx.reads.bytes).toBeLessThan(150 * 1024);

    // Explicit latest version: also strictly 1 report row read.
    ctx.reads.bytes = 0;
    ctx.reads.reportRows = 0;
    expect(await read(6)).toMatchObject({
      available: true,
      versions: [6, 5, 4, 3, 2],
      report: { version: 6 },
    });
    expect(ctx.reads.reportRows).toBe(1);

    // Older kept version: reads latest + target (2 report rows, not all 5).
    ctx.reads.bytes = 0;
    ctx.reads.reportRows = 0;
    expect(await read(3)).toMatchObject({
      available: true,
      versions: [6, 5, 4, 3, 2],
      report: { version: 3 },
    });
    expect(ctx.reads.reportRows).toBe(2);
    expect(ctx.reads.bytes).toBeLessThan(250 * 1024);

    // Pruned version: rejected from kept_versions in 1 report row read.
    ctx.reads.reportRows = 0;
    expect(await read(1)).toEqual({ available: false });
    expect(ctx.reads.reportRows).toBe(1);
  });

  it("falls back to the bounded scan for legacy rows without kept_versions, then upgrades on next compose", async () => {
    tables.finding_bounty_reports = [1, 2, 3].map((version) => ({
      _id: `legacy-${version}`,
      user_id: "user-1",
      chat_id: "chat-1",
      finding_id: "finding-1",
      assistant_message_id: "message-1",
      version,
      finding_updated_at: 100,
      schema_version: 1,
      created_at: version * 1000,
      report: JSON.stringify({ title: `Legacy v${version}` }),
      markdown: `# Legacy v${version}\n`,
      secrets: [],
    }));

    expect(await read()).toMatchObject({
      available: true,
      versions: [3, 2, 1],
      report: { version: 3 },
    });
    expect(await read(1)).toMatchObject({
      available: true,
      versions: [3, 2, 1],
      report: { version: 1 },
    });
    expect(await read(99)).toEqual({ available: false });

    // Next compose populates kept_versions from the existing owned rows and
    // enables the 1-row fast path.
    expect(await composeReport()).toMatchObject({ success: true, version: 4 });
    ctx.reads.reportRows = 0;
    expect(await read()).toMatchObject({
      available: true,
      versions: [4, 3, 2, 1],
      report: { version: 4 },
    });
    expect(ctx.reads.reportRows).toBe(1);
  });

  it("reads strictly one report row and omits versions when includeVersions is false", async () => {
    // Seed legacy rows without kept_versions to verify includeVersions=false
    // never triggers the multi-row scan either.
    tables.finding_bounty_reports = [1, 2, 3].map((version) => ({
      _id: `legacy-${version}`,
      user_id: "user-1",
      chat_id: "chat-1",
      finding_id: "finding-1",
      assistant_message_id: "message-1",
      version,
      finding_updated_at: 100,
      schema_version: 1,
      created_at: version * 1000,
      report: JSON.stringify({ title: `Legacy v${version}` }),
      markdown: `# Legacy v${version}\n`,
      secrets: [],
    }));

    ctx.reads.reportRows = 0;
    expect(await read(undefined, "user-1", false)).toMatchObject({
      available: true,
      versions: [],
      report: { version: 3 },
    });
    expect(ctx.reads.reportRows).toBe(1);

    ctx.reads.reportRows = 0;
    expect(await read(1, "user-1", false)).toMatchObject({
      available: true,
      versions: [],
      report: { version: 1 },
    });
    expect(ctx.reads.reportRows).toBe(1);

    expect(await read(1, "user-2", false)).toEqual({ available: false });
  });
});
