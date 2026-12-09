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
      return (call?.[1] as { acceptsLoginSaves?: boolean }).acceptsLoginSaves;
    };
    expect(await registered(true)).toBe(true);
    expect(await registered(false)).toBe(false);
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
    reply = async () => Promise.reject(new Error("transport"));
    await expect(
      owner.checkSession(sandbox, "saved-alice", "https://app.example.test/"),
    ).resolves.toEqual({ url: null, marker: null });
    await owner.cleanup();
  });
});
