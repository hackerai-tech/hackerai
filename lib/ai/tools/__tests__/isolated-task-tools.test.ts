/**
 * @jest-environment node
 */

jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(async () => {}),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
  },
}));
jest.mock("@/lib/db/actions", () => ({}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ query: async () => [], mutation: async () => {} }),
}));
jest.mock("@/lib/cloud-recovery/store", () => ({
  readFailures: jest.fn(async () => null),
}));
jest.mock("@/lib/cloud-network/service", () => ({
  ensureCloudNetwork: jest.fn(async () => {}),
  parseCloudNetworkSuboperation: jest.fn(),
}));
jest.mock("../utils/cloud-workspace-routing", () => ({
  resolveCloudWorkspaceRegion: jest.fn(async () => "us-east-1"),
}));
jest.mock("../utils/cloud-workspace-guard", () => ({
  ...jest.requireActual("../utils/cloud-workspace-guard"),
  readCloudWorkspaceState: jest.fn(async () => null),
}));
jest.mock("@e2b/code-interpreter", () => ({
  Sandbox: class {},
  CommandExitError: class extends Error {},
}));

import { createTools } from "..";
import type { IsolatedTaskNetworkController } from "../utils/isolated-task-sandbox";
import type { IsolatedBrowserSandboxManager } from "../utils/isolated-browser-sandbox";
import type { SandboxManager } from "@/types";

describe("createTools isolated task sandbox publication and billing", () => {
  test("publishes isolated VM acquisitions to current-sandbox state and bills task VM + browser VM independently", async () => {
    const fakeSandbox = {
      sandboxId: "sbx-isolated-billing",
      commands: { run: jest.fn() },
      files: { read: jest.fn(), write: jest.fn() },
    } as any;

    const fakeManager: SandboxManager = {
      getSandbox: jest.fn(async () => ({ sandbox: fakeSandbox })),
      setSandbox: jest.fn(),
      getSandboxInfo: jest.fn(() => ({ type: "cloud", provider: "e2b" })),
      getEffectivePreference: jest.fn(() => "e2b"),
      getSandboxType: jest.fn(() => "cloud"),
      isSandboxUnavailable: jest.fn(() => false),
      getSandboxUnavailableMessage: jest.fn(() => undefined),
      resetHealthFailures: jest.fn(),
      recordHealthFailure: jest.fn(() => false),
    };

    const fakeController = {
      userId: "user-1",
      chatId: "chat-1",
      runId: "run-1",
      taskKey: "tn_111111111111111111111111",
      policy: { mode: "restricted", allow: ["api.example.com"] },
      workspacePolicy: { mode: "unrestricted", allow: [] },
      sandboxManager: fakeManager,
      getApprovedDestinations: () => ["api.example.com"],
      getDeniedDestinations: () => [],
      isPolicyVerified: () => true,
      getStartupDurationMs: () => 500,
      getCounters: () => ({
        deniedAccessCount: 0,
        infraErrorCount: 0,
        approvalRequestedCount: 0,
        approvalApprovedCount: 0,
        approvalDeniedCount: 0,
      }),
      recordDeniedAccess: jest.fn(),
      recordInfraError: jest.fn(),
      recordApprovalRequested: jest.fn(),
      recordApprovalOutcome: jest.fn(),
      buildDesiredNetworkForCluster: jest.fn(),
      classifyRequestedDestination: jest.fn(),
      expandApprovedDestination: jest.fn(),
      recordDeniedDestination: jest.fn(),
      attachBrowserSync: jest.fn(),
      suspendForWait: jest.fn(async () => {}),
      resumeAfterWait: jest.fn(),
      releaseIdle: jest.fn(async () => {}),
      cleanup: jest.fn(async () => {}),
      getUsage: jest.fn(() => ({ runtimeMs: 1_000, costDollars: 0.05 })),
    } as unknown as IsolatedTaskNetworkController;

    const fakeBrowser = {
      getUsage: jest.fn(() => ({ runtimeMs: 100, costDollars: 0.005 })),
      kill: jest.fn(async () => {}),
      active: false,
      currentSandbox: null,
      expiresAt: null,
    } as unknown as IsolatedBrowserSandboxManager;

    const created = createTools(
      "user-1",
      "chat-1",
      { write: jest.fn() } as any,
      "agent",
      null,
      [],
      false,
      "msg-1",
      "e2b",
      undefined,
      undefined,
      undefined,
      "pro",
      undefined,
      "test-model",
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      "run-1",
      undefined,
      {
        isolatedTaskNetwork: fakeController,
        isolatedBrowserSandbox: fakeBrowser,
        projectFindingsEnabled: true,
      },
    );

    // 1. Acquiring the isolated VM publishes it through sandboxManager into
    // current-sandbox state (`getSandbox()`) while keeping persistent-workspace
    // lease release completely disabled.
    expect(created.getSandbox()).toBeNull();
    const acquired = await created.ensureSandbox();
    expect(acquired).toBe(fakeSandbox);
    expect(created.getSandbox()).toBe(fakeSandbox);
    expect(await created.releaseE2BSandboxIdleLease()).toBe(false);

    // 2. Task VM billing (1,000 ms) is NOT suppressed by browser VM usage (100 ms).
    const usage = await created.getSandboxSessionUsage();
    expect(usage.e2bRuntimeMs).toBeCloseTo(1_100, 5);
    expect(usage.e2bCostDollars).toBeCloseTo(0.055, 6);
    expect(usage.totalCostDollars).toBeCloseTo(0.055, 6);

    // 3. Wait suspension/resumption delegates cleanly to the isolated task VM.
    await created.suspendE2BSandboxLeaseForWait();
    expect(fakeController.suspendForWait).toHaveBeenCalledTimes(1);
    created.resumeE2BSandboxLeaseAfterWait();
    expect(fakeController.resumeAfterWait).toHaveBeenCalledTimes(1);
  });

  // Taking control needs a public address, which limited sandboxes don't have.
  test.each([
    ["offline", false],
    ["ask_before_connecting", false],
    ["restricted", false],
    ["internet", true],
  ] as const)("in %s mode, offers browser takeover: %s", (mode, offered) => {
    const created = createTools(
      "user-1",
      "chat-1",
      { write: jest.fn() } as any,
      "agent",
      null,
      [],
      false,
      "msg-1",
      "e2b",
      undefined,
      undefined,
      undefined,
      "pro",
      undefined,
      "test-model",
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      "run-1",
      undefined,
      {
        isolatedTaskNetwork: {
          policy: { mode, allow: [] },
          sandboxManager: {
            getSandboxInfo: () => ({ type: "cloud", provider: "e2b" }),
            getEffectivePreference: () => "e2b",
            getSandboxType: () => "cloud",
            isSandboxUnavailable: () => false,
          } as unknown as SandboxManager,
          getApprovedDestinations: () => [],
          getDeniedDestinations: () => [],
          isPolicyVerified: () => true,
        } as unknown as IsolatedTaskNetworkController,
        isolatedBrowserSandbox: {} as IsolatedBrowserSandboxManager,
        projectFindingsEnabled: true,
      },
    );
    expect("browser_handoff" in created.tools).toBe(offered);
    expect(created.tools).toHaveProperty("run_terminal_cmd");
  });
});
