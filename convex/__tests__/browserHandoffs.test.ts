import { goalElapsedMs } from "../../lib/goals/timing";
import { BROWSER_SESSION_MAX_LIFETIME_MS } from "../../lib/ai/browser-handoff/constants";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("convex/values", () => ({
  v: new Proxy({}, { get: () => () => ({}) }),
  ConvexError: class ConvexError extends Error {
    constructor(readonly data: { message: string }) {
      super(data.message);
    }
  },
}));
let mockRuntimeIsolation = false;
jest.mock("../../lib/security/saved-login-runtime-isolation", () => ({
  hasSavedLoginRuntimeIsolation: () => mockRuntimeIsolation,
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: () => undefined }));

const browser =
  require("../browserHandoffs") as typeof import("../browserHandoffs");
type Row = Record<string, unknown> & { _id: string };

function fixture() {
  const rows: Record<string, Row[]> = {
    chats: [
      {
        _id: "chat-row",
        id: "chat",
        user_id: "owner",
        active_trigger_run_id: "run-parent",
      },
    ],
    subagent_runs: [
      {
        _id: "child-row",
        subagent_id: "child",
        user_id: "owner",
        chat_id: "chat",
        trigger_run_id: "run-child",
        parent_trigger_run_id: "run-parent",
        status: "running",
      },
    ],
    browser_handoffs: [],
    agent_goals: [],
    agent_steers: [],
    messages: [],
    user_suspensions: [],
  };
  const ctx = {
    auth: { getUserIdentity: async () => ({ subject: "owner" }) },
    db: {
      query: (table: string) => ({
        withIndex: (
          _name: string,
          select: (q: {
            eq: (field: string, value: unknown) => unknown;
          }) => unknown,
        ) => {
          const equals: Record<string, unknown> = {};
          const q = {
            eq(field: string, value: unknown) {
              equals[field] = value;
              return q;
            },
          };
          select(q);
          const selected = () =>
            rows[table].filter((row) =>
              Object.entries(equals).every(
                ([field, value]) => row[field] === value,
              ),
            );
          return {
            first: async () => selected()[0] ?? null,
            order: (_direction: string) => ({
              first: async () => selected().at(-1) ?? null,
              take: async (count: number) => selected().slice(-count).reverse(),
            }),
          };
        },
      }),
      insert: async (table: string, value: Record<string, unknown>) => {
        rows[table].push({ _id: `row-${rows[table].length + 1}`, ...value });
      },
      patch: async (id: string, value: Record<string, unknown>) => {
        const row = Object.values(rows)
          .flat()
          .find((entry) => entry._id === id);
        if (!row) throw new Error("missing row");
        Object.assign(row, value);
      },
    },
  };
  const scope = {
    serviceKey: "key",
    userId: "owner",
    sessionId: "a".repeat(32),
  };
  const register = (
    agentId = "parent",
    runId = "run-parent",
    sessionId = scope.sessionId,
    lifetimeMs = 60_000,
    acceptsLoginSaves?: boolean,
    transfer?: { isolatedBrowser?: boolean; replacingSessionId?: string },
  ) =>
    browser.registerForBackend.handler(ctx as never, {
      serviceKey: "key",
      sessionId,
      userId: "owner",
      chatId: "chat",
      runId,
      agentId,
      sandboxId: "sandbox",
      directory: "/dev/shm/hackerai-browser-0123456789abcdef01234567",
      expiresAt: Date.now() + lifetimeMs,
      ...(acceptsLoginSaves !== undefined && { acceptsLoginSaves }),
      ...transfer,
    });
  return { rows, ctx, scope, register };
}

describe("browser handoff ownership", () => {
  beforeEach(() => {
    jest.useRealTimers();
  });

  it("keeps a requested handoff waiting after failed takeover, and clears it only on resume", async () => {
    const { ctx, rows, register, scope } = fixture();
    await register();
    const row = rows.browser_handoffs[0];
    const request = { ...scope, expectedUpdatedAt: row.updated_at as number };
    expect(
      await browser.requestWaitForBackend.handler(ctx as never, request),
    ).toBe(true);
    expect(
      await browser.requestWaitForBackend.handler(ctx as never, request),
    ).toBe(true);
    expect(row.state).toBe("waiting");
    const grant = "g".repeat(32);
    expect(
      await browser.beginTakeoverForBackend.handler(ctx as never, {
        ...scope,
        grant,
      }),
    ).toBe(true);
    await browser.abortTakeoverForBackend.handler(ctx as never, {
      ...scope,
      grant,
      paused: false,
    });
    expect(row.state).toBe("waiting");
    await browser.beginTakeoverForBackend.handler(ctx as never, {
      ...scope,
      grant,
    });
    await browser.finishTakeoverForBackend.handler(ctx as never, {
      ...scope,
      grant,
      browserSessionName: "default",
    });
    await browser.beginResumeForBackend.handler(ctx as never, {
      ...scope,
      grant,
    });
    await browser.abortResumeForBackend.handler(ctx as never, scope);
    expect(row.state).toBe("recovery");
    expect(row.waiting_for_handoff).toBe(true);
    await browser.beginResumeForBackend.handler(ctx as never, scope);
    await browser.saveExitNoteForBackend.handler(ctx as never, {
      ...scope,
      requestId: "12345678-1234-1234-1234-123456789012",
      note: "",
    });
    await browser.finishResumeForBackend.handler(ctx as never, scope);
    expect(row.state).toBe("agent");
    expect(row.waiting_for_handoff).toBeUndefined();
    expect(rows.messages).toHaveLength(1);
    expect(rows.messages[0].is_hidden).toBe(true);
    // A late first handoff request must not park the Agent again after exit.
    const repeatedRequest = {
      ...scope,
      expectedUpdatedAt: row.updated_at as number,
    };
    expect(
      await browser.requestWaitForBackend.handler(
        ctx as never,
        repeatedRequest,
      ),
    ).toBe(true);
    expect(row.state).toBe("agent");
    expect(row.waiting_for_handoff).toBeUndefined();

    // A genuinely requested second takeover still has a dedicated wait.
    expect(
      await browser.requestWaitForBackend.handler(ctx as never, {
        ...repeatedRequest,
        requestAnotherTakeover: true,
      }),
    ).toBe(true);
    expect(row.state).toBe("waiting");
  });

  it("keeps a protected viewer when a late ordinary registration arrives", async () => {
    const { register, rows, scope } = fixture();
    await register("parent", "run-parent", scope.sessionId, 60_000, true, {
      isolatedBrowser: true,
    });
    expect(await register("parent", "run-parent", "b".repeat(32))).toBe(false);
    expect(rows.browser_handoffs).toHaveLength(1);
    expect(rows.browser_handoffs[0].state).toBe("agent");
  });

  it("transfers only the current viewer and never supersedes a takeover", async () => {
    const { register, rows, scope, ctx } = fixture();
    await register();
    const next = "b".repeat(32);
    const transfer = (sessionId: string, replacingSessionId: string) =>
      register("parent", "run-parent", sessionId, 60_000, true, {
        replacingSessionId,
        isolatedBrowser: sessionId === next,
      });
    expect(await transfer(next, scope.sessionId)).toBe(true);
    expect(await transfer(next, scope.sessionId)).toBe(true);
    expect(rows.browser_handoffs[0].state).toBe("closed");
    const grant = "g".repeat(32);
    expect(
      await browser.beginTakeoverForBackend.handler(ctx as never, {
        ...scope,
        sessionId: next,
        grant,
      }),
    ).toBe(true);
    expect(await transfer("c".repeat(32), next)).toBe(false);
    expect(rows.browser_handoffs[1]).toMatchObject({
      state: "claiming",
      grant,
    });
    await browser.abortTakeoverForBackend.handler(ctx as never, {
      ...scope,
      sessionId: next,
      grant,
      paused: false,
    });
    expect(await transfer("c".repeat(32), scope.sessionId)).toBe(false);
    expect(await transfer("c".repeat(32), next)).toBe(true);
    expect(rows.browser_handoffs).toHaveLength(3);
  });

  it("rejects stale, foreign and expired handoff wait requests", async () => {
    const { ctx, rows, register, scope } = fixture();
    await register();
    const row = rows.browser_handoffs[0];
    const request = {
      ...scope,
      expectedUpdatedAt: (row.updated_at as number) - 1,
    };
    expect(
      await browser.requestWaitForBackend.handler(ctx as never, request),
    ).toBe(false);
    request.expectedUpdatedAt = row.updated_at as number;
    expect(
      await browser.requestWaitForBackend.handler(ctx as never, {
        ...request,
        userId: "other",
      }),
    ).toBe(false);
    row.state = "human";
    expect(
      await browser.requestWaitForBackend.handler(ctx as never, request),
    ).toBe(false);
    row.state = "agent";
    row.expires_at = Date.now() - 1;
    expect(
      await browser.requestWaitForBackend.handler(ctx as never, request),
    ).toBe(false);
    expect(row.state).toBe("agent");
  });

  it("accepts the six-hour run lifetime and rejects deadlines beyond its grace", async () => {
    jest.useFakeTimers();
    const { register } = fixture();
    expect(
      await register(
        "parent",
        "run-parent",
        "a".repeat(32),
        BROWSER_SESSION_MAX_LIFETIME_MS,
      ),
    ).toBe(true);
    expect(
      await register(
        "parent",
        "run-parent",
        "b".repeat(32),
        BROWSER_SESSION_MAX_LIFETIME_MS + 1,
      ),
    ).toBe(false);
    expect(await register("parent", "run-parent", "c".repeat(32), 0)).toBe(
      false,
    );
    jest.useRealTimers();
  });

  it("registers only the active owner and keeps sandbox details private", async () => {
    const { ctx, rows, register, scope } = fixture();
    expect(await register()).toBe(true);
    const publicRow = await browser.getForUser.handler(ctx as never, {
      chatId: "chat",
      agentId: "parent",
    });
    expect(publicRow?.sessionId).toBe(scope.sessionId);
    expect(JSON.stringify(publicRow)).not.toMatch(/sandbox|directory|dev\/shm/);
    expect(
      await browser.getForBackend.handler(ctx as never, {
        ...scope,
        userId: "other",
      }),
    ).toBeNull();
    rows.chats[0].active_trigger_run_id = "other-run";
    expect(await browser.getForBackend.handler(ctx as never, scope)).toBeNull();
    expect(await register("parent", "old-run", "b".repeat(32))).toBe(false);
  });

  it("isolates child and parent run records", async () => {
    const { ctx, rows, register, scope } = fixture();
    expect(await register()).toBe(true);
    expect(await register("child", "run-child", "c".repeat(32))).toBe(true);
    expect(rows.browser_handoffs).toHaveLength(2);
    rows.subagent_runs[0].status = "canceled";
    expect(
      await browser.getForBackend.handler(ctx as never, {
        ...scope,
        sessionId: "c".repeat(32),
      }),
    ).toBeNull();
    expect(
      await browser.getForBackend.handler(ctx as never, scope),
    ).not.toBeNull();
  });

  it("reports the completed-takeover receipt even when its private message is unavailable", async () => {
    const { ctx, rows, register, scope } = fixture();
    await register();
    expect(
      await browser.getForBackend.handler(ctx as never, scope),
    ).toMatchObject({
      hasCompletedTakeover: false,
    });
    rows.browser_handoffs[0].exit_note_ids = ["removed-note"];
    expect(
      await browser.getExitNotesForBackend.handler(ctx as never, scope),
    ).toEqual([]);
    expect(
      await browser.getForBackend.handler(ctx as never, scope),
    ).toMatchObject({
      hasCompletedTakeover: true,
    });
    const row = rows.browser_handoffs[0];
    expect(
      await browser.requestWaitForBackend.handler(ctx as never, {
        ...scope,
        expectedUpdatedAt: row.updated_at as number,
      }),
    ).toBe(true);
    expect(row.state).toBe("agent");
    expect(
      JSON.stringify(
        await browser.getForUser.handler(ctx as never, {
          chatId: "chat",
          agentId: "parent",
        }),
      ),
    ).not.toContain("hasCompletedTakeover");
  });

  it("rejects replayed and expired control grants while keeping recovery paused", async () => {
    const { ctx, register, scope } = fixture();
    await register();
    const grant = "g".repeat(43);
    expect(
      await browser.beginTakeoverForBackend.handler(ctx as never, {
        ...scope,
        grant,
      }),
    ).toBe(true);
    expect(
      await browser.finishTakeoverForBackend.handler(ctx as never, {
        ...scope,
        grant,
        browserSessionName: "alice",
      }),
    ).toBe(true);
    expect(
      await browser.assertGrantForBackend.handler(ctx as never, {
        ...scope,
        grant: "wrong".repeat(10),
        renew: true,
      }),
    ).toBe(false);
    expect(
      await browser.assertGrantForBackend.handler(ctx as never, {
        ...scope,
        grant,
        renew: true,
      }),
    ).toBe(true);
    expect(
      await browser.releaseForBackend.handler(ctx as never, {
        ...scope,
        grant,
      }),
    ).toBe(true);
    expect(
      await browser.assertGrantForBackend.handler(ctx as never, {
        ...scope,
        grant,
        renew: false,
      }),
    ).toBe(false);
    expect(
      (await browser.getForBackend.handler(ctx as never, scope))?.state,
    ).toBe("recovery");
  });

  it("cannot resume while input is in flight and revokes input before Agent release", async () => {
    const { ctx, register, scope } = fixture();
    await register();
    const grant = "g".repeat(43);
    await browser.beginTakeoverForBackend.handler(ctx as never, {
      ...scope,
      grant,
    });
    await browser.finishTakeoverForBackend.handler(ctx as never, {
      ...scope,
      grant,
      browserSessionName: "alice",
    });
    expect(
      await browser.beginInputForBackend.handler(ctx as never, {
        ...scope,
        grant,
        inputId: "input-123456789012345",
      }),
    ).toBe(true);
    expect(
      await browser.beginResumeForBackend.handler(ctx as never, {
        ...scope,
        grant,
      }),
    ).toBe(false);
    await browser.finishInputForBackend.handler(ctx as never, {
      ...scope,
      inputId: "input-123456789012345",
    });
    expect(
      await browser.beginResumeForBackend.handler(ctx as never, {
        ...scope,
        grant,
      }),
    ).toBe(true);
    expect(
      await browser.assertGrantForBackend.handler(ctx as never, {
        ...scope,
        grant,
        renew: false,
      }),
    ).toBe(false);
    expect(
      await browser.finishResumeForBackend.handler(ctx as never, scope),
    ).toBe(true);
    expect(
      (await browser.getForBackend.handler(ctx as never, scope))?.state,
    ).toBe("agent");
  });
});

it.each([2, 10])(
  "a delayed registration cannot close the current browser after %i sessions",
  async (count) => {
    const { ctx, rows, scope, register } = fixture();
    await register();
    for (let i = 1; i < count; i++) {
      await register("parent", "run-parent", i.toString(16).padStart(32, "0"));
    }
    const current = rows.browser_handoffs.at(-1)!;
    current.state = "human";
    current.grant = "current-controller";
    current.grant_expires_at = Date.now() + 60_000;
    const before = JSON.stringify(rows.browser_handoffs);
    expect(await register()).toBe(false);
    expect(JSON.stringify(rows.browser_handoffs)).toBe(before);
    expect(
      await register("parent", "run-parent", current.session_id as string),
    ).toBe(true);
    expect(JSON.stringify(rows.browser_handoffs)).toBe(before);
    expect(
      await browser.getForBackend.handler(ctx as never, {
        ...scope,
        sessionId: current.session_id,
      }),
    ).toMatchObject({ state: "human" });
  },
);

it("saves exit context once, exposes it to the owning runner, and retains it after cleanup", async () => {
  const { ctx, rows, scope, register } = fixture();
  await register();
  rows.browser_handoffs[0].state = "resuming";
  const args = {
    ...scope,
    requestId: "11111111-1111-4111-8111-111111111111",
    note: "I signed in.",
  };
  const saved = await browser.saveExitNoteForBackend.handler(
    ctx as never,
    args,
  );
  expect(saved.text).toBe("Continue after browser takeover.");
  expect(rows.messages[0]).toMatchObject({
    is_hidden: true,
    is_browser_handoff: true,
    content: "I've finished browser takeover.\n\nI signed in.",
  });
  expect(rows.messages).toHaveLength(1);
  expect(
    await browser.getExitNotesForBackend.handler(ctx as never, scope),
  ).toEqual([
    {
      id: saved.id,
      text: rows.messages[0].content,
      createdAt: rows.messages[0].update_time,
    },
  ]);
  await browser.closeForBackend.handler(ctx as never, {
    serviceKey: "key",
    sessionId: scope.sessionId,
  });
  const retry = await browser.saveExitNoteForBackend.handler(
    ctx as never,
    args,
  );
  expect(retry).toEqual({ ...saved, runActive: false });
  expect(rows.messages).toHaveLength(1);
  expect(await browser.getForBackend.handler(ctx as never, scope)).toBeNull();
  expect(
    await browser.getForBackend.handler(ctx as never, {
      ...scope,
      allowEnded: true,
    }),
  ).toMatchObject({ runActive: false });
});

it("accepts an empty note after completion while rejecting another user or a replaced session", async () => {
  const { ctx, rows, scope, register } = fixture();
  await register();
  rows.browser_handoffs[0].state = "closed";
  const args = {
    ...scope,
    requestId: "11111111-1111-4111-8111-111111111111",
    note: "  ",
  };
  expect(
    await browser.saveExitNoteForBackend.handler(ctx as never, args),
  ).toMatchObject({
    runActive: false,
    text: "Continue after browser takeover.",
  });
  await expect(
    browser.saveExitNoteForBackend.handler(ctx as never, {
      ...args,
      userId: "someone-else",
    }),
  ).rejects.toThrow();
  await register("parent", "run-parent", "b".repeat(32));
  await expect(
    browser.saveExitNoteForBackend.handler(ctx as never, args),
  ).rejects.toThrow();
  expect(rows.messages).toHaveLength(1);
});

it("cannot create an exit message for a running session without the resume claim", async () => {
  const { ctx, rows, scope, register } = fixture();
  await register();
  await expect(
    browser.saveExitNoteForBackend.handler(ctx as never, {
      ...scope,
      requestId: "11111111-1111-4111-8111-111111111111",
      note: "skip the claim",
    }),
  ).rejects.toThrow("claim resume");
  expect(rows.messages).toHaveLength(0);
});

it.each(["parent", "child"])(
  "retains %s exit notes after browser replacement without restoring old control",
  async (agentId) => {
    const { ctx, rows, scope, register } = fixture();
    const runId = agentId === "parent" ? "run-parent" : "run-child";
    await register(agentId, runId);
    rows.browser_handoffs[0].state = "resuming";
    const saved = await browser.saveExitNoteForBackend.handler(ctx as never, {
      ...scope,
      requestId: "11111111-1111-4111-8111-111111111111",
      note: "STOP! Only inspect /LAB?X=YES&Y=no. café 日本語 😀",
    });
    // Every helper of the run reads it, whichever browser it was left in.
    expect(rows.agent_steers).toEqual([
      expect.objectContaining({
        run_id: "run-parent",
        user_id: "owner",
        text: rows.messages[0].content,
        settled_at: expect.any(Number),
      }),
    ]);
    await register(agentId, runId, "b".repeat(32));
    expect(await browser.getForBackend.handler(ctx as never, scope)).toBeNull();
    expect(
      await browser.getExitNotesForBackend.handler(ctx as never, scope),
    ).toEqual([
      {
        id: saved.id,
        text: rows.messages[0].content,
        createdAt: rows.messages[0].update_time,
      },
    ]);
    expect(
      await browser.getExitNotesForBackend.handler(ctx as never, {
        ...scope,
        userId: "other",
      }),
    ).toEqual([]);
    rows.chats[0].deletion_started_at = Date.now();
    expect(
      await browser.getExitNotesForBackend.handler(ctx as never, scope),
    ).toEqual([]);
    delete rows.chats[0].deletion_started_at;
    if (agentId === "parent") rows.chats[0].active_trigger_run_id = "next-run";
    else rows.subagent_runs[0].status = "completed";
    expect(
      await browser.getExitNotesForBackend.handler(ctx as never, scope),
    ).toEqual([]);
  },
);

it("rejects a takeover when subagent finalization wins the race", async () => {
  const { ctx, rows, scope, register } = fixture();
  await register("child", "run-child");
  rows.subagent_runs[0].status = "finalizing";
  await expect(
    browser.beginTakeoverForBackend.handler(ctx as never, {
      ...scope,
      grant: "g".repeat(32),
    }),
  ).resolves.toBe(false);
  expect(rows.browser_handoffs[0].state).toBe("agent");
});

it.each([" \n\t", "A.b@C-d! \n日本語 😀", "A".repeat(4000)])(
  "preserves note text and idempotency at input boundaries (%#)",
  async (note) => {
    const { ctx, rows, scope, register } = fixture();
    await register();
    rows.browser_handoffs[0].state = "resuming";
    const args = {
      ...scope,
      requestId: "11111111-1111-4111-8111-111111111111",
      note,
    };
    const saved = await browser.saveExitNoteForBackend.handler(
      ctx as never,
      args,
    );
    expect(saved.text).toBe("Continue after browser takeover.");
    expect(rows.messages[0].content).toBe(
      note.trim()
        ? `I've finished browser takeover.\n\n${note.trim()}`
        : "I've finished browser takeover. No additional details to add; please continue the task.",
    );
    const retry = await browser.saveExitNoteForBackend.handler(ctx as never, {
      ...args,
      note: "Changed after a lost response",
    });
    expect(retry).toEqual(saved);
    expect(rows.messages).toHaveLength(1);
    await expect(
      browser.saveExitNoteForBackend.handler(ctx as never, {
        ...args,
        requestId: "22222222-2222-4222-8222-222222222222",
        note: "A".repeat(4001),
      }),
    ).rejects.toThrow("Invalid handoff note");
    expect(rows.messages).toHaveLength(1);
  },
);

it.each([
  [29_999, false, false],
  [30_000, false, true],
  [30_001, false, true],
  [30_001, true, false],
])(
  "recovers a resume claim aged %i ms with input pending=%s: %s",
  async (age, inputPending, expected) => {
    jest.useFakeTimers();
    try {
      const { ctx, rows, register, scope } = fixture();
      await register();
      Object.assign(rows.browser_handoffs[0], {
        state: "resuming",
        updated_at: Date.now() - Number(age),
        input_expires_at: inputPending ? Date.now() + 1000 : undefined,
      });
      expect(
        await browser.beginTakeoverForBackend.handler(ctx as never, {
          ...scope,
          grant: "g".repeat(43),
        }),
      ).toBe(expected);
      expect(rows.browser_handoffs[0].state).toBe(
        expected ? "claiming" : "resuming",
      );
    } finally {
      jest.useRealTimers();
    }
  },
);

describe("abandoned parent handoff deadline", () => {
  const MINUTES_30 = 30 * 60_000;
  const T = 1_800_000_000_000;
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(T);
  });
  afterEach(() => jest.useRealTimers());

  async function waiting(agentId = "parent", runId = "run-parent") {
    const f = fixture();
    await f.register(agentId, runId, f.scope.sessionId, 2 * 60 * 60_000);
    const row = f.rows.browser_handoffs[0];
    expect(
      await browser.requestWaitForBackend.handler(f.ctx as never, {
        ...f.scope,
        expectedUpdatedAt: row.updated_at as number,
      }),
    ).toBe(true);
    return { ...f, row };
  }
  const abandon = (f: Awaited<ReturnType<typeof waiting>>) =>
    browser.abandonForBackend.handler(f.ctx as never, f.scope);

  it.each([
    ["an unclaimed wait", { state: "waiting" }, T + MINUTES_30],
    ["an explicit recovery", { state: "recovery" }, T + MINUTES_30],
    [
      "an expired human grant",
      { state: "human", grant_expires_at: T + 20_000 },
      T + 20_000 + MINUTES_30,
    ],
    [
      "an expired claim",
      { state: "claiming", grant_expires_at: T + 5_000 },
      T + 5_000 + MINUTES_30,
    ],
    [
      "an older expired grant without its expiry",
      { state: "human", grant_expires_at: undefined },
      T + MINUTES_30,
    ],
    ["a stalled resume", { state: "resuming" }, T + 30_000 + MINUTES_30],
    [
      "an active human grant",
      { state: "human", grant_expires_at: T + 60 * 60_000 },
      undefined,
    ],
    ["a resume within its lease", { state: "resuming" }, undefined],
    ["Agent work", { state: "agent" }, undefined],
  ])("reports the backend deadline for %s", async (_name, fields, expected) => {
    const f = await waiting();
    Object.assign(f.row, { updated_at: T, ...fields });
    // Read after a grant/lease could have lapsed, so the effective state is used.
    jest.setSystemTime(
      fields.state === "resuming" && expected === undefined
        ? T + 29_999
        : T + 60_000,
    );
    expect(
      (await browser.getForBackend.handler(f.ctx as never, f.scope))
        ?.abandonAfter,
    ).toBe(expected);
  });

  it("never gives a child run a deadline or lets it be closed", async () => {
    const f = await waiting("child", "run-child");
    jest.setSystemTime(T + 2 * MINUTES_30);
    expect(
      await browser.getForBackend.handler(f.ctx as never, f.scope),
    ).not.toHaveProperty("abandonAfter");
    expect(await abandon(f)).toBeNull();
    expect(f.row.state).toBe("waiting");
  });

  it("closes the owned row once at its deadline, fences control and keeps an idempotent receipt", async () => {
    const f = await waiting();
    jest.setSystemTime(T + MINUTES_30 - 1);
    expect(await abandon(f)).toBe("not_due");
    expect(f.row.state).toBe("waiting");

    jest.setSystemTime(T + MINUTES_30);
    expect(await abandon(f)).toBe("abandoned");
    expect(f.row).toMatchObject({
      state: "closed",
      abandoned_at: T + MINUTES_30,
      grant: undefined,
      grant_expires_at: undefined,
    });

    // A lost response or concurrent gate retries against the same owned row.
    jest.setSystemTime(T + MINUTES_30 + 5_000);
    expect(await abandon(f)).toBe("abandoned");
    expect(f.row.abandoned_at).toBe(T + MINUTES_30);

    const grant = "g".repeat(32);
    expect(
      await browser.beginTakeoverForBackend.handler(f.ctx as never, {
        ...f.scope,
        grant,
      }),
    ).toBe(false);
    expect(
      await browser.beginResumeForBackend.handler(f.ctx as never, f.scope),
    ).toBe(false);
    expect(
      await browser.finishResumeForBackend.handler(f.ctx as never, f.scope),
    ).toBe(false);
    expect(await browser.getForBackend.handler(f.ctx as never, f.scope)).toBe(
      null,
    );

    // Normal run cleanup closes again without erasing the receipt.
    await browser.closeForBackend.handler(f.ctx as never, {
      serviceKey: "key",
      sessionId: f.scope.sessionId,
    });
    expect(f.row.abandoned_at).toBe(T + MINUTES_30);
    // A replacement run never inherits the previous run's receipt.
    f.rows.chats[0].active_trigger_run_id = "run-next";
    expect(await abandon(f)).toBeNull();
  });

  it.each(["takeover", "resume"] as const)(
    "lets a %s that commits before the close defeat the deadline",
    async (winner) => {
      const f = await waiting();
      const grant = "g".repeat(32);
      if (winner === "resume") {
        f.row.state = "recovery";
        f.row.updated_at = T;
      }
      jest.setSystemTime(T + MINUTES_30);
      expect(
        winner === "takeover"
          ? await browser.beginTakeoverForBackend.handler(f.ctx as never, {
              ...f.scope,
              grant,
            })
          : await browser.beginResumeForBackend.handler(
              f.ctx as never,
              f.scope,
            ),
      ).toBe(true);
      expect(await abandon(f)).toBe("not_due");
      expect(f.row.state).toBe(winner === "takeover" ? "claiming" : "resuming");
      expect(f.row.abandoned_at).toBeUndefined();
      if (winner === "resume") {
        // Only a stalled resume becomes eligible again, after its own lease.
        jest.setSystemTime(T + MINUTES_30 + 30_000 + MINUTES_30 - 1);
        expect(await abandon(f)).toBe("not_due");
        jest.setSystemTime(T + MINUTES_30 + 30_000 + MINUTES_30);
        expect(await abandon(f)).toBe("abandoned");
      }
    },
  );

  it("cannot close a session replaced by a newer browser in the same run", async () => {
    const f = await waiting();
    await f.register("parent", "run-parent", "b".repeat(32));
    jest.setSystemTime(T + 2 * MINUTES_30);
    expect(await abandon(f)).toBeNull();
    expect(f.row.abandoned_at).toBeUndefined();
  });
});

describe("Goal time during human browser input", () => {
  it("freezes a Goal through handoff, grant recovery and explicit resume", async () => {
    const f = fixture();
    const now = jest.spyOn(Date, "now").mockReturnValue(1000);
    const goal: any = {
      _id: "goal-row",
      chatId: "chat",
      userId: "owner",
      activeRunId: "run-parent",
      state: "running",
      elapsedMs: 2000,
      activeSince: 1000,
      updatedAt: 1000,
    };
    f.rows.agent_goals.push(goal);
    try {
      await f.register("parent", "run-parent", f.scope.sessionId, 600000);
      now.mockReturnValue(4000);
      expect(
        await browser.requestWaitForBackend.handler(f.ctx as any, {
          ...f.scope,
          expectedUpdatedAt: 1000,
        }),
      ).toBe(true);
      expect(goalElapsedMs(goal, 64000)).toBe(5000);
      now.mockReturnValue(64000);
      expect(
        await browser.requestWaitForBackend.handler(f.ctx as any, {
          ...f.scope,
          expectedUpdatedAt: 1000,
        }),
      ).toBe(true);
      const grant = "g".repeat(32);
      expect(
        await browser.beginTakeoverForBackend.handler(f.ctx as any, {
          ...f.scope,
          grant,
        }),
      ).toBe(true);
      expect(
        await browser.finishTakeoverForBackend.handler(f.ctx as any, {
          ...f.scope,
          grant,
          browserSessionName: "default",
        }),
      ).toBe(true);
      expect(
        await browser.releaseForBackend.handler(f.ctx as any, {
          ...f.scope,
          grant,
        }),
      ).toBe(true);
      expect(goalElapsedMs(goal, 124000)).toBe(5000);
      now.mockReturnValue(124000);
      expect(
        await browser.beginResumeForBackend.handler(f.ctx as any, f.scope),
      ).toBe(true);
      expect(
        await browser.finishResumeForBackend.handler(f.ctx as any, f.scope),
      ).toBe(true);
      expect(goalElapsedMs(goal, 126000)).toBe(7000);
    } finally {
      now.mockRestore();
    }
  });

  it("does not restart Goal time when browser control returns while a chat reply is pending", async () => {
    const f = fixture();
    const now = jest.spyOn(Date, "now").mockReturnValue(1000);
    const goal: any = {
      _id: "goal-row",
      chatId: "chat",
      userId: "owner",
      activeRunId: "run-parent",
      state: "running",
      elapsedMs: 2000,
      activeSince: undefined,
      updatedAt: 1000,
    };
    f.rows.agent_goals.push(goal);
    f.rows.chats[0].active_agent_user_wait = {
      runId: "run-parent",
      toolCallId: "reply",
    };
    try {
      await f.register("parent", "run-parent", f.scope.sessionId, 600000);
      const grant = "g".repeat(32);
      await browser.beginTakeoverForBackend.handler(f.ctx as any, {
        ...f.scope,
        grant,
      });
      await browser.finishTakeoverForBackend.handler(f.ctx as any, {
        ...f.scope,
        grant,
        browserSessionName: "default",
      });
      now.mockReturnValue(64000);
      await browser.beginResumeForBackend.handler(f.ctx as any, {
        ...f.scope,
        grant,
      });
      await browser.finishResumeForBackend.handler(f.ctx as any, f.scope);
      expect(goalElapsedMs(goal, 124000)).toBe(2000);
    } finally {
      now.mockRestore();
    }
  });
});

describe("saving a login after takeover", () => {
  const grant = "g".repeat(43);
  const fields = {
    name: "alice",
    accountRole: "attacker",
    origins: ["https://app.example.test"],
    checkPath: "/account",
    scope: "personal" as const,
  };
  async function takeOver(
    { acceptsLoginSaves }: { acceptsLoginSaves?: boolean } = {
      acceptsLoginSaves: true,
    },
  ) {
    const setup = fixture();
    // A one-hour session, so a stale save claim can expire inside it.
    await setup.register(
      "parent",
      "run-parent",
      setup.scope.sessionId,
      3_600_000,
      acceptsLoginSaves,
    );
    await browser.beginTakeoverForBackend.handler(setup.ctx as never, {
      ...setup.scope,
      grant,
    });
    await browser.finishTakeoverForBackend.handler(setup.ctx as never, {
      ...setup.scope,
      grant,
      browserSessionName: "shop",
    });
    const request = (overrides: Record<string, unknown> = {}) =>
      browser.requestLoginSaveForBackend.handler(
        setup.ctx as never,
        {
          ...setup.scope,
          grant,
          ...fields,
          ...overrides,
        } as never,
      );
    const take = () =>
      browser.takeLoginSaveForWorker.handler(setup.ctx as never, setup.scope);
    const finish = (result: Record<string, unknown>) =>
      browser.finishLoginSaveForWorker.handler(
        setup.ctx as never,
        {
          ...setup.scope,
          result,
        } as never,
      );
    const publicState = () =>
      browser.getForUser.handler(setup.ctx as never, {
        chatId: "chat",
        agentId: "parent",
      });
    return {
      ...setup,
      row: setup.rows.browser_handoffs[0],
      request,
      take,
      finish,
      publicState,
    };
  }

  afterEach(() => jest.useRealTimers());

  it("records a request with the controlled session, which survives resume", async () => {
    const { row, request, scope, ctx, publicState } = await takeOver();
    expect(await request()).toBe("requested");
    expect(row.login_save_request).toMatchObject({
      session_name: "shop",
      name: "alice",
      account_role: "attacker",
      origins: ["https://app.example.test"],
      check_path: "/account",
      scope: "personal",
    });
    expect(
      await browser.beginResumeForBackend.handler(ctx as never, {
        ...scope,
        grant,
      }),
    ).toBe(true);
    expect(row.controlled_session_name).toBeUndefined();
    expect(row.login_save_request).toMatchObject({ session_name: "shop" });
    expect((await publicState())?.loginSave).toEqual({ status: "pending" });
  });

  it("tells the worker a save is pending until it finishes, and refuses to claim before handoff ends", async () => {
    const { request, take, finish, scope, ctx, row } = await takeOver();
    const state = async () =>
      await browser.getForBackend.handler(ctx as never, scope);
    expect((await state())?.loginSavePending).toBeUndefined();
    expect((await state())?.loginSaveRequestedAt).toBeUndefined();
    expect(await request()).toBe("requested");
    const first = await state();
    expect(first?.loginSavePending).toBe(true);
    expect(first?.loginSaveRequestedAt).toEqual(expect.any(Number));
    // While takeover is still active or resuming/in recovery, the worker must
    // never claim or export the browser state.
    expect(await take()).toBeNull();
    row.state = "resuming";
    expect(await take()).toBeNull();
    row.state = "recovery";
    expect(await take()).toBeNull();
    row.state = "agent";
    expect(await take()).toMatchObject({ session_name: "shop" });
    expect(await finish({ status: "failed", code: "nothing_to_save" })).toBe(
      true,
    );
    expect((await state())?.loginSavePending).toBeUndefined();
    expect((await state())?.loginSaveRequestedAt).toBeUndefined();
    // A second save request on the same session gets a strictly newer identity.
    row.state = "human";
    row.controlled_session_name = "shop";
    row.grant = grant;
    row.grant_expires_at = Date.now() + 30_000;
    expect(await request()).toBe("requested");
    const second = await state();
    expect(second?.loginSavePending).toBe(true);
    expect(second?.loginSaveRequestedAt).toBeGreaterThan(
      first!.loginSaveRequestedAt!,
    );
  });

  it("takes the chat's project for project scope and refuses it in a personal chat", async () => {
    const personalChat = await takeOver();
    await expect(personalChat.request({ scope: "project" })).rejects.toThrow(
      "This chat is not in a project",
    );
    const projectChat = await takeOver();
    projectChat.rows.chats[0].project_id = "projects:a";
    expect(await projectChat.request({ scope: "project" })).toBe("requested");
    expect(projectChat.row.login_save_request).toMatchObject({
      scope: "project",
      project_id: "projects:a",
    });
  });

  it("refuses without the live grant, outside human control, or for another user", async () => {
    const { request, row } = await takeOver();
    expect(await request({ grant: "x".repeat(43) })).toBe("unavailable");
    expect(await request({ userId: "intruder" })).toBe("unavailable");
    jest.useFakeTimers({ now: Date.now() + 60_000 });
    expect(await request()).toBe("unavailable");
    jest.useRealTimers();
    expect(row.login_save_request).toBeUndefined();
    const released = await takeOver();
    await browser.releaseForBackend.handler(released.ctx as never, {
      ...released.scope,
      grant,
    });
    expect(await released.request()).toBe("unavailable");
  });

  it("refuses a save the run's worker will never take, and records nothing", async () => {
    // The worker read the flag at run start; a flag turned on later must not
    // leave a request that looks saved but that no worker takes.
    for (const options of [{ acceptsLoginSaves: false }, {}]) {
      const { request, row, publicState } = await takeOver(options);
      expect(await request()).toBe("not_taken");
      expect(row.login_save_request).toBeUndefined();
      expect(row.state).toBe("human");
      expect((await publicState())?.loginSave).toBeUndefined();
    }
  });

  it("validates the fields with the saved login rules", async () => {
    const { request, row } = await takeOver();
    await expect(
      request({ origins: ["https://app.example.test/login"] }),
    ).rejects.toThrow("Origins must be 1 to 5 distinct http(s) origins");
    await expect(request({ name: " alice" })).rejects.toThrow(
      "Saved login name is invalid",
    );
    expect(row.login_save_request).toBeUndefined();
  });

  it("hands the request to the worker once and records the result", async () => {
    const { request, take, finish, publicState, row } = await takeOver();
    expect(await take()).toBeNull();
    await request();
    expect(await request()).toBe("pending");
    row.state = "agent";
    expect(await take()).toMatchObject({ session_name: "shop", name: "alice" });
    // A second worker pass while the first save runs gets nothing.
    expect(await take()).toBeNull();
    expect(
      await finish({ status: "saved", savedLoginId: "saved_logins:1" }),
    ).toBe(true);
    expect(row.login_save_request).toBeUndefined();
    expect((await publicState())?.loginSave).toEqual({ status: "saved" });
    expect(await finish({ status: "failed", code: "too_large" })).toBe(false);
  });

  it("lets a later pass retake a request whose claim went stale", async () => {
    const { request, take, finish, publicState, row } = await takeOver();
    await request();
    row.state = "agent";
    await take();
    jest.useFakeTimers({ now: Date.now() + 3 * 60_000 });
    expect(await take()).toMatchObject({ name: "alice" });
    expect(await finish({ status: "failed", code: "nothing_to_save" })).toBe(
      true,
    );
    expect((await publicState())?.loginSave).toEqual({
      status: "failed",
      code: "nothing_to_save",
    });
  });

  it("updates a retried sign-in after recovery but leaves identical requests pending", async () => {
    mockRuntimeIsolation = true;
    try {
      const { ctx, scope, row } = await takeOver();
      const request = (
        targetUrl: string,
        origins: string[],
        currentGrant = grant,
      ) =>
        browser.requestProtectedSignInForBackend.handler(ctx as never, {
          ...scope,
          grant: currentGrant,
          targetUrl,
          origins,
        });
      const first = "https://app.example.test";
      const second = "https://other.example.test";
      expect(await request(first, [first])).toBe("requested");
      expect(await request(first + "/?ignored", [first])).toBe("pending");
      await browser.beginResumeForBackend.handler(ctx as never, {
        ...scope,
        grant,
        protectedSignInRequested: true,
      });
      await browser.abortResumeForBackend.handler(ctx as never, scope);
      expect(row.protected_signin_request).toBeUndefined();
      const newGrant = "n".repeat(32);
      await browser.beginTakeoverForBackend.handler(ctx as never, {
        ...scope,
        grant: newGrant,
      });
      await browser.finishTakeoverForBackend.handler(ctx as never, {
        ...scope,
        grant: newGrant,
        browserSessionName: "shop",
      });
      expect(await request(second, [second], grant)).toBe("unavailable");
      expect(await request(second, [second], newGrant)).toBe("requested");
      expect(await request(second, [second, first], newGrant)).toBe(
        "requested",
      );
      expect(await request(second + "/login", [second, first], newGrant)).toBe(
        "requested",
      );
      expect(row.protected_signin_request).toMatchObject({
        target_url: second + "/login",
        origins: [second, first],
      });
      await browser.beginResumeForBackend.handler(ctx as never, {
        ...scope,
        grant: newGrant,
        protectedSignInRequested: true,
      });
      await browser.finishResumeForBackend.handler(ctx as never, scope);
      expect(
        await browser.takeProtectedSignInForWorker.handler(ctx as never, scope),
      ).toMatchObject({
        target_url: second + "/login",
        origins: [second, first],
      });
    } finally {
      mockRuntimeIsolation = false;
    }
  });

  it.each([false, true])(
    "settles a failed sign-in once on the current viewer (replaced %s)",
    async (replaced) => {
      mockRuntimeIsolation = true;
      try {
        const { ctx, scope, row, register, publicState } = await takeOver();
        const origin = "https://app.example.test";
        expect(
          await browser.requestProtectedSignInForBackend.handler(ctx as never, {
            ...scope,
            grant,
            targetUrl: origin,
            origins: [origin],
          }),
        ).toBe("requested");
        row.state = "agent";
        const request = await browser.takeProtectedSignInForWorker.handler(
          ctx as never,
          scope,
        );
        expect(request).toBeTruthy();
        jest.useFakeTimers();
        jest.advanceTimersByTime(121_000);
        expect(
          await browser.takeProtectedSignInForWorker.handler(
            ctx as never,
            scope,
          ),
        ).toBeNull();
        const sessionId = replaced ? "b".repeat(32) : scope.sessionId;
        if (replaced)
          expect(
            await register("parent", "run-parent", sessionId, 600_000, true, {
              isolatedBrowser: true,
              replacingSessionId: scope.sessionId,
            }),
          ).toBe(true);
        const finish = (requestedAt: number) =>
          browser.finishProtectedSignInForWorker.handler(ctx as never, {
            ...scope,
            sessionId,
            requestedAt,
            failed: true,
          });
        expect(await finish(request!.requested_at + 1)).toBe(false);
        expect(await finish(request!.requested_at)).toBe(true);
        expect(await finish(request!.requested_at)).toBe(false);
        expect(await publicState()).toMatchObject({
          sessionId,
          loginSave: { status: "failed", code: "failed" },
        });
        expect(row.protected_signin_request).toBeUndefined();
      } finally {
        mockRuntimeIsolation = false;
      }
    },
  );

  it.each(["unclaimed", "returned viewer"])(
    "settles the failed sign-in once (%s)",
    async (stage) => {
      mockRuntimeIsolation = true;
      try {
        const { scope, ctx, row, publicState, register } = await takeOver();
        const origin = "https://app.example.test";
        expect(
          await browser.requestProtectedSignInForBackend.handler(ctx as never, {
            ...scope,
            grant,
            targetUrl: origin,
            origins: [origin],
          }),
        ).toBe("requested");
        const { requested_at: requestedAt } = row.protected_signin_request as {
          requested_at: number;
        };
        expect(
          await browser.beginResumeForBackend.handler(ctx as never, {
            ...scope,
            grant,
            protectedSignInRequested: true,
          }),
        ).toBe(true);
        expect(
          await browser.finishResumeForBackend.handler(ctx as never, scope),
        ).toBe(true);
        let sessionId = scope.sessionId;
        if (stage === "returned viewer") {
          expect(
            await browser.takeProtectedSignInForWorker.handler(
              ctx as never,
              scope,
            ),
          ).toBeTruthy();
          const protectedId = "b".repeat(32);
          expect(
            await register("parent", "run-parent", protectedId, 600_000, true, {
              isolatedBrowser: true,
              replacingSessionId: sessionId,
            }),
          ).toBe(true);
          expect((await publicState())?.isolatedBrowser).toBe(true);
          sessionId = "c".repeat(32);
          expect(
            await register("parent", "run-parent", sessionId, 600_000, true, {
              replacingSessionId: protectedId,
            }),
          ).toBe(true);
        }
        const finish = (timestamp: number) =>
          browser.finishProtectedSignInForWorker.handler(ctx as never, {
            ...scope,
            sessionId,
            requestedAt: timestamp,
            failed: true,
          });
        expect(await finish(requestedAt + 1)).toBe(false);
        expect(await finish(requestedAt)).toBe(true);
        expect(await finish(requestedAt)).toBe(false);
        expect(
          await browser.takeProtectedSignInForWorker.handler(ctx as never, {
            ...scope,
            sessionId,
          }),
        ).toBeNull();
        expect(await publicState()).toMatchObject({
          sessionId,
          loginSave: { status: "failed" },
        });
      } finally {
        mockRuntimeIsolation = false;
      }
    },
  );

  it.each(["aborted", "without save", "expired"])(
    "discards a pending sign-in on %s resume",
    async (outcome) => {
      mockRuntimeIsolation = true;
      try {
        const { scope, ctx, row, publicState } = await takeOver();
        const origin = "https://app.example.test";
        expect(
          await browser.requestProtectedSignInForBackend.handler(ctx as never, {
            ...scope,
            grant,
            targetUrl: origin,
            origins: [origin],
          }),
        ).toBe("requested");
        const begin = (save: boolean) =>
          browser.beginResumeForBackend.handler(ctx as never, {
            ...scope,
            grant,
            ...(save && { protectedSignInRequested: true }),
          });
        expect(await begin(outcome !== "without save")).toBe(true);
        if (outcome === "aborted") {
          await browser.abortResumeForBackend.handler(ctx as never, scope);
          expect(row.protected_signin_request).toBeUndefined();
          expect(await begin(false)).toBe(true);
        }
        expect(
          await browser.finishResumeForBackend.handler(ctx as never, scope),
        ).toBe(true);
        if (outcome === "expired") {
          jest.useFakeTimers();
          jest.advanceTimersByTime(121_000);
        }
        expect(
          await browser.takeProtectedSignInForWorker.handler(
            ctx as never,
            scope,
          ),
        ).toBeNull();
        expect(row.protected_signin_request).toBeUndefined();
        if (outcome === "expired")
          expect((await publicState())?.loginSave).toMatchObject({
            status: "failed",
          });
      } finally {
        mockRuntimeIsolation = false;
      }
    },
  );

  it("enforces isolated_browser for direct saves and records seamless protected sign-in transitions when isolation is active", async () => {
    const actualIsolation = jest.requireActual(
      "../../lib/security/saved-login-runtime-isolation",
    ) as typeof import("../../lib/security/saved-login-runtime-isolation");
    expect(actualIsolation.hasSavedLoginRuntimeIsolation()).toBe(true);

    // Pause gate off -> requestProtectedSignInForBackend returns not_taken.
    mockRuntimeIsolation = false;
    const paused = await takeOver();
    expect(
      await browser.requestProtectedSignInForBackend.handler(
        paused.ctx as never,
        {
          ...paused.scope,
          grant,
          targetUrl: "https://app.example.test/login",
          origins: ["https://app.example.test"],
        },
      ),
    ).toBe("not_taken");

    // With isolation enabled: non-isolated Agent-VM row refuses direct save
    // and accepts a seamless protected sign-in transition instead.
    mockRuntimeIsolation = true;
    try {
      const nonIsolated = await takeOver();
      expect(await nonIsolated.request()).toBe("requires_protected_signin");
      expect(nonIsolated.row.login_save_request).toBeUndefined();

      expect(
        await browser.requestProtectedSignInForBackend.handler(
          nonIsolated.ctx as never,
          {
            ...nonIsolated.scope,
            grant,
            targetUrl: "https://app.example.test/login?secret=dropme",
            origins: ["https://app.example.test"],
          },
        ),
      ).toBe("requested");
      expect(nonIsolated.row.protected_signin_request).toMatchObject({
        target_url: "https://app.example.test/login",
        origins: ["https://app.example.test"],
      });

      // Worker cannot claim while human holds control; claims once resumed.
      expect(
        await browser.takeProtectedSignInForWorker.handler(
          nonIsolated.ctx as never,
          nonIsolated.scope,
        ),
      ).toBeNull();
      nonIsolated.row.state = "agent";
      expect(
        await browser.takeProtectedSignInForWorker.handler(
          nonIsolated.ctx as never,
          nonIsolated.scope,
        ),
      ).toMatchObject({
        target_url: "https://app.example.test/login",
        origins: ["https://app.example.test"],
      });

      // An isolated browser row accepts direct saves normally.
      const isolated = await takeOver();
      isolated.row.isolated_browser = true;
      expect(await isolated.request()).toBe("requested");
      expect(isolated.row.login_save_request).toMatchObject({
        name: "alice",
      });
    } finally {
      mockRuntimeIsolation = false;
    }
  });
});
