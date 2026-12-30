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
});
