/**
 * @jest-environment node
 */

jest.mock("@e2b/code-interpreter", () => ({
  Sandbox: {
    create: jest.fn(),
    getInfo: jest.fn(),
    connect: jest.fn(),
    kill: jest.fn(),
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
  ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
  IsolatedTaskSandboxManager,
  TaskNetworkVerificationError,
} from "../isolated-task-sandbox";
import { IsolatedBrowserSandboxManager } from "../isolated-browser-sandbox";
import { createRequestNetworkAccessTool } from "../../request-network-access";
import type { ToolContext } from "@/types";

function createFakeRedis() {
  const kv = new Map<string, string>();
  return {
    kv,
    get: jest.fn(async (k: string) => kv.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => {
      kv.set(k, typeof v === "string" ? v : JSON.stringify(v));
      return "OK";
    }),
    del: jest.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (kv.delete(k)) n++;
      return n;
    }),
    eval: jest.fn(async (script: string, keys: string[], args: string[]) => {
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
});
