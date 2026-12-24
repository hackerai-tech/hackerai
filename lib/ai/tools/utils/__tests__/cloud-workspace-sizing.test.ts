/** @jest-environment node */
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(async () => {}),
}));
jest.mock("@/lib/cloud-recovery/store", () => ({
  recordResumeFailure: jest.fn(async () => {}),
  clearResumeFailures: jest.fn(async () => {}),
}));
jest.mock("@/lib/cloud-network/service", () => ({
  readNetworkSettings: jest.fn(async () => null),
}));
jest.mock("@e2b/code-interpreter", () => {
  class SandboxError extends Error {
    constructor(
      message: string,
      readonly statusCode?: number,
    ) {
      super(message);
    }
  }
  return {
    Template: {
      getTags: jest.fn(async () => [
        { tag: "default", buildId: "legacy-build" },
      ]),
    },
    Sandbox: class {
      static list = jest.fn();
      static connect = jest.fn();
      static getInfo = jest.fn();
      static create = jest.fn();
    },
    SandboxError,
    TimeoutError: class extends SandboxError {},
    NotFoundError: class extends SandboxError {},
    AuthenticationError: class extends SandboxError {},
    NotEnoughSpaceError: class extends SandboxError {},
    RateLimitError: class extends SandboxError {},
    TemplateError: class extends SandboxError {},
    InvalidArgumentError: class extends SandboxError {},
    CommandExitError: class extends SandboxError {},
  };
});
jest.mock("../cloud-workspace-guard", () => ({
  ...jest.requireActual("../cloud-workspace-guard"),
  readCloudWorkspaceState: jest.fn(async () => ({
    version: 1,
    phase: "provisioning",
    step: "reserved",
    token: "creation",
    region: "us-east-1",
  })),
}));
jest.mock("../e2b-temp-storage-guard", () => ({
  guardWorkspaceTempStorage: jest.fn(async () => {}),
}));
jest.mock("../cloud-workspace-identity", () => ({
  ...jest.requireActual("../cloud-workspace-identity"),
  listWorkspaceInventory: jest.fn(async () => []),
  startWorkspaceCreation: jest.fn(async (_user, reserved) => ({
    ...reserved,
    step: "creating",
  })),
  finishWorkspaceCreation: jest.fn(async () => {}),
}));
const event = jest.fn();
jest.mock("@/lib/posthog/server", () => ({
  ...jest.requireActual("@/lib/posthog/server"),
  phLogger: {
    event: (...args: unknown[]) => event(...args),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));
const convexQuery = jest.fn();
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ query: convexQuery }),
}));
// Only the sizing state lives in Redis on this path.
const hashes = new Map<string, Record<string, number>>();
const redis = {
  hgetall: jest.fn(async (key: string) => hashes.get(key) ?? null),
  pipeline() {
    const ops: Array<() => void> = [];
    const chain = {
      hset(key: string, fields: Record<string, number>) {
        ops.push(() => hashes.set(key, { ...hashes.get(key), ...fields }));
        return chain;
      },
      expire: () => chain,
      exec: async () => ops.forEach((op) => op()),
    };
    return chain;
  },
};
jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: () => redis,
}));

import { Sandbox, SandboxError } from "@e2b/code-interpreter";
import { startWorkspaceCreation } from "../cloud-workspace-identity";
import { ensureSandboxConnection } from "../sandbox";
import {
  cloudWorkspaceSizeStateKey,
  observeWorkspaceMemory,
  observeWorkspaceMemoryAtRunEnd,
} from "../cloud-workspace-sizing";
import { getE2BSandboxBilledResources } from "../e2b-workspace-size";

const api = Sandbox as unknown as Record<
  "list" | "connect" | "getInfo" | "create",
  jest.Mock
>;
const standard = { cpuCount: 4, memoryMB: 4096 };
const performance = { cpuCount: 4, memoryMB: 8192 };
const settled = () => new Promise((resolve) => setImmediate(resolve));

function workspace(
  resources = standard,
  options: { oomKills?: number; peakBytes?: number } = {},
) {
  return {
    sandboxId: "sandbox-1",
    getInfo: jest.fn(async () => ({ sandboxId: "sandbox-1", ...resources })),
    commands: {
      run: jest.fn(async () => ({ stdout: `${options.oomKills ?? 0}\n` })),
    },
    getMetrics: jest.fn(async () =>
      options.peakBytes === undefined
        ? []
        : [{ memUsed: options.peakBytes / 2 }, { memUsed: options.peakBytes }],
    ),
  };
}

const listed = (state: "running" | "paused", resources = standard) =>
  api.list.mockReturnValue({
    nextItems: jest.fn(async () => [
      {
        sandboxId: "sandbox-1",
        state,
        ...resources,
        metadata: {
          userID: "user-1",
          template: "terminal-agent-sandbox",
          e2bCluster: "us",
          sandboxVersion: "v12",
        },
      },
    ]),
  });

const acquire = () =>
  ensureSandboxConnection({ userID: "user-1", setSandbox: jest.fn() });

// E2B's texts, recorded against fixed-size dev builds on 2026-12-09.
const fixedSizeRefusal = (
  message = "400: cpuCount 8 is not available: the template is not resizable and runs its cpuCount 4",
) => new SandboxError(message, 400);

beforeAll(() => {
  process.env.CONVEX_SERVICE_ROLE_KEY = "test-service-key";
});
afterAll(() => {
  delete process.env.CONVEX_SERVICE_ROLE_KEY;
});

beforeEach(() => {
  jest.clearAllMocks();
  hashes.clear();
  convexQuery.mockResolvedValue({ size: "standard" });
});

describe("resuming an existing workspace", () => {
  it("resumes a paused workspace at Performance and charges it once E2B confirms the size", async () => {
    convexQuery.mockResolvedValue({ size: "performance" });
    listed("paused");
    const resumed = workspace(performance);
    let confirm!: () => void;
    resumed.getInfo.mockImplementation(
      () =>
        new Promise((resolve) => {
          confirm = () => resolve({ sandboxId: "sandbox-1", ...performance });
        }),
    );
    api.connect.mockResolvedValue(resumed);

    await acquire();

    expect(api.connect).toHaveBeenCalledTimes(1);
    expect(api.connect.mock.calls[0][1]).toMatchObject({
      onResume: performance,
    });
    // E2B ignores a size while another request is resuming the workspace,
    // so the larger rate waits for the confirmed size.
    expect(getE2BSandboxBilledResources(resumed)).toEqual(standard);
    confirm();
    await settled();
    expect(getE2BSandboxBilledResources(resumed)).toEqual(performance);
    expect(event).toHaveBeenCalledWith(
      "cloud_workspace_resized",
      expect.objectContaining({ applied: true }),
    );
  });

  it("keeps charging the size E2B kept when it ignored the requested one", async () => {
    convexQuery.mockResolvedValue({ size: "performance" });
    listed("paused");
    const resumed = workspace(standard);
    api.connect.mockResolvedValue(resumed);

    await acquire();
    await settled();

    expect(getE2BSandboxBilledResources(resumed)).toEqual(standard);
    expect(event).toHaveBeenCalledWith(
      "cloud_workspace_resized",
      expect.objectContaining({ applied: false }),
    );
  });

  it.each([
    ["at the selected size", standard],
    ["with memory retained after a downgrade", performance],
  ])(
    "resumes a paused workspace %s without reading sizing state first",
    async (_case, resources) => {
      listed("paused", resources);
      const resumed = workspace(resources);
      const sizeStateReads = () =>
        redis.hgetall.mock.calls.filter(
          ([key]) => key === cloudWorkspaceSizeStateKey("sandbox-1"),
        ).length;
      let readsBeforeConnect: number | undefined;
      api.connect.mockImplementation(async () => {
        readsBeforeConnect = sizeStateReads();
        return resumed;
      });

      await acquire();
      await settled();

      expect(readsBeforeConnect).toBe(0);
      expect(api.connect).toHaveBeenCalledTimes(1);
      expect(api.connect.mock.calls[0][1]).not.toHaveProperty("onResume");
      // Memory observation still reads the state once connected.
      expect(resumed.commands.run).toHaveBeenCalled();
      expect(sizeStateReads()).toBe(1);
      expect(getE2BSandboxBilledResources(resumed)).toEqual(standard);
    },
  );

  it("ignores legacy growth requests for a Standard workspace", async () => {
    hashes.set(cloudWorkspaceSizeStateKey("sandbox-1"), {
      grow_memory: 1,
      oom_kills: 2,
    });
    listed("paused");
    const resumed = workspace(standard, { oomKills: 2 });
    api.connect.mockResolvedValue(resumed);

    await acquire();
    await settled();

    expect(api.connect.mock.calls[0][1]).not.toHaveProperty("onResume");
    expect(getE2BSandboxBilledResources(resumed)).toEqual(standard);
  });

  it.each([
    ["fixed", fixedSizeRefusal()],
    [
      "memory",
      fixedSizeRefusal(
        "400: memoryMB 8192 is not available: the template's memory cannot grow and is 4096 MiB",
      ),
    ],
  ])(
    "resumes an older fixed-size workspace at its own size and stops asking (%s)",
    async (_reason, refusal) => {
      convexQuery.mockResolvedValue({ size: "performance" });
      listed("paused");
      const resumed = workspace(standard);
      api.connect.mockRejectedValueOnce(refusal).mockResolvedValue(resumed);

      await expect(acquire()).resolves.toEqual({ sandbox: resumed });

      expect(api.connect).toHaveBeenCalledTimes(2);
      expect(api.connect.mock.calls[0][1]).toHaveProperty("onResume");
      expect(api.connect.mock.calls[1][1]).not.toHaveProperty("onResume");
      expect(getE2BSandboxBilledResources(resumed)).toEqual(standard);
      expect(event).toHaveBeenCalledWith(
        "cloud_workspace_resize_refused",
        expect.objectContaining({ refusal: "fixed_size_template" }),
      );

      api.connect.mockClear();
      await acquire();
      expect(api.connect).toHaveBeenCalledTimes(1);
      expect(api.connect.mock.calls[0][1]).not.toHaveProperty("onResume");
    },
  );

  it("does not resume again when a sized resume fails for another reason", async () => {
    convexQuery.mockResolvedValue({ size: "performance" });
    listed("paused");
    api.connect.mockRejectedValue(new SandboxError("502: bad gateway", 502));

    await expect(acquire()).rejects.toThrow();

    // The failed resume may have started; only a refusal is safe to repeat.
    expect(api.connect).toHaveBeenCalledTimes(1);
    expect(api.connect.mock.calls[0][1]).toHaveProperty(
      "onResume",
      performance,
    );
  });

  it("does not upgrade Standard after an out-of-memory kill in the run", async () => {
    api.list.mockReturnValue({ nextItems: jest.fn(async () => []) });
    const created = workspace(standard);
    api.create.mockResolvedValue(created);
    await acquire();
    await settled();

    // A process in the run is killed for lack of memory; the run then ends.
    created.commands.run.mockResolvedValue({ stdout: "1\n" });
    await observeWorkspaceMemoryAtRunEnd("user-1", created);

    listed("paused");
    api.connect.mockResolvedValue(workspace(standard));
    await acquire();
    expect(api.connect.mock.calls[0][1]).not.toHaveProperty("onResume");
  });

  it("caps a running workspace's charge at the selected size", async () => {
    listed("running", performance);
    const running = workspace(performance);
    api.connect.mockResolvedValue(running);

    await acquire();

    expect(api.connect.mock.calls[0][1]).not.toHaveProperty("onResume");
    expect(getE2BSandboxBilledResources(running)).toEqual(standard);
  });

  it("uses the size lookup its caller already started", async () => {
    listed("paused");
    api.connect.mockResolvedValue(workspace(performance));

    await ensureSandboxConnection(
      { userID: "user-1", setSandbox: jest.fn() },
      { workspaceSize: Promise.resolve("performance") },
    );

    expect(api.connect.mock.calls[0][1]).toMatchObject({
      onResume: performance,
    });
    expect(convexQuery).not.toHaveBeenCalled();
  });

  it.each([
    ["fails", () => Promise.reject(new Error("offline"))],
    ["never answers", () => new Promise(() => {})],
  ])(
    "resumes and charges at Standard when the size lookup %s",
    async (_case, lookup) => {
      jest.useFakeTimers({ doNotFake: ["setImmediate"] });
      try {
        convexQuery.mockImplementation(lookup);
        listed("paused");
        const resumed = workspace(standard);
        api.connect.mockResolvedValue(resumed);

        const acquired = acquire();
        await jest.advanceTimersByTimeAsync(3_000);
        await expect(acquired).resolves.toEqual({ sandbox: resumed });

        expect(api.connect).toHaveBeenCalledTimes(1);
        expect(api.connect.mock.calls[0][1]).not.toHaveProperty("onResume");
        expect(getE2BSandboxBilledResources(resumed)).toEqual(standard);
      } finally {
        jest.useRealTimers();
      }
    },
  );
});

describe("creating a workspace", () => {
  beforeEach(() =>
    api.list.mockReturnValue({ nextItems: jest.fn(async () => []) }),
  );

  it("creates at Performance when selected", async () => {
    convexQuery.mockResolvedValue({ size: "performance" });
    const created = workspace(performance);
    api.create.mockResolvedValue(created);

    await acquire();

    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create.mock.calls[0][1]).toMatchObject(performance);
    expect(getE2BSandboxBilledResources(created)).toEqual(performance);
  });

  it("creates at the template's size once after a size refusal", async () => {
    convexQuery.mockResolvedValue({ size: "performance" });
    const created = workspace(standard);
    api.create
      .mockRejectedValueOnce(fixedSizeRefusal())
      .mockResolvedValue(created);

    await acquire();

    expect(startWorkspaceCreation).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledTimes(2);
    expect(api.create.mock.calls[1][1]).not.toHaveProperty("cpuCount");
    expect(api.create.mock.calls[1][1]).not.toHaveProperty("memoryMB");
    expect(getE2BSandboxBilledResources(created)).toEqual(standard);
  });

  it.each([false, true])(
    "labels the size fallback call by the signal observed at it (aborted: %s)",
    async (abortDuringRefusal) => {
      convexQuery.mockResolvedValue({ size: "performance" });
      const controller = new AbortController();
      const reason = "PRIVATE_ABORT_REASON";
      const created = workspace(standard);
      api.create
        .mockImplementationOnce(async () => {
          if (abortDuringRefusal) controller.abort(reason);
          throw fixedSizeRefusal();
        })
        .mockImplementationOnce(async (_template, { signal }) => {
          if (signal.aborted) throw signal.reason;
          return created;
        });
      const steps: string[] = [];
      const log = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        const result = ensureSandboxConnection(
          { userID: "user-1", setSandbox: jest.fn() },
          {
            signal: controller.signal,
            reportCreateStep: (step) => steps.push(step),
          },
        );
        if (abortDuringRefusal) await expect(result).rejects.toBe(reason);
        else await expect(result).resolves.toEqual({ sandbox: created });
      } finally {
        log.mockRestore();
      }

      expect(api.create).toHaveBeenCalledTimes(2);
      expect(steps).toEqual(
        abortDuringRefusal
          ? [
              "reservation_transition",
              "create_invoked_signal_live",
              "size_fallback_invoked_signal_aborted",
            ]
          : [
              "reservation_transition",
              "create_invoked_signal_live",
              "size_fallback_invoked_signal_live",
              "binding_finalize",
              "binding_persisted",
            ],
      );
    },
  );

  it("never repeats a create whose outcome is unknown", async () => {
    convexQuery.mockResolvedValue({ size: "performance" });
    api.create.mockRejectedValue(new SandboxError("502: bad gateway", 502));

    await expect(acquire()).rejects.toThrow();
    expect(api.create).toHaveBeenCalledTimes(1);
  });
});

describe("observing memory", () => {
  const key = cloudWorkspaceSizeStateKey("sandbox-1");
  const now = Date.UTC(2026, 11, 9);

  it("reports peak use without scheduling automatic growth", async () => {
    hashes.set(key, { oom_kills: 1 });
    const sandbox = workspace(standard, {
      oomKills: 3,
      peakBytes: 4000 * 2 ** 20,
    });

    await observeWorkspaceMemory("user-1", sandbox, "standard", standard, now);

    expect(hashes.get(key)).toMatchObject({ oom_kills: 3 });
    expect(event).toHaveBeenCalledWith(
      "cloud_workspace_memory_observed",
      expect.objectContaining({
        new_oom_kills: 2,
        peak_memory_used_mb: 4000,
      }),
    );
  });

  it("counts kills after a cold boot restarted the counter", async () => {
    hashes.set(key, { oom_kills: 5 });
    await observeWorkspaceMemory(
      "user-1",
      workspace(standard, { oomKills: 1 }),
      "standard",
      standard,
      now,
    );
    expect(hashes.get(key)).toMatchObject({ oom_kills: 1 });
  });

  it("stays quiet for a standard workspace without new kills", async () => {
    hashes.set(key, { oom_kills: 2 });
    await observeWorkspaceMemory(
      "user-1",
      workspace(standard, { oomKills: 2 }),
      "standard",
      standard,
      now,
    );
    expect(hashes.get(key)).toEqual({ oom_kills: 2 });
    expect(event).not.toHaveBeenCalled();
  });

  it("reports a larger workspace's peak memory at most daily", async () => {
    const sandbox = workspace(performance, { peakBytes: 5 * 2 ** 30 });
    await observeWorkspaceMemory(
      "user-1",
      sandbox,
      "performance",
      performance,
      now,
    );
    await observeWorkspaceMemory(
      "user-1",
      sandbox,
      "performance",
      performance,
      now + 60 * 60 * 1000,
    );
    expect(event).toHaveBeenCalledTimes(1);
    expect(event).toHaveBeenCalledWith(
      "cloud_workspace_memory_observed",
      expect.objectContaining({
        peak_memory_used_mb: 5120,
      }),
    );
    await observeWorkspaceMemory(
      "user-1",
      sandbox,
      "performance",
      performance,
      now + 25 * 60 * 60 * 1000,
    );
    expect(event).toHaveBeenCalledTimes(2);
  });

  it("ignores unreadable kill counts", async () => {
    const sandbox = workspace(standard);
    sandbox.commands.run.mockResolvedValue({ stdout: "" });
    await observeWorkspaceMemory("user-1", sandbox, "standard", standard, now);
    sandbox.commands.run.mockRejectedValue(new Error("unreachable"));
    await observeWorkspaceMemory("user-1", sandbox, "standard", standard, now);
    expect(hashes.size).toBe(0);
    expect(event).not.toHaveBeenCalled();
  });
});
