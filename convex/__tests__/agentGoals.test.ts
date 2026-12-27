jest.mock("../lib/serviceFunctions", () => ({
  mutation: (c: unknown) => c,
  query: (c: unknown) => c,
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn(),
}));
import {
  start,
  pauseForCanceledRun,
  update,
  markMessage,
  control,
  claimRun,
  associateStartedRun,
  claimDispatch,
  checkpoint,
  finish,
  failDispatch,
  get,
  evidenceForBackend,
  retainedResultsForBackend,
} from "../agentGoals";
import { validateServiceKey } from "../lib/utils";

const invoke = (fn: unknown, ctx: unknown, args: unknown): Promise<any> =>
  (fn as { handler: (c: unknown, a: unknown) => Promise<any> }).handler(
    ctx,
    args,
  );
const owner = { serviceKey: "synthetic", chatId: "chat", userId: "owner" };
const startArgs = {
  ...owner,
  objective: "Create marker",
  criteria: ["Marker exists"],
  sandboxPreference: "e2b",
  permissionMode: "ask_approval",
  selectedModel: "auto",
};
function database() {
  const rows = new Map<string, any>([
    ["chat-doc", { _id: "chat-doc", id: "chat", user_id: "owner" }],
  ]);
  const tables = new Map<string, string[]>([
    ["chats", ["chat-doc"]],
    ["agent_goals", []],
    ["messages", []],
  ]);
  const ctx = {
    auth: { getUserIdentity: async () => ({ subject: "owner" }) },
    db: {
      query: (table: string) => ({
        withIndex: (_name: string, callback: (q: any) => unknown) => {
          let field = "",
            value: unknown;
          callback({
            eq: (f: string, v: unknown) => {
              field = f;
              value = v;
            },
          });
          return {
            unique: async () =>
              tables
                .get(table)
                ?.map((id) => rows.get(id))
                .find((r) => r[field] === value) ?? null,
          };
        },
      }),
      get: async (id: string) => rows.get(id) ?? null,
      insert: async (table: string, fields: unknown) => {
        const id = `${table}:${tables.get(table)?.length ?? 0}`;
        rows.set(id, { _id: id, _creationTime: 1, ...(fields as object) });
        tables.set(table, [...(tables.get(table) ?? []), id]);
        return id;
      },
      patch: async (id: string, fields: unknown) => {
        rows.set(id, { ...rows.get(id), ...(fields as object) });
      },
      replace: async (id: string, fields: unknown) => {
        rows.set(id, { _id: id, _creationTime: 1, ...(fields as object) });
      },
    },
  };
  return {
    ctx,
    chat: () => rows.get("chat-doc"),
    goal: () => rows.get("agent_goals:0"),
    message: (id: string, parts: unknown[], chat_id = "chat") =>
      ctx.db.insert("messages", { id, chat_id, parts, role: "assistant" }),
  };
}
const proof = {
  criterion: 0,
  runId: "r1",
  toolCallId: "cmd",
  explanation: "Observed marker",
};
const result = {
  type: "tool-run_terminal_cmd",
  toolCallId: "cmd",
  state: "output-available",
  output: { result: { exitCode: 0, output: "marker" } },
};
const terminal = {
  ...owner,
  runId: "r1",
  canceled: false,
  failed: false,
  usageExhausted: false,
  finishReason: "stop",
};

describe("persistent goal lifecycle", () => {
  beforeEach(() => jest.clearAllMocks());
  it.each([false, true])(
    "keeps canceled command results for independent verification after Resume (retry=%s)",
    async (retry) => {
      const db = database();
      await invoke(start, db.ctx, startArgs);
      await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
      const messageId = retry ? "r1-retry" : "r1";
      if (!retry) await db.message(messageId, [result]);
      await invoke(pauseForCanceledRun, db.ctx, { ...owner, runId: "r1" });
      await invoke(finish, db.ctx, {
        ...terminal,
        canceled: true,
        messageIds: [messageId],
      });
      expect(db.goal().state).toBe("paused");
      expect(db.goal().evidence).toEqual([]);
      if (retry) {
        // onCancel settles before the streaming retry saves its final parts.
        expect(await invoke(retainedResultsForBackend, db.ctx, owner)).toEqual(
          [],
        );
        const docId = await db.message(messageId, [result]);
        await db.ctx.db.patch(docId, { trigger_run_id: "r1" });
      }
      db.chat().active_trigger_run_id = undefined;
      await invoke(control, db.ctx, { ...owner, action: "resume" });
      await invoke(claimRun, db.ctx, { ...owner, generation: 2, runId: "r2" });
      const retained = await invoke(retainedResultsForBackend, db.ctx, owner);
      expect(retained).toEqual([
        expect.objectContaining({
          runId: "r1",
          toolCallId: "cmd",
          eligibleEvidence: true,
        }),
      ]);
      await db.message("r2", [
        { type: "text", text: "Both replies received; marker was observed." },
      ]);
      await invoke(finish, db.ctx, {
        ...terminal,
        runId: "r2",
        judgment: {
          verdict: "done",
          reason: "Actual saved command verified",
          evidence: [proof],
        },
      });
      expect(db.goal().state).toBe("achieved");
      expect(db.goal().evidence).toEqual([{ ...proof, messageId }]);
    },
  );

  it("rejects unregistered, cross-chat and superseded command results after cancellation", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await db.message("r1", [result], "different-chat");
    await db.message("unregistered", [result]);
    await invoke(pauseForCanceledRun, db.ctx, { ...owner, runId: "r1" });
    await invoke(finish, db.ctx, {
      ...terminal,
      canceled: true,
      messageIds: ["unregistered"],
    });
    expect(await invoke(retainedResultsForBackend, db.ctx, owner)).toEqual([]);
    db.chat().active_trigger_run_id = undefined;
    await invoke(update, db.ctx, {
      ...owner,
      generation: 1,
      objective: "Different objective",
      criteria: ["Different result"],
    });
    await invoke(finish, db.ctx, {
      ...terminal,
      canceled: true,
      messageIds: ["unregistered"],
    });
    await invoke(control, db.ctx, { ...owner, action: "resume" });
    await invoke(claimRun, db.ctx, { ...owner, generation: 3, runId: "r2" });
    await db.message("r2", [{ type: "text", text: "Claimed completion" }]);
    await invoke(finish, db.ctx, {
      ...terminal,
      runId: "r2",
      judgment: {
        verdict: "done",
        reason: "Untrusted claim",
        evidence: [proof, { ...proof, runId: "unregistered" }],
      },
    });
    expect(db.goal().state).not.toBe("achieved");
    expect(db.goal().evidence).toEqual([]);
  });

  it("does not count repeated historical evidence as new progress", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await db.message("r1", [result]);
    const judgment = {
      verdict: "continue",
      reason: "More work remains",
      evidence: [proof],
    };
    await invoke(finish, db.ctx, { ...terminal, judgment });
    for (const generation of [2, 3]) {
      const runId = `r${generation}`;
      db.chat().active_trigger_run_id = undefined;
      await invoke(claimRun, db.ctx, { ...owner, generation, runId });
      await db.message(runId, [{ type: "text", text: "Same prior marker" }]);
      await invoke(finish, db.ctx, { ...terminal, runId, judgment });
    }
    expect(db.goal().noProgressRuns).toBe(2);
    expect(db.goal().state).toBe("blocked");
  });

  it("replaces a paused goal from its composer version and rejects stale or cleared edits", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(control, db.ctx, { ...owner, action: "pause" });
    const original = db.goal().generation;
    const replacement = {
      ...startArgs,
      expectedGeneration: original,
      objective: "Updated request",
      criteria: ["Updated request"],
    };
    await invoke(start, db.ctx, replacement);
    expect(db.goal()).toMatchObject({
      objective: "Updated request",
      generation: original + 1,
      evidence: [],
      state: "queued",
    });
    await invoke(control, db.ctx, { ...owner, action: "pause" });
    await expect(invoke(start, db.ctx, replacement)).rejects.toThrow(
      "goal changed",
    );
    const current = db.goal().generation;
    await invoke(control, db.ctx, { ...owner, action: "clear" });
    await expect(
      invoke(start, db.ctx, { ...replacement, expectedGeneration: current }),
    ).rejects.toThrow("goal changed");
    expect(db.goal().deletedAt).toBeDefined();
  });
  it("freezes composer Stop across late settlement and excludes pauses from the completion receipt", async () => {
    const clock = jest.spyOn(Date, "now");
    try {
      clock.mockReturnValue(1000);
      const db = database();
      await invoke(start, db.ctx, startArgs);
      await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
      clock.mockReturnValue(6000);
      await invoke(pauseForCanceledRun, db.ctx, { ...owner, runId: "r1" });
      expect(db.goal().elapsedMs).toBe(5000);
      clock.mockReturnValue(66000);
      await invoke(finish, db.ctx, { ...terminal, canceled: true });
      await invoke(control, db.ctx, { ...owner, action: "pause" });
      expect(db.goal().elapsedMs).toBe(5000);
      db.chat().active_trigger_run_id = undefined;
      await invoke(control, db.ctx, { ...owner, action: "resume" });
      await invoke(claimRun, db.ctx, { ...owner, generation: 2, runId: "r2" });
      clock.mockReturnValue(69000);
      await invoke(checkpoint, db.ctx, {
        ...owner,
        runId: "r2",
        checkpoint: {
          outcome: "achieved",
          progress: "Observed marker",
          evidence: [{ ...proof, runId: "r2" }],
        },
      });
      const messageId = await db.message("r2", [result]);
      await invoke(finish, db.ctx, {
        ...terminal,
        runId: "r2",
        judgment: { verdict: "done", reason: "Marker observed" },
      });
      expect(db.goal().state).toBe("achieved");
      expect(db.goal().elapsedMs).toBe(8000);
      expect((await db.ctx.db.get(messageId)).goal.achievedElapsedMs).toBe(
        8000,
      );
    } finally {
      clock.mockRestore();
    }
  });
  it("makes a queued worker stoppable before claim without spending a run", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    const run = { ...owner, generation: 1, runId: "r1" };
    expect(await invoke(associateStartedRun, db.ctx, run)).toBe(true);
    expect(db.chat().active_trigger_run_id).toBe("r1");
    expect(db.goal()).toMatchObject({ state: "queued", runs: 0 });
    await invoke(pauseForCanceledRun, db.ctx, { ...owner, runId: "r1" });
    expect(db.goal()).toMatchObject({ state: "paused", runs: 0 });
    expect(await invoke(claimRun, db.ctx, run)).toBeNull();
  });
  it("does not undo worker claims, pauses, or completion during start association", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    const run = { ...owner, generation: 1, runId: "r1" };
    await invoke(claimRun, db.ctx, run);
    await invoke(pauseForCanceledRun, db.ctx, { ...owner, runId: "r1" });
    const canceledAt = db.chat().canceled_at;
    expect(await invoke(associateStartedRun, db.ctx, run)).toBe(true);
    expect(db.chat().canceled_at).toBe(canceledAt);
    expect(db.goal()).toMatchObject({ state: "paused", runs: 1 });
    db.goal().activeRunId = undefined;
    db.chat().active_trigger_run_id = undefined;
    db.goal().state = "achieved";
    expect(await invoke(associateStartedRun, db.ctx, run)).toBe(true);
    expect(db.chat().active_trigger_run_id).toBeUndefined();
  });
  it("fences delayed association after goal edits, deletion, and competing work", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    const run = { ...owner, generation: 1, runId: "r1" };
    db.goal().generation = 2;
    expect(await invoke(associateStartedRun, db.ctx, run)).toBe(false);
    db.goal().generation = 1;
    db.goal().deletedAt = 1;
    expect(await invoke(associateStartedRun, db.ctx, run)).toBe(false);
    db.goal().deletedAt = undefined;
    db.goal().state = "paused";
    expect(await invoke(associateStartedRun, db.ctx, run)).toBe(false);
    db.goal().state = "queued";
    db.chat().active_trigger_run_id = "new-run";
    expect(await invoke(associateStartedRun, db.ctx, run)).toBe(false);
    expect(db.chat().active_trigger_run_id).toBe("new-run");
  });
  it("requires authenticated ownership and the service key", async () => {
    const db = database();
    db.chat().user_id = "other";
    await expect(invoke(start, db.ctx, startArgs)).rejects.toThrow(
      "Goal chat unavailable",
    );
    expect(validateServiceKey).toHaveBeenCalledWith("synthetic");
    await expect(invoke(get, db.ctx, { chatId: "chat" })).resolves.toBeNull();
    db.chat().user_id = "owner";
    db.chat().deletion_started_at = 1;
    await expect(invoke(get, db.ctx, { chatId: "chat" })).resolves.toBeNull();
    await expect(invoke(start, db.ctx, startArgs)).rejects.toThrow();
  });
  it("claims one worker per generation and rejects duplicate and stale dispatches", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    expect(
      await invoke(claimDispatch, db.ctx, {
        ...owner,
        generation: 1,
        dispatchId: "d1",
      }),
    ).toBe(true);
    expect(
      await invoke(claimDispatch, db.ctx, {
        ...owner,
        generation: 1,
        dispatchId: "d2",
      }),
    ).toBe(false);
    expect(
      await invoke(claimRun, db.ctx, {
        ...owner,
        generation: 1,
        runId: "r1",
        approvalSessionId: "approval1",
      }),
    ).not.toBeNull();
    expect(db.chat().active_agent_approval_session_id).toBe("approval1");
    expect(
      await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r2" }),
    ).toBeNull();
    expect(db.goal().runs).toBe(1);
  });
  it("pauses only the canceled run's goal and retains progress for resume", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await invoke(pauseForCanceledRun, db.ctx, { ...owner, runId: "old-run" });
    expect(db.goal().state).toBe("running");
    await invoke(pauseForCanceledRun, db.ctx, { ...owner, runId: "r1" });
    expect(db.goal()).toMatchObject({
      state: "paused",
      objective: startArgs.objective,
      runs: 1,
    });
    await invoke(finish, db.ctx, { ...terminal, canceled: true });
    expect(db.goal().state).toBe("paused");
    expect(db.goal().activeRunId).toBeUndefined();
    db.chat().active_trigger_run_id = undefined;
    await invoke(control, db.ctx, { ...owner, action: "resume" });
    expect(db.goal()).toMatchObject({ state: "queued", runs: 1 });
  });

  it("keeps cancellation resumable when worker cleanup wins the race, while explicit stop stays stopped", async () => {
    for (const explicitStop of [false, true]) {
      const db = database();
      await invoke(start, db.ctx, startArgs);
      await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
      if (explicitStop)
        await invoke(control, db.ctx, { ...owner, action: "stop" });
      await invoke(finish, db.ctx, { ...terminal, canceled: true });
      expect(db.goal().state).toBe(explicitStop ? "canceled" : "paused");
      expect(db.goal().activeRunId).toBeUndefined();
    }
  });

  it("does not pause an unrelated run or an already completed or deleted goal", async () => {
    const db = database();
    await invoke(pauseForCanceledRun, db.ctx, { ...owner, runId: "ordinary" });
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    db.chat().active_trigger_run_id = "new-run";
    await invoke(pauseForCanceledRun, db.ctx, { ...owner, runId: "r1" });
    expect(db.goal().state).toBe("running");
    db.chat().active_trigger_run_id = "r1";
    db.goal().state = "achieved";
    await invoke(pauseForCanceledRun, db.ctx, { ...owner, runId: "r1" });
    expect(db.goal().state).toBe("achieved");
    db.goal().state = "canceled";
    db.goal().deletedAt = 123;
    await invoke(pauseForCanceledRun, db.ctx, { ...owner, runId: "r1" });
    expect(db.goal().state).toBe("canceled");
  });

  it("keeps pause authoritative against late checkpoints, completion, and dispatch", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await invoke(control, db.ctx, { ...owner, action: "pause" });
    expect(
      await invoke(checkpoint, db.ctx, {
        ...owner,
        runId: "r1",
        checkpoint: {
          outcome: "achieved",
          progress: "Late result",
          evidence: [proof],
        },
      }),
    ).toBe(false);
    await invoke(finish, db.ctx, {
      ...terminal,
      judgment: { verdict: "done", reason: "Late judge" },
    });
    expect(db.goal().state).toBe("paused");
    expect(db.goal().activeRunId).toBeUndefined();
    db.chat().active_trigger_run_id = undefined;
    await invoke(control, db.ctx, { ...owner, action: "resume" });
    expect(db.goal().runs).toBe(1);
    expect(db.goal().generation).toBe(2);
    expect(
      await invoke(claimRun, db.ctx, {
        ...owner,
        generation: 1,
        runId: "stale",
      }),
    ).toBeNull();
  });
  it("settles a question as needs_input without a checkpoint, then accepts a fresh reply run", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await db.message("r1", [
      { type: "text", text: "Which word should I write?" },
    ]);
    await invoke(finish, db.ctx, {
      ...terminal,
      judgment: { verdict: "needs_input", reason: "Which word?", evidence: [] },
    });
    expect(db.goal()).toMatchObject({
      state: "needs_input",
      reason: "Which word?",
      progress: "Which word?",
      evidence: [],
    });
    expect(db.goal().activeRunId).toBeUndefined();
    expect(db.goal().continuationSourceRunId).toBeUndefined();
    expect(db.goal().activeSince).toBeUndefined();
    db.chat().active_trigger_run_id = undefined;
    await invoke(control, db.ctx, { ...owner, action: "resume" });
    expect(
      await invoke(claimRun, db.ctx, {
        ...owner,
        generation: db.goal().generation,
        runId: "r2",
      }),
    ).not.toBeNull();
  });
  it("persists automatic proof and completion without a checkpoint", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    const id = await db.message("r1", [result]);
    await invoke(finish, db.ctx, {
      ...terminal,
      judgment: {
        verdict: "done",
        reason: "Marker observed",
        evidence: [proof],
      },
    });
    expect(db.goal().state).toBe("achieved");
    expect(db.goal().evidence).toEqual([{ ...proof, messageId: "r1" }]);
    expect(
      (await db.ctx.db.get(id)).goal.achievedElapsedMs,
    ).toBeGreaterThanOrEqual(0);
  });
  it.each([
    "TEXT_ONLY_GOAL_OK",
    "First paragraph\n" + "A detailed explanation. ".repeat(100),
  ])(
    "settles a verified reply-only deliverable using its complete saved response (%#)",
    async (text) => {
      const db = database();
      await invoke(start, db.ctx, {
        ...startArgs,
        objective: "Deliver the requested reply",
        criteria: ["Deliver the requested reply"],
      });
      await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
      const id = await db.message("r1", [
        ...text.split("\n").map((part) => ({ type: "text", text: part })),
      ]);
      await invoke(finish, db.ctx, {
        ...terminal,
        judgment: {
          verdict: "done",
          reason: "Reply delivered",
          evidence: [],
          responseEvidence: { messageId: "r1", text },
        },
      });
      expect(db.goal().state).toBe("achieved");
      expect(db.goal().judgment.responseEvidence).toEqual({
        messageId: "r1",
        text,
      });
      expect(
        (await db.ctx.db.get(id)).goal.achievedElapsedMs,
      ).toBeGreaterThanOrEqual(0);
      expect(db.goal().continuationSourceRunId).toBeUndefined();
    },
  );
  it("settles a chat-only deliverable after a corrected wait without another run", async () => {
    const db = database();
    await invoke(start, db.ctx, {
      ...startArgs,
      objective: "Ask then report the answer in chat",
      criteria: ["Report the supplied answer"],
    });
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    const text = "Confirmed Alpha";
    await db.message("r1", [
      {
        type: "tool-wait_for_user",
        toolCallId: "invalid",
        state: "output-error",
        errorText: "Question too long",
      },
      {
        type: "tool-wait_for_user",
        toolCallId: "valid",
        state: "output-available",
        output: {
          success: true,
          wait_outcome: "message_arrived",
          reply: "Alpha",
        },
      },
      { type: "text", text },
    ]);
    await invoke(finish, db.ctx, {
      ...terminal,
      judgment: {
        verdict: "done",
        reason: "Actual answer reported",
        responseEvidence: { messageId: "r1", text },
        evidence: [],
      },
    });
    expect(db.goal().state).toBe("achieved");
    expect(db.goal().continuationSourceRunId).toBeUndefined();
  });

  it.each([
    "wrong-chat",
    "user-message",
    "historical",
    "changed-text",
    "empty",
    "oversized",
    "verification",
    "retry-tool",
    "pending-wait",
  ])(
    "rejects %s response evidence without recording an achievement",
    async (kind) => {
      const db = database();
      await invoke(start, db.ctx, {
        ...startArgs,
        verificationCommand:
          kind === "verification" ? "test -f marker" : undefined,
      });
      await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
      const text =
        kind === "empty"
          ? " "
          : kind === "oversized"
            ? "x".repeat(16001)
            : "TEXT_ONLY_GOAL_OK";
      const id = await db.message(
        "r1",
        [
          {
            type: "text",
            text: kind === "changed-text" ? `${text} EXTRA` : text,
          },
        ],
        kind === "wrong-chat" ? "other-chat" : "chat",
      );
      if (kind === "user-message") await db.ctx.db.patch(id, { role: "user" });
      await db.message("old", [{ type: "text", text }]);
      if (kind === "retry-tool") await db.message("retry", [result]);
      if (kind === "pending-wait")
        await db.message("retry", [
          {
            type: "tool-wait_for_user",
            toolCallId: "pending",
            state: "input-available",
          },
        ]);
      await invoke(finish, db.ctx, {
        ...terminal,
        messageIds: ["retry-tool", "pending-wait"].includes(kind)
          ? ["r1", "retry"]
          : ["r1"],
        judgment: {
          verdict: "done",
          reason: "Claim",
          evidence: [],
          responseEvidence: {
            messageId: kind === "historical" ? "old" : "r1",
            text,
          },
        },
      });
      expect(db.goal().state).not.toBe("achieved");
      expect(db.goal().judgment.responseEvidence).toBeUndefined();
      expect((await db.ctx.db.get(id)).goal).toBeUndefined();
    },
  );
  it.each(["canceled", "failed", "usageExhausted"])(
    "keeps %s authoritative over verified response completion",
    async (boundary) => {
      const db = database();
      await invoke(start, db.ctx, startArgs);
      await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
      const id = await db.message("r1", [{ type: "text", text: "Reply" }]);
      await invoke(finish, db.ctx, {
        ...terminal,
        [boundary]: true,
        judgment: {
          verdict: "done",
          reason: "Reply",
          responseEvidence: { messageId: "r1", text: "Reply" },
        },
      });
      expect(db.goal().state).toBe(
        {
          canceled: "paused",
          failed: "failed",
          usageExhausted: "usage_exhausted",
        }[boundary],
      );
      expect((await db.ctx.db.get(id)).goal).toBeUndefined();
    },
  );
  it.each([
    { ...proof, runId: "unrelated" },
    { ...proof, criterion: 9 },
    { ...proof, toolCallId: "invented" },
  ])(
    "rejects automatic proof without current-run provenance: %p",
    async (invalid) => {
      const db = database();
      await invoke(start, db.ctx, startArgs);
      await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
      await db.message("r1", [result]);
      await invoke(finish, db.ctx, {
        ...terminal,
        judgment: { verdict: "done", reason: "Claim", evidence: [invalid] },
      });
      expect(db.goal().state).toBe("queued");
      expect(db.goal().evidence).toEqual([]);
    },
  );
  it("verifies saved evidence, including fallback message IDs, before completion", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await invoke(checkpoint, db.ctx, {
      ...owner,
      runId: "r1",
      checkpoint: {
        outcome: "achieved",
        progress: "Observed marker",
        evidence: [proof],
      },
    });
    const messageDocId = await db.message("retry-message", [result]);
    await invoke(finish, db.ctx, {
      ...terminal,
      messageId: "retry-message",
      judgment: { verdict: "done", reason: "Marker observed" },
    });
    expect(db.goal().state).toBe("achieved");
    expect(
      (await db.ctx.db.get(messageDocId)).goal.achievedElapsedMs,
    ).toBeGreaterThanOrEqual(0);
    expect(db.goal().achievedAt).toBeGreaterThanOrEqual(db.goal().startedAt);
    expect(db.goal().evidence[0].messageId).toBe("retry-message");
    expect(
      (await invoke(evidenceForBackend, db.ctx, owner))[0].result,
    ).toContain("marker");
  });
  it("retains proofs from registered provider retry messages without importing other history", async () => {
    const db = database();
    await invoke(start, db.ctx, {
      ...startArgs,
      criteria: ["First marker", "Second marker"],
    });
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await db.message("r1", [result]);
    await db.message("retry-message", [{ ...result, toolCallId: "cmd2" }]);
    await invoke(checkpoint, db.ctx, {
      ...owner,
      runId: "r1",
      checkpoint: {
        outcome: "achieved",
        progress: "Both markers",
        evidence: [proof, { ...proof, criterion: 1, toolCallId: "cmd2" }],
      },
    });
    await invoke(finish, db.ctx, {
      ...terminal,
      messageId: "retry-message",
      messageIds: ["r1", "retry-message"],
      judgment: { verdict: "done", reason: "Both markers observed" },
    });
    expect(db.goal().state).toBe("achieved");
    expect(
      db.goal().evidence.map((e: any) => [e.criterion, e.messageId]),
    ).toEqual([
      [0, "r1"],
      [1, "retry-message"],
    ]);
  });
  it("requires the verification command in the final retry message", async () => {
    const db = database();
    await invoke(start, db.ctx, {
      ...startArgs,
      verificationCommand: "verify-marker",
    });
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await db.message("r1", [
      { ...result, input: { command: "verify-marker" } },
    ]);
    await db.message("retry-message", []);
    await invoke(checkpoint, db.ctx, {
      ...owner,
      runId: "r1",
      checkpoint: {
        outcome: "achieved",
        progress: "Marker",
        evidence: [proof],
      },
    });
    await invoke(finish, db.ctx, {
      ...terminal,
      messageId: "retry-message",
      messageIds: ["r1", "retry-message"],
      judgment: { verdict: "done", reason: "Marker" },
    });
    expect(db.goal().state).toBe("queued");
    expect(db.goal().evidence[0].messageId).toBe("r1");
  });
  it("rejects a completion claim backed by another chat's message", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await invoke(checkpoint, db.ctx, {
      ...owner,
      runId: "r1",
      checkpoint: { outcome: "achieved", progress: "Claim", evidence: [proof] },
    });
    await db.message("r1", [result], "other-chat");
    await invoke(finish, db.ctx, {
      ...terminal,
      judgment: { verdict: "done", reason: "Claim" },
    });
    expect(db.goal().state).toBe("queued");
    expect(db.goal().evidence).toEqual([]);
  });
  it("waits until the wake time and can recover a failed delayed dispatch", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await invoke(checkpoint, db.ctx, {
      ...owner,
      runId: "r1",
      checkpoint: {
        outcome: "wait",
        progress: "Authorized job pending",
        evidence: [],
        waitSeconds: 30,
      },
    });
    await invoke(finish, db.ctx, terminal);
    db.chat().active_trigger_run_id = undefined;
    expect(db.goal().state).toBe("waiting");
    expect(
      await invoke(claimRun, db.ctx, { ...owner, generation: 2, runId: "r2" }),
    ).toBeNull();
    db.goal().waitUntil = Date.now() - 1;
    expect(
      await invoke(claimRun, db.ctx, { ...owner, generation: 2, runId: "r2" }),
    ).not.toBeNull();
    await db.message("r2", [result]);
    await invoke(finish, db.ctx, { ...terminal, runId: "r2" });
    db.chat().active_trigger_run_id = undefined;
    await invoke(failDispatch, db.ctx, {
      ...owner,
      generation: db.goal().generation,
    });
    expect(db.goal().state).toBe("failed");
  });
  it("replaying settlement cannot mutate a committed outcome or a successor run", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await invoke(finish, db.ctx, terminal);
    const settled = { ...db.goal() };
    expect(await invoke(finish, db.ctx, terminal)).toBeNull();
    expect(db.goal()).toEqual(settled);
    db.chat().active_trigger_run_id = undefined;
    await invoke(claimRun, db.ctx, {
      ...owner,
      generation: db.goal().generation,
      runId: "r2",
    });
    expect(db.goal().activeRunId).toBe("r2");
    expect(await invoke(finish, db.ctx, terminal)).toBeNull();
    expect(db.goal().activeRunId).toBe("r2");
    expect(db.goal().state).toBe("running");
  });
  it("authorizes continuation only for the finished run and clears it on manual resume", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await invoke(finish, db.ctx, terminal);
    db.chat().active_trigger_run_id = undefined;
    expect(db.goal()).toMatchObject({
      state: "queued",
      continuationSourceRunId: "r1",
    });
    await invoke(control, db.ctx, { ...owner, action: "pause" });
    await invoke(control, db.ctx, { ...owner, action: "resume" });
    expect(db.goal().continuationSourceRunId).toBeUndefined();
  });
  it("fails a successor dispatch only for its settled source run", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await invoke(finish, db.ctx, terminal);
    db.chat().active_trigger_run_id = undefined;
    await invoke(failDispatch, db.ctx, {
      ...owner,
      generation: 2,
      continuationSourceRunId: "other-run",
    });
    expect(db.goal().state).toBe("queued");
    await invoke(failDispatch, db.ctx, {
      ...owner,
      generation: 2,
      continuationSourceRunId: "r1",
    });
    expect(db.goal().state).toBe("failed");
  });
  it("does not fail a replacement whose generation matches a stale scheduling fallback", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await invoke(finish, db.ctx, { ...terminal, failed: true });
    db.chat().active_trigger_run_id = undefined;
    await invoke(start, db.ctx, { ...startArgs, objective: "Replacement" });
    await invoke(failDispatch, db.ctx, {
      ...owner,
      generation: 2,
      continuationSourceRunId: "r1",
    });
    expect(db.goal()).toMatchObject({
      state: "queued",
      objective: "Replacement",
    });
  });
  it.each([
    "tool-wait_for_agents",
    "tool-cancel_agent",
    "tool-search_skills",
    "tool-load_skill",
  ])(
    "blocks %s-only runs, then resumes to verified completion",
    async (type) => {
      const db = database();
      await invoke(start, db.ctx, startArgs);
      for (let attempt = 1; attempt <= 2; attempt++) {
        const runId = `bookkeeping-${attempt}`;
        expect(
          await invoke(claimRun, db.ctx, {
            ...owner,
            generation: attempt,
            runId,
          }),
        ).not.toBeNull();
        await db.message(runId, [{ ...result, type }]);
        await invoke(finish, db.ctx, {
          ...terminal,
          runId,
          judgment: {
            verdict: "done",
            reason: "Claimed marker without external work",
            evidence: [{ ...proof, runId }],
          },
        });
        expect(db.goal().evidence).toEqual([]);
        expect(db.goal().noProgressRuns).toBe(attempt);
        expect(db.goal().state).toBe(attempt === 1 ? "queued" : "blocked");
        db.chat().active_trigger_run_id = undefined;
      }
      expect(db.goal().continuationSourceRunId).toBeUndefined();
      await invoke(control, db.ctx, {
        ...owner,
        action: "resume",
        generation: 2,
        resumeOnReply: true,
      });
      await invoke(claimRun, db.ctx, {
        ...owner,
        generation: 3,
        runId: "recovered",
      });
      const id = await db.message("recovered", [result]);
      await invoke(finish, db.ctx, {
        ...terminal,
        runId: "recovered",
        judgment: {
          verdict: "done",
          reason: "Marker observed",
          evidence: [{ ...proof, runId: "recovered" }],
        },
      });
      expect(db.goal()).toMatchObject({
        state: "achieved",
        generation: 3,
        noProgressRuns: 0,
      });
      expect(
        (await db.ctx.db.get(id)).goal.achievedElapsedMs,
      ).toBeGreaterThanOrEqual(0);
    },
  );
  it.each(["needs_input", "blocked"])(
    "settles %s without scheduling work until the user replies",
    async (outcome) => {
      const db = database();
      await invoke(start, db.ctx, startArgs);
      await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
      await invoke(checkpoint, db.ctx, {
        ...owner,
        runId: "r1",
        checkpoint: {
          outcome,
          progress: "Which color should the file contain?",
          evidence: [],
        },
      });
      await invoke(finish, db.ctx, terminal);
      expect(db.goal()).toMatchObject({
        state: outcome,
        reason: "Which color should the file contain?",
      });
      expect(db.goal().activeRunId).toBeUndefined();
      expect(db.goal().continuationSourceRunId).toBeUndefined();
      db.chat().active_trigger_run_id = undefined;
      expect(
        await invoke(claimRun, db.ctx, {
          ...owner,
          generation: 1,
          runId: "unsolicited",
        }),
      ).toBeNull();
      await invoke(control, db.ctx, {
        ...owner,
        action: "resume",
        generation: 1,
        resumeOnReply: true,
      });
      expect(db.goal()).toMatchObject({
        state: "queued",
        generation: 2,
        permissionMode: "ask_approval",
      });
      await invoke(claimRun, db.ctx, {
        ...owner,
        generation: 2,
        runId: "reply-run",
      });
      expect(db.goal()).toMatchObject({
        state: "running",
        activeRunId: "reply-run",
      });
      const replyId = await db.message("reply-run", [result]);
      await invoke(finish, db.ctx, {
        ...terminal,
        runId: "reply-run",
        judgment: {
          verdict: "done",
          reason: "Requested marker verified",
          evidence: [{ ...proof, runId: "reply-run" }],
        },
      });
      expect(db.goal()).toMatchObject({ state: "achieved", generation: 2 });
      expect(db.goal().activeSince).toBeUndefined();
      expect(db.goal().continuationSourceRunId).toBeUndefined();
      expect(
        (await db.ctx.db.get(replyId)).goal.achievedElapsedMs,
      ).toBeGreaterThanOrEqual(0);
      // Late completion from the blocked generation cannot rewrite the result.
      await invoke(finish, db.ctx, {
        ...terminal,
        judgment: { verdict: "blocked", reason: "Stale" },
      });
      expect(db.goal().state).toBe("achieved");
    },
  );
  it("does not resume on a reply if another tab paused the goal after it was read", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    db.goal().state = "needs_input";
    await invoke(control, db.ctx, { ...owner, action: "pause" });
    await expect(
      invoke(control, db.ctx, {
        ...owner,
        action: "resume",
        generation: 1,
        resumeOnReply: true,
      }),
    ).rejects.toThrow("Goal is no longer waiting for a reply");
    expect(db.goal().state).toBe("paused");
  });
  it("continues through ten runs, then stops on no progress", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    // Old persisted cap must not constrain newly deployed workers.
    db.goal().maxRuns = 3;
    for (let i = 1; i <= 12; i++) {
      const runId = `r${i}`;
      db.chat().active_trigger_run_id = undefined;
      await invoke(claimRun, db.ctx, {
        ...owner,
        generation: db.goal().generation,
        runId,
      });
      expect(db.goal().runs).toBe(i);
      if (i <= 10)
        await db.message(runId, [{ ...result, toolCallId: `cmd${i}` }]);
      await invoke(finish, db.ctx, { ...terminal, runId });
      expect(db.goal().state).toBe(i === 12 ? "blocked" : "queued");
    }
    expect(db.goal().noProgressRuns).toBe(2);
  });
  it.each(["paused", "budget_exhausted", "blocked"])(
    "resumes %s beyond the old maximum without resetting work count",
    async (state) => {
      const db = database();
      await invoke(start, db.ctx, startArgs);
      Object.assign(db.goal(), {
        state,
        runs: 9,
        maxRuns: 8,
        noProgressRuns: 2,
      });
      await invoke(control, db.ctx, { ...owner, action: "resume" });
      expect(db.goal()).toMatchObject({
        state: "queued",
        runs: 9,
        noProgressRuns: 0,
      });
      await invoke(claimRun, db.ctx, {
        ...owner,
        generation: db.goal().generation,
        runId: "r10",
      });
      expect(db.goal()).toMatchObject({ state: "running", runs: 10 });
      await invoke(finish, db.ctx, {
        ...terminal,
        runId: "r10",
        usageExhausted: true,
      });
      expect(db.goal().state).toBe("usage_exhausted");
    },
  );
});

describe("editing and deleting an active goal", () => {
  it("saves an edit after completion without retaining the old completion verdict or restarting work", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    db.goal().state = "achieved";
    db.goal().achievedAt = Date.now();
    db.goal().judgment = { verdict: "done", reason: "Old objective completed" };
    const edited = await invoke(update, db.ctx, {
      ...owner,
      generation: 1,
      objective: "Updated objective",
      criteria: ["Updated objective"],
    });
    expect(edited).toMatchObject({
      state: "paused",
      generation: 2,
      objective: "Updated objective",
      evidence: [],
    });
    expect(edited.achievedAt).toBeUndefined();
    expect(edited.judgment).toBeUndefined();
    expect(edited.dispatchId).toBeUndefined();
    expect(edited.activeRunId).toBeUndefined();
    expect(db.chat().canceled_at).toBeUndefined();
  });
  it("pauses editing, preserves spent budget, and rejects old completion evidence", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    const edited = await invoke(update, db.ctx, {
      ...owner,
      generation: 1,
      objective: "New marker",
      criteria: ["New marker exists"],
    });
    expect(edited).toMatchObject({
      state: "paused",
      runs: 1,
      evidence: [],
      generation: 2,
    });
    expect(db.chat().canceled_at).toEqual(expect.any(Number));
    await invoke(finish, db.ctx, {
      ...terminal,
      judgment: { verdict: "done", reason: "Old objective completed" },
    });
    expect(db.goal()).toMatchObject({
      state: "paused",
      objective: "New marker",
      evidence: [],
    });
    expect(db.goal().judgment).toBeUndefined();
    expect(db.goal().activeRunId).toBeUndefined();
    await expect(
      invoke(update, db.ctx, {
        ...owner,
        generation: 1,
        objective: "Stale",
        criteria: ["Stale"],
      }),
    ).rejects.toThrow("Goal changed");
  });
  it.each(["pause", "clear"])(
    "rejects a delayed %s against a replacement goal",
    async (action) => {
      const db = database();
      await invoke(start, db.ctx, startArgs);
      await invoke(control, db.ctx, {
        ...owner,
        action: "clear",
        generation: 1,
      });
      const next = await invoke(start, db.ctx, startArgs);
      await expect(
        invoke(control, db.ctx, { ...owner, action, generation: 1 }),
      ).rejects.toThrow("Goal changed");
      expect(await invoke(get, db.ctx, { chatId: "chat" })).toMatchObject({
        generation: next.generation,
        state: next.state,
      });
    },
  );
  it("hides a deleted goal and fences stale dispatches without resetting its generation", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r1" });
    await invoke(control, db.ctx, { ...owner, action: "clear" });
    expect(await invoke(get, db.ctx, { chatId: "chat" })).toBeNull();
    await invoke(finish, db.ctx, terminal);
    await expect(
      invoke(control, db.ctx, { ...owner, action: "resume" }),
    ).rejects.toThrow();
    db.chat().active_trigger_run_id = undefined;
    const next = await invoke(start, db.ctx, startArgs);
    expect(next.generation).toBe(3);
    expect(
      await invoke(claimDispatch, db.ctx, {
        ...owner,
        generation: 1,
        dispatchId: "old",
      }),
    ).toBe(false);
  });
  it("saves goal labels only on the owner's user message", async () => {
    const db = database();
    await invoke(start, db.ctx, startArgs);
    const id = await db.ctx.db.insert("messages", {
      id: "user-message",
      chat_id: "chat",
      role: "user",
      parts: [],
    });
    await invoke(markMessage, db.ctx, {
      ...owner,
      messageId: "user-message",
      generation: 1,
    });
    expect((await db.ctx.db.get(id)).goal).toEqual({ sent: true });
    await expect(
      invoke(markMessage, db.ctx, {
        ...owner,
        userId: "other",
        messageId: "user-message",
        generation: 1,
      }),
    ).rejects.toThrow();
  });
});

it("retains distinct proofs across slices for one multi-stage criterion", async () => {
  const db = database();
  await invoke(start, db.ctx, startArgs);
  for (const [index, runId] of ["r1", "r2"].entries()) {
    await invoke(claimRun, db.ctx, { ...owner, generation: index + 1, runId });
    await db.message(runId, [result]);
    await invoke(checkpoint, db.ctx, {
      ...owner,
      runId,
      checkpoint: {
        outcome: "continue",
        progress: "Stage verified",
        evidence: [{ ...proof, runId }],
      },
    });
    await invoke(finish, db.ctx, { ...terminal, runId });
    db.chat().active_trigger_run_id = undefined;
  }
  expect(db.goal().evidence.map((e: { runId: string }) => e.runId)).toEqual([
    "r1",
    "r2",
  ]);
  const evidence = await invoke(evidenceForBackend, db.ctx, owner);
  expect(evidence.map((e: { runId: string }) => e.runId)).toEqual(["r1", "r2"]);
});

it("avoids reading uncited prior messages in finish, deduplicates evidence reads, and stops retainedResults early at 64", async () => {
  const db = database();
  await invoke(start, db.ctx, startArgs);

  // Seed 20 prior runs with 10 eligible tool results each (200 total).
  const priorSources: Array<{ runId: string; messageId: string }> = [];
  for (let i = 1; i <= 20; i++) {
    const runId = `prior-${i}`;
    const parts = Array.from({ length: 10 }, (_, j) => ({
      ...result,
      toolCallId: `cmd-${i}-${j}`,
    }));
    await db.message(runId, parts);
    priorSources.push({ runId, messageId: runId });
  }
  await invoke(claimRun, db.ctx, { ...owner, generation: 1, runId: "r-cur" });
  await db.message("r-cur", [result]);
  await db.ctx.db.patch(db.goal()._id, {
    evidenceSources: [...priorSources, { runId: "r-cur", messageId: "r-cur" }],
  });

  // Spy on message table queries during finish when only current run is cited.
  let messageReads = 0;
  const origQuery = db.ctx.db.query;
  db.ctx.db.query = (table: string) => {
    if (table === "messages") messageReads++;
    return origQuery(table);
  };

  await invoke(finish, db.ctx, {
    ...terminal,
    runId: "r-cur",
    judgment: {
      verdict: "continue",
      reason: "In progress",
      evidence: [{ ...proof, runId: "r-cur", toolCallId: "cmd" }],
    },
  });
  // Only reads r-cur's own message (1 read), NOT the 20 uncited prior messages.
  expect(messageReads).toBe(1);

  // evidenceForBackend deduplicates repeated messageId references.
  await db.ctx.db.patch(db.goal()._id, {
    evidence: [
      {
        ...proof,
        runId: "prior-20",
        messageId: "prior-20",
        toolCallId: "cmd-20-0",
      },
      {
        ...proof,
        runId: "prior-20",
        messageId: "prior-20",
        toolCallId: "cmd-20-1",
      },
      {
        ...proof,
        runId: "prior-20",
        messageId: "prior-20",
        toolCallId: "cmd-20-2",
      },
    ],
  });
  messageReads = 0;
  const loadedEvidence = await invoke(evidenceForBackend, db.ctx, owner);
  expect(loadedEvidence).toHaveLength(3);
  expect(messageReads).toBe(1);

  // retainedResultsForBackend walks newest-first and stops after 7 messages (70 >= 64),
  // instead of reading all 20 prior messages, while preserving chronological order.
  messageReads = 0;
  const retained = await invoke(retainedResultsForBackend, db.ctx, owner);
  expect(retained).toHaveLength(64);
  expect(messageReads).toBe(8); // r-cur (1) + 7 prior messages (70) -> 71 >= 64
  expect(retained.at(-1)?.runId).toBe("r-cur");
  expect(retained[0]?.toolCallId).toBe("cmd-14-7");
});

it("avoids reading chats or suspension guards in get() when no active owned goal exists", async () => {
  const { assertUserCanAccessChatHistory } = require("../lib/suspensionGuards");
  const db = database();
  const queriedTables: string[] = [];
  const origQuery = db.ctx.db.query;
  db.ctx.db.query = (table: string) => {
    queriedTables.push(table);
    return origQuery(table);
  };

  // No goal row for chat -> must not read `chats` or call suspension guard.
  expect(await invoke(get, db.ctx, { chatId: "chat" })).toBeNull();
  expect(queriedTables).toEqual(["agent_goals"]);
  expect(assertUserCanAccessChatHistory).not.toHaveBeenCalled();

  // Deleted goal -> still skips `chats`.
  queriedTables.length = 0;
  await invoke(start, db.ctx, startArgs);
  await db.ctx.db.patch(db.goal()._id, { deletedAt: Date.now() });
  queriedTables.length = 0;
  jest.clearAllMocks();
  expect(await invoke(get, db.ctx, { chatId: "chat" })).toBeNull();
  expect(queriedTables).toEqual(["agent_goals"]);
  expect(assertUserCanAccessChatHistory).not.toHaveBeenCalled();

  // Active owned goal -> validates chat ownership and returns null if chat is deleting.
  await db.ctx.db.patch(db.goal()._id, { deletedAt: undefined });
  queriedTables.length = 0;
  const active = await invoke(get, db.ctx, { chatId: "chat" });
  expect(active?.objective).toBe("Create marker");
  expect(queriedTables).toEqual(["agent_goals", "chats"]);
  expect(assertUserCanAccessChatHistory).toHaveBeenCalledTimes(1);

  await db.ctx.db.patch("chat-doc", { deletion_started_at: Date.now() });
  expect(await invoke(get, db.ctx, { chatId: "chat" })).toBeNull();
});
