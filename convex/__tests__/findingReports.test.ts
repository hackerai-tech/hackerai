import { afterEach, describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn(),
  isUserBlockedFromChatHistory: jest.fn().mockResolvedValue(false),
}));
jest.mock("../lib/userDeletionFence", () => ({
  isUserDeletionFenced: jest.fn().mockResolvedValue(false),
}));

const {
  deferDue,
  DUE_RETRY_DELAY_MS,
  generate,
  readRun,
  setState,
} = require("../findingReports");
const service = { serviceKey: "test-key", userId: "owner", id: "schedule" };

function finding(id: string, owner = "owner") {
  return {
    _id: id,
    user_id: owner,
    finding_id: `public-${id}`,
    title: `Finding ${id}`,
    chat_id: `task-${id}`,
    message_id: `message-${id}`,
  };
}

function fixture() {
  const schedule = {
    _id: "schedule",
    user_id: "owner",
    name: "Weekly digest",
    timing: { type: "interval", minutes: 15 },
    state: "active",
    revision: 0,
    next_at: 100_000,
    runs: [],
  };
  const rows = new Map<string, { _id: string; user_id: string }>([
    [schedule._id, schedule],
    ["a", finding("a")],
    ["foreign", finding("foreign", "someone-else")],
  ]);
  const ctx = {
    db: {
      get: async (id: string) => rows.get(id) ?? null,
      patch: async (id: string, patch: object) =>
        Object.assign(rows.get(id)!, patch),
      query: jest.fn().mockImplementation((table) => {
        expect(table).toBe("findings");
        return {
          withIndex: (
            _index: string,
            filter: (q: {
              eq: (key: string, value: string) => string;
            }) => string,
          ) => {
            const owner = filter({
              eq: (key, value) => {
                expect(key).toBe("user_id");
                return value;
              },
            });
            return {
              order: () => ({
                take: async (limit: number) =>
                  [...rows.values()]
                    .filter(
                      (row) => row._id !== "schedule" && row.user_id === owner,
                    )
                    .reverse()
                    .slice(0, limit),
              }),
            };
          },
        };
      }),
    },
  };
  return { ctx, rows, schedule };
}

describe("scheduled Findings reports", () => {
  afterEach(() => jest.restoreAllMocks());

  it("groups repeated findings once and preserves each source message", async () => {
    const { ctx, rows } = fixture();
    const now = jest.spyOn(Date, "now").mockReturnValue(100_000);
    const first = await generate.handler(ctx, service);
    expect(await readRun.handler(ctx, { ...service, at: first })).toEqual([
      {
        findingId: "public-a",
        title: "Finding a",
        chatId: "task-a",
        messageId: "message-a",
        repeated: false,
      },
    ]);
    rows.set("b", finding("b"));
    now.mockReturnValue(170_000);
    const second = await generate.handler(ctx, service);
    expect(await readRun.handler(ctx, { ...service, at: second })).toEqual([
      {
        findingId: "public-b",
        title: "Finding b",
        chatId: "task-b",
        messageId: "message-b",
        repeated: false,
      },
      {
        findingId: "public-a",
        title: "Finding a",
        chatId: "task-a",
        messageId: "message-a",
        repeated: true,
      },
    ]);
    await expect(
      readRun.handler(ctx, { ...service, userId: "someone-else", at: second }),
    ).rejects.toThrow("Schedule not found");
    rows.delete("a");
    expect(await readRun.handler(ctx, { ...service, at: first })).toEqual([]);
  });

  it("records one occurrence across retries and fences an already-fetched tick when paused", async () => {
    const { ctx, schedule } = fixture();
    const now = jest.spyOn(Date, "now").mockReturnValue(100_000);
    const tick = { dueAt: 100_000, revision: 0, access: "eligible" };
    expect(await generate.handler(ctx, { ...service, tick })).toBe(100_000);
    expect(await generate.handler(ctx, { ...service, tick })).toBeNull();
    expect(schedule.runs).toHaveLength(1);
    const nextTick = { ...tick, dueAt: schedule.next_at };
    await setState.handler(ctx, { ...service, state: "paused" });
    now.mockReturnValue(nextTick.dueAt);
    expect(
      await generate.handler(ctx, { ...service, tick: nextTick }),
    ).toBeNull();
    expect(schedule.runs).toHaveLength(1);
  });

  it("keeps the skipped receipt and advances the clock when entitlement ends", async () => {
    const { ctx, schedule } = fixture();
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    const at = await generate.handler(ctx, {
      ...service,
      tick: { dueAt: 100_000, revision: 0, access: "ineligible" },
    });
    expect(schedule.runs).toEqual([
      { at, entries: [], clipped: false, status: "skipped" },
    ]);
    expect(schedule.next_at).toBe(1_000_000);
    expect(ctx.db.query).not.toHaveBeenCalled();
  });

  it("pauses instead of staying due when the next run cannot be found", async () => {
    // A rolled-back tick kept next_at due, so the row reclaimed a dispatcher slot every minute.
    const { ctx, schedule } = fixture();
    schedule.timing = {
      type: "weekly",
      time: "09:00",
      weekdays: [],
      timezone: "UTC",
    } as never;
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    const tick = { dueAt: 100_000, revision: 0, access: "eligible" };
    expect(await generate.handler(ctx, { ...service, tick })).toBe(100_000);
    expect(schedule).toMatchObject({ state: "paused", next_at: null });
    expect(schedule.runs).toHaveLength(1);
  });

  it("moves a failing tick out of the due window only while it is current", async () => {
    const { ctx, schedule } = fixture();
    jest.spyOn(Date, "now").mockReturnValue(160_000);
    const args = { serviceKey: "test-key", id: "schedule", dueAt: 100_000 };
    await deferDue.handler(ctx, { ...args, revision: 1 });
    expect(schedule.next_at).toBe(100_000);
    await deferDue.handler(ctx, { ...args, revision: 0 });
    expect(schedule.next_at).toBe(160_000 + DUE_RETRY_DELAY_MS);
  });
});
