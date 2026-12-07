/** @jest-environment node */
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { ConvexError } from "convex/values";

import { findingFollowupPrompt } from "../../lib/findings/followup";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn(),
  isUserBlockedFromChatHistory: jest.fn(async () => false),
}));
jest.mock("../lib/userDeletionFence", () => ({
  isUserDeletionFenced: jest.fn(async () => false),
}));
jest.mock("../_generated/api", () => ({
  internal: { findingAgentRetests: { deleteForFinding: "deleteForFinding" } },
}));

const {
  DUE_RETRY_DELAY_MS,
  due,
  generate,
  list,
  reportPosts,
  save,
} = require("../findingReports");

type Row = { _id: string; [key: string]: any };
type Tables = Record<string, Row[]>;

const DUE_AT = 1_000_000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Minimal in-memory Convex reader/writer for index equality/range reads. */
function createCtx(tables: Tables) {
  let nextId = 1;
  const query = (table: string) => ({
    withIndex: (_index: string, build?: (q: any) => any) => {
      const filters: Array<(row: Row) => boolean> = [];
      const range =
        (test: (value: any, bound: any) => boolean) =>
        (field: string, bound: unknown) => {
          filters.push((row) => row[field] !== null && test(row[field], bound));
          return q;
        };
      const q: any = {
        eq: (field: string, value: unknown) => {
          filters.push((row) => row[field] === value);
          return q;
        },
        gt: range((value, bound) => bound === null || value > bound),
        lte: range((value, bound) => value <= bound),
      };
      build?.(q);
      const rows = () =>
        (tables[table] ?? []).filter((row) =>
          filters.every((filter) => filter(row)),
        );
      return {
        unique: async () => rows()[0] ?? null,
        take: async (n: number) => rows().slice(0, n),
      };
    },
  });
  const find = (id: string) =>
    Object.values(tables)
      .flat()
      .find((row) => row._id === id) ?? null;
  return {
    auth: { getUserIdentity: async () => ({ subject: "owner" }) },
    db: {
      query,
      get: async (id: string) => find(id),
      insert: async (table: string, value: Record<string, unknown>) => {
        const row = { _id: `${table}:${nextId++}`, ...value };
        (tables[table] ??= []).push(row);
        return row._id;
      },
      patch: async (id: string, value: Record<string, unknown>) => {
        Object.assign(find(id)!, value);
      },
    },
  } as any;
}

const finding = { finding_id: "finding-1", title: "IDOR on [invoices]" };

function fixture(schedule: Record<string, unknown> = {}) {
  const tables: Tables = {
    finding_report_schedules: [
      {
        _id: "reminder",
        user_id: "owner",
        name: "Retest: IDOR on [invoices]",
        timing: { type: "once", at: DUE_AT },
        state: "active",
        revision: 0,
        next_at: DUE_AT,
        runs: [],
        finding_id: finding.finding_id,
        ...schedule,
      },
    ],
    findings: [
      {
        _id: "f1",
        ...finding,
        user_id: "owner",
        chat_id: "source-chat",
        updated_at: 42,
      },
    ],
    chats: [
      { _id: "c1", id: "source-chat", user_id: "owner", title: "Shop scan" },
    ],
    messages: [],
  };
  const row = tables.finding_report_schedules[0];
  return { ctx: createCtx(tables), tables, row };
}

const service = { serviceKey: "test-key", userId: "owner" };
const tick = (access = "eligible", row: Row = { next_at: DUE_AT }) => ({
  ...service,
  id: "reminder",
  tick: { dueAt: row.next_at, revision: 0, access },
});

/** "Run now": no tick, and the caller's check of the reminder experiment. */
const manual = (reminderAccess?: boolean) => ({
  ...service,
  id: "reminder",
  ...(reminderAccess !== undefined && { reminderAccess }),
});

describe("retest reminders", () => {
  afterEach(() => jest.restoreAllMocks());

  it("posts the prepared retest request into the finding's source chat when due", async () => {
    const { ctx, tables, row } = fixture();
    jest.spyOn(Date, "now").mockReturnValue(DUE_AT + 5);

    const result = await generate.handler(ctx, tick());

    expect(result).toEqual({ at: DUE_AT + 5, posted: true });
    // The source chat receives it; no report chat is created.
    expect(tables.chats).toHaveLength(1);
    expect(tables.messages).toHaveLength(1);
    const [message] = tables.messages;
    expect(message).toMatchObject({
      chat_id: "source-chat",
      user_id: "owner",
      role: "assistant",
    });
    // The existing recorded retest request, ready to send, never rewritten.
    expect(message.parts[1]).toEqual({
      type: "data-finding-retest-reminder",
      data: {
        findingId: "finding-1",
        request: findingFollowupPrompt(
          { finding_id: "finding-1", updated_at: 42 },
          "retest",
          { recordRetest: true },
        ),
      },
    });
    // Shared text keeps the escaped title, but only the private card carries
    // the finding ID.
    expect(message.parts[0].text).toContain(
      "It is time to retest IDOR on \\[invoices\\].",
    );
    expect(message.parts[0].text).not.toContain("finding-1");
    // It only posts: the chat gets the unread marker and no run is started.
    expect(tables.chats[0]).toMatchObject({
      last_run_finished_at: DUE_AT + 5,
    });
    expect(tables.chats[0].active_trigger_run_id).toBeUndefined();
    expect(tables.chats[0].active_stream_id).toBeUndefined();
    // A one-time reminder is spent; its post feeds the usual alert.
    expect(row).toMatchObject({
      state: "paused",
      next_at: null,
      chat_id: "source-chat",
      posted_at: DUE_AT + 5,
    });
    expect(await reportPosts.handler(ctx, {})).toEqual([
      {
        chatId: "source-chat",
        requestId: `schedule-retest:reminder:${DUE_AT + 5}`,
      },
    ]);
  });

  it("posts nothing before the reminder is due", async () => {
    const { ctx, tables, row } = fixture();
    jest.spyOn(Date, "now").mockReturnValue(DUE_AT - 1);

    expect(await due.handler(ctx, service)).toEqual([]);
    expect(await generate.handler(ctx, tick())).toBeNull();
    expect(tables.messages).toHaveLength(0);
    expect(row).toMatchObject({ state: "active", next_at: DUE_AT, runs: [] });

    // Once due, the dispatcher is told this schedule is a reminder.
    jest.spyOn(Date, "now").mockReturnValue(DUE_AT);
    expect(await due.handler(ctx, service)).toEqual([
      {
        id: "reminder",
        userId: "owner",
        dueAt: DUE_AT,
        revision: 0,
        findingId: "finding-1",
      },
    ]);
  });

  it("keeps a weekly reminder active for its next week", async () => {
    const weekly = {
      type: "weekly",
      time: "09:00",
      weekdays: [1],
      timezone: "UTC",
    };
    const { ctx, tables, row } = fixture({ timing: weekly });
    jest.spyOn(Date, "now").mockReturnValue(DUE_AT);

    expect(await generate.handler(ctx, tick())).toMatchObject({ posted: true });
    expect(tables.messages).toHaveLength(1);
    expect(row.state).toBe("active");
    expect(row.next_at).toBeGreaterThan(DUE_AT);
    expect(row.next_at).toBeLessThanOrEqual(DUE_AT + WEEK_MS);
  });

  it("waits while the source chat is running instead of posting into the run", async () => {
    const { ctx, tables, row } = fixture();
    tables.chats[0].active_trigger_run_id = "run_1";
    jest.spyOn(Date, "now").mockReturnValue(DUE_AT);

    expect(await generate.handler(ctx, tick())).toBeNull();
    expect(tables.messages).toHaveLength(0);
    expect(row).toMatchObject({
      state: "active",
      next_at: DUE_AT + DUE_RETRY_DELAY_MS,
      runs: [],
    });
    // A manual run says why rather than silently moving the reminder.
    await expect(generate.handler(ctx, manual(true))).rejects.toThrow(
      ConvexError,
    );
    expect(tables.messages).toHaveLength(0);
  });

  it("posts the same tick only once", async () => {
    for (const timing of [
      { type: "once", at: DUE_AT },
      { type: "weekly", time: "09:00", weekdays: [1], timezone: "UTC" },
    ]) {
      const { ctx, tables } = fixture({ timing });
      jest.spyOn(Date, "now").mockReturnValue(DUE_AT);

      expect(await generate.handler(ctx, tick())).toMatchObject({
        posted: true,
      });
      // A retried or duplicated dispatch of that tick is fenced.
      expect(await generate.handler(ctx, tick())).toBeNull();
      expect(tables.messages).toHaveLength(1);
    }
  });

  it("posts a manual run only when the caller verified the experiment", async () => {
    for (const reminderAccess of [undefined, false]) {
      const { ctx, tables, row } = fixture();
      jest.spyOn(Date, "now").mockReturnValue(DUE_AT - 1_000);

      expect(await generate.handler(ctx, manual(reminderAccess))).toEqual({
        at: DUE_AT - 1_000,
        posted: false,
      });
      // Nothing reached the chat and the schedule keeps its time.
      expect(tables.messages).toHaveLength(0);
      expect(tables.chats[0].last_run_finished_at).toBeUndefined();
      expect(row).toMatchObject({ state: "active", next_at: DUE_AT });
      expect(row.runs[0]).toMatchObject({ status: "skipped" });
      expect(row.posted_at).toBeUndefined();
    }

    const { ctx, tables, row } = fixture();
    jest.spyOn(Date, "now").mockReturnValue(DUE_AT - 1_000);
    expect(await generate.handler(ctx, manual(true))).toEqual({
      at: DUE_AT - 1_000,
      posted: true,
    });
    expect(tables.messages).toHaveLength(1);
    expect(row).toMatchObject({ state: "active", next_at: DUE_AT });
  });

  it("pauses a reminder whose finding is gone on a manual run too", async () => {
    const { ctx, tables, row } = fixture({
      timing: { type: "weekly", time: "09:00", weekdays: [1], timezone: "UTC" },
    });
    tables.findings = [];
    jest.spyOn(Date, "now").mockReturnValue(DUE_AT - 1_000);

    expect(await generate.handler(ctx, manual(true))).toMatchObject({
      posted: false,
    });
    expect(row).toMatchObject({ state: "paused", next_at: null });
    expect(row.runs[0]).toMatchObject({ status: "skipped" });
  });

  it("keeps a reminder weekly or one-time when it is edited", async () => {
    const { ctx, tables, row } = fixture();
    tables.finding_report_schedules.push({
      _id: "report",
      user_id: "owner",
      name: "Digest",
      timing: { type: "once", at: DUE_AT + WEEK_MS },
      state: "active",
      revision: 0,
      next_at: DUE_AT + WEEK_MS,
      runs: [],
    });
    jest.spyOn(Date, "now").mockReturnValue(DUE_AT - 1_000);
    const interval = { type: "interval", minutes: 15 };

    // The Schedules editor sends the id without a findingId.
    await expect(
      save.handler(ctx, {
        ...service,
        id: "reminder",
        name: "Retest: IDOR",
        timing: interval,
      }),
    ).rejects.toThrow("A retest reminder runs once or weekly.");
    expect(row.timing).toEqual({ type: "once", at: DUE_AT });
    expect(row.revision).toBe(0);

    // Report schedules keep interval timing.
    await save.handler(ctx, {
      ...service,
      id: "report",
      name: "Digest",
      timing: interval,
    });
    expect(tables.finding_report_schedules[1].timing).toEqual(interval);
  });

  it("skips and pauses a reminder whose finding is gone", async () => {
    const { ctx, tables, row } = fixture();
    tables.findings = [];
    jest.spyOn(Date, "now").mockReturnValue(DUE_AT);

    expect(await generate.handler(ctx, tick())).toEqual({
      at: DUE_AT,
      posted: false,
    });
    expect(tables.messages).toHaveLength(0);
    expect(row).toMatchObject({ state: "paused", next_at: null });
    expect(row.runs[0]).toMatchObject({ status: "skipped" });
    expect(row.posted_at).toBeUndefined();
  });

  it("posts nothing for a user outside the experiment", async () => {
    const { ctx, tables, row } = fixture();
    jest.spyOn(Date, "now").mockReturnValue(DUE_AT);

    expect(await generate.handler(ctx, tick("ineligible"))).toEqual({
      at: DUE_AT,
      posted: false,
    });
    expect(tables.messages).toHaveLength(0);
    expect(tables.chats[0].last_run_finished_at).toBeUndefined();
    expect(row.runs[0]).toMatchObject({ status: "skipped" });
  });

  it("keeps one reminder per finding and refuses findings the user cannot open", async () => {
    const { ctx, tables, row } = fixture({ state: "paused", next_at: null });
    jest.spyOn(Date, "now").mockReturnValue(DUE_AT);
    const once = { type: "once", at: DUE_AT + WEEK_MS };

    const id = await save.handler(ctx, {
      ...service,
      name: "Retest: IDOR",
      timing: once,
      findingId: "finding-1",
    });

    expect(id).toBe("reminder");
    expect(tables.finding_report_schedules).toHaveLength(1);
    expect(row).toMatchObject({
      state: "active",
      next_at: DUE_AT + WEEK_MS,
      revision: 1,
      timing: once,
    });
    expect((await list.handler(ctx, service))[0].findingId).toBe("finding-1");

    tables.findings[0].user_id = "someone-else";
    await expect(
      save.handler(ctx, {
        ...service,
        name: "Retest: other",
        timing: once,
        findingId: "finding-1",
      }),
    ).rejects.toThrow("This finding is no longer available.");
    expect(tables.finding_report_schedules).toHaveLength(1);
  });
});
