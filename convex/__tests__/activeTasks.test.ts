import { beforeEach, describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("convex/values", () => ({
  v: new Proxy({}, { get: () => () => ({}) }),
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: () => undefined }));
jest.mock("../lib/logger", () => ({ convexLogger: { warn: jest.fn() } }));
const mockAssertAccess = jest.fn<() => Promise<void>>();
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: () => mockAssertAccess(),
}));

const { getActiveTasks, recordRunStep } =
  require("../activeTasks") as typeof import("../activeTasks");
const { deleteActiveRunStep } =
  require("../lib/activeRunSteps") as typeof import("../lib/activeRunSteps");

type Row = Record<string, unknown> & { _id: string };

const chat = (id: string, fields: Record<string, unknown> = {}): Row => ({
  _id: `row-${id}`,
  id,
  title: id,
  user_id: "owner",
  update_time: 1,
  ...fields,
});

function fixture(tables: Record<string, Row[]>, user: string | null = "owner") {
  const rows: Record<string, Row[]> = {
    chats: [],
    agent_goals: [],
    active_run_steps: [],
    browser_handoffs: [],
    subagent_runs: [],
    finding_sources: [],
    projects: [],
    ...tables,
  };
  const all = () => Object.values(rows).flat();
  const ctx = {
    auth: {
      getUserIdentity: async () => (user ? { subject: user } : null),
    },
    db: {
      get: async (id: string) => all().find((row) => row._id === id) ?? null,
      query: (table: string) => ({
        withIndex: (_index: string, build: (q: unknown) => unknown) => {
          const tests: Array<(row: Row) => boolean> = [];
          const q = {
            eq: (field: string, value: unknown) => {
              tests.push((row) => row[field] === value);
              return q;
            },
            gt: (field: string, value: string) => {
              tests.push((row) => String(row[field] ?? "") > value);
              return q;
            },
          };
          build(q);
          const matches = () =>
            rows[table].filter((row) => tests.every((test) => test(row)));
          const result = {
            order: () => result,
            first: async () => matches()[0] ?? null,
            unique: async () => matches()[0] ?? null,
            take: async (count: number) => matches().slice(0, count),
          };
          return result;
        },
      }),
      insert: async (table: string, value: Record<string, unknown>) => {
        rows[table].push({ _id: `${table}-${rows[table].length}`, ...value });
      },
      patch: async (id: string, value: Record<string, unknown>) => {
        Object.assign(
          all().find((row) => row._id === id)!,
          value,
        );
      },
      delete: async (id: string) => {
        for (const table of Object.keys(rows))
          rows[table] = rows[table].filter((row) => row._id !== id);
      },
    },
  };
  return {
    rows,
    ctx,
    list: () =>
      (getActiveTasks as any).handler(ctx, {}) as Promise<
        Array<Record<string, unknown>>
      >,
    record: (step?: string, runId = "run", chatId = "task") =>
      (recordRunStep as any).handler(ctx, {
        serviceKey: "key",
        chatId,
        runId,
        step,
      }) as Promise<string>,
  };
}

const step = (chatId: string, fields: Record<string, unknown> = {}): Row => ({
  _id: `step-${chatId}`,
  chat_id: chatId,
  user_id: "owner",
  run_id: "run",
  started_at: 100,
  ...fields,
});

describe("getActiveTasks", () => {
  beforeEach(() => mockAssertAccess.mockResolvedValue(undefined));

  it("lists the owner's running and waiting tasks, those needing them first", async () => {
    const f = fixture({
      chats: [
        chat("older", { active_trigger_run_id: "run", project_id: "p1" }),
        chat("newer", { active_trigger_run_id: "run" }),
        chat("question", {
          active_trigger_run_id: "run",
          active_agent_user_wait: {
            status: "waiting",
            questions: [
              { header: "Account", question: "Which account should I use?" },
            ],
          },
        }),
        chat("goal"),
        chat("idle"),
        chat("deleting", {
          active_trigger_run_id: "run",
          deletion_started_at: 1,
        }),
        chat("foreign", { active_trigger_run_id: "run", user_id: "other" }),
      ],
      agent_goals: [
        { _id: "g", userId: "owner", state: "needs_input", chatId: "goal" },
      ],
      projects: [{ _id: "p1", user_id: "owner", name: "Acme API review" }],
      active_run_steps: [
        step("older", { started_at: 100, step: "Listing mutations" }),
        step("newer", { started_at: 200 }),
        step("question", { started_at: 50, step: "Opening the login page" }),
      ],
    });

    expect(
      (await f.list()).map((task) => [
        task.id,
        task.detail,
        task.project_name,
        task.run_started_at,
      ]),
    ).toEqual([
      ["question", "Which account should I use?", undefined, 50],
      ["goal", "Goal needs your reply", undefined, undefined],
      ["newer", undefined, undefined, 200],
      ["older", "Listing mutations", "Acme API review", 100],
    ]);
  });

  it("does not show an earlier run's step or another user's project name", async () => {
    const f = fixture({
      chats: [
        chat("task", { active_trigger_run_id: "run-2", project_id: "p1" }),
      ],
      projects: [{ _id: "p1", user_id: "other", name: "Private" }],
      active_run_steps: [step("task", { run_id: "run-1", step: "Old step" })],
    });
    const [task] = await f.list();
    expect(task).not.toHaveProperty("detail");
    expect(task).not.toHaveProperty("run_started_at");
    expect(task).not.toHaveProperty("project_name");
  });

  it.each([
    [
      "the Agent's reason",
      { justification: "Send one\n test request.", operation: "file_edit" },
      "Send one test request",
    ],
    [
      "only the purpose after a host warning",
      {
        justification:
          "This can change your computer.\n\nAgent's stated purpose: Install nmap",
      },
      "Install nmap",
    ],
    ["the step when no reason was given", {}, "Probing /login"],
    [
      "the action when a subagent gave no reason",
      { sourceAgentId: "child", operation: "file_write" },
      "Change a file",
    ],
  ])("describes an approval with %s", async (_name, request, expected) => {
    const f = fixture({
      chats: [
        chat("task", {
          active_trigger_run_id: "run",
          active_agent_approval_pending: true,
          active_agent_approval_request: request,
        }),
      ],
      active_run_steps: [step("task", { step: "Probing /login" })],
    });
    const [task] = await f.list();
    expect(task.detail).toBe(expected);
    // The full request, with its command and file paths, stays on the server.
    expect(task).not.toHaveProperty("active_agent_approval_request");
  });

  it("is empty for a signed-out or banned user", async () => {
    const tables = { chats: [chat("task", { active_trigger_run_id: "run" })] };
    expect(await fixture(tables, null).list()).toEqual([]);
    mockAssertAccess.mockRejectedValue(new Error("suspended"));
    expect(await fixture(tables).list()).toEqual([]);
  });
});

describe("recordRunStep", () => {
  it("keeps the run's start time across steps and restarts it for a new run", async () => {
    const now = jest.spyOn(Date, "now");
    const f = fixture({
      chats: [chat("task", { active_trigger_run_id: "run" })],
    });
    now.mockReturnValue(1_000);
    expect(await f.record()).toBe("recorded");
    now.mockReturnValue(2_000);
    await f.record("Checking DNS");
    expect(f.rows.active_run_steps).toEqual([
      expect.objectContaining({ started_at: 1_000, step: "Checking DNS" }),
    ]);

    f.rows.chats[0].active_trigger_run_id = "run-2";
    now.mockReturnValue(3_000);
    expect(await f.record("Late step", "run")).toBe("stale");
    await f.record(undefined, "run-2");
    expect(f.rows.active_run_steps).toEqual([
      expect.objectContaining({
        run_id: "run-2",
        started_at: 3_000,
        step: undefined,
      }),
    ]);
    now.mockRestore();
  });

  it("cannot bring a step back after the run let go of the chat", async () => {
    const f = fixture({
      chats: [chat("task", { active_trigger_run_id: "run" })],
    });
    await f.record("Checking DNS");
    f.rows.chats[0].active_trigger_run_id = undefined;
    await deleteActiveRunStep(f.ctx as never, "task");
    expect(await f.record("Late step")).toBe("stale");
    expect(f.rows.active_run_steps).toEqual([]);
  });
});
