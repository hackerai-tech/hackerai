/**
 * @jest-environment node
 */

jest.mock("@e2b/code-interpreter", () => ({
  Sandbox: {
    create: jest.fn(),
    getInfo: jest.fn(),
    connect: jest.fn(),
    kill: jest.fn(),
    list: jest.fn(() => ({
      hasNext: false,
      nextItems: jest.fn(async () => []),
    })),
  },
}));

jest.mock("@trigger.dev/sdk", () => ({
  wait: {
    createToken: jest.fn(),
    forToken: jest.fn(),
    completeToken: jest.fn(),
  },
}));

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: jest.fn(),
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn(), flush: jest.fn(async () => {}) },
}));

jest.mock("@/lib/security/saved-login-runtime-isolation", () => ({
  hasSavedLoginRuntimeIsolation: jest.fn(() => true),
}));

import { Sandbox } from "@e2b/code-interpreter";
import { wait } from "@trigger.dev/sdk";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { phLogger } from "@/lib/posthog/server";
import { CloudNetworkOfflineError } from "@/lib/cloud-network/policy";
import {
  AttachedIsolatedTaskSandboxManager,
  cancelPendingTaskNetworkApprovalAndToken,
  cleanupAllIsolatedTaskStatesForUser,
  cleanupIsolatedTaskStateForDeletedChat,
  ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
  ISOLATED_TASK_SANDBOX_PAUSED_RETENTION_MS,
  IsolatedTaskSandboxManager,
  TaskNetworkVerificationError,
} from "../isolated-task-sandbox";
import { shouldUseWorkerFileRelayForSandbox } from "../sandbox-types";
import { E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS } from "../e2b-lease";
import { IsolatedBrowserSandboxManager } from "../isolated-browser-sandbox";
import { createRequestNetworkAccessTool } from "../../request-network-access";
import type { ToolContext } from "@/types";

function createFakeRedis() {
  const kv = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  return {
    kv,
    sets,
    get: jest.fn(async (k: string) => kv.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => {
      kv.set(k, typeof v === "string" ? v : JSON.stringify(v));
      return "OK";
    }),
    sadd: jest.fn(async (k: string, ...members: string[]) => {
      let s = sets.get(k);
      if (!s) {
        s = new Set();
        sets.set(k, s);
      }
      for (const m of members) s.add(m);
      return members.length;
    }),
    srem: jest.fn(async (k: string, ...members: string[]) => {
      const s = sets.get(k);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) if (s.delete(m)) removed += 1;
      return removed;
    }),
    smembers: jest.fn(async (k: string) => Array.from(sets.get(k) ?? [])),
    del: jest.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (kv.delete(k)) n++;
      return n;
    }),
    eval: jest.fn(async (script: string, keys: string[], args: string[]) => {
      if (script.includes("ARGV[5] == 'true'")) {
        const raw = kv.get(keys[0]);
        if (!raw) return null;
        const state = JSON.parse(raw);
        if (state.userId !== args[0]) return null;
        if (args[6] && state.activeSandboxId !== args[6]) return null;
        if (args[1]) {
          state.activeSandboxId = args[1];
          if (args[2]) state.activeSandboxCluster = args[2];
          else delete state.activeSandboxCluster;
          if (args[3]) state.activeSandboxRegion = args[3];
          else delete state.activeSandboxRegion;
        } else {
          delete state.activeSandboxId;
          delete state.activeSandboxCluster;
          delete state.activeSandboxRegion;
        }
        if (args[4] === "true") state.verified = true;
        else if (args[4] === "false") state.verified = false;
        state.updatedAtMs = Number(args[5]);
        const encoded = JSON.stringify(state);
        kv.set(keys[0], encoded);
        return encoded;
      }
      if (
        script.includes("cur.status == 'pending'") &&
        !script.includes("already_decided")
      ) {
        const raw = kv.get(keys[0]);
        if (raw) {
          const cur = JSON.parse(raw);
          if (
            cur.status === "pending" &&
            Number(cur.expiresAtMs) > Number(args[1])
          ) {
            return 0;
          }
        }
        kv.set(keys[0], args[0]);
        return 1;
      }
      if (script.includes("already_decided")) {
        const raw = kv.get(keys[0]);
        if (!raw) return JSON.stringify({ kind: "not_found" });
        const cur = JSON.parse(raw);
        cur.status = args[2];
        cur.decidedAtMs = Number(args[3]);
        kv.set(keys[0], JSON.stringify(cur));
        return JSON.stringify({ kind: "decided", approval: cur });
      }
      if (script.includes("cur.requestId == ARGV[1]")) {
        kv.delete(keys[0]);
        return 1;
      }
      return null;
    }),
  };
}

describe("HAC-361 isolated task sandbox, browser enforcement, and request_network_access tool", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.E2B_API_KEY = "test-e2b-key";
    (createRedisClient as jest.Mock).mockReturnValue(createFakeRedis());
  });

  test("runs simultaneous Internet and Offline tasks in dedicated sandboxes omitting metadata.userID and hard-kills on cleanup", async () => {
    const killedIds: string[] = [];
    const makeFakeSandbox = (
      id: string,
      network: Record<string, unknown>,
      metadata: Record<string, string>,
    ) => {
      const currentNetwork = { ...network, rules: {} };
      return {
        sandboxId: id,
        getInfo: jest.fn(async () => ({
          sandboxId: id,
          state: "running",
          metadata,
          network: currentNetwork,
        })),
        updateNetwork: jest.fn(async (next: Record<string, unknown>) => {
          Object.assign(currentNetwork, next);
        }),
        setTimeout: jest.fn(async () => {}),
        kill: jest.fn(async () => {
          killedIds.push(id);
        }),
      } as unknown as Sandbox;
    };

    const internetTask = new IsolatedTaskSandboxManager({
      userId: "user-dual-1",
      chatId: "chat-online",
      runId: "run-online",
      taskKey: "tn_111111111111111111111111",
      policy: { mode: "internet", allow: [] },
      createSandbox: async (_tpl, opts) =>
        makeFakeSandbox(
          "sbx-online",
          opts.network as Record<string, unknown>,
          opts.metadata as Record<string, string>,
        ),
    });

    const offlineTask = new IsolatedTaskSandboxManager({
      userId: "user-dual-1",
      chatId: "chat-offline",
      runId: "run-offline",
      taskKey: "tn_222222222222222222222222",
      policy: { mode: "offline", allow: [] },
      createSandbox: async (_tpl, opts) =>
        makeFakeSandbox(
          "sbx-offline",
          opts.network as Record<string, unknown>,
          opts.metadata as Record<string, string>,
        ),
    });

    const [onlineSbx, offlineSbx] = await Promise.all([
      internetTask.getSandbox(),
      offlineTask.getSandbox(),
    ]);

    expect(onlineSbx.sandbox.sandboxId).toBe("sbx-online");
    expect(offlineSbx.sandbox.sandboxId).toBe("sbx-offline");
    expect(internetTask.isPolicyVerified()).toBe(true);
    expect(offlineTask.isPolicyVerified()).toBe(true);

    const onlineInfo = await (onlineSbx.sandbox as Sandbox).getInfo();
    const offlineInfo = await (offlineSbx.sandbox as Sandbox).getInfo();
    // MUST omit `metadata.userID` so shared workspace discovery never adopts isolated task VMs.
    expect(onlineInfo.metadata?.userID).toBeUndefined();
    expect(offlineInfo.metadata?.userID).toBeUndefined();
    expect(onlineInfo.metadata?.purpose).toBe(
      ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
    );
    expect(onlineInfo.metadata?.taskUserID).toBe("user-dual-1");
    expect(offlineInfo.network?.denyOut).toEqual(["0.0.0.0/0"]);

    await Promise.all([internetTask.cleanup(), offlineTask.cleanup()]);
    expect(killedIds.sort()).toEqual(["sbx-offline", "sbx-online"]);
  });

  test("fails closed and immediately kills sandbox when readback network verification fails", async () => {
    const killSpy = jest.fn(async () => {});
    const manager = new IsolatedTaskSandboxManager({
      userId: "user-fail-1",
      chatId: "chat-fail",
      runId: "run-fail",
      taskKey: "tn_333333333333333333333333",
      policy: { mode: "offline", allow: [] },
      createSandbox: async (_tpl, opts) =>
        ({
          sandboxId: "sbx-mismatch",
          getInfo: jest.fn(async () => ({
            sandboxId: "sbx-mismatch",
            state: "running",
            metadata: opts.metadata,
            // Provider returned unrestricted instead of offline!
            network: { allowOut: [], denyOut: [], rules: {} },
          })),
          kill: killSpy,
        }) as unknown as Sandbox,
    });

    await expect(manager.getSandbox()).rejects.toBeInstanceOf(
      TaskNetworkVerificationError,
    );
    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(manager.isPolicyVerified()).toBe(false);
    expect(phLogger.event).toHaveBeenCalledWith(
      "cloud_task_network_applied",
      expect.objectContaining({
        status: "failed",
        stage: "readback",
        failure_reason: "readback_mismatch",
      }),
    );
  });

  test("enforces task policy on protected browser sandbox and syncs live ask_before_connecting approvals", async () => {
    const offlineController = new IsolatedTaskSandboxManager({
      userId: "user-br-1",
      chatId: "chat-br-off",
      taskKey: "tn_444444444444444444444444",
      policy: { mode: "offline", allow: [] },
    });
    const offlineBrowser = new IsolatedBrowserSandboxManager({
      userId: "user-br-1",
      taskNetwork: offlineController,
      resolveTemplateBuild: async () => ({ template: "tpl-1", buildId: "b1" }),
    });
    await expect(offlineBrowser.acquire()).rejects.toBeInstanceOf(
      CloudNetworkOfflineError,
    );

    // Ask mode starts blocked for protected browser until first destination is approved.
    let mainNetwork: Record<string, unknown> = {
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
      allowPublicTraffic: false,
      rules: {},
    };
    const mainSandbox = {
      sandboxId: "sbx-ask-main",
      getInfo: jest.fn(async () => ({
        sandboxId: "sbx-ask-main",
        state: "running",
        metadata: {
          purpose: ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
          taskUserID: "user-br-1",
          taskId: "tn_555555555555555555555555",
        },
        network: mainNetwork,
      })),
      updateNetwork: jest.fn(async (next: Record<string, unknown>) => {
        mainNetwork = { ...next, rules: {} };
      }),
      setTimeout: jest.fn(async () => {}),
      kill: jest.fn(async () => {}),
    } as unknown as Sandbox;

    const askController = new IsolatedTaskSandboxManager({
      userId: "user-br-1",
      chatId: "chat-br-ask",
      taskKey: "tn_555555555555555555555555",
      policy: { mode: "ask_before_connecting", allow: [] },
      createSandbox: async () => mainSandbox,
    });
    await askController.getSandbox();

    const browserSyncSpy = jest.fn(async () => {});
    askController.attachBrowserSync({ syncTaskNetwork: browserSyncSpy });

    const expanded =
      await askController.expandApprovedDestination("api.example.com");
    expect(expanded.verified).toBe(true);
    expect(mainSandbox.updateNetwork).toHaveBeenCalledWith(
      expect.objectContaining({
        allowOut: ["api.example.com"],
        denyOut: ["0.0.0.0/0"],
        exposeLocalhostPorts: false,
      }),
      expect.any(Object),
    );
    expect(browserSyncSpy).toHaveBeenCalledTimes(1);
    await askController.cleanup();
  });

  test("request_network_access handles approve, deny, timeout, short-circuits, and never leaks destinations to PostHog", async () => {
    let liveNetwork: Record<string, unknown> = {
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
      allowPublicTraffic: false,
      rules: {},
    };
    const fakeMain = {
      sandboxId: "sbx-ask-tool",
      getInfo: jest.fn(async () => ({
        sandboxId: "sbx-ask-tool",
        state: "running",
        metadata: {
          purpose: ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
          taskUserID: "user-tool-1",
          taskId: "tn_666666666666666666666666",
        },
        network: liveNetwork,
      })),
      updateNetwork: jest.fn(async (next: Record<string, unknown>) => {
        liveNetwork = { ...next, rules: {} };
      }),
      setTimeout: jest.fn(async () => {}),
      kill: jest.fn(async () => {}),
    } as unknown as Sandbox;

    const controller = new IsolatedTaskSandboxManager({
      userId: "user-tool-1",
      chatId: "chat-ask-tool",
      runId: "run-ask-tool",
      taskKey: "tn_666666666666666666666666",
      policy: { mode: "ask_before_connecting", allow: [] },
      createSandbox: async () => fakeMain,
    });
    await controller.getSandbox();

    const toolContext = {
      userID: "user-tool-1",
      chatId: "chat-ask-tool",
      triggerRunId: "run-ask-tool",
      writer: { write: jest.fn() },
    } as unknown as ToolContext;

    const reqTool = createRequestNetworkAccessTool(toolContext, controller);

    // 1. Policy-blocked metadata IP short-circuits without prompting.
    const blocked = await reqTool.execute!(
      {
        destination: "169.254.169.254",
        reason: "Check metadata endpoint",
      },
      { toolCallId: "tc-1", messages: [] },
    );
    expect(blocked).toMatchObject({
      approved: false,
      status: "blocked_by_policy",
    });
    expect(wait.createToken).not.toHaveBeenCalled();

    // 2. Explicit user approval expands network and verifies readback.
    (wait.createToken as jest.Mock).mockResolvedValueOnce({ id: "wt-approve" });
    (wait.forToken as jest.Mock).mockResolvedValueOnce({
      ok: true,
      output: { decision: "approved", decidedAtMs: Date.now() },
    });
    const approved = await reqTool.execute!(
      {
        destination: "secret-target.example.com",
        reason: "Fetch authorized staging API schema",
      },
      { toolCallId: "tc-2", messages: [] },
    );
    expect(approved).toMatchObject({
      approved: true,
      status: "approved",
      destination: "secret-target.example.com",
    });

    // 3. Repeat request for already-approved host short-circuits with zero prompt!
    const repeatApproved = await reqTool.execute!(
      {
        destination: "secret-target.example.com",
        reason: "Fetch again",
      },
      { toolCallId: "tc-3", messages: [] },
    );
    expect(repeatApproved).toMatchObject({
      approved: true,
      status: "already_approved",
    });
    expect(wait.createToken).toHaveBeenCalledTimes(1);

    // 4. Explicit user denial blocks destination and short-circuits repeat prompts!
    (wait.createToken as jest.Mock).mockResolvedValueOnce({ id: "wt-deny" });
    (wait.forToken as jest.Mock).mockResolvedValueOnce({
      ok: true,
      output: { decision: "denied", decidedAtMs: Date.now() },
    });
    const denied = await reqTool.execute!(
      {
        destination: "blocked-host.example.com",
        reason: "Download third-party script",
      },
      { toolCallId: "tc-4", messages: [] },
    );
    expect(denied).toMatchObject({ approved: false, status: "denied" });

    const repeatDenied = await reqTool.execute!(
      {
        destination: "blocked-host.example.com",
        reason: "Try again",
      },
      { toolCallId: "tc-5", messages: [] },
    );
    expect(repeatDenied).toMatchObject({
      approved: false,
      status: "already_denied",
    });
    expect(wait.createToken).toHaveBeenCalledTimes(2);

    // 5. Timeout leaves destination blocked without updating E2B network.
    (wait.createToken as jest.Mock).mockResolvedValueOnce({ id: "wt-timeout" });
    (wait.forToken as jest.Mock).mockResolvedValueOnce({ ok: false });
    const timedOut = await reqTool.execute!(
      {
        destination: "slow-host.example.com",
        reason: "Check docs",
      },
      { toolCallId: "tc-6", messages: [] },
    );
    expect(timedOut).toMatchObject({ approved: false, status: "timed_out" });

    // Privacy invariant: NEVER leak destinations, reasons, or tokens to PostHog!
    const serialized = JSON.stringify((phLogger.event as jest.Mock).mock.calls);
    expect(serialized).not.toContain("secret-target.example.com");
    expect(serialized).not.toContain("blocked-host.example.com");
    expect(serialized).not.toContain("Fetch authorized staging API schema");
    expect(serialized).not.toContain("wt-approve");

    await controller.cleanup();
  });

  test("AttachedIsolatedTaskSandboxManager connects only to verified parent isolated sandbox", async () => {
    (Sandbox.getInfo as jest.Mock).mockResolvedValueOnce({
      sandboxId: "sbx-parent-iso",
      state: "running",
      metadata: {
        purpose: ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
        taskUserID: "user-other",
        taskId: "tn_777777777777777777777777",
      },
    });
    const wrongOwner = new AttachedIsolatedTaskSandboxManager({
      sandboxId: "sbx-parent-iso",
      userId: "user-sub-1",
      taskKey: "tn_777777777777777777777777",
    });
    await expect(wrongOwner.getSandbox()).rejects.toThrow(/ownership/i);

    (Sandbox.getInfo as jest.Mock).mockResolvedValueOnce({
      sandboxId: "sbx-parent-iso",
      state: "running",
      metadata: {
        purpose: ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
        taskUserID: "user-sub-1",
        taskId: "tn_777777777777777777777777",
      },
    });
    (Sandbox.connect as jest.Mock).mockResolvedValueOnce({
      sandboxId: "sbx-parent-iso",
    });
    const rightOwner = new AttachedIsolatedTaskSandboxManager({
      sandboxId: "sbx-parent-iso",
      userId: "user-sub-1",
      taskKey: "tn_777777777777777777777777",
    });
    const res = await rightOwner.getSandbox();
    expect(res.sandbox.sandboxId).toBe("sbx-parent-iso");
  });

  test("fails closed and kills the task VM when live updateNetwork succeeds but getInfo readback fails", async () => {
    const killedIds: string[] = [];
    let currentNetwork: Record<string, unknown> = {
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
    };
    let getInfoCalls = 0;
    const createSandbox = jest.fn(async (_t: string, opts: any) => {
      currentNetwork = { ...opts.network };
      return {
        sandboxId: `sbx-failclosed-${createSandbox.mock.calls.length}`,
        getInfo: jest.fn(async () => {
          getInfoCalls += 1;
          // Initial creation verification succeeds; post-update & rollback readbacks fail.
          if (getInfoCalls >= 2) {
            throw new Error("provider readback unavailable");
          }
          return {
            metadata: opts.metadata,
            network: currentNetwork,
          };
        }),
        updateNetwork: jest.fn(async (next: any) => {
          currentNetwork = { ...next };
        }),
        kill: jest.fn(async () => {
          killedIds.push("sbx-failclosed-1");
        }),
      } as any;
    });

    const mgr = new IsolatedTaskSandboxManager({
      userId: "user-fc",
      chatId: "chat-fc",
      runId: "run-fc",
      taskKey: "tn_fcfcfcfcfcfcfcfcfcfcfcfc",
      policy: { mode: "ask_before_connecting", allow: [] },
      workspacePolicy: { mode: "unrestricted", allow: [] },
      createSandbox,
      killSandbox: async (sb) => {
        killedIds.push(sb.sandboxId);
      },
    });

    const first = await mgr.getSandbox();
    expect(first.sandbox.sandboxId).toBe("sbx-failclosed-1");
    expect(mgr.isPolicyVerified()).toBe(true);

    const expanded = await mgr.expandApprovedDestination("api.example.com");
    expect(expanded.verified).toBe(false);
    expect(mgr.isPolicyVerified()).toBe(false);
    expect(killedIds).toContain("sbx-failclosed-1");
    expect(mgr.getApprovedDestinations()).toEqual([]);

    // Next acquisition must NOT return the killed unverified VM.
    getInfoCalls = 0;
    const second = await mgr.getSandbox();
    expect(second.sandbox.sandboxId).toBe("sbx-failclosed-2");

    await mgr.cleanup();
  });

  test("syncs protected browser with the browser VM's own egress identity and fails closed on browser sync error", async () => {
    let mainNetwork: Record<string, unknown> = {
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
    };
    const mainUpdateCalls: Array<Record<string, unknown>> = [];
    const createSandbox = jest.fn(async (_t: string, opts: any) => {
      mainNetwork = { ...opts.network };
      return {
        sandboxId: "sbx-main-sync",
        getInfo: jest.fn(async () => ({
          metadata: opts.metadata,
          network: mainNetwork,
        })),
        updateNetwork: jest.fn(async (next: any) => {
          mainUpdateCalls.push(next);
          mainNetwork = { ...next };
        }),
        kill: jest.fn(async () => {}),
      } as any;
    });

    const mgr = new IsolatedTaskSandboxManager({
      userId: "user-bsync",
      chatId: "chat-bsync",
      runId: "run-bsync",
      taskKey: "tn_bbbbbbbbbbbbbbbbbbbb1111",
      policy: { mode: "ask_before_connecting", allow: [] },
      workspacePolicy: { mode: "unrestricted", allow: [] },
      createSandbox,
    });
    await mgr.getSandbox();

    // 1. Browser receives builder receiving its OWN egress identity (not main VM credentials).
    const prevManagedClusters = process.env.E2B_MANAGED_EGRESS_CLUSTERS;
    process.env.E2B_MANAGED_EGRESS_CLUSTERS = "eu";
    try {
      const browserOwnEgress = {
        proxy: {
          address: "proxy.eu.example:3128",
          username: "shared-browser-user",
          password: "shared-browser-pass",
        },
        destinations: "*" as const,
        attribution: null,
      };
      let observedBrowserProxyUser: string | undefined;
      mgr.attachBrowserSync({
        syncTaskNetwork: async (buildExpected, verify) => {
          const expected = buildExpected(browserOwnEgress);
          observedBrowserProxyUser = expected.egressProxy?.username;
          expect(verify(expected, expected, browserOwnEgress, "eu")).toBe(true);
        },
      });
      const ok = await mgr.expandApprovedDestination("docs.example.com");
      expect(ok.verified).toBe(true);
      expect(observedBrowserProxyUser).toBe("shared-browser-user");
      expect(mgr.getApprovedDestinations()).toEqual(["docs.example.com"]);
    } finally {
      if (prevManagedClusters === undefined) {
        delete process.env.E2B_MANAGED_EGRESS_CLUSTERS;
      } else {
        process.env.E2B_MANAGED_EGRESS_CLUSTERS = prevManagedClusters;
      }
    }

    // 2. When browser sync fails, browser is killed AND main VM rolls back to previous rules.
    const killBrowser = jest.fn(async () => {});
    mgr.attachBrowserSync({
      syncTaskNetwork: async () => {
        throw new Error("browser readback mismatch");
      },
      killOnNetworkFailure: killBrowser,
    });
    const failRes = await mgr.expandApprovedDestination("evil.example.com");
    expect(failRes.verified).toBe(false);
    expect(killBrowser).toHaveBeenCalledTimes(1);
    // Main VM was rolled back preserving previously granted docs.example.com.
    expect(mainNetwork.allowOut).toEqual(["docs.example.com"]);
    expect(mgr.getApprovedDestinations()).toEqual(["docs.example.com"]);

    await mgr.cleanup();
  });

  test("rolls back or kills the running VM when updateNetwork itself rejects", async () => {
    const killedIds: string[] = [];
    let currentNetwork: Record<string, unknown> = {
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
    };
    let updateCalls = 0;
    const createSandbox = jest.fn(async (_t: string, opts: any) => {
      currentNetwork = { ...opts.network };
      return {
        sandboxId: "sbx-reject-update",
        getInfo: jest.fn(async () => ({
          metadata: opts.metadata,
          network: currentNetwork,
        })),
        updateNetwork: jest.fn(async (next: any) => {
          updateCalls += 1;
          if (updateCalls === 1) {
            // Simulate provider applying update then timing out before replying.
            currentNetwork = { ...next };
            throw new Error("provider timeout after write");
          }
          // Rollback also fails so the helper must kill the VM instead of orphaning it.
          throw new Error("rollback failed");
        }),
        kill: jest.fn(async () => {
          killedIds.push("sbx-reject-update");
        }),
      } as any;
    });

    const mgr = new IsolatedTaskSandboxManager({
      userId: "user-rej",
      chatId: "chat-rej",
      runId: "run-rej",
      taskKey: "tn_eeeeeeeeeeeeeeeeeeeeeeee",
      policy: { mode: "ask_before_connecting", allow: [] },
      workspacePolicy: { mode: "unrestricted", allow: [] },
      createSandbox,
      killSandbox: async (sb) => {
        killedIds.push(sb.sandboxId);
      },
    });

    await mgr.getSandbox();
    const res = await mgr.expandApprovedDestination("api.example.com");
    expect(res.verified).toBe(false);
    expect(mgr.isPolicyVerified()).toBe(false);
    expect(killedIds).toContain("sbx-reject-update");

    await mgr.cleanup();
  });

  test("serializes concurrent getSandbox with rollback and applies approvals granted during sandbox creation", async () => {
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => {
      releaseCreate = r;
    });
    let vmNetwork: Record<string, unknown> = {
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
    };
    const updateCalls: Array<Record<string, unknown>> = [];
    const createSandbox = jest.fn(async (_t: string, opts: any) => {
      await createGate;
      vmNetwork = { ...opts.network };
      return {
        sandboxId: `sbx-concurrent-${createSandbox.mock.calls.length}`,
        getInfo: jest.fn(async () => ({
          metadata: opts.metadata,
          network: vmNetwork,
        })),
        updateNetwork: jest.fn(async (next: any) => {
          updateCalls.push(next);
          vmNetwork = { ...next };
        }),
        kill: jest.fn(async () => {}),
      } as any;
    });

    const mgr = new IsolatedTaskSandboxManager({
      userId: "user-conc",
      chatId: "chat-conc",
      runId: "run-conc",
      taskKey: "tn_cccccccccccccccccccccccc",
      policy: { mode: "ask_before_connecting", allow: [] },
      workspacePolicy: { mode: "unrestricted", allow: [] },
      createSandbox,
    });

    // 1. Start creation, then grant an approval while creation is still pending.
    const creationPromise = mgr.getSandbox();
    const approvalPromise = mgr.expandApprovedDestination(
      "during-boot.example.com",
    );
    releaseCreate();

    const [created, expanded] = await Promise.all([
      creationPromise,
      approvalPromise,
    ]);
    expect(created.sandbox.sandboxId).toBe("sbx-concurrent-1");
    expect(expanded.verified).toBe(true);
    expect(vmNetwork.allowOut).toEqual(["during-boot.example.com"]);
    expect(createSandbox).toHaveBeenCalledTimes(1);

    // 2. Concurrent getSandbox during a rollback waits and reuses VM 1 without creating VM 2.
    let signalRollbackEntered!: () => void;
    const rollbackEntered = new Promise<void>((r) => {
      signalRollbackEntered = r;
    });
    let releaseRollback!: () => void;
    const rollbackGate = new Promise<void>((r) => {
      releaseRollback = r;
    });
    let failNextUpdate = true;
    const sb = created.sandbox as any;
    sb.updateNetwork = jest.fn(async (next: any) => {
      if (failNextUpdate) {
        failNextUpdate = false;
        throw new Error("transient write failure");
      }
      signalRollbackEntered();
      await rollbackGate;
      vmNetwork = { ...next };
    });

    const failedExpand = mgr.expandApprovedDestination(
      "rolled-back.example.com",
    );
    // Ensure rollback has actually started (and cleared verified=false) before getSandbox runs.
    await rollbackEntered;
    const concurrentGet = mgr.getSandbox();
    releaseRollback();

    const [expandRes, reused] = await Promise.all([
      failedExpand,
      concurrentGet,
    ]);
    expect(expandRes.verified).toBe(false);
    expect(reused.sandbox.sandboxId).toBe("sbx-concurrent-1");
    expect(createSandbox).toHaveBeenCalledTimes(1);
    expect(vmNetwork.allowOut).toEqual(["during-boot.example.com"]);

    await mgr.cleanup();
  });

  test("retains quarantined VM handle for run-end cleanup when termination rejects during fail-closed rollback", async () => {
    let killAttempts = 0;
    let currentNetwork: Record<string, unknown> = {
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
    };
    const createSandbox = jest.fn(async (_t: string, opts: any) => {
      currentNetwork = { ...opts.network };
      return {
        sandboxId: "sbx-quarantine-1",
        getInfo: jest.fn(async () => ({
          metadata: opts.metadata,
          network: currentNetwork,
        })),
        updateNetwork: jest.fn(async () => {
          throw new Error("update & rollback failed");
        }),
        kill: jest.fn(async () => {}),
      } as any;
    });

    const mgr = new IsolatedTaskSandboxManager({
      userId: "user-quar",
      chatId: "chat-quar",
      runId: "run-quar",
      taskKey: "tn_qqqqqqqqqqqqqqqqqqqqqqqq",
      policy: { mode: "ask_before_connecting", allow: [] },
      workspacePolicy: { mode: "unrestricted", allow: [] },
      createSandbox,
      killSandbox: async () => {
        killAttempts += 1;
        if (killAttempts === 1) {
          throw new Error("provider kill transiently rejected");
        }
      },
    });

    await mgr.getSandbox();
    const res = await mgr.expandApprovedDestination("api.example.com");
    expect(res.verified).toBe(false);
    expect(killAttempts).toBe(1);

    // Run-end cleanup retries termination of the quarantined VM handle.
    await mgr.cleanup();
    expect(killAttempts).toBe(2);
  });

  test("persists isolated sandbox across turns with pause lifecycle, reconnects on turn 2, and survives long wait pauses", async () => {
    const fakeRedis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(fakeRedis);
    fakeRedis.kv.set(
      "cloud_task_network:v1:chat:chat-persist",
      JSON.stringify({
        userId: "user-persist",
        chatId: "chat-persist",
        taskKey: "tn_pppppppppppppppppppppppp",
        policy: { mode: "offline", allow: [] },
        workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
        approvedDestinations: [],
        deniedDestinations: [],
        explicitSelection: true,
        locked: true,
        verified: false,
        updatedAtMs: Date.now(),
      }),
    );

    const createCalls: Array<Record<string, unknown>> = [];
    const setTimeoutCalls: number[] = [];
    const killSpy = jest.fn(async () => {});
    const liveMetadata = {
      purpose: ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
      taskUserID: "user-persist",
      taskId: "tn_pppppppppppppppppppppppp",
      chatId: "chat-persist",
    };
    let liveNetwork: Record<string, unknown> = {
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
      allowPublicTraffic: false,
      rules: {},
    };
    const makeSandboxHandle = (id: string) =>
      ({
        sandboxId: id,
        getInfo: jest.fn(async () => ({
          sandboxId: id,
          state: "running",
          metadata: liveMetadata,
          network: liveNetwork,
        })),
        updateNetwork: jest.fn(async (next: Record<string, unknown>) => {
          liveNetwork = { ...next, rules: {} };
        }),
        setTimeout: jest.fn(async (ms: number) => {
          setTimeoutCalls.push(ms);
        }),
        kill: killSpy,
      }) as unknown as Sandbox;

    const turn1 = new IsolatedTaskSandboxManager({
      userId: "user-persist",
      chatId: "chat-persist",
      runId: "run-turn-1",
      taskKey: "tn_pppppppppppppppppppppppp",
      policy: { mode: "offline", allow: [] },
      createSandbox: async (_tpl, opts) => {
        createCalls.push(opts);
        liveNetwork = {
          ...(opts.network as Record<string, unknown>),
          rules: {},
        };
        return makeSandboxHandle("sbx-persist-1");
      },
    });

    const first = await turn1.getSandbox();
    expect(first.sandbox.sandboxId).toBe("sbx-persist-1");
    expect(createCalls[0].lifecycle).toEqual({
      onTimeout: "pause",
      autoResume: true,
      pausedRetentionMs: ISOLATED_TASK_SANDBOX_PAUSED_RETENTION_MS,
    });
    // Offline isolated sandbox uses worker file relay instead of blocked in-VM curl.
    expect(shouldUseWorkerFileRelayForSandbox(first.sandbox)).toBe(true);

    // Simulate a long wait_for_user pause and resume inside turn 1.
    await turn1.suspendForWait();
    expect(setTimeoutCalls).toContain(E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS);
    turn1.resumeAfterWait();

    const getInfoHook = jest.fn(async () => ({
      sandboxId: "sbx-persist-1",
      state: "paused" as const,
      metadata: liveMetadata,
      network: liveNetwork,
    }));
    const connectHook = jest.fn(async (id: string) => makeSandboxHandle(id));
    // Confirm normal run end calls releaseIdle (pauses instead of killing).
    await turn1.releaseIdle();
    expect(killSpy).not.toHaveBeenCalled();

    // Turn 2 starts from the sandbox ID and cluster persisted by turn 1 in Redis.
    const savedState = JSON.parse(
      fakeRedis.kv.get("cloud_task_network:v1:chat:chat-persist")!,
    );
    expect(savedState.activeSandboxId).toBe("sbx-persist-1");
    expect(savedState.activeSandboxCluster).toBe("us");

    const turn2 = new IsolatedTaskSandboxManager({
      userId: "user-persist",
      chatId: "chat-persist",
      runId: "run-turn-2",
      taskKey: "tn_pppppppppppppppppppppppp",
      policy: { mode: "offline", allow: [] },
      initialSandboxId: savedState.activeSandboxId,
      initialSandboxCluster: savedState.activeSandboxCluster,
      getSandboxInfo: getInfoHook as any,
      connectSandbox: connectHook,
      createSandbox: async () => {
        throw new Error(
          "should not create a fresh sandbox when persisted exists",
        );
      },
    });

    const resumed = await turn2.getSandbox();
    expect(resumed.sandbox.sandboxId).toBe("sbx-persist-1");
    expect(getInfoHook).toHaveBeenCalledTimes(1);
    expect(connectHook).toHaveBeenCalledTimes(1);
    expect(shouldUseWorkerFileRelayForSandbox(resumed.sandbox)).toBe(true);

    // A transient read-only getInfo timeout during reconnect does NOT kill or wipe saved files.
    await turn2.resetSandbox("transient_timeout");
    const timeoutHandle = {
      sandboxId: "sbx-persist-1",
      getInfo: jest.fn(async () => {
        throw new Error("request timeout");
      }),
      setTimeout: jest.fn(async () => {}),
      kill: killSpy,
    } as unknown as Sandbox;
    connectHook.mockResolvedValueOnce(timeoutHandle);
    await expect(turn2.getSandbox()).rejects.toThrow(/timeout/i);
    expect(killSpy).not.toHaveBeenCalled();
    expect(
      JSON.parse(fakeRedis.kv.get("cloud_task_network:v1:chat:chat-persist")!)
        .activeSandboxId,
    ).toBe("sbx-persist-1");

    // Next attempt reconnects cleanly to the preserved sandbox.
    const recovered = await turn2.getSandbox();
    expect(recovered.sandbox.sandboxId).toBe("sbx-persist-1");

    // Long pause mid-turn 2 reconnects cleanly on next getSandbox().
    await turn2.suspendForWait();
    turn2.resumeAfterWait();
    const afterWait = await turn2.getSandbox();
    expect(afterWait.sandbox.sandboxId).toBe("sbx-persist-1");

    await turn2.releaseIdle();
    expect(killSpy).not.toHaveBeenCalled();
  });

  test("hard-kills unpersisted sandbox on releaseIdle if chat-state save failed", async () => {
    const fakeRedis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(fakeRedis);
    const killSpy = jest.fn(async () => {});
    const mgr = new IsolatedTaskSandboxManager({
      userId: "user-nopersist",
      chatId: "chat-missing-record",
      runId: "run-nopersist",
      taskKey: "tn_nnnnnnnnnnnnnnnnnnnnnnnn",
      policy: { mode: "offline", allow: [] },
      createSandbox: async (_tpl, opts) =>
        ({
          sandboxId: "sbx-unpersisted",
          getInfo: jest.fn(async () => ({
            sandboxId: "sbx-unpersisted",
            state: "running",
            metadata: opts.metadata,
            network: {
              ...(opts.network as Record<string, unknown>),
              rules: {},
            },
          })),
          setTimeout: jest.fn(async () => {}),
          kill: killSpy,
        }) as unknown as Sandbox,
    });
    await mgr.getSandbox();
    await mgr.releaseIdle();
    expect(killSpy).toHaveBeenCalledTimes(1);
  });

  test("falls back to fresh sandbox when persisted isolated sandbox is 404, and cleans up on chat deletion", async () => {
    const fakeRedis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(fakeRedis);

    const freshCreated = jest.fn(async (_tpl: string, opts: any) => ({
      sandboxId: "sbx-fresh-after-404",
      getInfo: jest.fn(async () => ({
        sandboxId: "sbx-fresh-after-404",
        state: "running",
        metadata: opts.metadata,
        network: { ...opts.network, rules: {} },
      })),
      setTimeout: jest.fn(async () => {}),
      kill: jest.fn(async () => {}),
    })) as unknown as jest.Mock;

    const mgr = new IsolatedTaskSandboxManager({
      userId: "user-404",
      chatId: "chat-404",
      runId: "run-404",
      taskKey: "tn_404404404404404404404404",
      policy: { mode: "internet", allow: [] },
      initialSandboxId: "sbx-expired-gone",
      initialSandboxCluster: "us",
      getSandboxInfo: async () => {
        throw Object.assign(new Error("Sandbox not found"), { status: 404 });
      },
      createSandbox: freshCreated,
    });

    const acquired = await mgr.getSandbox();
    expect(acquired.sandbox.sandboxId).toBe("sbx-fresh-after-404");
    expect(freshCreated).toHaveBeenCalledTimes(1);
    // Internet mode does not force worker file relay.
    expect(shouldUseWorkerFileRelayForSandbox(acquired.sandbox)).toBe(false);
    await mgr.releaseIdle();

    // Seed stored chat state and verify chat deletion terminates sandbox + clears Redis.
    fakeRedis.kv.set(
      "cloud_task_network:v1:chat:chat-del-1",
      JSON.stringify({
        userId: "user-del-1",
        chatId: "chat-del-1",
        taskKey: "tn_dddddddddddddddddddddddd",
        policy: { mode: "offline", allow: [] },
        workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
        approvedDestinations: [],
        deniedDestinations: [],
        explicitSelection: true,
        locked: true,
        verified: true,
        activeSandboxId: "sbx-del-1",
        activeSandboxCluster: "us",
        updatedAtMs: Date.now(),
      }),
    );
    (Sandbox.kill as jest.Mock).mockResolvedValueOnce(undefined);
    await cleanupIsolatedTaskStateForDeletedChat({
      chatId: "chat-del-1",
      userId: "user-del-1",
    });
    expect(Sandbox.kill).toHaveBeenCalledWith("sbx-del-1");
    expect(fakeRedis.kv.has("cloud_task_network:v1:chat:chat-del-1")).toBe(
      false,
    );

    // Canceling a pending Ask approval completes its wait token.
    fakeRedis.kv.set(
      "cloud_task_network:v1:pending:chat-stop-1",
      JSON.stringify({
        requestId: "req-stop-1",
        tokenId: "tok-stop-1",
        chatId: "chat-stop-1",
        userId: "user-stop-1",
        runId: "run-stop-1",
        taskKey: "tn_ssssssssssssssssssssssss",
        destination: "example.com",
        destinationKind: "hostname",
        reason: "Check docs",
        status: "pending",
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
      }),
    );
    fakeRedis.eval.mockImplementationOnce(async (_s, keys, args) => {
      const cur = JSON.parse(fakeRedis.kv.get(keys[0])!);
      cur.status = "canceled";
      cur.decidedAtMs = Number(args[2]);
      const enc = JSON.stringify(cur);
      fakeRedis.kv.set(keys[0], enc);
      return enc;
    });
    (wait.completeToken as jest.Mock).mockResolvedValueOnce(undefined);
    expect(
      await cancelPendingTaskNetworkApprovalAndToken({
        chatId: "chat-stop-1",
        userId: "user-stop-1",
        runId: "run-stop-1",
      }),
    ).toBe(true);
    expect(wait.completeToken).toHaveBeenCalledWith(
      "tok-stop-1",
      expect.objectContaining({ decision: "canceled" }),
    );
  });

  test("sets pausedRetentionMs on creation, kills all listed sandboxes on single-chat delete, and cleans all chats on Delete all chats", async () => {
    const fakeRedis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(fakeRedis);

    let capturedCreateOpts: Record<string, unknown> | undefined;
    const mgr = new IsolatedTaskSandboxManager({
      userId: "user-cleanup-all",
      chatId: "chat-multi-1",
      runId: "run-cleanup-all",
      taskKey: "tn_cleanupall11111111111111",
      policy: { mode: "offline", allow: [] },
      workspacePolicy: { mode: "unrestricted", allow: [] },
      triggerRegion: "us-east-1",
      createSandbox: async (_template, opts) => {
        capturedCreateOpts = opts as Record<string, unknown>;
        return {
          sandboxId: "sbx-retention-1",
          getInfo: jest.fn(async () => ({
            sandboxId: "sbx-retention-1",
            state: "running",
            metadata: opts.metadata,
            network: {
              ...(opts.network as Record<string, unknown>),
              rules: {},
            },
          })),
          setTimeout: jest.fn(async () => undefined),
          kill: jest.fn(async () => undefined),
        } as never;
      },
      killSandbox: async () => undefined,
    });
    await mgr.getSandbox();
    expect(capturedCreateOpts?.lifecycle).toEqual({
      onTimeout: "pause",
      autoResume: true,
      pausedRetentionMs: ISOLATED_TASK_SANDBOX_PAUSED_RETENTION_MS,
    });
    await mgr.releaseIdle();

    // Multi-sandbox chat delete kills BOTH sandboxes matching chatId (running + paused).
    fakeRedis.kv.set(
      "cloud_task_network:v1:chat:chat-goal-2sbx",
      JSON.stringify({
        userId: "user-cleanup-all",
        chatId: "chat-goal-2sbx",
        taskKey: "tn_goal2sbxgoal2sbx11111111",
        policy: { mode: "offline", allow: [] },
        workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
        approvedDestinations: [],
        deniedDestinations: [],
        explicitSelection: true,
        locked: true,
        verified: true,
        activeSandboxId: "sbx-goal-new",
        activeSandboxCluster: "us",
        updatedAtMs: Date.now(),
      }),
    );
    (Sandbox.list as jest.Mock).mockReturnValueOnce({
      hasNext: false,
      nextItems: jest.fn(async () => [
        { sandboxId: "sbx-goal-old" },
        { sandboxId: "sbx-goal-new" },
      ]),
    });
    (Sandbox.kill as jest.Mock).mockClear();
    (Sandbox.kill as jest.Mock).mockResolvedValue(undefined);

    await cleanupIsolatedTaskStateForDeletedChat({
      chatId: "chat-goal-2sbx",
      userId: "user-cleanup-all",
    });
    expect(Sandbox.kill).toHaveBeenCalledWith("sbx-goal-old");
    expect(Sandbox.kill).toHaveBeenCalledWith("sbx-goal-new");
    expect(fakeRedis.kv.has("cloud_task_network:v1:chat:chat-goal-2sbx")).toBe(
      false,
    );

    // Delete all chats kills all paused/running isolated sandboxes for the user and removes all saved Redis settings.
    for (const cid of ["chat-bulk-1", "chat-bulk-2"]) {
      fakeRedis.kv.set(
        `cloud_task_network:v1:chat:${cid}`,
        JSON.stringify({
          userId: "user-cleanup-all",
          chatId: cid,
          taskKey: `tn_${cid}`,
          policy: { mode: "offline", allow: [] },
          workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
          approvedDestinations: [],
          deniedDestinations: [],
          explicitSelection: true,
          locked: true,
          verified: true,
          activeSandboxId: `sbx-${cid}`,
          activeSandboxCluster: "us",
          updatedAtMs: Date.now(),
        }),
      );
      await fakeRedis.sadd(
        "cloud_task_network:v1:user_chats:user-cleanup-all",
        cid,
      );
    }
    (Sandbox.list as jest.Mock).mockReturnValueOnce({
      hasNext: false,
      nextItems: jest.fn(async () => [
        { sandboxId: "sbx-chat-bulk-1" },
        { sandboxId: "sbx-chat-bulk-2" },
        { sandboxId: "sbx-orphan-paused-3" },
      ]),
    });
    (Sandbox.kill as jest.Mock).mockClear();

    await cleanupAllIsolatedTaskStatesForUser({ userId: "user-cleanup-all" });
    expect(Sandbox.kill).toHaveBeenCalledWith("sbx-chat-bulk-1");
    expect(Sandbox.kill).toHaveBeenCalledWith("sbx-chat-bulk-2");
    expect(Sandbox.kill).toHaveBeenCalledWith("sbx-orphan-paused-3");
    expect(fakeRedis.kv.has("cloud_task_network:v1:chat:chat-bulk-1")).toBe(
      false,
    );
    expect(fakeRedis.kv.has("cloud_task_network:v1:chat:chat-bulk-2")).toBe(
      false,
    );
  });

  test("parent adopts sandbox created first by a subagent and recovers when a subagent replaces a 7-day expired sandbox", async () => {
    const fakeRedis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(fakeRedis);

    // Case 1: Fresh isolated chat where subagent acts first, then parent runs a tool.
    fakeRedis.kv.set(
      "cloud_task_network:v1:chat:chat-sub-first",
      JSON.stringify({
        userId: "user-sub-first",
        chatId: "chat-sub-first",
        taskKey: "tn_subfirstsubfirst11111111",
        policy: { mode: "offline", allow: [] },
        workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
        approvedDestinations: [],
        deniedDestinations: [],
        explicitSelection: true,
        locked: true,
        verified: false,
        updatedAtMs: Date.now(),
      }),
    );

    const subMetadata = {
      purpose: ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
      taskUserID: "user-sub-first",
      taskId: "tn_subfirstsubfirst11111111",
      chatId: "chat-sub-first",
    };
    const offlineNet = {
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
      allowPublicTraffic: false,
      rules: {},
    };
    const subSetTimeout = jest.fn(async () => {});
    const subHandle = {
      sandboxId: "sbx-created-by-subagent",
      getInfo: jest.fn(async () => ({
        sandboxId: "sbx-created-by-subagent",
        state: "running",
        metadata: subMetadata,
        network: offlineNet,
      })),
      updateNetwork: jest.fn(async () => {}),
      setTimeout: subSetTimeout,
      kill: jest.fn(async () => {}),
    } as unknown as Sandbox;

    // Parent controller is initialized at run start before any sandbox exists.
    const parentCreate = jest.fn(async () => {
      throw new Error(
        "Parent must reconnect to the subagent sandbox instead of creating a second one",
      );
    });
    const parentConnect = jest.fn(async (id: string) => {
      expect(id).toBe("sbx-created-by-subagent");
      return subHandle;
    });
    const parentGetInfo = jest.fn(async (id: string) => {
      expect(id).toBe("sbx-created-by-subagent");
      return {
        sandboxId: id,
        state: "running" as const,
        metadata: subMetadata,
        network: offlineNet,
      };
    });

    const parentMgr = new IsolatedTaskSandboxManager({
      userId: "user-sub-first",
      chatId: "chat-sub-first",
      runId: "run-parent-1",
      taskKey: "tn_subfirstsubfirst11111111",
      policy: { mode: "offline", allow: [] },
      getSandboxInfo: parentGetInfo as any,
      connectSandbox: parentConnect,
      createSandbox: parentCreate,
    });

    // Subagent acts first, creates sbx-created-by-subagent, and detaches without shortening idle timeout.
    const subagentMgr = new IsolatedTaskSandboxManager({
      userId: "user-sub-first",
      chatId: "chat-sub-first",
      runId: "run-subagent-1",
      taskKey: "tn_subfirstsubfirst11111111",
      policy: { mode: "offline", allow: [] },
      createSandbox: async () => subHandle,
    });
    const fromSub = await subagentMgr.getSandbox();
    expect(fromSub.sandbox.sandboxId).toBe("sbx-created-by-subagent");
    await subagentMgr.releaseIdle({ skipIdleLeaseShorten: true });
    expect(subSetTimeout).not.toHaveBeenCalledWith(
      E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
    );

    // Parent now runs a tool -> re-reads Redis and adopts the subagent's sandbox.
    const fromParent = await parentMgr.getSandbox();
    expect(fromParent.sandbox.sandboxId).toBe("sbx-created-by-subagent");
    expect(parentCreate).not.toHaveBeenCalled();
    expect(parentConnect).toHaveBeenCalledTimes(1);
    await parentMgr.releaseIdle();

    // Case 2: Returning after 7 days (expired sandbox) when subagent acts first.
    fakeRedis.kv.set(
      "cloud_task_network:v1:chat:chat-sub-expired",
      JSON.stringify({
        userId: "user-sub-exp",
        chatId: "chat-sub-expired",
        taskKey: "tn_subexpsubexpsubexp11111",
        policy: { mode: "offline", allow: [] },
        workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
        approvedDestinations: [],
        deniedDestinations: [],
        explicitSelection: true,
        locked: true,
        verified: true,
        activeSandboxId: "sbx-expired-7d",
        activeSandboxCluster: "us",
        updatedAtMs: Date.now() - 8 * 24 * 60 * 60 * 1000,
      }),
    );

    const expMetadata = {
      purpose: ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
      taskUserID: "user-sub-exp",
      taskId: "tn_subexpsubexpsubexp11111",
      chatId: "chat-sub-expired",
    };
    const rebornHandle = {
      sandboxId: "sbx-reborn-by-subagent",
      getInfo: jest.fn(async () => ({
        sandboxId: "sbx-reborn-by-subagent",
        state: "running",
        metadata: expMetadata,
        network: offlineNet,
      })),
      updateNetwork: jest.fn(async () => {}),
      setTimeout: jest.fn(async () => {}),
      kill: jest.fn(async () => {}),
    } as unknown as Sandbox;

    // Both parent and subagent start seeded with the expired ID.
    const parentAfter7d = new IsolatedTaskSandboxManager({
      userId: "user-sub-exp",
      chatId: "chat-sub-expired",
      runId: "run-parent-7d",
      taskKey: "tn_subexpsubexpsubexp11111",
      policy: { mode: "offline", allow: [] },
      initialSandboxId: "sbx-expired-7d",
      initialSandboxCluster: "us",
      getSandboxInfo: async (id) => {
        expect(id).toBe("sbx-reborn-by-subagent");
        return {
          sandboxId: id,
          state: "running" as const,
          metadata: expMetadata,
          network: offlineNet,
        } as any;
      },
      connectSandbox: async (id) => {
        expect(id).toBe("sbx-reborn-by-subagent");
        return rebornHandle;
      },
      createSandbox: async () => {
        throw new Error(
          "Parent must adopt the replacement sandbox instead of creating another one",
        );
      },
    });

    const subagentAfter7d = new IsolatedTaskSandboxManager({
      userId: "user-sub-exp",
      chatId: "chat-sub-expired",
      runId: "run-subagent-7d",
      taskKey: "tn_subexpsubexpsubexp11111",
      policy: { mode: "offline", allow: [] },
      initialSandboxId: "sbx-expired-7d",
      initialSandboxCluster: "us",
      getSandboxInfo: async () => {
        throw Object.assign(new Error("Sandbox not found"), { status: 404 });
      },
      createSandbox: async () => rebornHandle,
    });

    const subRes = await subagentAfter7d.getSandbox();
    expect(subRes.sandbox.sandboxId).toBe("sbx-reborn-by-subagent");
    await subagentAfter7d.releaseIdle({ skipIdleLeaseShorten: true });

    const parentRes = await parentAfter7d.getSandbox();
    expect(parentRes.sandbox.sandboxId).toBe("sbx-reborn-by-subagent");
    await parentAfter7d.releaseIdle();
  });
});
