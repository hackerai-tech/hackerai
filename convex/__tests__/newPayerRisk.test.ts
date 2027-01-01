import { describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  query: jest.fn((config) => config),
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
jest.mock("convex/values", () => ({
  getDocumentSize:
    jest.requireActual<typeof import("convex/values")>("convex/values")
      .getDocumentSize,
  v: new Proxy({}, { get: () => jest.fn(() => "validator") }),
}));

type Row = { _id: string; _creationTime: number; [key: string]: unknown };

const HOUR = 60 * 60 * 1000;
const PAID_AT = 1_000 * HOUR;

/** Index range reads over in-memory rows, enough for this module's queries. */
function createCtx(tables: Record<string, Row[]>) {
  return {
    db: {
      query: (table: string) => ({
        withIndex: (
          _index: string,
          build: (q: Record<string, unknown>) => unknown,
        ) => {
          const checks: Array<(row: Row) => boolean> = [];
          const q: Record<string, unknown> = {
            eq: (field: string, value: unknown) => {
              checks.push((row) => row[field] === value);
              return q;
            },
            gte: (field: string, value: number) => {
              checks.push((row) => (row[field] as number) >= value);
              return q;
            },
            lt: (field: string, value: number) => {
              checks.push((row) => (row[field] as number) < value);
              return q;
            },
          };
          build(q);
          const rows = () =>
            (tables[table] ?? [])
              .filter((row) => checks.every((check) => check(row)))
              .sort((a, b) => a._creationTime - b._creationTime);
          return {
            unique: async () => rows()[0] ?? null,
            first: async () => rows()[0] ?? null,
            take: async (count: number) => rows().slice(0, count),
            order: (direction: "asc" | "desc") => {
              const ordered = () =>
                direction === "desc" ? rows().reverse() : rows();
              return {
                async *[Symbol.asyncIterator]() {
                  yield* ordered();
                },
                paginate: async (opts: {
                  cursor: string | null;
                  numItems: number;
                }) => {
                  const all = ordered();
                  const start = opts.cursor ? Number(opts.cursor) : 0;
                  const end = start + opts.numItems;
                  return {
                    page: all.slice(start, end),
                    isDone: end >= all.length,
                    continueCursor: String(end),
                  };
                },
              };
            },
          };
        },
      }),
    },
  };
}

const message = (id: string, at: number, extra: Partial<Row> = {}): Row => ({
  _id: id,
  _creationTime: at,
  user_id: "user_1",
  chat_id: "chat_1",
  role: "user",
  parts: [{ type: "text", text: id }],
  ...extra,
});

const chat = (id: string, extra: Partial<Row> = {}): Row => ({
  _id: `doc_${id}`,
  _creationTime: 0,
  id,
  user_id: "user_1",
  ...extra,
});

async function reviewMessages(
  tables: Record<string, Row[]>,
  read?: "explanation",
) {
  const { reviewMessages: fn } =
    (await import("../newPayerRisk")) as unknown as {
      reviewMessages: {
        handler: (
          ctx: unknown,
          args: {
            serviceKey: string;
            userId: string;
            paidAt: number;
            read?: "explanation";
          },
        ) => Promise<{
          messages: { role: string; text: string }[];
          truncated: boolean;
          context?: string;
        }>;
      };
    };
  return fn.handler(createCtx(tables), {
    serviceKey: "key",
    userId: "user_1",
    paidAt: PAID_AT,
    ...(read ? { read } : {}),
  });
}

describe("reviewMessages", () => {
  it("returns only visible text from the week before paying to a day after", async () => {
    const result = await reviewMessages({
      chats: [
        chat("chat_1"),
        chat("chat_deleting", { deletion_started_at: 1 }),
      ],
      messages: [
        message("too_early", PAID_AT - 8 * 24 * HOUR),
        message("before_paying", PAID_AT - HOUR),
        message("assistant_reply", PAID_AT + HOUR, { role: "assistant" }),
        message("hidden", PAID_AT + 2 * HOUR, { is_hidden: true }),
        message("system", PAID_AT + 3 * HOUR, { role: "system" }),
        message("tool_only", PAID_AT + 4 * HOUR, {
          parts: [{ type: "tool-run", output: "secret output" }],
        }),
        message("deleting_chat", PAID_AT + 5 * HOUR, {
          chat_id: "chat_deleting",
        }),
        message("other_user", PAID_AT + 6 * HOUR, { user_id: "user_2" }),
        message("too_late", PAID_AT + 24 * HOUR),
      ],
    });
    expect(result).toEqual({
      messages: [
        { role: "user", text: "before_paying" },
        { role: "assistant", text: "assistant_reply" },
      ],
      truncated: false,
      context: "complete",
    });
  });

  it("marks the read incomplete when more messages remain past the cap", async () => {
    // Even when only assistant text is seen to be cut or left unread, the
    // rows past the cap could be the user's.
    const result = await reviewMessages({
      chats: [chat("chat_1")],
      messages: Array.from({ length: 121 }, (_, index) =>
        message(`m${index}`, PAID_AT + index, {
          role: "assistant",
          parts: [{ type: "text", text: "a".repeat(4_001) }],
        }),
      ),
    });
    expect(result.messages).toHaveLength(120);
    expect(result).toMatchObject({
      truncated: true,
      context: "incomplete_read",
    });
  });

  it("separates clipped assistant text from clipped user text", async () => {
    const long = [{ type: "text", text: "a".repeat(4_001) }];
    const tables = (clippedUser: boolean) => ({
      chats: [chat("chat_1")],
      messages: [
        message("question", PAID_AT, clippedUser ? { parts: long } : {}),
        message("reply", PAID_AT + 1, { role: "assistant", parts: long }),
      ],
    });
    await expect(reviewMessages(tables(false))).resolves.toMatchObject({
      truncated: true,
      context: "assistant_only",
    });
    // A later clipped reply does not hide the clipped question.
    await expect(reviewMessages(tables(true))).resolves.toMatchObject({
      truncated: true,
      context: "user_clipped",
    });
  });

  it("keeps new turns in a fork while excluding copied user and assistant turns", async () => {
    const result = await reviewMessages({
      chats: [chat("chat_1", { branched_from_chat_id: "original_chat" })],
      messages: [
        message("copied question", PAID_AT, {
          source_message_id: "original_1",
        }),
        message("copied reply", PAID_AT + 1, {
          role: "assistant",
          source_message_id: "original_2",
        }),
        message("new question", PAID_AT + 2),
        message("new reply", PAID_AT + 3, { role: "assistant" }),
      ],
    });
    expect(result).toEqual({
      messages: [
        { role: "user", text: "new question" },
        { role: "assistant", text: "new reply" },
      ],
      truncated: false,
      context: "complete",
    });
  });

  it("reports a clipped message and still includes later context", async () => {
    const prefix = "a".repeat(3_999);
    const result = await reviewMessages({
      chats: [chat("chat_1")],
      messages: [
        message("long", PAID_AT, {
          parts: [{ type: "text", text: `${prefix}😀more` }],
        }),
        message("later context", PAID_AT + 1),
      ],
    });
    expect(result).toEqual({
      messages: [
        { role: "user", text: prefix },
        { role: "user", text: "later context" },
      ],
      truncated: true,
      context: "user_clipped",
    });
  });
  it("reads a long message whole for the explanation, within its prompt budget", async () => {
    const long = "b".repeat(12_000);
    const tables = {
      chats: [chat("chat_1")],
      messages: [
        message("long", PAID_AT, { parts: [{ type: "text", text: long }] }),
        message("later context", PAID_AT + 1),
      ],
    };
    await expect(reviewMessages(tables, "explanation")).resolves.toEqual({
      messages: [
        { role: "user", text: long },
        { role: "user", text: "later context" },
      ],
      truncated: false,
      context: "complete",
    });
    // The scheduled review still clips it.
    await expect(reviewMessages(tables)).resolves.toMatchObject({
      truncated: true,
    });

    const budget = await reviewMessages(
      {
        chats: [chat("chat_1")],
        messages: Array.from({ length: 40 }, (_, index) =>
          message(`m${index}`, PAID_AT + index, {
            parts: [{ type: "text", text: "c".repeat(16_000) }],
          }),
        ),
      },
      "explanation",
    );
    expect(budget.messages).toHaveLength(31);
    expect(budget).toMatchObject({
      truncated: true,
      context: "incomplete_read",
    });
  });

  it("stops checking chats at the lookup cap instead of exceeding Convex read limits", async () => {
    const deletedChats = Array.from({ length: 501 }, (_, index) =>
      chat(`deleted_${index}`, { deletion_started_at: 1 }),
    );
    const result = await reviewMessages({
      chats: [...deletedChats, chat("chat_1")],
      messages: [
        ...deletedChats.map((row, index) =>
          message(`gone_${index}`, PAID_AT + index, { chat_id: row.id }),
        ),
        message("after_cap", PAID_AT + 1_000),
      ],
    });
    expect(result).toEqual({
      messages: [],
      truncated: true,
      context: "incomplete_read",
    });
  });
});

describe("usageSummary", () => {
  async function usageSummary(tables: Record<string, Row[]>) {
    const { usageSummary: fn } =
      (await import("../newPayerRisk")) as unknown as {
        usageSummary: {
          handler: (
            ctx: unknown,
            args: { serviceKey: string; userId: string; paidAt: number },
          ) => Promise<{
            usedBeforePaying: boolean;
            firstDayChats: number;
            firstDayRecords?: { ask: number; agent: number; unknown: number };
          }>;
        };
      };
    return fn.handler(createCtx(tables), {
      serviceKey: "key",
      userId: "user_1",
      paidAt: PAID_AT,
    });
  }

  it("counts Free use before paying, which writes messages but no usage ledger", async () => {
    const free = await usageSummary({
      messages: [message("free_chat", PAID_AT - 2 * 24 * HOUR)],
      usage_logs: [],
    });
    expect(free.usedBeforePaying).toBe(true);

    const stale = await usageSummary({
      messages: [message("old_chat", PAID_AT - 8 * 24 * HOUR)],
      usage_logs: [],
    });
    expect(stale.usedBeforePaying).toBe(false);
  });

  it("counts first-day usage records by mode, leaving unlabeled ones unknown", async () => {
    const usage = (id: string, at: number, extra: Partial<Row>): Row => ({
      _id: id,
      _creationTime: at,
      user_id: "user_1",
      cost_dollars: 0.01,
      ...extra,
    });
    const summary = await usageSummary({
      messages: [],
      usage_logs: [
        usage("ask", PAID_AT + HOUR, { mode: "ask", chat_id: "chat_a" }),
        usage("agent", PAID_AT + HOUR, { mode: "agent", chat_id: "chat_a" }),
        usage("long", PAID_AT + HOUR, {
          endpoint: "/api/agent-long",
          chat_id: "chat_b",
        }),
        // `/api/chat` has served both modes.
        usage("chat", PAID_AT + HOUR, { endpoint: "/api/chat" }),
        usage("later", PAID_AT + 25 * HOUR, { mode: "ask" }),
        usage("other", PAID_AT + HOUR, { user_id: "user_2", mode: "ask" }),
      ],
    });
    expect(summary.firstDayRecords).toEqual({ ask: 1, agent: 2, unknown: 1 });
    expect(summary.firstDayChats).toBe(2);
  });
});

describe("fraudReviewCohort", () => {
  type CohortArgs = {
    serviceKey: string;
    paginationOpts: { cursor: string | null; numItems: number };
    before?: number;
  };
  type CohortPage = {
    page: Array<Record<string, unknown>>;
    isDone: boolean;
    continueCursor: string;
  };
  async function fraudReviewCohort(rows: Row[], args: Partial<CohortArgs>) {
    const { fraudReviewCohort: fn } =
      (await import("../newPayerRisk")) as unknown as {
        fraudReviewCohort: {
          handler: (ctx: unknown, args: CohortArgs) => Promise<CohortPage>;
        };
      };
    return fn.handler(createCtx({ user_suspensions: rows }), {
      serviceKey: "key",
      paginationOpts: { cursor: null, numItems: 50 },
      ...args,
    });
  }

  const suspension = (
    id: string,
    at: number,
    category: string,
    extra: Partial<Row> = {},
  ): Row => ({
    _id: id,
    _creationTime: at,
    user_id: `user_${id}`,
    status: "active",
    category,
    source: "stripe",
    source_id: `src_${id}`,
    source_reason: "private support note",
    resolved_reason: "private resolution note",
    workos_organization_id: "org_synthetic",
    stripe_customer_id: `cus_${id}`,
    stripe_charge_id: `ch_${id}`,
    created_at: at,
    updated_at: at,
    ...extra,
  });

  const rows = [
    suspension("dispute", 5, "dispute_fraudulent", { status: "resolved" }),
    suspension("support", 4, "support_confirmed_fraud", {
      source: "support",
      stripe_charge_id: undefined,
    }),
    suspension("warning", 3, "early_fraud_warning", { source_created_at: 2 }),
    suspension("billing", 2, "dispute_billing_hold"),
    suspension("security", 1, "security_abuse"),
  ];

  it("returns fraud-marked suspensions newest first, warnings kept separate, without private notes", async () => {
    const result = await fraudReviewCohort(rows, {});
    expect(result.isDone).toBe(true);
    expect(result.page).toEqual([
      {
        userId: "user_dispute",
        category: "dispute_fraudulent",
        status: "resolved",
        source: "stripe",
        sourceId: "src_dispute",
        sourceCreatedAt: null,
        stripeCustomerId: "cus_dispute",
        stripeChargeId: "ch_dispute",
        createdAt: 5,
      },
      expect.objectContaining({
        userId: "user_support",
        source: "support",
        stripeChargeId: null,
      }),
      expect.objectContaining({
        userId: "user_warning",
        category: "early_fraud_warning",
        sourceCreatedAt: 2,
      }),
    ]);
    expect(JSON.stringify(result)).not.toMatch(/private|org_synthetic/);
  });

  it("pages within a fixed snapshot", async () => {
    const first = await fraudReviewCohort(rows, {
      before: 5,
      paginationOpts: { cursor: null, numItems: 2 },
    });
    // The newer dispute is outside the snapshot.
    expect(first.page.map((row) => row.userId)).toEqual([
      "user_support",
      "user_warning",
    ]);
    expect(first.isDone).toBe(false);
    const second = await fraudReviewCohort(rows, {
      before: 5,
      paginationOpts: { cursor: first.continueCursor, numItems: 2 },
    });
    // Excluded categories still use page slots, so this page is empty.
    expect(second).toMatchObject({ page: [], isDone: true });
  });

  it("rejects an unauthenticated caller or an unbounded page before reading", async () => {
    const ctx = createCtx({ user_suspensions: rows });
    const read = jest.spyOn(ctx.db, "query");
    const { fraudReviewCohort: fn } =
      (await import("../newPayerRisk")) as unknown as {
        fraudReviewCohort: {
          handler: (ctx: unknown, args: CohortArgs) => Promise<CohortPage>;
        };
      };
    const { validateServiceKey } = await import("../lib/utils");
    jest.mocked(validateServiceKey).mockImplementationOnce(() => {
      throw new Error("Invalid service key");
    });
    await expect(
      fn.handler(ctx, {
        serviceKey: "wrong",
        paginationOpts: { cursor: null, numItems: 10 },
      }),
    ).rejects.toThrow("Invalid service key");
    for (const numItems of [0, 201, 1.5]) {
      await expect(
        fn.handler(ctx, {
          serviceKey: "key",
          paginationOpts: { cursor: null, numItems },
        }),
      ).rejects.toThrow("numItems must be an integer from 1 to 200");
    }
    expect(read).not.toHaveBeenCalled();
  });
});
