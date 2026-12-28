// The queries every open chat subscribes to. Convex re-runs a query when
// anything it read changes, so reading the chat makes every chat write re-run
// them, for a row that nearly always does not exist.
jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));

import { get as getGoal } from "../agentGoals";
import { getForChat } from "../agentLocalAutoContinues";
import { listPending } from "../agentSteers";
import { list as listQueue } from "../queuedMessages";

type Fields = Record<string, unknown>;
type Tables = Record<string, Fields[]>;

const NOW = 1_800_000_000_000;
const HOUR_MS = 60 * 60 * 1000;
const RUN = "run-active";

const chat = (fields: Fields = {}) => ({
  id: "chat",
  user_id: "owner",
  active_trigger_run_id: RUN,
  ...fields,
});

/** A database that records which tables were read. */
function database(tables: Tables) {
  const reads: string[] = [];
  const query = (table: string) => ({
    withIndex: (_name: string, build: (q: unknown) => unknown) => {
      const tests: Array<(row: Fields) => boolean> = [];
      const q = {
        eq(field: string, value: unknown) {
          tests.push((row) => row[field] === value);
          return q;
        },
        gt(field: string, value: number) {
          tests.push((row) => Number(row[field]) > value);
          return q;
        },
      };
      build(q);
      const rows = () => {
        reads.push(table);
        return (tables[table] ?? []).filter((row) =>
          tests.every((test) => test(row)),
        );
      };
      const result = {
        order: () => result,
        first: async () => rows()[0] ?? null,
        unique: async () => {
          const found = rows();
          if (found.length > 1) throw new Error("not unique");
          return found[0] ?? null;
        },
        take: async (count: number) => rows().slice(0, count),
        collect: async () => rows(),
      };
      return result;
    },
  });
  return { db: { query }, reads };
}

async function run(fn: unknown, tables: Tables, caller: string | null) {
  const { db, reads } = database(tables);
  const answer = await (
    fn as { handler: (ctx: unknown, args: unknown) => Promise<unknown> }
  ).handler(
    {
      db,
      auth: {
        getUserIdentity: async () => (caller ? { subject: caller } : null),
      },
    },
    { chatId: "chat" },
  );
  return { answer, reads };
}

const queries = [
  {
    name: "agentSteers.listPending",
    fn: listPending,
    table: "agent_steers",
    empty: [],
    row: (chatId: string, userId: string) => ({
      id: "steer",
      chat_id: chatId,
      user_id: userId,
      run_id: RUN,
      text: "check the login form",
      created_at: NOW,
    }),
    shown: [expect.objectContaining({ id: "steer" })],
  },
  {
    name: "queuedMessages.list",
    fn: listQueue,
    table: "queued_messages",
    empty: [],
    row: (chatId: string, userId: string) => ({
      id: "queued",
      chat_id: chatId,
      user_id: userId,
      text: "then write the report",
      sent_at: NOW,
      created_at: NOW,
    }),
    shown: [expect.objectContaining({ id: "queued" })],
  },
  {
    name: "agentGoals.get",
    fn: getGoal,
    table: "agent_goals",
    empty: null,
    row: (chatId: string, userId: string) => ({
      chatId,
      userId,
      objective: "Find the marker",
    }),
    shown: expect.objectContaining({ objective: "Find the marker" }),
  },
  {
    name: "agentLocalAutoContinues.getForChat",
    fn: getForChat,
    table: "agent_local_auto_continues",
    empty: null,
    // Still running three hours after its stop, far outside the window of
    // recent stops. Stop must still reach that run.
    row: (chatId: string, userId: string) => ({
      stopped_run_id: "run-stopped",
      chat_id: chatId,
      user_id: userId,
      state: "started",
      stopped_at: Date.now() - 3 * HOUR_MS,
      continued_run_id: RUN,
    }),
    shown: {
      state: "started",
      stoppedRunId: "run-stopped",
      continuedRunId: RUN,
    },
  },
];

describe.each(queries)("$name", ({ fn, table, empty, row, shown }) => {
  it("does not read the chat when the chat has no row", async () => {
    const { answer, reads } = await run(
      fn,
      { chats: [chat()], [table]: [row("another-chat", "owner")] },
      "owner",
    );
    expect(answer).toEqual(empty);
    expect(reads).not.toContain("chats");
  });

  it("shows the owner an existing row", async () => {
    const { answer } = await run(
      fn,
      { chats: [chat()], [table]: [row("chat", "owner")] },
      "owner",
    );
    expect(answer).toEqual(shown);
  });

  // Rows under the caller's own ID pass the per-row user filters, so only the
  // chat's owner check can hide them.
  it.each([
    ["another user", [chat()], "outsider"],
    ["the owner of a chat being deleted", [chat({ deletion_started_at: NOW })]],
    ["a chat that does not exist", []],
  ])(
    "hides an existing row from %s",
    async (_case, chats, caller = "owner") => {
      for (const rowUser of ["owner", caller]) {
        const { answer } = await run(
          fn,
          { chats, [table]: [row("chat", rowUser)] },
          caller,
        );
        expect(answer).toEqual(empty);
      }
    },
  );

  it("answers a signed-out caller without reading anything", async () => {
    const { answer, reads } = await run(
      fn,
      { chats: [chat()], [table]: [row("chat", "owner")] },
      null,
    );
    expect(answer).toEqual(empty);
    expect(reads).toEqual([]);
  });
});

describe("agentGoals.get", () => {
  const goal = queries[2].row("chat", "owner");

  it("hides the goal of a suspended owner", async () => {
    const { answer } = await run(
      getGoal,
      {
        chats: [chat()],
        agent_goals: [goal],
        user_suspensions: [
          { user_id: "owner", status: "active", category: "security_abuse" },
        ],
      },
      "owner",
    );
    expect(answer).toBeNull();
  });

  it("answers an outsider with nothing, not an error, if two goals exist", async () => {
    const { answer } = await run(
      getGoal,
      { chats: [chat()], agent_goals: [goal, goal] },
      "outsider",
    );
    expect(answer).toBeNull();
  });
});
