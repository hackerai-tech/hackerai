import { describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("convex/values", () => ({
  v: new Proxy({}, { get: () => () => ({}) }),
  ConvexError: class ConvexError extends Error {
    constructor(readonly data: { code: string; message: string }) {
      super(data.message);
    }
  },
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: (key: string) => {
    if (key !== "service-key") throw new Error("Unauthorized");
  },
}));

const steers = require("../agentSteers") as typeof import("../agentSteers");
const queue =
  require("../queuedMessages") as typeof import("../queuedMessages");
const { retireQueuedMessage } =
  require("../lib/queuedMessages") as typeof import("../lib/queuedMessages");
const {
  deleteAgentSteersForChat,
  recordRunUserWords,
  retireSavedSteers,
  withoutWithdrawnSteers,
} = require("../lib/agentSteers") as typeof import("../lib/agentSteers");

type Row = Record<string, unknown> & { _id: string };

function fixture(user = "owner") {
  let nextId = 0;
  const rows: Record<string, Row[]> = {
    chats: [
      {
        _id: "chat-row",
        id: "chat",
        user_id: "owner",
        active_trigger_run_id: "run-1",
      },
      { _id: "other-chat-row", id: "other-chat", user_id: "someone-else" },
    ],
    agent_steers: [],
    queued_messages: [],
    agent_goals: [],
    agent_queue_settings: [],
    user_deletion_fences: [],
  };
  const select = (table: string, equals: Record<string, unknown>) =>
    rows[table].filter((row) =>
      Object.entries(equals).every(([field, value]) => row[field] === value),
    );
  const ctx = {
    auth: {
      getUserIdentity: async () => (user ? { subject: user } : null),
    },
    db: {
      query: (table: string) => ({
        withIndex: (
          _name: string,
          build: (q: {
            eq: (field: string, value: unknown) => unknown;
          }) => void,
        ) => {
          const equals: Record<string, unknown> = {};
          const ranges: Array<(row: Row) => boolean> = [];
          // Like Convex, a range only matches rows that have the field.
          const inRange =
            (field: string, test: (value: number) => boolean) => (row: Row) =>
              typeof row[field] === "number" && test(row[field] as number);
          const q = {
            eq(field: string, value: unknown) {
              equals[field] = value;
              return q;
            },
            gte(field: string, value: number) {
              ranges.push(inRange(field, (current) => current >= value));
              return q;
            },
            lt(field: string, value: number) {
              ranges.push(inRange(field, (current) => current < value));
              return q;
            },
          };
          build(q as never);
          const matches = () => {
            const rows = select(table, equals).filter((row) =>
              ranges.every((range) => range(row)),
            );
            // Like Convex, this index returns the queue in send order.
            return _name === "by_chat_and_sent"
              ? rows.sort((a, b) => Number(a.sent_at) - Number(b.sent_at))
              : rows;
          };
          return {
            first: async () => matches()[0] ?? null,
            take: async (count: number) => matches().slice(0, count),
          };
        },
      }),
      insert: async (table: string, value: Record<string, unknown>) => {
        rows[table].push({ _id: `steer-row-${++nextId}`, ...value });
      },
      patch: async (id: string, value: Record<string, unknown>) => {
        const row = Object.values(rows)
          .flat()
          .find((entry) => entry._id === id);
        if (!row) throw new Error("missing row");
        Object.assign(row, value);
      },
      delete: async (id: string) => {
        for (const table of Object.keys(rows))
          rows[table] = rows[table].filter((row) => row._id !== id);
      },
    },
  };
  const create = (id: string, text = `message ${id}`, chatId = "chat") =>
    steers.create.handler(ctx as never, { chatId, id, text, sentAt: 1_000 });
  const claim = (runId = "run-1") =>
    steers.claimForBackend.handler(ctx as never, {
      serviceKey: "service-key",
      userId: "owner",
      chatId: "chat",
      runId,
    });
  const withdraw = (id: string) =>
    steers.withdraw.handler(ctx as never, { chatId: "chat", id });
  const enqueue = (
    id: string,
    text = `queued ${id}`,
    sentAt = 1_000,
    settings: { agentPermissionMode: string; sandboxPreference?: string } = {
      agentPermissionMode: "full_access",
      sandboxPreference: "e2b",
    },
  ) =>
    queue.enqueue.handler(
      ctx as never,
      {
        chatId: "chat",
        id,
        text,
        sentAt,
        settings,
      } as never,
    );
  const listQueue = () =>
    queue.list.handler(ctx as never, { chatId: "chat" }) as Promise<
      Array<{ id: string; text: string; fromSteer: boolean }>
    >;
  const listPending = () =>
    steers.listPending.handler(ctx as never, { chatId: "chat" });
  const change = (args: {
    id: string;
    kind?: "steer" | "queue";
    action: "begin" | "save" | "cancel" | "remove";
    editId?: string;
    previousEditId?: string;
    text?: string;
    chatId?: string;
  }) =>
    steers.changePending.handler(ctx as never, {
      chatId: "chat",
      kind: "steer",
      ...args,
    });
  return {
    rows,
    ctx,
    create,
    claim,
    withdraw,
    enqueue,
    listQueue,
    listPending,
    change,
  };
}

// The finished run's state as the worker leaves it before onSuccess.
const finished = (f: ReturnType<typeof fixture>, finishReason = "stop") => {
  f.rows.chats[0].active_trigger_run_id = undefined;
  f.rows.chats[0].finish_reason = finishReason;
};
const claimNext = (f: ReturnType<typeof fixture>, runId = "run-1") =>
  queue.claimNextForDispatch.handler(f.ctx as never, {
    serviceKey: "service-key",
    chatId: "chat",
    userId: "owner",
    completedRunId: runId,
  });

describe("agent steers", () => {
  it("returns a claimed steer again so a lost response cannot lose it", async () => {
    const { create, claim, rows } = fixture();
    expect(await create("a", "  check the login form first  ")).toBe("pending");
    const steer = {
      id: "a",
      text: "check the login form first",
      createdAt: expect.any(Number),
    };
    expect(await claim()).toEqual([steer]);
    expect(await claim()).toEqual([steer]);
    expect(rows.agent_steers).toHaveLength(1);
    expect(rows.agent_steers[0].claimed_at).toEqual(expect.any(Number));
  });

  it("does not hand a steer to a run that is not the chat's active run", async () => {
    const { create, claim, rows } = fixture();
    await create("a");
    expect(await claim("run-old")).toEqual([]);
    // The run that replaced the target cannot read another run's steer.
    rows.chats[0].active_trigger_run_id = "run-2";
    expect(await claim("run-2")).toEqual([]);
    expect(rows.agent_steers).toHaveLength(1);
  });

  it("lets either the run or a withdrawal take a steer, never both", async () => {
    const claimedFirst = fixture();
    await claimedFirst.create("a");
    await claimedFirst.claim();
    expect(await claimedFirst.withdraw("a")).toEqual({
      outcome: "not_found",
    });

    const withdrawnFirst = fixture();
    await withdrawnFirst.create("a", "use the staging host");
    expect(await withdrawnFirst.withdraw("a")).toEqual({
      outcome: "withdrawn",
      text: "use the staging host",
    });
    expect(await withdrawnFirst.claim()).toEqual([]);
  });

  it("returns a steer the ended run claimed but never saved", async () => {
    const { create, claim, withdraw, rows, ctx } = fixture();
    await create("a", "also check X");
    await claim();
    rows.chats[0].active_trigger_run_id = undefined;
    const pending = await steers.listPending.handler(ctx as never, {
      chatId: "chat",
    });
    expect(pending).toEqual([
      expect.objectContaining({ id: "a", sentAt: 1_000 }),
    ]);
    expect(await withdraw("a")).toEqual({
      outcome: "withdrawn",
      text: "also check X",
    });
  });

  it("asks the client to queue when no run is active", async () => {
    const { create, rows } = fixture();
    rows.chats[0].active_trigger_run_id = undefined;
    expect(await create("a")).toBe("no_active_run");
    expect(rows.agent_steers).toEqual([]);
  });

  it("rejects steers into another user's chat and other users' withdrawals", async () => {
    const { create } = fixture();
    await expect(create("a", "text", "other-chat")).rejects.toThrow(
      "Chat not found",
    );

    const owner = fixture();
    await owner.create("a");
    const intruder = fixture("intruder");
    intruder.rows.agent_steers = owner.rows.agent_steers;
    expect(await intruder.withdraw("a")).toEqual({ outcome: "not_found" });
    expect(owner.rows.agent_steers).toHaveLength(1);
  });

  it("returns pending steers oldest first and caps how many can wait", async () => {
    const { create, ctx } = fixture();
    const now = jest.spyOn(Date, "now");
    for (let index = 0; index < 10; index++) {
      now.mockReturnValue(1_000 - index);
      await create(`s${index}`);
    }
    await expect(create("overflow")).rejects.toThrow(
      "Wait for the Agent to read your earlier messages.",
    );
    now.mockRestore();
    const pending = await steers.listPending.handler(ctx as never, {
      chatId: "chat",
    });
    expect(pending.map((steer) => steer.id).slice(0, 2)).toEqual(["s9", "s8"]);
  });

  it("removes unread steers when the chat is deleted", async () => {
    const { create, ctx, rows } = fixture();
    await create("a");
    await create("b");
    await deleteAgentSteersForChat(ctx as never, "chat");
    expect(rows.agent_steers).toEqual([]);
  });

  it("retires a steer when a saved response shows it, so it is never queued again", async () => {
    const { create, claim, withdraw, rows, ctx } = fixture();
    await create("a", "use staging");
    await create("b", "also check X");
    await claim();
    await retireSavedSteers(ctx as never, {
      chatId: "chat",
      userId: "owner",
      parts: [
        { type: "text", text: "Switching." },
        {
          type: "data-agent-steer",
          id: "a",
          data: { id: "a", text: "use staging" },
        },
      ],
    });
    rows.chats[0].active_trigger_run_id = undefined;
    expect(await withdraw("a")).toEqual({ outcome: "not_found" });
    expect(await withdraw("b")).toEqual({
      outcome: "withdrawn",
      text: "also check X",
    });
  });

  it("does not retire another user's steer from a saved response", async () => {
    const { create, ctx, rows } = fixture();
    await create("a");
    await retireSavedSteers(ctx as never, {
      chatId: "chat",
      userId: "intruder",
      parts: [
        { type: "data-agent-steer", id: "a", data: { id: "a", text: "x" } },
      ],
    });
    expect(rows.agent_steers).toHaveLength(1);
  });

  it("drops a withdrawn steer from a save that arrives after Stop", async () => {
    const { create, claim, withdraw, rows, ctx } = fixture();
    await create("a", "use staging");
    await claim();
    // Stop cleared the run before its worker saved the response.
    rows.chats[0].active_trigger_run_id = undefined;
    expect(await withdraw("a")).toEqual({
      outcome: "withdrawn",
      text: "use staging",
    });
    const steerPart = {
      type: "data-agent-steer",
      id: "a",
      data: { id: "a", text: "use staging" },
    };
    const saved = await withoutWithdrawnSteers(ctx as never, {
      chatId: "chat",
      userId: "owner",
      parts: [{ type: "text", text: "Partial answer" }, steerPart],
    });
    expect(saved).toEqual([{ type: "text", text: "Partial answer" }]);
    expect(await withdraw("a")).toEqual({ outcome: "not_found" });
  });

  it("clears settled steers after their tombstone expires", async () => {
    const { create, withdraw, rows } = fixture();
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    await create("a");
    rows.chats[0].active_trigger_run_id = undefined;
    await withdraw("a");
    rows.chats[0].active_trigger_run_id = "run-1";
    // Still kept within the Agent run cap, so a late save is still dropped.
    now.mockReturnValue(1_000 + 6 * 60 * 60 * 1000);
    await create("b");
    expect(rows.agent_steers.map((row) => row.id)).toEqual(["a", "b"]);
    now.mockReturnValue(1_000 + 8 * 60 * 60 * 1000);
    // A run that waits for its user that long still needs what it was told.
    await create("c");
    expect(rows.agent_steers.map((row) => row.id)).toEqual(["a", "b", "c"]);
    rows.chats[0].active_trigger_run_id = "run-2";
    await create("d");
    now.mockRestore();
    expect(rows.agent_steers.map((row) => row.id)).toEqual(["b", "c", "d"]);
  });

  it("finds open steers behind a full window of recent settled rows", async () => {
    const { create, claim, rows, ctx } = fixture();
    const now = Date.now();
    for (let index = 0; index < 100; index++)
      rows.agent_steers.push({
        _id: `settled-${index}`,
        id: `settled-${index}`,
        chat_id: "chat",
        user_id: "owner",
        run_id: "run-1",
        text: "earlier",
        created_at: now,
        saved_at: now,
        settled_at: now,
      });
    expect(await create("open", "use staging")).toBe("pending");
    expect(
      await steers.listPending.handler(ctx as never, { chatId: "chat" }),
    ).toEqual([expect.objectContaining({ id: "open" })]);
    expect(await claim()).toEqual([
      { id: "open", text: "use staging", createdAt: expect.any(Number) },
    ]);
    for (let index = 1; index < 10; index++) await create(`more-${index}`);
    await expect(create("overflow")).rejects.toThrow(
      "Wait for the Agent to read your earlier messages.",
    );
  });

  it("reports every deletion batch that deleted steers, so the chat is deleted only after them", async () => {
    const { create, ctx, rows } = fixture();
    for (let index = 0; index < 100; index++)
      rows.agent_steers.push({
        _id: `old-${index}`,
        id: `old-${index}`,
        chat_id: "chat",
        user_id: "owner",
        run_id: "run-1",
        text: "x",
        created_at: 0,
        settled_at: Date.now(),
      });
    await create("last");
    expect(await deleteAgentSteersForChat(ctx as never, "chat")).toBe(true);
    expect(rows.agent_steers).toHaveLength(1);
    expect(await deleteAgentSteersForChat(ctx as never, "chat")).toBe(true);
    expect(await deleteAgentSteersForChat(ctx as never, "chat")).toBe(false);
    expect(rows.agent_steers).toEqual([]);
  });

  it("moves a withdrawn steer into the queue under its own ID, once", async () => {
    const { create, withdraw, rows, listQueue } = fixture();
    await create("a", "use staging");
    rows.chats[0].active_trigger_run_id = undefined;
    await withdraw("a");
    // Same ID: saving it as a user message later retires this queued row.
    expect(await listQueue()).toEqual([
      expect.objectContaining({
        id: "a",
        text: "use staging",
        fromSteer: true,
      }),
    ]);
    expect(await withdraw("a")).toEqual({ outcome: "not_found" });
    expect(rows.queued_messages).toHaveLength(1);
  });

  it("returns an unread steer even when the queue is full", async () => {
    const { create, withdraw, enqueue, rows, listQueue } = fixture();
    await create("steer", "use staging");
    for (let index = 0; index < 10; index++) await enqueue(`q${index}`);
    await expect(enqueue("overflow")).rejects.toThrow(
      "Please wait for queued messages to send before adding more.",
    );
    rows.chats[0].active_trigger_run_id = undefined;
    await withdraw("steer");
    expect((await listQueue()).map((row) => row.id)).toContain("steer");
  });

  it("takes a steered queued message out of the queue in the same write", async () => {
    const { ctx, enqueue, rows, listQueue } = fixture();
    await enqueue("queued", "check the login form");
    await enqueue("edited", "old text");
    const steer = (id: string, queuedId: string, text: string) =>
      steers.create.handler(ctx as never, {
        chatId: "chat",
        id,
        text,
        sentAt: 1_000,
        queuedId,
      });
    expect(await steer("s1", "queued", "check the login form")).toBe("pending");
    // Edited after the steer left: the newer text stays queued.
    rows.queued_messages.find((row) => row.id === "edited")!.text = "new text";
    await expect(steer("s2", "edited", "old text")).rejects.toThrow(
      "message changed",
    );
    expect(
      (
        await steers.claimForBackend.handler(ctx as never, {
          serviceKey: "service-key",
          userId: "owner",
          chatId: "chat",
          runId: "run-1",
        })
      ).map((item) => item.text),
    ).toEqual(["check the login form"]);
    expect((await listQueue()).map((row) => row.text)).toEqual(["new text"]);
  });

  it("keeps each account's queue private", async () => {
    const owner = fixture();
    await owner.enqueue("a", "private");
    const intruder = fixture("intruder");
    intruder.rows.queued_messages = owner.rows.queued_messages;
    expect(
      await queue.list.handler(intruder.ctx as never, { chatId: "chat" }),
    ).toEqual([]);
    await queue.update.handler(intruder.ctx as never, {
      chatId: "chat",
      id: "a",
      text: "changed",
    });
    await queue.remove.handler(intruder.ctx as never, {
      chatId: "chat",
      id: "a",
    });
    await expect(intruder.enqueue("b")).rejects.toThrow("Chat not found");
    expect(owner.rows.queued_messages).toEqual([
      expect.objectContaining({ id: "a", text: "private" }),
    ]);
  });

  it("stores queued file parts without expiring URLs or local paths", async () => {
    const { ctx, rows } = fixture();
    await queue.enqueue.handler(ctx as never, {
      chatId: "chat",
      id: "earlier",
      text: "",
      sentAt: 1_000,
      files: [
        {
          type: "file",
          fileId: "file-1",
          name: "scan.txt",
          mediaType: "text/plain",
          size: 4,
          url: "https://expiring.example/scan.txt",
          localPath: "/Users/me/scan.txt",
        },
      ],
    });
    expect(rows.queued_messages[0].files).toEqual([
      {
        type: "file",
        fileId: "file-1",
        name: "scan.txt",
        mediaType: "text/plain",
        size: 4,
      },
    ]);
  });

  it("retires a queued message when its user message is saved, only for its owner", async () => {
    const { ctx, enqueue, listQueue } = fixture();
    await enqueue("a");
    await retireQueuedMessage(ctx as never, {
      id: "a",
      chatId: "chat",
      userId: "intruder",
      text: "queued a",
    });
    expect(await listQueue()).toHaveLength(1);
    await retireQueuedMessage(ctx as never, {
      id: "a",
      chatId: "chat",
      userId: "owner",
      text: "queued a",
    });
    expect(await listQueue()).toEqual([]);
  });

  describe("server dispatch of the next queued message", () => {
    it("claims the oldest message once, after unread steers join in send order", async () => {
      const f = fixture();
      await f.enqueue("queued-later", "later", 5_000);
      // Sent before the queued message but never read by the run.
      await steers.create.handler(f.ctx as never, {
        chatId: "chat",
        id: "unread",
        text: "use staging",
        sentAt: 1_000,
        settings: {
          agentPermissionMode: "full_access",
          sandboxPreference: "e2b",
        },
      });
      finished(f);
      expect(await claimNext(f)).toEqual(
        expect.objectContaining({ id: "unread", text: "use staging" }),
      );
      // A late save of the finished run must not show the steer again.
      expect(f.rows.agent_steers[0].withdrawn_at).toEqual(expect.any(Number));
      // Already being sent: a repeat callback claims nothing.
      expect(await claimNext(f)).toBeNull();
      expect(await f.listQueue()).toEqual([
        expect.objectContaining({
          id: "unread",
          dispatchClaimedAt: expect.any(Number),
        }),
        expect.objectContaining({ id: "queued-later" }),
      ]);
    });

    it("leaves the queue to the user when the run did not finish normally", async () => {
      for (const setup of [
        (f: ReturnType<typeof fixture>) => finished(f, "length"),
        (f: ReturnType<typeof fixture>) => {
          finished(f);
          f.rows.chats[0].canceled_at = 1;
        },
        (f: ReturnType<typeof fixture>) => {
          finished(f);
          f.rows.chats[0].active_agent_user_wait = { toolCallId: "t" };
        },
        (f: ReturnType<typeof fixture>) => {
          finished(f);
          f.rows.chats[0].active_trigger_run_id = "run-user-started";
        },
        (f: ReturnType<typeof fixture>) => {
          finished(f);
          f.rows.agent_goals.push({
            _id: "goal",
            chatId: "chat",
            state: "running",
          });
        },
      ]) {
        const f = fixture();
        await f.enqueue("q");
        setup(f);
        expect(await claimNext(f)).toBeNull();
      }
    });

    it("never sends a message whose Desktop attachment exists only in one browser", async () => {
      const f = fixture();
      await queue.enqueue.handler(f.ctx as never, {
        chatId: "chat",
        id: "local",
        text: "see file",
        sentAt: 1,
        files: [
          {
            type: "file",
            name: "a.txt",
            mediaType: "text/plain",
            size: 1,
            storage: "local-desktop",
          },
        ],
      });
      finished(f);
      expect(await claimNext(f)).toBeNull();
    });

    it("releases a claim only for the dispatch that holds it, and expires stale claims", async () => {
      const f = fixture();
      await f.enqueue("q");
      finished(f);
      const now = jest.spyOn(Date, "now").mockReturnValue(10_000);
      await claimNext(f);
      const release = (runId: string) =>
        queue.releaseDispatch.handler(f.ctx as never, {
          serviceKey: "service-key",
          chatId: "chat",
          userId: "owner",
          id: "q",
          completedRunId: runId,
        });
      await release("run-other");
      expect(f.rows.queued_messages[0].dispatch_claimed_at).toBe(10_000);
      // A dispatcher that died: the claim lapses and the next finish retries.
      now.mockReturnValue(10_000 + 3 * 60 * 1000);
      expect(await claimNext(f, "run-1")).toEqual(
        expect.objectContaining({ id: "q" }),
      );
      await release("run-1");
      now.mockRestore();
      expect(f.rows.queued_messages[0].dispatch_claimed_at).toBeUndefined();
    });

    it("keeps a claimed row through the message save until the run is attached", async () => {
      const f = fixture();
      await f.enqueue("q");
      finished(f);
      await claimNext(f);
      // The dispatcher saved the user message: the row still holds the queue.
      await retireQueuedMessage(f.ctx as never, {
        id: "q",
        chatId: "chat",
        userId: "owner",
        text: "queued q",
      });
      expect(f.rows.queued_messages).toHaveLength(1);
      // A row queued meanwhile with an earlier send time is not claimed too.
      await f.enqueue("earlier", "earlier", 0);
      expect(await claimNext(f, "run-1")).toBeNull();
      await queue.completeDispatch.handler(f.ctx as never, {
        serviceKey: "service-key",
        chatId: "chat",
        userId: "owner",
        id: "q",
        completedRunId: "run-1",
      });
      expect(f.rows.queued_messages.map((row) => row.id)).toEqual(["earlier"]);
    });

    it("never hands an expired claim to a late dispatcher", async () => {
      const f = fixture();
      await f.enqueue("q");
      finished(f);
      const now = jest.spyOn(Date, "now").mockReturnValue(10_000);
      await claimNext(f);
      const read = () =>
        queue.getClaimedForDispatch.handler(f.ctx as never, {
          serviceKey: "service-key",
          chatId: "chat",
          userId: "owner",
          id: "q",
          completedRunId: "run-1",
        });
      expect(await read()).toEqual(expect.objectContaining({ id: "q" }));
      now.mockReturnValue(10_000 + 3 * 60 * 1000);
      expect(await read()).toBeNull();
      now.mockRestore();
    });

    it("refuses to remove or edit a row the server is sending", async () => {
      const f = fixture();
      await f.enqueue("q", "original");
      finished(f);
      await claimNext(f);
      await expect(
        queue.remove.handler(f.ctx as never, { chatId: "chat", id: "q" }),
      ).rejects.toThrow("This message is already being sent.");
      await expect(
        queue.update.handler(f.ctx as never, {
          chatId: "chat",
          id: "q",
          text: "changed",
        }),
      ).rejects.toThrow("This message is already being sent.");
      expect(f.rows.queued_messages).toEqual([
        expect.objectContaining({ id: "q", text: "original" }),
      ]);
    });

    it("leaves a message for the browser unless the user's settings allow unattended work", async () => {
      for (const settings of [
        undefined,
        { agentPermissionMode: "ask_approval", sandboxPreference: "e2b" },
        { agentPermissionMode: "auto_review", sandboxPreference: "e2b" },
      ]) {
        const f = fixture();
        await queue.enqueue.handler(
          f.ctx as never,
          {
            chatId: "chat",
            id: "q",
            text: "new task",
            sentAt: 1,
            ...(settings ? { settings } : {}),
          } as never,
        );
        finished(f);
        expect(await claimNext(f)).toBeNull();
      }
    });

    it("holds every waiting message once the user switches to approvals", async () => {
      const f = fixture();
      // Any number of waiting rows, in any order, follow one write.
      for (let n = 0; n < 600; n++)
        f.rows.queued_messages.push({
          _id: `extra-${n}`,
          id: `extra-${n}`,
          chat_id: `chat-${n}`,
          user_id: "owner",
          text: "x",
          sent_at: 1,
          created_at: 1,
        });
      await f.enqueue("q");
      await queue.applySettings.handler(
        f.ctx as never,
        {
          settings: { agentPermissionMode: "ask_approval" },
        } as never,
      );
      finished(f);
      expect(await claimNext(f)).toBeNull();
      // Switching back lets the server send again.
      await queue.applySettings.handler(
        f.ctx as never,
        {
          settings: { agentPermissionMode: "full_access" },
        } as never,
      );
      expect(await claimNext(f)).toEqual(expect.objectContaining({ id: "q" }));
    });

    it("keeps one user's settings from deciding another user's sends", async () => {
      const f = fixture();
      await f.enqueue("q");
      f.rows.agent_queue_settings.push({
        _id: "other-settings",
        user_id: "someone-else",
        settings: { agentPermissionMode: "ask_approval" },
        updated_at: 2,
      });
      finished(f);
      expect(await claimNext(f)).toEqual(expect.objectContaining({ id: "q" }));
    });

    it("uses the settings a steer was sent under when it returns to the queue", async () => {
      const f = fixture();
      await f.enqueue("q");
      await steers.create.handler(
        f.ctx as never,
        {
          chatId: "chat",
          id: "s",
          text: "steer",
          sentAt: 2,
          settings: { agentPermissionMode: "ask_approval" },
        } as never,
      );
      finished(f);
      expect(await claimNext(f)).toBeNull();
    });
  });
});

describe("editing unread steers and queued messages", () => {
  it("lets either the run's claim or an edit take an unread steer, never both", async () => {
    const f = fixture();
    await f.create("read", "use staging");
    await f.claim();
    expect(
      await f.change({
        id: "read",
        action: "begin",
        editId: "edit-1",
        text: "use staging",
      }),
    ).toBe("unavailable");
    expect(f.rows.agent_steers[0].edit_id).toBeUndefined();

    await f.create("held", "check X");
    expect(
      await f.change({
        id: "held",
        action: "begin",
        editId: "edit-2",
        text: "check X",
      }),
    ).toBe("ok");
    // The claimed steer still replays; the held one is not read.
    expect((await f.claim()).map((steer) => steer.id)).toEqual(["read"]);
    expect(
      await f.change({
        id: "held",
        action: "save",
        editId: "edit-2",
        text: "  check Y  ",
      }),
    ).toBe("ok");
    expect(await f.claim()).toEqual([
      expect.objectContaining({ id: "read", text: "use staging" }),
      { id: "held", text: "check Y", createdAt: expect.any(Number) },
    ]);
    expect(f.rows.agent_steers).toHaveLength(2);
  });

  it("keeps a held steer through the run's end, then lets recovery queue the saved text", async () => {
    const f = fixture();
    await f.enqueue("later", "then write the report", 5_000);
    await f.create("s", "use staging");
    await f.change({
      id: "s",
      action: "begin",
      editId: "edit-1",
      text: "use staging",
    });
    finished(f);
    // Neither the end-of-run send nor the browser's withdrawal moves it.
    expect(await claimNext(f)).toBeNull();
    expect(await f.withdraw("s")).toEqual({ outcome: "not_found" });
    expect((await f.listQueue()).map((row) => row.id)).toEqual(["later"]);
    expect(await f.listPending()).toEqual([
      {
        id: "s",
        text: "use staging",
        runId: "run-1",
        sentAt: 1_000,
        editId: "edit-1",
      },
    ]);

    expect(
      await f.change({
        id: "s",
        action: "save",
        editId: "edit-1",
        text: "use production",
      }),
    ).toBe("ok");
    const [released] = await f.listPending();
    expect(released).not.toHaveProperty("editId");
    expect(await f.withdraw("s")).toEqual({
      outcome: "withdrawn",
      text: "use production",
    });
    // Sent before the queued message, so it goes first, once.
    expect(await claimNext(f)).toEqual(
      expect.objectContaining({
        id: "s",
        text: "use production",
        sentAt: 1_000,
        fromSteer: true,
      }),
    );
    expect(f.rows.queued_messages.map((row) => row.id).sort()).toEqual([
      "later",
      "s",
    ]);
  });

  it("cancels an edit with the original text and lets the run read it", async () => {
    const f = fixture();
    await f.create("s", "use staging");
    const edit = { id: "s", editId: "edit-1" };
    await f.change({ ...edit, action: "begin", text: "use staging" });
    expect(await f.change({ ...edit, action: "cancel" })).toBe("ok");
    expect(await f.change({ ...edit, action: "cancel" })).toBe("unavailable");
    expect(await f.claim()).toEqual([
      { id: "s", text: "use staging", createdAt: expect.any(Number) },
    ]);
  });

  it("removes an unread steer without queuing it, and drops it from a late save", async () => {
    const f = fixture();
    await f.create("s", "use staging");
    await f.change({
      id: "s",
      action: "begin",
      editId: "edit-1",
      text: "use staging",
    });
    // Only the edit holding it may remove it.
    expect(await f.change({ id: "s", action: "remove" })).toBe("unavailable");
    expect(
      await f.change({ id: "s", action: "remove", editId: "edit-2" }),
    ).toBe("unavailable");
    expect(
      await f.change({ id: "s", action: "remove", editId: "edit-1" }),
    ).toBe("ok");
    // One nobody edits can be removed directly.
    await f.create("t", "also check X");
    expect(await f.change({ id: "t", action: "remove" })).toBe("ok");

    expect(await f.listPending()).toEqual([]);
    expect(await f.claim()).toEqual([]);
    finished(f);
    expect(await claimNext(f)).toBeNull();
    expect(f.rows.queued_messages).toEqual([]);
    const steerPart = {
      type: "data-agent-steer",
      id: "s",
      data: { id: "s", text: "use staging" },
    };
    expect(
      await withoutWithdrawnSteers(f.ctx as never, {
        chatId: "chat",
        userId: "owner",
        parts: [steerPart],
      }),
    ).toEqual([]);
  });

  it("lets only the current editor change a held row, and a reloaded editor take it back", async () => {
    const f = fixture();
    await f.create("s", "use staging");
    const begin = (
      editId: string,
      previousEditId?: string,
      text = "use staging",
    ) => f.change({ id: "s", action: "begin", editId, previousEditId, text });
    expect(await begin("edit-1")).toBe("ok");
    // A retried begin whose first response was lost.
    expect(await begin("edit-1")).toBe("ok");
    // Another tab that did not know about the hold.
    expect(await begin("edit-2")).toBe("unavailable");
    // A resume that started from text that has since changed.
    expect(await begin("edit-2", "edit-1", "older text")).toBe("unavailable");
    expect(await begin("edit-2", "edit-1")).toBe("ok");
    for (const action of ["save", "cancel", "remove"] as const)
      expect(
        await f.change({ id: "s", action, editId: "edit-1", text: "stale" }),
      ).toBe("unavailable");
    expect(
      await f.change({
        id: "s",
        action: "save",
        editId: "edit-2",
        text: "use production",
      }),
    ).toBe("ok");
    expect(f.rows.agent_steers[0]).toEqual(
      expect.objectContaining({
        id: "s",
        run_id: "run-1",
        sent_at: 1_000,
        text: "use production",
        edit_id: undefined,
      }),
    );
  });

  it("refuses a stale browser send during and after an edit, including removal", async () => {
    const f = fixture();
    await f.enqueue("q", "Tuesday");
    const edit = { id: "q", kind: "queue" as const, editId: "edit-1" };
    const stale = () =>
      retireQueuedMessage(f.ctx as never, {
        id: "q",
        userId: "owner",
        chatId: "chat",
        text: "Tuesday",
      });
    await f.change({ ...edit, action: "begin", text: "Tuesday" });
    await expect(stale()).rejects.toThrow("message changed");
    await f.change({ ...edit, action: "save", text: "Wednesday" });
    await expect(stale()).rejects.toThrow("message changed");
    expect(await f.listQueue()).toEqual([
      expect.objectContaining({ text: "Wednesday" }),
    ]);
    await f.change({ id: "q", kind: "queue", action: "remove" });
    await expect(
      steers.create.handler(f.ctx as never, {
        chatId: "chat",
        id: "s",
        text: "Tuesday",
        sentAt: 1000,
        queuedId: "q",
        requireQueued: true,
      }),
    ).rejects.toThrow("message changed");
    expect(await f.claim()).toEqual([]);
  });

  it("holds a queued message being edited from legacy edits, steering and server sends", async () => {
    const f = fixture();
    await f.enqueue("q", "original");
    const edit = { id: "q", kind: "queue" as const, editId: "edit-1" };
    expect(await f.change({ ...edit, action: "begin", text: "original" })).toBe(
      "ok",
    );
    expect(await f.listQueue()).toEqual([
      expect.objectContaining({ id: "q", editId: "edit-1" }),
    ]);
    await expect(
      queue.update.handler(f.ctx as never, {
        chatId: "chat",
        id: "q",
        text: "changed elsewhere",
      }),
    ).rejects.toThrow("This message is being edited.");
    await expect(
      queue.remove.handler(f.ctx as never, { chatId: "chat", id: "q" }),
    ).rejects.toThrow("This message is being edited.");
    const steerQueued = (id: string, queuedId: string) =>
      steers.create.handler(f.ctx as never, {
        chatId: "chat",
        id,
        text: "original",
        sentAt: 1_000,
        queuedId,
      });
    await expect(steerQueued("s1", "q")).rejects.toThrow(
      "This message is being edited.",
    );
    expect(f.rows.agent_steers).toEqual([]);

    finished(f);
    expect(await claimNext(f)).toBeNull();
    expect(
      await f.change({ ...edit, action: "save", text: "changed here" }),
    ).toBe("ok");
    const [saved] = await f.listQueue();
    expect(saved).toEqual(
      expect.objectContaining({ id: "q", text: "changed here", sentAt: 1_000 }),
    );
    expect(saved).not.toHaveProperty("editId");
    expect(await claimNext(f)).toEqual(
      expect.objectContaining({ id: "q", text: "changed here" }),
    );

    // Now being sent: no edit or steer can take it.
    f.rows.chats[0].active_trigger_run_id = "run-2";
    expect(
      await f.change({
        ...edit,
        editId: "edit-2",
        action: "begin",
        text: "changed here",
      }),
    ).toBe("unavailable");
    await expect(steerQueued("s3", "q")).rejects.toThrow(
      "This message is already being sent.",
    );
    expect(f.rows.agent_steers).toEqual([]);
    expect(f.rows.queued_messages).toHaveLength(1);
    // A queued message that only one browser holds still steers.
    expect(await steerQueued("s4", "never-stored")).toBe("pending");
  });

  it("saves a queued message down to its attachments, and deletes one", async () => {
    const f = fixture();
    await queue.enqueue.handler(f.ctx as never, {
      chatId: "chat",
      id: "q",
      text: "see file",
      sentAt: 1_000,
      files: [{ type: "file", fileId: "file-1", name: "scan.txt" }],
    });
    const edit = { id: "q", kind: "queue" as const, editId: "edit-1" };
    await f.change({ ...edit, action: "begin", text: "see file" });
    expect(await f.change({ ...edit, action: "save", text: "" })).toBe("ok");
    expect(f.rows.queued_messages[0]).toEqual(
      expect.objectContaining({
        text: "",
        files: [{ type: "file", fileId: "file-1", name: "scan.txt" }],
      }),
    );
    await f.change({ ...edit, editId: "edit-2", action: "begin", text: "" });
    expect(
      await f.change({ ...edit, editId: "edit-2", action: "remove" }),
    ).toBe("ok");
    expect(f.rows.queued_messages).toEqual([]);
  });

  it("rejects blank, oversize and malformed edits without releasing the hold", async () => {
    const f = fixture();
    await f.create("s", "use staging");
    await f.enqueue("q", "original");
    const steerEdit = { id: "s", editId: "edit-1" };
    const queueEdit = { id: "q", kind: "queue" as const, editId: "edit-2" };
    await f.change({ ...steerEdit, action: "begin", text: "use staging" });
    await f.change({ ...queueEdit, action: "begin", text: "original" });
    for (const [edit, text, error] of [
      [steerEdit, "   ", "Write a message before saving."],
      [steerEdit, "x".repeat(20_001), "This message is too long."],
      [queueEdit, "  ", "Write a message before saving."],
      [queueEdit, "x".repeat(200_001), "This message is too long."],
    ] as const)
      await expect(f.change({ ...edit, action: "save", text })).rejects.toThrow(
        error,
      );
    for (const malformed of [
      { id: "s", action: "begin", editId: "not a valid id!", text: "x" },
      { id: "s", action: "begin", editId: "edit-3" },
      { id: "s", action: "save", text: "x" },
    ] as const)
      await expect(f.change(malformed)).rejects.toThrow(
        "This edit cannot be saved.",
      );
    expect(f.rows.agent_steers[0]).toEqual(
      expect.objectContaining({ text: "use staging", edit_id: "edit-1" }),
    );
    expect(f.rows.queued_messages[0]).toEqual(
      expect.objectContaining({ text: "original", edit_id: "edit-2" }),
    );
  });

  it("keeps other accounts and signed-out callers from editing", async () => {
    const owner = fixture();
    await owner.create("s", "use staging");
    await owner.enqueue("q", "original");
    const intruder = fixture("intruder");
    const signedOut = fixture("");
    for (const other of [intruder, signedOut]) {
      other.rows.agent_steers = owner.rows.agent_steers;
      other.rows.queued_messages = owner.rows.queued_messages;
    }
    for (const [id, kind, text] of [
      ["s", "steer", "use staging"],
      ["q", "queue", "original"],
    ] as const) {
      for (const action of ["begin", "remove"] as const)
        expect(
          await intruder.change({ id, kind, action, editId: "edit-1", text }),
        ).toBe("unavailable");
      // The owner's row under another chat's ID.
      expect(
        await owner.change({
          id,
          kind,
          action: "begin",
          editId: "edit-1",
          text,
          chatId: "other-chat",
        }),
      ).toBe("unavailable");
      await expect(
        signedOut.change({ id, kind, action: "remove" }),
      ).rejects.toThrow("User not authenticated");
    }
    expect(owner.rows.agent_steers).toEqual([
      expect.objectContaining({ id: "s", text: "use staging" }),
    ]);
    expect(owner.rows.agent_steers[0].settled_at).toBeUndefined();
    expect(owner.rows.agent_steers[0].edit_id).toBeUndefined();
    expect(owner.rows.queued_messages).toEqual([
      expect.objectContaining({ id: "q", text: "original" }),
    ]);
    expect(owner.rows.queued_messages[0].edit_id).toBeUndefined();
  });

  it("returns everything the user told the active run, in order, only to its owner", async () => {
    const f = fixture();
    const read = (args: { userId?: string; runId?: string } = {}) =>
      steers.listRunUserWordsForBackend.handler(
        f.ctx as never,
        {
          serviceKey: "service-key",
          userId: "owner",
          chatId: "chat",
          runId: "run-1",
          ...args,
        } as never,
      ) as Promise<{
        words: Array<Record<string, unknown>>;
        complete: boolean;
      }>;
    const now = jest.spyOn(Date, "now");
    try {
      now.mockReturnValue(1_000);
      await f.create("read", "Skip /admin.");
      now.mockReturnValue(2_000);
      await recordRunUserWords(f.ctx as never, {
        id: "reply",
        chatId: "chat",
        userId: "owner",
        runId: "run-1",
        text: "No, not that host.",
      });
      now.mockReturnValue(3_000);
      await f.create("unread", "Only look at /api.");
      await f.create("removed", "Never mind.");
      await f.change({ id: "removed", action: "remove" });
      await f.create("edited", "Skip /old.");
      const edit = { id: "edited", editId: "edit-1" };
      await f.change({ ...edit, action: "begin", text: "Skip /old." });
      // What the user is still rewriting may change the scope.
      await expect(read()).resolves.toMatchObject({ complete: false });
      now.mockReturnValue(4_000);
      await recordRunUserWords(f.ctx as never, {
        id: "later-reply",
        chatId: "chat",
        userId: "owner",
        runId: "run-1",
        text: "Yes, go on.",
      });
      now.mockReturnValue(5_000);
      await f.change({ ...edit, action: "save", text: "Skip /new." });
      // A saved response shows the first one, so no open read returns it.
      await retireSavedSteers(f.ctx as never, {
        chatId: "chat",
        userId: "owner",
        parts: [
          {
            type: "data-agent-steer",
            id: "read",
            data: { id: "read", text: "Skip /admin." },
          },
        ],
      });
    } finally {
      now.mockRestore();
    }
    await expect(read()).resolves.toEqual({
      words: [
        { text: "Skip /admin." },
        { text: "No, not that host." },
        { text: "Only look at /api." },
        { text: "Never mind.", withdrawn: true },
        { text: "Yes, go on." },
        // The edit is newer than the reply, so it comes last.
        { text: "Skip /new." },
      ],
      complete: true,
    });
    // The recorded reply is not a steer: no run claims it, no queue gets it.
    await expect(f.claim()).resolves.toEqual([
      expect.objectContaining({ id: "unread" }),
      expect.objectContaining({ id: "edited" }),
    ]);

    // A reply that may not have reached the run yet cannot authorize anything.
    f.rows.chats[0].active_agent_user_wait = { status: "submitting" };
    await expect(read()).resolves.toMatchObject({ complete: false });
    f.rows.chats[0].active_agent_user_wait = { status: "waiting" };
    await expect(read()).resolves.toMatchObject({ complete: true });

    await expect(read({ userId: "someone-else" })).resolves.toEqual({
      words: [],
      complete: false,
    });
    f.rows.chats[0].active_trigger_run_id = "run-2";
    await expect(read()).resolves.toEqual({ words: [], complete: false });
    await expect(read({ runId: "run-2" })).resolves.toEqual({
      words: [],
      complete: true,
    });
  });

  it.each([
    ["a reply was recorded without its text", [""]],
    ["the run has more than one read returns", Array(101).fill("More.")],
  ])("reports the user's words as incomplete when %s", async (_case, texts) => {
    const f = fixture();
    for (const [index, text] of texts.entries())
      await recordRunUserWords(f.ctx as never, {
        id: `reply-${index}`,
        chatId: "chat",
        userId: "owner",
        runId: "run-1",
        text,
      });
    await expect(
      steers.listRunUserWordsForBackend.handler(
        f.ctx as never,
        {
          serviceKey: "service-key",
          userId: "owner",
          chatId: "chat",
          runId: "run-1",
        } as never,
      ),
    ).resolves.toMatchObject({ complete: false });
  });

  it("peekPendingForBackend and claimForBackend skip reading chats when no pending steers exist", async () => {
    const f = fixture();
    const queriedTables: string[] = [];
    const origQuery = f.ctx.db.query;
    f.ctx.db.query = (table: string) => {
      queriedTables.push(table);
      return origQuery(table);
    };

    const peekHandler = (
      steers.peekPendingForBackend as unknown as {
        handler: (
          ctx: unknown,
          args: unknown,
        ) => Promise<{
          steers: Array<{ id: string; text: string; createdAt?: number }>;
          needsClaim: boolean;
        }>;
      }
    ).handler;
    const claimHandler = (
      steers.claimForBackend as unknown as {
        handler: (
          ctx: unknown,
          args: unknown,
        ) => Promise<Array<{ id: string; text: string; createdAt?: number }>>;
      }
    ).handler;

    const baseArgs = {
      serviceKey: "service-key",
      userId: "owner",
      chatId: "chat",
      runId: "run-1",
    };

    // Empty run: 0 chats reads for both peek and claim
    await expect(peekHandler(f.ctx, baseArgs)).resolves.toEqual({
      steers: [],
      needsClaim: false,
    });
    await expect(claimHandler(f.ctx, baseArgs)).resolves.toEqual([]);
    expect(queriedTables).toEqual(["agent_steers", "agent_steers"]);

    // With an unclaimed steer: peek reports needsClaim=true, claim stamps it,
    // and subsequent peek reports needsClaim=false.
    f.rows.agent_steers.push({
      _id: "steer-row-1",
      id: "s-1",
      chat_id: "chat",
      user_id: "owner",
      run_id: "run-1",
      text: "pivot to api",
      created_at: 100,
    });
    queriedTables.length = 0;
    await expect(peekHandler(f.ctx, baseArgs)).resolves.toEqual({
      steers: [{ id: "s-1", text: "pivot to api", createdAt: 100 }],
      needsClaim: true,
    });
    expect(queriedTables).toEqual(["agent_steers", "chats"]);

    await expect(claimHandler(f.ctx, baseArgs)).resolves.toEqual([
      { id: "s-1", text: "pivot to api", createdAt: 100 },
    ]);
    await expect(peekHandler(f.ctx, baseArgs)).resolves.toEqual({
      steers: [{ id: "s-1", text: "pivot to api", createdAt: 100 }],
      needsClaim: false,
    });
  });
});
