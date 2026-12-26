/** @jest-environment node */
import type { AnySandbox } from "@/types";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { CommandExitError } from "e2b";
import { getFunctionName } from "convex/server";
import { BrowserSessions } from "../browser-sessions";
import { getConvexClient } from "@/lib/db/convex-client";
import {
  SavedLoginStateError,
  openAgentBrowserState,
} from "@/lib/saved-logins/browser-state";

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: jest.fn(),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { info: jest.fn() },
}));
jest.mock("@/lib/security/saved-login-runtime-isolation", () => ({
  hasSavedLoginRuntimeIsolation: () => false,
}));

const VALUE = "synthetic-cookie-value-3d9a";
const STATE = {
  cookies: [
    {
      name: "sid",
      value: VALUE,
      domain: "app.example.test",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
    },
  ],
  origins: [],
};
const scope = {
  userId: "user_1",
  chatId: "chat_1",
  runId: "run_1",
  agentId: "parent",
  serviceKey: "PRIVATE_SERVICE_KEY",
};

// The daemon's layout, sealed with the key the owner hands its commands.
function daemonSeal(state: object, key: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    createHash("sha256").update(key, "utf8").digest(),
    nonce,
  );
  const body = Buffer.concat([
    cipher.update(JSON.stringify(state), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

type Run = (
  command: string,
  options: { envs?: Record<string, string> },
) => Promise<{ exitCode: number; stdout: string }>;

async function preparedOwner(run: Run, handoff: Record<string, unknown> = {}) {
  const commands = {
    run: jest.fn<ReturnType<Run>, Parameters<Run>>(async (command, options) =>
      command.includes("' 'prepare' '")
        ? { exitCode: 0, stdout: "/usr/bin" }
        : run(command, options),
    ),
  };
  const sandbox = { sandboxId: "sandbox_1", commands } as unknown as AnySandbox;
  const query = jest.fn(async (reference: unknown) => {
    expect(getFunctionName(reference as never)).toBe(
      "browserHandoffs:getForBackend",
    );
    return { runActive: true, state: "agent", updatedAt: 1, ...handoff };
  });
  jest
    .mocked(getConvexClient)
    .mockReturnValue({ query, mutation: jest.fn(async () => true) } as never);
  const owner = new BrowserSessions(scope);
  const env = await owner.prepare(sandbox, "internal");
  return { owner, sandbox, commands, key: env.AGENT_BROWSER_ENCRYPTION_KEY };
}

beforeEach(() => {
  jest.clearAllMocks();
  // Cleanup diagnostics are covered elsewhere; keep this suite's output quiet.
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("saved logins in the browser owner", () => {
  it("runs a pending save before admitting the next action and decrypts in memory", async () => {
    let key = "";
    const { owner, commands } = await preparedOwner(
      async () => ({
        exitCode: 0,
        stdout: `${daemonSeal(STATE, key).toString("base64")}\n`,
      }),
      { loginSavePending: true },
    ).then((prepared) => {
      key = prepared.key;
      return prepared;
    });
    const exported: unknown[] = [];
    owner.setLoginSaveHandler(async (sessionId, exportState) => {
      expect(sessionId).toMatch(/^[a-f0-9]{32}$/);
      exported.push(await exportState("human"));
    });
    expect(await owner.waitForAgentControl()).toBe(false);
    expect(exported).toEqual([STATE]);
    const saveCommand = commands.run.mock.calls.at(-1)![0];
    expect(saveCommand).toContain("'save-login'");
    expect(saveCommand).toContain("'human'");
    expect(saveCommand).not.toContain(key);
    await owner.cleanup();
  });

  it("reports a missing live browser as unavailable from E2B CommandExitError", async () => {
    const { owner } = await preparedOwner(
      async () =>
        Promise.reject(
          new CommandExitError({
            exitCode: 3,
            stdout: "",
            stderr: "",
            error: "exit status 3",
          }),
        ),
      { loginSavePending: true },
    );
    const errors: SavedLoginStateError[] = [];
    owner.setLoginSaveHandler(async (_id, exportState) => {
      await exportState("human").catch((error) => errors.push(error));
    });
    await owner.waitForAgentControl();
    expect(errors.map(({ code, exitCode }) => ({ code, exitCode }))).toEqual([
      { code: "unavailable", exitCode: 3 },
    ]);
    await owner.cleanup();
  });

  it("keeps the export command's exit code from E2B CommandExitError without invoking getters", async () => {
    const { owner } = await preparedOwner(
      async () =>
        Promise.reject(
          new CommandExitError({
            exitCode: 4,
            stdout: "",
            stderr: "",
            error: "exit status 4",
          }),
        ),
      { loginSavePending: true },
    );
    const errors: SavedLoginStateError[] = [];
    owner.setLoginSaveHandler(async (_id, exportState) => {
      await exportState("human").catch((error) => errors.push(error));
    });
    await owner.waitForAgentControl();
    expect(errors.map(({ code, exitCode }) => ({ code, exitCode }))).toEqual([
      { code: "failed", exitCode: 4 },
    ]);
    await owner.cleanup();

    const getter = jest.fn(() => 3);
    const hostile = Object.defineProperty({}, "exitCode", { get: getter });
    const { owner: hostileOwner } = await preparedOwner(
      async () => Promise.reject(hostile),
      { loginSavePending: true },
    );
    const hostileErrors: SavedLoginStateError[] = [];
    hostileOwner.setLoginSaveHandler(async (_id, exportState) => {
      await exportState("human").catch((error) => hostileErrors.push(error));
    });
    await hostileOwner.waitForAgentControl();
    expect(getter).not.toHaveBeenCalled();
    expect(
      hostileErrors.map(({ code, exitCode }) => ({ code, exitCode })),
    ).toEqual([{ code: "failed", exitCode: undefined }]);
    await hostileOwner.cleanup();
  });

  it("does not call the handler without a pending save", async () => {
    const { owner } = await preparedOwner(async () => ({
      exitCode: 0,
      stdout: "",
    }));
    const handler = jest.fn(async () => {});
    owner.setLoginSaveHandler(handler);
    await owner.waitForAgentControl();
    expect(handler).not.toHaveBeenCalled();
    await owner.cleanup();
  });

  it("registers the viewer as taking saves only when a save handler is installed", async () => {
    const registered = async (withHandler: boolean) => {
      const mutation = jest.fn(async () => true);
      jest.mocked(getConvexClient).mockReturnValue({
        query: jest.fn(async () => ({ runActive: true, state: "agent" })),
        mutation,
      } as never);
      const owner = new BrowserSessions(scope);
      if (withHandler) owner.setLoginSaveHandler(async () => {});
      const sandbox = {
        sandboxId: "sandbox_1",
        commands: {
          run: jest.fn(async () => ({ exitCode: 0, stdout: "/usr/bin" })),
        },
      } as unknown as AnySandbox;
      await owner.prepare(sandbox, "internal");
      await owner.cleanup();
      const call = (mutation.mock.calls as unknown[][]).find(
        ([reference]) =>
          getFunctionName(reference as never) ===
          "browserHandoffs:registerForBackend",
      );
      return call?.[1] as Record<string, unknown>;
    };
    expect((await registered(true)).acceptsLoginSaves).toBe(true);
    const withoutHandler = await registered(false);
    expect(withoutHandler.acceptsLoginSaves).toBeUndefined();
    expect(Object.hasOwn(withoutHandler, "acceptsLoginSaves")).toBe(false);
  });

  it("loads a state through the environment, never the command line", async () => {
    const { owner, sandbox, commands, key } = await preparedOwner(async () => ({
      exitCode: 0,
      stdout: "",
    }));
    await owner.loadSessionState(sandbox, "saved-alice", STATE);
    const [command, options] = commands.run.mock.calls.at(-1)!;
    expect(command).toContain("'load-login'");
    expect(command).not.toContain(VALUE);
    const envs = options.envs!;
    expect(envs.PATH).toBeUndefined();
    expect(envs.AGENT_BROWSER_ENCRYPTION_KEY).toBe(key);
    expect(envs.AGENT_BROWSER_SOCKET_DIR).toMatch(
      /^\/dev\/shm\/hackerai-browser-[a-f0-9]{24}\/sockets$/,
    );
    expect(
      openAgentBrowserState(
        Buffer.from(envs.HACKERAI_SAVED_LOGIN_STATE, "base64"),
        key,
      ),
    ).toEqual(STATE);
    await owner.cleanup();
  });

  it("keeps the load command's exit code from E2B CommandExitError and nonzero returns", async () => {
    const { owner, sandbox } = await preparedOwner(async () =>
      Promise.reject(
        new CommandExitError({
          exitCode: 2,
          stdout: "",
          stderr: "",
          error: "exit status 2",
        }),
      ),
    );
    const error = await owner
      .loadSessionState(sandbox, "saved-alice", STATE)
      .catch((caught: SavedLoginStateError) => caught);
    expect(error).toBeInstanceOf(SavedLoginStateError);
    expect(error).toMatchObject({ code: "failed", exitCode: 2 });
    await owner.cleanup();

    const { owner: returnedOwner, sandbox: returnedSandbox } =
      await preparedOwner(async () => ({ exitCode: 5, stdout: "" }));
    const returnedError = await returnedOwner
      .loadSessionState(returnedSandbox, "saved-alice", STATE)
      .catch((caught: SavedLoginStateError) => caught);
    expect(returnedError).toBeInstanceOf(SavedLoginStateError);
    expect(returnedError).toMatchObject({ code: "failed", exitCode: 5 });
    await returnedOwner.cleanup();
  });

  it("reads a check result and treats any failure as unmeasured", async () => {
    let reply: () => Promise<{
      exitCode: number;
      stdout: string;
    }> = async () => ({
      exitCode: 0,
      stdout: '{"url":"https://app.example.test/account","marker":true}\n',
    });
    const { owner, sandbox, commands } = await preparedOwner(() => reply());
    await expect(
      owner.checkSession(
        sandbox,
        "saved-alice",
        "https://app.example.test/account",
        "Signed in",
      ),
    ).resolves.toEqual({
      url: "https://app.example.test/account",
      marker: true,
    });
    expect(commands.run.mock.calls.at(-1)![0]).toContain("'Signed in'");
    // Without the status, a rate-limited page with no marker reads as signed out.
    reply = async () => ({
      exitCode: 0,
      stdout:
        '{"url":"https://app.example.test/account","marker":false,"status":429}\n',
    });
    await expect(
      owner.checkSession(
        sandbox,
        "saved-alice",
        "https://app.example.test/account",
        "Signed in",
      ),
    ).resolves.toEqual({
      url: "https://app.example.test/account",
      marker: false,
      status: 429,
    });
    reply = async () => Promise.reject(new Error("transport"));
    await expect(
      owner.checkSession(sandbox, "saved-alice", "https://app.example.test/"),
    ).resolves.toEqual({ url: null, marker: null });
    await owner.cleanup();
  });

  it("re-reads handoff ownership after a pending login save so a takeover during save blocks tools", async () => {
    let phase: "save_pending" | "human_during_save" | "agent_resumed" =
      "save_pending";
    const query = jest.fn(async () => {
      if (phase === "save_pending") {
        return { runActive: true, state: "agent", loginSavePending: true };
      }
      if (phase === "human_during_save") {
        return { runActive: true, state: "human", loginSavePending: false };
      }
      return { runActive: true, state: "agent", loginSavePending: false };
    });
    jest.mocked(getConvexClient).mockReturnValue({
      query,
      mutation: jest.fn(async () => true),
    } as never);
    const owner = new BrowserSessions(scope);
    const sandbox = {
      sandboxId: "sandbox_takeover",
      commands: {
        run: jest.fn(async () => ({ exitCode: 0, stdout: "/usr/bin" })),
      },
    } as unknown as AnySandbox;
    await owner.prepare(sandbox, "internal");

    let finishSave!: () => void;
    const saveStarted = new Promise<void>((resolve) => {
      owner.setLoginSaveHandler(async () => {
        resolve();
        await new Promise<void>((done) => (finishSave = done));
        phase = "human_during_save";
        return "settled";
      });
    });

    let admitted = false;
    jest.useFakeTimers();
    try {
      const gatePromise = owner.waitForAgentControl().then(() => {
        admitted = true;
      });
      await saveStarted;
      finishSave();
      // Flush microtasks: after the save finishes, waitForAgentControl must
      // re-read Convex, see state === "human", and NOT admit work yet.
      await jest.advanceTimersByTimeAsync(25);
      expect(admitted).toBe(false);
      expect(query.mock.calls.length).toBeGreaterThanOrEqual(2);

      phase = "agent_resumed";
      await jest.advanceTimersByTimeAsync(1_000);
      await gatePromise;
      expect(admitted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
    await owner.cleanup();
  });

  it("re-reads handoff ownership after exhausting 3 retryable save rounds before admitting tools", async () => {
    let phase: "save_pending" | "human_during_last_round" | "agent_resumed" =
      "save_pending";
    const query = jest.fn(async () => {
      if (phase === "save_pending") {
        return { runActive: true, state: "agent", loginSavePending: true };
      }
      if (phase === "human_during_last_round") {
        return { runActive: true, state: "human", loginSavePending: false };
      }
      return { runActive: true, state: "agent", loginSavePending: false };
    });
    jest.mocked(getConvexClient).mockReturnValue({
      query,
      mutation: jest.fn(async () => true),
    } as never);
    const owner = new BrowserSessions(scope);
    const sandbox = {
      sandboxId: "sandbox_retry_exhausted",
      commands: {
        run: jest.fn(async () => ({ exitCode: 0, stdout: "/usr/bin" })),
      },
    } as unknown as AnySandbox;
    await owner.prepare(sandbox, "internal");

    let attempts = 0;
    let resolveThirdAttempt!: () => void;
    const thirdAttemptDone = new Promise<void>((resolve) => {
      resolveThirdAttempt = resolve;
    });
    owner.setLoginSaveHandler(async () => {
      attempts += 1;
      if (attempts === 3) {
        phase = "human_during_last_round";
        resolveThirdAttempt();
      }
      return "retryable";
    });

    let admitted = false;
    jest.useFakeTimers();
    try {
      const gatePromise = owner.waitForAgentControl().then(() => {
        admitted = true;
      });
      await jest.advanceTimersByTimeAsync(3_000);
      await thirdAttemptDone;
      await jest.advanceTimersByTimeAsync(25);
      expect(attempts).toBe(3);
      expect(admitted).toBe(false);
      expect(query.mock.calls.length).toBeGreaterThanOrEqual(4);

      phase = "agent_resumed";
      await jest.advanceTimersByTimeAsync(1_000);
      await gatePromise;
      expect(admitted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
    await owner.cleanup();
  });

  it("processes a later save request on the same session when a takeover+resume completes before the earlier save returns", async () => {
    let pendingRequestedAt: number | undefined = 1001;
    const query = jest.fn(async () => ({
      runActive: true,
      state: "agent",
      ...(pendingRequestedAt !== undefined
        ? { loginSavePending: true, loginSaveRequestedAt: pendingRequestedAt }
        : { loginSavePending: false }),
    }));
    jest.mocked(getConvexClient).mockReturnValue({
      query,
      mutation: jest.fn(async () => true),
    } as never);
    const owner = new BrowserSessions(scope);
    const sandbox = {
      sandboxId: "sandbox_two_saves",
      commands: {
        run: jest.fn(async () => ({ exitCode: 0, stdout: "/usr/bin" })),
      },
    } as unknown as AnySandbox;
    await owner.prepare(sandbox, "internal");

    const handledRequests: number[] = [];
    owner.setLoginSaveHandler(async () => {
      const seen = pendingRequestedAt!;
      handledRequests.push(seen);
      // Simulate a second takeover+save+resume landing before the first save's
      // response reaches waitForAgentControl, leaving state === "agent" with a
      // newer loginSaveRequestedAt on the same browser session.
      pendingRequestedAt = seen === 1001 ? 1002 : undefined;
      return "settled";
    });

    await owner.waitForAgentControl();
    expect(handledRequests).toEqual([1001, 1002]);
    await owner.cleanup();
  });

  it("does not claim or export a pending login save while the user still controls the browser", async () => {
    let state: "human" | "resuming" | "agent" = "human";
    let pending = true;
    jest.mocked(getConvexClient).mockReturnValue({
      query: jest.fn(async () => {
        const current = {
          runActive: true,
          state,
          loginSavePending: pending,
        };
        if (state === "human") state = "resuming";
        else if (state === "resuming") state = "agent";
        return current;
      }),
      mutation: jest.fn(async () => true),
    } as never);
    const owner = new BrowserSessions(scope);
    const sandbox = {
      sandboxId: "sandbox_human_wait",
      commands: {
        run: jest.fn(async () => ({ exitCode: 0, stdout: "/usr/bin" })),
      },
    } as unknown as AnySandbox;
    await owner.prepare(sandbox, "internal");
    const statesAtSave: string[] = [];
    owner.setLoginSaveHandler(async () => {
      statesAtSave.push(state);
      pending = false;
      return "settled";
    });
    jest.useFakeTimers();
    try {
      const pendingGate = owner.waitForAgentControl();
      await jest.runAllTimersAsync();
      await pendingGate;
    } finally {
      jest.useRealTimers();
    }
    expect(statesAtSave).toEqual(["agent"]);
    await owner.cleanup();
  });

  it("runs a replacement browser session's pending save even when an earlier session's save is in flight", async () => {
    const activeBySession = new Map<string, boolean>();
    const pendingBySession = new Map<string, boolean>();
    const registeredIds: string[] = [];
    jest.mocked(getConvexClient).mockReturnValue({
      query: jest.fn(async (_ref, args: { sessionId: string }) => ({
        runActive: activeBySession.get(args.sessionId) ?? false,
        state: "agent",
        loginSavePending: pendingBySession.get(args.sessionId) ?? false,
      })),
      mutation: jest.fn(async (ref, args: { sessionId?: string }) => {
        if (
          getFunctionName(ref as never) ===
            "browserHandoffs:registerForBackend" &&
          args.sessionId
        ) {
          registeredIds.push(args.sessionId);
        }
        return true;
      }),
    } as never);
    const owner = new BrowserSessions(scope);
    const makeSandbox = (sandboxId: string) =>
      ({
        sandboxId,
        commands: {
          run: jest.fn(async () => ({ exitCode: 0, stdout: "/usr/bin" })),
        },
      }) as unknown as AnySandbox;
    await owner.prepare(makeSandbox("sandbox_a"), "internal");
    await owner.prepare(makeSandbox("sandbox_b"), "internal");
    const [sessionA, sessionB] = registeredIds;
    activeBySession.set(sessionA, true);
    pendingBySession.set(sessionA, true);

    let finishA!: () => void;
    const savedOrder: string[] = [];
    const startedA = new Promise<void>((resolve) => {
      owner.setLoginSaveHandler(async (sessionId) => {
        savedOrder.push(sessionId);
        if (sessionId === sessionA) {
          resolve();
          await new Promise<void>((done) => (finishA = done));
        }
        pendingBySession.set(sessionId, false);
        return "settled";
      });
    });

    const wait1 = owner.waitForAgentControl();
    await startedA;
    // Session B replaces session A and has its own pending save while A's save is still in flight.
    activeBySession.set(sessionA, false);
    activeBySession.set(sessionB, true);
    pendingBySession.set(sessionB, true);
    const wait2 = owner.waitForAgentControl();
    await new Promise((resolve) => setTimeout(resolve, 15));
    finishA();
    await Promise.all([wait1, wait2]);
    expect(savedOrder).toEqual([sessionA, sessionB]);
    await owner.cleanup();
  });
});
