/** @jest-environment node */
import type { Sandbox } from "@e2b/code-interpreter";

const mockIsolation = jest.fn(() => true);
jest.mock("@/lib/security/saved-login-runtime-isolation", () => ({
  hasSavedLoginRuntimeIsolation: () => mockIsolation(),
}));

import {
  ISOLATED_BROWSER_SANDBOX_PURPOSE,
  IsolatedBrowserSandboxManager,
} from "../isolated-browser-sandbox";
import { e2bCostPerMs } from "../e2b-cost";
import { CLOUD_WORKSPACE_SIZES } from "../e2b-workspace-size";

function makeFakeSandbox(sandboxId = "sbx_browser_1") {
  return {
    sandboxId,
    kill: jest.fn(async () => undefined),
    setTimeout: jest.fn(async () => undefined),
    commands: { run: jest.fn(async () => ({ exitCode: 0, stdout: "" })) },
  } as unknown as Sandbox & {
    kill: jest.Mock<() => Promise<void>>;
    setTimeout: jest.Mock<(ms: number) => Promise<void>>;
  };
}

describe("IsolatedBrowserSandboxManager", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsolation.mockReturnValue(true);
  });

  it("keeps the pause gate enforced when hasSavedLoginRuntimeIsolation is false", async () => {
    const actual = jest.requireActual(
      "@/lib/security/saved-login-runtime-isolation",
    ) as { hasSavedLoginRuntimeIsolation: () => boolean };
    expect(actual.hasSavedLoginRuntimeIsolation()).toBe(false);

    mockIsolation.mockReturnValue(false);
    const createSandbox = jest.fn(async () => makeFakeSandbox());
    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_1",
      runId: "run_1",
      createSandbox,
    });

    await expect(manager.acquire()).rejects.toThrow("not enabled");
    expect(createSandbox).not.toHaveBeenCalled();
    expect(manager.getUsage()).toEqual({ runtimeMs: 0, costDollars: 0 });
  });

  it("is strictly lazy with zero VM cost until acquired, and omits metadata.userID", async () => {
    let perfNow = 1000;
    let wallNow = 1_700_000_000_000;
    const fake = makeFakeSandbox("sbx_iso_1");
    const createSandbox = jest.fn(async () => fake);

    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_42",
      runId: "run_99",
      ttlMs: 10 * 60_000,
      maxLifetimeMs: 30 * 60_000,
      nowPerf: () => perfNow,
      nowWall: () => wallNow,
      createSandbox,
    });

    // Regular browsing never touches the manager: zero create, zero cost.
    expect(manager.active).toBe(false);
    expect(manager.getUsage()).toEqual({ runtimeMs: 0, costDollars: 0 });
    expect(createSandbox).not.toHaveBeenCalled();

    // Concurrent acquires share a single ephemeral VM.
    const [first, second] = await Promise.all([
      manager.acquire(),
      manager.acquire(),
    ]);
    expect(first).toBe(fake);
    expect(second).toBe(fake);
    expect(createSandbox).toHaveBeenCalledTimes(1);

    const createArgs = createSandbox.mock.calls[0]?.[0];
    expect(createArgs?.timeoutMs).toBe(10 * 60_000);
    expect(createArgs?.metadata).toMatchObject({
      purpose: ISOLATED_BROWSER_SANDBOX_PURPOSE,
      browserUserID: "user_42",
      runId: "run_99",
      secure: "true",
    });
    // Must never set metadata.userID so workspace discovery cannot adopt it.
    expect(createArgs?.metadata).not.toHaveProperty("userID");

    // Advance runtime by 120 seconds and verify cost accounting.
    perfNow += 120_000;
    const liveUsage = manager.getUsage();
    expect(liveUsage.runtimeMs).toBe(120_000);
    expect(liveUsage.costDollars).toBeCloseTo(
      120_000 * e2bCostPerMs(CLOUD_WORKSPACE_SIZES.standard),
      10,
    );

    // Renewing lease caps timeout at remaining lifetime.
    wallNow += 25 * 60_000;
    await manager.renewLease();
    expect(fake.setTimeout).toHaveBeenCalledWith(5 * 60_000);

    // Kill settles runtime and is idempotent.
    perfNow += 30_000;
    await manager.kill();
    await manager.kill();
    expect(fake.kill).toHaveBeenCalledTimes(1);
    expect(manager.active).toBe(false);

    // Further clock progression after kill adds no more billable time.
    perfNow += 60_000;
    expect(manager.getUsage().runtimeMs).toBe(150_000);
    expect(manager.getUsage().costDollars).toBeCloseTo(
      150_000 * e2bCostPerMs(CLOUD_WORKSPACE_SIZES.standard),
      10,
    );
  });

  it("kills the browser VM when its hard TTL expires", async () => {
    let wallNow = 1_700_000_000_000;
    const fake = makeFakeSandbox("sbx_ttl");
    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_1",
      ttlMs: 5 * 60_000,
      maxLifetimeMs: 10 * 60_000,
      nowWall: () => wallNow,
      createSandbox: async () => fake,
    });

    await manager.acquire();
    wallNow += 10 * 60_000 + 1;

    await expect(manager.acquire()).rejects.toThrow("expired");
    expect(fake.kill).toHaveBeenCalledTimes(1);
  });

  it("kills a sandbox immediately if kill() races with in-flight creation", async () => {
    let resolveCreate!: (sbx: Sandbox) => void;
    const fake = makeFakeSandbox("sbx_race");
    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_1",
      createSandbox: () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    });

    const acquirePromise = manager.acquire();
    const killPromise = manager.kill();
    resolveCreate(fake);

    await expect(acquirePromise).rejects.toThrow("ended");
    await killPromise;
    expect(fake.kill).toHaveBeenCalledTimes(1);
  });
});
