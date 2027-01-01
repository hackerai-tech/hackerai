import { ConvexError } from "convex/values";
import { afterEach, describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("../_generated/api", () => ({ internal: {} }));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn(),
  isUserBlockedFromChatHistory: jest.fn().mockResolvedValue(false),
}));
jest.mock("../lib/userDeletionFence", () => ({
  isUserDeletionFenced: jest.fn().mockResolvedValue(false),
}));

const {
  agentRunRequest,
  deferDue,
  DUE_RETRY_DELAY_MS,
  generate,
  readRun,
  save,
  setState,
  settleAgentRun,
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
  const inserted: { table: string; doc: Record<string, unknown> }[] = [];
  const chats = new Map<string, Record<string, unknown>>();
  const ctx = {
    db: {
      normalizeId: (table: string, id: string) =>
        table === "finding_report_schedules" && id === schedule._id ? id : null,
      get: async (id: string) => rows.get(id) ?? null,
      patch: async (id: string, patch: object) =>
        Object.assign(rows.get(id) ?? chats.get(id)!, patch),
      insert: async (table: string, doc: Record<string, unknown>) => {
        inserted.push({ table, doc });
        if (table === "chats")
          chats.set(doc.id as string, { ...doc, _id: doc.id });
        return doc.id;
      },
      query: jest.fn().mockImplementation((table) => {
        if (table === "chats")
          return {
            withIndex: (
              _index: string,
              filter: (q: {
                eq: (key: string, value: string) => string;
              }) => string,
            ) => ({
              first: async () =>
                chats.get(filter({ eq: (_k, value) => value })) ?? null,
            }),
          };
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
  const messages = () =>
    inserted.filter(({ table }) => table === "messages").map(({ doc }) => doc);
  return { ctx, rows, schedule, chats, messages };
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

  it("returns a typed not-found for malformed and wrong-table schedule controls before lookup", async () => {
    const { ctx } = fixture();
    const get = jest.spyOn(ctx.db, "get");
    const patch = jest.spyOn(ctx.db, "patch");
    // The handler must receive the string to return a public ConvexError.
    expect(setState.args.id.kind).toBe("string");
    for (const id of ["malformed", "a"]) {
      await expect(
        setState.handler(ctx, { ...service, id, state: "paused" }),
      ).rejects.toMatchObject({
        constructor: ConvexError,
        data: "Schedule not found.",
      });
    }
    expect(get).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it("still rejects another owner's valid schedule ID", async () => {
    const { ctx } = fixture();
    const patch = jest.spyOn(ctx.db, "patch");
    await expect(
      setState.handler(ctx, { ...service, userId: "another", state: "paused" }),
    ).rejects.toMatchObject({ data: "Schedule not found." });
    expect(patch).not.toHaveBeenCalled();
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
    expect(schedule).not.toHaveProperty("chat_id");
  });

  it("posts the first report to a new chat, then only runs with new Findings", async () => {
    const { ctx, rows, schedule, chats, messages } = fixture();
    const now = jest.spyOn(Date, "now").mockReturnValue(100_000);
    await generate.handler(ctx, service);
    const chatId = (schedule as { chat_id?: string }).chat_id!;
    expect(chats.get(chatId)).toMatchObject({
      user_id: "owner",
      title: "Weekly digest",
      last_run_finished_at: 100_000,
    });
    expect(messages().map(({ role }) => role)).toEqual(["user", "assistant"]);
    expect(messages()[1].content).toContain(
      "[source](/c/task-a#message=message-a)",
    );

    now.mockReturnValue(170_000);
    await generate.handler(ctx, service);
    expect(messages()).toHaveLength(2);

    rows.set("b", finding("b"));
    now.mockReturnValue(240_000);
    await generate.handler(ctx, service);
    expect(messages()).toHaveLength(3);
    expect(messages()[2]).toMatchObject({ chat_id: chatId, role: "assistant" });
    expect(messages()[2].content).toContain("1 new Finding,");
    expect(chats.get(chatId)!.last_run_finished_at).toBe(240_000);
    expect(schedule).toMatchObject({ posted_at: 240_000 });
  });

  it("starts a new report chat when the previous one was deleted", async () => {
    const { ctx, schedule, chats, messages } = fixture();
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    Object.assign(schedule, { chat_id: "report-gone" });
    await generate.handler(ctx, service);
    const chatId = (schedule as { chat_id?: string }).chat_id!;
    expect(chatId).not.toBe("report-gone");
    expect(chatId.startsWith("report-")).toBe(true);
    expect(chats.has(chatId)).toBe(true);
    expect(messages()[0]).toMatchObject({ chat_id: chatId, role: "user" });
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

type Row = Record<string, unknown> & { _id: string };

/** Agent tasks: schedules and chats looked up through their indexes. */
function agentFixture(chat: Record<string, unknown> | null = {}) {
  const task: Row = {
    _id: "task",
    _creationTime: 0,
    user_id: "owner",
    name: "Weekly recon",
    timing: { type: "interval", minutes: 360 },
    state: "active",
    revision: 0,
    next_at: 100_000,
    runs: [],
    prompt: "Re-run recon on example.com",
    chat_id: "chat-1",
  };
  const schedules = new Map<string, Row>([[task._id, task]]);
  const chats: Row[] =
    chat === null
      ? []
      : [{ _id: "c1", id: "chat-1", user_id: "owner", ...chat }];
  const byIndex = (rows: () => Row[]) => ({
    withIndex: (
      _index: string,
      filter: (q: { eq: (key: string, value: unknown) => unknown }) => void,
    ) => {
      const where: Record<string, unknown> = {};
      const q = {
        eq: (key: string, value: unknown) => {
          where[key === "id" ? "id" : key] = value;
          return q;
        },
      };
      filter(q);
      const matches = () =>
        rows().filter((row) =>
          Object.entries(where).every(([key, value]) => row[key] === value),
        );
      return {
        first: async () => matches()[0] ?? null,
        take: async (limit: number) => matches().slice(0, limit),
      };
    },
  });
  const ctx = {
    db: {
      normalizeId: (table: string, id: string) =>
        table === "finding_report_schedules" && schedules.has(id) ? id : null,
      get: async (id: string) => schedules.get(id) ?? null,
      patch: async (id: string, patch: object) =>
        Object.assign(schedules.get(id)!, patch),
      insert: async (_table: string, doc: Record<string, unknown>) => {
        const _id = `added-${schedules.size}`;
        schedules.set(_id, { ...doc, _id, _creationTime: 1 });
        return _id;
      },
      query: (table: string) =>
        table === "chats"
          ? byIndex(() => chats)
          : byIndex(() => [...schedules.values()]),
    },
  };
  return { ctx, task, schedules };
}

const tick = (access = "eligible") => ({
  ...service,
  id: "task",
  tick: { dueAt: 100_000, revision: 0, access },
});

describe("scheduled Agent tasks", () => {
  afterEach(() => jest.restoreAllMocks());

  it("records the occurrence and names the chat its run starts in", async () => {
    const { ctx, task } = agentFixture();
    jest.spyOn(Date, "now").mockReturnValue(100_000);

    await expect(generate.handler(ctx, tick())).resolves.toEqual({
      at: 100_000,
      agentChatId: "chat-1",
    });
    expect(task.runs).toEqual([
      { at: 100_000, entries: [], clipped: false, status: "completed" },
    ]);
    expect(task.next_at).toBeGreaterThan(100_000);
    // The start task reads what to send only for a recorded, started run.
    await expect(
      agentRunRequest.handler(ctx, { ...service, id: "task", at: 100_000 }),
    ).resolves.toEqual({
      name: "Weekly recon",
      prompt: "Re-run recon on example.com",
      chatId: "chat-1",
    });
  });

  it("waits while the chat already has a run", async () => {
    const { ctx, task } = agentFixture({ active_trigger_run_id: "run-1" });
    jest.spyOn(Date, "now").mockReturnValue(100_000);

    await expect(generate.handler(ctx, tick())).resolves.toBeNull();
    expect(task.next_at).toBe(100_000 + DUE_RETRY_DELAY_MS);
    expect(task.runs).toEqual([]);

    await expect(
      generate.handler(ctx, { ...service, id: "task", agentAccess: true }),
    ).rejects.toThrow("Wait for this task's current run to finish.");
  });

  it("gives a task whose chat was deleted a new chat", async () => {
    const { ctx, task } = agentFixture(null);
    jest.spyOn(Date, "now").mockReturnValue(100_000);

    const result = await generate.handler(ctx, tick());

    expect(result.agentChatId).toEqual(expect.any(String));
    expect(result.agentChatId).not.toBe("chat-1");
    expect(task.chat_id).toBe(result.agentChatId);
  });

  it("starts nothing when scheduled runs are off, on the clock or by hand", async () => {
    const { ctx, task } = agentFixture();
    jest.spyOn(Date, "now").mockReturnValue(100_000);

    await expect(generate.handler(ctx, tick("ineligible"))).resolves.toEqual({
      at: 100_000,
      agentChatId: null,
    });
    jest.spyOn(Date, "now").mockReturnValue(200_000);
    await expect(
      generate.handler(ctx, { ...service, id: "task" }),
    ).resolves.toEqual({ at: 200_000, agentChatId: null });
    expect(
      (task.runs as { status: string }[]).map((run) => run.status),
    ).toEqual(["skipped", "skipped"]);
  });

  it("marks a run that could not start so it is not sent later", async () => {
    const { ctx, task } = agentFixture();
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    await generate.handler(ctx, tick());

    await settleAgentRun.handler(ctx, {
      ...service,
      id: "task",
      at: 100_000,
      status: "failed",
    });

    expect((task.runs as { status: string }[])[0].status).toBe("failed");
    await expect(
      agentRunRequest.handler(ctx, { ...service, id: "task", at: 100_000 }),
    ).resolves.toBeNull();
  });

  it("keeps a chat draft inert until the owner approves the reviewed revision", async () => {
    const { ctx, schedules } = agentFixture();
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    const draft = {
      serviceKey: "test-key",
      userId: "owner",
      name: "Review",
      timing: { type: "interval", minutes: 360 },
      prompt: "Check example.com",
      chatId: "chat-1",
    };
    const id = await save.handler(ctx, draft);
    const row = schedules.get(id);
    expect(row).toMatchObject({
      state: "paused",
      next_at: null,
      revision: 0,
      chat_id: "chat-1",
    });
    const resume = { ...service, id, state: "active" };
    await expect(setState.handler(ctx, resume)).rejects.toThrow("Review");
    await expect(
      save.handler(ctx, { ...draft, id, prompt: "Changed" }),
    ).rejects.toThrow("Schedules");
    await save.handler(ctx, {
      ...draft,
      id,
      prompt: "Reviewed",
      userConfirmed: true,
    });
    await expect(
      setState.handler(ctx, { ...resume, confirmedRevision: 0 }),
    ).rejects.toThrow("Review");
    expect(row?.state).toBe("paused");
    await setState.handler(ctx, { ...resume, confirmedRevision: 1 });
    expect(row).toMatchObject({
      state: "active",
      next_at: expect.any(Number),
      prompt: "Reviewed",
    });
  });

  it("enforces the Agent interval, active limit and chat ownership on save", async () => {
    const { ctx, schedules } = agentFixture();
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    const create = (overrides: object) =>
      save.handler(ctx, {
        serviceKey: "test-key",
        userId: "owner",
        name: "Recon",
        timing: { type: "interval", minutes: 360 },
        prompt: "Check example.com",
        userConfirmed: true,
        ...overrides,
      });

    await expect(
      create({ timing: { type: "interval", minutes: 15 } }),
    ).rejects.toThrow("An Agent task can repeat at most every 6 hours.");
    await expect(create({ chatId: "someone-elses" })).rejects.toThrow(
      "This chat is no longer available.",
    );
    await create({ chatId: "chat-1" });
    await create({});
    // The fixture task plus two new ones fill the active limit.
    await expect(create({})).rejects.toThrow("3 active Agent tasks");
    expect(
      [...schedules.values()].filter((row) => row.prompt !== undefined),
    ).toHaveLength(3);
  });

  it("keeps the model chosen in chat when the page edits a task", async () => {
    const { ctx, task } = agentFixture();
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    task.agent_run = { model: "auto", region: "us-east-1" };

    await save.handler(ctx, {
      ...service,
      id: "task",
      name: "Weekly recon",
      timing: { type: "interval", minutes: 720 },
      prompt: "Re-run recon on example.com and api.example.com",
      userConfirmed: true,
      agentRun: { region: "eu-central-1", country: "DE" },
    });

    expect(task.agent_run).toEqual({
      model: "auto",
      region: "eu-central-1",
      country: "DE",
    });
    expect(task.prompt).toBe("Re-run recon on example.com and api.example.com");
  });

  it("refuses an edit that started from an older version, but not one after a pause", async () => {
    const { ctx, task } = agentFixture();
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    const base = {
      name: task.name,
      timing: task.timing,
      prompt: task.prompt,
    };
    const edit = (prompt: string, from: object | null = base) =>
      save.handler(ctx, {
        ...service,
        id: "task",
        name: "Weekly recon",
        timing: { type: "interval", minutes: 360 },
        prompt,
        userConfirmed: true,
        ...(from && { base: from }),
      });

    // Pausing raises the revision without changing what the form shows.
    await setState.handler(ctx, { ...service, id: "task", state: "paused" });
    await edit("Check api.example.com");

    for (const stale of [
      base,
      { ...base, prompt: "Check api.example.com", name: "Old name" },
      {
        ...base,
        prompt: "Check api.example.com",
        timing: { type: "interval", minutes: 720 },
      },
    ])
      await expect(edit("Check example.com again", stale)).rejects.toThrow(
        "changed somewhere else",
      );
    expect(task.prompt).toBe("Check api.example.com");

    // The same save sent again, after its response was lost, is accepted.
    await edit("Check api.example.com");

    // A tab opened before this check sends no starting version.
    await edit("Check www.example.com", null);
    expect(task.prompt).toBe("Check www.example.com");
  });

  it("keeps a report a report and counts a resumed task against the limit", async () => {
    const { ctx, schedules, task } = agentFixture();
    jest.spyOn(Date, "now").mockReturnValue(100_000);
    schedules.set("report", {
      ...task,
      _id: "report",
      prompt: undefined,
      timing: { type: "interval", minutes: 15 },
    });
    await expect(
      save.handler(ctx, {
        ...service,
        id: "report",
        name: "Report",
        timing: { type: "interval", minutes: 15 },
        prompt: "Now an Agent task",
      }),
    ).rejects.toThrow("Create a new schedule for an Agent task.");

    // Three other active tasks fill the limit.
    for (const id of ["b", "c", "d"]) schedules.set(id, { ...task, _id: id });
    task.state = "paused";
    await expect(
      setState.handler(ctx, {
        ...service,
        id: "task",
        state: "active",
        confirmedRevision: 0,
      }),
    ).rejects.toThrow("3 active Agent tasks");
  });
});
