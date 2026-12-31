jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
const mockValidate = jest.fn();
jest.mock("../lib/utils", () => ({
  validateServiceKey: (...args: unknown[]) => mockValidate(...args),
}));
const mockAccess = jest.fn();
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: (...args: unknown[]) => mockAccess(...args),
}));
const {
  getForBackend,
  saveForBackend,
  consumeForBackend,
} = require("../nextActions");
const batch = {
  batchId: "batch",
  messageId: "answer",
  mode: "ask",
  suggestions: ["Explain the missing evidence."],
};
const args = {
  serviceKey: "test-only",
  userId: "owner",
  chatId: "chat",
  messageId: "answer",
};
function context(overrides: Record<string, unknown> = {}) {
  const rows: Record<string, any> = {
    chats: {
      _id: "row",
      user_id: "owner",
      default_model_slug: "ask",
      finish_reason: "stop",
      last_run_finished_at: 123,
    },
    messages: { id: "answer", role: "assistant", user_id: "owner" },
    user_deletion_fences: null,
    ...overrides,
  };
  const q: any = { eq: () => q };
  const db = {
    query: jest.fn((table: string) => {
      const chain: any = {
        withIndex: (_name: string, fn: (q: any) => void) => {
          fn(q);
          return chain;
        },
        order: () => chain,
        first: async () => rows[table] ?? null,
      };
      return chain;
    }),
    patch: jest.fn(async (_id, update) => Object.assign(rows.chats, update)),
  };
  return { db, rows };
}
const readsOf = (ctx: ReturnType<typeof context>, table: string) =>
  ctx.db.query.mock.calls.filter(([name]) => name === table).length;
const savedFor = (messageId: string) => ({
  messageId,
  finishedAt: 123,
  consumed: false,
  batch: { ...batch, messageId },
});
beforeEach(() => jest.clearAllMocks());
it("saves and restores the same bounded batch without changing the sidebar sort time", async () => {
  const ctx = context();
  expect(
    await saveForBackend.handler(ctx, { ...args, finishedAt: 123, batch }),
  ).toEqual(batch);
  expect(await getForBackend.handler(ctx, args)).toEqual({
    messageId: "answer",
    finishedAt: 123,
    consumed: false,
    batch,
  });
  expect(ctx.db.patch.mock.calls[0][1]).not.toHaveProperty("update_time");
});
it("consumption removes content and fences an in-flight or duplicate save", async () => {
  const ctx = context();
  await consumeForBackend.handler(ctx, args);
  expect(ctx.rows.chats.next_actions).toEqual({
    messageId: "answer",
    finishedAt: 123,
    consumed: true,
  });
  expect(
    await saveForBackend.handler(ctx, { ...args, finishedAt: 123, batch }),
  ).toBeNull();
  expect((await getForBackend.handler(ctx, args)).consumed).toBe(true);
});
it.each([
  { user_id: "other" },
  { deletion_started_at: 1 },
  { canceled_at: 1 },
  { active_trigger_run_id: "new-run" },
  { active_stream_id: "stream" },
  { active_agent_approval_pending: true },
  { finish_reason: "error" },
])("rejects inaccessible or unsettled state %j", async (override) => {
  const ctx = context();
  Object.assign(ctx.rows.chats, override);
  expect(
    await saveForBackend.handler(ctx, { ...args, finishedAt: 123, batch }),
  ).toBeNull();
  expect(await getForBackend.handler(ctx, args)).toBeNull();
  expect(await consumeForBackend.handler(ctx, args)).toBe(false);
  expect(ctx.db.patch).not.toHaveBeenCalled();
});
it("does not return or overwrite a stale message, completion, or mode", async () => {
  for (const override of [
    { messages: { id: "new", role: "assistant", user_id: "owner" } },
    { messages: { id: "answer", role: "user", user_id: "owner" } },
    {
      chats: {
        _id: "row",
        user_id: "owner",
        finish_reason: "stop",
        last_run_finished_at: 124,
        default_model_slug: "ask",
        next_actions: {
          messageId: "answer",
          finishedAt: 123,
          consumed: false,
          batch,
        },
      },
    },
  ]) {
    const ctx = context(override);
    expect(await getForBackend.handler(ctx, args)).toBeNull();
    expect(
      await saveForBackend.handler(ctx, { ...args, finishedAt: 123, batch }),
    ).toBeNull();
  }
  const ctx = context();
  ctx.rows.chats.default_model_slug = "agent";
  expect(
    await saveForBackend.handler(ctx, { ...args, finishedAt: 123, batch }),
  ).toBeNull();
  const restored = context();
  await saveForBackend.handler(restored, { ...args, finishedAt: 123, batch });
  restored.rows.chats.default_model_slug = "agent";
  expect(await getForBackend.handler(restored, args)).toBeNull();
});
it("reads the newest message for a re-check only when this message has saved suggestions", async () => {
  const nothingSaved = context();
  expect(await getForBackend.handler(nothingSaved, args)).toBeNull();
  expect(readsOf(nothingSaved, "messages")).toBe(0);

  const savedForOlderAnswer = context();
  savedForOlderAnswer.rows.chats.next_actions = savedFor("older-answer");
  expect(await getForBackend.handler(savedForOlderAnswer, args)).toBeNull();
  expect(readsOf(savedForOlderAnswer, "messages")).toBe(0);

  // Saved suggestions must still be withheld once a newer message exists.
  const newerMessage = context({
    messages: { id: "new", role: "user", user_id: "owner" },
  });
  newerMessage.rows.chats.next_actions = savedFor("answer");
  expect(await getForBackend.handler(newerMessage, args)).toBeNull();
  expect(readsOf(newerMessage, "messages")).toBe(1);
});
it("saving and consuming always check the newest message", async () => {
  const saving = context();
  await saveForBackend.handler(saving, { ...args, finishedAt: 123, batch });
  expect(readsOf(saving, "messages")).toBe(1);
  const consuming = context();
  await consumeForBackend.handler(consuming, args);
  expect(readsOf(consuming, "messages")).toBe(1);
});
it("honors account deletion and authorization before accessing saved content", async () => {
  const ctx = context({ user_deletion_fences: { user_id: "owner" } });
  ctx.rows.chats.next_actions = savedFor("answer");
  expect(await getForBackend.handler(ctx, args)).toBeNull();
  expect(readsOf(ctx, "chats")).toBe(0);
  mockValidate.mockImplementationOnce(() => {
    throw new Error("Unauthorized");
  });
  await expect(getForBackend.handler(context(), args)).rejects.toThrow(
    "Unauthorized",
  );
  mockAccess.mockRejectedValueOnce(new Error("Suspended"));
  await expect(getForBackend.handler(context(), args)).rejects.toThrow(
    "Suspended",
  );
});

it("persists consumption before the assistant row and completion timestamp catch up", async () => {
  const ctx = context({
    messages: { id: "user-turn", role: "user", user_id: "owner" },
  });
  expect(await consumeForBackend.handler(ctx, args)).toBe(true);
  ctx.rows.messages = { id: "answer", role: "assistant", user_id: "owner" };
  ctx.rows.chats.last_run_finished_at = 124;
  expect(
    await saveForBackend.handler(ctx, { ...args, finishedAt: 124, batch }),
  ).toBeNull();
  const saved = await getForBackend.handler(ctx, args);
  expect(saved.consumed).toBe(true);
  expect(saved.batch).toBeUndefined();
});

it("a late consumption cannot erase a newer assistant's saved batch", async () => {
  const newer = { ...batch, messageId: "new-answer", batchId: "new-batch" };
  const ctx = context({
    messages: { id: "new-answer", role: "assistant", user_id: "owner" },
  });
  ctx.rows.chats.next_actions = {
    messageId: "new-answer",
    finishedAt: 123,
    consumed: false,
    batch: newer,
  };
  expect(await consumeForBackend.handler(ctx, args)).toBe(false);
  expect(ctx.rows.chats.next_actions.batch).toEqual(newer);
  expect(ctx.db.patch).not.toHaveBeenCalled();
});

it("opt-out fences late generation saves and saved restoration without consuming the existing batch", async () => {
  const ctx = context();
  await saveForBackend.handler(ctx, { ...args, finishedAt: 123, batch });
  ctx.rows.user_customization = {
    user_id: "owner",
    predictions_enabled: false,
  };
  ctx.db.patch.mockClear();
  expect(await getForBackend.handler(ctx, args)).toBeNull();
  expect(
    await saveForBackend.handler(ctx, { ...args, finishedAt: 123, batch }),
  ).toBeNull();
  expect(ctx.db.patch).not.toHaveBeenCalled();
  ctx.rows.user_customization.predictions_enabled = true;
  expect((await getForBackend.handler(ctx, args)).batch).toEqual(batch);
});

it("persists the semantic validation version across a save and restoration", async () => {
  const ctx = context();
  const verified = { ...batch, validationVersion: 2 };
  await saveForBackend.handler(ctx, {
    ...args,
    finishedAt: 123,
    batch: verified,
  });
  expect((await getForBackend.handler(ctx, args)).batch).toEqual(verified);
});

it("consumeForBackend short-circuits without reading messages or patching chats when already consumed", async () => {
  const ctx = context();
  ctx.rows.chats.next_actions = {
    messageId: args.messageId,
    finishedAt: 123,
    consumed: true,
  };
  const queriedTables: string[] = [];
  const origQuery = ctx.db.query;
  ctx.db.query = (table: string) => {
    queriedTables.push(table);
    return origQuery(table);
  };
  expect(await consumeForBackend.handler(ctx, args)).toBe(true);
  expect(queriedTables).not.toContain("messages");
  expect(ctx.db.patch).not.toHaveBeenCalled();
});
