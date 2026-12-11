/** @jest-environment node */
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import type { Sandbox } from "@e2b/code-interpreter";
import { getFunctionName } from "convex/server";
import type { AnySandbox } from "@/types";

const mockIsolation = jest.fn(() => true);
jest.mock("@/lib/security/saved-login-runtime-isolation", () => ({
  hasSavedLoginRuntimeIsolation: () => mockIsolation(),
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: jest.fn(),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { info: jest.fn(), event: jest.fn() },
}));
jest.mock("@e2b/code-interpreter", () => ({
  CommandExitError: class CommandExitError extends Error {},
  TimeoutError: class TimeoutError extends Error {},
  Sandbox: {
    getInfo: jest.fn(),
    connect: jest.fn(),
    create: jest.fn(),
    kill: jest.fn(),
  },
}));

import { Sandbox as E2BSandbox } from "@e2b/code-interpreter";
import { getConvexClient } from "@/lib/db/convex-client";
import {
  connectBrowserSandbox,
  BrowserPreviewUnavailable,
} from "@/lib/ai/browser-handoff/server";
import { BrowserSessions } from "../browser-sessions";
import {
  ISOLATED_BROWSER_SANDBOX_PURPOSE,
  IsolatedBrowserSandboxManager,
} from "../isolated-browser-sandbox";
import { createProtectedBrowser } from "../../protected-browser";
import { createTools } from "../../index";
import {
  SavedLoginStateError,
  openAgentBrowserState,
} from "@/lib/saved-logins/browser-state";
import { SavedLoginRedactor } from "@/lib/saved-logins/shared/redactor";
import { ProtectedNavigationBlockedError } from "@/lib/saved-logins/shared/navigation-lock";
import { e2bCostPerMs } from "../e2b-cost";
import { CLOUD_WORKSPACE_SIZES } from "../e2b-workspace-size";

const VALUE = "synthetic-isolated-cookie-91ab";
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

type RunResult = { exitCode: number; stdout: string };
type FakeSandbox = Sandbox & {
  commands: {
    run: jest.Mock<
      (
        command: string,
        options?: { envs?: Record<string, string> },
      ) => Promise<RunResult>
    >;
  };
  kill: jest.Mock<() => Promise<void>>;
  setTimeout: jest.Mock<(ms: number) => Promise<void>>;
};

function makeFakeSandbox(
  sandboxId: string,
  handler?: (
    command: string,
    options?: { envs?: Record<string, string> },
  ) => Promise<RunResult>,
): FakeSandbox {
  return {
    sandboxId,
    kill: jest.fn(async () => undefined),
    setTimeout: jest.fn(async () => undefined),
    commands: {
      run: jest.fn(async (command, options) => {
        if (command.includes("' 'prepare' '")) {
          return { exitCode: 0, stdout: "/usr/bin\n" };
        }
        if (command.includes("' 'cleanup' '")) {
          return { exitCode: 0, stdout: "hackerai-browser-root-removed-v1\n" };
        }
        if (handler) return handler(command, options);
        return { exitCode: 0, stdout: "" };
      }),
    },
  } as unknown as FakeSandbox;
}

describe("lazy isolated browser sandbox runtime", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsolation.mockReturnValue(true);
    jest.spyOn(console, "info").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it("never passes saved-login key, state, socket, or profile to the Agent VM", async () => {
    const agentSandbox = makeFakeSandbox("sbx_agent_1");
    let isolatedKey = "";
    let loadedSealed = "";
    const isolatedSandbox = makeFakeSandbox(
      "sbx_browser_iso_1",
      async (command, options) => {
        if (command.includes("' 'load-login' '")) {
          isolatedKey = options?.envs?.AGENT_BROWSER_ENCRYPTION_KEY ?? "";
          loadedSealed = options?.envs?.HACKERAI_SAVED_LOGIN_STATE ?? "";
          return { exitCode: 0, stdout: "" };
        }
        if (command.includes("' 'check-login' '")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              url: "https://app.example.test/dashboard",
              marker: true,
            }),
          };
        }
        if (command.includes("' 'close-login' '")) {
          return { exitCode: 0, stdout: "" };
        }
        return { exitCode: 0, stdout: "" };
      },
    );

    const registeredCalls: Array<Record<string, unknown>> = [];
    jest.mocked(getConvexClient).mockReturnValue({
      query: jest.fn(async () => ({
        runActive: true,
        state: "agent",
        updatedAt: 1,
      })),
      mutation: jest.fn(async (ref: unknown, args: Record<string, unknown>) => {
        if (
          getFunctionName(ref as never) === "browserHandoffs:registerForBackend"
        ) {
          registeredCalls.push(args);
        }
        return true;
      }),
    } as never);

    const manager = new IsolatedBrowserSandboxManager({
      userId: scope.userId,
      runId: scope.runId,
      createSandbox: async () => isolatedSandbox,
    });
    const owner = new BrowserSessions(scope, undefined, undefined, manager, [
      "https://scope.example.test",
    ]);

    // Load and check saved login: Agent sandbox is completely untouched.
    await owner.loadSessionState(
      agentSandbox as unknown as AnySandbox,
      "saved-admin",
      STATE,
      ["https://app.example.test"],
    );
    const check = await owner.checkSession(
      agentSandbox as unknown as AnySandbox,
      "saved-admin",
      "https://app.example.test/dashboard",
      "Admin",
    );
    expect(check).toEqual({
      url: "https://app.example.test/dashboard",
      marker: true,
    });
    expect(agentSandbox.commands.run).not.toHaveBeenCalled();

    // Sealed state decrypts with the isolated VM's dedicated key.
    expect(isolatedKey).toMatch(/^[a-f0-9]{64}$/);
    expect(
      openAgentBrowserState(Buffer.from(loadedSealed, "base64"), isolatedKey),
    ).toEqual(STATE);

    // Ordinary browsing in Agent VM gets a distinct key and distinct socket dir.
    const agentEnv = await owner.prepare(
      agentSandbox as unknown as AnySandbox,
      "recognized_browser_command",
    );
    expect(agentEnv.AGENT_BROWSER_ENCRYPTION_KEY).not.toBe(isolatedKey);
    expect(agentEnv.HACKERAI_SAVED_LOGIN_STATE).toBeUndefined();

    // Registration marked the browser VM as isolatedBrowser: true and Agent VM without it.
    const isoReg = registeredCalls.find(
      (c) => c.sandboxId === "sbx_browser_iso_1",
    );
    const agentReg = registeredCalls.find((c) => c.sandboxId === "sbx_agent_1");
    expect(isoReg?.isolatedBrowser).toBe(true);
    expect(agentReg?.isolatedBrowser).toBeUndefined();

    await owner.cleanup();
    expect(isolatedSandbox.kill).toHaveBeenCalledTimes(1);
    expect(agentSandbox.kill).not.toHaveBeenCalled();
  });

  it("refuses saving from an Agent-VM session and allows saving only from the isolated browser VM", async () => {
    const agentSandbox = makeFakeSandbox("sbx_agent_2");
    let isolatedKey = "";
    const isolatedSandbox = makeFakeSandbox(
      "sbx_browser_iso_2",
      async (command, options) => {
        if (command.includes("' 'broker-action' '")) {
          isolatedKey = options?.envs?.AGENT_BROWSER_ENCRYPTION_KEY ?? "";
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              url: "https://app.example.test/login",
              output: "",
            }),
          };
        }
        if (command.includes("' 'save-login' '")) {
          return {
            exitCode: 0,
            stdout: `${daemonSeal(STATE, isolatedKey).toString("base64")}\n`,
          };
        }
        return { exitCode: 0, stdout: "" };
      },
    );

    let agentSessionId = "";
    let isolatedSessionId = "";
    const query = jest.fn(
      async (_ref: unknown, args: { sessionId: string }) => {
        if (args.sessionId === agentSessionId) {
          return {
            runActive: true,
            state: "agent",
            updatedAt: 1,
            loginSavePending: true,
            loginSaveRequestedAt: 10,
          };
        }
        if (args.sessionId === isolatedSessionId) {
          return {
            runActive: true,
            state: "agent",
            updatedAt: 2,
            isolatedBrowser: true,
            loginSavePending: true,
            loginSaveRequestedAt: 20,
          };
        }
        return { runActive: false, state: "closed", updatedAt: 0 };
      },
    );
    jest.mocked(getConvexClient).mockReturnValue({
      query,
      mutation: jest.fn(async (ref: unknown, args: Record<string, unknown>) => {
        if (
          getFunctionName(ref as never) === "browserHandoffs:registerForBackend"
        ) {
          if (args.sandboxId === "sbx_agent_2") {
            agentSessionId = String(args.sessionId);
          } else {
            isolatedSessionId = String(args.sessionId);
          }
        }
        return true;
      }),
    } as never);

    const manager = new IsolatedBrowserSandboxManager({
      userId: scope.userId,
      createSandbox: async () => isolatedSandbox,
    });
    const owner = new BrowserSessions(scope, undefined, undefined, manager);

    // 1. Attempt to export from an ordinary Agent-VM session -> hard-refused.
    await owner.prepare(agentSandbox as unknown as AnySandbox, "internal");
    const agentExportErrors: unknown[] = [];
    owner.setLoginSaveHandler(async (_sid, exportState) => {
      try {
        await exportState("default");
      } catch (error) {
        agentExportErrors.push(error);
      }
      return "settled";
    });
    await owner.waitForAgentControl();
    expect(agentExportErrors).toHaveLength(1);
    expect(agentExportErrors[0]).toBeInstanceOf(SavedLoginStateError);
    expect((agentExportErrors[0] as SavedLoginStateError).code).toBe(
      "unavailable",
    );

    // 2. Start a protected sign-in session in the isolated VM -> export succeeds.
    await owner.startProtectedSignIn("https://app.example.test/login");
    const exported: unknown[] = [];
    owner.setLoginSaveHandler(async (_sid, exportState) => {
      exported.push(await exportState("sign-in"));
      return "settled";
    });
    // Mark agent session inactive so only isolated session is active.
    agentSessionId = "inactive";
    await owner.waitForAgentControl();
    expect(exported).toEqual([STATE]);

    await owner.cleanup();
  });

  it("brokers typed protected_browser actions and enforces navigation lock pre-flight and on redirect", async () => {
    const brokerPayloads: Array<Record<string, unknown>> = [];
    const isolatedSandbox = makeFakeSandbox(
      "sbx_browser_broker",
      async (command, options) => {
        if (command.includes("' 'broker-action' '")) {
          const payload = JSON.parse(
            options?.envs?.HACKERAI_BROWSER_BROKER_ACTION ?? "{}",
          ) as Record<string, unknown>;
          brokerPayloads.push(payload);
          if (payload.action === "click" && payload.target === "@external") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: false,
                blocked: true,
                blockedOrigin: "https://evil.example.test",
                url: "https://app.example.test/dashboard",
              }),
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              url: "https://app.example.test/dashboard",
              output: "Dashboard content",
            }),
          };
        }
        return { exitCode: 0, stdout: "" };
      },
    );

    jest.mocked(getConvexClient).mockReturnValue({
      query: jest.fn(async () => ({
        runActive: true,
        state: "agent",
        updatedAt: 1,
      })),
      mutation: jest.fn(async () => true),
    } as never);

    const manager = new IsolatedBrowserSandboxManager({
      userId: scope.userId,
      createSandbox: async () => isolatedSandbox,
    });
    const owner = new BrowserSessions(scope, undefined, undefined, manager, [
      "https://declared-scope.example.test",
    ]);
    const tool = createProtectedBrowser(owner);
    const exec = tool.execute as (
      input: unknown,
      options: { toolCallId: string; messages: unknown[] },
    ) => Promise<unknown>;

    // Start sign-in session -> allowed origins = login origin + user-declared scope.
    const started = (await exec(
      { action: "start_sign_in", url: "https://app.example.test/login" },
      { toolCallId: "t1", messages: [] },
    )) as { ok: boolean; sessionName: string; allowedOrigins: string[] };
    expect(started.ok).toBe(true);
    expect(started.sessionName).toBe("sign-in");
    expect(started.allowedOrigins).toEqual([
      "https://app.example.test",
      "https://declared-scope.example.test",
    ]);

    // Allowed navigation in user-declared scope succeeds.
    const scopedOpen = (await exec(
      {
        action: "open",
        session: "sign-in",
        url: "https://declared-scope.example.test/settings",
      },
      { toolCallId: "t2", messages: [] },
    )) as { ok: boolean };
    expect(scopedOpen.ok).toBe(true);

    // Cross-origin open is blocked pre-flight without touching the browser VM.
    const callsBeforeBlocked = brokerPayloads.length;
    await expect(
      exec(
        {
          action: "open",
          session: "sign-in",
          url: "https://evil.example.test/steal",
        },
        { toolCallId: "t3", messages: [] },
      ),
    ).rejects.toThrow(ProtectedNavigationBlockedError);
    expect(brokerPayloads.length).toBe(callsBeforeBlocked);

    // Post-click cross-origin redirect reported by broker is blocked and leaks no output.
    const redirectResult = (await exec(
      { action: "click", session: "sign-in", target: "@external" },
      { toolCallId: "t4", messages: [] },
    )) as {
      ok: boolean;
      blocked: boolean;
      blockedOrigin: string;
      output?: string;
    };
    expect(redirectResult.ok).toBe(false);
    expect(redirectResult.blocked).toBe(true);
    expect(redirectResult.blockedOrigin).toBe("https://evil.example.test");
    expect(redirectResult.output).toBeUndefined();

    // Schema rejects raw eval/cookies/storage commands.
    expect(
      tool.inputSchema.safeParse({ action: "eval", session: "sign-in" })
        .success,
    ).toBe(false);
    expect(
      tool.inputSchema.safeParse({ action: "cookies", session: "sign-in" })
        .success,
    ).toBe(false);

    await owner.cleanup();
  });

  it("seamlessly transitions an Agent-VM pending sign-in request into the isolated browser and parks it waiting", async () => {
    const agentSandbox = makeFakeSandbox("sbx_agent_trans");
    const isolatedSandbox = makeFakeSandbox(
      "sbx_iso_trans",
      async (command) => {
        if (command.includes("' 'broker-action' '")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              url: "https://app.example.test/login",
              output: "",
            }),
          };
        }
        return { exitCode: 0, stdout: "" };
      },
    );

    let agentSid = "";
    let isoSid = "";
    let transitioned = false;
    const waitRequests: Array<Record<string, unknown>> = [];

    jest.mocked(getConvexClient).mockReturnValue({
      query: jest.fn(async (_ref: unknown, args: { sessionId: string }) => {
        if (args.sessionId === agentSid) {
          return transitioned
            ? { runActive: false, state: "closed", updatedAt: 1 }
            : {
                runActive: true,
                state: "agent",
                updatedAt: 1,
                protectedSignInPending: true,
                protectedSignInRequestedAt: 100,
              };
        }
        if (args.sessionId === isoSid) {
          // First query (to park it waiting) sees "agent"; subsequent loop sees "agent" after resume.
          return {
            runActive: true,
            state: "agent",
            updatedAt: 2,
            isolatedBrowser: true,
          };
        }
        return null;
      }),
      mutation: jest.fn(async (ref: unknown, args: Record<string, unknown>) => {
        const name = getFunctionName(ref as never);
        if (name === "browserHandoffs:registerForBackend") {
          if (args.sandboxId === "sbx_agent_trans") {
            agentSid = String(args.sessionId);
          } else {
            isoSid = String(args.sessionId);
            transitioned = true;
          }
          return true;
        }
        if (name === "browserHandoffs:takeProtectedSignInForWorker") {
          return {
            target_url: "https://app.example.test/login",
            origins: ["https://app.example.test"],
            requested_at: 100,
          };
        }
        if (name === "browserHandoffs:requestWaitForBackend") {
          waitRequests.push(args);
          return true;
        }
        return true;
      }),
    } as never);

    const manager = new IsolatedBrowserSandboxManager({
      userId: scope.userId,
      createSandbox: async () => isolatedSandbox,
    });
    const owner = new BrowserSessions(scope, undefined, undefined, manager);
    await owner.prepare(agentSandbox as unknown as AnySandbox, "internal");

    const waited = await owner.waitForAgentControl();
    expect(waited).toBe(true);
    expect(isoSid).toMatch(/^[a-f0-9]{32}$/);
    expect(waitRequests).toHaveLength(1);
    expect(waitRequests[0]?.sessionId).toBe(isoSid);
    expect(owner.hasIsolatedSession()).toBe(true);

    await owner.cleanup();
    expect(isolatedSandbox.kill).toHaveBeenCalledTimes(1);
  });

  it("enforces connectBrowserSandbox parity and blocks cross-type sandbox mismatches", async () => {
    const fakeConnected = { sandboxId: "sbx_iso_preview" };
    jest.mocked(E2BSandbox.connect).mockResolvedValue(fakeConnected as never);

    // Valid isolated browser sandbox connects cleanly.
    jest.mocked(E2BSandbox.getInfo).mockResolvedValueOnce({
      state: "running",
      metadata: {
        purpose: ISOLATED_BROWSER_SANDBOX_PURPOSE,
        browserUserID: "user_1",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
      },
    } as never);
    const connected = await connectBrowserSandbox({
      userId: "user_1",
      sandboxId: "sbx_iso_preview",
      triggerRegion: null,
      directory: "/dev/shm/hackerai-browser-00112233445566778899aabb",
      expiresAt: Date.now() + 60_000,
      isolatedBrowser: true,
    });
    expect(connected).toBe(fakeConnected);

    // Isolated session refuses an ordinary Agent-VM sandbox.
    jest.mocked(E2BSandbox.getInfo).mockResolvedValueOnce({
      state: "running",
      metadata: {
        userID: "user_1",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
      },
    } as never);
    await expect(
      connectBrowserSandbox({
        userId: "user_1",
        sandboxId: "sbx_agent_vm",
        triggerRegion: null,
        directory: "/dev/shm/hackerai-browser-00112233445566778899aabb",
        expiresAt: Date.now() + 60_000,
        isolatedBrowser: true,
      }),
    ).rejects.toThrow(BrowserPreviewUnavailable);

    // Ordinary session refuses an isolated browser sandbox.
    jest.mocked(E2BSandbox.getInfo).mockResolvedValueOnce({
      state: "running",
      metadata: {
        purpose: ISOLATED_BROWSER_SANDBOX_PURPOSE,
        browserUserID: "user_1",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
      },
    } as never);
    await expect(
      connectBrowserSandbox({
        userId: "user_1",
        sandboxId: "sbx_iso_preview",
        triggerRegion: null,
        directory: "/dev/shm/hackerai-browser-00112233445566778899aabb",
        expiresAt: Date.now() + 60_000,
      }),
    ).rejects.toThrow(BrowserPreviewUnavailable);
  });

  it("wires isolated browser cost into e2bCostDollars, keeps regular browsing at zero extra cost, and respects the pause gate", async () => {
    let perfNow = 5000;
    const isolatedSandbox = makeFakeSandbox("sbx_cost_iso", async (command) => {
      if (command.includes("' 'broker-action' '")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            url: "https://app.example.test/login",
            output: "",
          }),
        };
      }
      return { exitCode: 0, stdout: "" };
    });
    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_1",
      runId: "run_cost",
      nowPerf: () => perfNow,
      createSandbox: async () => isolatedSandbox,
    });
    const redactor = new SavedLoginRedactor();
    const savedLogins = {
      redactor,
      saveFromHandoff: jest.fn(async () => "settled" as const),
      load: jest.fn(async () => undefined),
    };
    const writer = { write: jest.fn() } as never;

    // 1. With pause gate OFF: protected_browser is omitted and zero cost added.
    mockIsolation.mockReturnValue(false);
    const pausedTools = createTools(
      "user_1",
      "chat_1",
      writer,
      "agent",
      {} as never,
      undefined,
      false,
      undefined,
      "e2b",
      "svc",
      undefined,
      undefined,
      "pro",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "run_paused",
      undefined,
      { savedLogins, isolatedBrowserSandbox: manager },
    );
    expect(pausedTools.tools).not.toHaveProperty("protected_browser");
    expect(await pausedTools.getSandboxSessionUsage()).toEqual({
      totalCostDollars: 0,
      e2bRuntimeMs: 0,
      e2bCostDollars: 0,
    });

    // 2. With isolation ON: regular browsing before any protected action has zero extra cost.
    mockIsolation.mockReturnValue(true);
    jest.mocked(getConvexClient).mockReturnValue({
      query: jest.fn(async () => ({
        runActive: true,
        state: "agent",
        updatedAt: 1,
      })),
      mutation: jest.fn(async () => true),
    } as never);
    const activeTools = createTools(
      "user_1",
      "chat_1",
      writer,
      "agent",
      {} as never,
      undefined,
      false,
      undefined,
      "e2b",
      "svc",
      undefined,
      undefined,
      "pro",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "run_cost",
      undefined,
      { savedLogins, isolatedBrowserSandbox: manager },
    );
    expect(activeTools.tools).toHaveProperty("protected_browser");
    expect(await activeTools.getSandboxSessionUsage()).toEqual({
      totalCostDollars: 0,
      e2bRuntimeMs: 0,
      e2bCostDollars: 0,
    });

    // Trigger lazy creation via protected_browser start_sign_in, advance 60s.
    await (
      activeTools.tools.protected_browser.execute as (
        i: unknown,
        o: { toolCallId: string; messages: unknown[] },
      ) => Promise<unknown>
    )(
      { action: "start_sign_in", url: "https://app.example.test/login" },
      { toolCallId: "pb1", messages: [] },
    );
    perfNow += 60_000;
    const usage = await activeTools.getSandboxSessionUsage();
    expect(usage.e2bRuntimeMs).toBe(60_000);
    expect(usage.e2bCostDollars).toBeCloseTo(
      60_000 * e2bCostPerMs(CLOUD_WORKSPACE_SIZES.standard),
      10,
    );
    expect(usage.totalCostDollars).toBeCloseTo(usage.e2bCostDollars, 10);

    // Run-end cleanup kills the isolated browser VM.
    await activeTools.cleanupBrowserSessions();
    expect(isolatedSandbox.kill).toHaveBeenCalledTimes(1);
  });
});
