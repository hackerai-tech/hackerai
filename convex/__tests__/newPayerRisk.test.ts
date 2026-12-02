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
            order: () => ({
              async *[Symbol.asyncIterator]() {
                yield* rows();
              },
            }),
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

async function reviewMessages(tables: Record<string, Row[]>) {
  const { reviewMessages: fn } =
    (await import("../newPayerRisk")) as unknown as {
      reviewMessages: {
        handler: (
          ctx: unknown,
          args: { serviceKey: string; userId: string; paidAt: number },
        ) => Promise<{
          messages: { role: string; text: string }[];
          truncated: boolean;
        }>;
      };
    };
  return fn.handler(createCtx(tables), {
    serviceKey: "key",
    userId: "user_1",
    paidAt: PAID_AT,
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
    });
  });

  it("marks the read truncated when more messages remain past the cap", async () => {
    const result = await reviewMessages({
      chats: [chat("chat_1")],
      messages: Array.from({ length: 121 }, (_, index) =>
        message(`m${index}`, PAID_AT + index),
      ),
    });
    expect(result.messages).toHaveLength(120);
    expect(result.truncated).toBe(true);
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
    expect(result).toEqual({ messages: [], truncated: true });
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
          ) => Promise<{ usedBeforePaying: boolean }>;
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
});
