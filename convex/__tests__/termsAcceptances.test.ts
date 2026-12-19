import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { TermsRelease } from "../../lib/legal/terms-acceptance";

let mockRelease: TermsRelease | undefined;
jest.mock("../../lib/legal/terms-acceptance", () => {
  const actual = jest.requireActual<
    typeof import("../../lib/legal/terms-acceptance")
  >("../../lib/legal/terms-acceptance");
  return {
    ...actual,
    get TERMS_RELEASE() {
      return mockRelease ?? actual.TERMS_RELEASE;
    },
  };
});
jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("../_generated/api", () => ({ internal: {} }));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn(),
  isUserBlockedFromChatHistory: jest.fn(),
}));
jest.mock("../lib/userDeletionFence", () => ({
  isUserDeletionFenced: jest.fn(),
}));

const terms =
  require("../termsAcceptances") as typeof import("../termsAcceptances");
const queue =
  require("../queuedMessages") as typeof import("../queuedMessages");
const reports =
  require("../findingReports") as typeof import("../findingReports");

const MATERIAL: TermsRelease = {
  version: "2027-02-01",
  summary: ["Example change for tests"],
};

type Row = Record<string, unknown> & { _id: string };

// Index order where it matters to these paths; equality filters otherwise.
const INDEX_ORDER: Record<string, string> = {
  by_chat_and_sent: "sent_at",
  by_user_id_and_accepted_at: "accepted_at",
};

function memoryDb(tables: Record<string, Row[]> = {}) {
  let nextId = 0;
  const all = () => Object.values(tables).flat();
  const db = {
    get: async (id: string) => all().find((row) => row._id === id) ?? null,
    query: (table: string) => ({
      withIndex: (
        name: string,
        build: (q: { eq: (field: string, value: unknown) => unknown }) => void,
      ) => {
        const equals: Record<string, unknown> = {};
        const q = {
          eq(field: string, value: unknown) {
            equals[field] = value;
            return q;
          },
        };
        build(q);
        const orderBy = INDEX_ORDER[name];
        let rows = (tables[table] ?? [])
          .filter((row) =>
            Object.entries(equals).every(
              ([field, value]) => row[field] === value,
            ),
          )
          .sort((a, b) =>
            orderBy ? Number(a[orderBy]) - Number(b[orderBy]) : 0,
          );
        const result = {
          order: (direction: "asc" | "desc") => {
            if (direction === "desc") rows = rows.reverse();
            return result;
          },
          first: async () => rows[0] ?? null,
          take: async (count: number) => rows.slice(0, count),
        };
        return result;
      },
    }),
    insert: async (table: string, doc: Record<string, unknown>) => {
      const _id = `${table}-${++nextId}`;
      (tables[table] ??= []).push({ _id, ...doc });
      return _id;
    },
    patch: async (id: string, patch: Record<string, unknown>) => {
      const row = all().find((entry) => entry._id === id);
      if (!row) throw new Error("missing row");
      Object.assign(row, patch);
    },
  };
  return { tables, ctx: { db } as never };
}

const service = { serviceKey: "service-key", userId: "owner" };
const record = (ctx: never, termsVersion: string, at: number) => {
  jest.spyOn(Date, "now").mockReturnValue(at);
  return terms.recordForUser.handler(ctx, {
    ...service,
    termsVersion,
    kind: "updated_terms",
    authorizedTestingConfirmed: false,
    surface: "web",
  });
};
const status = (ctx: never, termsVersion: string, userId = "owner") =>
  terms.getStatusForUser.handler(ctx, { ...service, userId, termsVersion });

beforeEach(() => {
  mockRelease = undefined;
  jest.restoreAllMocks();
});

describe("Terms receipts", () => {
  it("keeps one receipt per version when acceptance repeats after another version", async () => {
    const { ctx, tables } = memoryDb();
    await record(ctx, "2026-11-10", 1);
    await record(ctx, MATERIAL.version, 2);

    await expect(record(ctx, "2026-11-10", 3)).resolves.toEqual({
      acceptedAt: 1,
      created: false,
    });
    expect(tables.terms_acceptances).toHaveLength(2);
  });

  it("finds the receipt for the asked version even when another version was accepted later", async () => {
    const { ctx } = memoryDb();
    await record(ctx, MATERIAL.version, 1);
    // An older page or server writes its version after the current one.
    await record(ctx, "2026-11-10", 2);

    await expect(status(ctx, MATERIAL.version)).resolves.toEqual({
      acceptedAt: 1,
      hasAnyReceipt: true,
    });
    await expect(status(ctx, "2027-06-01")).resolves.toEqual({
      acceptedAt: null,
      hasAnyReceipt: true,
    });
    await expect(
      status(ctx, MATERIAL.version, "someone-else"),
    ).resolves.toEqual({ acceptedAt: null, hasAnyReceipt: false });
  });
});

describe("unattended starts under a later release", () => {
  beforeEach(() => {
    mockRelease = MATERIAL;
  });

  it("queues unread steers but sends nothing until the current Terms are accepted", async () => {
    const { ctx, tables } = memoryDb({
      chats: [
        {
          _id: "chat-row",
          id: "chat",
          user_id: "owner",
          finish_reason: "stop",
        },
      ],
      agent_goals: [],
      agent_queue_settings: [
        {
          _id: "settings",
          user_id: "owner",
          settings: { agentPermissionMode: "full_access" },
        },
      ],
      agent_steers: [
        {
          _id: "steer-row",
          id: "steer-1",
          chat_id: "chat",
          user_id: "owner",
          run_id: "run-1",
          text: "include the QA note",
          sent_at: 1_000,
          created_at: 1_000,
        },
      ],
      queued_messages: [],
      terms_acceptances: [],
    });
    const claim = () =>
      queue.claimNextForDispatch.handler(ctx, {
        ...service,
        chatId: "chat",
        completedRunId: "run-1",
      });

    await expect(claim()).resolves.toBeNull();
    expect(tables.agent_steers[0].withdrawn_at).toEqual(expect.any(Number));
    expect(tables.queued_messages).toEqual([
      expect.objectContaining({ id: "steer-1", text: "include the QA note" }),
    ]);
    expect(tables.queued_messages[0].dispatch_claimed_at).toBeUndefined();

    await record(ctx, "2026-11-10", 2_000);
    await expect(claim()).resolves.toBeNull();

    await record(ctx, MATERIAL.version, 3_000);
    await expect(claim()).resolves.toEqual(
      expect.objectContaining({ id: "steer-1", fromSteer: true }),
    );
  });

  it("skips a recorded schedule occurrence until the current Terms are accepted", async () => {
    const schedule = {
      _id: "task",
      user_id: "owner",
      name: "Weekly QA note",
      prompt: "Summarize the weekly QA note",
      chat_id: "chat-1",
      state: "active",
      next_at: 200_000,
      runs: [{ at: 100_000, entries: [], clipped: false, status: "completed" }],
    };
    const { ctx } = memoryDb({
      finding_report_schedules: [schedule],
      terms_acceptances: [],
    });
    const request = () =>
      reports.agentRunRequest.handler(ctx, {
        ...service,
        id: "task" as never,
        at: 100_000,
      });

    await expect(request()).resolves.toBeNull();
    expect(schedule.next_at).toBe(200_000);

    await record(ctx, MATERIAL.version, 1);
    await expect(request()).resolves.toEqual(
      expect.objectContaining({ chatId: "chat-1" }),
    );
  });
});
