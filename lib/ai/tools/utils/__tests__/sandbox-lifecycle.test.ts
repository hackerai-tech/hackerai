jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(async () => {}),
}));
import { getE2BSandboxVersion } from "../e2b-sandbox-version";
jest.mock("@/lib/cloud-recovery/store", () => ({
  recordResumeFailure: jest.fn(async () => {}),
  clearResumeFailures: jest.fn(async () => {}),
}));
import { recordResumeFailure } from "@/lib/cloud-recovery/store";
jest.mock("@/lib/cloud-network/service", () => ({
  readNetworkSettings: jest.fn(async () => null),
  ensureCloudNetwork: jest.fn(async () => {}),
}));
jest.mock("@e2b/code-interpreter", () => {
  class E2BError extends Error {}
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
      static kill = jest.fn();
    },
    SandboxError: E2BError,
    TimeoutError: class extends E2BError {},
    NotFoundError: class extends E2BError {},
    AuthenticationError: class extends E2BError {},
    NotEnoughSpaceError: class extends E2BError {},
    RateLimitError: class extends E2BError {},
    TemplateError: class extends E2BError {},
    InvalidArgumentError: class extends E2BError {},
    CommandExitError: class extends E2BError {},
  };
});

// This suite tests E2B's provider lease timing. Registration/fencing and the
// refusal to extend unregistered clients are exercised in cloud-workspace-guard.
jest.mock("../cloud-workspace-guard", () => ({
  ...jest.requireActual("../cloud-workspace-guard"),
  assertCloudWorkspaceAvailable: jest.fn(async () => {}),
  refreshE2BWorkspaceLease: jest.fn(async () => {}),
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
import { guardWorkspaceTempStorage } from "../e2b-temp-storage-guard";

jest.mock("../cloud-workspace-identity", () => ({
  ...jest.requireActual("../cloud-workspace-identity"),
  listWorkspaceInventory: jest.fn(async () => []),
  startWorkspaceCreation: jest.fn(async (_user, reserved) => ({
    ...reserved,
    step: "creating",
  })),
  finishWorkspaceCreation: jest.fn(async () => {}),
}));
import {
  finishWorkspaceCreation,
  listWorkspaceInventory,
  startWorkspaceCreation,
  workspaceBinding,
} from "../cloud-workspace-identity";
import { readCloudWorkspaceState } from "../cloud-workspace-guard";
import { readNetworkSettings } from "@/lib/cloud-network/service";
import {
  Sandbox,
  Template,
  SandboxError,
  TimeoutError,
  NotFoundError,
  AuthenticationError,
  TemplateError,
  InvalidArgumentError,
} from "@e2b/code-interpreter";
import {
  BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
  E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
  E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS,
  E2B_SANDBOX_LEASE_REQUEST_TIMEOUT_MS,
  ensureSandboxConnection,
  releaseE2BSandboxIdleLeaseBestEffort,
  refreshE2BSandboxLease,
  startE2BSandboxLeaseHeartbeat,
  withE2BSandboxLeaseHeartbeat,
} from "../sandbox";
import {
  CloudAcquisitionBudget,
  CloudAcquisitionTimeoutError,
} from "../cloud-acquisition-budget";
import { DefaultSandboxManager } from "../sandbox-manager";
import { E2BRegionUnavailableError } from "../e2b-cluster";

type MockSandboxApi = {
  list: jest.Mock;
  connect: jest.Mock;
  getInfo: jest.Mock;
  create: jest.Mock;
  kill: jest.Mock;
};

const sandboxApi = Sandbox as unknown as MockSandboxApi;

const listSandbox = (
  overrides: Partial<{
    sandboxId: string;
    state: "running" | "paused";
    metadata: Record<string, string>;
  }> = {},
) => {
  sandboxApi.list.mockReturnValue({
    nextItems: jest.fn(async () => [
      {
        sandboxId: "sandbox-1",
        state: "running",
        metadata: { sandboxVersion: "v12" },
        ...overrides,
      },
    ]),
  });
};

describe("E2B sandbox lease lifecycle", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(readCloudWorkspaceState).mockResolvedValue({
      version: 1,
      phase: "provisioning",
      step: "reserved",
      token: "creation",
      region: "us-east-1",
    });
    (Template.getTags as jest.Mock).mockResolvedValue([
      { tag: "default", buildId: "legacy-build" },
    ]);
    process.env = { ...originalEnv };
    delete process.env.E2B_EU_API_KEY;
    delete process.env.E2B_EU_DOMAIN;
    delete process.env.E2B_EU_TEMPLATE;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it.each(["discovery", "connect", "create"] as const)(
    "identifies a stalled E2B %s without replacing or publishing the workspace",
    async (stage) => {
      jest.useFakeTimers();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const setSandbox = jest.fn();
      let finish!: (value: any) => void;
      const pending = new Promise((resolve) => {
        finish = resolve;
      });
      if (stage === "discovery") {
        sandboxApi.list.mockReturnValue({ nextItems: jest.fn(() => pending) });
      } else if (stage === "connect") {
        listSandbox();
        sandboxApi.connect.mockReturnValueOnce(pending);
      } else {
        sandboxApi.list.mockReturnValue({ nextItems: jest.fn(async () => []) });
        sandboxApi.create.mockReturnValueOnce(pending);
      }
      try {
        const result = new CloudAcquisitionBudget()
          .run(
            (signal, reportStage) =>
              ensureSandboxConnection(
                { userID: "user-1", setSandbox },
                { signal, reportStage },
              ),
            { userId: "user-1" },
          )
          .catch((error) => error);
        await jest.advanceTimersByTimeAsync(30_000);
        expect(await result).toMatchObject({ acquisitionStage: stage });
        finish(stage === "discovery" ? [] : { sandboxId: "late-sandbox" });
        await jest.advanceTimersByTimeAsync(1);
        expect(setSandbox).not.toHaveBeenCalled();
        expect(sandboxApi.kill).not.toHaveBeenCalled();
        if (stage !== "create")
          expect(sandboxApi.create).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("passes cancellation to E2B and neither publishes nor replaces a late reconnect", async () => {
    listSandbox();
    let complete!: (sandbox: Sandbox) => void;
    sandboxApi.connect.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    const controller = new AbortController();
    const publish = jest.fn();
    const result = ensureSandboxConnection(
      { userID: "user-1", setSandbox: publish },
      { signal: controller.signal },
    ).catch((error) => error);
    // Let discovery settle and connect begin.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(sandboxApi.connect).toHaveBeenCalledWith(
      "sandbox-1",
      expect.objectContaining({ signal: controller.signal }),
    );
    const reason = new Error("deadline expired");
    controller.abort(reason);
    complete({ sandboxId: "sandbox-1" } as Sandbox);
    expect(await result).toBe(reason);
    expect(publish).not.toHaveBeenCalled();
    expect(sandboxApi.create).not.toHaveBeenCalled();
    expect(sandboxApi.kill).not.toHaveBeenCalled();
  });

  it("always refreshes the same fixed cloud lease", async () => {
    const setTimeout = jest.fn(async () => undefined);
    const sandbox = { setTimeout } as unknown as Sandbox;

    const timeoutMs = await refreshE2BSandboxLease(sandbox);

    expect(timeoutMs).toBe(BASH_SANDBOX_AUTOPAUSE_TIMEOUT);
    expect(setTimeout).toHaveBeenCalledWith(BASH_SANDBOX_AUTOPAUSE_TIMEOUT, {
      requestTimeoutMs: E2B_SANDBOX_LEASE_REQUEST_TIMEOUT_MS,
    });
  });

  it("shortens the idle lease without pausing or killing the sandbox", async () => {
    const setTimeout = jest.fn(async () => undefined);
    const sandbox = {
      sandboxId: "sandbox-1",
      setTimeout,
      pause: jest.fn(),
      kill: jest.fn(),
    } as unknown as Sandbox;

    await expect(releaseE2BSandboxIdleLeaseBestEffort(sandbox)).resolves.toBe(
      true,
    );

    expect(setTimeout).toHaveBeenCalledWith(
      E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
      { requestTimeoutMs: E2B_SANDBOX_LEASE_REQUEST_TIMEOUT_MS },
    );
    expect(
      (sandbox as unknown as { pause: jest.Mock }).pause,
    ).not.toHaveBeenCalled();
    expect(
      (sandbox as unknown as { kill: jest.Mock }).kill,
    ).not.toHaveBeenCalled();
  });

  it("fails open when shortening the idle lease is unavailable", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const sandbox = {
      sandboxId: "sandbox-1",
      setTimeout: jest.fn(async () => {
        throw new Error("temporary release failure");
      }),
    } as unknown as Sandbox;

    try {
      await expect(releaseE2BSandboxIdleLeaseBestEffort(sandbox)).resolves.toBe(
        false,
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("e2b_sandbox_idle_lease_release_failed"),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("lets an active worker heartbeat restore the normal shared lease", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
    let remoteExpiryMs = 0;
    const sandbox = {
      sandboxId: "sandbox-1",
      setTimeout: jest.fn(async (timeoutMs: number) => {
        remoteExpiryMs = Date.now() + timeoutMs;
      }),
    } as unknown as Sandbox;
    let finishOperation!: () => void;
    const activeRun = withE2BSandboxLeaseHeartbeat(
      sandbox,
      () =>
        new Promise<void>((resolve) => {
          finishOperation = resolve;
        }),
    );

    await releaseE2BSandboxIdleLeaseBestEffort(sandbox);
    expect(remoteExpiryMs).toBe(E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS);

    await jest.advanceTimersByTimeAsync(
      E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS,
    );
    expect(remoteExpiryMs).toBe(Date.now() + BASH_SANDBOX_AUTOPAUSE_TIMEOUT);

    finishOperation();
    await activeRun;
  });

  it("waits for an in-flight run heartbeat before cleanup releases the lease", async () => {
    jest.useFakeTimers();
    let finishRefresh!: () => void;
    const setTimeout = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRefresh = resolve;
        }),
    );
    const sandbox = {
      sandboxId: "sandbox-1",
      setTimeout,
    } as unknown as Sandbox;
    const heartbeat = startE2BSandboxLeaseHeartbeat(
      () => sandbox,
      "run_heartbeat",
    );

    await jest.advanceTimersByTimeAsync(
      E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS,
    );
    expect(setTimeout).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stop = heartbeat.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);

    finishRefresh();
    await stop;
    expect(stopped).toBe(true);

    await jest.advanceTimersByTimeAsync(
      E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS,
    );
    expect(setTimeout).toHaveBeenCalledTimes(1);
  });

  it("renews after one minute without duplicating acquisition and stops afterward", async () => {
    jest.useFakeTimers();
    const setTimeout = jest.fn(async () => undefined);
    const sandbox = {
      sandboxId: "sandbox-1",
      setTimeout,
    } as unknown as Sandbox;
    let finishOperation!: (value: string) => void;
    const operation = new Promise<string>((resolve) => {
      finishOperation = resolve;
    });

    const result = withE2BSandboxLeaseHeartbeat(sandbox, () => operation);
    await jest.advanceTimersByTimeAsync(0);
    expect(setTimeout).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(
      E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS * 2,
    );
    expect(setTimeout).toHaveBeenCalledTimes(2);
    expect(setTimeout).toHaveBeenLastCalledWith(
      BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
      {
        requestTimeoutMs: E2B_SANDBOX_LEASE_REQUEST_TIMEOUT_MS,
      },
    );

    finishOperation("done");
    await expect(result).resolves.toBe("done");
    await jest.advanceTimersByTimeAsync(
      E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS,
    );
    expect(setTimeout).toHaveBeenCalledTimes(2);
  });

  it("keeps foreground work running when a heartbeat refresh transiently fails", async () => {
    jest.useFakeTimers();
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sandbox = {
        sandboxId: "sandbox-1",
        setTimeout: jest.fn(async () => {
          throw new Error("temporary refresh failure");
        }),
      } as unknown as Sandbox;
      let finishOperation!: () => void;
      const operation = jest.fn(
        () =>
          new Promise<string>((resolve) => {
            finishOperation = () => resolve("done");
          }),
      );

      const result = withE2BSandboxLeaseHeartbeat(sandbox, operation);
      expect(operation).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(
        E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS,
      );

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("e2b_sandbox_lease_refresh_failed"),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('"source":"foreground_heartbeat"'),
      );
      finishOperation();
      await expect(result).resolves.toBe("done");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("keeps a shared remote lease alive across independent worker clients", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
    let remoteExpiryMs = 0;
    const createWorkerClient = (sandboxId: string) =>
      ({
        sandboxId,
        setTimeout: jest.fn(async (timeoutMs: number) => {
          remoteExpiryMs = Date.now() + timeoutMs;
        }),
      }) as unknown as Sandbox;
    const firstWorker = createWorkerClient("sandbox-1");
    const secondWorker = createWorkerClient("sandbox-1");
    let finishFirst!: () => void;
    let finishSecond!: () => void;

    const firstRun = withE2BSandboxLeaseHeartbeat(
      firstWorker,
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve;
        }),
    );
    await jest.advanceTimersByTimeAsync(
      E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS / 2,
    );
    const secondRun = withE2BSandboxLeaseHeartbeat(
      secondWorker,
      () =>
        new Promise<void>((resolve) => {
          finishSecond = resolve;
        }),
    );

    await jest.advanceTimersByTimeAsync(
      E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS * 2,
    );
    expect(remoteExpiryMs).toBeGreaterThanOrEqual(
      Date.now() + BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
    );
    expect(
      (firstWorker.setTimeout as jest.Mock).mock.calls.every(
        ([timeoutMs]) => timeoutMs === BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
      ),
    ).toBe(true);
    expect(
      (secondWorker.setTimeout as jest.Mock).mock.calls.every(
        ([timeoutMs]) => timeoutMs === BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
      ),
    ).toBe(true);

    finishFirst();
    finishSecond();
    await Promise.all([firstRun, secondRun]);
  });

  it("skips redundant foreground lease heartbeat when an active run heartbeat covers the same sandbox", async () => {
    jest.useFakeTimers();
    const sandbox = {
      sandboxId: "sandbox-dedup",
      setTimeout: jest.fn(async () => {}),
    } as unknown as Sandbox;
    const otherSandbox = {
      sandboxId: "sandbox-other",
      setTimeout: jest.fn(async () => {}),
    } as unknown as Sandbox;

    const runHeartbeat = startE2BSandboxLeaseHeartbeat(
      () => sandbox,
      "run_heartbeat",
    );
    try {
      let finishForeground!: () => void;
      const foreground = withE2BSandboxLeaseHeartbeat(
        sandbox,
        () =>
          new Promise<void>((resolve) => {
            finishForeground = resolve;
          }),
      );
      await jest.advanceTimersByTimeAsync(
        E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS * 2,
      );
      // Only the run heartbeat refreshes — not a duplicate foreground timer.
      expect(sandbox.setTimeout).toHaveBeenCalledTimes(2);
      finishForeground();
      await foreground;

      // A different sandbox still gets its own foreground heartbeat.
      let finishOther!: () => void;
      const otherForeground = withE2BSandboxLeaseHeartbeat(
        otherSandbox,
        () =>
          new Promise<void>((resolve) => {
            finishOther = resolve;
          }),
      );
      await jest.advanceTimersByTimeAsync(
        E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS,
      );
      expect(otherSandbox.setTimeout).toHaveBeenCalledTimes(1);
      finishOther();
      await otherForeground;
    } finally {
      await runHeartbeat.stop();
    }

    // Once the run heartbeat stops, foreground operations resume their own timer.
    (sandbox.setTimeout as jest.Mock).mockClear();
    let finishAfterStop!: () => void;
    const afterStop = withE2BSandboxLeaseHeartbeat(
      sandbox,
      () =>
        new Promise<void>((resolve) => {
          finishAfterStop = resolve;
        }),
    );
    await jest.advanceTimersByTimeAsync(
      E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS,
    );
    expect(sandbox.setTimeout).toHaveBeenCalledTimes(1);
    finishAfterStop();
    await afterStop;
  });

  it("debounces cached manager lease refreshes within 60s and refreshes again after TTL or idle release", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_000_000_000);
    const manager = new DefaultSandboxManager("user-1", jest.fn());
    const sandbox = {
      sandboxId: "sandbox-debounce",
      setTimeout: jest.fn(async () => {}),
    } as unknown as Sandbox;
    manager.setSandbox(sandbox);

    await manager.getSandbox();
    await manager.getSandbox();
    await jest.advanceTimersByTimeAsync(
      E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS - 1_000,
    );
    await manager.getSandbox();
    expect(sandbox.setTimeout).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1_000);
    await manager.getSandbox();
    expect(sandbox.setTimeout).toHaveBeenCalledTimes(2);

    // Releasing the idle lease invalidates freshness so the next access restores 7m.
    await releaseE2BSandboxIdleLeaseBestEffort(sandbox);
    expect(sandbox.setTimeout).toHaveBeenCalledTimes(3);
    await manager.getSandbox();
    expect(sandbox.setTimeout).toHaveBeenCalledTimes(4);
    expect(sandbox.setTimeout).toHaveBeenLastCalledWith(
      BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
      { requestTimeoutMs: E2B_SANDBOX_LEASE_REQUEST_TIMEOUT_MS },
    );
  });

  it("uses the renewable cloud lease when reconnecting a paused sandbox", async () => {
    const connectedSandbox = { sandboxId: "sandbox-1" } as unknown as Sandbox;
    listSandbox({ state: "paused" });
    sandboxApi.connect.mockResolvedValue(connectedSandbox);
    const setSandbox = jest.fn();

    const result = await ensureSandboxConnection({
      userID: "user-1",
      setSandbox,
    });

    expect(result.sandbox).toBe(connectedSandbox);
    expect(sandboxApi.connect).toHaveBeenCalledWith("sandbox-1", {
      timeoutMs: BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
      requestTimeoutMs: 90_000,
      retries: 0,
    });
    expect(setSandbox).toHaveBeenCalledWith(connectedSandbox);
    expect(guardWorkspaceTempStorage).toHaveBeenCalledWith(
      "user-1",
      connectedSandbox,
    );
  });

  it.each(["v12", "v13"])(
    "connects a verified %s pin without listing or replacing workspaces",
    async (version) => {
      sandboxApi.getInfo.mockResolvedValue({
        sandboxId: "verified-e2b",
        state: "paused",
        metadata: {
          userID: "user-1",
          template: "terminal-agent-sandbox",
          e2bCluster: "us",
          sandboxVersion: version,
        },
      });
      const pinned = { sandboxId: "verified-e2b" } as Sandbox;
      sandboxApi.connect.mockResolvedValue(pinned);
      const setSandbox = jest.fn();

      await expect(
        ensureSandboxConnection(
          { userID: "user-1", setSandbox },
          { destinationId: "verified-e2b", triggerRegion: "us-east-1" },
        ),
      ).resolves.toEqual({ sandbox: pinned });
      expect(sandboxApi.list).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
      expect(sandboxApi.connect).toHaveBeenCalledWith(
        "verified-e2b",
        expect.anything(),
      );
      expect(setSandbox).toHaveBeenCalledWith(pinned);
      expect(getE2BSandboxVersion(pinned)).toBe(version);
      expect(Template.getTags).not.toHaveBeenCalled();
      expect(guardWorkspaceTempStorage).toHaveBeenCalledWith("user-1", pinned);
    },
  );

  it("fails closed when the E2B pin belongs to a different user", async () => {
    sandboxApi.getInfo.mockResolvedValue({
      sandboxId: "verified-e2b",
      state: "paused",
      metadata: {
        userID: "someone-else",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
        sandboxVersion: "v12",
      },
    });
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        ensureSandboxConnection(
          { userID: "user-1", setSandbox: jest.fn() },
          { destinationId: "verified-e2b", triggerRegion: "us-east-1" },
        ),
      ).rejects.toThrow();
      expect(sandboxApi.connect).not.toHaveBeenCalled();
      expect(sandboxApi.list).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
      expect(JSON.parse(String(errorLog.mock.calls[0][0]))).toMatchObject({
        e2b_connect_state: null,
        e2b_connect_selection_source: null,
        e2b_connect_request_timeout_ms: null,
        e2b_connect_target_fingerprint: null,
        e2b_connect_cluster: null,
      });
    } finally {
      errorLog.mockRestore();
    }
  });

  it("validates a recovered pin even when the caller already holds that sandbox", async () => {
    sandboxApi.getInfo.mockResolvedValue({
      sandboxId: "verified-e2b",
      state: "paused",
      metadata: {
        userID: "someone-else",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
        sandboxVersion: "v12",
      },
    });
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        ensureSandboxConnection(
          { userID: "user-1", setSandbox: jest.fn() },
          {
            initialSandbox: { sandboxId: "verified-e2b" } as Sandbox,
            destinationId: "verified-e2b",
            triggerRegion: "us-east-1",
          },
        ),
      ).rejects.toThrow();
      expect(sandboxApi.getInfo).toHaveBeenCalledWith(
        "verified-e2b",
        expect.anything(),
      );
      expect(sandboxApi.connect).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it.each(["v12", "v13"])(
    "preserves a paused %s workspace instead of creating from the new template",
    async (version) => {
      const attached = { sandboxId: "sandbox-1" } as unknown as Sandbox;
      listSandbox({ state: "paused", metadata: { sandboxVersion: version } });
      sandboxApi.connect.mockResolvedValue(attached);
      const result = await ensureSandboxConnection({
        userID: "user-1",
        setSandbox: jest.fn(),
      });
      expect(result.sandbox).toBe(attached);
      expect(getE2BSandboxVersion(attached)).toBe(version);
      expect(sandboxApi.create).not.toHaveBeenCalled();
      expect(sandboxApi.kill).not.toHaveBeenCalled();
      expect(Template.getTags).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "v11", "v14"])(
    "refuses a recovery pin with unsupported version %s",
    async (version) => {
      sandboxApi.getInfo.mockResolvedValue({
        sandboxId: "pin",
        state: "paused",
        metadata: {
          userID: "user-1",
          template: "terminal-agent-sandbox",
          e2bCluster: "us",
          sandboxVersion: version,
        },
      });
      const log = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(
          ensureSandboxConnection(
            { userID: "user-1", setSandbox: jest.fn() },
            { destinationId: "pin" },
          ),
        ).rejects.toThrow("Cloud sandbox is temporarily unavailable");
        expect(sandboxApi.connect).not.toHaveBeenCalled();
        expect(sandboxApi.create).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    },
  );

  it.each([
    [
      "default-build",
      "default-build",
      "v13",
      "terminal-agent-sandbox:default-build",
    ],
    ["legacy-build", undefined, "v12", "terminal-agent-sandbox:legacy-build"],
    [
      "rollback-build",
      "newer-build",
      "v12",
      "terminal-agent-sandbox:rollback-build",
    ],
  ])(
    "creates the image generation selected by template tags (%s / %s)",
    async (defaultBuild, versionBuild, version, template) => {
      (Template.getTags as jest.Mock).mockResolvedValue([
        { tag: "default", buildId: defaultBuild },
        ...(versionBuild ? [{ tag: "v13", buildId: versionBuild }] : []),
      ]);
      sandboxApi.list.mockReturnValue({ nextItems: async () => [] });
      const created = { sandboxId: "new-workspace" } as Sandbox;
      sandboxApi.create.mockResolvedValue(created);
      await ensureSandboxConnection({
        userID: "user-1",
        setSandbox: jest.fn(),
      });
      expect(sandboxApi.create).toHaveBeenCalledWith(
        template,
        expect.objectContaining({
          metadata: expect.objectContaining({
            sandboxVersion: version,
            template: "terminal-agent-sandbox",
          }),
        }),
      );
      expect(getE2BSandboxVersion(created)).toBe(version);
    },
  );

  it.each([
    ["terminal-agent-sandbox:v13", "new-build", "v13"],
    ["terminal-agent-sandbox:stable", "stable-build", "v12"],
    [
      "terminal-agent-sandbox:82a23bdf-97a0-4d40-a8df-d0feba19b461",
      "82a23bdf-97a0-4d40-a8df-d0feba19b461",
      "v12",
    ],
  ])(
    "respects the explicitly configured template %s",
    async (template, build, version) => {
      process.env.E2B_TEMPLATE = template;
      (Template.getTags as jest.Mock).mockResolvedValue([
        { tag: "default", buildId: "default-build" },
        { tag: "v13", buildId: "new-build" },
        { tag: "stable", buildId: "stable-build" },
      ]);
      sandboxApi.list.mockReturnValue({ nextItems: async () => [] });
      sandboxApi.create.mockResolvedValue({ sandboxId: "tagged" });
      await ensureSandboxConnection({
        userID: "user-1",
        setSandbox: jest.fn(),
      });
      expect(Template.getTags).toHaveBeenCalledWith(
        "terminal-agent-sandbox",
        expect.anything(),
      );
      expect(sandboxApi.create).toHaveBeenCalledWith(
        `terminal-agent-sandbox:${build}`,
        expect.objectContaining({
          metadata: expect.objectContaining({
            sandboxVersion: version,
            template,
          }),
        }),
      );
    },
  );

  it("does not create a workspace when the selected template tag is missing", async () => {
    sandboxApi.list.mockReturnValue({ nextItems: async () => [] });
    (Template.getTags as jest.Mock).mockResolvedValue([]);
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        ensureSandboxConnection({ userID: "user-1", setSandbox: jest.fn() }),
      ).rejects.toThrow();
      expect(sandboxApi.create).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("does not guess a generation or create a replacement when template lookup fails", async () => {
    sandboxApi.list.mockReturnValue({ nextItems: async () => [] });
    (Template.getTags as jest.Mock).mockRejectedValue(
      new Error("template lookup unavailable"),
    );
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        ensureSandboxConnection({ userID: "user-1", setSandbox: jest.fn() }),
      ).rejects.toThrow();
      expect(sandboxApi.create).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("creates new sandboxes with pause and automatic resume enabled", async () => {
    const createdSandbox = { sandboxId: "sandbox-2" } as unknown as Sandbox;
    sandboxApi.list.mockReturnValue({
      nextItems: jest.fn(async () => []),
    });
    sandboxApi.create.mockResolvedValue(createdSandbox);

    const result = await ensureSandboxConnection({
      userID: "user-1",
      setSandbox: jest.fn(),
    });

    expect(result.sandbox).toBe(createdSandbox);
    expect(sandboxApi.create).toHaveBeenCalledWith(
      "terminal-agent-sandbox:legacy-build",
      expect.objectContaining({
        network: { allowOut: [], denyOut: [] },
        timeoutMs: BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
        lifecycle: { onTimeout: "pause", autoResume: true },
        secure: true,
        metadata: expect.objectContaining({ sandboxVersion: "v12" }),
      }),
    );
    // A new workspace comes from the current image, so there is nothing to bound.
    expect(guardWorkspaceTempStorage).not.toHaveBeenCalled();
  });

  describe("create step observations", () => {
    const reason = "PRIVATE_ABORT_REASON";
    const created = { sandboxId: "sandbox-2" } as unknown as Sandbox;
    let controller: AbortController;
    const abort = () => controller.abort(reason);
    const acquire = (reportCreateStep?: (step: string) => void) =>
      ensureSandboxConnection(
        { userID: "user-1", setSandbox: jest.fn() },
        { signal: controller.signal, reportCreateStep },
      );
    let log: jest.SpyInstance;

    beforeEach(() => {
      controller = new AbortController();
      sandboxApi.list.mockReturnValue({ nextItems: jest.fn(async () => []) });
      // Like fetch, an already-aborted signal rejects with its reason.
      sandboxApi.create.mockImplementation(async (_template, { signal }) => {
        signal.throwIfAborted();
        return created;
      });
      log = jest.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => log.mockRestore());

    it.each([
      {
        abortedDuring: "the inventory recheck",
        arrange: () =>
          jest
            .mocked(listWorkspaceInventory)
            .mockImplementationOnce(async () => {
              abort();
              return [];
            }),
        steps: [],
        creates: 0,
        finalizes: 0,
      },
      {
        abortedDuring: "the reservation transition",
        arrange: () =>
          jest
            .mocked(startWorkspaceCreation)
            .mockImplementationOnce(async (_user, reserved) => {
              abort();
              return { ...reserved, step: "creating" };
            }),
        steps: ["reservation_transition", "create_invoked_signal_aborted"],
        creates: 1,
        finalizes: 0,
      },
      {
        abortedDuring: "the wait for create",
        arrange: () =>
          sandboxApi.create.mockImplementationOnce(
            async (_template, { signal }) => {
              abort();
              throw signal.reason;
            },
          ),
        steps: ["reservation_transition", "create_invoked_signal_live"],
        creates: 1,
        finalizes: 0,
      },
      {
        abortedDuring: "a rejected binding persistence",
        arrange: () =>
          jest
            .mocked(finishWorkspaceCreation)
            .mockImplementationOnce(async () => {
              abort();
              throw new Error("PRIVATE_STORE_DETAIL");
            }),
        steps: [
          "reservation_transition",
          "create_invoked_signal_live",
          "binding_finalize",
        ],
        creates: 1,
        finalizes: 1,
      },
      {
        abortedDuring: "a binding persistence that then succeeded",
        arrange: () =>
          jest
            .mocked(finishWorkspaceCreation)
            .mockImplementationOnce(async () => {
              abort();
              return workspaceBinding(
                "sandbox-2",
                "us-east-1",
                "created",
                "test-token",
              );
            }),
        steps: [
          "reservation_transition",
          "create_invoked_signal_live",
          "binding_finalize",
          "binding_persisted",
        ],
        creates: 1,
        finalizes: 1,
      },
    ])(
      "labels an abort during $abortedDuring without another attempt",
      async ({ arrange, steps, creates, finalizes }) => {
        arrange();
        const reported: string[] = [];
        await expect(acquire((step) => reported.push(step))).rejects.toBe(
          reason,
        );
        expect(reported).toEqual(steps);
        expect(sandboxApi.create).toHaveBeenCalledTimes(creates);
        if (creates)
          expect(sandboxApi.create.mock.calls[0][1].signal).toBe(
            controller.signal,
          );
        expect(startWorkspaceCreation).toHaveBeenCalledTimes(creates);
        expect(finishWorkspaceCreation).toHaveBeenCalledTimes(finalizes);
      },
    );

    it("keeps create arguments and the result when reporting throws", async () => {
      await expect(acquire()).resolves.toEqual({ sandbox: created });
      const unobserved = sandboxApi.create.mock.calls[0];
      sandboxApi.create.mockClear();
      const report = jest.fn(() => {
        throw new Error("diagnostic sink failed");
      });

      await expect(acquire(report)).resolves.toEqual({ sandbox: created });
      expect(report.mock.calls).toEqual([
        ["reservation_transition"],
        ["create_invoked_signal_live"],
        ["binding_finalize"],
        ["binding_persisted"],
      ]);
      expect(sandboxApi.create.mock.calls).toEqual([unobserved]);
      expect(finishWorkspaceCreation).toHaveBeenLastCalledWith(
        "user-1",
        expect.objectContaining({ step: "creating" }),
        "sandbox-2",
      );
    });

    it("reports no create step on the reuse path", async () => {
      listSandbox();
      sandboxApi.connect.mockResolvedValue({ sandboxId: "sandbox-1" });
      const report = jest.fn();
      await acquire(report);
      expect(report).not.toHaveBeenCalled();
    });
  });

  it("creates a new workspace with its stored network restrictions already applied", async () => {
    jest.mocked(readNetworkSettings).mockResolvedValueOnce({
      policy: { mode: "restricted", allow: ["example.test"] },
      revision: 3,
      status: "ready",
    });
    sandboxApi.list.mockReturnValue({ nextItems: jest.fn(async () => []) });
    sandboxApi.create.mockResolvedValue({ sandboxId: "restricted-workspace" });
    await ensureSandboxConnection({ userID: "user-1", setSandbox: jest.fn() });
    expect(sandboxApi.create).toHaveBeenCalledWith(
      "terminal-agent-sandbox:legacy-build",
      expect.objectContaining({
        network: { allowOut: ["example.test"], denyOut: ["0.0.0.0/0"] },
      }),
    );
  });

  it.each(["fresh"])(
    "logs the failing E2B create phase after %s selection without connect identity or a response body",
    async (_selection) => {
      const errorLog = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      sandboxApi.list.mockReturnValue({
        nextItems: jest.fn(async () => []),
        hasNext: false,
      });
      sandboxApi.create.mockRejectedValue(
        Object.assign(new Error("private token and response body"), {
          code: "SERVICE_UNAVAILABLE",
          status: 503,
        }),
      );
      try {
        await expect(
          ensureSandboxConnection({
            userID: "user-1",
            setSandbox: jest.fn(),
          }),
        ).rejects.toMatchObject({
          diagnostics: {
            e2b_phase: "create",
            e2b_error_code: "SERVICE_UNAVAILABLE",
            e2b_http_status: 503,
          },
        });
        expect(errorLog).toHaveBeenCalledWith(
          expect.stringContaining('"event":"e2b_sandbox_acquisition_failed"'),
        );
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
          "private token and response body",
        );
        const diagnostic = errorLog.mock.calls.find(([entry]) =>
          String(entry).includes('"event":"e2b_sandbox_acquisition_failed"'),
        );
        expect(JSON.parse(String(diagnostic?.[0]))).toMatchObject({
          e2b_connect_state: null,
          e2b_connect_selection_source: null,
          e2b_connect_request_timeout_ms: null,
          e2b_connect_target_fingerprint: null,
          e2b_connect_cluster: null,
        });
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  it("creates a fresh EU sandbox for an EU Trigger run when EU is configured", async () => {
    jest.mocked(readCloudWorkspaceState).mockResolvedValue({
      version: 1,
      phase: "provisioning",
      step: "reserved",
      token: "creation",
      region: "eu-central-1",
    });
    process.env.E2B_EU_API_KEY = "e2b-eu-test-key";
    process.env.E2B_EU_DOMAIN = "e2b-juliett.dev";
    const createdSandbox = { sandboxId: "sandbox-eu" } as unknown as Sandbox;
    sandboxApi.list.mockReturnValue({ nextItems: jest.fn(async () => []) });
    sandboxApi.create.mockResolvedValue(createdSandbox);

    const result = await ensureSandboxConnection(
      { userID: "user-1", setSandbox: jest.fn() },
      { triggerRegion: "eu-central-1" },
    );

    expect(result.sandbox).toBe(createdSandbox);
    expect(sandboxApi.list).toHaveBeenCalledTimes(1);
    expect(sandboxApi.list).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "e2b-eu-test-key",
        domain: "e2b-juliett.dev",
      }),
    );
    expect(sandboxApi.create).toHaveBeenCalledWith(
      "terminal-agent-sandbox:legacy-build",
      expect.objectContaining({
        apiKey: "e2b-eu-test-key",
        domain: "e2b-juliett.dev",
        metadata: expect.objectContaining({ e2bCluster: "eu" }),
      }),
    );
  });

  it("does not discover or reuse the US cluster for an EU Trigger run", async () => {
    jest.mocked(readCloudWorkspaceState).mockResolvedValue({
      version: 1,
      phase: "provisioning",
      step: "reserved",
      token: "creation",
      region: "eu-central-1",
    });
    process.env.E2B_EU_API_KEY = "e2b-eu-test-key";
    const createdSandbox = { sandboxId: "sandbox-eu" } as unknown as Sandbox;
    sandboxApi.list.mockReturnValue({ nextItems: jest.fn(async () => []) });
    sandboxApi.create.mockResolvedValue(createdSandbox);

    const result = await ensureSandboxConnection(
      { userID: "user-1", setSandbox: jest.fn() },
      { triggerRegion: "eu-central-1" },
    );

    expect(result.sandbox).toBe(createdSandbox);
    expect(sandboxApi.list).toHaveBeenCalledTimes(1);
    expect(sandboxApi.list).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "e2b-eu-test-key",
        domain: "e2b-juliett.dev",
      }),
    );
    expect(sandboxApi.connect).not.toHaveBeenCalled();
  });

  it("fails closed when the EU cluster is not configured", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        ensureSandboxConnection(
          { userID: "user-1", setSandbox: jest.fn() },
          { triggerRegion: "eu-central-1" },
        ),
      ).rejects.toMatchObject({
        name: E2BRegionUnavailableError.name,
        code: "E2B_EU_REGION_UNAVAILABLE",
      });
    } finally {
      errorSpy.mockRestore();
    }

    expect(sandboxApi.list).not.toHaveBeenCalled();
    expect(sandboxApi.create).not.toHaveBeenCalled();
  });

  it("keeps a US Trigger run inside the US cluster", async () => {
    process.env.E2B_EU_API_KEY = "e2b-eu-test-key";
    const createdSandbox = { sandboxId: "sandbox-us" } as unknown as Sandbox;
    sandboxApi.list.mockReturnValue({ nextItems: jest.fn(async () => []) });
    sandboxApi.create.mockResolvedValue(createdSandbox);

    const result = await ensureSandboxConnection(
      { userID: "user-1", setSandbox: jest.fn() },
      { triggerRegion: "us-east-1" },
    );

    expect(result.sandbox).toBe(createdSandbox);
    expect(sandboxApi.list).toHaveBeenCalledTimes(1);
    expect(sandboxApi.list).toHaveBeenCalledWith(
      expect.not.objectContaining({
        apiKey: expect.anything(),
        domain: expect.anything(),
      }),
    );
    expect(sandboxApi.create).toHaveBeenCalledWith(
      "terminal-agent-sandbox:legacy-build",
      expect.objectContaining({
        metadata: expect.objectContaining({ e2bCluster: "us" }),
      }),
    );
  });

  it("reuses a compatible sandbox from the selected EU cluster", async () => {
    process.env.E2B_EU_API_KEY = "e2b-eu-test-key";
    const connectedSandbox = {
      sandboxId: "sandbox-eu",
    } as unknown as Sandbox;
    sandboxApi.list.mockReturnValue({
      nextItems: jest.fn(async () => [
        {
          sandboxId: "sandbox-eu",
          state: "running",
          metadata: { sandboxVersion: "v12" },
        },
      ]),
    });
    sandboxApi.connect.mockResolvedValue(connectedSandbox);

    const result = await ensureSandboxConnection(
      { userID: "user-1", setSandbox: jest.fn() },
      { triggerRegion: "eu-central-1" },
    );

    expect(result.sandbox).toBe(connectedSandbox);
    expect(sandboxApi.connect).toHaveBeenCalledWith("sandbox-eu", {
      apiKey: "e2b-eu-test-key",
      domain: "e2b-juliett.dev",
      timeoutMs: BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
    });
    expect(sandboxApi.kill).not.toHaveBeenCalled();
    expect(sandboxApi.create).not.toHaveBeenCalled();
  });

  it("preserves a listed EU workspace when connection reports it missing", async () => {
    process.env.E2B_EU_API_KEY = "e2b-eu-test-key";
    listSandbox({ sandboxId: "sandbox-expired-eu" });
    sandboxApi.connect.mockRejectedValue(new Error("sandbox not found"));
    await expect(
      ensureSandboxConnection(
        { userID: "user-1", setSandbox: jest.fn() },
        { triggerRegion: "eu-central-1" },
      ),
    ).rejects.toMatchObject({ diagnostics: { e2b_phase: "connect" } });
    expect(sandboxApi.create).not.toHaveBeenCalled();
    expect(sandboxApi.kill).not.toHaveBeenCalled();
  });

  it("prefers a running sandbox over a newer paused duplicate", async () => {
    const connectedSandbox = {
      sandboxId: "sandbox-running",
    } as unknown as Sandbox;
    sandboxApi.list.mockReturnValue({
      nextItems: jest.fn(async () => [
        {
          sandboxId: "sandbox-paused",
          state: "paused",
          metadata: { sandboxVersion: "v12" },
        },
        {
          sandboxId: "sandbox-running",
          state: "running",
          metadata: { sandboxVersion: "v12" },
        },
      ]),
    });
    sandboxApi.connect.mockResolvedValue(connectedSandbox);

    const result = await ensureSandboxConnection({
      userID: "user-1",
      setSandbox: jest.fn(),
    });

    expect(result.sandbox).toBe(connectedSandbox);
    expect(sandboxApi.connect).toHaveBeenCalledWith("sandbox-running", {
      timeoutMs: BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
    });
  });

  it("retries a transient connect failure before reusing the sandbox", async () => {
    jest.useFakeTimers();
    const connectedSandbox = { sandboxId: "sandbox-1" } as unknown as Sandbox;
    listSandbox();
    sandboxApi.connect
      .mockRejectedValueOnce(new Error("temporary transport failure"))
      .mockResolvedValue(connectedSandbox);

    const connection = ensureSandboxConnection({
      userID: "user-1",
      setSandbox: jest.fn(),
    });
    await jest.advanceTimersByTimeAsync(1_000);

    await expect(connection).resolves.toEqual({ sandbox: connectedSandbox });
    expect(sandboxApi.connect).toHaveBeenCalledTimes(2);
  });

  it("retries a transient sandbox discovery failure", async () => {
    jest.useFakeTimers();
    const connectedSandbox = { sandboxId: "sandbox-1" } as unknown as Sandbox;
    const nextItems = jest
      .fn()
      .mockRejectedValueOnce(new Error("temporary list failure"))
      .mockResolvedValue([
        {
          sandboxId: "sandbox-1",
          state: "running",
          metadata: { sandboxVersion: "v12" },
        },
      ]);
    sandboxApi.list.mockReturnValue({ nextItems });
    sandboxApi.connect.mockResolvedValue(connectedSandbox);

    const connection = ensureSandboxConnection({
      userID: "user-1",
      setSandbox: jest.fn(),
    });
    await jest.advanceTimersByTimeAsync(1_000);

    await expect(connection).resolves.toEqual({ sandbox: connectedSandbox });
    expect(nextItems).toHaveBeenCalledTimes(2);
  });

  it("defers version replacement while the shared sandbox is running", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const connectedSandbox = {
        sandboxId: "sandbox-1",
      } as unknown as Sandbox;
      listSandbox({
        state: "running",
        metadata: { sandboxVersion: "v10" },
      });
      sandboxApi.connect.mockResolvedValue(connectedSandbox);

      const result = await ensureSandboxConnection({
        userID: "user-1",
        setSandbox: jest.fn(),
      });

      expect(result.sandbox).toBe(connectedSandbox);
      expect(sandboxApi.kill).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("e2b_sandbox_version_migration_deferred"),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("preserves a paused old-version workspace and its files", async () => {
    const existingSandbox = { sandboxId: "sandbox-1" } as unknown as Sandbox;
    listSandbox({
      state: "paused",
      metadata: { sandboxVersion: "v10" },
    });
    sandboxApi.connect.mockResolvedValue(existingSandbox);
    const setSandbox = jest.fn();

    const result = await ensureSandboxConnection({
      userID: "user-1",
      setSandbox,
    });

    expect(result.sandbox).toBe(existingSandbox);
    expect(sandboxApi.kill).not.toHaveBeenCalled();
    expect(sandboxApi.connect).toHaveBeenCalled();
    expect(sandboxApi.create).not.toHaveBeenCalled();
    expect(setSandbox).toHaveBeenCalledWith(existingSandbox);
  });

  it("finds and preserves an old-template workspace on a later inventory page", async () => {
    let page = 0;
    const existing = { sandboxId: "old-source" } as unknown as Sandbox;
    sandboxApi.list.mockReturnValue({
      nextItems: jest.fn(async () =>
        ++page === 1
          ? []
          : [
              {
                sandboxId: "old-source",
                state: "paused",
                metadata: { sandboxVersion: "v10", template: "old-alias" },
              },
            ],
      ),
      get hasNext() {
        return page < 2;
      },
    });
    sandboxApi.connect.mockResolvedValue(existing);
    await expect(
      ensureSandboxConnection({ userID: "user-1", setSandbox: jest.fn() }),
    ).resolves.toEqual({ sandbox: existing });
    expect(sandboxApi.list).toHaveBeenCalledWith(
      expect.objectContaining({
        query: { metadata: { userID: "user-1" }, state: ["running", "paused"] },
      }),
    );
    expect(sandboxApi.kill).not.toHaveBeenCalled();
    expect(sandboxApi.create).not.toHaveBeenCalled();
  });

  it.each([
    [NotFoundError, "not_found"],
    [AuthenticationError, "authentication"],
    [TemplateError, "template"],
    [InvalidArgumentError, "invalid_argument"],
  ] as const)(
    "identifies a pinned identity-read failure without attempting recovery (%s)",
    async (ErrorType, kind) => {
      const errorLog = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const setSandbox = jest.fn();
      sandboxApi.getInfo.mockRejectedValueOnce(
        new ErrorType("private-provider-response"),
      );
      try {
        const error = await ensureSandboxConnection(
          { userID: "user-1", setSandbox },
          {
            destinationId: "private-workspace-id",
            acquisitionId: "acq-1",
            triggerRunId: "run-1",
          },
        ).catch((error) => error);
        expect(error.name).toBe("E2BAcquisitionError");
        expect(error.diagnostics).toMatchObject({
          e2b_phase: "connect",
          e2b_error_category: "permanent",
          e2b_workspace_identity_diagnostic_version: 1,
          e2b_workspace_identity_operation: "get_info",
          e2b_workspace_identity_error_kind: kind,
          e2b_workspace_identity_requested_target_fingerprint:
            expect.stringMatching(/^[a-f0-9]{64}$/),
          e2b_workspace_identity_requested_cluster: "us",
        });
        expect(error.diagnostics).not.toHaveProperty("e2b_http_status");
        expect(error.diagnostics).not.toHaveProperty(
          "e2b_workspace_identity_get_info_context_version",
        );
        const native = JSON.parse(String(errorLog.mock.calls[0][0]));
        expect(native).toMatchObject({
          ...error.diagnostics,
          acquisition_id: "acq-1",
          trigger_run_id: "run-1",
          e2b_connect_state: null,
          e2b_connect_selection_source: null,
          e2b_connect_target_fingerprint: null,
        });
        expect(JSON.stringify([native, error.diagnostics])).not.toMatch(
          /private-workspace-id|private-provider-response/,
        );
        expect(sandboxApi.getInfo).toHaveBeenCalledTimes(1);
        expect(sandboxApi.getInfo).toHaveBeenCalledWith(
          "private-workspace-id",
          expect.objectContaining({ requestTimeoutMs: 10_000 }),
        );
        expect(sandboxApi.connect).not.toHaveBeenCalled();
        expect(sandboxApi.create).not.toHaveBeenCalled();
        expect(sandboxApi.kill).not.toHaveBeenCalled();
        expect(setSandbox).not.toHaveBeenCalled();
        expect(recordResumeFailure).not.toHaveBeenCalled();
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  it.each(["transport cause", "accessor cause", "native timeout"] as const)(
    "retains only finite pinned get_info context for %s",
    async (source) => {
      const errorLog = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const readCause = jest.fn(() => {
        throw new Error("private-accessor-text");
      });
      const reported = new TypeError("fetch failed", {
        cause: Object.assign(new Error("private-original-cause"), {
          code: "ECONNRESET",
        }),
      });
      Object.assign(reported, { statusCode: 502 });
      const unreadable = new TypeError("private-error-text");
      Object.defineProperty(unreadable, "cause", { get: readCause });
      const original =
        source === "transport cause"
          ? reported
          : source === "accessor cause"
            ? unreadable
            : new DOMException("private-timeout-text", "TimeoutError");
      const expected = {
        e2b_workspace_identity_get_info_context_version: 1,
        e2b_workspace_identity_get_info_error_kind:
          source === "native timeout" ? "dom_timeout" : "other_error",
        e2b_workspace_identity_get_info_reported_status:
          source === "transport cause" ? 502 : "none",
        ...(source !== "native timeout" && {
          e2b_workspace_identity_get_info_type_error_signal:
            source === "transport cause" ? "fetch_failed" : "other_type_error",
          e2b_workspace_identity_get_info_transport_code:
            source === "transport cause" ? "ECONNRESET" : "unreadable",
        }),
      };
      sandboxApi.getInfo.mockRejectedValueOnce(original);
      const signal = new AbortController().signal;
      const setSandbox = jest.fn();
      try {
        const error = await ensureSandboxConnection(
          { userID: "user-1", setSandbox },
          {
            destinationId: "private-workspace-fixture",
            triggerRegion: "us-east-1",
            acquisitionId: "acq-1",
            triggerRunId: "run-1",
            signal,
          },
        ).catch((failure) => failure);
        expect(error.name).toBe("E2BAcquisitionError");
        expect(error.diagnostics).toMatchObject({
          e2b_phase: "connect",
          e2b_error_category: "unknown",
          e2b_workspace_identity_operation: "get_info",
          e2b_workspace_identity_error_kind: "other_error",
          e2b_workspace_identity_requested_target_fingerprint:
            expect.stringMatching(/^[a-f0-9]{64}$/),
          e2b_workspace_identity_requested_cluster: "us",
          ...expected,
        });
        if (source === "transport cause")
          expect(error.diagnostics.e2b_http_status).toBe(502);
        else expect(error.diagnostics).not.toHaveProperty("e2b_http_status");
        expect(errorLog).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(errorLog.mock.calls[0][0]))).toMatchObject({
          event: "e2b_sandbox_acquisition_failed",
          acquisition_id: "acq-1",
          ...expected,
        });
        expect(
          JSON.stringify([error.diagnostics, errorLog.mock.calls]),
        ).not.toMatch(/private-(?:workspace|original|accessor|error|timeout)/);
        expect(readCause).not.toHaveBeenCalled();
        expect(sandboxApi.getInfo).toHaveBeenCalledTimes(1);
        expect(sandboxApi.getInfo).toHaveBeenCalledWith(
          "private-workspace-fixture",
          expect.objectContaining({ requestTimeoutMs: 10_000, signal }),
        );
        expect(sandboxApi.connect).not.toHaveBeenCalled();
        expect(sandboxApi.create).not.toHaveBeenCalled();
        expect(sandboxApi.kill).not.toHaveBeenCalled();
        expect(recordResumeFailure).not.toHaveBeenCalled();
        expect(setSandbox).not.toHaveBeenCalled();
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  it("preserves caller abort without projecting a pinned get_info rejection", async () => {
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    const controller = new AbortController();
    const reason = new DOMException("fixture caller stop", "AbortError");
    sandboxApi.getInfo.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw new TypeError("fetch failed");
    });
    try {
      await expect(
        ensureSandboxConnection(
          { userID: "user-1", setSandbox: jest.fn() },
          { destinationId: "fixture-workspace", signal: controller.signal },
        ),
      ).rejects.toBe(reason);
      expect(errorLog).not.toHaveBeenCalled();
      expect(sandboxApi.getInfo).toHaveBeenCalledTimes(1);
      expect(sandboxApi.connect).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("identifies a rejected identity as validation, not an SDK or connect failure", async () => {
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    sandboxApi.getInfo.mockResolvedValueOnce({
      sandboxId: "private-other-workspace",
      state: "paused",
      metadata: { userID: "private-owner" },
    });
    try {
      await expect(
        ensureSandboxConnection(
          { userID: "user-1", setSandbox: jest.fn() },
          { destinationId: "private-workspace-id" },
        ),
      ).rejects.toMatchObject({
        diagnostics: {
          e2b_workspace_identity_operation: "validate",
          e2b_workspace_identity_error_kind: "other_error",
        },
      });
      expect(sandboxApi.connect).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
      expect(JSON.parse(String(errorLog.mock.calls[0][0]))).not.toHaveProperty(
        "e2b_workspace_identity_get_info_context_version",
      );
      expect(JSON.stringify(errorLog.mock.calls)).not.toMatch(
        /private-workspace-id|private-other-workspace|private-owner/,
      );
    } finally {
      errorLog.mockRestore();
    }
  });

  it.each(["https://private.example/id?token=private", "x".repeat(129)])(
    "omits unsafe requested identity material (%#)",
    async (destinationId) => {
      const errorLog = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      sandboxApi.getInfo.mockRejectedValueOnce(
        new NotFoundError("private-provider-response"),
      );
      try {
        await expect(
          ensureSandboxConnection(
            { userID: "user-1", setSandbox: jest.fn() },
            { destinationId },
          ),
        ).rejects.toMatchObject({
          diagnostics: {
            e2b_workspace_identity_requested_target_fingerprint: null,
          },
        });
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
          destinationId,
        );
        expect(sandboxApi.connect).not.toHaveBeenCalled();
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  it("does not kill or replace a shared sandbox after a transient connect error", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      listSandbox();
      sandboxApi.connect.mockRejectedValue(
        new Error("temporary transport failure"),
      );

      await expect(
        ensureSandboxConnection({
          userID: "user-1",
          setSandbox: jest.fn(),
        }),
      ).rejects.toMatchObject({ diagnostics: { e2b_phase: "connect" } });

      expect(sandboxApi.kill).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    ["paused", "inventory", 90_000, 1],
    ["running", "inventory", null, 3],
    ["paused", "pinned", 90_000, 1],
    ["running", "pinned", null, 3],
  ] as const)(
    "records the selected %s %s connection when the provider fails",
    async (state, selectionSource, requestTimeoutMs, attempts) => {
      jest.useFakeTimers();
      const errorLog = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const setSandbox = jest.fn();
      const privateWorkspace = "private-workspace-id";
      const info = {
        sandboxId: privateWorkspace,
        state,
        metadata: {
          userID: "user-1",
          template: "terminal-agent-sandbox",
          e2bCluster: "us",
          sandboxVersion: "v12",
          privateContext: "private-workspace-metadata",
        },
      };
      listSandbox(info);
      sandboxApi.getInfo.mockResolvedValue(info);
      sandboxApi.connect.mockRejectedValue(
        Object.assign(new Error("504: private-provider-response"), {
          status: 504,
        }),
      );
      try {
        const result = ensureSandboxConnection(
          { userID: "user-1", setSandbox },
          {
            triggerRegion: "us-east-1",
            ...(selectionSource === "pinned"
              ? { destinationId: privateWorkspace }
              : {}),
          },
        ).catch((error) => error);
        await jest.runAllTimersAsync();
        expect((await result).diagnostics).toEqual({
          e2b_phase: "connect",
          e2b_error_category: "unknown",
          e2b_http_status: 504,
          e2b_connect_error_context_version: 1,
          e2b_connect_error_matches_sdk_rejection: true,
          e2b_connect_error_kind: "other_error",
          // `status` is not the SDK's reported statusCode.
          e2b_connect_reported_status: "none",
        });
        expect(JSON.parse(String(errorLog.mock.calls[0][0]))).toMatchObject({
          event: "e2b_sandbox_acquisition_failed",
          e2b_connect_state: state,
          e2b_connect_selection_source: selectionSource,
          e2b_connect_request_timeout_ms: requestTimeoutMs,
          e2b_connect_target_fingerprint:
            expect.stringMatching(/^[a-f0-9]{64}$/),
          e2b_connect_cluster: "us",
        });
        const serializedLogs = JSON.stringify(errorLog.mock.calls);
        for (const privateValue of [
          privateWorkspace,
          "private-workspace-metadata",
          "private-provider-response",
        ])
          expect(serializedLogs).not.toContain(privateValue);
        expect(sandboxApi.connect).toHaveBeenCalledTimes(attempts);
        const connectOptions = sandboxApi.connect.mock.calls[0][1];
        if (state === "paused")
          expect(connectOptions).toMatchObject({
            requestTimeoutMs: 90_000,
            retries: 0,
          });
        else expect(connectOptions).not.toHaveProperty("requestTimeoutMs");
        expect(setSandbox).not.toHaveBeenCalled();
        expect(sandboxApi.kill).not.toHaveBeenCalled();
        expect(sandboxApi.create).not.toHaveBeenCalled();
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  it("correlates the same selected workspace across paths without mixing clusters or identities", async () => {
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    process.env.E2B_EU_API_KEY = "e2b-eu-test-key";
    const fingerprints: string[] = [];
    try {
      for (const [cluster, selection, sandboxId] of [
        ["us", "inventory", "private-workspace-id"],
        ["us", "pinned", "private-workspace-id"],
        ["us", "inventory", "other-workspace-id"],
        ["eu", "inventory", "private-workspace-id"],
      ] as const) {
        const info = {
          sandboxId,
          state: "paused" as const,
          metadata: {
            userID: "user-1",
            template: "terminal-agent-sandbox",
            e2bCluster: cluster,
            sandboxVersion: "v12",
          },
        };
        listSandbox(info);
        sandboxApi.getInfo.mockResolvedValue(info);
        sandboxApi.connect.mockClear();
        sandboxApi.connect.mockRejectedValue(
          Object.assign(new Error("private-provider-response"), {
            status: 504,
          }),
        );
        errorLog.mockClear();
        await expect(
          ensureSandboxConnection(
            { userID: "user-1", setSandbox: jest.fn() },
            {
              triggerRegion: cluster === "eu" ? "eu-central-1" : "us-east-1",
              ...(selection === "pinned" ? { destinationId: sandboxId } : {}),
            },
          ),
        ).rejects.toMatchObject({ diagnostics: { e2b_phase: "connect" } });
        const diagnostic = JSON.parse(String(errorLog.mock.calls[0][0]));
        expect(diagnostic.e2b_connect_cluster).toBe(cluster);
        expect(diagnostic.e2b_connect_target_fingerprint).toMatch(
          /^[a-f0-9]{64}$/,
        );
        fingerprints.push(diagnostic.e2b_connect_target_fingerprint);
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain(sandboxId);
        expect(sandboxApi.connect).toHaveBeenCalledTimes(1);
      }
      expect(fingerprints[0]).toBe(fingerprints[1]);
      expect(
        new Set([fingerprints[0], fingerprints[2], fingerprints[3]]).size,
      ).toBe(3);
      sandboxApi.connect.mockClear();
      sandboxApi.getInfo.mockRejectedValueOnce(
        new NotFoundError("private-provider-response"),
      );
      await expect(
        ensureSandboxConnection(
          { userID: "user-1", setSandbox: jest.fn() },
          { destinationId: "private-workspace-id" },
        ),
      ).rejects.toMatchObject({
        diagnostics: {
          e2b_workspace_identity_operation: "get_info",
          e2b_workspace_identity_requested_target_fingerprint: fingerprints[0],
        },
      });
      expect(sandboxApi.connect).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
      expect(sandboxApi.kill).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it.each([
    "https://private.example/workspace?token=private-value",
    "x".repeat(129),
    123,
  ])(
    "omits an unsafe provider identity from connect diagnostics (%p)",
    async (value) => {
      const errorLog = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      listSandbox({ sandboxId: value as string, state: "paused" });
      sandboxApi.connect.mockRejectedValue(
        Object.assign(new Error("private-provider-response"), { status: 504 }),
      );
      try {
        await expect(
          ensureSandboxConnection({ userID: "user-1", setSandbox: jest.fn() }),
        ).rejects.toMatchObject({
          diagnostics: { e2b_phase: "connect", e2b_http_status: 504 },
        });
        expect(JSON.parse(String(errorLog.mock.calls[0][0]))).toMatchObject({
          e2b_connect_target_fingerprint: null,
          e2b_connect_cluster: "us",
        });
        if (typeof value === "string")
          expect(JSON.stringify(errorLog.mock.calls)).not.toContain(value);
        expect(sandboxApi.connect).toHaveBeenCalledTimes(1);
        expect(sandboxApi.create).not.toHaveBeenCalled();
        expect(sandboxApi.kill).not.toHaveBeenCalled();
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  it("preserves a paused sandbox after a placement failure", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      listSandbox({ state: "paused" });
      sandboxApi.connect.mockRejectedValue(
        new Error("500: Failed to place sandbox"),
      );

      await expect(
        ensureSandboxConnection({
          userID: "user-1",
          setSandbox: jest.fn(),
        }),
      ).rejects.toMatchObject({ diagnostics: { e2b_phase: "connect" } });

      expect(sandboxApi.kill).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("preserves a paused sandbox after an operation timeout", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      listSandbox({ state: "paused" });
      sandboxApi.connect.mockRejectedValue(
        new Error("sandbox operation timed out"),
      );

      await expect(
        ensureSandboxConnection({
          userID: "user-1",
          setSandbox: jest.fn(),
        }),
      ).rejects.toMatchObject({ diagnostics: { e2b_phase: "connect" } });

      expect(sandboxApi.kill).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("preserves a running sandbox after a placement failure", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      listSandbox({ state: "running" });
      sandboxApi.connect.mockRejectedValue(
        new Error("500: Failed to place sandbox"),
      );

      await expect(
        ensureSandboxConnection({
          userID: "user-1",
          setSandbox: jest.fn(),
        }),
      ).rejects.toMatchObject({ diagnostics: { e2b_phase: "connect" } });

      expect(sandboxApi.kill).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    ["v12", "terminal-agent-sandbox", "us", true],
    ["v11", "terminal-agent-sandbox", "us", false],
    ["v12", "legacy-template", "us", false],
    ["v12", "terminal-agent-sandbox", "eu", false],
  ])(
    "records only pinned-compatible paused targets: %s / %s / %s",
    async (version, template, cluster, recorded) => {
      process.env.E2B_TEMPLATE = "terminal-agent-sandbox";
      listSandbox({
        state: "paused",
        metadata: {
          userID: "user-1",
          sandboxVersion: version as string,
          template: template as string,
          e2bCluster: cluster as string,
        },
      });
      sandboxApi.connect.mockRejectedValue(
        Object.assign(new Error("resume rejected"), { statusCode: 400 }),
      );
      await expect(
        ensureSandboxConnection(
          { userID: "user-1", setSandbox: jest.fn() },
          {
            acquisitionId: "7ad19af5-4d14-4d4b-aab7-90734610a6da",
            triggerRegion: "us-east-1",
          },
        ),
      ).rejects.toThrow();
      expect(recordResumeFailure).toHaveBeenCalledTimes(recorded ? 1 : 0);
    },
  );

  it.each<[string, Error, boolean, boolean]>([
    [
      "SDK deadline",
      new TimeoutError("requestTimeoutMs exceeded"),
      true,
      false,
    ],
    [
      "provider gateway timeout",
      Object.assign(new SandboxError("upstream request timeout"), {
        statusCode: 504,
      }),
      true,
      false,
    ],
    ...[500, 502, 503].map<[string, Error, boolean, boolean]>((statusCode) => [
      `other provider failure ${statusCode}`,
      Object.assign(new SandboxError("provider failure"), { statusCode }),
      false,
      false,
    ]),
    [
      "unattributed HTTP status",
      Object.assign(new Error("unknown failure"), { statusCode: 504 }),
      false,
      false,
    ],
    [
      "expired sandbox",
      Object.assign(new TimeoutError("sandbox timeout"), { statusCode: 504 }),
      false,
      false,
    ],
    [
      "cancellation during provider timeout",
      Object.assign(new SandboxError("upstream request timeout"), {
        statusCode: 504,
      }),
      false,
      true,
    ],
    [
      "unknown connection failure",
      new Error("unknown connection failure"),
      false,
      false,
    ],
  ])(
    "marks only known paused connection timeouts as reconcilable: %s",
    async (_label, failure, reconcilable, cancel) => {
      process.env.E2B_TEMPLATE = "terminal-agent-sandbox";
      listSandbox({
        state: "paused",
        metadata: {
          userID: "user-1",
          sandboxVersion: "v12",
          template: "terminal-agent-sandbox",
          e2bCluster: "us",
        },
      });
      const controller = new AbortController();
      sandboxApi.connect.mockImplementation(async () => {
        if (cancel) controller.abort(new Error("user cancelled"));
        throw failure;
      });
      await expect(
        ensureSandboxConnection(
          { userID: "user-1", setSandbox: jest.fn() },
          {
            acquisitionId: "7ad19af5-4d14-4d4b-aab7-90734610a6da",
            triggerRegion: "us-east-1",
            signal: controller.signal,
          },
        ),
      ).rejects.toThrow();
      expect(recordResumeFailure).toHaveBeenCalledWith(
        expect.objectContaining({ uncertain: true, timeoutOnly: reconcilable }),
      );
      expect(sandboxApi.connect).toHaveBeenCalledTimes(1);
      expect(sandboxApi.create).not.toHaveBeenCalled();
      expect(sandboxApi.kill).not.toHaveBeenCalled();
    },
  );

  it("records a pinned paused gateway timeout without another resume", async () => {
    process.env.E2B_TEMPLATE = "terminal-agent-sandbox";
    sandboxApi.getInfo.mockResolvedValue({
      sandboxId: "pinned-sandbox",
      state: "paused",
      metadata: {
        userID: "user-1",
        sandboxVersion: "v12",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
      },
    });
    sandboxApi.connect.mockRejectedValue(
      Object.assign(new SandboxError("upstream request timeout"), {
        statusCode: 504,
      }),
    );
    await expect(
      ensureSandboxConnection(
        { userID: "user-1", setSandbox: jest.fn() },
        {
          destinationId: "pinned-sandbox",
          acquisitionId: "7ad19af5-4d14-4d4b-aab7-90734610a6da",
          triggerRegion: "us-east-1",
        },
      ),
    ).rejects.toThrow();
    expect(recordResumeFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: "pinned-sandbox",
        uncertain: true,
        timeoutOnly: true,
      }),
    );
    expect(sandboxApi.connect).toHaveBeenCalledTimes(1);
    expect(sandboxApi.list).not.toHaveBeenCalled();
    expect(sandboxApi.create).not.toHaveBeenCalled();
    expect(sandboxApi.kill).not.toHaveBeenCalled();
  });

  it("attributes a pinned paused connect conflict message without another resume", async () => {
    process.env.E2B_TEMPLATE = "terminal-agent-sandbox";
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    const setSandbox = jest.fn();
    sandboxApi.getInfo.mockResolvedValue({
      sandboxId: "private-workspace-id",
      state: "paused",
      metadata: {
        userID: "user-1",
        sandboxVersion: "v12",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
      },
    });
    sandboxApi.connect.mockRejectedValue(
      Object.assign(
        new SandboxError('409: Sandbox "private-workspace-id" is being paused'),
        { statusCode: 409 },
      ),
    );
    const expectedDiagnostics = {
      e2b_phase: "connect",
      e2b_error_category: "transient",
      e2b_http_status: 409,
      e2b_connect_conflict_message_signal_version: 1,
      e2b_connect_conflict_message_signal: "pausing",
      e2b_connect_error_context_version: 1,
      e2b_connect_error_matches_sdk_rejection: true,
      e2b_connect_error_kind: "other_error",
      e2b_connect_reported_status: 409,
    };
    try {
      const failure = await ensureSandboxConnection(
        { userID: "user-1", setSandbox },
        {
          destinationId: "private-workspace-id",
          acquisitionId: "7ad19af5-4d14-4d4b-aab7-90734610a6da",
          triggerRegion: "us-east-1",
        },
      ).catch((error) => error);
      expect(failure.diagnostics).toEqual(expectedDiagnostics);
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(errorLog.mock.calls[0][0]))).toMatchObject({
        event: "e2b_sandbox_acquisition_failed",
        acquisition_id: "7ad19af5-4d14-4d4b-aab7-90734610a6da",
        ...expectedDiagnostics,
        e2b_connect_state: "paused",
        e2b_connect_selection_source: "pinned",
        e2b_connect_target_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      const serialized = JSON.stringify([errorLog.mock.calls, failure]);
      for (const privateValue of ["private-workspace-id", "is being paused"])
        expect(serialized).not.toContain(privateValue);
      expect(recordResumeFailure).toHaveBeenCalledWith(
        expect.objectContaining({ uncertain: true, timeoutOnly: false }),
      );
      expect(sandboxApi.connect).toHaveBeenCalledTimes(1);
      expect(setSandbox).not.toHaveBeenCalled();
      expect(sandboxApi.list).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
      expect(sandboxApi.kill).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("records E2B's refusal to restore hung memory as a definite failure that retrying cannot fix", async () => {
    process.env.E2B_TEMPLATE = "terminal-agent-sandbox";
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    const setSandbox = jest.fn();
    sandboxApi.getInfo.mockResolvedValue({
      sandboxId: "private-workspace-id",
      state: "paused",
      metadata: {
        userID: "user-1",
        sandboxVersion: "v12",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
      },
    });
    // The provider's documented refusal for a snapshot of a hung guest agent.
    sandboxApi.connect.mockRejectedValue(
      Object.assign(
        new SandboxError(
          "409: Sandbox 'private-workspace-id' cannot be resumed with its memory: its snapshot was taken while the sandbox guest agent was not responding, and resuming the memory would bring that back. Resume it without memory (memory: false) to cold-boot it from its disk",
        ),
        { statusCode: 409 },
      ),
    );
    try {
      const failure = await ensureSandboxConnection(
        { userID: "user-1", setSandbox },
        {
          destinationId: "private-workspace-id",
          acquisitionId: "7ad19af5-4d14-4d4b-aab7-90734610a6da",
          triggerRegion: "us-east-1",
        },
      ).catch((error) => error);
      expect(recordResumeFailure).toHaveBeenCalledTimes(1);
      expect(recordResumeFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          sandboxId: "private-workspace-id",
          reason: "guest_agent_unresponsive",
          uncertain: false,
        }),
      );
      expect(failure.diagnostics).toMatchObject({
        e2b_http_status: 409,
        e2b_connect_conflict_message_signal: "guest_agent_unresponsive",
      });
      // The customer is told what is true: recovery, not a short retry.
      expect(failure.message).toContain("needs recovery");
      expect(failure.message).toContain("saved to its disk are preserved");
      expect(failure.message).not.toMatch(/temporarily|retry shortly/i);
      expect(failure.message).not.toContain("private-workspace-id");
      // Nothing may restart, replace or remove the workspace automatically.
      expect(sandboxApi.connect).toHaveBeenCalledTimes(1);
      expect(sandboxApi.connect.mock.calls[0][1]).not.toHaveProperty(
        "onResume",
      );
      expect(setSandbox).not.toHaveBeenCalled();
      expect(sandboxApi.list).not.toHaveBeenCalled();
      expect(sandboxApi.create).not.toHaveBeenCalled();
      expect(sandboxApi.kill).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("records the refusal once when the workspace paused after the lookup saw it running", async () => {
    process.env.E2B_TEMPLATE = "terminal-agent-sandbox";
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    sandboxApi.getInfo.mockResolvedValue({
      sandboxId: "private-workspace-id",
      state: "running",
      metadata: {
        userID: "user-1",
        sandboxVersion: "v12",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
      },
    });
    sandboxApi.connect.mockRejectedValue(
      Object.assign(
        new SandboxError(
          "409: snapshot was taken while the sandbox guest agent was not responding",
        ),
        { statusCode: 409 },
      ),
    );
    try {
      await ensureSandboxConnection(
        { userID: "user-1", setSandbox: jest.fn() },
        {
          destinationId: "private-workspace-id",
          acquisitionId: "7ad19af5-4d14-4d4b-aab7-90734610a6da",
          triggerRegion: "us-east-1",
        },
      ).catch((error) => error);
      // Without the record, recovery is never offered for this refusal.
      expect(recordResumeFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          sandboxId: "private-workspace-id",
          reason: "guest_agent_unresponsive",
          uncertain: false,
        }),
      );
      // Every retry would send another resume request for the same refusal.
      expect(sandboxApi.connect).toHaveBeenCalledTimes(1);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("keeps the refusal when recording it outlasts the acquisition deadline", async () => {
    process.env.E2B_TEMPLATE = "terminal-agent-sandbox";
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    const controller = new AbortController();
    sandboxApi.getInfo.mockResolvedValue({
      sandboxId: "private-workspace-id",
      state: "running",
      metadata: {
        userID: "user-1",
        sandboxVersion: "v12",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
      },
    });
    sandboxApi.connect.mockRejectedValue(
      Object.assign(
        new SandboxError(
          "409: snapshot was taken while the sandbox guest agent was not responding",
        ),
        { statusCode: 409 },
      ),
    );
    jest.mocked(recordResumeFailure).mockImplementationOnce(async () => {
      controller.abort(new CloudAcquisitionTimeoutError("connect"));
    });
    try {
      const failure = await ensureSandboxConnection(
        { userID: "user-1", setSandbox: jest.fn() },
        {
          signal: controller.signal,
          destinationId: "private-workspace-id",
          acquisitionId: "7ad19af5-4d14-4d4b-aab7-90734610a6da",
          triggerRegion: "us-east-1",
        },
      ).catch((error) => error);
      // A timeout here would cool down and send another restore request.
      expect(failure).not.toBeInstanceOf(CloudAcquisitionTimeoutError);
      expect(failure.message).toContain("needs recovery");
    } finally {
      errorLog.mockRestore();
    }
  });

  it("records a canceled acquisition as uncertain even when the refusal arrived", async () => {
    process.env.E2B_TEMPLATE = "terminal-agent-sandbox";
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    const controller = new AbortController();
    sandboxApi.getInfo.mockResolvedValue({
      sandboxId: "private-workspace-id",
      state: "paused",
      metadata: {
        userID: "user-1",
        sandboxVersion: "v12",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
      },
    });
    sandboxApi.connect.mockImplementation(async () => {
      controller.abort(new Error("canceled"));
      throw Object.assign(
        new SandboxError(
          "409: snapshot was taken while the sandbox guest agent was not responding",
        ),
        { statusCode: 409 },
      );
    });
    try {
      await expect(
        ensureSandboxConnection(
          { userID: "user-1", setSandbox: jest.fn() },
          {
            signal: controller.signal,
            destinationId: "private-workspace-id",
            acquisitionId: "7ad19af5-4d14-4d4b-aab7-90734610a6da",
            triggerRegion: "us-east-1",
          },
        ),
      ).rejects.toThrow("canceled");
      const [recorded] = jest.mocked(recordResumeFailure).mock.calls[0];
      expect(recorded).toMatchObject({ uncertain: true });
      expect(recorded).not.toHaveProperty("reason");
    } finally {
      errorLog.mockRestore();
    }
  });

  const conflict = () =>
    Object.assign(new SandboxError("409: Sandbox is being killed"), {
      statusCode: 409,
    });
  it.each<
    [
      string,
      () => {
        destinationId?: string;
        setSandbox?: (sandbox: Sandbox) => void;
      } | void,
    ]
  >([
    [
      "a non-conflict connect status",
      () => {
        listSandbox({ state: "paused" });
        sandboxApi.connect.mockRejectedValueOnce(
          Object.assign(new SandboxError("504: is being killed"), {
            statusCode: 504,
          }),
        );
      },
    ],
    [
      "a 409 status outside the SDK error class",
      () => {
        listSandbox({ state: "paused" });
        sandboxApi.connect.mockRejectedValueOnce(
          Object.assign(new Error("409: is being killed"), { statusCode: 409 }),
        );
      },
    ],
    [
      "a pinned identity lookup conflict before connect",
      () => {
        sandboxApi.getInfo.mockRejectedValueOnce(conflict());
        return { destinationId: "private-workspace-id" };
      },
    ],
    [
      "an earlier conflict replaced by a different final connect failure",
      () => {
        listSandbox({ state: "running" });
        sandboxApi.connect
          .mockRejectedValueOnce(conflict())
          .mockRejectedValueOnce(conflict())
          .mockRejectedValueOnce(new Error("transport failure"));
      },
    ],
    [
      "a conflict raised after connect succeeded",
      () => {
        listSandbox({ state: "running" });
        sandboxApi.connect.mockResolvedValueOnce({ sandboxId: "sandbox-1" });
        return {
          setSandbox: () => {
            throw conflict();
          },
        };
      },
    ],
    [
      "a create conflict",
      () => {
        sandboxApi.list.mockReturnValue({ nextItems: jest.fn(async () => []) });
        sandboxApi.create.mockRejectedValueOnce(conflict());
      },
    ],
  ])("omits the conflict message signal for %s", async (_label, arrange) => {
    jest.useFakeTimers();
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    const { destinationId, setSandbox = jest.fn() } = arrange() ?? {};
    try {
      const result = ensureSandboxConnection(
        { userID: "user-1", setSandbox },
        { destinationId },
      ).catch((error) => error);
      await jest.runAllTimersAsync();
      const failure = await result;
      expect(failure.diagnostics).toBeDefined();
      expect(errorLog).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(String(errorLog.mock.calls[0][0]));
      for (const diagnostics of [failure.diagnostics, logged]) {
        expect(diagnostics).not.toHaveProperty(
          "e2b_connect_conflict_message_signal",
        );
        expect(diagnostics).not.toHaveProperty(
          "e2b_connect_conflict_message_signal_version",
        );
      }
      expect(sandboxApi.kill).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  const CONNECT_ERROR_CONTEXT_FIELDS = [
    "e2b_connect_error_context_version",
    "e2b_connect_error_matches_sdk_rejection",
    "e2b_connect_error_kind",
    "e2b_connect_reported_status",
    "e2b_connect_type_error_signal",
    "e2b_connect_transport_code",
  ];
  const throwValue = (value: unknown): never => {
    throw value;
  };
  it.each<
    [
      string,
      () => {
        setSandbox?: (sandbox: Sandbox) => void;
        onBoot?: () => void;
        reportStage?: (stage: string) => void;
      } | void,
      Record<string, unknown>,
      number,
    ]
  >([
    [
      "an SDK fetch failure with a first-cause transport code",
      () => {
        listSandbox({ state: "paused" });
        sandboxApi.connect.mockRejectedValueOnce(
          new TypeError("fetch failed", {
            cause: Object.assign(new Error("private-cause-text"), {
              code: "ECONNRESET",
            }),
          }),
        );
      },
      {
        e2b_connect_error_matches_sdk_rejection: true,
        e2b_connect_error_kind: "other_error",
        e2b_connect_reported_status: "none",
        e2b_connect_type_error_signal: "fetch_failed",
        e2b_connect_transport_code: "ECONNRESET",
      },
      1,
    ],
    [
      "an SDK type error with a direct transport code and reported status",
      () => {
        listSandbox({ state: "paused" });
        sandboxApi.connect.mockRejectedValueOnce(
          Object.assign(new TypeError("private-type-error-text"), {
            code: "UND_ERR_CONNECT_TIMEOUT",
            statusCode: 502,
          }),
        );
      },
      {
        e2b_connect_error_matches_sdk_rejection: true,
        e2b_connect_error_kind: "other_error",
        e2b_connect_reported_status: 502,
        e2b_connect_type_error_signal: "other_type_error",
        e2b_connect_transport_code: "UND_ERR_CONNECT_TIMEOUT",
      },
      1,
    ],
    [
      "an SDK rejection with undefined",
      () => {
        listSandbox({ state: "paused" });
        sandboxApi.connect.mockRejectedValueOnce(undefined);
      },
      {
        e2b_connect_error_matches_sdk_rejection: true,
        e2b_connect_error_kind: "thrown_value",
        e2b_connect_reported_status: "none",
      },
      1,
    ],
    [
      "an SDK rejection with NaN",
      () => {
        listSandbox({ state: "paused" });
        sandboxApi.connect.mockRejectedValueOnce(NaN);
      },
      {
        e2b_connect_error_matches_sdk_rejection: true,
        e2b_connect_error_kind: "thrown_value",
        e2b_connect_reported_status: "none",
      },
      1,
    ],
    [
      "the connect stage callback throwing undefined before any SDK call",
      () => {
        listSandbox({ state: "paused" });
        return {
          reportStage: (stage) => {
            if (stage === "connect") throwValue(undefined);
          },
        };
      },
      {
        e2b_connect_error_matches_sdk_rejection: false,
        e2b_connect_error_kind: "thrown_value",
        e2b_connect_reported_status: "none",
      },
      0,
    ],
    [
      "a boot callback failure after SDK success",
      () => {
        listSandbox({ state: "paused" });
        sandboxApi.connect.mockResolvedValueOnce({ sandboxId: "sandbox-1" });
        return {
          onBoot: () => throwValue(new TypeError("fetch failed")),
        };
      },
      {
        e2b_connect_error_matches_sdk_rejection: false,
        e2b_connect_error_kind: "other_error",
        e2b_connect_reported_status: "none",
        e2b_connect_type_error_signal: "fetch_failed",
        e2b_connect_transport_code: "none",
      },
      1,
    ],
    [
      "an earlier SDK rejection rethrown after a retried connect succeeds",
      () => {
        listSandbox({ state: "running" });
        const stale = Object.assign(new SandboxError("private-stale-text"), {
          name: "SandboxError",
          statusCode: 503,
        });
        sandboxApi.connect
          .mockRejectedValueOnce(stale)
          .mockResolvedValueOnce({ sandboxId: "sandbox-1" });
        return { setSandbox: () => throwValue(stale) };
      },
      {
        e2b_connect_error_matches_sdk_rejection: false,
        e2b_connect_error_kind: "sandbox_error",
        e2b_connect_reported_status: 503,
      },
      2,
    ],
    [
      "an SDK error whose fields are accessors",
      () => {
        listSandbox({ state: "paused" });
        const accessorError = new TypeError();
        // Values that would change every projected field if a getter ran.
        for (const [key, value] of [
          ["name", "private-accessor-name"],
          ["message", "fetch failed"],
          ["statusCode", 502],
          ["code", "ECONNRESET"],
        ] as const)
          Object.defineProperty(accessorError, key, { get: () => value });
        sandboxApi.connect.mockRejectedValueOnce(accessorError);
      },
      {
        e2b_connect_error_matches_sdk_rejection: true,
        e2b_connect_error_kind: "other_error",
        e2b_connect_reported_status: "none",
        e2b_connect_type_error_signal: "unreadable",
        e2b_connect_transport_code: "unreadable",
      },
      1,
    ],
  ])(
    "retains bounded connect error context for %s",
    async (_label, arrange, expected, connectCalls) => {
      jest.useFakeTimers();
      const errorLog = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const { setSandbox = jest.fn(), onBoot, reportStage } = arrange() ?? {};
      try {
        const result = ensureSandboxConnection(
          { userID: "user-1", setSandbox, onBoot },
          { reportStage, acquisitionId: "acq-1" },
        ).catch((error) => error);
        await jest.runAllTimersAsync();
        const failure = await result;
        expect(failure.name).toBe("E2BAcquisitionError");
        expect(errorLog).toHaveBeenCalledTimes(1);
        const logged = JSON.parse(String(errorLog.mock.calls[0][0]));
        expect(logged).toMatchObject({
          event: "e2b_sandbox_acquisition_failed",
          acquisition_id: "acq-1",
          ...failure.diagnostics,
        });
        for (const diagnostics of [failure.diagnostics, logged]) {
          expect(diagnostics).toMatchObject({
            e2b_phase: "connect",
            e2b_connect_error_context_version: 1,
            ...expected,
          });
          for (const field of [
            "e2b_connect_type_error_signal",
            "e2b_connect_transport_code",
          ])
            if (!(field in expected))
              expect(diagnostics).not.toHaveProperty(field);
          expect(diagnostics).not.toHaveProperty(
            "e2b_workspace_identity_operation",
          );
        }
        expect(JSON.stringify([errorLog.mock.calls, failure])).not.toMatch(
          /private-/,
        );
        expect(sandboxApi.connect).toHaveBeenCalledTimes(connectCalls);
        expect(sandboxApi.create).not.toHaveBeenCalled();
        expect(sandboxApi.kill).not.toHaveBeenCalled();
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  it("snapshots connect error context before awaiting resume bookkeeping", async () => {
    process.env.E2B_TEMPLATE = "terminal-agent-sandbox";
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    listSandbox({
      state: "paused",
      metadata: {
        userID: "user-1",
        sandboxVersion: "v12",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
      },
    });
    const original = Object.assign(new TypeError("fetch failed"), {
      code: "ECONNRESET",
    });
    sandboxApi.connect.mockRejectedValueOnce(original);
    // Every mutation would change a projected field if read after this await.
    jest.mocked(recordResumeFailure).mockImplementationOnce(async () => {
      Object.assign(original, {
        name: "SandboxError",
        message: "other text",
        code: "ETIMEDOUT",
        statusCode: 504,
      });
    });
    try {
      const failure = await ensureSandboxConnection(
        { userID: "user-1", setSandbox: jest.fn() },
        {
          acquisitionId: "7ad19af5-4d14-4d4b-aab7-90734610a6da",
          triggerRegion: "us-east-1",
        },
      ).catch((error) => error);
      expect(recordResumeFailure).toHaveBeenCalledWith(
        expect.objectContaining({ uncertain: true, timeoutOnly: false }),
      );
      expect(failure.diagnostics).toMatchObject({
        e2b_connect_error_context_version: 1,
        e2b_connect_error_matches_sdk_rejection: true,
        e2b_connect_error_kind: "other_error",
        e2b_connect_reported_status: "none",
        e2b_connect_type_error_signal: "fetch_failed",
        e2b_connect_transport_code: "ECONNRESET",
      });
      expect(sandboxApi.connect).toHaveBeenCalledTimes(1);
      expect(sandboxApi.create).not.toHaveBeenCalled();
      expect(sandboxApi.kill).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it.each<[string, () => { destinationId?: string } | void, string]>([
    [
      "a discovery failure",
      () => {
        sandboxApi.list.mockReturnValue({
          nextItems: jest.fn(async () =>
            throwValue(new NotFoundError("private-provider-response")),
          ),
        });
      },
      "discovery",
    ],
    [
      "a create failure",
      () => {
        sandboxApi.list.mockReturnValue({ nextItems: jest.fn(async () => []) });
        sandboxApi.create.mockRejectedValueOnce(new TypeError("fetch failed"));
      },
      "create",
    ],
    [
      "a pinned get_info failure",
      () => {
        sandboxApi.getInfo.mockRejectedValueOnce(new TypeError("fetch failed"));
        return { destinationId: "private-workspace-id" };
      },
      "connect",
    ],
    [
      "a pinned identity validation failure",
      () => {
        sandboxApi.getInfo.mockResolvedValueOnce({
          sandboxId: "private-other-workspace",
          state: "paused",
          metadata: { userID: "private-owner" },
        });
        return { destinationId: "private-workspace-id" };
      },
      "connect",
    ],
  ])("omits connect error context for %s", async (_label, arrange, phase) => {
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    const { destinationId } = arrange() ?? {};
    try {
      const failure = await ensureSandboxConnection(
        { userID: "user-1", setSandbox: jest.fn() },
        { destinationId },
      ).catch((error) => error);
      expect(failure.diagnostics.e2b_phase).toBe(phase);
      expect(errorLog).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(String(errorLog.mock.calls[0][0]));
      for (const diagnostics of [failure.diagnostics, logged])
        for (const field of CONNECT_ERROR_CONTEXT_FIELDS)
          expect(diagnostics).not.toHaveProperty(field);
      expect(sandboxApi.connect).not.toHaveBeenCalled();
      expect(sandboxApi.kill).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("does not classify a publication failure as a provider gateway timeout", async () => {
    process.env.E2B_TEMPLATE = "terminal-agent-sandbox";
    listSandbox({
      state: "paused",
      metadata: {
        userID: "user-1",
        sandboxVersion: "v12",
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
      },
    });
    sandboxApi.connect.mockResolvedValue({ sandboxId: "sandbox-1" });
    await expect(
      ensureSandboxConnection(
        {
          userID: "user-1",
          setSandbox: () => {
            throw Object.assign(new SandboxError("publication failed"), {
              statusCode: 504,
            });
          },
        },
        {
          acquisitionId: "7ad19af5-4d14-4d4b-aab7-90734610a6da",
          triggerRegion: "us-east-1",
        },
      ),
    ).rejects.toThrow();
    expect(recordResumeFailure).toHaveBeenCalledWith(
      expect.objectContaining({ uncertain: true, timeoutOnly: false }),
    );
    expect(sandboxApi.connect).toHaveBeenCalledTimes(1);
    expect(sandboxApi.create).not.toHaveBeenCalled();
    expect(sandboxApi.kill).not.toHaveBeenCalled();
  });

  it("never replaces a known paused workspace after a not-found resume response", async () => {
    listSandbox({ state: "paused" });
    sandboxApi.connect.mockRejectedValue(new Error("sandbox not found"));
    sandboxApi.create.mockClear();
    await expect(
      ensureSandboxConnection({ userID: "user-1", setSandbox: jest.fn() }),
    ).rejects.toThrow();
    expect(sandboxApi.create).not.toHaveBeenCalled();
    expect(sandboxApi.kill).not.toHaveBeenCalled();
  });

  it("never replaces a known running workspace after a not-found response", async () => {
    listSandbox();
    sandboxApi.connect.mockRejectedValue(new Error("sandbox not found"));
    await expect(
      ensureSandboxConnection({ userID: "user-1", setSandbox: jest.fn() }),
    ).rejects.toMatchObject({ diagnostics: { e2b_phase: "connect" } });
    expect(sandboxApi.create).not.toHaveBeenCalled();
    expect(sandboxApi.kill).not.toHaveBeenCalled();
  });

  it("manager reset forgets its client without killing the shared sandbox", async () => {
    const manager = new DefaultSandboxManager("user-1", jest.fn());
    const sandbox = {
      kill: jest.fn(),
    } as unknown as Sandbox;
    manager.setSandbox(sandbox);

    await manager.resetSandbox("test");

    expect(sandbox.kill).not.toHaveBeenCalled();
  });

  it("marks the sandbox unavailable after the initial check and reconnect both fail", () => {
    const manager = new DefaultSandboxManager("user-1", jest.fn());

    expect(manager.recordHealthFailure()).toBe(false);
    expect(manager.recordHealthFailure()).toBe(true);
    expect(manager.isSandboxUnavailable()).toBe(true);

    manager.resetHealthFailures();
    expect(manager.isSandboxUnavailable()).toBe(false);
  });

  it("manager returns a cached sandbox after a transient lease refresh failure", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const manager = new DefaultSandboxManager("user-1", jest.fn());
      const sandbox = {
        sandboxId: "sandbox-1",
        setTimeout: jest.fn(async () => {
          throw new Error("temporary refresh failure");
        }),
      } as unknown as Sandbox;
      manager.setSandbox(sandbox);

      await expect(manager.getSandbox()).resolves.toEqual({ sandbox });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('"source":"default_manager_cache"'),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
