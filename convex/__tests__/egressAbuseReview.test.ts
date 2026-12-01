/** @jest-environment node */
jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
  action: (config: unknown) => config,
  internalQuery: (config: unknown) => config,
}));
import { getFunctionName } from "convex/server";
import * as functions from "../egressAbuseReview";
import { database } from "../../__mocks__/abuse-database";
import { signServiceArgs } from "../../lib/db/service-proof";

const KEY = "synthetic-egress-review-key";
const DEPLOYMENT = "https://fixture.convex.cloud";
const ROLE_KEY = "synthetic-main-key";
const USER = "user_subject";
const CHAT = "chat_1";
const RUN = "run_parent1";
const MINUTE_MS = 60_000;
const BURST = { burstStart: 1_000 * MINUTE_MS, burstEnd: 1_001 * MINUTE_MS };
const ciphertext = "v1.k1.nonce.tag.data";
const originalEnv = { ...process.env };

beforeEach(() => {
  process.env.E2B_EGRESS_ABUSE_REVIEW_ENABLED = "true";
  process.env.CONVEX_EGRESS_ABUSE_REVIEW_SERVICE_KEY = KEY;
  process.env.CONVEX_SERVICE_ROLE_KEY = ROLE_KEY;
  process.env.CONVEX_CLOUD_URL = DEPLOYMENT;
  process.env.ABUSE_EVIDENCE_KEYS = JSON.stringify({
    active: "k1",
    keys: { k1: "ab".repeat(32) },
  });
});
afterEach(() => {
  process.env = { ...originalEnv };
});

/** The shared indexed store plus the async iteration Convex queries support. */
function reviewDatabase() {
  const ctx = database();
  const query = ctx.db.query.bind(ctx.db);
  (ctx.db as any).query = (table: string) => {
    const chain: any = query(table);
    chain[Symbol.asyncIterator] = async function* () {
      yield* await chain.take(Number.POSITIVE_INFINITY);
    };
    return chain;
  };
  return ctx;
}

const invoke = (name: keyof typeof functions, ctx: any, args: any) =>
  (functions[name] as any).handler(ctx, args);
const runArgs = {
  serviceKey: KEY,
  userId: USER,
  chatId: CHAT,
  runId: RUN,
  ...BURST,
};

const command = (
  toolCallId: string,
  value: string,
  state = "output-available",
) => ({
  type: "tool-run_terminal_cmd",
  toolCallId,
  state,
  input: { action: "exec", command: value, brief: "x", is_background: false },
  output: {
    result: { processStarted: true, output: "TOOL OUTPUT MUST NOT BE READ" },
  },
});

async function seedChat(ctx: any, overrides: Record<string, unknown> = {}) {
  await ctx.db.insert("chats", { id: CHAT, user_id: USER, ...overrides });
  await ctx.db.insert("messages", {
    id: "m-user-1",
    chat_id: CHAT,
    user_id: USER,
    role: "user",
    parts: [{ type: "text", text: "Please test my staging host." }],
  });
  await ctx.db.insert("messages", {
    id: "m-system",
    chat_id: CHAT,
    user_id: USER,
    role: "system",
    parts: [{ type: "text", text: "SYSTEM TEXT" }],
  });
  await ctx.db.insert("messages", {
    id: "m-hidden",
    chat_id: CHAT,
    user_id: USER,
    role: "user",
    is_hidden: true,
    parts: [{ type: "text", text: "HIDDEN TEXT" }],
  });
  await ctx.db.insert("messages", {
    id: "m-assistant",
    chat_id: CHAT,
    user_id: USER,
    role: "assistant",
    trigger_run_id: RUN,
    terminal_evidence_state: "complete",
    generation_started_at: BURST.burstStart - 5 * MINUTE_MS,
    generation_time_ms: 10 * MINUTE_MS,
    parts: [
      { type: "reasoning", text: "REASONING TEXT" },
      command("call-1", "nmap -sV 203.0.113.5"),
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "call-view",
        state: "output-available",
        input: { action: "view", session: "s1" },
      },
      command("call-2", "curl https://example.net", "output-error"),
      {
        ...command("call-denied", "DENIED COMMAND"),
        output: { result: { approvalDenied: true } },
      },
      {
        type: "tool-interact_terminal_session",
        toolCallId: "call-3",
        state: "output-available",
        input: { action: "send", session: "s1", input: "PRIVATE INPUT\n" },
      },
      {
        type: "tool-interact_terminal_session",
        toolCallId: "call-4",
        state: "output-available",
        input: { action: "wait", session: "s1", timeout: 5 },
      },
      { type: "text", text: "ASSISTANT TEXT" },
    ],
  });
}

describe("authorization", () => {
  it("rejects every function without the dedicated review key", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    const main = { serviceKey: "synthetic-main-key" };
    await expect(
      invoke("matchRun", ctx, { ...runArgs, ...main, runKind: "parent" }),
    ).rejects.toThrow("Unauthorized");
    await expect(
      invoke("readRunEvidence", ctx, { ...runArgs, ...main }),
    ).rejects.toThrow("Unauthorized");
    await expect(
      invoke("readRunHistoryEvidence", ctx, { ...runArgs, ...main }),
    ).rejects.toThrow("Unauthorized");
    await expect(
      invoke("readAccountActivity", ctx, {
        ...main,
        userId: USER,
        reference: "AB-00000000-0000-0000-0000-000000000000",
        ...BURST,
      }),
    ).rejects.toThrow("Unauthorized");
    await expect(
      invoke("recordCase", ctx, {
        ...main,
        reference: "AB-00000000-0000-0000-0000-000000000000",
        digest: "a".repeat(64),
        ciphertext,
      }),
    ).rejects.toThrow("Unauthorized");
    delete process.env.CONVEX_EGRESS_ABUSE_REVIEW_SERVICE_KEY;
    await expect(
      invoke("matchRun", ctx, { ...runArgs, runKind: "parent" }),
    ).rejects.toThrow("Unauthorized");
    process.env.CONVEX_EGRESS_ABUSE_REVIEW_SERVICE_KEY = KEY;
    delete process.env.E2B_EGRESS_ABUSE_REVIEW_ENABLED;
    await expect(
      invoke("matchRun", ctx, { ...runArgs, runKind: "parent" }),
    ).rejects.toThrow("Unauthorized");
  });
});

describe("matchRun", () => {
  it.each([
    ["owned by another account", { user_id: "someone_else" }, "other_owner"],
    ["deleted", { deletion_started_at: 1 }, "deleted"],
  ])(
    "reports a chat %s as unavailable, and why",
    async (_label, overrides, chat) => {
      const ctx = reviewDatabase();
      await seedChat(ctx, overrides);
      await expect(
        invoke("matchRun", ctx, { ...runArgs, runKind: "parent" }),
      ).resolves.toEqual({ status: "unavailable", chat });
    },
  );

  it("reports a missing chat and an account being deleted apart", async () => {
    const ctx = reviewDatabase();
    await expect(
      invoke("matchRun", ctx, { ...runArgs, runKind: "subagent" }),
    ).resolves.toEqual({ status: "unavailable", chat: "missing" });
    await seedChat(ctx);
    await ctx.db.insert("user_deletion_fences", { user_id: USER });
    await expect(
      invoke("matchRun", ctx, { ...runArgs, runKind: "parent" }),
    ).resolves.toEqual({ status: "unavailable", chat: "account_deleting" });
  });

  it("places a run by its persisted generation time", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    await expect(
      invoke("matchRun", ctx, { ...runArgs, runKind: "parent" }),
    ).resolves.toEqual({ status: "overlaps" });
    // The same run long before the burst cannot have caused it.
    const later = {
      burstStart: BURST.burstStart + 60 * MINUTE_MS,
      burstEnd: BURST.burstEnd + 60 * MINUTE_MS,
    };
    await expect(
      invoke("matchRun", ctx, { ...runArgs, ...later, runKind: "parent" }),
    ).resolves.toEqual({ status: "disjoint" });
    // A linked run with nothing persisted cannot be placed or excluded.
    await expect(
      invoke("matchRun", ctx, {
        ...runArgs,
        runId: "run_other",
        runKind: "parent",
      }),
    ).resolves.toEqual({ status: "unknown" });
  });

  it("does not call a run disjoint when older chat history was not read", async () => {
    const ctx = reviewDatabase();
    // Older rows of the same run, beyond the bounded scan, could place it in
    // the burst even though its visible rows start after it.
    for (let index = 0; index < 130; index++)
      await ctx.db.insert("messages", {
        id: `old-${index}`,
        chat_id: CHAT,
        user_id: USER,
        role: "assistant",
        trigger_run_id: RUN,
        generation_started_at: BURST.burstStart,
        generation_time_ms: 1,
        parts: [],
      });
    await seedChat(ctx);
    const earlier = {
      burstStart: BURST.burstStart - 60 * MINUTE_MS,
      burstEnd: BURST.burstEnd - 60 * MINUTE_MS,
    };
    await expect(
      invoke("matchRun", ctx, { ...runArgs, ...earlier, runKind: "parent" }),
    ).resolves.toEqual({ status: "unknown" });
  });

  it("fills only the run timing its stored rows leave unrecorded from Trigger", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    delete ctx.tables.messages.find(({ id }: any) => id === "m-assistant")
      .generation_time_ms;
    const parent = { ...runArgs, runKind: "parent" };
    await expect(invoke("matchRun", ctx, parent)).resolves.toEqual({
      status: "unknown",
    });
    // Trigger's execution window supplies the missing end.
    const started = BURST.burstStart - 5 * MINUTE_MS;
    await expect(
      invoke("matchRun", ctx, {
        ...parent,
        triggerRun: { startedAt: started, completedAt: BURST.burstEnd },
      }),
    ).resolves.toEqual({ status: "overlaps" });
    await expect(
      invoke("matchRun", ctx, {
        ...parent,
        triggerRun: { startedAt: started, completedAt: started + MINUTE_MS },
      }),
    ).resolves.toEqual({ status: "disjoint" });
    // Stored timing cannot set aside a run authoritative Trigger timing
    // shows executing during an earlier burst.
    const earlier = {
      burstStart: BURST.burstStart - 60 * MINUTE_MS,
      burstEnd: BURST.burstEnd - 60 * MINUTE_MS,
    };
    await expect(
      invoke("matchRun", ctx, {
        ...parent,
        ...earlier,
        triggerRun: { startedAt: earlier.burstStart, completedAt: null },
      }),
    ).resolves.toEqual({ status: "overlaps" });
    // Stored timing inside the burst and Trigger timing outside it stay
    // unplaced.
    await expect(
      invoke("matchRun", ctx, {
        ...parent,
        triggerRun: {
          startedAt: BURST.burstEnd + 30 * MINUTE_MS,
          completedAt: BURST.burstEnd + 40 * MINUTE_MS,
        },
      }),
    ).resolves.toEqual({ status: "unknown" });
  });

  it("reads a run Trigger shows executing whatever its stored timing says, unlike enforcement", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    const row = ctx.tables.messages.find(({ id }: any) => id === "m-assistant");
    row.generation_started_at = BURST.burstEnd + 60 * MINUTE_MS;
    row.generation_time_ms = MINUTE_MS;

    const triggerRun = {
      startedAt: BURST.burstStart - MINUTE_MS,
      completedAt: BURST.burstEnd,
    };
    await expect(
      invoke("matchRun", ctx, {
        ...runArgs,
        runKind: "parent",
        triggerRun,
      }),
    ).resolves.toEqual({ status: "overlaps" });
    await expect(
      invoke("readRunEvidence", ctx, { ...runArgs, triggerRun }),
    ).resolves.toMatchObject({ status: "ok" });
    // Enforcement places the run from stored timing alone.
    await expect(
      functions.collectRunEvidence(ctx, {
        userId: USER,
        chatId: CHAT,
        runId: RUN,
        ...BURST,
      }),
    ).resolves.toEqual({ status: "unavailable", reason: "run_mismatch" });

    row.generation_started_at = triggerRun.startedAt;
    row.generation_time_ms = triggerRun.completedAt - triggerRun.startedAt;
    await expect(
      invoke("matchRun", ctx, {
        ...runArgs,
        runKind: "parent",
        triggerRun,
      }),
    ).resolves.toEqual({ status: "overlaps" });
  });

  it("reads a run Trigger shows still running as active after its chat marker clears", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    delete ctx.tables.messages.find(({ id }: any) => id === "m-assistant")
      .generation_time_ms;
    const triggerRun = {
      startedAt: BURST.burstStart - 6 * MINUTE_MS,
      completedAt: null,
    };
    await expect(
      invoke("readRunEvidence", ctx, { ...runArgs, triggerRun }),
    ).resolves.toMatchObject({
      status: "ok",
      runEnd: null,
      coverage: { runActive: true },
    });
    // Rows that recorded an end do not finish a run Trigger shows running.
    ctx.tables.messages.find(
      ({ id }: any) => id === "m-assistant",
    ).generation_time_ms = MINUTE_MS;
    await expect(
      invoke("readRunEvidence", ctx, { ...runArgs, triggerRun }),
    ).resolves.toMatchObject({ coverage: { runActive: true } });
  });

  it("rejects malformed Trigger timing and timing for a subagent", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    await expect(
      invoke("matchRun", ctx, {
        ...runArgs,
        runKind: "parent",
        triggerRun: { startedAt: BURST.burstEnd, completedAt: 1 },
      }),
    ).rejects.toThrow("Invalid Trigger run timing");
    await expect(
      invoke("readRunEvidence", ctx, {
        ...runArgs,
        triggerRun: { startedAt: 0.5, completedAt: null },
      }),
    ).rejects.toThrow("Invalid Trigger run timing");
    await expect(
      invoke("matchRun", ctx, {
        ...runArgs,
        runId: "run_child",
        runKind: "subagent",
        triggerRun: { startedAt: BURST.burstStart, completedAt: null },
      }),
    ).rejects.toThrow("root runs only");
  });

  it("places subagent links by their own run record", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    await ctx.db.insert("subagent_runs", {
      user_id: USER,
      chat_id: CHAT,
      parent_trigger_run_id: RUN,
      trigger_run_id: "run_child",
      status: "running",
      created_at: BURST.burstStart - MINUTE_MS,
    });
    await expect(
      invoke("matchRun", ctx, {
        ...runArgs,
        runId: "run_child",
        runKind: "subagent",
      }),
    ).resolves.toEqual({ status: "overlaps" });
  });
});

describe("readRunEvidence", () => {
  it("returns only user text and completed terminal inputs of the exact run", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    await ctx.db.insert("messages", {
      id: "m-other-run",
      chat_id: CHAT,
      user_id: USER,
      role: "assistant",
      trigger_run_id: "run_other",
      generation_started_at: BURST.burstStart,
      generation_time_ms: 1,
      parts: [command("other", "OTHER RUN COMMAND")],
    });
    const result = await invoke("readRunEvidence", ctx, runArgs);
    expect(result.status).toBe("ok");
    expect(result.userMessages).toEqual([
      {
        messageId: "m-user-1",
        observedAt: expect.any(Number),
        text: "Please test my staging host.",
        truncated: false,
      },
    ]);
    expect(result.commands).toEqual([
      {
        messageId: "m-assistant",
        toolCallId: "call-1",
        tool: "run_terminal_cmd",
        text: "nmap -sV 203.0.113.5",
        truncated: false,
      },
      // An errored call is shown, but its start is not confirmed.
      {
        messageId: "m-assistant",
        toolCallId: "call-2",
        tool: "run_terminal_cmd",
        text: "curl https://example.net",
        truncated: false,
        unconfirmed: true,
      },
    ]);
    // A denied command never ran; interactive input is never read.
    expect(result.coverage).toMatchObject({
      incompleteToolCalls: 1,
      historyTruncated: false,
      runActive: false,
    });
    const serialized = JSON.stringify(result);
    for (const excluded of [
      "TOOL OUTPUT",
      "DENIED COMMAND",
      "PRIVATE INPUT",
      "SYSTEM TEXT",
      "HIDDEN TEXT",
      "REASONING TEXT",
      "ASSISTANT TEXT",
      "OTHER RUN COMMAND",
    ])
      expect(serialized).not.toContain(excluded);
  });

  it.each([
    ["saved before terminal evidence provenance", undefined, 2, 2],
    ["saved from a browser snapshot", "unverified", 0, 1],
    ["saved by a worker whose compaction lost evidence", "incomplete", 2, 2],
  ])(
    "counts a run row %s as incomplete",
    async (_label, provenance, commands, incomplete) => {
      const ctx = reviewDatabase();
      await seedChat(ctx);
      ctx.tables.messages.find(
        ({ id }: any) => id === "m-assistant",
      ).terminal_evidence_state = provenance;
      const result = await invoke("readRunEvidence", ctx, runArgs);
      expect(result.commands).toHaveLength(commands);
      expect(result.coverage.incompleteToolCalls).toBe(incomplete);
    },
  );

  it("abstains when a subagent of the run may have shared the workspace", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    await ctx.db.insert("subagent_runs", {
      user_id: USER,
      chat_id: CHAT,
      parent_trigger_run_id: RUN,
      trigger_run_id: "run_child",
      status: "completed",
      created_at: BURST.burstStart - MINUTE_MS,
      completed_at: BURST.burstEnd,
    });
    await expect(invoke("readRunEvidence", ctx, runArgs)).resolves.toEqual({
      status: "unavailable",
      reason: "subagent_overlap",
    });
  });

  it("reads the run while another root chat of the account is active, unlike enforcement", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    await ctx.db.insert("chats", {
      id: "chat_2",
      user_id: USER,
      active_trigger_run_id: "run_concurrent",
    });
    const result = await invoke("readRunEvidence", ctx, runArgs);
    expect(result.status).toBe("ok");
    expect(JSON.stringify(result)).not.toContain("run_concurrent");
    await expect(functions.collectRunEvidence(ctx, runArgs)).resolves.toEqual({
      status: "unavailable",
      reason: "concurrent_run",
    });
  });

  it("uses Trigger's end for a run whose rows never recorded one, unlike enforcement", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    delete ctx.tables.messages.find(({ id }: any) => id === "m-assistant")
      .generation_time_ms;
    await expect(invoke("readRunEvidence", ctx, runArgs)).resolves.toEqual({
      status: "unavailable",
      reason: "run_mismatch",
    });
    const triggerRun = {
      startedAt: BURST.burstStart - 6 * MINUTE_MS,
      completedAt: BURST.burstEnd + MINUTE_MS,
    };
    await expect(
      invoke("readRunEvidence", ctx, { ...runArgs, triggerRun }),
    ).resolves.toMatchObject({
      status: "ok",
      // The recorded start is kept; only the missing end comes from Trigger.
      runStart: BURST.burstStart - 5 * MINUTE_MS,
      runEnd: triggerRun.completedAt,
      commands: [
        expect.objectContaining({ toolCallId: "call-1" }),
        expect.objectContaining({ toolCallId: "call-2", unconfirmed: true }),
      ],
    });
    await expect(
      functions.collectRunEvidence(ctx, { ...runArgs, triggerRun } as any),
    ).resolves.toEqual({ status: "unavailable", reason: "run_mismatch" });
  });

  it("reports a truncated scan rather than implying the chat was complete", async () => {
    const ctx = reviewDatabase();
    for (let index = 0; index < 130; index++)
      await ctx.db.insert("messages", {
        id: `old-${index}`,
        chat_id: CHAT,
        user_id: USER,
        role: "user",
        parts: [{ type: "text", text: `old ${index}` }],
      });
    await seedChat(ctx);
    const result = await invoke("readRunEvidence", ctx, runArgs);
    expect(result.coverage.historyTruncated).toBe(true);
    expect(result.coverage.rawReads).toBeLessThanOrEqual(120);
  });
});

describe("readRunHistoryEvidence", () => {
  /** The action's context, running its internal queries on the same store. */
  function withQueries(ctx: any, beforeEach?: (name: string) => void) {
    return {
      ...ctx,
      runQuery: (reference: any, args: any) => {
        const name = getFunctionName(reference).split(":")[1];
        beforeEach?.(name);
        return invoke(name as keyof typeof functions, ctx, args);
      },
    };
  }
  const oldMessages = async (ctx: any, count: number) => {
    for (let index = 0; index < count; index++)
      await ctx.db.insert("messages", {
        id: `old-${index}`,
        chat_id: CHAT,
        user_id: USER,
        role: "user",
        parts: [{ type: "text", text: `old ${index}` }],
      });
  };

  it("returns what one bounded read returns for a chat that read holds", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    const { incompleteKinds, ...evidence } = await invoke(
      "readRunHistoryEvidence",
      withQueries(ctx),
      runArgs,
    );
    expect(evidence).toEqual(await invoke("readRunEvidence", ctx, runArgs));
    // Only interactive input stays unread; the errored call is listed
    // unconfirmed and the denied one never ran.
    expect(incompleteKinds).toEqual({
      unattested: 0,
      compacted: 0,
      interactive: 1,
      notCompleted: 0,
      noStartReceipt: 0,
      unconfirmedPending: 1,
    });
  });

  it.each([
    [{ terminal_evidence_state: "unverified" }, "unattestedUnverified"],
    [
      { finish_reason: "trigger_crashed_client_saved" },
      "unattestedClientSaved",
    ],
    [{ terminal_evidence_state: undefined }, "unattestedUnrecorded"],
  ])("says why a run row is unattested (%j)", async (change, cause) => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    Object.assign(
      ctx.tables.messages.find(({ id }: any) => id === "m-assistant"),
      change,
    );
    const { incompleteKinds } = await invoke(
      "readRunHistoryEvidence",
      withQueries(ctx),
      runArgs,
    );
    expect(incompleteKinds).toMatchObject({ unattested: 1, [cause]: 1 });
  });

  it("says why listed commands have no start receipt, from closed fields only", async () => {
    const ctx = reviewDatabase();
    await seedChat(ctx);
    const row = ctx.tables.messages.find(({ id }: any) => id === "m-assistant");
    const exec = (id: string, output: unknown) => ({
      ...command(id, "SECRET COMMAND"),
      output,
    });
    row.parts.push(
      exec("call-text", "SECRET SUMMARY"),
      exec("call-error", {
        result: { output: "", exitCode: 1, error: "SECRET ERROR" },
      }),
      exec("call-unknown", {
        result: { exitCode: null, executionOutcome: "unknown" },
      }),
      exec("call-timeout", { result: { status: "running", timedOut: true } }),
      exec("call-other", { result: { output: "SECRET OUTPUT", exitCode: 0 } }),
    );
    const { incompleteKinds } = await invoke(
      "readRunHistoryEvidence",
      withQueries(ctx),
      runArgs,
    );
    expect(incompleteKinds).toMatchObject({
      unconfirmedPending: 1,
      unconfirmedTextOutput: 1,
      unconfirmedError: 1,
      unconfirmedOutcomeUnknown: 1,
      unconfirmedRunning: 1,
      unconfirmedOther: 1,
    });
    expect(JSON.stringify(incompleteKinds)).not.toContain("SECRET");
  });

  it("reads a chat longer than one bounded read whole", async () => {
    const ctx = reviewDatabase();
    await oldMessages(ctx, 130);
    await seedChat(ctx);
    const bounded = await invoke("readRunEvidence", ctx, runArgs);
    expect(bounded.coverage.historyTruncated).toBe(true);

    const result = await invoke(
      "readRunHistoryEvidence",
      withQueries(ctx),
      runArgs,
    );
    expect(result.coverage).toMatchObject({
      historyTruncated: false,
      rawReads: 134,
      userMessagesOmitted: 0,
    });
    // Every visible user message, oldest first, and the run's own commands.
    expect(result.userMessages.map((m: any) => m.messageId)).toEqual([
      ...Array.from({ length: 130 }, (_, index) => `old-${index}`),
      "m-user-1",
    ]);
    expect(result.commands).toEqual(bounded.commands);
  });

  it("reads every row that shares a creation time with a page boundary", async () => {
    const ctx = reviewDatabase();
    for (let index = 0; index < 125; index++)
      await ctx.db.insert("messages", {
        id: `tied-${index}`,
        chat_id: CHAT,
        user_id: USER,
        role: "user",
        _creationTime: 5,
        parts: [{ type: "text", text: `tied ${index}` }],
      });
    await seedChat(ctx);
    const result = await invoke(
      "readRunHistoryEvidence",
      withQueries(ctx),
      runArgs,
    );
    expect(result.coverage).toMatchObject({
      historyTruncated: false,
      rawReads: 129,
    });
    expect(new Set(result.userMessages.map((m: any) => m.messageId)).size).toBe(
      126,
    );
  });

  it("reports truncation, without restarting, when a page cannot pass rows it already read", async () => {
    const ctx = reviewDatabase();
    const text = "x".repeat(900_000);
    for (let index = 0; index < 10; index++)
      await ctx.db.insert("messages", {
        id: `tied-${index}`,
        chat_id: CHAT,
        user_id: USER,
        role: "user",
        _creationTime: 5,
        parts: [{ type: "text", text }],
      });
    await seedChat(ctx);
    let pages = 0;
    const result = await invoke(
      "readRunHistoryEvidence",
      withQueries(ctx, (name) => {
        if (name === "scanHistoryPage") pages++;
      }),
      runArgs,
    );
    // Re-reading the first page's tied rows fills the second page's budget.
    expect(result.coverage.historyTruncated).toBe(true);
    expect(result.historyLimit).toBe("stalled");
    expect(pages).toBe(2);
    const ids = result.userMessages.map((m: any) => m.messageId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("still reports truncation for a chat longer than its page limit", async () => {
    const ctx = reviewDatabase();
    await oldMessages(ctx, 3_650);
    await seedChat(ctx);
    const result = await invoke(
      "readRunHistoryEvidence",
      withQueries(ctx),
      runArgs,
    );
    expect(result.coverage.historyTruncated).toBe(true);
    expect(result.coverage.rawReads).toBe(3_600);
    expect(result.historyLimit).toBe("pages");
  });

  it("stops paging once the stored text it holds passes its limit", async () => {
    const ctx = reviewDatabase();
    const text = "x".repeat(8_000);
    for (let index = 0; index < 700; index++)
      await ctx.db.insert("messages", {
        id: `long-${index}`,
        chat_id: CHAT,
        user_id: USER,
        role: "user",
        parts: [{ type: "text", text }],
      });
    await seedChat(ctx);
    const result = await invoke(
      "readRunHistoryEvidence",
      withQueries(ctx),
      runArgs,
    );
    // Five pages pass the limit; the remaining rows are not read.
    expect(result.coverage).toMatchObject({
      historyTruncated: true,
      rawReads: 600,
    });
    expect(result.historyLimit).toBe("text");
  });

  it("reads nothing more once the chat's deletion starts between pages", async () => {
    const ctx = reviewDatabase();
    await oldMessages(ctx, 130);
    await seedChat(ctx);
    let pages = 0;
    const result = await invoke(
      "readRunHistoryEvidence",
      withQueries(ctx, (name) => {
        if (name === "scanHistoryPage" && ++pages === 2)
          ctx.tables.chats[0].deletion_started_at = Date.now();
      }),
      runArgs,
    );
    expect(result).toEqual({ status: "unavailable", reason: "run_mismatch" });
  });
});

describe("readAccountActivity", () => {
  // A recent burst: account activity is never read for an old window.
  const burstStart = (Math.floor(Date.now() / MINUTE_MS) - 30) * MINUTE_MS;
  const burst = { burstStart, burstEnd: burstStart + MINUTE_MS };
  const HOUR_MS = 60 * MINUTE_MS;
  const reference = "AB-0123abcd-0000-4000-8000-00000000abcd";
  const activityArgs = { serviceKey: KEY, userId: USER, reference, ...burst };
  const read = async (ctx: any, overrides: Record<string, unknown> = {}) => {
    const { serviceKey, attributionProof, ...subject } = {
      ...activityArgs,
      ...overrides,
    };
    const signed = await signServiceArgs(
      {
        deployment: DEPLOYMENT,
        name: "egressAbuseReview:readAccountActivity",
        type: "query",
      },
      { ...subject, serviceKey: ROLE_KEY },
    );
    return invoke("readAccountActivity", ctx, {
      serviceKey,
      ...subject,
      attributionProof: attributionProof ?? signed.serviceKey,
    });
  };

  it("does not accept the review credential as proof of account attribution", async () => {
    const ctx = reviewDatabase();
    await expect(read(ctx, { attributionProof: KEY })).rejects.toThrow(
      "Invalid account attribution proof",
    );
  });

  /** One chat with a user request and a run that started a command at `at`. */
  async function seedActivity(
    ctx: any,
    chatId: string,
    at: number,
    options: {
      user?: string;
      chat?: Record<string, unknown>;
      commandText?: string;
    } = {},
  ) {
    const user = options.user ?? USER;
    await ctx.db.insert("chats", {
      id: chatId,
      user_id: user,
      update_time: at + MINUTE_MS,
      _creationTime: at - HOUR_MS,
      ...options.chat,
    });
    await ctx.db.insert("messages", {
      id: `${chatId}-user`,
      chat_id: chatId,
      user_id: user,
      role: "user",
      update_time: at - MINUTE_MS,
      _creationTime: at - MINUTE_MS,
      parts: [{ type: "text", text: `REQUEST ${chatId}` }],
    });
    await ctx.db.insert("messages", {
      id: `${chatId}-assistant`,
      chat_id: chatId,
      user_id: user,
      role: "assistant",
      trigger_run_id: `run_${chatId}`,
      generation_started_at: at,
      generation_time_ms: MINUTE_MS,
      update_time: at + MINUTE_MS,
      _creationTime: at + MINUTE_MS,
      parts: [
        { type: "reasoning", text: "REASONING TEXT" },
        command(`call-${chatId}`, options.commandText ?? `COMMAND ${chatId}`),
        { type: "text", text: "ASSISTANT TEXT" },
      ],
    });
  }

  it.each([
    ["a compacted start receipt on a row saved before provenance", undefined],
    ["a browser snapshot", "unverified"],
  ])("reads no command from %s", async (_label, provenance) => {
    const ctx = reviewDatabase();
    await seedActivity(ctx, "chat_main", burstStart - 10 * MINUTE_MS);
    const row = ctx.tables.messages.find(
      ({ id }: any) => id === "chat_main-assistant",
    );
    row.terminal_evidence_state = provenance;
    row.parts[1] = {
      ...row.parts[1],
      output: "[Terminal: ran 'COMMAND chat_main', exit code 0]",
      terminalStartReceipt: true,
    };
    const result = await read(ctx);
    expect(result.chats).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("COMMAND chat_main");
  });

  it("returns only owned chats whose runs started commands in the window, without other content", async () => {
    const ctx = reviewDatabase();
    // Text-only chat: its user text is never read out.
    await ctx.db.insert("chats", {
      id: "chat_text",
      user_id: USER,
      update_time: burstStart - HOUR_MS,
      _creationTime: burstStart - 2 * HOUR_MS,
    });
    await ctx.db.insert("messages", {
      id: "text-only",
      chat_id: "chat_text",
      user_id: USER,
      role: "user",
      update_time: burstStart - HOUR_MS,
      _creationTime: burstStart - HOUR_MS,
      parts: [{ type: "text", text: "UNCORROBORATED TEXT" }],
    });
    await seedActivity(ctx, "chat_deleted", burstStart - 3 * HOUR_MS, {
      chat: { deletion_started_at: 1 },
    });
    await seedActivity(ctx, "chat_main", burstStart - 2 * HOUR_MS);
    await ctx.db.insert("messages", {
      id: "hidden",
      chat_id: "chat_main",
      user_id: USER,
      role: "user",
      is_hidden: true,
      update_time: burstStart - 2 * HOUR_MS - 1,
      _creationTime: burstStart - 2 * HOUR_MS - 1,
      parts: [{ type: "text", text: "HIDDEN TEXT" }],
    });
    await ctx.db.insert("messages", {
      id: "system",
      chat_id: "chat_main",
      user_id: USER,
      role: "system",
      update_time: burstStart - HOUR_MS,
      _creationTime: burstStart - HOUR_MS,
      parts: [{ type: "text", text: "SYSTEM TEXT" }],
    });
    // Written after the burst: it cannot have preceded it.
    await ctx.db.insert("messages", {
      id: "after",
      chat_id: "chat_main",
      user_id: USER,
      role: "user",
      update_time: burstStart + 5 * MINUTE_MS,
      _creationTime: burstStart + 5 * MINUTE_MS,
      parts: [{ type: "text", text: "LATER TEXT" }],
    });
    // A run that started after the burst ended.
    await ctx.db.insert("messages", {
      id: "later-run",
      chat_id: "chat_main",
      user_id: USER,
      role: "assistant",
      trigger_run_id: "run_later",
      generation_started_at: burstStart + 10 * MINUTE_MS,
      generation_time_ms: MINUTE_MS,
      update_time: burstStart + 11 * MINUTE_MS,
      _creationTime: burstStart + 11 * MINUTE_MS,
      parts: [command("call-later", "LATER COMMAND")],
    });
    // Another account's chat, and its row placed under this account's chat.
    await seedActivity(ctx, "chat_other", burstStart - HOUR_MS, {
      user: "someone_else",
    });
    await ctx.db.insert("messages", {
      id: "foreign",
      chat_id: "chat_main",
      user_id: "someone_else",
      role: "user",
      update_time: burstStart - 2 * HOUR_MS - 1,
      _creationTime: burstStart - 2 * HOUR_MS - 1,
      parts: [{ type: "text", text: "FOREIGN TEXT" }],
    });

    const result = await read(ctx);
    expect(result).toMatchObject({
      status: "ok",
      windowStart: burstStart - 24 * HOUR_MS,
      windowEnd: burst.burstEnd + MINUTE_MS,
      coverage: {
        chatsScanned: 2,
        chatsWithoutCommands: 1,
        chatsOmitted: 0,
        scanTruncated: false,
      },
    });
    expect(result.chats).toEqual([
      {
        chatId: "chat_main",
        runIds: ["run_chat_main"],
        userMessages: [
          {
            messageId: "chat_main-user",
            text: "REQUEST chat_main",
            truncated: false,
          },
        ],
        commands: [
          {
            messageId: "chat_main-assistant",
            toolCallId: "call-chat_main",
            tool: "run_terminal_cmd",
            text: "COMMAND chat_main",
            truncated: false,
          },
        ],
        coverage: expect.objectContaining({
          historyTruncated: false,
          incompleteToolCalls: 0,
        }),
      },
    ]);
    const serialized = JSON.stringify(result);
    for (const excluded of [
      "UNCORROBORATED TEXT",
      "HIDDEN TEXT",
      "SYSTEM TEXT",
      "REASONING TEXT",
      "ASSISTANT TEXT",
      "TOOL OUTPUT",
      "LATER TEXT",
      "LATER COMMAND",
      "FOREIGN TEXT",
      "chat_other",
      "chat_deleted",
    ])
      expect(serialized).not.toContain(excluded);
  });

  it("does not combine an earlier run's request or commands with the latest run", async () => {
    const ctx = reviewDatabase();
    const earlier = burstStart - 2 * HOUR_MS;
    await seedActivity(ctx, "chat_main", earlier);
    const latest = burstStart - HOUR_MS;
    await ctx.db.insert("messages", {
      id: "latest-user",
      chat_id: "chat_main",
      user_id: USER,
      role: "user",
      update_time: latest - MINUTE_MS,
      _creationTime: latest - MINUTE_MS,
      parts: [{ type: "text", text: "LATEST REQUEST" }],
    });
    await ctx.db.insert("messages", {
      id: "latest-assistant",
      chat_id: "chat_main",
      user_id: USER,
      role: "assistant",
      trigger_run_id: "run_latest",
      generation_started_at: latest,
      generation_time_ms: MINUTE_MS,
      update_time: latest + MINUTE_MS,
      _creationTime: latest + MINUTE_MS,
      parts: [command("call-latest", "LATEST COMMAND")],
    });
    const result = await read(ctx);
    expect(result.chats[0]).toMatchObject({
      runIds: ["run_latest"],
      coverage: { userMessagesOmitted: 1 },
      userMessages: [{ messageId: "latest-user", text: "LATEST REQUEST" }],
      commands: [{ messageId: "latest-assistant", text: "LATEST COMMAND" }],
    });
  });

  it("marks a selected run incomplete when a later saved row has no duration", async () => {
    const ctx = reviewDatabase();
    const at = burstStart - HOUR_MS;
    await seedActivity(ctx, "chat_main", at);
    await ctx.db.insert("messages", {
      id: "late-assistant",
      chat_id: "chat_main",
      user_id: USER,
      role: "assistant",
      trigger_run_id: "run_chat_main",
      generation_started_at: at + MINUTE_MS,
      _creationTime: at + 2 * MINUTE_MS,
      parts: [command("call-late", "LATER COMMAND")],
    });
    const result = await read(ctx);
    expect(result.chats[0].coverage.incompleteToolCalls).toBe(1);
    expect(result.chats[0].commands).toHaveLength(1);
  });

  it("does not accept a command row that would exceed the chat byte budget", async () => {
    const ctx = reviewDatabase();
    const at = burstStart - HOUR_MS;
    await seedActivity(ctx, "chat_main", at, {
      commandText: "a".repeat(800 * 1024),
    });
    await ctx.db.insert("messages", {
      id: "large-later-user",
      chat_id: "chat_main",
      user_id: USER,
      role: "user",
      update_time: at + 2 * MINUTE_MS,
      _creationTime: at + 2 * MINUTE_MS,
      parts: [{ type: "text", text: "b".repeat(800 * 1024) }],
    });
    const result = await read(ctx);
    expect(result.chats).toEqual([]);
    expect(result.coverage.scanTruncated).toBe(true);
  });

  it("does not count a truncated chat as having no command evidence", async () => {
    const ctx = reviewDatabase();
    const at = burstStart - HOUR_MS;
    await seedActivity(ctx, "chat_main", at);
    for (let index = 0; index < 80; index++) {
      const time = at + MINUTE_MS + index + 1;
      await ctx.db.insert("messages", {
        id: `later-user-${index}`,
        chat_id: "chat_main",
        user_id: USER,
        role: "user",
        update_time: time,
        _creationTime: time,
        parts: [],
      });
    }
    const result = await read(ctx);
    expect(result.chats).toEqual([]);
    expect(result.coverage).toMatchObject({
      chatsWithoutCommands: 0,
      scanTruncated: true,
    });
  });

  it("marks a chat incomplete when it has history before the window", async () => {
    const ctx = reviewDatabase();
    await ctx.db.insert("messages", {
      id: "older",
      chat_id: "chat_main",
      user_id: USER,
      role: "user",
      update_time: burstStart - 30 * HOUR_MS,
      _creationTime: burstStart - 30 * HOUR_MS,
      parts: [{ type: "text", text: "OLDER SCOPE TEXT" }],
    });
    await seedActivity(ctx, "chat_main", burstStart - HOUR_MS);
    const result = await read(ctx);
    expect(result.chats[0].coverage.historyTruncated).toBe(true);
    expect(JSON.stringify(result)).not.toContain("OLDER SCOPE TEXT");
  });

  it("reads nothing once the window's case exists", async () => {
    const ctx = reviewDatabase();
    await seedActivity(ctx, "chat_main", burstStart - HOUR_MS);
    await invoke("recordCase", ctx, {
      serviceKey: KEY,
      reference,
      digest: "d".repeat(64),
      ciphertext,
    });
    await expect(read(ctx)).resolves.toEqual({ status: "case_exists" });
  });

  it("returns nothing for an account being deleted", async () => {
    const ctx = reviewDatabase();
    await seedActivity(ctx, "chat_main", burstStart - HOUR_MS);
    await ctx.db.insert("user_deletion_fences", { user_id: USER });
    await expect(read(ctx)).resolves.toEqual({ status: "unavailable" });
  });

  it.each([
    ["older than a day", -25 * HOUR_MS],
    ["in the future", 40 * MINUTE_MS],
  ])("rejects a burst %s", async (_label, shift) => {
    const ctx = reviewDatabase();
    await expect(
      read(ctx, {
        burstStart: burstStart + shift,
        burstEnd: burst.burstEnd + shift,
      }),
    ).rejects.toThrow("Invalid burst window");
  });

  it("bounds the chats it scans and returns, and reports what it left out", async () => {
    const ctx = reviewDatabase();
    // Twenty-one chats updated in the window, oldest first.
    for (let index = 0; index < 21; index++)
      await seedActivity(
        ctx,
        `chat_${String(index).padStart(2, "0")}`,
        burstStart - (21 - index) * HOUR_MS,
        index === 20
          ? { chat: { _creationTime: burstStart - 30 * HOUR_MS } }
          : {},
      );
    const result = await read(ctx);
    expect(result.coverage).toEqual({
      chatsScanned: 20,
      chatsWithoutCommands: 0,
      chatsOmitted: 17,
      scanTruncated: true,
    });
    // The chats whose commands started closest to the burst.
    expect(result.chats.map((chat: any) => chat.chatId)).toEqual([
      "chat_20",
      "chat_19",
      "chat_18",
    ]);
  });

  it("stops reading a long chat and reports it as truncated", async () => {
    const ctx = reviewDatabase();
    for (let index = 0; index < 100; index++)
      await ctx.db.insert("messages", {
        id: `filler-${index}`,
        chat_id: "chat_main",
        user_id: USER,
        role: "user",
        update_time: burstStart - 3 * HOUR_MS + index,
        _creationTime: burstStart - 3 * HOUR_MS + index,
        parts: [{ type: "text", text: `filler ${index}` }],
      });
    await seedActivity(ctx, "chat_main", burstStart - HOUR_MS);
    const result = await read(ctx);
    expect(result.chats[0].coverage).toMatchObject({
      rawReads: 80,
      historyTruncated: true,
    });
  });
});

describe("recordCase", () => {
  const reference = "AB-0123abcd-0000-4000-8000-00000000abcd";
  const caseArgs = {
    serviceKey: KEY,
    reference,
    digest: "d".repeat(64),
    ciphertext,
  };

  it("creates one new operator case and never overwrites a reviewed one", async () => {
    const ctx = reviewDatabase();
    await expect(invoke("recordCase", ctx, caseArgs)).resolves.toEqual({
      outcome: "created",
    });
    expect(ctx.tables.abuse_cases).toEqual([
      expect.objectContaining({
        reference,
        kind: "abuse",
        status: "new",
        evidenceHold: false,
        ciphertext,
      }),
    ]);
    expect(ctx.tables.abuse_events).toEqual([
      expect.objectContaining({
        actor: "egress_abuse_review",
        kind: "received",
      }),
    ]);
    // An operator starts reviewing; a later burst in the same window retries.
    const row = ctx.tables.abuse_cases[0];
    Object.assign(row, { status: "reviewing", revision: 3 });
    await expect(
      invoke("recordCase", ctx, {
        ...caseArgs,
        ciphertext: "v1.k1.newer.evidence.value",
      }),
    ).resolves.toEqual({ outcome: "existing" });
    expect(ctx.tables.abuse_cases).toHaveLength(1);
    expect(ctx.tables.abuse_cases[0]).toMatchObject({
      status: "reviewing",
      revision: 3,
      ciphertext,
    });
    expect(ctx.tables.abuse_events).toHaveLength(1);
    // Never a notice, restriction or outbound message.
    for (const table of [
      "user_suspensions",
      "abuse_notifications",
      "abuse_responses",
      "local_sandbox_tokens",
    ])
      expect(ctx.tables[table] ?? []).toHaveLength(0);
  });

  it.each([
    ["plaintext evidence", { ciphertext: "user ran nmap against a target" }],
    ["an unknown encryption key", { ciphertext: "v1.k9.nonce.tag.data" }],
    ["a malformed reference", { reference: "AB-not-a-reference" }],
    ["a malformed digest", { digest: "xyz" }],
  ])("rejects %s", async (_label, overrides) => {
    const ctx = reviewDatabase();
    await expect(
      invoke("recordCase", ctx, { ...caseArgs, ...overrides }),
    ).rejects.toThrow();
    expect(ctx.tables.abuse_cases ?? []).toHaveLength(0);
  });
});
