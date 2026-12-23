/** @jest-environment node */
import { Sandbox, Template } from "@e2b/code-interpreter";
import { readNetworkSettings } from "@/lib/cloud-network/service";

const mockIsolation = jest.fn(() => true);
jest.mock("@/lib/security/saved-login-runtime-isolation", () => ({
  hasSavedLoginRuntimeIsolation: () => mockIsolation(),
}));
jest.mock("@/lib/cloud-network/service", () => ({
  readNetworkSettings: jest.fn(),
}));
jest.mock("@e2b/code-interpreter", () => ({
  Sandbox: { create: jest.fn() },
  Template: { getTags: jest.fn() },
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
    kill: jest.MockedFunction<() => Promise<void>>;
    setTimeout: jest.MockedFunction<(ms: number) => Promise<void>>;
  };
}

describe("IsolatedBrowserSandboxManager", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsolation.mockReturnValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("includes the successful creation round trip in the settled cost", async () => {
    let now = 100;
    const manager = new IsolatedBrowserSandboxManager({
      userId: "owner",
      nowPerf: () => now,
      createSandbox: async () => {
        now += 750;
        return makeFakeSandbox();
      },
    });
    await manager.acquire();
    now += 250;
    await manager.kill();
    expect(manager.getUsage()).toEqual({
      runtimeMs: 1000,
      costDollars: 1000 * e2bCostPerMs(CLOUD_WORKSPACE_SIZES.standard),
    });
  });

  it("applies the owner's restricted policy and regional proxy at creation", async () => {
    const proxy = {
      address: "proxy.example.test:1080",
      username: "fixture",
      password: "fixture",
    };
    jest.replaceProperty(process, "env", {
      NODE_ENV: "test",
      E2B_EU_API_KEY: "fixture",
      E2B_EU_TEMPLATE: "browser-eu:stable",
      E2B_MANAGED_EGRESS_CLUSTERS: "eu",
      E2B_MANAGED_EGRESS_USERS: "user_1",
      E2B_MANAGED_EGRESS_EU_PROXY: JSON.stringify(proxy),
      E2B_MANAGED_EGRESS_DESTINATIONS: "*",
    });
    jest.mocked(readNetworkSettings).mockResolvedValueOnce({
      policy: { mode: "restricted", allow: ["app.example.test"] },
      revision: 1,
      status: "ready",
    });
    jest.mocked(Template.getTags).mockResolvedValueOnce([
      { tag: "default", buildId: "default-build", createdAt: new Date(0) },
      { tag: "stable", buildId: "stable-build", createdAt: new Date(0) },
    ]);
    jest.mocked(Sandbox.create).mockResolvedValueOnce(makeFakeSandbox());
    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_1",
      triggerRegion: "eu-central-1",
    });
    await manager.acquire();
    expect(Sandbox.create).toHaveBeenCalledWith(
      "browser-eu:stable-build",
      expect.objectContaining({
        metadata: expect.objectContaining({ template: "browser-eu:stable" }),
        network: {
          allowOut: ["app.example.test"],
          denyOut: ["0.0.0.0/0"],
          egressProxy: proxy,
          exposeLocalhostPorts: false,
        },
      }),
    );
    expect(Template.getTags).toHaveBeenCalledWith(
      "browser-eu",
      expect.objectContaining({ apiKey: "fixture", requestTimeoutMs: 10_000 }),
    );
    expect(readNetworkSettings).toHaveBeenCalledWith("user_1");
    await manager.kill();
  });

  it("does not retry without loopback protection on an unsupported template", async () => {
    jest.replaceProperty(process, "env", {
      NODE_ENV: "test",
      E2B_TEMPLATE: "browser",
    });
    jest.mocked(readNetworkSettings).mockResolvedValueOnce(null);
    jest
      .mocked(Template.getTags)
      .mockResolvedValueOnce([
        { tag: "default", buildId: "old-build", createdAt: new Date(0) },
      ]);
    jest
      .mocked(Sandbox.create)
      .mockRejectedValueOnce(new Error("unsupported envd"));
    const manager = new IsolatedBrowserSandboxManager({ userId: "user_1" });
    await expect(manager.acquire()).rejects.toThrow("unsupported envd");
    expect(Sandbox.create).toHaveBeenCalledTimes(1);
    expect(Sandbox.create).toHaveBeenCalledWith(
      "browser:old-build",
      expect.objectContaining({
        retries: 0,
        network: expect.objectContaining({ exposeLocalhostPorts: false }),
      }),
    );
    expect(manager.getUsage().runtimeMs).toBe(0);
  });

  it.each(["missing tag", "lookup failure"])(
    "does not create or bill a browser without a resolved build (%s)",
    async (failure) => {
      jest.replaceProperty(process, "env", {
        NODE_ENV: "test",
        E2B_TEMPLATE: "browser",
      });
      jest.mocked(readNetworkSettings).mockResolvedValueOnce(null);
      if (failure === "missing tag") {
        jest.mocked(Template.getTags).mockResolvedValueOnce([]);
      } else {
        jest
          .mocked(Template.getTags)
          .mockRejectedValueOnce(new Error("lookup failed"));
      }
      jest.mocked(Sandbox.create).mockResolvedValue(makeFakeSandbox());
      const manager = new IsolatedBrowserSandboxManager({ userId: "user_1" });
      await expect(manager.acquire()).rejects.toThrow(
        failure === "missing tag" ? "no verified build" : "lookup failed",
      );
      expect(Sandbox.create).not.toHaveBeenCalled();
      expect(manager.getUsage()).toEqual({ runtimeMs: 0, costDollars: 0 });
    },
  );

  it("never creates with open egress on a failed policy lookup", async () => {
    jest.replaceProperty(process, "env", { NODE_ENV: "test" });
    const error = new Error("settings unavailable");
    jest.mocked(readNetworkSettings).mockRejectedValueOnce(error);
    jest.mocked(Sandbox.create).mockResolvedValueOnce(makeFakeSandbox());
    const manager = new IsolatedBrowserSandboxManager({ userId: "user_1" });
    await expect(manager.acquire()).rejects.toBe(error);
    expect(Sandbox.create).not.toHaveBeenCalled();
  });

  it("rejects a cached acquisition when killed during lease renewal", async () => {
    const fake = makeFakeSandbox();
    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_1",
      createSandbox: async () => fake,
    });
    await manager.acquire();
    let finish!: () => void;
    fake.setTimeout.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const pending = manager.acquire();
    await manager.kill();
    finish();
    await expect(pending).rejects.toThrow("ended");
  });

  it("propagates a failed creation once and allows retry", async () => {
    const error = new Error("create failed");
    const fake = makeFakeSandbox();
    const createSandbox = jest
      .fn(async () => fake)
      .mockRejectedValueOnce(error);
    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_1",
      createSandbox,
    });
    await expect(manager.acquire()).rejects.toBe(error);
    // Let Node report any unhandled rejection from the pending creation cleanup.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(manager.acquire()).resolves.toBe(fake);
    await manager.kill();
  });

  it("stops billing at the last successful lease deadline, even after cleanup", async () => {
    let now = 0;
    const fake = makeFakeSandbox();
    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_1",
      createSandbox: async () => fake,
      nowPerf: () => now,
      nowWall: () => now,
    });
    await manager.acquire();
    now = 5 * 60_000;
    await manager.renewLease();
    now = 16 * 60_000;
    expect(manager.getUsage().runtimeMs).toBe(now);
    fake.setTimeout.mockRejectedValueOnce(new Error("not renewed"));
    await expect(manager.renewLease()).rejects.toThrow("not renewed");
    now = 25 * 60_000;
    const expected = {
      runtimeMs: 20 * 60_000,
      costDollars: 20 * 60_000 * e2bCostPerMs(CLOUD_WORKSPACE_SIZES.standard),
    };
    expect(manager.getUsage()).toEqual(expected);
    await manager.kill();
    expect(manager.getUsage()).toEqual(expected);
  });

  it("does not revive a sandbox after its initial 15 minute lease", async () => {
    let now = 0;
    const fake = makeFakeSandbox();
    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_1",
      createSandbox: async () => fake,
      nowPerf: () => now,
      nowWall: () => now,
    });
    await manager.acquire();
    now = 20 * 60_000;
    expect(manager.active).toBe(false);
    expect(manager.currentSandbox).toBeNull();
    await expect(manager.acquire()).rejects.toThrow("expired");
    expect(fake.setTimeout).not.toHaveBeenCalled();
    expect(manager.getUsage().runtimeMs).toBe(15 * 60_000);
  });

  it("enables runtime isolation by default and still enforces the pause gate when disabled", async () => {
    const actual = jest.requireActual(
      "@/lib/security/saved-login-runtime-isolation",
    ) as { hasSavedLoginRuntimeIsolation: () => boolean };
    expect(actual.hasSavedLoginRuntimeIsolation()).toBe(true);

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
    const fake = makeFakeSandbox("sbx_iso_1");
    const createSandbox = jest.fn(async () => fake);

    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_42",
      runId: "run_99",
      ttlMs: 10 * 60_000,
      maxLifetimeMs: 30 * 60_000,
      nowPerf: () => perfNow,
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

    // A full lease fits within the remaining lifetime.
    await manager.renewLease();
    expect(fake.setTimeout).toHaveBeenCalledWith(10 * 60_000);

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

  it.each([
    { ttlMs: 120 * 60_000, maxLifetimeMs: undefined, cap: 60 * 60_000 },
    { ttlMs: 15 * 60_000, maxLifetimeMs: 10 * 60_000, cap: 10 * 60_000 },
    { ttlMs: 60 * 60_000, maxLifetimeMs: 120 * 60_000, cap: 60 * 60_000 },
  ])(
    "bounds creation, renewal and billing for TTL $ttlMs and maximum $maxLifetimeMs",
    async ({ ttlMs, maxLifetimeMs, cap }) => {
      let now = 0;
      const fake = makeFakeSandbox();
      const createSandbox = jest.fn(async () => fake);
      const manager = new IsolatedBrowserSandboxManager({
        userId: "user_1",
        ttlMs,
        maxLifetimeMs,
        nowPerf: () => now,
        nowWall: () => now,
        createSandbox,
      });

      await manager.acquire();
      expect(createSandbox).toHaveBeenCalledWith(
        expect.objectContaining({ timeoutMs: cap }),
      );
      expect(manager.expiresAt).toBe(cap);
      now = cap / 2;
      await manager.renewLease();
      expect(fake.setTimeout).toHaveBeenCalledWith(cap / 2);
      now = cap + 1;
      await expect(manager.acquire()).rejects.toThrow("expired");
      expect(manager.getUsage().runtimeMs).toBe(cap);
    },
  );

  it("only requests whole seconds that fit inside the remaining lifetime", async () => {
    let now = 0;
    const fake = makeFakeSandbox();
    const createSandbox = jest.fn(async () => fake);
    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_1",
      ttlMs: 2_500,
      maxLifetimeMs: 3_500,
      nowPerf: () => now,
      createSandbox,
    });
    await manager.acquire();
    expect(createSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 2_000 }),
    );
    now = 1_750;
    await manager.renewLease();
    expect(fake.setTimeout).toHaveBeenCalledWith(1_000);
    now = 2_600;
    await manager.renewLease();
    expect(fake.setTimeout).toHaveBeenCalledTimes(1);
    now = 2_750;
    expect(manager.active).toBe(false);
    expect(manager.getUsage().runtimeMs).toBe(2_750);
    await manager.kill();
  });

  it.each([
    { ttlMs: 500 },
    { maxLifetimeMs: 250 },
    { ttlMs: Infinity },
    { maxLifetimeMs: NaN },
    { ttlMs: 0 },
    { maxLifetimeMs: -1 },
  ])("rejects invalid sandbox durations %p", (options) => {
    expect(
      () => new IsolatedBrowserSandboxManager({ userId: "user_1", ...options }),
    ).toThrow(RangeError);
  });

  it.each([-10, 0, 10])(
    "caps the provider lease at one hour when wall time shifts by %i minutes",
    async (shift) => {
      const start = 1_700_000_000_000;
      let elapsed = 0;
      let wallShift = 0;
      const fake = makeFakeSandbox();
      const manager = new IsolatedBrowserSandboxManager({
        userId: "user_1",
        nowPerf: () => 1_000 + elapsed,
        nowWall: () => start + elapsed + wallShift,
        createSandbox: async () => fake,
      });

      await manager.acquire();
      for (let minute = 10; minute <= 40; minute += 10) {
        elapsed = minute * 60_000;
        await manager.renewLease();
      }
      elapsed = 50 * 60_000;
      wallShift = shift * 60_000;
      await manager.renewLease();
      expect(fake.setTimeout).toHaveBeenLastCalledWith(10 * 60_000);
      expect(manager.active).toBe(true);
      expect(manager.expiresAt).toBe(start + 60 * 60_000);
      await manager.kill();
    },
  );

  it("rejects reacquisition at the hard cap despite a clock rollback", async () => {
    let elapsed = 0;
    let wallShift = 0;
    const fake = makeFakeSandbox("sbx_ttl");
    const manager = new IsolatedBrowserSandboxManager({
      userId: "user_1",
      ttlMs: 5 * 60_000,
      maxLifetimeMs: 10 * 60_000,
      nowPerf: () => elapsed,
      nowWall: () => 1_700_000_000_000 + elapsed + wallShift,
      createSandbox: async () => fake,
    });

    await manager.acquire();
    elapsed = 4 * 60_000;
    await manager.renewLease();
    elapsed = 8 * 60_000;
    wallShift = -5 * 60_000;
    await manager.renewLease();
    elapsed = 10 * 60_000;

    await expect(manager.acquire()).rejects.toThrow("expired");
    expect(fake.kill).toHaveBeenCalledTimes(1);
    expect(manager.getUsage().runtimeMs).toBe(10 * 60_000);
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
