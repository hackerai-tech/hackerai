/** @jest-environment node */
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { convertToModelMessages } from "ai";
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
  getPostHogBooleanFlagDecisionForUser: async () => false,
}));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: async () => {},
}));
jest.mock("@/lib/cloud-recovery/store", () => ({
  readFailures: async () => null,
}));
const mockNetworkSettings = jest.fn();
jest.mock("@/lib/cloud-network/service", () => ({
  readNetworkSettings: async () => mockNetworkSettings(),
  ensureCloudNetwork: async () => {},
}));
jest.mock("../cloud-workspace-routing", () => ({
  resolveCloudWorkspaceRegion: async () => "us-east-1",
}));
jest.mock("../cloud-workspace-guard", () => ({
  ...jest.requireActual("../cloud-workspace-guard"),
  assertCloudWorkspaceAvailable: async () => {},
  readCloudWorkspaceState: async () => ({
    phase: "provisioning",
    step: "reserved",
    region: "us-east-1",
  }),
}));
jest.mock("../cloud-workspace-identity", () => ({
  listWorkspaceInventory: async () => [],
  startWorkspaceCreation: async () => ({ token: "fixture" }),
  finishWorkspaceCreation: async () => {},
}));
jest.mock("@e2b/code-interpreter", () => ({
  CommandExitError: class CommandExitError extends Error {},
  TimeoutError: class TimeoutError extends Error {},
  Template: { getTags: jest.fn() },
  Sandbox: {
    list: () => ({ nextItems: async () => [] }),
    getInfo: jest.fn(),
    connect: jest.fn(),
    create: jest.fn(),
    kill: jest.fn(),
  },
}));

import { Sandbox as E2BSandbox, Template } from "@e2b/code-interpreter";
import { getConvexClient } from "@/lib/db/convex-client";
import {
  connectBrowserSandbox,
  BrowserPreviewUnavailable,
} from "@/lib/ai/browser-handoff/server";
import {
  BrowserSessions,
  HANDOFF_KEEPALIVE_INTERVAL_MS,
} from "../browser-sessions";
import {
  ISOLATED_BROWSER_SANDBOX_PURPOSE,
  IsolatedBrowserSandboxManager,
} from "../isolated-browser-sandbox";
import { BROWSER_STATE_UNCHECKED } from "../browser-session-program";
import { createProtectedBrowser } from "../../protected-browser";
import { createTools } from "../../index";
import {
  SavedLoginStateError,
  openAgentBrowserState,
} from "@/lib/saved-logins/browser-state";
import { encryptSavedLogin } from "@/lib/saved-logins/crypto";
import { SavedLoginRun } from "@/lib/saved-logins/runtime";
import { SavedLoginRedactor } from "@/lib/saved-logins/shared/redactor";
import { ProtectedNavigationBlockedError } from "@/lib/saved-logins/shared/navigation-lock";
import { phLogger } from "@/lib/posthog/server";
import { e2bCostPerMs } from "../e2b-cost";
import { createRunTemplateResolver } from "../e2b-template-build";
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
        if (!handler) return { exitCode: 0, stdout: "" };
        const result = await handler(command, options);
        if (!command.includes("' 'broker-action' '")) return result;
        // The broker returns the browser state with every page result.
        return {
          ...result,
          stdout: JSON.stringify({
            state: { cookies: [], origins: [] },
            ...JSON.parse(result.stdout),
          }),
        };
      }),
    },
  } as unknown as FakeSandbox;
}

/** The tool factory always gives the owner somewhere to send new values. */
function maskingOwner(...args: ConstructorParameters<typeof BrowserSessions>) {
  const owner = new BrowserSessions(...args);
  owner.setSessionValuesHandler(() => {});
  return owner;
}

function isolatedOwner(
  sandbox: FakeSandbox,
  options: { handoff?: boolean; origins?: string[] } = {},
) {
  const manager = new IsolatedBrowserSandboxManager({
    userId: scope.userId,
    createSandbox: async () => sandbox,
  });
  return maskingOwner(
    options.handoff ? scope : undefined,
    undefined,
    undefined,
    manager,
    options.origins,
  );
}

describe("lazy isolated browser sandbox runtime", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsolation.mockReturnValue(true);
    mockNetworkSettings.mockReturnValue(null);
    jest.spyOn(console, "info").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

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
    const owner = maskingOwner(scope, undefined, undefined, manager, [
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

    // Preparing an ordinary terminal must not replace the protected viewer.
    const isoReg = registeredCalls.find(
      (c) => c.sandboxId === "sbx_browser_iso_1",
    );
    const agentReg = registeredCalls.find((c) => c.sandboxId === "sbx_agent_1");
    expect(isoReg?.isolatedBrowser).toBe(true);
    expect(agentReg).toBeUndefined();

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
    const owner = maskingOwner(scope, undefined, undefined, manager);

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
    const owner = maskingOwner(scope, undefined, undefined, manager, [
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

  it("names the No internet setting for a sign-in and a saved login without starting a VM", async () => {
    jest.replaceProperty(process, "env", {
      ...process.env,
      SAVED_LOGIN_KEYS: JSON.stringify({
        active: "k1",
        keys: { k1: "3".repeat(64) },
      }),
    });
    mockNetworkSettings.mockReturnValue({
      policy: { mode: "offline", allow: [] },
      revision: 1,
      status: "ready",
    });
    const origins = ["https://app.example.test"];
    const mutation = jest.fn();
    const owner = maskingOwner(
      undefined,
      undefined,
      undefined,
      new IsolatedBrowserSandboxManager({ userId: scope.userId }),
    );
    await expect(
      owner.startProtectedSignIn("https://app.example.test/login"),
    ).rejects.toThrow("Cloud network is set to No internet");

    const run = new SavedLoginRun<AnySandbox>(
      { userId: scope.userId, serviceKey: "key", savedLoginIds: ["a"] },
      () =>
        ({
          query: async () => ({
            _id: "a",
            name: "alice",
            account_role: "viewer",
            origins,
            envelope: encryptSavedLogin(
              { userId: scope.userId, name: "alice", origins },
              JSON.stringify(STATE),
            ),
          }),
          mutation,
        }) as never,
    );
    await expect(
      run.load(owner, makeFakeSandbox("agent") as unknown as AnySandbox),
    ).resolves.toContain("Cloud network is set to No internet");
    // An unreachable site says nothing about whether the login still works.
    expect(mutation).not.toHaveBeenCalled();
    expect(E2BSandbox.create).not.toHaveBeenCalled();
    await owner.cleanup();
  });

  it.each(["blocked", "rejected"])(
    "does not list a %s sign-in alias on retry",
    async (failure) => {
      let open = false;
      const isolated = makeFakeSandbox("sbx_signin", async () => {
        if (!open && failure === "rejected")
          throw new Error("open unavailable");
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: open, blocked: !open }),
        };
      });
      const owner = isolatedOwner(isolated);
      const login = "https://app.example.test/login";
      await expect(owner.startProtectedSignIn(login)).rejects.toThrow();
      expect(owner.listProtectedSessions()).toEqual([]);
      open = true;
      const { sessionName } = await owner.startProtectedSignIn(login);
      expect(owner.listProtectedSessions()).toEqual([
        { sessionName, allowedOrigins: ["https://app.example.test"] },
      ]);
      await owner.cleanup();
    },
  );

  it("keeps an alias available for retry until close succeeds", async () => {
    let close = false;
    const isolated = makeFakeSandbox("sbx_close", async (command) => {
      if (command.includes("' 'close-login' '") && !close)
        throw new Error("close unavailable");
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }) };
    });
    const owner = isolatedOwner(isolated);
    const { sessionName } = await owner.startProtectedSignIn(
      "https://app.example.test/login",
    );
    await expect(owner.closeSession(isolated, sessionName)).rejects.toThrow(
      "close unavailable",
    );
    expect(owner.listProtectedSessions()).toEqual([
      { sessionName, allowedOrigins: ["https://app.example.test"] },
    ]);
    close = true;
    await owner.closeSession(isolated, sessionName);
    expect(owner.listProtectedSessions()).toEqual([]);
    await owner.cleanup();
  });

  it("uses the same origin policy on load and check, separating a blocked redirect from a failed check", async () => {
    const observed: Array<string | undefined> = [];
    let unavailable = false;
    const isolated = makeFakeSandbox(
      "sbx_restored",
      async (command, options) => {
        observed.push(options?.envs?.HACKERAI_BROWSER_ALLOWED_ORIGINS);
        if (command.includes("' 'check-login' '")) {
          if (unavailable) throw new Error("offline");
          return {
            exitCode: 0,
            stdout: JSON.stringify({ blocked: true, url: null, marker: false }),
          };
        }
        return { exitCode: 0, stdout: "" };
      },
    );
    const owner = isolatedOwner(isolated, {
      origins: ["https://scope.example.test"],
    });
    const target = "https://app.example.test/account";
    await owner.loadSessionState(isolated, "saved-test", STATE, [
      "https://app.example.test",
    ]);
    await expect(
      owner.checkSession(isolated, "saved-test", target),
    ).resolves.toEqual({ url: null, marker: false, blocked: true });
    const policy = JSON.stringify([
      "https://app.example.test",
      "https://scope.example.test",
    ]);
    expect(observed).toEqual([policy, policy]);
    await expect(
      owner.checkSession(
        isolated,
        "saved-test",
        "https://outside.example.test",
      ),
    ).resolves.toMatchObject({ blocked: true });
    expect(observed).toHaveLength(2);
    unavailable = true;
    await expect(
      owner.checkSession(isolated, "saved-test", target),
    ).resolves.toEqual({ url: null, marker: null });
    await owner.cleanup();
  });

  it("does not restore a saved session without an origin policy", async () => {
    const isolated = makeFakeSandbox("sbx_empty_policy");
    const owner = isolatedOwner(isolated);
    await expect(
      owner.loadSessionState(isolated, "saved-test", STATE, []),
    ).rejects.toThrow(SavedLoginStateError);
    expect(owner.listProtectedSessions()).toEqual([]);
    await owner.cleanup();
  });

  it("keeps viewer ownership until close, then reuses the VM with a fresh registration", async () => {
    let replacedOutsideRun = false;
    const isolated = makeFakeSandbox("sbx_registered", async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true }),
    }));
    const ordinary = makeFakeSandbox("sbx_ordinary");
    const viewers: Array<{
      sessionId: string;
      sandboxId: string;
      replacingSessionId?: string;
    }> = [];
    jest.mocked(getConvexClient).mockReturnValue({
      query: jest.fn(async (ref: unknown, args: { sessionId: string }) => {
        if (
          getFunctionName(ref as never) ===
          "browserHandoffs:getExitNotesForBackend"
        )
          return args.sessionId === viewers[0].sessionId
            ? [{ id: "n1", text: "First takeover" }]
            : [];
        return !replacedOutsideRun &&
          args.sessionId === viewers.at(-1)?.sessionId
          ? { runActive: true, state: "agent", updatedAt: 1 }
          : null;
      }),
      mutation: jest.fn(
        async (ref: unknown, args: (typeof viewers)[number]) => {
          if (
            getFunctionName(ref as never) ===
            "browserHandoffs:registerForBackend"
          )
            viewers.push(args);
          return true;
        },
      ),
    } as never);
    const owner = isolatedOwner(isolated, { handoff: true });
    const login = "https://app.example.test/login";
    const first = await owner.startProtectedSignIn(login);
    await owner.closeSession(ordinary, first.sessionName);
    await owner.prepare(ordinary);
    expect(owner.hasIsolatedSession()).toBe(false);
    await owner.startProtectedSignIn(login);
    await owner.prepareIsolated();
    expect(viewers.map((v) => v.sandboxId)).toEqual([
      "sbx_registered",
      "sbx_ordinary",
      "sbx_registered",
    ]);
    expect(new Set(viewers.map((v) => v.sessionId)).size).toBe(3);
    expect(viewers[1].replacingSessionId).toBe(viewers[0].sessionId);
    expect(viewers[2].replacingSessionId).toBe(viewers[1].sessionId);
    await expect(owner.waitForAgentControl()).resolves.toBe(false);
    await expect(owner.getExitNotes()).resolves.toEqual([
      { id: "n1", text: "First takeover" },
    ]);
    replacedOutsideRun = true;
    await expect(owner.prepareIsolated().then(() => undefined)).rejects.toThrow(
      /ownership/,
    );
    expect(viewers).toHaveLength(3);
    await owner.cleanup();
  });

  it.each(["active", "registering", "missing"])(
    "checks ownership after a retired viewer returns null (replacement %s)",
    async (replacement) => {
      jest.useFakeTimers();
      const readStarted = Promise.withResolvers<void>();
      const oldRead = Promise.withResolvers<null>();
      const transferStarted = Promise.withResolvers<void>();
      const registration = Promise.withResolvers<boolean>();
      const registered: string[] = [];
      const reads: string[] = [];
      const lost = jest.fn();
      jest.mocked(getConvexClient).mockReturnValue({
        query: jest.fn(
          async (_ref: unknown, { sessionId }: { sessionId: string }) => {
            reads.push(sessionId);
            if (sessionId === registered[0]) {
              readStarted.resolve();
              return oldRead.promise;
            }
            return { runActive: true, state: "agent", updatedAt: 2 };
          },
        ),
        mutation: jest.fn(
          async (ref: unknown, { sessionId }: { sessionId: string }) => {
            if (
              getFunctionName(ref as never) ===
              "browserHandoffs:registerForBackend"
            ) {
              registered.push(sessionId);
              if (registered.length === 2) {
                transferStarted.resolve();
                return registration.promise;
              }
            }
            return true;
          },
        ),
      } as never);
      const manager = new IsolatedBrowserSandboxManager({
        userId: scope.userId,
        createSandbox: async () => makeFakeSandbox("sbx_new_viewer"),
      });
      const owner = maskingOwner(scope, lost, undefined, manager);
      await owner.prepare(makeFakeSandbox("sbx_old_viewer"));
      const poll = owner.waitForAgentControl().catch((error: unknown) => error);
      await readStarted.promise;
      if (replacement === "missing") {
        oldRead.resolve(null);
        expect(await poll).toEqual(
          new Error("Browser session ownership has ended."),
        );
        expect(lost).toHaveBeenCalledTimes(1);
      } else {
        const transfer = owner.prepareIsolated();
        await transferStarted.promise;
        // The backend can retire the old row before the new registration
        // response reaches the worker.
        if (replacement === "registering") {
          oldRead.resolve(null);
          await jest.advanceTimersByTimeAsync(0);
        }
        registration.resolve(true);
        await transfer;
        if (replacement === "active") oldRead.resolve(null);
        expect(await poll).toBe(false);
        expect(lost).not.toHaveBeenCalled();
      }
      expect(reads).toEqual(registered);
      await owner.cleanup();
    },
  );

  it.each(["waiting", "rejected", "human", "inactive"])(
    "uses the protected handoff status before reporting takeover (%s)",
    async (outcome) => {
      jest.useFakeTimers();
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
      let isolatedState = "agent";
      let sawHold = false;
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
            if (isolatedState !== "agent") sawHold = true;
            return {
              runActive: outcome !== "inactive",
              state: isolatedState,
              updatedAt: 2,
              isolatedBrowser: true,
            };
          }
          return null;
        }),
        mutation: jest.fn(
          async (ref: unknown, args: Record<string, unknown>) => {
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
              if (outcome === "waiting" || outcome === "human")
                isolatedState = outcome;
              return outcome === "waiting";
            }
            return true;
          },
        ),
      } as never);

      const manager = new IsolatedBrowserSandboxManager({
        userId: scope.userId,
        createSandbox: async () => isolatedSandbox,
      });
      const owner = maskingOwner(scope, undefined, undefined, manager);
      await owner.prepare(agentSandbox as unknown as AnySandbox, "internal");

      const waiting = owner.waitForAgentControl();
      if (outcome === "rejected" || outcome === "inactive") {
        await expect(waiting).rejects.toThrow(/handoff|ownership/i);
        await owner.cleanup();
        return;
      }
      await jest.advanceTimersByTimeAsync(0);
      expect(sawHold).toBe(true);
      expect(await Promise.race([waiting, Promise.resolve("pending")])).toBe(
        "pending",
      );
      isolatedState = "agent";
      await jest.advanceTimersByTimeAsync(1000);
      await expect(waiting).resolves.toBe(true);
      expect(isoSid).toMatch(/^[a-f0-9]{32}$/);
      expect(waitRequests).toHaveLength(1);
      expect(waitRequests[0]?.sessionId).toBe(isoSid);
      expect(owner.hasIsolatedSession()).toBe(true);

      await owner.cleanup();
      expect(isolatedSandbox.kill).toHaveBeenCalledTimes(1);
    },
  );

  it("enforces connectBrowserSandbox parity and blocks cross-type sandbox mismatches", async () => {
    jest.replaceProperty(process, "env", {
      ...process.env,
      E2B_TEMPLATE: "terminal-agent-sandbox",
    });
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

  it.each(["declined", "rejected"])(
    "shares one %s registration per isolated preparation burst",
    async (failure) => {
      const mutation = jest.fn(async () => {
        if (failure === "rejected") throw new Error("offline");
        return false;
      });
      jest.mocked(getConvexClient).mockReturnValue({ mutation } as never);
      const owner = isolatedOwner(makeFakeSandbox("isolated"), {
        handoff: true,
      });
      const burst = () =>
        Promise.allSettled(
          Array.from({ length: 5 }, () => owner.prepareIsolated()),
        );
      for (const n of [1, 2]) {
        expect((await burst()).map((r) => r.status)).toEqual(
          Array(5).fill("rejected"),
        );
        expect(mutation).toHaveBeenCalledTimes(n);
      }
      mutation.mockResolvedValueOnce(true);
      expect((await burst()).every((r) => r.status === "fulfilled")).toBe(true);
      expect(mutation).toHaveBeenCalledTimes(3);
      await owner.cleanup();
    },
  );

  it("does not extend the lease on failed protected recovery", async () => {
    let now = 0;
    const vm = makeFakeSandbox("lease", async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: false, blocked: true }),
    }));
    const manager = new IsolatedBrowserSandboxManager({
      userId: "owner",
      nowPerf: () => now,
      createSandbox: async () => vm,
    });
    const owner = maskingOwner(undefined, undefined, undefined, manager);
    await owner.loadSessionState(vm, "saved-test", STATE, [
      "https://app.example.test",
    ]);
    vm.setTimeout.mockClear();
    for (const minute of [6, 12, 14]) {
      now = minute * 60_000;
      await expect(
        owner.executeProtectedAction("saved-test", { action: "snapshot" }),
      ).resolves.toMatchObject({ blocked: true });
    }
    now = 16 * 60_000;
    expect(manager.active).toBe(false);
    expect(vm.setTimeout).not.toHaveBeenCalled();
    await owner.cleanup();
  });

  it("throttles held viewer lease renewals across control polls", async () => {
    jest.useFakeTimers();
    let held = true;
    const vm = makeFakeSandbox("held");
    jest.mocked(getConvexClient).mockReturnValue({
      query: async () => ({
        runActive: true,
        state: held ? "human" : "agent",
        updatedAt: 1,
      }),
      mutation: async () => true,
    } as never);
    const owner = isolatedOwner(vm, { handoff: true });
    await owner.prepareIsolated();
    vm.setTimeout.mockClear();
    const renewalTimes: number[] = [];
    const start = Date.now();
    vm.setTimeout.mockImplementation(async () => {
      renewalTimes.push(Date.now() - start);
    });
    const waiting = owner.waitForAgentControl();
    const interval = HANDOFF_KEEPALIVE_INTERVAL_MS;
    await jest.advanceTimersByTimeAsync(3 * interval);
    held = false;
    await jest.advanceTimersByTimeAsync(1000);
    expect(await waiting).toBe(true);
    expect(renewalTimes).toEqual([0, interval, 2 * interval, 3 * interval]);
    await owner.cleanup();
  });

  it("refuses a concurrent stale click while reloading a saved snapshot", async () => {
    let now = 0;
    const vm = makeFakeSandbox("fresh", async () => ({
      exitCode: 0,
      stdout: '{"ok":true}',
    }));
    const owner = maskingOwner(
      undefined,
      undefined,
      undefined,
      new IsolatedBrowserSandboxManager({
        userId: "owner",
        nowPerf: () => now,
        createSandbox: async () => vm,
      }),
    );
    const load = () =>
      owner.loadSessionState(vm, "saved-test", STATE, [
        "https://app.example.test",
      ]);
    await load();
    now = 16 * 60_000;
    const ready = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    const shot = owner.executeProtectedAction(
      "saved-test",
      { action: "snapshot" },
      undefined,
      async () => {
        await load();
        ready.resolve();
        await finish.promise;
        return "Reloaded saved-test";
      },
    );
    await ready.promise;
    const click = owner.executeProtectedAction("saved-test", {
      action: "click",
      target: "@e1",
    });
    const rejected = expect(click).rejects.toThrow(/snapshot|reload/i);
    finish.resolve();
    await Promise.all([shot, rejected]);
    expect(
      vm.commands.run.mock.calls.filter(([cmd]) =>
        cmd.includes("' 'broker-action' '"),
      ),
    ).toHaveLength(1);
    await owner.cleanup();
  });

  it("reports the loader result when the saved login is blocked after expiry", async () => {
    let now = 0;
    const vm = makeFakeSandbox("stale");
    const owner = maskingOwner(
      undefined,
      undefined,
      undefined,
      new IsolatedBrowserSandboxManager({
        userId: "owner",
        nowPerf: () => now,
        createSandbox: async () => vm,
      }),
    );
    await owner.loadSessionState(vm, "saved-test", STATE, [
      "https://app.example.test",
    ]);
    now = 16 * 60_000;
    const reload = jest.fn(async () => "The policy blocked the login check.");
    await expect(
      owner.executeProtectedAction(
        "saved-test",
        { action: "snapshot" },
        undefined,
        reload,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/policy blocked/),
    });
    expect(reload).toHaveBeenCalledWith(new Set(["saved-test"]));
    await owner.cleanup();
  });

  it("releases the viewer and reloads a saved session after 16 idle minutes", async () => {
    let now = 0;
    const created: FakeSandbox[] = [],
      registered: string[] = [],
      closed: string[] = [];
    jest.mocked(getConvexClient).mockReturnValue({
      query: async () => ({ runActive: true, state: "agent", updatedAt: 1 }),
      mutation: async (ref: never, args: { sessionId: string }) => {
        const name = getFunctionName(ref);
        if (name.endsWith(":registerForBackend"))
          registered.push(args.sessionId);
        if (name.endsWith(":closeForBackend")) closed.push(args.sessionId);
        return true;
      },
    } as never);
    const manager = new IsolatedBrowserSandboxManager({
      userId: scope.userId,
      nowPerf: () => now,
      nowWall: () => now,
      createSandbox: async () => {
        const vm = makeFakeSandbox("browser-" + created.length, async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, output: "fresh snapshot" }),
        }));
        created.push(vm);
        return vm;
      },
    });
    const owner = maskingOwner(scope, undefined, undefined, manager);
    const load = () =>
      owner.loadSessionState(created[0], "saved-test", STATE, [
        "https://app.example.test",
      ]);
    const reload = jest.fn(load);
    await load();
    expect(owner.hasIsolatedSession()).toBe(true);
    expect(owner.listProtectedSessions()).toHaveLength(1);
    now = 16 * 60_000;
    expect(owner.listProtectedSessions()).toEqual([]);
    expect(owner.hasIsolatedSession()).toBe(false);
    await expect(owner.waitForAgentControl()).resolves.toBe(false);
    expect(closed).toEqual([registered[0]]);
    expect(manager.getUsage().runtimeMs).toBe(15 * 60_000);
    await owner.prepare(makeFakeSandbox("workspace"));
    expect(registered).toHaveLength(2);
    expect(owner.hasIsolatedSession()).toBe(false);
    const tool = createProtectedBrowser(owner, undefined, reload);
    const execute = tool.execute as (
      input: unknown,
      opts: { toolCallId: string; messages: [] },
    ) => Promise<unknown>;
    const options = { toolCallId: "shot", messages: [] as [] };
    await expect(
      execute(
        { action: "click", session: "saved-test", target: "@e1" },
        options,
      ),
    ).rejects.toThrow(/snapshot/i);
    await expect(
      execute({ action: "snapshot", session: "saved-test" }, options),
    ).resolves.toMatchObject({ ok: true, output: "fresh snapshot" });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(2);
    expect(
      created[1].commands.run.mock.calls.some(([cmd]) =>
        cmd.includes("' 'load-login' '"),
      ),
    ).toBe(true);
    expect(new Set(registered).size).toBe(3);
    expect(owner.hasIsolatedSession()).toBe(true);
    await owner.cleanup();
    expect(created.map((vm) => vm.kill.mock.calls.length)).toEqual([1, 1]);
  });

  describe("a saved login that expires during the run", () => {
    const ORIGIN = "https://app.example.test";
    const PAGE = "Sign in to continue. Forgot password?";
    const signedOutPage = { ok: true, url: ORIGIN + "/login", output: PAGE };
    const onTarget = { url: ORIGIN + "/account", marker: null };

    /** The worker's own runtime and tool; only the VM and backend are fake. */
    async function signedIn(row: { marker?: string; storage?: boolean } = {}) {
      process.env.SAVED_LOGIN_KEYS = JSON.stringify({
        active: "k1",
        keys: { k1: "07".repeat(32) },
      });
      let reply: object = { ok: true, url: ORIGIN + "/account", output: "Hi" };
      const payloads: Record<string, unknown>[] = [];
      const vm = makeFakeSandbox("saved-vm", async (command, options) => {
        if (command.includes("' 'check-login' '"))
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ...onTarget,
              marker: row.marker ? true : null,
            }),
          };
        if (!command.includes("' 'broker-action' '"))
          return { exitCode: 0, stdout: "" };
        payloads.push(
          JSON.parse(options!.envs!.HACKERAI_BROWSER_BROKER_ACTION),
        );
        return { exitCode: 0, stdout: JSON.stringify(reply) };
      });
      const owner = isolatedOwner(vm);
      const statuses: unknown[] = [];
      const state = {
        ...STATE,
        origins: row.storage
          ? [
              {
                origin: ORIGIN,
                localStorage: [{ name: "token", value: VALUE }],
                sessionStorage: [],
              },
            ]
          : [],
      };
      const run = new SavedLoginRun<AnySandbox>(
        { userId: "user_1", serviceKey: "key", savedLoginIds: ["a"] },
        () =>
          ({
            query: async () => ({
              _id: "a",
              user_id: "user_1",
              scope: "personal",
              name: "admin",
              account_role: "admin",
              origins: [ORIGIN],
              check_path: "/account",
              ...(row.marker && { identity_marker: row.marker }),
              status: "unknown",
              updated_at: 777,
              envelope: encryptSavedLogin(
                { userId: "user_1", name: "admin", origins: [ORIGIN] },
                JSON.stringify(state),
              ),
            }),
            mutation: async (_ref: never, args: unknown) => {
              statuses.push(args);
              return null;
            },
          }) as never,
      );
      await run.load(owner, vm);
      const tool = createProtectedBrowser(owner);
      jest.mocked(phLogger.event).mockClear();
      return {
        owner,
        vm,
        payloads,
        statuses,
        answer: (value: object) => (reply = value),
        act: (input: object) =>
          (tool.execute as (input: object, options: object) => Promise<any>)(
            input,
            { toolCallId: "t", messages: [] },
          ),
        closes: () =>
          vm.commands.run.mock.calls.filter(([command]) =>
            command.includes("' 'close-login' '"),
          ).length,
      };
    }
    const reload = { action: "reload", session: "saved-admin" };

    it.each([
      [
        "its check page now redirects to sign in",
        {},
        {
          ...signedOutPage,
          signIn: { check: { url: ORIGIN + "/login", marker: null } },
        },
      ],
      [
        "its check page no longer shows the account",
        { marker: "Signed in" },
        { ...signedOutPage, signIn: { check: { ...onTarget, marker: false } } },
      ],
      [
        "its check page now leaves for a sign-in service",
        {},
        {
          ok: false,
          blocked: true,
          blockedOrigin: "https://id.example.net",
          signIn: { check: { blocked: true, url: null, marker: false } },
        },
      ],
      [
        "the last good page now redirects to sign in",
        {},
        { ...signedOutPage, signIn: { check: onTarget, previous: true } },
      ],
      [
        "the site removed every sign-in cookie",
        {},
        { ...signedOutPage, signIn: { check: onTarget, cookiesGone: true } },
      ],
    ])("stops the Agent when %s", async (_case, row, reply) => {
      const s = await signedIn(row);
      s.answer(reply);
      const result = await s.act(reload);
      expect(result).toEqual({
        ok: false,
        session: "saved-admin",
        loginExpired: true,
        error: expect.stringMatching(
          /ask the user to sign in again.*never report.*finding/is,
        ),
      });
      expect(s.statuses.at(-1)).toMatchObject({
        savedLoginId: "a",
        status: "logged_out",
        expectedUpdatedAt: 777,
      });
      expect(s.statuses).toHaveLength(2);
      expect(jest.mocked(phLogger.event).mock.calls).toEqual([
        ["saved_login_expired", { userId: "user_1" }],
      ]);
      expect(s.closes()).toBe(1);
      expect(s.owner.listProtectedSessions()).toEqual([]);
      // Nothing reaches the browser through the ended session again.
      const commands = s.vm.commands.run.mock.calls.length;
      await expect(
        s.act({ action: "snapshot", session: "saved-admin" }),
      ).resolves.toEqual(result);
      expect(s.vm.commands.run.mock.calls).toHaveLength(commands);
      await s.owner.cleanup();
    });

    it("ends it once when two actions notice together, even if it cannot be closed", async () => {
      const s = await signedIn();
      s.answer({
        ...signedOutPage,
        signIn: { check: onTarget, previous: true },
      });
      const run = s.vm.commands.run.getMockImplementation()!;
      s.vm.commands.run.mockImplementation(async (command, options) => {
        if (command.includes("' 'close-login' '")) throw new Error("gone");
        return run(command, options);
      });
      const results = await Promise.all([s.act(reload), s.act(reload)]);
      for (const result of results)
        expect(result).toMatchObject({ ok: false, loginExpired: true });
      expect(JSON.stringify(results)).not.toContain(PAGE);
      expect(s.statuses).toHaveLength(2);
      expect(s.owner.listProtectedSessions()).toEqual([]);
      await s.owner.cleanup();
    });

    it("withholds page content if another action expires the login during lease renewal", async () => {
      const s = await signedIn();
      let releaseRenew!: () => void;
      const renewStarted = new Promise<void>((resolve) => {
        jest
          .spyOn(
            (
              s.owner as unknown as {
                isolatedBrowser: { renewLease: () => Promise<void> };
              }
            ).isolatedBrowser,
            "renewLease",
          )
          .mockImplementationOnce(
            () =>
              new Promise<void>((done) => {
                resolve();
                releaseRenew = done;
              }),
          );
      });
      s.answer({ ...signedOutPage, signIn: { check: onTarget } });
      const snapshotPending = s.act({
        action: "snapshot",
        session: "saved-admin",
      });
      await renewStarted;
      s.answer({
        ...signedOutPage,
        signIn: { check: onTarget, previous: true },
      });
      const expiryResult = await s.act(reload);
      expect(expiryResult).toMatchObject({ ok: false, loginExpired: true });
      releaseRenew();
      const snapshotResult = await snapshotPending;
      expect(snapshotResult).toMatchObject({ ok: false, loginExpired: true });
      expect(JSON.stringify(snapshotResult)).not.toContain(PAGE);
      await s.owner.cleanup();
    });

    it.each([
      ["a page refuses the account", {}, undefined],
      [
        "its marker still shows",
        { marker: "Signed in" },
        { check: { ...onTarget, marker: true }, cookiesGone: true },
      ],
    ])("keeps the login when %s", async (_case, row, signIn) => {
      const s = await signedIn(row);
      s.answer({ ok: true, url: ORIGIN + "/admin", output: "403", signIn });
      await expect(
        s.act({
          action: "open",
          session: "saved-admin",
          url: ORIGIN + "/admin",
        }),
      ).resolves.toEqual({
        ok: true,
        session: "saved-admin",
        url: ORIGIN + "/admin",
        output: "403",
      });
      expect(s.statuses).toHaveLength(1);
      expect(s.closes()).toBe(0);
      expect(s.owner.listProtectedSessions()).toHaveLength(1);
      await s.owner.cleanup();
    });

    it.each([
      ["the check page is public", {}, { check: onTarget }],
      [
        "it can also sign in from storage",
        { storage: true },
        { check: onTarget, cookiesGone: true },
      ],
      [
        "the check failed",
        {},
        { check: { url: null, marker: null }, cookiesGone: true },
      ],
      [
        "the check page returned 429 rate limit",
        { marker: "Signed in" },
        {
          check: { ...onTarget, marker: false, status: 429 },
          cookiesGone: true,
        },
      ],
      [
        "the check page returned 503 overload",
        { marker: "Signed in" },
        {
          check: { ...onTarget, marker: false, status: 503 },
          previous: true,
        },
      ],
      [
        "the check page returned a 403 block page",
        { marker: "Signed in" },
        {
          check: { url: ORIGIN + "/waf", marker: false, status: 403 },
          cookiesGone: true,
        },
      ],
    ])("only warns when %s", async (_case, row, signIn) => {
      const s = await signedIn(row);
      s.answer({ ...signedOutPage, signIn });
      await expect(s.act(reload)).resolves.toEqual({
        ...signedOutPage,
        session: "saved-admin",
        notice: expect.stringMatching(/never report.*signed-out page/is),
      });
      expect(s.statuses).toHaveLength(1);
      expect(s.closes()).toBe(0);
      await s.owner.cleanup();
    });

    it("watches only loaded logins, never the page where the user signs in", async () => {
      const s = await signedIn({ marker: "Signed in" });
      await s.act(reload);
      s.answer(signedOutPage);
      const started = await s.act({
        action: "start_sign_in",
        url: ORIGIN + "/login",
      });
      await expect(
        s.act({ action: "snapshot", session: started.sessionName }),
      ).resolves.toEqual({ ...signedOutPage, session: "sign-in" });
      expect(s.payloads.map((payload) => payload.login)).toEqual([
        { url: ORIGIN + "/account", marker: "Signed in", cookies: ["sid"] },
        undefined,
        undefined,
      ]);
      await s.owner.cleanup();
    });
  });

  it("does not offer page images in protected sessions", () => {
    const tool = createProtectedBrowser(
      isolatedOwner(makeFakeSandbox("no-image")),
    );
    const accepts = (action: string) =>
      (
        tool.inputSchema as {
          safeParse: (input: unknown) => { success: boolean };
        }
      ).safeParse({ action, session: "sign-in" }).success;
    expect(accepts("get_text")).toBe(true);
    expect(accepts("snapshot")).toBe(true);
    expect(accepts("screenshot")).toBe(false);
    expect(tool.description).not.toMatch(/screenshot/i);
  });

  it("keeps an image saved in an older chat out of the model history", async () => {
    const tool = createProtectedBrowser(
      isolatedOwner(makeFakeSandbox("old-image")),
    );
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=";
    const history = await convertToModelMessages(
      [
        {
          id: "response",
          role: "assistant",
          parts: [
            {
              type: "tool-protected_browser",
              state: "output-available",
              toolCallId: "shot",
              input: { action: "screenshot", session: "sign-in" },
              output: { ok: true, session: "sign-in", imageBase64: png },
            },
          ],
        },
      ],
      { tools: { protected_browser: tool } },
    );
    expect(history[1]).toMatchObject({
      role: "tool",
      content: [
        { output: { type: "json", value: { ok: true, session: "sign-in" } } },
      ],
    });
    expect(JSON.stringify(history)).not.toContain(png);
  });

  function protectedRun(
    runId: string,
    manager?: IsolatedBrowserSandboxManager,
  ) {
    const redactor = new SavedLoginRedactor();
    const savedLogins = {
      redactor,
      saveFromHandoff: jest.fn(async () => "settled" as const),
      load: jest.fn(async () => undefined),
    };
    const writer = { write: jest.fn() } as never;

    jest.mocked(getConvexClient).mockReturnValue({
      query: jest.fn(async () => ({
        runActive: true,
        state: "agent",
        updatedAt: 1,
      })),
      mutation: jest.fn(async () => true),
    } as never);
    return createTools(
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
      runId,
      undefined,
      {
        savedLogins,
        isolatedBrowserSandbox: manager,
        triggerRegion: "us-east-1",
      },
    );
  }

  async function openBrowser(run: ReturnType<typeof protectedRun>) {
    await (
      run.tools.protected_browser.execute as (
        i: unknown,
        o: { toolCallId: string; messages: unknown[] },
      ) => Promise<unknown>
    )(
      { action: "start_sign_in", url: "https://app.example.test/login" },
      { toolCallId: "pb1", messages: [] },
    );
  }

  it("shares an in-flight lookup and permits a fresh lookup after failure", async () => {
    const resolveBuild = createRunTemplateResolver();
    const failure = new Error("tag lookup failed");
    const lookup = jest
      .mocked(Template.getTags)
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce([
        { tag: "stable", buildId: "recovered", createdAt: new Date(0) },
      ]);
    const workspace = resolveBuild("browser:stable");
    const browser = resolveBuild("browser:stable");
    await expect(Promise.allSettled([workspace, browser])).resolves.toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    expect(lookup).toHaveBeenCalledTimes(1);
    await expect(resolveBuild("browser:stable")).resolves.toMatchObject({
      template: "browser:recovered",
    });
    await expect(
      resolveBuild("browser:stable", { domain: "other.example.test" }),
    ).rejects.toThrow("template or region changed");
    await expect(resolveBuild("other:stable")).rejects.toThrow(
      "template or region changed",
    );
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each(["workspace", "browser"])(
    "pins both creations to the same build when the tag moves after the %s starts",
    async (first) => {
      jest.replaceProperty(process, "env", {
        NODE_ENV: "test",
        E2B_TEMPLATE: "browser:stable",
      });
      const buildA = "11111111-1111-4111-8111-111111111111";
      const buildB = "22222222-2222-4222-8222-222222222222";
      let stable = buildA;
      jest.mocked(Template.getTags).mockImplementation(async () => [
        { tag: "stable", buildId: stable, createdAt: new Date(0) },
        { tag: "v13", buildId: buildA, createdAt: new Date(0) },
      ]);
      const create = jest.mocked(E2BSandbox.create);
      const workspace = makeFakeSandbox("workspace");
      const browser = makeFakeSandbox("browser", async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true }),
      }));
      create
        .mockResolvedValueOnce(first === "workspace" ? workspace : browser)
        .mockResolvedValueOnce(first === "workspace" ? browser : workspace);
      const run = protectedRun("first");
      try {
        expect(Template.getTags).not.toHaveBeenCalled();
        if (first === "workspace") await run.ensureSandbox();
        else await openBrowser(run);
        stable = buildB;
        if (first === "workspace") await openBrowser(run);
        else await run.ensureSandbox();

        expect(create.mock.calls.map(([image]) => image)).toEqual([
          `browser:${buildA}`,
          `browser:${buildA}`,
        ]);
        expect(Template.getTags).toHaveBeenCalledTimes(1);
        expect(create).toHaveBeenCalledWith(
          `browser:${buildA}`,
          expect.objectContaining({
            metadata: expect.objectContaining({
              userID: "user_1",
              sandboxVersion: "v13",
            }),
          }),
        );
        expect(create).toHaveBeenCalledWith(
          `browser:${buildA}`,
          expect.objectContaining({
            metadata: expect.objectContaining({
              purpose: ISOLATED_BROWSER_SANDBOX_PURPOSE,
            }),
          }),
        );
      } finally {
        await run.cleanupBrowserSessions();
      }

      // A new run must resolve the updated tag even for the same owner.
      create.mockResolvedValueOnce(makeFakeSandbox("next-workspace"));
      await protectedRun("next").ensureSandbox();
      expect(create).toHaveBeenLastCalledWith(
        `browser:${buildB}`,
        expect.objectContaining({
          metadata: expect.objectContaining({ sandboxVersion: "v12" }),
        }),
      );
    },
  );

  describe("values a site changes during the run", () => {
    const COOKIE = "synthetic-rotated-cookie-4d7e";
    const NESTED = "synthetic-rotated-nested-83bc";
    const page = `cookie ${COOKIE}, token ${NESTED}`;
    const url = "https://app.example.test/login";
    const state = {
      cookies: [{ name: "refresh", value: COOKIE, httpOnly: true }],
      origins: [
        {
          origin: "https://app.example.test",
          localStorage: [
            {
              name: "auth",
              value: JSON.stringify({ user: { token: NESTED } }),
            },
          ],
          sessionStorage: [],
        },
      ],
    };
    const EMPTY = { cookies: [], origins: [] };

    /** A full run whose site answers each action with the next result. */
    async function siteRun(results: Array<object | string>) {
      const vm = makeFakeSandbox("sbx_rotation", async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, url, output: "" }),
      }));
      const run = protectedRun(
        "run_rotation",
        new IsolatedBrowserSandboxManager({
          userId: scope.userId,
          createSandbox: async () => vm,
        }),
      );
      await openBrowser(run);
      for (const result of results)
        vm.commands.run.mockImplementationOnce(async () => ({
          exitCode: 0,
          stdout: typeof result === "string" ? result : JSON.stringify(result),
        }));
      const act = (action: string) =>
        (
          run.tools.protected_browser.execute as (
            input: unknown,
            options: { toolCallId: string; messages: unknown[] },
          ) => Promise<unknown>
        )(
          { action, session: "sign-in", target: "@e1" },
          { toolCallId: action, messages: [] },
        );
      return { run, act };
    }

    it("are masked in the action that shows them and in later ones", async () => {
      const { run, act } = await siteRun([
        { ok: true, url: `${url}/${COOKIE}`, output: page, state },
        { ok: true, url, output: page, state: EMPTY },
        { ok: false, error: `Failed at ${NESTED}` },
      ]);
      const hidden = "cookie [saved login value], token [saved login value]";
      // Exact results: the state itself never leaves the worker.
      expect(await act("click")).toEqual({
        ok: true,
        session: "sign-in",
        url: `${url}/[saved login value]`,
        output: hidden,
      });
      expect(await act("get_text")).toEqual({
        ok: true,
        session: "sign-in",
        url,
        output: hidden,
      });
      expect(await act("get_text")).toEqual({
        ok: false,
        session: "sign-in",
        error: "Failed at [saved login value]",
      });
      await run.cleanupBrowserSessions();
    });

    it.each([
      ["no state", { ok: true, url, output: page }],
      ["an empty state", { ok: true, url, output: page, state: null }],
      ["a partial state", { ok: true, output: page, state: { cookies: [] } }],
    ])("withhold the page when the broker sends %s", async (_name, result) => {
      const { run, act } = await siteRun([result]);
      expect(await act("get_text")).toEqual({
        ok: false,
        session: "sign-in",
        error: expect.stringMatching(/could not be checked/),
      });
      await run.cleanupBrowserSessions();
    });

    it("never leave with a failed or unreadable result", async () => {
      const { run, act } = await siteRun([
        { ok: false, error: "Element not found.", state },
        { ok: false, blocked: true, blockedOrigin: null, state },
        `${COOKIE} ${NESTED}`,
      ]);
      expect(await act("click")).toEqual({
        ok: false,
        session: "sign-in",
        error: "Element not found.",
      });
      const blocked = await act("click");
      expect(blocked).toMatchObject({ ok: false, blocked: true });
      expect(blocked).not.toHaveProperty("state");
      const thrown = await act("click").catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(Error);
      expect(String((thrown as Error).stack)).not.toContain("synthetic");
      await run.cleanupBrowserSessions();
    });

    it("stop the session before they can exhaust the worker's memory", async () => {
      const results = Array.from({ length: 8 }, (_, index) => ({
        ok: true,
        url,
        output: "page",
        state: {
          cookies: [],
          origins: [
            {
              origin: "https://app.example.test",
              localStorage: [
                {
                  name: "session_token",
                  value: index + "z".repeat(3 * 1024 * 1024),
                },
              ],
              sessionStorage: [],
            },
          ],
        },
      }));
      const { run, act } = await siteRun(results);
      const seen: unknown[] = [];
      for (let index = 0; index < results.length; index++)
        seen.push(((await act("get_text")) as { ok: boolean }).ok);
      expect(seen).toEqual([true, true, true, true, true, false, false, false]);
      await run.cleanupBrowserSessions();
    });

    it("keeps normal app data and field names readable while masking rotated secrets", async () => {
      const randomSecret = "Zt4Kq9Lm2Np7Rs1Vx8Wb3Yc6Hd0Jf5Gk2Mn9Pq4";
      const normalState = {
        cookies: [
          { name: "session_id", value: COOKIE, httpOnly: true },
          { name: "theme", value: "dark", httpOnly: false },
        ],
        origins: [
          {
            origin: "https://app.example.test",
            localStorage: [
              {
                name: "invoices",
                value: JSON.stringify([
                  {
                    invoiceId: "INV-2026-0042",
                    customer: "Alice Smith",
                    status: "paid",
                    result: "success",
                  },
                ]),
              },
              {
                name: "auth",
                value: JSON.stringify({
                  token: NESTED,
                  token_type: "Bearer",
                  status: "success",
                }),
              },
              { name: "opaque_value", value: randomSecret },
            ],
            sessionStorage: [],
          },
        ],
      };
      const pageText =
        `Invoice INV-2026-0042 for Alice Smith is paid (success, dark, Bearer). ` +
        `Secrets: ${COOKIE} ${NESTED} ${randomSecret}`;
      const { run, act } = await siteRun([
        { ok: true, url, output: pageText, state: normalState },
      ]);
      expect(await act("get_text")).toEqual({
        ok: true,
        session: "sign-in",
        url,
        output:
          "Invoice INV-2026-0042 for Alice Smith is paid (success, dark, Bearer). " +
          "Secrets: [saved login value] [saved login value] [saved login value]",
      });
      await run.cleanupBrowserSessions();
    });

    it.each([
      [
        "broker reports unchecked state",
        { ok: false, error: BROWSER_STATE_UNCHECKED },
      ],
      ["worker rejects missing state", { ok: true, url, output: page }],
    ])(
      "closes an opened sign-in session cleanly when %s",
      async (_label, openReply) => {
        const vm = makeFakeSandbox("sbx_signin_unchecked");
        const actions: string[] = [];
        vm.commands.run.mockImplementation(async (command, options) => {
          if (command.includes("' 'prepare' '")) {
            return { exitCode: 0, stdout: "/usr/bin\n" };
          }
          if (command.includes("' 'cleanup' '")) {
            return {
              exitCode: 0,
              stdout: "hackerai-browser-root-removed-v1\n",
            };
          }
          if (command.includes("' 'broker-action' '")) {
            const spec = JSON.parse(
              options?.envs?.HACKERAI_BROWSER_BROKER_ACTION ?? "{}",
            ) as { action?: string };
            actions.push(spec.action ?? "");
            if (spec.action === "open") {
              return { exitCode: 0, stdout: JSON.stringify(openReply) };
            }
            if (spec.action === "close") {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, closed: true }),
              };
            }
          }
          return { exitCode: 0, stdout: "" };
        });
        const run = protectedRun(
          "run_signin_unchecked",
          new IsolatedBrowserSandboxManager({
            userId: scope.userId,
            createSandbox: async () => vm,
          }),
        );
        const exec = run.tools.protected_browser.execute as (
          i: unknown,
          o: { toolCallId: string; messages: unknown[] },
        ) => Promise<unknown>;
        await expect(
          exec(
            { action: "start_sign_in", url },
            { toolCallId: "start-1", messages: [] },
          ),
        ).rejects.toThrow(/session was closed\. Start sign-in again/i);
        expect(actions).toEqual(["open", "close"]);
        await run.cleanupBrowserSessions();
      },
    );

    it("retains a recovery handle when closing an unchecked sign-in session fails", async () => {
      const vm = makeFakeSandbox("sbx_signin_close_fail");
      let closeAttempts = 0;
      vm.commands.run.mockImplementation(async (command, options) => {
        if (command.includes("' 'prepare' '")) {
          return { exitCode: 0, stdout: "/usr/bin\n" };
        }
        if (command.includes("' 'cleanup' '")) {
          return { exitCode: 0, stdout: "hackerai-browser-root-removed-v1\n" };
        }
        if (command.includes("' 'broker-action' '")) {
          const spec = JSON.parse(
            options?.envs?.HACKERAI_BROWSER_BROKER_ACTION ?? "{}",
          ) as { action?: string };
          if (spec.action === "open") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: false,
                error: BROWSER_STATE_UNCHECKED,
              }),
            };
          }
          if (spec.action === "close") {
            closeAttempts += 1;
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                closeAttempts === 1
                  ? { ok: false, error: "Browser is paused." }
                  : { ok: true, closed: true },
              ),
            };
          }
        }
        return { exitCode: 0, stdout: "" };
      });
      const run = protectedRun(
        "run_signin_close_fail",
        new IsolatedBrowserSandboxManager({
          userId: scope.userId,
          createSandbox: async () => vm,
        }),
      );
      const exec = run.tools.protected_browser.execute as (
        i: unknown,
        o: { toolCallId: string; messages: unknown[] },
      ) => Promise<unknown>;
      await expect(
        exec(
          { action: "start_sign_in", url },
          { toolCallId: "start-fail", messages: [] },
        ),
      ).rejects.toThrow(/could not be confirmed closed/i);
      expect(
        await exec(
          { action: "close", session: "sign-in" },
          { toolCallId: "close-retry", messages: [] },
        ),
      ).toMatchObject({ ok: true, closed: true });
      await run.cleanupBrowserSessions();
    });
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

    mockIsolation.mockReturnValue(false);
    const pausedTools = protectedRun("run_paused", manager);
    expect(pausedTools.tools).not.toHaveProperty("protected_browser");
    expect(await pausedTools.getSandboxSessionUsage()).toEqual({
      totalCostDollars: 0,
      e2bRuntimeMs: 0,
      e2bCostDollars: 0,
    });

    // Regular browsing before any protected action has zero extra cost.
    mockIsolation.mockReturnValue(true);
    const activeTools = protectedRun("run_cost", manager);
    expect(activeTools.tools).toHaveProperty("protected_browser");
    expect(await activeTools.getSandboxSessionUsage()).toEqual({
      totalCostDollars: 0,
      e2bRuntimeMs: 0,
      e2bCostDollars: 0,
    });

    // Trigger lazy creation via protected_browser start_sign_in, advance 60s.
    await openBrowser(activeTools);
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
