jest.mock("@e2b/code-interpreter", () => {
  class MockTimeoutError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "TimeoutError";
    }
  }
  class MockNotFoundError extends Error {
    statusCode = 404;
    constructor(message: string) {
      super(message);
      this.name = "NotFoundError";
    }
  }
  return {
    Sandbox: {
      getInfo: jest.fn(),
      getMetrics: jest.fn(),
      connect: jest.fn(),
      create: jest.fn(),
    },
    TimeoutError: MockTimeoutError,
    NotFoundError: MockNotFoundError,
  };
});

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: jest.fn(),
}));

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: jest.fn(),
}));

jest.mock("@/lib/db/subagents", () => ({
  listActiveSubagentsForUser: jest.fn(async () => []),
}));

jest.mock("@/lib/ai/tools/utils/cloud-workspace-guard", () => ({
  cloudWorkspaceStateKey: (userId: string) =>
    `cloud_workspace_migration:v1:${userId}`,
  readCloudWorkspaceState: jest.fn(),
}));

import { Sandbox } from "@e2b/code-interpreter";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { getConvexClient } from "@/lib/db/convex-client";
import { readCloudWorkspaceState } from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { getCloudSandboxHealth } from "../cloud-health-service";
import { TimeoutError } from "@/lib/ai/tools/utils/e2b-errors";

function createFakeRedis() {
  const kv = new Map<string, string>();
  const getParsed = (key: string) => {
    const raw = kv.get(key);
    if (raw === undefined) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  };
  return {
    kv,
    get: jest.fn(async (key: string) => getParsed(key)),
    mget: jest.fn(async (...keys: string[]) => keys.map((k) => getParsed(k))),
    set: jest.fn(async (key: string, value: string) => {
      kv.set(key, typeof value === "string" ? value : JSON.stringify(value));
      return "OK";
    }),
  };
}

describe("getCloudSandboxHealth service invariants (HAC-362)", () => {
  let redis: ReturnType<typeof createFakeRedis>;
  const userId = "user-health-1";
  const sandboxId = "sbx-health-123456";
  const nowMs = Date.parse("2026-12-30T15:30:00.000Z");

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.E2B_API_KEY = "test-e2b-key";
    redis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(redis);
    (getConvexClient as jest.Mock).mockReturnValue({
      query: jest.fn(async () => []),
    });
    (readCloudWorkspaceState as jest.Mock).mockResolvedValue({
      version: 1,
      phase: "e2b",
      token: "tok-1",
      sourceId: sandboxId,
      destinationId: sandboxId,
      region: "us-east-1",
    });
    redis.kv.set(
      `cloud_workspace_migration:v1:${userId}`,
      JSON.stringify({
        version: 1,
        phase: "e2b",
        token: "tok-1",
        sourceId: sandboxId,
        destinationId: sandboxId,
        region: "us-east-1",
      }),
    );
  });

  test("never wakes a paused sandbox and skips getMetrics while paused", async () => {
    (Sandbox.getInfo as jest.Mock).mockResolvedValue({
      sandboxId,
      state: "paused",
      cpuCount: 4,
      memoryMB: 4096,
      startedAt: new Date(nowMs - 3_600_000),
      pausedExpiresAt: new Date(nowMs + 86_400_000),
      metadata: {
        userID: userId,
        e2bCluster: "us",
      },
    });

    const outcome = await getCloudSandboxHealth(userId, { nowMs });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.snapshot.state).toBe("paused");
    expect(outcome.snapshot.uptime.pausedExpiresAtMs).toBe(nowMs + 86_400_000);
    expect(outcome.snapshot.uptime.leaseEndsAtMs).toBeNull();
    expect(outcome.e2bApiCalls).toBe(1);
    expect(Sandbox.connect).not.toHaveBeenCalled();
    expect(Sandbox.create).not.toHaveBeenCalled();
    expect(Sandbox.getMetrics).not.toHaveBeenCalled();
  });

  test("rejects reads when sandbox metadata userID does not match authenticated owner", async () => {
    (Sandbox.getInfo as jest.Mock).mockResolvedValue({
      sandboxId,
      state: "running",
      cpuCount: 4,
      memoryMB: 4096,
      startedAt: new Date(nowMs - 600_000),
      metadata: {
        userID: "different-user-id",
        e2bCluster: "us",
      },
    });

    const outcome = await getCloudSandboxHealth(userId, { nowMs });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.acquisitionFailureReason).toBe("ownership_mismatch");
    expect(Sandbox.getMetrics).not.toHaveBeenCalled();
  });

  test("returns cached snapshot with zero E2B API calls when shared cache is warm", async () => {
    (Sandbox.getInfo as jest.Mock).mockResolvedValue({
      sandboxId,
      state: "running",
      cpuCount: 4,
      memoryMB: 4096,
      startedAt: new Date(nowMs - 600_000),
      endAt: new Date(nowMs + 120_000),
      metadata: {
        userID: userId,
        e2bCluster: "us",
      },
    });
    (Sandbox.getMetrics as jest.Mock).mockResolvedValue([
      {
        timestamp: new Date(nowMs - 5_000),
        cpuUsedPct: 32,
        cpuCount: 4,
        memUsed: 1_500_000_000,
        memTotal: 4_000_000_000,
        diskUsed: 3_000_000_000,
        diskTotal: 20_000_000_000,
      },
    ]);

    const first = await getCloudSandboxHealth(userId, { nowMs });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.cacheHit).toBe(false);
    expect(first.e2bApiCalls).toBe(2);

    const second = await getCloudSandboxHealth(userId, {
      nowMs: nowMs + 1_000,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.cacheHit).toBe(true);
    expect(second.e2bApiCalls).toBe(0);
    expect(Sandbox.getInfo).toHaveBeenCalledTimes(1);
  });

  test("reports timeout cleanly when E2B getInfo times out", async () => {
    (Sandbox.getInfo as jest.Mock).mockRejectedValue(
      new TimeoutError("request timed out"),
    );

    const outcome = await getCloudSandboxHealth(userId, { nowMs });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toBe("timeout");
    expect(outcome.acquisitionFailureReason).toBe("provider_timeout");
  });

  test("distinguishes retained completed recovery records from active recovery", async () => {
    (Sandbox.getInfo as jest.Mock).mockResolvedValue({
      sandboxId,
      state: "running",
      cpuCount: 4,
      memoryMB: 4096,
      startedAt: new Date(nowMs - 600_000),
      endAt: new Date(nowMs + 120_000),
      metadata: {
        userID: userId,
        e2bCluster: "us",
      },
    });
    (Sandbox.getMetrics as jest.Mock).mockResolvedValue([
      {
        timestamp: new Date(nowMs - 5_000),
        cpuUsedPct: 24,
        cpuCount: 4,
        memUsed: 1_000_000_000,
        memTotal: 4_000_000_000,
        diskUsed: 2_000_000_000,
        diskTotal: 20_000_000_000,
      },
    ]);

    // Retained verified_ready result + matching executing consent must show running health.
    redis.kv.set(
      `cloud_recovery_consent:v1:${userId}`,
      JSON.stringify({
        token: "rec-tok-1",
        status: "executing",
        target: { sandboxId, region: "us-east-1" },
      }),
    );
    redis.kv.set(
      `cloud_workspace_recovery_result:v1:${userId}`,
      JSON.stringify({
        token: "rec-tok-1",
        status: "verified_ready",
        sandboxId,
        region: "us-east-1",
      }),
    );

    const completedRecovery = await getCloudSandboxHealth(userId, {
      nowMs,
      bypassCache: true,
    });
    expect(completedRecovery.ok).toBe(true);
    if (!completedRecovery.ok) return;
    expect(completedRecovery.snapshot.state).toBe("running");
    expect(completedRecovery.snapshot.metrics.cpuUsedPct).toBe(24);

    // Non-blocking consent statuses (`offered`, `declined`, `failed`) also show running health.
    for (const status of ["offered", "declined", "failed"] as const) {
      redis.kv.set(
        `cloud_recovery_consent:v1:${userId}`,
        JSON.stringify({ token: "rec-tok-2", status }),
      );
      redis.kv.delete(`cloud_workspace_recovery_result:v1:${userId}`);
      const outcome = await getCloudSandboxHealth(userId, {
        nowMs: nowMs + 10_000,
        bypassCache: true,
      });
      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(outcome.snapshot.state).toBe("running");
    }

    // Active `confirmed` consent still reports `recovering`.
    redis.kv.set(
      `cloud_recovery_consent:v1:${userId}`,
      JSON.stringify({ token: "rec-tok-3", status: "confirmed" }),
    );
    const activeRecovery = await getCloudSandboxHealth(userId, {
      nowMs: nowMs + 20_000,
      bypassCache: true,
    });
    expect(activeRecovery.ok).toBe(true);
    if (activeRecovery.ok) {
      expect(activeRecovery.snapshot.state).toBe("recovering");
    }
  });

  test("reads health for a working workspace that still holds files from an old recovery", async () => {
    const binding = {
      version: 1,
      phase: "e2b",
      token: "tok-1",
      sourceId: sandboxId,
      destinationId: sandboxId,
      region: "us-east-1",
      recoveryPending: { phase: "checking", sourceId: "retained-files" },
    };
    (readCloudWorkspaceState as jest.Mock).mockResolvedValue(binding);
    redis.kv.set(
      `cloud_workspace_migration:v1:${userId}`,
      JSON.stringify(binding),
    );
    (Sandbox.getInfo as jest.Mock).mockResolvedValue({
      sandboxId,
      state: "running",
      cpuCount: 4,
      memoryMB: 4096,
      startedAt: new Date(nowMs - 600_000),
      metadata: { userID: userId, e2bCluster: "us" },
    });
    (Sandbox.getMetrics as jest.Mock).mockResolvedValue(
      [15_000, 10_000, 5_000].map((ageMs) => ({
        timestamp: new Date(nowMs - ageMs),
        cpuUsedPct: 24,
        cpuCount: 4,
        memUsed: 3_800_000_000,
        memTotal: 4_000_000_000,
        diskUsed: 2_000_000_000,
        diskTotal: 20_000_000_000,
      })),
    );

    const outcome = await getCloudSandboxHealth(userId, { nowMs });
    expect(outcome).toMatchObject({
      ok: true,
      snapshot: { state: "running", warnings: [{ resource: "memory" }] },
    });
  });

  test("normalizes readCloudWorkspaceState Redis failure into unavailable outcome", async () => {
    (readCloudWorkspaceState as jest.Mock).mockRejectedValueOnce(
      new Error("redis connection refused"),
    );

    const outcome = await getCloudSandboxHealth(userId, { nowMs });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toBe("unavailable");
    expect(outcome.acquisitionFailureReason).toBe("redis_unavailable");
  });

  test("coalesces concurrent callers on the production path and isolates single-caller cancellation", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(nowMs);
    try {
      const coalescedUser = "user-coalesce-1";
      const failUser = "user-coalesce-fail";
      for (const u of [coalescedUser, failUser]) {
        redis.kv.set(
          `cloud_workspace_migration:v1:${u}`,
          JSON.stringify({
            version: 1,
            phase: "e2b",
            token: "tok-c",
            sourceId: sandboxId,
            destinationId: sandboxId,
            region: "us-east-1",
          }),
        );
      }
      (readCloudWorkspaceState as jest.Mock).mockResolvedValue({
        version: 1,
        phase: "e2b",
        token: "tok-c",
        sourceId: sandboxId,
        destinationId: sandboxId,
        region: "us-east-1",
      });

      let resolveInfo!: (value: unknown) => void;
      const infoStarted = new Promise<void>((resolveStarted) => {
        (Sandbox.getInfo as jest.Mock).mockImplementationOnce(() => {
          resolveStarted();
          return new Promise((resolve) => {
            resolveInfo = resolve;
          });
        });
      });
      (Sandbox.getMetrics as jest.Mock).mockResolvedValue([
        {
          timestamp: new Date(nowMs - 3_000),
          cpuUsedPct: 44,
          cpuCount: 4,
          memUsed: 1_500_000_000,
          memTotal: 4_000_000_000,
          diskUsed: 3_000_000_000,
          diskTotal: 20_000_000_000,
        },
      ]);

      const ac1 = new AbortController();
      const ac2 = new AbortController();

      // Call WITHOUT `nowMs` to exercise the production in-flight coalescing map.
      const p1 = getCloudSandboxHealth(coalescedUser, { signal: ac1.signal });
      const p2 = getCloudSandboxHealth(coalescedUser, { signal: ac2.signal });

      await infoStarted;

      // Cancel the first caller while the shared fetch is in flight.
      ac1.abort();
      const r1 = await p1;
      expect(r1.ok).toBe(false);
      if (!r1.ok) {
        expect(r1.acquisitionFailureReason).toBe("aborted");
      }

      // Resolve the shared E2B fetch: the second caller must still succeed.
      resolveInfo({
        sandboxId,
        state: "running",
        cpuCount: 4,
        memoryMB: 4096,
        startedAt: new Date(nowMs - 600_000),
        endAt: new Date(nowMs + 120_000),
        metadata: { userID: coalescedUser, e2bCluster: "us" },
      });

      const r2 = await p2;
      expect(r2.ok).toBe(true);
      if (r2.ok) {
        expect(r2.snapshot.metrics.cpuUsedPct).toBe(44);
      }
      expect(Sandbox.getInfo).toHaveBeenCalledTimes(1);

      // Subsequent read within cache TTL uses Redis cache (0 E2B calls).
      const cached = await getCloudSandboxHealth(coalescedUser);
      expect(cached.ok).toBe(true);
      if (cached.ok) {
        expect(cached.cacheHit).toBe(true);
        expect(cached.e2bApiCalls).toBe(0);
      }
      expect(Sandbox.getInfo).toHaveBeenCalledTimes(1);

      // After failure, in-flight map cleans up so a subsequent read retries cleanly.
      (Sandbox.getInfo as jest.Mock).mockRejectedValueOnce(
        new TimeoutError("transient timeout"),
      );
      const failed = await getCloudSandboxHealth(failUser);
      expect(failed.ok).toBe(false);

      (Sandbox.getInfo as jest.Mock).mockResolvedValueOnce({
        sandboxId,
        state: "paused",
        cpuCount: 4,
        memoryMB: 4096,
        startedAt: new Date(nowMs - 600_000),
        pausedExpiresAt: new Date(nowMs + 86_400_000),
        metadata: { userID: failUser, e2bCluster: "us" },
      });
      const recovered = await getCloudSandboxHealth(failUser);
      expect(recovered.ok).toBe(true);
      if (recovered.ok) {
        expect(recovered.snapshot.state).toBe("paused");
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test("does not report recovering when only a leftover cloud_resume_failures marker exists", async () => {
    const nowMs = Date.parse("2026-12-30T15:00:00.000Z");
    redis.kv.set(
      `cloud_resume_failures:v1:${userId}`,
      JSON.stringify({ sandboxId: "sbx-older", region: "us-east-1" }),
    );
    (Sandbox.getInfo as jest.Mock).mockResolvedValueOnce({
      sandboxId,
      state: "running",
      cpuCount: 4,
      memoryMB: 4096,
      startedAt: new Date(nowMs - 60_000),
      endAt: new Date(nowMs + 120_000),
      metadata: { userID: userId, e2bCluster: "us" },
    });
    (Sandbox.getMetrics as jest.Mock).mockResolvedValueOnce([
      {
        timestamp: new Date(nowMs - 5_000),
        cpuUsedPct: 10,
        cpuCount: 4,
        memUsed: 500_000_000,
        memTotal: 4_000_000_000,
        diskUsed: 3_000_000_000,
        diskTotal: 20_000_000_000,
      },
    ]);

    const outcome = await getCloudSandboxHealth(userId, { nowMs });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.snapshot.state).toBe("running");
      expect(outcome.snapshot.metrics.cpuUsedPct).toBe(10);
    }
  });
});
