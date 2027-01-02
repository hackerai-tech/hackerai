jest.mock("../_generated/api", () => ({
  internal: {
    findingRetests: { deleteForFinding: "deleteFindingRetests" },
    findingAgentRetests: { deleteForFinding: "deleteFindingAgentRetests" },
    findingHunts: { deleteForFinding: "deleteFindingHunts" },
    findingIndependentChecks: { deleteForFinding: "deleteFindingChecks" },
    findingBountyReports: { deleteForFinding: "deleteFindingBountyReports" },
    findings: {
      backfillFindingProjects: "backfillFindingProjects",
      backfillFindingSeverityRank: "backfillFindingSeverityRank",
      syncChatFindingProject: "syncChatFindingProject",
      deleteOccurrencesForFinding: "deleteOccurrencesForFinding",
      reattachFindingChildChats: "reattachFindingChildChats",
    },
  },
}));
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ConvexError } from "convex/values";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
}));

jest.mock("convex/values", () => {
  const actual =
    jest.requireActual<typeof import("convex/values")>("convex/values");
  return {
    ...actual,
    v: new Proxy({}, { get: () => jest.fn(() => "validator") }),
  };
});

jest.mock("convex/server", () => ({
  paginationOptsValidator: "paginationOptsValidator",
}));

jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));

// Hold lookups need tables this mock DB doesn't model; evidenceHolds.test.ts covers them.
jest.mock("../lib/evidenceHolds", () => ({
  preserveHeldVersion: jest.fn(async () => false),
}));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn().mockResolvedValue(undefined),
}));

type Row = { _id: string; [key: string]: any };
type Tables = Record<string, Row[]>;

const report = (overrides: Record<string, unknown> = {}) => ({
  title: "Cross-tenant invoice access",
  description: "An authenticated user can read another user's invoice.",
  impact: "A user can disclose another customer's billing address.",
  target: "https://app.example.test",
  endpoint: "/api/invoices/:id",
  method: "get",
  cwe: "CWE-639",
  technical_analysis: "The handler loads by id without an owner check.",
  poc_description: "Request user B's invoice while signed in as user A.",
  poc_script_code: "curl -H 'Authorization: Bearer user-a' /api/invoices/b",
  remediation_steps: "Scope the invoice query to the authenticated user.",
  evidence: "The response returned user B's billing address.",
  assumptions: "Both accounts are ordinary customer accounts.",
  confidence: "high",
  counterevidence: "An owner check was absent on the tested path.",
  severity_change_conditions:
    "A verified owner check would rule out this path.",
  fix_effort: "low",
  cvss_breakdown: {
    attack_vector: "N",
    attack_complexity: "L",
    privileges_required: "L",
    user_interaction: "N",
    scope: "U",
    confidentiality: "H",
    integrity: "N",
    availability: "N",
  },
  ...overrides,
});

const seedTables = (): Tables => ({
  chats: [
    {
      _id: "chat-doc-1",
      id: "chat-1",
      user_id: "user-1",
      title: "Invoice test",
      update_time: 1,
    },
    {
      _id: "chat-doc-2",
      id: "chat-2",
      user_id: "user-1",
      title: "Retest",
      update_time: 2,
    },
    {
      _id: "chat-doc-other",
      id: "chat-other",
      user_id: "other-user",
      title: "Private other chat",
      update_time: 3,
    },
  ],
  messages: [
    {
      _id: "message-doc-1",
      id: "message-1",
      chat_id: "chat-1",
      user_id: "user-1",
      role: "assistant",
      parts: [
        { type: "text", text: "Confirmed." },
        {
          type: "tool-create_vulnerability_report",
          toolCallId: "tool-1",
          state: "output-available",
          input: report(),
          output: { success: true, finding_id: "finding-public-1" },
        },
        { type: "text", text: "Saved." },
      ],
      update_time: 1,
    },
  ],
  findings: [],
  finding_sources: [],
  finding_occurrences: [],
  finding_dedupe_aliases: [],
});

function createResult(
  rows: Row[],
  filters: Array<[string, unknown]>,
  paginationFailure?: unknown,
  rankFirst = false,
  pageExtras: Record<string, unknown> = {},
) {
  const filtered = () =>
    rows.filter((row) =>
      filters.every(([field, value]) => row[field] === value),
    );
  const result: any = {
    first: jest.fn(async () => filtered()[0] ?? null),
    unique: jest.fn(async () => {
      const matches = filtered();
      if (matches.length > 1) throw new Error("Expected a unique result");
      return matches[0] ?? null;
    }),
    collect: jest.fn(async () => filtered()),
    take: jest.fn(async (limit: number) => filtered().slice(0, limit)),
    order: jest.fn((direction: "asc" | "desc") => {
      rows = [...filtered()].sort((a, b) => {
        // A [severity_rank, created_at] index: a missing rank sorts lowest.
        const byRank = rankFirst
          ? (a.severity_rank ?? -1) - (b.severity_rank ?? -1)
          : 0;
        if (byRank !== 0) return direction === "desc" ? -byRank : byRank;
        return direction === "desc"
          ? (b.seen_at ?? b.latest_finding_at ?? b.created_at ?? 0) -
              (a.seen_at ?? a.latest_finding_at ?? a.created_at ?? 0)
          : (a.seen_at ?? a.latest_finding_at ?? a.created_at ?? 0) -
              (b.seen_at ?? b.latest_finding_at ?? b.created_at ?? 0);
      });
      filters = [];
      return result;
    }),
    filter: jest.fn((build: (q: any) => any) => {
      const q: any = {
        field: (field: string) => field,
        eq: (field: string, value: unknown) => {
          filters.push([field, value]);
          return q;
        },
      };
      build(q);
      return result;
    }),
    paginate: jest.fn(
      async ({
        cursor,
        numItems,
      }: {
        cursor: string | null;
        numItems: number;
      }) => {
        if (paginationFailure !== undefined) throw paginationFailure;
        const all = filtered();
        const start = cursor ? Number(cursor) : 0;
        const page = all.slice(start, start + numItems);
        const next = start + page.length;
        return {
          page,
          isDone: next >= all.length,
          continueCursor: next >= all.length ? "" : String(next),
          ...pageExtras,
        };
      },
    ),
    async *[Symbol.asyncIterator]() {
      for (const row of filtered()) yield row;
    },
  };
  return result;
}

function createMockCtx(
  tables: Tables,
  subject = "user-1",
  paginationFailure?: unknown,
  // Extra fields every paginate() result carries, such as a split request.
  pageExtras: Record<string, unknown> = {},
) {
  let nextId = 1;
  const indexes: string[] = [];
  const query = jest.fn((table: string) => ({
    order: jest.fn((direction: "asc" | "desc") =>
      createResult(tables[table] ?? [], [], paginationFailure).order(direction),
    ),
    withIndex: jest.fn((index: string, build: (q: any) => any) => {
      indexes.push(index);
      const filters: Array<[string, unknown]> = [];
      const q: any = {
        eq: (field: string, value: unknown) => {
          filters.push([field, value]);
          return q;
        },
      };
      build(q);
      return createResult(
        tables[table] ?? [],
        filters,
        paginationFailure,
        index.includes("severity_rank"),
        pageExtras,
      );
    }),
    withSearchIndex: jest.fn((_index: string, build: (q: any) => any) => {
      const filters: Array<[string, unknown]> = [];
      let search = "";
      const q: any = {
        search: (_field: string, value: string) => {
          search = value.toLowerCase();
          return q;
        },
        eq: (field: string, value: unknown) => {
          filters.push([field, value]);
          return q;
        },
      };
      build(q);
      const rows = (tables[table] ?? []).filter((row) =>
        String(row.search_text ?? "")
          .toLowerCase()
          .includes(search),
      );
      return createResult(rows, filters, paginationFailure, false, pageExtras);
    }),
  }));
  const insert = jest.fn(async (table: string, value: Record<string, any>) => {
    const row = { _id: `${table}-${nextId++}`, ...value };
    (tables[table] ??= []).push(row);
    return row._id;
  });
  const patch = jest.fn(async (id: string, value: Record<string, any>) => {
    for (const rows of Object.values(tables)) {
      const row = rows.find((candidate) => candidate._id === id);
      if (row) Object.assign(row, value);
    }
  });
  const deleteDoc = jest.fn(async (id: string) => {
    for (const [table, rows] of Object.entries(tables)) {
      tables[table] = rows.filter((candidate) => candidate._id !== id);
    }
  });

  return {
    ctx: {
      auth: {
        getUserIdentity: jest
          .fn()
          .mockResolvedValue(subject ? { subject } : null),
      },
      db: {
        query,
        insert,
        patch,
        delete: deleteDoc,
        get: jest.fn(
          async (id: string) =>
            Object.values(tables)
              .flat()
              .find((row) => row._id === id) ?? null,
        ),
      },
      scheduler: { runAfter: jest.fn() },
    } as any,
    insert,
    patch,
    deleteDoc,
    indexes,
  };
}

const createArgs = (overrides: Record<string, unknown> = {}) => ({
  serviceKey: "service-key",
  userId: "user-1",
  chatId: "chat-1",
  messageId: "message-1",
  toolCallId: "tool-1",
  report: report(),
  ...overrides,
});

describe("findings Convex lifecycle", () => {
  beforeEach(() => jest.clearAllMocks());

  it("retains assessment limits through save, reopen, export, close, and delete", async () => {
    const { createFindingForBackend, getFinding, closeFinding, deleteFinding } =
      await import("../findings");
    const { renderFindingMarkdown } =
      await import("../../lib/findings/markdown");
    const { sanitizeFindingPartsForShare } =
      await import("../../lib/findings/share-sanitizer");
    const assessment = {
      confidence: "medium" as const,
      confidence_rationale: "Only the synthetic invoice was tested.",
      counterevidence:
        "The control account was denied; only the cross-tenant request returned the synthetic invoice.",
      severity_change_conditions:
        "An enforced tenant boundary would rule out this finding; broader exposed records would raise impact.",
    };
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    const input = report(assessment);
    const result = await createFindingForBackend.handler(
      ctx,
      createArgs({ report: input }),
    );
    if (!result.success) throw new Error("Expected saved finding");
    const reopened = await getFinding.handler(createMockCtx(tables).ctx, {
      findingId: result.finding_id,
    });
    expect(reopened).toMatchObject(assessment);
    expect(
      await getFinding.handler(createMockCtx(tables, "other-user").ctx, {
        findingId: result.finding_id,
      }),
    ).toBeNull();
    const markdown = renderFindingMarkdown(reopened!);
    expect(markdown).toContain("Assessment confidence: medium");
    expect(markdown).toContain(assessment.counterevidence);
    expect(markdown).toContain(assessment.severity_change_conditions);
    const shared = sanitizeFindingPartsForShare([
      {
        type: "tool-create_vulnerability_report",
        state: "output-available",
        input,
        output: result,
      },
    ]);
    expect(JSON.stringify(shared)).not.toMatch(
      /confidence|counterevidence|severity_change_conditions/,
    );
    await closeFinding.handler(ctx, {
      findingId: result.finding_id,
      reason: "already_fixed",
      context: "Synthetic retest passed.",
    });
    const closed = await getFinding.handler(ctx, {
      findingId: result.finding_id,
    });
    expect(renderFindingMarkdown(closed!)).toContain(
      "Synthetic retest passed.",
    );
    expect(closed).toMatchObject(assessment);
    await deleteFinding.handler(ctx, { findingId: result.finding_id });
    expect(
      await getFinding.handler(ctx, { findingId: result.finding_id }),
    ).toBeNull();
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "deleteFindingAgentRetests",
      { findingId: result.finding_id, userId: expect.any(String) },
    );
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "deleteFindingHunts",
      { findingId: result.finding_id, userId: expect.any(String) },
    );
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "deleteFindingChecks",
      { findingId: result.finding_id, userId: expect.any(String) },
    );
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "deleteFindingBountyReports",
      { findingId: result.finding_id, userId: expect.any(String) },
    );
  });

  it("persists server-derived provenance, score, severity, search, and dedupe", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const { ctx, insert } = createMockCtx(tables);

    const result = await createFindingForBackend.handler(ctx, createArgs());

    expect(result).toMatchObject({
      success: true,
      title: "Cross-tenant invoice access",
      target: "https://app.example.test",
      endpoint: "/api/invoices/:id",
      severity: "medium",
      cvss_score: 6.5,
    });
    expect(insert).toHaveBeenCalledWith(
      "findings",
      expect.objectContaining({
        user_id: "user-1",
        chat_id: "chat-1",
        message_id: "message-1",
        tool_call_id: "tool-1",
        method: "GET",
        severity: "medium",
        category: "access_control",
        status: "active",
        cvss_score: 6.5,
        cvss_vector: "CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N",
        dedupe_key: expect.any(String),
        search_text: expect.stringMatching(
          /CWE-639[\s\S]*Access Control \/ IDOR/,
        ),
        created_at: expect.any(Number),
        updated_at: expect.any(Number),
      }),
    );
    expect(insert).toHaveBeenCalledWith("finding_sources", {
      user_id: "user-1",
      chat_id: "chat-1",
      chat_title: "Invoice test",
      finding_count: 1,
      latest_finding_at: expect.any(Number),
    });
  });

  it("rejects a missing, deleted, or foreign source chat", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);

    await expect(
      createFindingForBackend.handler(
        ctx,
        createArgs({ chatId: "missing-chat" }),
      ),
    ).resolves.toMatchObject({ success: false, error: "chat_not_found" });
    await expect(
      createFindingForBackend.handler(
        ctx,
        createArgs({ chatId: "chat-other" }),
      ),
    ).resolves.toMatchObject({ success: false, error: "chat_not_found" });
    tables.chats[0].deletion_started_at = Date.now();
    await expect(
      createFindingForBackend.handler(ctx, createArgs()),
    ).resolves.toMatchObject({ success: false, error: "chat_not_found" });
  });

  it("rejects findings after a run is canceled", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    tables.chats[0].canceled_at = Date.now();
    const { ctx, insert } = createMockCtx(tables);
    await expect(
      createFindingForBackend.handler(ctx, createArgs()),
    ).resolves.toMatchObject({ success: false, error: "chat_not_found" });
    expect(insert).not.toHaveBeenCalled();
  });

  it("deduplicates normalized reports in one chat but permits another chat", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);

    await createFindingForBackend.handler(ctx, createArgs());
    const duplicate = await createFindingForBackend.handler(
      ctx,
      createArgs({
        toolCallId: "tool-2",
        report: report({
          title: "  CROSS-TENANT   invoice access ",
          target: "HTTPS://APP.EXAMPLE.TEST",
          method: "GET",
          cwe: "CWE-639",
        }),
      }),
    );
    const crossChat = await createFindingForBackend.handler(
      ctx,
      createArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-3",
      }),
    );
    const secondInSourceChat = await createFindingForBackend.handler(
      ctx,
      createArgs({
        toolCallId: "tool-4",
        report: report({ title: "Cross-tenant invoice modification" }),
      }),
    );

    expect(duplicate).toMatchObject({ success: false, error: "duplicate" });
    expect(crossChat).toMatchObject({ success: true });
    expect(secondInSourceChat).toMatchObject({ success: true });
    expect(tables.findings).toHaveLength(3);
    expect(tables.finding_sources).toHaveLength(2);
    expect(
      tables.finding_sources.find((source) => source.chat_id === "chat-1"),
    ).toMatchObject({ finding_count: 2 });
  });

  it("gives a repeated save its own finding instead of calling it a duplicate", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    // The worker sends the identical call again when the first reply was lost.
    const args = createArgs({
      comparisonSnapshot: [],
      evidenceVerification: {
        checked_refs: [],
        unavailable_refs: ["capture.txt"],
        warning: "One capture was unavailable.",
      },
    });

    const first = await createFindingForBackend.handler(ctx, args);
    const repeated = await createFindingForBackend.handler(ctx, args);

    expect(first).toMatchObject({ success: true });
    expect(repeated).toEqual(first);
    expect(tables.findings).toHaveLength(1);
    expect(tables.finding_sources).toEqual([
      expect.objectContaining({ finding_count: 1 }),
    ]);
  });

  it("paginates newest-first and applies ownership, severity, chat, and search", async () => {
    const { listFindings } = await import("../findings");
    const tables = seedTables();
    tables.findings = [
      {
        _id: "finding-old",
        finding_id: "old",
        user_id: "user-1",
        chat_id: "chat-1",
        title: "Old SQL injection",
        target: "api.example.test",
        category: "injection",
        status: "active",
        severity: "critical",
        cvss_score: 9.8,
        search_text: "Old SQL injection api.example.test CWE-89",
        created_at: 10,
      },
      {
        _id: "finding-new",
        finding_id: "new",
        user_id: "user-1",
        chat_id: "chat-2",
        title: "New IDOR",
        target: "app.example.test",
        category: "access_control",
        status: "closed",
        severity: "high",
        cvss_score: 7.1,
        search_text: "New IDOR app.example.test /invoices CWE-639",
        created_at: 20,
      },
      {
        _id: "finding-other",
        finding_id: "other",
        user_id: "other-user",
        chat_id: "chat-other",
        title: "Other private finding",
        target: "private.test",
        category: "other",
        status: "active",
        severity: "critical",
        cvss_score: 10,
        search_text: "Other private finding",
        created_at: 30,
      },
    ];
    const { ctx, indexes } = createMockCtx(tables);

    const first = await listFindings.handler(ctx, {
      paginationOpts: { cursor: null, numItems: 1 },
    });
    expect(first.page.map((item: any) => item.finding_id)).toEqual(["new"]);
    expect(first.isDone).toBe(false);

    const second = await listFindings.handler(ctx, {
      paginationOpts: { cursor: first.continueCursor, numItems: 1 },
    });
    expect(second.page.map((item: any) => item.finding_id)).toEqual(["old"]);

    const filtered = await listFindings.handler(ctx, {
      paginationOpts: { cursor: null, numItems: 10 },
      severity: "critical",
      chatId: "chat-1",
    });
    expect(filtered.page.map((item: any) => item.finding_id)).toEqual(["old"]);
    expect(indexes).toContain("by_user_severity_chat_created");

    const lifecycleFiltered = await listFindings.handler(ctx, {
      paginationOpts: { cursor: null, numItems: 10 },
      status: "closed",
      category: "access_control",
      severity: "high",
      chatId: "chat-2",
    });
    expect(lifecycleFiltered.page.map((item: any) => item.finding_id)).toEqual([
      "new",
    ]);
    expect(indexes).toContain("by_user_status_category_severity_chat_created");

    const searched = await listFindings.handler(ctx, {
      paginationOpts: { cursor: null, numItems: 10 },
      search: "CWE-639",
    });
    expect(searched.page.map((item: any) => item.finding_id)).toEqual(["new"]);
  });

  it("derives lifecycle metadata when reading a pre-lifecycle finding", async () => {
    const { listFindings } = await import("../findings");
    const tables = seedTables();
    tables.findings = [
      {
        _id: "finding-legacy",
        finding_id: "legacy",
        user_id: "user-1",
        chat_id: "chat-1",
        title: "SQL injection in the login handler",
        target: "api.example.test",
        cwe: "CWE-89",
        severity: "critical",
        cvss_score: 9.8,
        search_text: "SQL injection api.example.test CWE-89",
        created_at: 10,
      },
    ];
    const { ctx } = createMockCtx(tables);

    const result = await listFindings.handler(ctx, {
      paginationOpts: { cursor: null, numItems: 10 },
    });

    expect(result.page).toEqual([
      expect.objectContaining({
        finding_id: "legacy",
        category: "injection",
        status: "active",
      }),
    ]);
  });

  it("lists only source chats that contain the user's findings", async () => {
    const { getFindingSourceChats } = await import("../findings");
    const tables = seedTables();
    tables.finding_sources = [
      {
        _id: "finding-source-1",
        user_id: "user-1",
        chat_id: "chat-1",
        chat_title: "Invoice test",
        finding_count: 1,
        latest_finding_at: 10,
      },
      {
        _id: "finding-source-2",
        user_id: "user-1",
        chat_id: "chat-2",
        chat_title: "Retest",
        finding_count: 2,
        latest_finding_at: 20,
      },
      {
        _id: "finding-source-other",
        user_id: "other-user",
        chat_id: "chat-other",
        chat_title: "Private other chat",
        finding_count: 1,
        latest_finding_at: 30,
      },
    ];
    tables.chats.push({
      _id: "chat-doc-empty",
      id: "chat-empty",
      user_id: "user-1",
      title: "No findings here",
      update_time: 99,
    });
    const { ctx, indexes } = createMockCtx(tables);

    await expect(getFindingSourceChats.handler(ctx, {})).resolves.toEqual([
      { chat_id: "chat-2", chat_title: "Retest" },
      { chat_id: "chat-1", chat_title: "Invoice test" },
    ]);
    expect(indexes).toContain("by_user_and_latest");
    expect(indexes).not.toContain("by_user_and_created");
  });

  it("bounds source-chat metadata reads", async () => {
    const { getFindingSourceChats } = await import("../findings");
    const tables = seedTables();
    tables.finding_sources = Array.from({ length: 501 }, (_, index) => ({
      _id: `finding-source-${index}`,
      user_id: "user-1",
      chat_id: `chat-${index}`,
      chat_title: `Chat ${index}`,
      finding_count: 1,
      latest_finding_at: index,
    }));
    const { ctx } = createMockCtx(tables);

    const sources = await getFindingSourceChats.handler(ctx, {});

    expect(sources).toHaveLength(500);
    expect(sources[0]).toEqual({
      chat_id: "chat-500",
      chat_title: "Chat 500",
    });
  });

  it("enforces read ownership", async () => {
    const { getFinding } = await import("../findings");
    const tables = seedTables();
    tables.findings = [
      {
        _id: "finding-other",
        finding_id: "other",
        user_id: "other-user",
        chat_id: "chat-other",
        title: "Private",
      },
    ];
    const { ctx } = createMockCtx(tables);
    await expect(getFinding.handler(ctx, { findingId: "other" })).resolves.toBe(
      null,
    );
  });

  it("closes an owned finding with a reason and context without deleting it", async () => {
    const { closeFinding } = await import("../findings");
    const tables = seedTables();
    tables.findings = [
      {
        _id: "finding-doc-1",
        finding_id: "finding-public-1",
        user_id: "user-1",
        status: "active",
        updated_at: 1,
      },
    ];
    const { ctx, patch, deleteDoc } = createMockCtx(tables);

    await expect(
      closeFinding.handler(ctx, {
        findingId: "finding-public-1",
        reason: "already_fixed",
        context: "  Confirmed fixed in the July retest.  ",
      }),
    ).resolves.toMatchObject({ closed: true, closed_at: expect.any(Number) });
    expect(patch).toHaveBeenCalledWith(
      "finding-doc-1",
      expect.objectContaining({
        status: "closed",
        closure_reason: "already_fixed",
        closure_context: "Confirmed fixed in the July retest.",
        closed_at: expect.any(Number),
        updated_at: expect.any(Number),
      }),
    );
    expect(deleteDoc).not.toHaveBeenCalled();
    expect(tables.messages[0].parts).toHaveLength(3);
  });

  it("rejects invalid, repeated, and foreign closure requests", async () => {
    const { closeFinding } = await import("../findings");
    const tables = seedTables();
    tables.findings = [
      {
        _id: "finding-doc-closed",
        finding_id: "finding-closed",
        user_id: "user-1",
        status: "closed",
      },
      {
        _id: "finding-doc-other",
        finding_id: "finding-other",
        user_id: "other-user",
        status: "active",
      },
    ];
    const { ctx, patch } = createMockCtx(tables);

    await expect(
      closeFinding.handler(ctx, {
        findingId: "finding-closed",
        reason: "wont_fix",
        context: "Already accepted.",
      }),
    ).resolves.toEqual({ closed: false, already_closed: true });
    await expect(
      closeFinding.handler(ctx, {
        findingId: "finding-closed",
        reason: "wont_fix",
        context: "   ",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "INVALID_CLOSURE" }),
    });
    await expect(
      closeFinding.handler(ctx, {
        findingId: "finding-other",
        reason: "false_positive",
        context: "Not reproducible.",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "ACCESS_DENIED" }),
    });
    expect(patch).not.toHaveBeenCalled();
  });

  it("deletes an owned finding and scrubs its structured source tool part", async () => {
    const { deleteFinding } = await import("../findings");
    const tables = seedTables();
    tables.findings = [
      {
        _id: "finding-doc-1",
        finding_id: "finding-public-1",
        user_id: "user-1",
        chat_id: "chat-1",
        message_id: "message-1",
        tool_call_id: "tool-1",
      },
    ];
    tables.finding_sources = [
      {
        _id: "finding-source-1",
        user_id: "user-1",
        chat_id: "chat-1",
        chat_title: "Invoice test",
        finding_count: 1,
        latest_finding_at: 1,
      },
    ];
    const { ctx, patch, deleteDoc } = createMockCtx(tables);

    await expect(
      deleteFinding.handler(ctx, { findingId: "finding-public-1" }),
    ).resolves.toEqual({ deleted: true });
    expect(patch).toHaveBeenCalledWith(
      "message-doc-1",
      expect.objectContaining({
        parts: [
          { type: "text", text: "Confirmed." },
          { type: "text", text: "Saved." },
        ],
      }),
    );
    expect(deleteDoc).toHaveBeenCalledWith("finding-doc-1");
    expect(deleteDoc).toHaveBeenCalledWith("finding-source-1");
  });

  it("keeps source metadata while another finding remains in the chat", async () => {
    const { deleteFinding } = await import("../findings");
    const tables = seedTables();
    tables.findings = [
      {
        _id: "finding-doc-1",
        finding_id: "finding-public-1",
        user_id: "user-1",
        chat_id: "chat-1",
        message_id: "message-1",
        tool_call_id: "tool-1",
        created_at: 10,
      },
      {
        _id: "finding-doc-2",
        finding_id: "finding-public-2",
        user_id: "user-1",
        chat_id: "chat-1",
        message_id: "message-2",
        tool_call_id: "tool-2",
        created_at: 20,
      },
    ];
    tables.finding_sources = [
      {
        _id: "finding-source-1",
        user_id: "user-1",
        chat_id: "chat-1",
        chat_title: "Invoice test",
        finding_count: 2,
        latest_finding_at: 20,
      },
    ];
    const { ctx, patch, deleteDoc } = createMockCtx(tables);

    await deleteFinding.handler(ctx, { findingId: "finding-public-2" });

    expect(deleteDoc).toHaveBeenCalledWith("finding-doc-2");
    expect(deleteDoc).not.toHaveBeenCalledWith("finding-source-1");
    expect(patch).toHaveBeenCalledWith("finding-source-1", {
      finding_count: 1,
      latest_finding_at: 10,
    });
  });

  it("rejects deletion by a different user", async () => {
    const { deleteFinding } = await import("../findings");
    const tables = seedTables();
    tables.findings = [
      {
        _id: "finding-doc-other",
        finding_id: "finding-other",
        user_id: "other-user",
        chat_id: "chat-other",
        message_id: "message-other",
        tool_call_id: "tool-other",
      },
    ];
    const { ctx, deleteDoc } = createMockCtx(tables);
    await expect(
      deleteFinding.handler(ctx, { findingId: "finding-other" }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "ACCESS_DENIED" }),
    });
    expect(deleteDoc).not.toHaveBeenCalled();
  });
  it("retains verification gaps in the owned report after reload", async () => {
    const { createFindingForBackend, getFinding } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    const evidenceVerification = {
      checked_refs: ["/tmp/control.http"],
      unavailable_refs: ["/tmp/exploit.http"],
      warning: "Evidence service unavailable; reference not verified.",
    };
    const result = await createFindingForBackend.handler(
      ctx,
      createArgs({
        report: report({ evidence_refs: ["/tmp/control.http"] }),
        evidenceVerification,
      }),
    );
    expect(result).toMatchObject({
      success: true,
      warning: evidenceVerification.warning,
    });
    const restored = await getFinding.handler(ctx, {
      findingId: result.finding_id,
    });
    expect(restored).toMatchObject({
      evidence_refs: ["/tmp/control.http"],
      evidence_verification: evidenceVerification,
    });
    const other = createMockCtx(tables, "other-user");
    expect(
      await getFinding.handler(other.ctx, { findingId: result.finding_id }),
    ).toBeNull();
  });
});

describe("chat-scoped Agent report retrieval and correction", () => {
  beforeEach(() => jest.clearAllMocks());
  async function setup() {
    const api = await import("../findings");
    const tables = seedTables();
    const mock = createMockCtx(tables);
    const saved = await api.createFindingForBackend.handler(
      mock.ctx,
      createArgs(),
    );
    if (!saved.success) throw new Error("Expected finding");
    const row = tables.findings[0];
    const scope = {
      serviceKey: "service-key",
      userId: "user-1",
      chatId: "chat-1",
    };
    const updateArgs = (
      changes: Record<string, unknown>,
      overrides: Record<string, unknown> = {},
    ) => ({
      ...scope,
      messageId: "update-message",
      toolCallId: "update-call",
      update: {
        finding_id: saved.finding_id,
        expected_updated_at: row.updated_at,
        reason: "Correct the demonstrated impact",
        changes,
      },
      ...overrides,
    });
    return { api, tables, mock, saved, row, scope, updateArgs };
  }

  it("bounds correction history and preserves it on rejected writes", async () => {
    const { api, mock, row, updateArgs } = await setup();
    const original = { id: row.finding_id, created: row.created_at };
    for (let i = 0; i < 22; i++) {
      expect(
        await api.updateFindingForBackend.handler(
          mock.ctx,
          updateArgs({ impact: `Impact ${i}` }),
        ),
      ).toMatchObject({ success: true });
    }
    expect(row.correction_count).toBe(22);
    expect(row.correction_history).toHaveLength(20);
    expect(row.correction_history[19]).toMatchObject({
      changed_fields: ["impact"],
      message_id: "update-message",
      previous_severity: row.severity,
    });
    expect(row.finding_id).toBe(original.id);
    expect(row.created_at).toBe(original.created);
    const before = JSON.stringify(row);
    expect(
      await api.updateFindingForBackend.handler(
        mock.ctx,
        updateArgs({ confidence: null }),
      ),
    ).toMatchObject({ success: false, error: "validation" });
    const stale = updateArgs({ impact: "stale" });
    stale.update.expected_updated_at = 0;
    expect(
      await api.updateFindingForBackend.handler(mock.ctx, stale),
    ).toMatchObject({ success: false, error: "conflict" });
    expect(JSON.stringify(row)).toBe(before);
    const { renderFindingMarkdown } =
      await import("../../lib/findings/markdown");
    const reopened = await api.getFinding.handler(mock.ctx, {
      findingId: row.finding_id,
    });
    expect(renderFindingMarkdown(reopened!)).toContain(
      "Correct the demonstrated impact",
    );
  });

  it("records method changes after normalization", async () => {
    const { api, mock, row, updateArgs } = await setup();
    expect(row.method).toBe("GET");
    expect(
      await api.updateFindingForBackend.handler(
        mock.ctx,
        updateArgs({ method: "get" }),
      ),
    ).toMatchObject({ success: true });
    expect(row.method).toBe("GET");
    expect(row.correction_history[0].changed_fields).toEqual([]);
    expect(
      await api.updateFindingForBackend.handler(
        mock.ctx,
        updateArgs({ method: "post" }),
      ),
    ).toMatchObject({ success: true });
    expect(row.method).toBe("POST");
    expect(row.correction_history[1].changed_fields).toEqual(["method"]);
  });

  it("requires missing assessment fields when correcting a legacy report", async () => {
    const { api, mock, row, updateArgs } = await setup();
    delete row.confidence;
    delete row.counterevidence;
    delete row.severity_change_conditions;
    expect(
      await api.getFinding.handler(mock.ctx, { findingId: row.finding_id }),
    ).not.toBeNull();
    expect(
      await api.updateFindingForBackend.handler(
        mock.ctx,
        updateArgs({ impact: "Corrected" }),
      ),
    ).toMatchObject({ success: false, error: "validation" });
    expect(row.correction_history).toBeUndefined();
    expect(
      await api.updateFindingForBackend.handler(
        mock.ctx,
        updateArgs({
          impact: "Corrected",
          confidence: "medium",
          confidence_rationale: "Only one synthetic control was tested.",
          counterevidence: "The other control was denied.",
          severity_change_conditions:
            "An owner check would rule out this path.",
        }),
      ),
    ).toMatchObject({ success: true });
  });

  it("authenticates revision-specific feedback, deduplicates retries and preserves report version", async () => {
    const { api, tables, mock, row, updateArgs } = await setup();
    const args = {
      findingId: row.finding_id,
      expectedUpdatedAt: row.updated_at,
      answer: "useful" as const,
    };
    const version = row.updated_at;
    expect(
      await api.submitFindingFeedback.handler(
        createMockCtx(tables, "other-user").ctx,
        args,
      ),
    ).toEqual({ success: false, error: "not_found" });
    const unauthenticated = createMockCtx(tables);
    unauthenticated.ctx.auth.getUserIdentity.mockResolvedValueOnce(null);
    await expect(
      api.submitFindingFeedback.handler(unauthenticated.ctx, args),
    ).rejects.toThrow();
    expect(await api.submitFindingFeedback.handler(mock.ctx, args)).toEqual({
      success: true,
      changed: true,
    });
    expect(await api.submitFindingFeedback.handler(mock.ctx, args)).toEqual({
      success: true,
      changed: false,
    });
    expect(row.updated_at).toBe(version);
    expect(row.usefulness_feedback).toMatchObject({
      answer: "useful",
      report_updated_at: version,
    });
    await api.updateFindingForBackend.handler(
      mock.ctx,
      updateArgs({ impact: "Revised impact" }),
    );
    expect(
      await api.submitFindingFeedback.handler(mock.ctx, {
        ...args,
        answer: "needs_correction",
      }),
    ).toEqual({ success: false, error: "conflict" });
    expect(row.usefulness_feedback.answer).toBe("useful");
    expect(row.usefulness_feedback.report_updated_at).not.toBe(row.updated_at);
    tables.chats[0].deletion_started_at = 1;
    expect(
      await api.submitFindingFeedback.handler(mock.ctx, {
        ...args,
        expectedUpdatedAt: row.updated_at,
      }),
    ).toEqual({ success: false, error: "not_found" });
  });

  it("lists bounded metadata, reads and corrects the same finding, and reopens/exports the correction", async () => {
    const { api, tables, mock, row, scope, updateArgs } = await setup();
    const original = {
      id: row.finding_id,
      created: row.created_at,
      message: row.message_id,
      tool: row.tool_call_id,
    };
    const listed = await api.listReportsForBackend.handler(mock.ctx, {
      ...scope,
      paginationOpts: { numItems: 1, cursor: null },
    });
    expect(listed).toMatchObject({
      success: true,
      is_done: true,
      next_cursor: null,
      reports: [{ finding_id: original.id }],
    });
    expect(JSON.stringify(listed)).not.toMatch(
      /poc_script_code|technical_analysis|evidence/,
    );
    const current = await api.getReportForBackend.handler(mock.ctx, {
      ...scope,
      findingId: original.id,
    });
    expect(current).toMatchObject({
      success: true,
      report: {
        poc_script_code: row.poc_script_code,
        updated_at: row.updated_at,
      },
    });
    const result = await api.updateFindingForBackend.handler(
      mock.ctx,
      updateArgs({
        title: "Limited invoice disclosure",
        impact: "Only one synthetic address was disclosed.",
        cvss_breakdown: { ...row.cvss_breakdown, confidentiality: "L" },
      }),
    );
    expect(result).toMatchObject({
      success: true,
      finding_id: original.id,
      severity: "medium",
    });
    expect(tables.findings).toHaveLength(1);
    expect(tables.finding_sources[0].finding_count).toBe(1);
    expect(row).toMatchObject({
      finding_id: original.id,
      created_at: original.created,
      message_id: original.message,
      tool_call_id: original.tool,
      title: "Limited invoice disclosure",
      last_update: {
        message_id: "update-message",
        tool_call_id: "update-call",
        reason: "Correct the demonstrated impact",
      },
    });
    expect(row.search_text).toContain("Limited invoice disclosure");
    const reloaded = await api.getFinding.handler(createMockCtx(tables).ctx, {
      findingId: original.id,
    });
    const { renderFindingMarkdown } =
      await import("../../lib/findings/markdown");
    expect(renderFindingMarkdown(reloaded!)).toContain(
      "Only one synthetic address was disclosed.",
    );
    expect(row.updated_at).toBeGreaterThan(
      current.success ? current.report.updated_at : Infinity,
    );
  });

  it("never returns or mutates another user's report or another chat's report", async () => {
    const { api, tables, mock, row, scope, updateArgs } = await setup();
    const before = JSON.stringify(row);
    for (const alternate of [
      { userId: "other-user", chatId: "chat-other" },
      { userId: "user-1", chatId: "chat-2" },
    ]) {
      const read = await api.getReportForBackend.handler(mock.ctx, {
        ...scope,
        ...alternate,
        findingId: row.finding_id,
      });
      expect(read).toEqual({
        success: false,
        error: "not_found",
        message: "The report is not available in this chat.",
      });
      expect(
        await api.updateFindingForBackend.handler(
          mock.ctx,
          updateArgs({ title: "Unauthorized" }, alternate),
        ),
      ).toMatchObject({ success: false, error: "not_found" });
      const list = await api.listReportsForBackend.handler(mock.ctx, {
        ...scope,
        ...alternate,
        paginationOpts: { numItems: 10, cursor: null },
      });
      expect(list).toMatchObject({ success: true, reports: [] });
    }
    expect(JSON.stringify(row)).toBe(before);
    expect(tables.findings).toHaveLength(1);
  });

  it("rejects stale writes and preserves a concurrent edit", async () => {
    const { api, mock, row, updateArgs } = await setup();
    const stale = updateArgs({ impact: "Stale correction" });
    await api.updateFindingForBackend.handler(
      mock.ctx,
      updateArgs({ impact: "Latest correction" }),
    );
    expect(
      await api.updateFindingForBackend.handler(mock.ctx, stale),
    ).toMatchObject({ success: false, error: "conflict" });
    expect(row.impact).toBe("Latest correction");
  });

  it("does not let updates replace identity, provenance, score, or lifecycle", async () => {
    const { api, mock, row, updateArgs } = await setup();
    const before = JSON.stringify(row);
    for (const changes of [
      {},
      { user_id: "other-user" },
      { chat_id: "chat-2" },
      { created_at: 1 },
      { severity: "critical" },
      { status: "active" },
      { cvss_score: 10 },
    ]) {
      expect(
        await api.updateFindingForBackend.handler(
          mock.ctx,
          updateArgs(changes),
        ),
      ).toMatchObject({ success: false, error: "validation" });
    }
    expect(JSON.stringify(row)).toBe(before);
  });

  it("preserves closure state and clears optional report fields explicitly", async () => {
    const { api, mock, row, updateArgs } = await setup();
    row.status = "closed";
    row.closure_reason = "already_fixed";
    row.closure_context = "Retest passed";
    row.closed_at = 7;
    const result = await api.updateFindingForBackend.handler(
      mock.ctx,
      updateArgs({ cwe: null, endpoint: null }),
    );
    expect(result).toMatchObject({ success: true });
    expect(row).toMatchObject({
      status: "closed",
      closure_context: "Retest passed",
      closed_at: 7,
    });
    expect(row.cwe).toBeUndefined();
    expect(row.endpoint).toBeUndefined();
  });

  it("keeps or replaces evidence verification with the referenced evidence", async () => {
    const { api, mock, row, updateArgs } = await setup();
    row.evidence_refs = ["/old.txt"];
    row.evidence_verification = {
      checked_refs: ["/old.txt"],
      unavailable_refs: [],
    };
    await api.updateFindingForBackend.handler(
      mock.ctx,
      updateArgs({ impact: "Corrected impact" }),
    );
    expect(row.evidence_verification.checked_refs).toEqual(["/old.txt"]);
    await api.updateFindingForBackend.handler(
      mock.ctx,
      updateArgs(
        { evidence_refs: ["/new.txt"] },
        {
          evidenceVerification: {
            checked_refs: ["/new.txt"],
            unavailable_refs: [],
          },
        },
      ),
    );
    expect(row.evidence_verification.checked_refs).toEqual(["/new.txt"]);
    await api.updateFindingForBackend.handler(
      mock.ctx,
      updateArgs({ evidence_refs: [] }),
    );
    expect(row.evidence_refs).toEqual([]);
    expect(row.evidence_verification).toBeUndefined();
  });

  it("rejects a correction that collides with another finding", async () => {
    const { api, mock, row, updateArgs } = await setup();
    await api.createFindingForBackend.handler(
      mock.ctx,
      createArgs({ report: report({ title: "Other finding" }) }),
    );
    expect(
      await api.updateFindingForBackend.handler(
        mock.ctx,
        updateArgs({ title: "Other finding" }),
      ),
    ).toMatchObject({ success: false, error: "duplicate" });
    expect(row.title).toBe("Cross-tenant invoice access");
  });

  it.each(["canceled_at", "deletion_started_at"])(
    "rejects writes in a chat with %s",
    async (field) => {
      const { api, tables, mock, row, updateArgs } = await setup();
      tables.chats[0][field] = 1;
      expect(
        await api.updateFindingForBackend.handler(
          mock.ctx,
          updateArgs({ impact: "Invalid write" }),
        ),
      ).toMatchObject({ success: false, error: "chat_not_found" });
      expect(row.impact).not.toBe("Invalid write");
    },
  );

  it("caps list requests and rejects invalid service credentials", async () => {
    const { api, mock, scope, updateArgs } = await setup();
    expect(
      await api.listReportsForBackend.handler(mock.ctx, {
        ...scope,
        paginationOpts: { numItems: 100, cursor: null },
      }),
    ).toMatchObject({ success: false, error: "validation" });
    const { validateServiceKey } = await import("../lib/utils");
    (validateServiceKey as jest.Mock).mockImplementationOnce(() => {
      throw new Error("Unauthorized");
    });
    await expect(
      api.updateFindingForBackend.handler(
        mock.ctx,
        updateArgs({ title: "Unauthorized" }),
      ),
    ).rejects.toThrow("Unauthorized");
  });
});

describe("semantic finding deduplication", () => {
  beforeEach(() => jest.clearAllMocks());
  it("scopes and bounds candidates and keeps raw evidence out of comparison", async () => {
    const { createFindingForBackend, getFindingDedupeContextForBackend } =
      await import("../findings");
    const tables = seedTables();
    const { ctx, indexes } = createMockCtx(tables);
    for (let i = 0; i < 30; i++) {
      await createFindingForBackend.handler(
        ctx,
        createArgs({
          report: report({
            title: `Finding ${i}`,
            evidence: "PRIVATE_CAPTURE",
          }),
        }),
      );
      tables.findings[i].created_at = i;
    }
    await createFindingForBackend.handler(
      ctx,
      createArgs({ chatId: "chat-2", report: report({ title: "OTHER_CHAT" }) }),
    );
    const result = await getFindingDedupeContextForBackend.handler(ctx, {
      serviceKey: "service-key",
      userId: "user-1",
      chatId: "chat-1",
      dedupeKey: "absent",
    });
    expect(result.candidates).toHaveLength(25);
    expect(result.candidates[0].finding_id).toBe(
      tables.findings[29].finding_id,
    );
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_CAPTURE|OTHER_CHAT/);
    expect(indexes).toContain("by_user_chat_created");
    await expect(
      getFindingDedupeContextForBackend.handler(ctx, {
        serviceKey: "service-key",
        userId: "other-user",
        chatId: "chat-1",
        dedupeKey: "absent",
      }),
    ).rejects.toThrow();
    const { validateServiceKey } = await import("../lib/utils");
    expect(validateServiceKey).toHaveBeenCalledWith("service-key");
  });
  it("rejects a reworded duplicate with its ID without overwriting the saved finding", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    await createFindingForBackend.handler(ctx, createArgs());
    const before = JSON.parse(JSON.stringify(tables.findings[0]));
    const result = await createFindingForBackend.handler(
      ctx,
      createArgs({
        report: report({
          title: "Billing documents accessible across accounts",
        }),
        comparisonSnapshot: [
          { finding_id: before.finding_id, updated_at: before.updated_at },
        ],
        semanticDuplicateId: before.finding_id,
      }),
    );
    expect(result).toMatchObject({
      success: false,
      error: "duplicate",
      duplicate_of: before.finding_id,
    });
    expect(tables.findings).toEqual([before]);
    expect(tables.finding_sources[0].finding_count).toBe(1);
  });
  it("rejects stale decisions after an insert, correction, or deletion", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    await createFindingForBackend.handler(ctx, createArgs());
    const finding = tables.findings[0];
    const check = (snapshot: any[]) =>
      createFindingForBackend.handler(
        ctx,
        createArgs({
          report: report({ title: "Reworded" }),
          comparisonSnapshot: snapshot,
          semanticDuplicateId: finding.finding_id,
        }),
      );
    expect(await check([])).toEqual({
      success: false,
      error: "comparison_stale",
    });
    const snapshot = [
      { finding_id: finding.finding_id, updated_at: finding.updated_at },
    ];
    finding.updated_at++;
    expect(await check(snapshot)).toEqual({
      success: false,
      error: "comparison_stale",
    });
    tables.findings.length = 0;
    expect(await check(snapshot)).toEqual({
      success: false,
      error: "comparison_stale",
    });
    expect(tables.findings).toHaveLength(0);
  });
  it("cannot reject against another chat's ID and permits distinct findings", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    await createFindingForBackend.handler(
      ctx,
      createArgs({ chatId: "chat-2" }),
    );
    const foreignId = tables.findings[0].finding_id;
    expect(
      await createFindingForBackend.handler(
        ctx,
        createArgs({ comparisonSnapshot: [], semanticDuplicateId: foreignId }),
      ),
    ).toMatchObject({ error: "validation" });
    expect(
      await createFindingForBackend.handler(
        ctx,
        createArgs({ semanticDuplicateId: foreignId }),
      ),
    ).toMatchObject({ error: "validation" });
    expect(
      await createFindingForBackend.handler(
        ctx,
        createArgs({ comparisonSnapshot: [] }),
      ),
    ).toMatchObject({ success: true });
    expect(tables.findings).toHaveLength(2);
  });
});

describe("exact finding identity", () => {
  beforeEach(() => jest.clearAllMocks());

  const loadContext = async (ctx: any, input: ReturnType<typeof report>) => {
    const { getFindingDedupeContextForBackend } = await import("../findings");
    const { createFindingDedupeKey } =
      await import("../../lib/findings/validation");
    return getFindingDedupeContextForBackend.handler(ctx, {
      serviceKey: "service-key",
      userId: "user-1",
      chatId: "chat-1",
      dedupeKey: createFindingDedupeKey(input),
      report: input,
    });
  };

  // Saves `first`, then reports what the backend does with `second`: whether the
  // context reader short-circuits model comparison and whether creation saves it.
  // A resubmission of `first` with cosmetic changes must still be rejected.
  async function submitPair(
    first: ReturnType<typeof report>,
    second: ReturnType<typeof report>,
    resubmission: ReturnType<typeof report>,
  ) {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    const saved = await createFindingForBackend.handler(
      ctx,
      createArgs({ report: first }),
    );
    if (!saved.success) throw new Error("Expected the first report to save");
    const context = await loadContext(ctx, second);
    const distinct = await createFindingForBackend.handler(
      ctx,
      createArgs({ toolCallId: "tool-2", report: second }),
    );
    const retryContext = await loadContext(ctx, resubmission);
    const retried = await createFindingForBackend.handler(
      ctx,
      createArgs({ toolCallId: "tool-3", report: resubmission }),
    );
    return {
      tables,
      savedId: saved.finding_id,
      context,
      distinct,
      // Shows the rejection kind, which a partial object diff would hide.
      distinctRejection: distinct.success ? null : distinct.error,
      retryContext,
      retried,
    };
  }

  const sqlShared = {
    title: "SQL injection in list sort parameter",
    target: "example-shop repository",
    endpoint: undefined,
    method: undefined,
    cwe: "CWE-89",
  };
  const usersSql = report({
    ...sqlShared,
    description:
      "listUsers builds its ORDER BY clause from the caller's sort argument.",
    impact: "A signed-in caller can read the password_hash column of users.",
    technical_analysis:
      "src/users.ts listUsers concatenates args.sort into its own raw SQL string. It does not share a query builder with any other module.",
    poc_description: "Pass a CASE expression as the users list sort value.",
    poc_script_code:
      "listUsers({ sort: \"(CASE WHEN substr(password_hash,1,1)='a' THEN id END)\" })",
    remediation_steps:
      "Map the users sort argument to an allowlist of column names in listUsers.",
    evidence:
      "The users list order changed with the injected CASE expression in a local test database.",
    code_locations: [
      {
        file: "src/users.ts",
        start_line: 40,
        end_line: 42,
        label: "listUsers ORDER BY interpolation",
      },
    ],
  });
  const ordersSql = report({
    ...sqlShared,
    description:
      "listOrders builds its ORDER BY clause from the caller's sort argument.",
    impact: "A signed-in caller can read other customers' order totals.",
    technical_analysis:
      "src/orders.ts listOrders concatenates args.sort into a separate raw SQL string. Fixing listUsers does not change this function.",
    poc_description: "Pass a CASE expression as the orders list sort value.",
    poc_script_code:
      'listOrders({ sort: "(CASE WHEN customer_id=2 THEN total END)" })',
    remediation_steps:
      "Map the orders sort argument to an allowlist of column names in listOrders.",
    evidence:
      "The orders list order changed with the injected CASE expression in a local test database.",
    code_locations: [
      {
        file: "src/orders.ts",
        start_line: 88,
        end_line: 90,
        label: "listOrders ORDER BY interpolation",
      },
    ],
  });
  const usersSqlRetry = {
    ...usersSql,
    title: "  SQL INJECTION in list sort parameter ",
  };

  // Convex runs one paginated query per query function, which the recent window
  // uses. The coarse-key group must be read through a bounded iterator instead.
  // Returns the total number of paginated reads made through this context.
  const paginatedReads = (ctx: any) => {
    let count = 0;
    for (const { value } of ctx.db.query.mock.results)
      value.withIndex.mock.calls.forEach(([index]: [string], i: number) => {
        const result = value.withIndex.mock.results[i].value;
        count += result.paginate.mock.calls.length;
        if (index !== "by_user_chat_dedupe") return;
        for (const unbounded of ["paginate", "collect", "take", "first"])
          expect(result[unbounded]).not.toHaveBeenCalled();
      });
    return count;
  };

  // One group row older than the 25 most recent findings in the chat.
  async function seedOlderGroupRow() {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const mock = createMockCtx(tables);
    const saved = await createFindingForBackend.handler(
      mock.ctx,
      createArgs({ report: usersSql }),
    );
    if (!saved.success) throw new Error("Expected the group row to save");
    for (let i = 0; i < 30; i++) {
      const filler = await createFindingForBackend.handler(
        mock.ctx,
        createArgs({ report: report({ title: `Unrelated finding ${i}` }) }),
      );
      if (!filler.success) throw new Error("Expected filler to save");
    }
    tables.findings.forEach((row, index) => (row.created_at = index));
    return { tables, ctx: mock.ctx, olderId: saved.finding_id };
  }

  it("preserves distinct findings on case-distinct endpoints served by different handlers", async () => {
    const shared = {
      title: "Missing authorization on user record endpoint",
      target: "https://app.example.test",
      method: "GET",
      cwe: "CWE-862",
    };
    const legacyAdmin = report({
      ...shared,
      endpoint: "/api/Users/:id",
      description:
        "A customer can call the legacy administrative user endpoint and read any account's role and email.",
      impact: "A customer can enumerate administrator accounts and emails.",
      technical_analysis:
        "The router matches paths case-sensitively. /api/Users/:id is registered to LegacyAdminUsersController.show without the requireAdmin middleware.",
      poc_description:
        "Request account 42 from the capitalized administrative path as a customer.",
      poc_script_code:
        "curl -H 'Authorization: Bearer customer-a' https://app.example.test/api/Users/42",
      remediation_steps:
        "Register LegacyAdminUsersController behind requireAdmin or remove the legacy route.",
      evidence:
        "GET /api/Users/42 as customer-a returned 200 from LegacyAdminUsersController with role=admin.",
    });
    const profile = report({
      ...shared,
      endpoint: "/api/users/:id",
      description:
        "A customer can read another customer's private profile through the profile endpoint.",
      impact: "A customer can disclose another customer's phone number.",
      technical_analysis:
        "The router matches paths case-sensitively. /api/users/:id is registered to ProfileController.show, which loads the profile by id without comparing it to the session user. Adding requireAdmin to the legacy controller does not change this handler.",
      poc_description:
        "Request customer 7's profile from the lowercase profile path as customer A.",
      poc_script_code:
        "curl -H 'Authorization: Bearer customer-a' https://app.example.test/api/users/7",
      remediation_steps:
        "Scope ProfileController.show to the session user or an explicit sharing grant.",
      evidence:
        "GET /api/users/7 as customer-a returned 200 from ProfileController with customer 7's phone number.",
    });
    const legacyAdminRetry = {
      ...legacyAdmin,
      title: "  MISSING authorization on user record endpoint ",
      target: "HTTPS://APP.EXAMPLE.TEST",
      method: "get",
    };

    const result = await submitPair(legacyAdmin, profile, legacyAdminRetry);

    expect({
      exactMatchBeforeComparison: result.context.exact_duplicate_id,
      distinctRejection: result.distinctRejection,
      distinct: result.distinct,
      retryExactMatch: result.retryContext.exact_duplicate_id,
      retried: result.retried,
    }).toMatchObject({
      exactMatchBeforeComparison: null,
      distinctRejection: null,
      distinct: { success: true, endpoint: "/api/users/:id" },
      retryExactMatch: result.savedId,
      retried: {
        success: false,
        error: "duplicate",
        duplicate_of: result.savedId,
      },
    });
    expect(result.tables.findings.map((row) => row.endpoint)).toEqual([
      "/api/Users/:id",
      "/api/users/:id",
    ]);
  });

  it("preserves distinct findings in different source files when endpoint and method are omitted", async () => {
    const result = await submitPair(usersSql, ordersSql, usersSqlRetry);

    expect({
      exactMatchBeforeComparison: result.context.exact_duplicate_id,
      distinctRejection: result.distinctRejection,
      distinct: result.distinct,
      retryExactMatch: result.retryContext.exact_duplicate_id,
      retried: result.retried,
    }).toMatchObject({
      exactMatchBeforeComparison: null,
      distinctRejection: null,
      distinct: { success: true },
      retryExactMatch: result.savedId,
      retried: {
        success: false,
        error: "duplicate",
        duplicate_of: result.savedId,
      },
    });
    expect(
      result.tables.findings.map((row) => row.code_locations?.[0]?.file),
    ).toEqual(["src/users.ts", "src/orders.ts"]);
  });

  it("rejects a true duplicate of a later row in a shared group with that row's ID", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    await createFindingForBackend.handler(
      ctx,
      createArgs({ report: usersSql }),
    );
    const orders = await createFindingForBackend.handler(
      ctx,
      createArgs({ report: ordersSql }),
    );
    if (!orders.success) throw new Error("Expected the second row to save");

    const context = await loadContext(ctx, ordersSql);
    const duplicate = await createFindingForBackend.handler(
      ctx,
      createArgs({
        toolCallId: "tool-3",
        report: { ...ordersSql, title: "SQL Injection In List Sort Parameter" },
      }),
    );

    expect(context.exact_duplicate_id).toBe(orders.finding_id);
    expect(duplicate).toMatchObject({
      success: false,
      error: "duplicate",
      duplicate_of: orders.finding_id,
    });
    expect(tables.findings).toHaveLength(2);
  });

  it("does not claim an exact match from a changed narrative or a legacy caller without a report", async () => {
    const { createFindingForBackend, getFindingDedupeContextForBackend } =
      await import("../findings");
    const { createFindingDedupeKey } =
      await import("../../lib/findings/validation");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    await createFindingForBackend.handler(
      ctx,
      createArgs({ report: usersSql }),
    );
    const changedEvidence = {
      ...usersSql,
      evidence: "A different capture showed the users list leaking emails.",
    };

    const legacy = await getFindingDedupeContextForBackend.handler(ctx, {
      serviceKey: "service-key",
      userId: "user-1",
      chatId: "chat-1",
      dedupeKey: createFindingDedupeKey(usersSql),
    });
    const changed = await loadContext(ctx, changedEvidence);

    expect(legacy.exact_duplicate_id).toBeNull();
    expect(legacy.candidates).toHaveLength(1);
    expect(changed.exact_duplicate_id).toBeNull();
    expect(changed.candidates).toHaveLength(1);
  });

  it("corrects reports sharing a group independently and rejects a correction into a copy", async () => {
    const { createFindingForBackend, updateFindingForBackend } =
      await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    await createFindingForBackend.handler(
      ctx,
      createArgs({ report: usersSql }),
    );
    await createFindingForBackend.handler(
      ctx,
      createArgs({ report: ordersSql }),
    );
    const [users, orders] = tables.findings;
    const update = (row: Row, changes: Record<string, unknown>) =>
      updateFindingForBackend.handler(ctx, {
        serviceKey: "service-key",
        userId: "user-1",
        chatId: "chat-1",
        messageId: "update-message",
        toolCallId: "update-call",
        update: {
          finding_id: row.finding_id,
          expected_updated_at: row.updated_at,
          reason: "Clarify the demonstrated impact",
          changes,
        },
      });

    expect(
      await update(users, { impact: "Users: password hashes are readable." }),
    ).toMatchObject({ success: true });
    expect(
      await update(orders, { impact: "Orders: totals are readable." }),
    ).toMatchObject({ success: true });
    const usersBefore = JSON.stringify(users);
    const intoCopy = await update(
      users,
      Object.fromEntries(
        [
          "description",
          "impact",
          "technical_analysis",
          "poc_description",
          "poc_script_code",
          "remediation_steps",
          "evidence",
          "code_locations",
        ].map((field) => [field, orders[field]]),
      ),
    );

    expect(intoCopy).toMatchObject({ success: false, error: "duplicate" });
    expect(JSON.stringify(users)).toBe(usersBefore);
  });

  it("compares and matches a group row older than the recent window", async () => {
    const { createFindingForBackend } = await import("../findings");
    const { tables, ctx, olderId } = await seedOlderGroupRow();

    const sibling = await loadContext(ctx, ordersSql);
    const retry = await loadContext(ctx, usersSqlRetry);
    const semanticDuplicate = await createFindingForBackend.handler(
      ctx,
      createArgs({
        toolCallId: "tool-semantic",
        report: ordersSql,
        comparisonSnapshot: sibling.candidates.map(
          ({ finding_id, updated_at }) => ({ finding_id, updated_at }),
        ),
        semanticDuplicateId: olderId,
      }),
    );
    const exactDuplicate = await createFindingForBackend.handler(
      ctx,
      createArgs({ toolCallId: "tool-exact", report: usersSqlRetry }),
    );

    expect(sibling.exact_duplicate_id).toBeNull();
    expect(sibling.candidates).toHaveLength(26);
    expect(sibling.candidates.at(-1)?.finding_id).toBe(olderId);
    expect(retry.exact_duplicate_id).toBe(olderId);
    expect(semanticDuplicate).toMatchObject({
      success: false,
      error: "duplicate",
      duplicate_of: olderId,
    });
    expect(exactDuplicate).toMatchObject({
      success: false,
      error: "duplicate",
      duplicate_of: olderId,
    });
    expect(tables.findings).toHaveLength(31);
    paginatedReads(ctx);
  });

  it("bounds the coarse-key group by rows and soft bytes with one paginated query", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    const inFile = (index: number) => ({
      ...usersSql,
      code_locations: [
        { file: `src/list-${index}.ts`, start_line: 1, end_line: 2 },
      ],
    });
    for (let i = 0; i < 12; i++)
      await createFindingForBackend.handler(
        ctx,
        createArgs({ report: inFile(i) }),
      );
    for (let i = 0; i < 30; i++)
      await createFindingForBackend.handler(
        ctx,
        createArgs({ report: report({ title: `Unrelated finding ${i}` }) }),
      );
    // All twelve group rows are older than the 25 most recent findings.
    tables.findings.forEach((row, index) => (row.created_at = index));
    const groupIds = tables.findings.slice(0, 12).map((row) => row.finding_id);
    const loadedGroup = (context: any) =>
      context.candidates.slice(25).map((c: any) => c.finding_id);

    const beforeRows = paginatedReads(ctx);
    const rowBounded = await loadContext(ctx, inFile(99));
    expect(paginatedReads(ctx) - beforeRows).toBe(1);
    expect(loadedGroup(rowBounded)).toEqual(groupIds.slice(0, 10));

    // Stored fields outside the report count toward the read size. Two rows stay
    // under the soft cap; the third crosses it and is the last row loaded.
    for (const row of tables.findings.slice(0, 3))
      row.search_text = "x".repeat(400_000);
    const byteBounded = await loadContext(ctx, inFile(99));
    expect(loadedGroup(byteBounded)).toEqual(groupIds.slice(0, 3));
    expect((await loadContext(ctx, inFile(2))).exact_duplicate_id).toBe(
      groupIds[2],
    );
    // A row beyond the bound is not evidence either way.
    expect((await loadContext(ctx, inFile(3))).exact_duplicate_id).toBeNull();
    paginatedReads(ctx);
  });

  it("rejects a stale comparison after an older group row changes", async () => {
    const { createFindingForBackend } = await import("../findings");
    const { tables, ctx } = await seedOlderGroupRow();
    const context = await loadContext(ctx, ordersSql);
    tables.findings[0].updated_at++;

    expect(
      await createFindingForBackend.handler(
        ctx,
        createArgs({
          report: ordersSql,
          comparisonSnapshot: context.candidates.map(
            ({ finding_id, updated_at }) => ({ finding_id, updated_at }),
          ),
        }),
      ),
    ).toEqual({ success: false, error: "comparison_stale" });
    expect(tables.findings).toHaveLength(31);
  });

  it("does not reject on coarse-key equality when the group page is truncated", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    const inFile = (index: number) => ({
      ...usersSql,
      code_locations: [
        { file: `src/list-${index}.ts`, start_line: 1, end_line: 2 },
      ],
    });
    for (let i = 0; i < 11; i++)
      expect(
        await createFindingForBackend.handler(
          ctx,
          createArgs({ report: inFile(i) }),
        ),
      ).toMatchObject({ success: true });

    expect(
      await createFindingForBackend.handler(
        ctx,
        createArgs({ report: inFile(11) }),
      ),
    ).toMatchObject({ success: true });
    expect(
      await createFindingForBackend.handler(
        ctx,
        createArgs({ toolCallId: "tool-2", report: inFile(0) }),
      ),
    ).toMatchObject({
      success: false,
      error: "duplicate",
      duplicate_of: tables.findings[0].finding_id,
    });
    expect(tables.findings).toHaveLength(12);
  });
});

describe("Agent report cursor validation", () => {
  beforeEach(() => jest.clearAllMocks());
  const scope = { serviceKey: "service", userId: "user-1", chatId: "chat-1" };
  const paginationOpts = { numItems: 1, cursor: "private-invalid-cursor" };
  const invalidCursorError = (
    data: { isConvexSystemError?: string; paginationError?: string } = {},
  ) =>
    new ConvexError({
      isConvexSystemError: true,
      paginationError: "InvalidCursor",
      ...data,
    });

  it("preserves valid first-page and continuation results", async () => {
    const api = await import("../findings");
    const tables = seedTables();
    const mock = createMockCtx(tables);
    await api.createFindingForBackend.handler(mock.ctx, createArgs());
    await api.createFindingForBackend.handler(
      mock.ctx,
      createArgs({
        toolCallId: "tool-2",
        report: report({
          title: "Different invoice issue",
          target: "other.example.test",
        }),
      }),
    );
    const first = await api.listReportsForBackend.handler(mock.ctx, {
      ...scope,
      paginationOpts: { numItems: 1, cursor: null },
    });
    expect(first).toMatchObject({
      success: true,
      is_done: false,
      reports: [expect.objectContaining({ finding_id: expect.any(String) })],
    });
    const second = await api.listReportsForBackend.handler(mock.ctx, {
      ...scope,
      paginationOpts: { numItems: 1, cursor: first.next_cursor },
    });
    expect(second).toMatchObject({
      success: true,
      is_done: true,
      next_cursor: null,
      reports: [expect.objectContaining({ finding_id: expect.any(String) })],
    });
    expect(second.reports[0].finding_id).not.toBe(first.reports[0].finding_id);
  });

  it.each([
    ["a malformed cursor", undefined, new Error("Failed to parse cursor")],
    ["a malformed cursor", "invoice", new Error("Failed to parse cursor")],
    ["an InvalidCursor system error", undefined, invalidCursorError()],
    ["an InvalidCursor system error", "invoice", invalidCursorError()],
  ])(
    "returns actionable validation for %s with search %s without restarting",
    async (_kind, search, failure) => {
      const api = await import("../findings");
      const mock = createMockCtx(seedTables(), "user-1", failure);
      const result = await api.listReportsForBackend.handler(mock.ctx, {
        ...scope,
        paginationOpts,
        search,
      });
      expect(result).toEqual({
        success: false,
        error: "validation",
        message:
          "The report cursor is invalid. Start again without a cursor and use only the next_cursor returned for the same search and status filters.",
      });
      const findingsRead = mock.ctx.db.query.mock.results.at(-1).value;
      const builder = search
        ? findingsRead.withSearchIndex
        : findingsRead.withIndex;
      const page = builder.mock.results[0].value;
      expect(page.paginate).toHaveBeenCalledTimes(1);
      expect(page.paginate).toHaveBeenCalledWith(paginationOpts);
      expect(JSON.stringify(result)).not.toContain(paginationOpts.cursor);
    },
  );

  it.each([
    new Error("Too many concurrent requests"),
    new Error("InvalidCursor: cursor used with a different query"),
    Object.assign(new Error("unrelated"), { data: invalidCursorError().data }),
    invalidCursorError({ isConvexSystemError: "true" }),
    invalidCursorError({ paginationError: "InvalidCursorFormat" }),
    new Error("Failed to parse cursor elsewhere"),
    "Failed to parse cursor",
  ])("keeps an unrelated pagination failure visible: %s", async (failure) => {
    const api = await import("../findings");
    const mock = createMockCtx(seedTables(), "user-1", failure);
    await expect(
      api.listReportsForBackend.handler(mock.ctx, {
        ...scope,
        paginationOpts,
      }),
    ).rejects.toBe(failure);
  });

  it.each([new Error("Failed to parse cursor"), invalidCursorError()])(
    "keeps cursor failures without a supplied cursor visible: %s",
    async (failure) => {
      const api = await import("../findings");
      const mock = createMockCtx(seedTables(), "user-1", failure);
      await expect(
        api.listReportsForBackend.handler(mock.ctx, {
          ...scope,
          paginationOpts: { numItems: 1, cursor: null },
        }),
      ).rejects.toBe(failure);
    },
  );

  it("does not treat an authorization or history failure as cursor validation", async () => {
    const api = await import("../findings");
    const { validateServiceKey } = await import("../lib/utils");
    const { assertUserCanAccessChatHistory } =
      await import("../lib/suspensionGuards");
    const failure = new Error("Failed to parse cursor");
    for (const guard of [validateServiceKey, assertUserCanAccessChatHistory]) {
      jest.mocked(guard).mockImplementationOnce(() => {
        throw failure;
      });
      const mock = createMockCtx(seedTables(), "user-1", failure);
      await expect(
        api.listReportsForBackend.handler(mock.ctx, {
          ...scope,
          paginationOpts,
        }),
      ).rejects.toBe(failure);
      expect(mock.ctx.db.query).not.toHaveBeenCalled();
    }
  });

  it("does not inspect a foreign chat's findings even with a malformed cursor", async () => {
    const api = await import("../findings");
    const mock = createMockCtx(
      seedTables(),
      "user-1",
      new Error("Failed to parse cursor"),
    );
    await expect(
      api.listReportsForBackend.handler(mock.ctx, {
        ...scope,
        chatId: "chat-other",
        paginationOpts,
      }),
    ).resolves.toMatchObject({ success: false, error: "not_found" });
    expect(
      mock.ctx.db.query.mock.calls.map(([table]: [string]) => table),
    ).toEqual(["chats"]);
  });
});

describe("project finding membership and evidence basis", () => {
  it("persists explicit evidence basis and keeps legacy records unknown", async () => {
    const { createFindingForBackend, getFinding } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    const result = await (createFindingForBackend as any).handler(
      ctx,
      createArgs({
        report: report({
          evidence_status: "runtime_reproduced",
          evidence_status_reason:
            "Actual cross-account response observed in this run.",
        }),
      }),
    );
    expect(result.success).toBe(true);
    const saved = await (getFinding as any).handler(ctx, {
      findingId: result.finding_id,
    });
    expect(saved.evidence_status).toBe("runtime_reproduced");
    delete tables.findings[0].evidence_status;
    expect(
      (await (getFinding as any).handler(ctx, { findingId: result.finding_id }))
        .evidence_status,
    ).toBeUndefined();
  });
  it.each([
    { poc_script_code: "curl /invoice/new" },
    {
      description:
        "A revised finding claim changes the asserted authorization failure and requires reassessment.",
    },
  ])(
    "clears a previous runtime claim when changed evidence or claims are not reassessed: %j",
    async (changes) => {
      const { createFindingForBackend, updateFindingForBackend, getFinding } =
        await import("../findings");
      const tables = seedTables();
      const { ctx } = createMockCtx(tables);
      const created = await (createFindingForBackend as any).handler(
        ctx,
        createArgs({
          report: report({
            evidence_status: "runtime_reproduced",
            evidence_status_reason: "Actual cross-account response observed.",
          }),
        }),
      );
      const row = tables.findings[0];
      const result = await (updateFindingForBackend as any).handler(ctx, {
        serviceKey: "key",
        userId: "user-1",
        chatId: "chat-1",
        messageId: "message-1",
        toolCallId: "update-1",
        update: {
          finding_id: created.finding_id,
          expected_updated_at: row.updated_at,
          reason: "Different reproduction",
          changes,
        },
      });
      expect(result.success).toBe(true);
      const saved = await (getFinding as any).handler(ctx, {
        findingId: created.finding_id,
      });
      expect(saved.evidence_status).toBeUndefined();
      expect(saved.evidence_status_reason).toBeUndefined();
      expect(saved.correction_history.at(-1).changed_fields).toEqual(
        expect.arrayContaining(["evidence_status", "evidence_status_reason"]),
      );
    },
  );
  it("returns only the owned project's findings and hides stale membership during moves", async () => {
    const { createFindingForBackend, listFindings } =
      await import("../findings");
    const tables = seedTables();
    tables.projects = [
      { _id: "project-1", user_id: "user-1" },
      { _id: "foreign-project", user_id: "other-user" },
    ];
    tables.chats[0].project_id = "project-1";
    const { ctx, indexes } = createMockCtx(tables);
    await (createFindingForBackend as any).handler(ctx, createArgs());
    const args = {
      projectId: "project-1",
      paginationOpts: { cursor: null, numItems: 25 },
    };
    expect((await (listFindings as any).handler(ctx, args)).page).toHaveLength(
      1,
    );
    expect(indexes).toContain("by_user_project_created");
    tables.chats[0].project_id = undefined;
    expect((await (listFindings as any).handler(ctx, args)).page).toHaveLength(
      0,
    );
    expect(
      (
        await (listFindings as any).handler(ctx, {
          ...args,
          projectId: "foreign-project",
        })
      ).page,
    ).toHaveLength(0);
  });
  it("backfills existing reports from current chat membership and follows a later move", async () => {
    const {
      createFindingForBackend,
      backfillFindingProjects,
      syncChatFindingProject,
    } = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    await (createFindingForBackend as any).handler(ctx, createArgs());
    tables.chats[0].project_id = "project-1";
    await (backfillFindingProjects as any).handler(ctx, { cursor: null });
    expect(tables.findings[0].project_id).toBe("project-1");
    tables.chats[0].project_id = "project-2";
    await (syncChatFindingProject as any).handler(ctx, {
      chatId: "chat-1",
      userId: "user-1",
      cursor: null,
    });
    expect(tables.findings[0].project_id).toBe("project-2");
  });
});

describe("saved finding decisions in current summaries", () => {
  beforeEach(() => jest.clearAllMocks());

  it("projects a dismissal only to its owner's exact current summaries", async () => {
    const api = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    const saved = await (api.createFindingForBackend as any).handler(
      ctx,
      createArgs({ report: report({ title: "Sensitive data in help text" }) }),
    );
    tables.findings.push({
      _id: "findings-other",
      finding_id: "other-finding",
      user_id: "other-user",
      chat_id: "chat-other",
      title: "Private other report",
      status: "closed",
      closure_reason: "false_positive",
      closure_context: "Other user's private reason.",
    });
    await api.closeFinding.handler(ctx, {
      findingId: saved.finding_id,
      reason: "false_positive",
      context: "Synthetic public help text, not sensitive data.",
    });

    const summaries = await (api.getFindingSummaries as any).handler(ctx, {
      findingIds: [
        saved.finding_id,
        saved.finding_id,
        "other-finding",
        "missing-finding",
      ],
    });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      finding_id: saved.finding_id,
      title: "Sensitive data in help text",
      status: "closed",
      disposition: {
        kind: "dismissed",
        label: "Dismissed",
        reason: "Synthetic public help text, not sensitive data.",
      },
    });
    // Legacy absent evidence stays absent; the decision is not evidence.
    expect(summaries[0].evidence_status).toBeUndefined();
    expect(JSON.stringify(summaries)).not.toMatch(
      /Other user's private reason|poc_script_code|technical_analysis/,
    );

    const listed = await (api.listFindings as any).handler(ctx, {
      paginationOpts: { cursor: null, numItems: 25 },
    });
    expect(listed.page).toEqual([
      expect.objectContaining({
        finding_id: saved.finding_id,
        disposition: expect.objectContaining({ label: "Dismissed" }),
      }),
    ]);

    const other = createMockCtx(tables, "other-user").ctx;
    expect(
      await (api.getFindingSummaries as any).handler(other, {
        findingIds: [saved.finding_id],
      }),
    ).toEqual([]);
    const signedOut = createMockCtx(tables, "").ctx;
    expect(
      await (api.getFindingSummaries as any).handler(signedOut, {
        findingIds: [saved.finding_id],
      }),
    ).toEqual([]);
    await expect(
      (api.getFindingSummaries as any).handler(ctx, {
        findingIds: Array.from({ length: 26 }, (_, i) => `finding-${i}`),
      }),
    ).rejects.toThrow();
  });

  it("labels a material correction Corrected while it stays active and inconclusive", async () => {
    const api = await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    const saved = await (api.createFindingForBackend as any).handler(
      ctx,
      createArgs(),
    );
    const row = tables.findings[0];
    const update = (reason: string, changes: Record<string, unknown>) =>
      (api.updateFindingForBackend as any).handler(ctx, {
        serviceKey: "service-key",
        userId: "user-1",
        chatId: "chat-1",
        messageId: "update-message",
        toolCallId: "update-call",
        update: {
          finding_id: saved.finding_id,
          expected_updated_at: row.updated_at,
          reason,
          changes,
        },
      });
    expect(
      await update("Error text is a code, not a stack trace.", {
        impact: "Only a generic error code and request ID are shown.",
        evidence_status: "inconclusive",
        evidence_status_reason: "The original capture was not re-checked.",
      }),
    ).toMatchObject({ success: true });
    // A no-op update is not a newer correction.
    expect(
      await update("No change", {
        impact: "Only a generic error code and request ID are shown.",
      }),
    ).toMatchObject({ success: true });
    expect(row.correction_history.at(-1).changed_fields).toEqual([]);

    const [summary] = await (api.getFindingSummaries as any).handler(ctx, {
      findingIds: [saved.finding_id],
    });
    expect(summary).toMatchObject({
      status: "active",
      evidence_status: "inconclusive",
      disposition: {
        kind: "corrected",
        label: "Corrected",
        reason: "Error text is a code, not a stack trace.",
      },
    });
    const listed = await (api.listReportsForBackend as any).handler(ctx, {
      serviceKey: "service-key",
      userId: "user-1",
      chatId: "chat-1",
      paginationOpts: { numItems: 25, cursor: null },
    });
    expect(listed.reports[0].disposition).toMatchObject({ label: "Corrected" });
  });
});

describe("finding totals, severity sort and rank backfill", () => {
  beforeEach(() => jest.clearAllMocks());

  const finding = (id: string, overrides: Record<string, unknown> = {}) => ({
    _id: `finding-${id}`,
    finding_id: id,
    user_id: "user-1",
    chat_id: "chat-1",
    title: `Finding ${id}`,
    target: "app.example.test",
    category: "injection",
    status: "active",
    severity: "high",
    severity_rank: 3,
    cvss_score: 7.1,
    search_text: `Finding ${id}`,
    created_at: 1,
    ...overrides,
  });
  const noSeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const ids = (result: any) => result.page.map((item: any) => item.finding_id);

  it.each(["a".repeat(199), "b".repeat(198) + "😀", "c".repeat(200)])(
    "uses the same whole-character search prefix for rows and counts (%#)",
    async (prefix) => {
      const { getFindingCounts, listFindings } = await import("../findings");
      const tables = seedTables();
      tables.findings = [
        finding("match", { search_text: prefix }),
        finding("short", { search_text: prefix.slice(0, -1) }),
      ];
      const { ctx } = createMockCtx(tables, "user-1");
      const search = "  " + prefix + "😀tail";
      const result = await (listFindings as any).handler(ctx, {
        search,
        paginationOpts: { cursor: null, numItems: 25 },
      });
      expect(ids(result)).toEqual(["match"]);
      expect(
        await (getFindingCounts as any).handler(ctx, { search }),
      ).toMatchObject({ active: 1 });
    },
  );

  it("counts every matching finding for the filters, not one loaded page", async () => {
    const { getFindingCounts, listFindings } = await import("../findings");
    const tables = seedTables();
    tables.findings = [
      ...Array.from({ length: 30 }, (_, index) =>
        finding(`high-${index}`, { created_at: index + 1 }),
      ),
      finding("critical-1", { severity: "critical" }),
      finding("critical-2", { severity: "critical" }),
      finding("critical-closed", { severity: "critical", status: "closed" }),
      finding("low-idor", {
        severity: "low",
        category: "access_control",
        search_text: "Finding low-idor needle",
      }),
      // Saved before lifecycle support: read as active, like the list does.
      finding("legacy", { severity: "medium", status: undefined }),
      finding("foreign", { user_id: "other-user", severity: "critical" }),
    ];
    const { ctx } = createMockCtx(tables);
    const count = (args: Record<string, unknown> = {}) =>
      (getFindingCounts as any).handler(ctx, args);

    const firstPage = await (listFindings as any).handler(ctx, {
      paginationOpts: { cursor: null, numItems: 25 },
    });
    expect(firstPage.page).toHaveLength(25);
    expect(await count()).toEqual({
      active: 34,
      closed: 1,
      active_by_severity: { critical: 2, high: 30, medium: 1, low: 1, info: 0 },
      truncated: false,
    });
    expect(await count({ severity: "critical" })).toEqual({
      active: 2,
      closed: 1,
      active_by_severity: { ...noSeverity, critical: 2 },
      truncated: false,
    });
    expect(await count({ status: "closed" })).toEqual({
      active: 0,
      closed: 1,
      active_by_severity: noSeverity,
      truncated: false,
    });
    expect(await count({ category: "access_control" })).toMatchObject({
      active: 1,
      closed: 0,
      active_by_severity: { ...noSeverity, low: 1 },
    });
    expect(await count({ search: " needle " })).toMatchObject({
      active: 1,
      active_by_severity: { ...noSeverity, low: 1 },
    });
    expect(await count({ search: "no such finding" })).toMatchObject({
      active: 0,
      closed: 0,
    });
  });

  it("counts an owned project by stored membership without reading chats, and nothing when signed out", async () => {
    const { getFindingCounts } = await import("../findings");
    const tables = seedTables();
    tables.projects = [
      { _id: "project-1", user_id: "user-1" },
      { _id: "project-deleting", user_id: "user-1", deletion_started_at: 5 },
      { _id: "foreign-project", user_id: "other-user" },
    ];
    tables.chats[0].project_id = "project-1";
    tables.findings = [
      finding("member", { project_id: "project-1" }),
      finding("member-closed", { project_id: "project-1", status: "closed" }),
      // The chat already left the project; its row has not been synced yet,
      // so the total still includes it until the membership sync has run.
      finding("moved-away", { project_id: "project-1", chat_id: "chat-2" }),
      finding("unfiled"),
      finding("deleting", { project_id: "project-deleting" }),
    ];
    const { ctx, indexes } = createMockCtx(tables);
    const empty = {
      active: 0,
      closed: 0,
      active_by_severity: noSeverity,
      truncated: false,
    };

    expect(
      await (getFindingCounts as any).handler(ctx, { projectId: "project-1" }),
    ).toEqual({
      active: 2,
      closed: 1,
      active_by_severity: { ...noSeverity, high: 2 },
      truncated: false,
    });
    // One index range for the project, and no read per finding's chat.
    expect(indexes).toEqual(["by_user_project_created"]);
    for (const projectId of ["project-deleting", "foreign-project", "missing"])
      expect(
        await (getFindingCounts as any).handler(ctx, { projectId }),
      ).toEqual(empty);
    expect(
      await (getFindingCounts as any).handler(
        createMockCtx(tables, "").ctx,
        {},
      ),
    ).toEqual(empty);
  });

  it("stops at the row and byte bounds and reports the totals as truncated", async () => {
    const { getFindingCounts } = await import("../findings");
    const tables = seedTables();
    tables.findings = Array.from({ length: 1_000 }, (_, index) =>
      finding(`row-${index}`, { created_at: index + 1 }),
    );
    // Exactly at the bound every row was counted: the totals are exact.
    expect(
      await (getFindingCounts as any).handler(createMockCtx(tables).ctx, {}),
    ).toMatchObject({ active: 1_000, truncated: false });

    // One more row, the newest. The count keeps the newest 1,000, the rows
    // the list shows first, and leaves out the oldest.
    tables.findings[0].severity = "low";
    tables.findings.push(
      finding("newest", { severity: "critical", created_at: 5_000 }),
    );
    expect(
      await (getFindingCounts as any).handler(createMockCtx(tables).ctx, {}),
    ).toEqual({
      active: 1_000,
      closed: 0,
      active_by_severity: { ...noSeverity, critical: 1, high: 999 },
      truncated: true,
    });

    tables.findings = Array.from({ length: 3 }, (_, index) =>
      finding(`large-${index}`, { evidence: "x".repeat(4_000_000) }),
    );
    expect(
      await (getFindingCounts as any).handler(createMockCtx(tables).ctx, {}),
    ).toMatchObject({ active: 2, truncated: true });
  });

  it("sorts critical to info, newest first within a severity, across pages and filters", async () => {
    const { listFindings } = await import("../findings");
    const tables = seedTables();
    tables.projects = [{ _id: "project-1", user_id: "user-1" }];
    tables.chats[0].project_id = "project-1";
    tables.findings = [
      finding("info", { severity: "info", severity_rank: 0, created_at: 60 }),
      // Not backfilled yet: listed after every ranked finding.
      finding("unranked", {
        severity: "critical",
        severity_rank: undefined,
        created_at: 50,
      }),
      finding("high-new", { created_at: 40, category: "access_control" }),
      finding("high-old", { created_at: 30, project_id: "project-1" }),
      finding("critical-new", {
        severity: "critical",
        severity_rank: 4,
        created_at: 20,
        project_id: "project-1",
      }),
      finding("critical-closed", {
        severity: "critical",
        severity_rank: 4,
        created_at: 10,
        status: "closed",
      }),
      finding("foreign", {
        user_id: "other-user",
        severity: "critical",
        severity_rank: 4,
        created_at: 70,
      }),
    ];
    const { ctx, indexes } = createMockCtx(tables);
    const list = (args: Record<string, unknown> = {}, cursor: any = null) =>
      (listFindings as any).handler(ctx, {
        paginationOpts: { cursor, numItems: 10 },
        sort: "severity",
        ...args,
      });

    expect(ids(await list())).toEqual([
      "critical-new",
      "critical-closed",
      "high-new",
      "high-old",
      "info",
      "unranked",
    ]);
    expect(indexes).toContain("by_user_severity_rank_created");

    const first = await list({ paginationOpts: { cursor: null, numItems: 2 } });
    expect(ids(first)).toEqual(["critical-new", "critical-closed"]);
    expect(first.isDone).toBe(false);
    expect(
      ids(
        await list({
          paginationOpts: { cursor: first.continueCursor, numItems: 2 },
        }),
      ),
    ).toEqual(["high-new", "high-old"]);

    expect(ids(await list({ status: "active" }))).toEqual([
      "critical-new",
      "high-new",
      "high-old",
      "info",
      "unranked",
    ]);
    expect(
      ids(await list({ status: "active", category: "access_control" })),
    ).toEqual(["high-new"]);

    expect(ids(await list({ projectId: "project-1" }))).toEqual([
      "critical-new",
      "high-old",
    ]);
    expect(indexes).toContain("by_user_project_severity_rank_created");

    // One severity is one rank: the newest-first facet index is enough.
    indexes.length = 0;
    expect(ids(await list({ severity: "high" }))).toEqual([
      "high-new",
      "high-old",
    ]);
    expect(indexes).toContain("by_user_severity_created");
    expect(indexes).not.toContain("by_user_severity_rank_created");

    // Search keeps relevance order: the rank indexes are not read.
    tables.findings[0].search_text = "Finding info needle";
    tables.findings[4].search_text = "Finding critical-new needle";
    indexes.length = 0;
    expect(ids(await list({ search: "needle" }))).toEqual([
      "info",
      "critical-new",
    ]);
    expect(indexes.join()).not.toContain("severity_rank");

    expect(ids(await list({ sort: "newest" }))).toEqual([
      "info",
      "unranked",
      "high-new",
      "high-old",
      "critical-new",
      "critical-closed",
    ]);
  });

  it("passes a page split request through for every list order", async () => {
    const { listFindings } = await import("../findings");
    const tables = seedTables();
    tables.findings = [finding("only", { search_text: "Finding only needle" })];
    const split = { pageStatus: "SplitRequired", splitCursor: "split-here" };
    const { ctx } = createMockCtx(tables, "user-1", undefined, split);

    for (const args of [{}, { sort: "severity" }, { search: "needle" }]) {
      const result = await (listFindings as any).handler(ctx, {
        paginationOpts: { cursor: null, numItems: 25 },
        ...args,
      });
      expect(ids(result)).toEqual(["only"]);
      expect(result).toMatchObject({ ...split, isDone: true });
    }
  });

  it("writes the rank with a new finding and when a correction changes its severity", async () => {
    const { createFindingForBackend, updateFindingForBackend } =
      await import("../findings");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    const saved = await (createFindingForBackend as any).handler(
      ctx,
      createArgs(),
    );
    const row = tables.findings[0];
    expect([row.severity, row.severity_rank]).toEqual(["medium", 2]);

    const result = await (updateFindingForBackend as any).handler(ctx, {
      serviceKey: "service-key",
      userId: "user-1",
      chatId: "chat-1",
      messageId: "update-message",
      toolCallId: "update-call",
      update: {
        finding_id: saved.finding_id,
        expected_updated_at: row.updated_at,
        reason: "The same request also allows edits without an account",
        changes: {
          cvss_breakdown: {
            ...report().cvss_breakdown,
            privileges_required: "N",
            integrity: "H",
            availability: "H",
          },
        },
      },
    });
    expect(result).toMatchObject({ success: true, severity: "critical" });
    expect(row.severity_rank).toBe(4);
  });

  it("backfills missing ranks in bounded batches and writes nothing on a rerun", async () => {
    const { backfillFindingSeverityRank } = await import("../findings");
    const tables = seedTables();
    const severities = ["info", "low", "medium", "high", "critical"];
    tables.findings = [
      finding("already-ranked", { created_at: 0 }),
      // A rank that disagrees with the severity is repaired, not trusted.
      finding("wrong-rank", {
        severity: "low",
        severity_rank: 4,
        created_at: 0,
      }),
      ...Array.from({ length: 21 }, (_, index) =>
        finding(`legacy-${index}`, {
          severity: severities[index % 5],
          severity_rank: undefined,
          created_at: index + 1,
          updated_at: 100,
        }),
      ),
    ];
    const { ctx, patch } = createMockCtx(tables);
    const run = (cursor: string | null) =>
      (backfillFindingSeverityRank as any).handler(ctx, { cursor });

    await run(null);
    // 20 rows read, one of them already ranked.
    expect(patch).toHaveBeenCalledTimes(19);
    expect(tables.findings[1].severity_rank).toBe(1);
    expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(1);
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "backfillFindingSeverityRank",
      { cursor: "20" },
    );
    await run("20");
    expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledTimes(22);
    expect(
      tables.findings.map((row) => [row.severity, row.severity_rank]),
    ).toEqual([
      ["high", 3],
      ["low", 1],
      ...Array.from({ length: 21 }, (_, index) => [
        severities[index % 5],
        index % 5,
      ]),
    ]);
    // The rank is the only field written: the report version is untouched.
    expect(
      tables.findings.slice(2).every((row) => row.updated_at === 100),
    ).toBe(true);

    await run(null);
    await run("20");
    expect(patch).toHaveBeenCalledTimes(22);
  });

  it("reads chat titles from finding_sources without querying chats when projectId is unset", async () => {
    const { listFindings } = await import("../findings");
    const tables = seedTables();
    tables.findings = [
      finding("f-1", { chat_id: "chat-1", created_at: 30 }),
      finding("f-2", { chat_id: "chat-1", created_at: 20 }),
      finding("f-deleted", { chat_id: "chat-deleted", created_at: 10 }),
    ];
    tables.finding_sources = [
      {
        _id: "source-1",
        user_id: "user-1",
        chat_id: "chat-1",
        chat_title: "Synced Invoice Audit",
        finding_count: 2,
        latest_finding_at: 30,
      },
    ];
    const { ctx } = createMockCtx(tables);
    const queriedTables: string[] = [];
    const originalQuery = ctx.db.query;
    ctx.db.query = jest.fn((table: string) => {
      queriedTables.push(table);
      return originalQuery(table);
    });

    const result = await (listFindings as any).handler(ctx, {
      paginationOpts: { cursor: null, numItems: 25 },
    });

    expect(
      result.page.map((row: any) => [row.finding_id, row.chat_title]),
    ).toEqual([
      ["f-1", "Synced Invoice Audit"],
      ["f-2", "Synced Invoice Audit"],
      ["f-deleted", "Deleted chat"],
    ]);
    // Zero chats documents read (no reactive read-set fanout on unrelated chat mutations).
    expect(queriedTables).not.toContain("chats");
    // Deduplicated per unique chat_id on the page (chat-1 once + chat-deleted once).
    expect(queriedTables.filter((t) => t === "finding_sources")).toHaveLength(
      2,
    );
  });

  it("reads chat titles from finding_sources in getFinding and getFindingSummaries without subscribing to chats", async () => {
    const { getFinding, getFindingSummaries } = await import("../findings");
    const tables = seedTables();
    tables.findings = [
      finding("f-1", { chat_id: "chat-1", created_at: 30, updated_at: 30 }),
      finding("f-2", { chat_id: "chat-1", created_at: 20, updated_at: 20 }),
      finding("f-legacy", {
        chat_id: "chat-legacy",
        created_at: 15,
        updated_at: 15,
      }),
      finding("f-deleted", {
        chat_id: "chat-deleted",
        created_at: 10,
        updated_at: 10,
      }),
    ];
    tables.chats.push({
      _id: "chat-doc-legacy",
      id: "chat-legacy",
      user_id: "user-1",
      title: "Legacy Backfill Chat",
      update_time: 1,
    });
    tables.finding_sources = [
      {
        _id: "source-1",
        user_id: "user-1",
        chat_id: "chat-1",
        chat_title: "Synced Active Chat",
        finding_count: 2,
        latest_finding_at: 30,
      },
    ];
    const { ctx } = createMockCtx(tables);
    const queriedTables: string[] = [];
    const originalQuery = ctx.db.query;
    ctx.db.query = jest.fn((table: string) => {
      queriedTables.push(table);
      return originalQuery(table);
    });

    // getFinding with a finding_sources row must not touch chats at all.
    const detail = await (getFinding as any).handler(ctx, { findingId: "f-1" });
    expect(detail?.chat_title).toBe("Synced Active Chat");
    expect(queriedTables).not.toContain("chats");
    expect(queriedTables.filter((t) => t === "finding_sources")).toHaveLength(
      1,
    );

    // getFindingSummaries deduplicates chat_id and reads finding_sources once for chat-1.
    queriedTables.length = 0;
    const syncedSummaries = await (getFindingSummaries as any).handler(ctx, {
      findingIds: ["f-1", "f-2"],
    });
    expect(
      syncedSummaries.map((row: any) => [row.finding_id, row.chat_title]),
    ).toEqual([
      ["f-1", "Synced Active Chat"],
      ["f-2", "Synced Active Chat"],
    ]);
    expect(queriedTables).not.toContain("chats");
    expect(queriedTables.filter((t) => t === "finding_sources")).toHaveLength(
      1,
    );

    // Legacy row without finding_sources falls back to chats; deleted chat returns "Deleted chat".
    queriedTables.length = 0;
    const fallbackSummaries = await (getFindingSummaries as any).handler(ctx, {
      findingIds: ["f-legacy", "f-deleted"],
    });
    expect(
      fallbackSummaries.map((row: any) => [row.finding_id, row.chat_title]),
    ).toEqual([
      ["f-legacy", "Legacy Backfill Chat"],
      ["f-deleted", "Deleted chat"],
    ]);
  });
});

describe("getEarlierChatMatchForBackend", () => {
  const saved = (id: string, overrides: Row = {}): Row => ({
    _id: id,
    finding_id: id,
    user_id: "user-1",
    chat_id: "chat-2",
    target: "https://app.example.test",
    cwe: "CWE-639",
    created_at: 1,
    ...overrides,
  });
  const match = async (findings: Row[], pageExtras = {}) => {
    const { getEarlierChatMatchForBackend } = await import("../findings");
    const { ctx } = createMockCtx(
      { ...seedTables(), findings },
      "user-1",
      undefined,
      pageExtras,
    );
    return (getEarlierChatMatchForBackend as any).handler(ctx, {
      serviceKey: "service-key",
      userId: "user-1",
      chatId: "chat-1",
      target: "app.example.test/invoices",
      cwe: "CWE-639",
    });
  };

  it("matches only this user's findings in other chats", async () => {
    await expect(match([saved("other-chat")])).resolves.toBe("same_weakness");
    await expect(
      match([
        saved("this-chat", { chat_id: "chat-1" }),
        saved("other-user", { user_id: "other-user" }),
      ]),
    ).resolves.toBe("none");
  });

  it("does not claim there is no match when the read stopped early", async () => {
    await expect(
      match([saved("elsewhere", { target: "other.test" })], { isDone: false }),
    ).resolves.toBe("unknown");
  });
});

describe("project finding occurrences", () => {
  const projectArgs = (overrides: Record<string, unknown> = {}) =>
    createArgs({ projectFindings: true, ...overrides });
  const seedProjectTables = (): Tables => {
    const tables = seedTables();
    tables.projects = [
      { _id: "proj-1", user_id: "user-1", name: "Billing App" },
      { _id: "proj-2", user_id: "user-1", name: "Admin Portal" },
    ];
    tables.chats[0].project_id = "proj-1";
    tables.chats[1].project_id = "proj-1";
    tables.chats.push({
      _id: "chat-doc-3",
      id: "chat-3",
      user_id: "user-1",
      title: "Third scan",
      project_id: "proj-1",
      update_time: 3,
    });
    tables.messages.push({
      _id: "message-doc-2",
      id: "message-2",
      chat_id: "chat-2",
      user_id: "user-1",
      role: "assistant",
      parts: [
        { type: "text", text: "Reconfirmed." },
        {
          type: "tool-create_vulnerability_report",
          toolCallId: "tool-2",
          state: "output-available",
          output: { success: true, occurrence_recorded: true },
        },
      ],
      update_time: 2,
    });
    return tables;
  };

  it("collapses strict cross-chat project rescans into occurrences without changing updated_at, text, severity, or closed status", async () => {
    const { createFindingForBackend, closeFinding } =
      await import("../findings");
    const tables = seedProjectTables();
    const { ctx } = createMockCtx(tables);

    const first = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-1",
        messageId: "message-1",
        toolCallId: "tool-1",
      }),
    );
    expect(first).toMatchObject({ success: true });
    expect(tables.findings).toHaveLength(1);
    expect(tables.finding_occurrences).toHaveLength(1);

    // Close the canonical finding before the second scan runs.
    await (closeFinding as any).handler(ctx, {
      findingId: first.finding_id,
      reason: "wont_fix",
      context: "Accepted risk in billing v1.",
    });
    const beforeRescan = { ...tables.findings[0] };

    const second = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
      }),
    );
    expect(second).toMatchObject({
      success: true,
      occurrence_recorded: true,
      finding_id: first.finding_id,
      seen_count: 2,
    });
    expect(tables.findings).toHaveLength(1);
    expect(tables.finding_occurrences).toHaveLength(2);
    // Canonical status, updated_at, title, severity and closure details are untouched.
    expect(tables.findings[0].status).toBe("closed");
    expect(tables.findings[0].closure_reason).toBe("wont_fix");
    expect(tables.findings[0].updated_at).toBe(beforeRescan.updated_at);
    expect(tables.findings[0].title).toBe(beforeRescan.title);
    expect(tables.findings[0].severity).toBe(beforeRescan.severity);
    expect(tables.findings[0].seen_count).toBe(2);
    expect(tables.findings[0].first_seen_at).toBe(beforeRescan.first_seen_at);
    expect(tables.findings[0].last_seen_at).toBeGreaterThanOrEqual(
      beforeRescan.created_at,
    );

    // A second report in the same scan (chat-2) is still rejected as a duplicate and does not inflate seen_count.
    const sameChatRepeat = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2-dup",
      }),
    );
    expect(sameChatRepeat).toMatchObject({
      success: false,
      error: "duplicate",
      duplicate_of: first.finding_id,
    });
    expect(tables.findings[0].seen_count).toBe(2);
    expect(tables.finding_occurrences).toHaveLength(2);
  });

  it("keeps a project's chats separate while the rollout is off", async () => {
    const {
      createFindingForBackend,
      getFindingDedupeContextForBackend,
      getReportForBackend,
      listReportsForBackend,
      updateFindingForBackend,
    } = (await import("../findings")) as any;
    const tables = seedProjectTables();
    const { ctx } = createMockCtx(tables);

    const first = await createFindingForBackend.handler(ctx, createArgs());
    const read = { serviceKey: "service-key", userId: "user-1" };
    await expect(
      getFindingDedupeContextForBackend.handler(ctx, {
        ...read,
        chatId: "chat-2",
        dedupeKey: tables.findings[0].dedupe_key,
        report: report(),
      }),
    ).resolves.toEqual({ exact_duplicate_id: null, candidates: [] });
    await expect(
      getReportForBackend.handler(ctx, {
        ...read,
        chatId: "chat-2",
        findingId: first.finding_id,
      }),
    ).resolves.toMatchObject({ success: false, error: "not_found" });
    await expect(
      updateFindingForBackend.handler(ctx, {
        ...read,
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "update-x",
        update: {
          finding_id: first.finding_id,
          expected_updated_at: tables.findings[0].updated_at,
          reason: "Cross-chat edit",
          changes: { impact: "Changed from chat-2" },
        },
      }),
    ).resolves.toMatchObject({ success: false, error: "not_found" });

    const second = await createFindingForBackend.handler(
      ctx,
      createArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
      }),
    );
    expect(second).toMatchObject({ success: true });
    expect(second.finding_id).not.toBe(first.finding_id);
    expect(tables.findings.map((row) => row.seen_count)).toEqual([1, 1]);
    const listed = await listReportsForBackend.handler(ctx, {
      ...read,
      chatId: "chat-2",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(listed.reports.map((row: any) => row.finding_id)).toEqual([
      second.finding_id,
    ]);
  });

  it("collapses onto a finding saved while the rollout was off", async () => {
    const { createFindingForBackend } = (await import("../findings")) as any;
    const tables = seedProjectTables();
    const { ctx } = createMockCtx(tables);
    const before = await createFindingForBackend.handler(ctx, createArgs());

    const after = await createFindingForBackend.handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
      }),
    );

    expect(after).toMatchObject({
      occurrence_recorded: true,
      finding_id: before.finding_id,
      seen_count: 2,
    });
    expect(
      tables.finding_occurrences.map((row) => [row.chat_id, row.message_id]),
    ).toEqual([
      ["chat-1", "message-1"],
      ["chat-2", "message-2"],
    ]);
  });

  it("collapses semantic cross-chat project matches and retains edited finding identity via dedupe aliases", async () => {
    const {
      createFindingForBackend,
      getFindingDedupeContextForBackend,
      updateFindingForBackend,
    } = await import("../findings");
    const tables = seedProjectTables();
    const { ctx } = createMockCtx(tables);

    const first = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-1",
        messageId: "message-1",
        toolCallId: "tool-1",
      }),
    );
    const originalTitle = tables.findings[0].title;
    const originalUpdatedAt = tables.findings[0].updated_at;

    // Rename the canonical finding in chat-1, changing its dedupe_key and search_text.
    const updated = await (updateFindingForBackend as any).handler(ctx, {
      serviceKey: "service-key",
      projectFindings: true,
      userId: "user-1",
      chatId: "chat-1",
      messageId: "message-1",
      toolCallId: "update-1",
      update: {
        finding_id: first.finding_id,
        expected_updated_at: originalUpdatedAt,
        reason: "Clarify title",
        changes: {
          title: "Unrelated renamed security defect",
          endpoint: "/v2/renamed-path",
          cwe: "CWE-862",
        },
      },
    });
    expect(updated).toMatchObject({ success: true });
    expect(tables.finding_dedupe_aliases).toHaveLength(1);

    // Push the edited finding out of the 25-row recent window and scrub its
    // search_text so neither recentDedupeFindings nor relevantDedupeFindings
    // can supply it; only finding_dedupe_aliases resolves it.
    tables.findings[0].created_at = 1;
    tables.findings[0].search_text = "completely disjoint search payload";
    for (let i = 0; i < 26; i++) {
      tables.findings.push({
        ...tables.findings[0],
        _id: `filler-${i}`,
        finding_id: `filler-${i}`,
        title: `Filler issue ${i}`,
        dedupe_key: `filler-key-${i}`,
        search_text: `filler issue ${i}`,
        created_at: 1000 + i,
        updated_at: 1000 + i,
      });
    }

    // Even when a later scan uses the original title (old dedupe_key), dedupe context surfaces the edited canonical finding via its alias.
    const rescanReport = report({
      title: originalTitle,
      description: "Reproduced again in weekly scan with different phrasing.",
    });
    const dedupeCtx = await (getFindingDedupeContextForBackend as any).handler(
      ctx,
      {
        serviceKey: "service-key",
        projectFindings: true,
        userId: "user-1",
        chatId: "chat-2",
        dedupeKey: tables.finding_dedupe_aliases[0].dedupe_key,
        report: rescanReport,
      },
    );
    expect(dedupeCtx.candidates.map((c: any) => c.finding_id)).toContain(
      first.finding_id,
    );

    const editedUpdatedAt = tables.findings[0].updated_at;
    const second = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
        report: rescanReport,
        comparisonSnapshot: dedupeCtx.candidates.map((c: any) => ({
          finding_id: c.finding_id,
          updated_at: c.updated_at,
        })),
        semanticDuplicateId: first.finding_id,
      }),
    );
    expect(second).toMatchObject({
      success: true,
      occurrence_recorded: true,
      finding_id: first.finding_id,
      title: "Unrelated renamed security defect",
      seen_count: 2,
    });
    // Edited report text and updated_at are preserved; no extra finding row was created.
    expect(tables.findings).toHaveLength(27);
    expect(tables.findings[0].title).toBe("Unrelated renamed security defect");
    expect(tables.findings[0].updated_at).toBe(editedUpdatedAt);
  });

  it("keeps non-project chats isolated across separate chats", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedTables(); // chats have no project_id
    const { ctx } = createMockCtx(tables);

    const first = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({ chatId: "chat-1" }),
    );
    const second = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
      }),
    );
    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(second.occurrence_recorded).toBeUndefined();
    expect(second.finding_id).not.toBe(first.finding_id);
    expect(tables.findings).toHaveLength(2);
  });

  it("backfills origin occurrence when collapsing onto a legacy project finding", async () => {
    const { createFindingForBackend } = await import("../findings");
    const tables = seedProjectTables();
    const { ctx } = createMockCtx(tables);
    const { createFindingDedupeKey } =
      await import("../../lib/findings/validation");
    const baseReport = report();
    tables.findings.push({
      _id: "finding-doc-legacy",
      finding_id: "legacy-1",
      user_id: "user-1",
      chat_id: "chat-1",
      project_id: "proj-1",
      message_id: "message-1",
      tool_call_id: "tool-1",
      ...baseReport,
      method: "GET",
      cvss_score: 6.5,
      cvss_vector: "CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N",
      severity: "medium",
      severity_rank: 2,
      category: "access_control",
      status: "active",
      dedupe_key: createFindingDedupeKey(baseReport as any),
      search_text: "invoice",
      created_at: 500,
      updated_at: 500,
    });

    const res = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
        report: baseReport,
      }),
    );
    expect(res).toMatchObject({
      success: true,
      occurrence_recorded: true,
      finding_id: "legacy-1",
      seen_count: 2,
      first_seen_at: 500,
    });
    expect(tables.finding_occurrences).toHaveLength(2);
    expect(tables.finding_occurrences.map((o) => o.chat_id)).toEqual([
      "chat-1",
      "chat-2",
    ]);
  });

  it("grants read-only project access to listReportsForBackend and getReportForBackend while blocking cross-chat updates", async () => {
    const {
      createFindingForBackend,
      listReportsForBackend,
      getReportForBackend,
      updateFindingForBackend,
    } = await import("../findings");
    const tables = seedProjectTables();
    const { ctx } = createMockCtx(tables);

    const created = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({ chatId: "chat-1" }),
    );
    const listed = await (listReportsForBackend as any).handler(ctx, {
      serviceKey: "service-key",
      projectFindings: true,
      userId: "user-1",
      chatId: "chat-2",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(listed.success).toBe(true);
    expect(listed.reports.map((r: any) => r.finding_id)).toEqual([
      created.finding_id,
    ]);
    expect(listed.reports[0].chat_title).toBe("Invoice test");

    const fetched = await (getReportForBackend as any).handler(ctx, {
      serviceKey: "service-key",
      projectFindings: true,
      userId: "user-1",
      chatId: "chat-2",
      findingId: created.finding_id,
    });
    expect(fetched.success).toBe(true);
    expect(fetched.report.chat_id).toBe("chat-1");

    const rejected = await (updateFindingForBackend as any).handler(ctx, {
      serviceKey: "service-key",
      projectFindings: true,
      userId: "user-1",
      chatId: "chat-2",
      messageId: "message-2",
      toolCallId: "update-x",
      update: {
        finding_id: created.finding_id,
        expected_updated_at: fetched.report.updated_at,
        reason: "Cross-chat edit",
        changes: { impact: "Changed from chat-2" },
      },
    });
    expect(rejected).toMatchObject({
      success: false,
      error: "validation",
      message: expect.stringContaining("read-only"),
    });
  });

  it("lists occurrences with live renamed chat titles and synthesizes origin for legacy findings", async () => {
    const { createFindingForBackend, listFindingOccurrences } =
      await import("../findings");
    const tables = seedProjectTables();
    const { ctx } = createMockCtx(tables);

    const first = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({ chatId: "chat-1" }),
    );
    // Ensure distinct seen_at timestamps.
    tables.finding_occurrences[0].seen_at = 1_000;
    await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
      }),
    );
    tables.finding_occurrences[1].seen_at = 2_000;
    // Rename chat-2 after recording.
    tables.chats[1].title = "Renamed Weekly Scan";

    const occurrences = await (listFindingOccurrences as any).handler(ctx, {
      findingId: first.finding_id,
    });
    expect(occurrences).toHaveLength(2);
    expect(occurrences[0]).toMatchObject({
      chat_id: "chat-2",
      chat_title: "Renamed Weekly Scan",
      chat_deleted: false,
      seen_at: 2_000,
    });
    expect(occurrences[1]).toMatchObject({
      chat_id: "chat-1",
      chat_title: "Invoice test",
      chat_deleted: false,
      seen_at: 1_000,
    });

    // Legacy finding without occurrence rows synthesizes its origin.
    tables.finding_occurrences = [];
    const fallback = await (listFindingOccurrences as any).handler(ctx, {
      findingId: first.finding_id,
    });
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toMatchObject({
      occurrence_id: `origin:${first.finding_id}`,
      chat_id: "chat-1",
      chat_title: "Invoice test",
      chat_deleted: false,
    });
  });

  it("deletes occurrences, aliases, and scrubs all occurrence messages when deleting a finding", async () => {
    const {
      createFindingForBackend,
      deleteFinding,
      deleteOccurrencesForFinding,
    } = await import("../findings");
    const tables = seedProjectTables();
    const { ctx } = createMockCtx(tables);

    const first = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-1",
        messageId: "message-1",
        toolCallId: "tool-1",
      }),
    );
    await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
      }),
    );
    tables.finding_dedupe_aliases.push({
      _id: "alias-1",
      user_id: "user-1",
      project_id: "proj-1",
      dedupe_key: "old-key",
      finding_id: first.finding_id,
      created_at: 1,
    });

    const del = await (deleteFinding as any).handler(ctx, {
      findingId: first.finding_id,
    });
    expect(del).toEqual({ deleted: true });
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "deleteOccurrencesForFinding",
      { findingId: first.finding_id, userId: "user-1" },
    );

    await (deleteOccurrencesForFinding as any).handler(ctx, {
      findingId: first.finding_id,
      userId: "user-1",
    });
    expect(tables.finding_occurrences).toHaveLength(0);
    expect(tables.finding_dedupe_aliases).toHaveLength(0);
    expect(
      tables.messages[1].parts.some((p: any) => p.toolCallId === "tool-2"),
    ).toBe(false);
  });

  it("keeps canonical finding in old project when moving origin chat if other occurrences remain, and moves single-occurrence findings with their chat", async () => {
    const {
      createFindingForBackend,
      syncChatFindingProject,
      reattachFindingChildChats,
    } = await import("../findings");
    const tables = seedProjectTables();
    tables.finding_bounty_reports = [];
    tables.finding_variant_hunts = [];
    tables.finding_agent_retest_runs = [];
    tables.finding_independent_checks = [];
    const { ctx } = createMockCtx(tables);

    // Multi-occurrence finding in chat-1 and chat-2 (proj-1).
    const multi = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-1",
        messageId: "message-1",
        toolCallId: "tool-1",
      }),
    );
    await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
      }),
    );
    tables.finding_bounty_reports.push({
      _id: "bounty-1",
      finding_id: multi.finding_id,
      user_id: "user-1",
      chat_id: "chat-1",
      version: 1,
    });

    // Single-occurrence finding only in chat-1.
    const solo = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-1",
        messageId: "message-1",
        toolCallId: "tool-solo",
        report: report({
          title: "Unauthenticated metrics leak",
          endpoint: "/metrics",
          cwe: "CWE-200",
        }),
      }),
    );

    // Move chat-1 from proj-1 to proj-2.
    tables.chats[0].project_id = "proj-2";
    await (syncChatFindingProject as any).handler(ctx, {
      chatId: "chat-1",
      userId: "user-1",
      cursor: null,
    });

    const multiRow = tables.findings.find(
      (f) => f.finding_id === multi.finding_id,
    )!;
    const soloRow = tables.findings.find(
      (f) => f.finding_id === solo.finding_id,
    )!;
    // Multi-occurrence stays in proj-1, reattached to chat-2.
    expect(multiRow.project_id).toBe("proj-1");
    expect(multiRow.chat_id).toBe("chat-2");
    expect(multiRow.seen_count).toBe(1);
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "reattachFindingChildChats",
      {
        findingId: multi.finding_id,
        userId: "user-1",
        fromChatId: "chat-1",
        toChatId: "chat-2",
      },
    );
    await (reattachFindingChildChats as any).handler(ctx, {
      findingId: multi.finding_id,
      userId: "user-1",
      fromChatId: "chat-1",
      toChatId: "chat-2",
    });
    expect(tables.finding_bounty_reports[0].chat_id).toBe("chat-2");

    // Single-occurrence moved to proj-2 with chat-1.
    expect(soloRow.project_id).toBe("proj-2");
    expect(soloRow.chat_id).toBe("chat-1");
  });

  it("reattaches canonical finding and preserves bounty reports when deleting its origin chat", async () => {
    const { createFindingForBackend, deleteFindingOccurrencesForChatBatch } =
      await import("../findings");
    const { deleteFindingBountyReportsForChatBatch } =
      await import("../findingBountyReports");
    const tables = seedProjectTables();
    tables.finding_bounty_reports = [];
    const { ctx } = createMockCtx(tables);

    const created = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-1",
        messageId: "message-1",
        toolCallId: "tool-1",
      }),
    );
    tables.finding_occurrences[0].seen_at = 1_000;
    await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
      }),
    );
    tables.finding_occurrences[1].seen_at = 2_000;
    const originalUpdatedAt = tables.findings[0].updated_at;
    tables.finding_bounty_reports.push({
      _id: "bounty-1",
      finding_id: created.finding_id,
      user_id: "user-1",
      chat_id: "chat-1",
      version: 1,
    });

    // Begin deleting origin chat-1.
    tables.chats[0].deletion_started_at = 3_000;
    const removedAny = await deleteFindingOccurrencesForChatBatch(
      ctx,
      tables.chats[0] as any,
    );
    expect(removedAny).toBe(true);
    // Canonical finding survives and reattaches to chat-2 without touching updated_at.
    expect(tables.findings[0].chat_id).toBe("chat-2");
    expect(tables.findings[0].message_id).toBe("message-2");
    expect(tables.findings[0].seen_count).toBe(1);
    expect(tables.findings[0].updated_at).toBe(originalUpdatedAt);
    expect(tables.finding_sources.some((s) => s.chat_id === "chat-2")).toBe(
      true,
    );

    // Next batch runs deleteFindingBountyReportsForChatBatch for chat-1:
    // the bounty report moves to chat-2 instead of being deleted.
    await deleteFindingBountyReportsForChatBatch(ctx, "user-1", "chat-1");
    expect(tables.finding_bounty_reports).toHaveLength(1);
    expect(tables.finding_bounty_reports[0].chat_id).toBe("chat-2");

    // When chat-2 (the last remaining scan) is later deleted, the finding stays on chat-2
    // so chat deletion deletes both the bounty report and the finding.
    tables.chats[1].deletion_started_at = 4_000;
    await deleteFindingOccurrencesForChatBatch(ctx, tables.chats[1] as any);
    expect(tables.findings[0].chat_id).toBe("chat-2");
    await deleteFindingBountyReportsForChatBatch(ctx, "user-1", "chat-2");
    expect(tables.finding_bounty_reports).toHaveLength(0);
  });

  it("offers an older project finding to the comparison when 25 newer ones exist and the title changed", async () => {
    const { createFindingForBackend, getFindingDedupeContextForBackend } =
      await import("../findings");
    const tables = seedProjectTables();
    const { ctx } = createMockCtx(tables);
    const old = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs(),
    );
    const base = tables.findings[0];
    base.created_at = 1;
    // The fake search matches a whole phrase; Convex matches any of its terms.
    base.search_text =
      "idor exposes invoices of other tenants api invoices id cwe 639";
    for (let i = 0; i < 25; i++)
      tables.findings.push({
        ...base,
        _id: `newer-${i}`,
        finding_id: `newer-${i}`,
        title: `Unrelated ${i}`,
        dedupe_key: `unrelated-${i}`,
        search_text: `Unrelated ${i}`,
        created_at: 100 + i,
      });

    const context = await (getFindingDedupeContextForBackend as any).handler(
      ctx,
      {
        serviceKey: "service-key",
        projectFindings: true,
        userId: "user-1",
        chatId: "chat-2",
        dedupeKey: "unused",
        report: report({ title: "IDOR exposes invoices of other tenants" }),
      },
    );
    expect(context.exact_duplicate_id).toBeNull();
    expect(context.candidates.map((c: any) => c.finding_id)).toContain(
      old.finding_id,
    );
  });

  it("keeps chat deletion reads flat however many scans saw the finding", async () => {
    const { createFindingForBackend, deleteFindingOccurrencesForChatBatch } =
      await import("../findings");
    const readsWith = async (scans: number) => {
      const tables = seedProjectTables();
      const { ctx } = createMockCtx(tables);
      const created = await (createFindingForBackend as any).handler(
        ctx,
        projectArgs(),
      );
      tables.finding_occurrences[0].seen_at = 1;
      for (let i = 0; i < scans; i++) {
        tables.chats.push({
          _id: `scan-doc-${i}`,
          id: `scan-${i}`,
          user_id: "user-1",
          title: `Scan ${i}`,
          project_id: "proj-1",
        });
        tables.finding_occurrences.push({
          _id: `scan-occurrence-${i}`,
          finding_id: created.finding_id,
          user_id: "user-1",
          project_id: "proj-1",
          chat_id: `scan-${i}`,
          chat_title: `Scan ${i}`,
          message_id: `scan-message-${i}`,
          tool_call_id: `scan-tool-${i}`,
          seen_at: 10 + i,
        });
      }
      tables.findings[0].seen_count = scans + 1;
      tables.chats[0].deletion_started_at = 5;
      ctx.db.query.mockClear();
      await deleteFindingOccurrencesForChatBatch(ctx, tables.chats[0] as any);
      expect(tables.findings[0]).toMatchObject({
        chat_id: "scan-0",
        message_id: "scan-message-0",
        first_seen_at: 10,
        last_seen_at: 9 + scans,
        seen_count: scans,
      });
      return ctx.db.query.mock.calls.length;
    };
    expect(await readsWith(200)).toBe(await readsWith(2));
  });

  it("reattaches every child row of a moved finding, not only the first batch", async () => {
    const { reattachFindingChildChats } = await import("../findings");
    const tables = seedProjectTables();
    tables.findings.push({
      _id: "finding-doc",
      finding_id: "finding-1",
      user_id: "user-1",
      chat_id: "chat-2",
    });
    const rows = (prefix: string) =>
      Array.from({ length: 25 }, (_, i) => ({
        _id: `${prefix}-${i}`,
        finding_id: "finding-1",
        user_id: "user-1",
        chat_id: "chat-1",
      }));
    tables.finding_bounty_reports = rows("bounty");
    tables.finding_variant_hunts = rows("hunt");
    tables.finding_agent_retest_runs = rows("retest");
    tables.finding_independent_checks = rows("check");
    const { ctx } = createMockCtx(tables);
    const pending: any[] = [
      {
        findingId: "finding-1",
        userId: "user-1",
        fromChatId: "chat-1",
        toChatId: "chat-2",
      },
    ];
    ctx.scheduler.runAfter.mockImplementation(
      async (_delay: number, name: string, args: any) => {
        if (name === "reattachFindingChildChats") pending.push(args);
      },
    );
    for (let i = 0; pending.length > 0 && i < 50; i++)
      await (reattachFindingChildChats as any).handler(ctx, pending.shift());
    expect(pending).toHaveLength(0);
    for (const table of [
      "finding_bounty_reports",
      "finding_variant_hunts",
      "finding_agent_retest_runs",
      "finding_independent_checks",
    ])
      expect(tables[table].filter((r) => r.chat_id !== "chat-2")).toEqual([]);
  });

  it("keeps a finding in the old project when another scan sees it between pages of a chat move", async () => {
    const {
      createFindingForBackend,
      getReportForBackend,
      syncChatFindingProject,
    } = await import("../findings");
    const tables = seedProjectTables();
    const { ctx } = createMockCtx(tables);
    // Saved with the flag off, so it has no occurrence rows yet.
    const saved = await (createFindingForBackend as any).handler(
      ctx,
      createArgs(),
    );
    expect(tables.finding_occurrences).toHaveLength(0);
    // Twenty more fill the first page, leaving the saved one for the second.
    tables.findings.unshift(
      ...Array.from({ length: 20 }, (_, i) => ({
        ...tables.findings[0],
        _id: `older-${i}`,
        finding_id: `older-${i}`,
        title: `Unrelated ${i}`,
        endpoint: `/unrelated/${i}`,
        dedupe_key: `unrelated-${i}`,
        search_text: `Unrelated ${i}`,
      })),
    );

    tables.chats[0].project_id = "proj-2";
    await (syncChatFindingProject as any).handler(ctx, {
      chatId: "chat-1",
      userId: "user-1",
      cursor: null,
    });
    const [, , continuation] = ctx.scheduler.runAfter.mock.calls.find(
      ([, name]: [number, string]) => name === "syncChatFindingProject",
    );
    expect(continuation.cursor).not.toBeNull();

    const rescan = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
      }),
    );
    expect(rescan).toMatchObject({
      occurrence_recorded: true,
      finding_id: saved.finding_id,
    });
    await (syncChatFindingProject as any).handler(ctx, continuation);

    const finding = tables.findings.find(
      (row) => row.finding_id === saved.finding_id,
    )!;
    expect(finding).toMatchObject({
      project_id: "proj-1",
      chat_id: "chat-2",
      seen_count: 1,
    });
    expect(
      tables.finding_occurrences
        .filter((row) => row.finding_id === saved.finding_id)
        .map((row) => [row.chat_id, row.project_id]),
    ).toEqual([["chat-2", "proj-1"]]);
    expect(
      await (getReportForBackend as any).handler(ctx, {
        serviceKey: "service-key",
        projectFindings: true,
        userId: "user-1",
        chatId: "chat-2",
        findingId: saved.finding_id,
      }),
    ).toMatchObject({ success: true });
    // Findings no other scan saw still follow their chat.
    expect(
      tables.findings.filter((row) => row.project_id === "proj-2"),
    ).toHaveLength(20);
  });

  it.each([
    ["origin first", ["chat-1", "chat-2"]],
    ["rescan first", ["chat-2", "chat-1"]],
  ])(
    "keeps a finding in its origin chat with its history when its project is deleted (%s)",
    async (_name, order) => {
      const { createFindingForBackend, syncChatFindingProject } =
        await import("../findings");
      const tables = seedProjectTables();
      const { ctx } = createMockCtx(tables);
      await (createFindingForBackend as any).handler(ctx, projectArgs());
      await (createFindingForBackend as any).handler(
        ctx,
        projectArgs({
          chatId: "chat-2",
          messageId: "message-2",
          toolCallId: "tool-2",
        }),
      );
      tables.projects[0].deletion_started_at = 1;
      for (const chatId of order) {
        tables.chats.find((c) => c.id === chatId)!.project_id = undefined;
        await (syncChatFindingProject as any).handler(ctx, {
          chatId,
          userId: "user-1",
          cursor: null,
        });
      }
      expect(tables.findings[0]).toMatchObject({
        chat_id: "chat-1",
        project_id: undefined,
        seen_count: 2,
      });
      expect(tables.finding_occurrences).toHaveLength(2);
      expect(tables.finding_occurrences.every((o) => !o.project_id)).toBe(true);
    },
  );

  it("reconciles project_id and dedupe aliases when ownership transfers to a chat outside the current project", async () => {
    const {
      createFindingForBackend,
      syncChatFindingProject,
      deleteFindingOccurrencesForChatBatch,
    } = await import("../findings");
    const tables = seedProjectTables();
    const { ctx } = createMockCtx(tables);

    // 1. Create finding in A/proj-1 and record occurrence in B/proj-1.
    const created = await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({ chatId: "chat-1" }),
    );
    await (createFindingForBackend as any).handler(
      ctx,
      projectArgs({
        chatId: "chat-2",
        messageId: "message-2",
        toolCallId: "tool-2",
      }),
    );

    // 2. Delete proj-1: both chats detach and keep their occurrences without project_id.
    tables.projects[0].deletion_started_at = 1;
    for (const chatId of ["chat-1", "chat-2"]) {
      tables.chats.find((c) => c.id === chatId)!.project_id = undefined;
      await (syncChatFindingProject as any).handler(ctx, {
        chatId,
        userId: "user-1",
        cursor: null,
      });
    }

    // 3. Move chat-1 into proj-2 (finding moves to proj-2, chat-2 remains standalone) and add an alias under proj-2.
    tables.chats[0].project_id = "proj-2";
    await (syncChatFindingProject as any).handler(ctx, {
      chatId: "chat-1",
      userId: "user-1",
      cursor: null,
    });
    tables.finding_dedupe_aliases.push({
      _id: "alias-proj2",
      user_id: "user-1",
      project_id: "proj-2",
      dedupe_key: "old-proj2-key",
      finding_id: created.finding_id,
      created_at: 10,
    });
    expect(tables.findings[0].project_id).toBe("proj-2");

    // 4. Delete chat-1: ownership transfers to standalone chat-2; project_id and proj-2 aliases must reconcile.
    tables.chats[0].deletion_started_at = 20;
    await deleteFindingOccurrencesForChatBatch(ctx, tables.chats[0] as any);
    expect(tables.findings[0]).toMatchObject({
      chat_id: "chat-2",
      project_id: undefined,
      seen_count: 1,
    });
    expect(tables.finding_dedupe_aliases).toHaveLength(0);
  });

  it("reattaches child rows to the current canonical owner even after chained A -> B -> C transfers and preserves source_chat_id", async () => {
    const { reattachFindingChildChats } = await import("../findings");
    const tables = seedProjectTables();
    tables.findings.push({
      _id: "finding-doc-chain",
      finding_id: "finding-chain",
      user_id: "user-1",
      chat_id: "chat-3", // Already moved from chat-1 -> chat-2 -> chat-3 before A->B job ran.
      created_at: 1,
      updated_at: 1,
    });
    tables.finding_bounty_reports = [
      {
        _id: "bounty-a",
        finding_id: "finding-chain",
        user_id: "user-1",
        chat_id: "chat-1",
      },
    ];
    tables.finding_variant_hunts = [
      {
        _id: "hunt-a",
        finding_id: "finding-chain",
        user_id: "user-1",
        chat_id: "chat-1",
        status: "running",
      },
    ];
    tables.finding_agent_retest_runs = [
      {
        _id: "retest-a",
        finding_id: "finding-chain",
        user_id: "user-1",
        chat_id: "chat-1",
        status: "running",
      },
    ];
    // A running check settles by itself, so moving it must not end it.
    tables.finding_independent_checks = [
      {
        _id: "check-a",
        finding_id: "finding-chain",
        user_id: "user-1",
        chat_id: "chat-1",
        status: "checking",
      },
    ];
    const { ctx } = createMockCtx(tables);
    const pending: any[] = [
      {
        findingId: "finding-chain",
        userId: "user-1",
        fromChatId: "chat-1",
        toChatId: "chat-2",
      },
    ];
    ctx.scheduler.runAfter.mockImplementation(
      async (_delay: number, name: string, args: any) => {
        if (name === "reattachFindingChildChats") pending.push(args);
      },
    );
    for (let i = 0; pending.length > 0 && i < 20; i++) {
      await (reattachFindingChildChats as any).handler(ctx, pending.shift());
    }
    expect(tables.finding_bounty_reports[0].chat_id).toBe("chat-3");
    expect(tables.finding_independent_checks[0]).toMatchObject({
      chat_id: "chat-3",
      status: "checking",
    });
    expect(tables.finding_variant_hunts[0]).toMatchObject({
      chat_id: "chat-3",
      source_chat_id: "chat-1",
      status: "finished",
      interrupted: true,
    });
    expect(typeof tables.finding_variant_hunts[0].finished_at).toBe("number");
    expect(tables.finding_agent_retest_runs[0]).toMatchObject({
      chat_id: "chat-3",
      source_chat_id: "chat-1",
      status: "finished",
      interrupted: true,
      outcome: "inconclusive",
    });
    expect(typeof tables.finding_agent_retest_runs[0].finished_at).toBe(
      "number",
    );
  });
});
