/**
 * @jest-environment node
 */

jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: jest.fn(),
}));

jest.mock("@/lib/suspensions", () => ({
  assertUserCanAccessChatHistory: jest.fn(async () => {}),
}));

jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
  phLogger: { event: jest.fn(), flush: jest.fn(async () => {}) },
}));

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: jest.fn(),
}));

jest.mock("@/lib/sandbox/cloud-health-service", () => ({
  getCloudSandboxHealth: jest.fn(),
}));

import { NextRequest } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { getCloudSandboxHealth } from "@/lib/sandbox/cloud-health-service";
import { GET } from "../route";

describe("GET /api/sandbox/health (HAC-362)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getUserIDAndPro as jest.Mock).mockResolvedValue({
      userId: "user-pro-1",
      subscription: "pro",
    });
    (assertUserCanAccessChatHistory as jest.Mock).mockResolvedValue(undefined);
    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValue(true);
    (createRedisClient as jest.Mock).mockReturnValue({
      incr: jest.fn(async () => 1),
      expire: jest.fn(async () => 1),
    });
  });

  test("returns 401 when unauthenticated and 403 for free or suspended users", async () => {
    (getUserIDAndPro as jest.Mock).mockRejectedValueOnce(new Error("unauth"));
    const unauth = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/health"),
    );
    expect(unauth.status).toBe(401);

    (getUserIDAndPro as jest.Mock).mockResolvedValueOnce({
      userId: "user-free-1",
      subscription: "free",
    });
    const free = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/health"),
    );
    expect(free.status).toBe(403);

    (assertUserCanAccessChatHistory as jest.Mock).mockRejectedValueOnce(
      new ChatSDKError("forbidden:api", "Account suspended"),
    );
    const suspended = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/health"),
    );
    expect(suspended.status).toBe(403);
    expect(suspended.headers.get("Cache-Control")).toBe("private, no-store");
  });

  test("returns retryable 503 with private headers when suspension read fails transiently", async () => {
    (assertUserCanAccessChatHistory as jest.Mock).mockRejectedValueOnce(
      new Error("Convex read timeout"),
    );
    const res = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/health"),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ enabled: true, error: "unavailable" });
    expect(getCloudSandboxHealth).not.toHaveBeenCalled();
  });

  test("fails closed with { enabled: false } when feature flag is off or errors", async () => {
    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValueOnce(
      false,
    );
    const res = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/health"),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: false });
    expect(getCloudSandboxHealth).not.toHaveBeenCalled();
  });

  test("returns 429 with Retry-After when per-user rate limit is exceeded", async () => {
    (createRedisClient as jest.Mock).mockReturnValueOnce({
      incr: jest.fn(async () => 31),
      expire: jest.fn(async () => 1),
    });

    const res = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/health"),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(await res.json()).toMatchObject({
      enabled: true,
      error: "rate_limited",
    });
  });

  test("serves health snapshot with private no-store headers and emits API telemetry", async () => {
    (getCloudSandboxHealth as jest.Mock).mockResolvedValueOnce({
      ok: true,
      cacheHit: false,
      e2bApiCalls: 2,
      acquisitionFailureReason: "none",
      snapshot: {
        enabled: true,
        workspaceKey: "fp-demo-1234",
        state: "running",
        observedAtMs: 1_700_000_000_000,
        metrics: {
          available: true,
          stale: false,
          sampledAtMs: 1_700_000_000_000,
          cpuUsedPct: 42,
          cpuCount: 4,
          memUsedBytes: 1_500_000_000,
          memTotalBytes: 4_000_000_000,
          memUsedPct: 37.5,
          diskUsedBytes: 3_000_000_000,
          diskTotalBytes: 20_000_000_000,
          diskAvailableBytes: 17_000_000_000,
          diskUsedPct: 15,
        },
        tempStorage: {
          status: "available",
          observedAtMs: 1_700_000_000_000,
          tmp: {
            mount: "/tmp",
            fstype: "disk",
            totalBytes: 20_000_000_000,
            usedBytes: 3_000_000_000,
            availableBytes: 17_000_000_000,
            usedPct: 15,
          },
          shm: {
            mount: "/dev/shm",
            fstype: "tmpfs",
            totalBytes: 268_435_456,
            usedBytes: 16_777_216,
            availableBytes: 251_658_240,
            usedPct: 6.3,
          },
        },
        uptime: {
          activeSessionStartedAtMs: 1_699_999_000_000,
          workspaceCreatedAtMs: 1_699_000_000_000,
          leaseEndsAtMs: 1_700_000_120_000,
          pausedExpiresAtMs: null,
        },
        processes: {
          scope: "sandbox_processes",
          status: "available",
          observedAtMs: 1_700_000_000_000,
          items: [{ pid: 42, name: "python3", status: "running", cpuPct: 12 }],
          totalCount: 1,
          activeAgentRunCount: 1,
          activeSubagentCount: 0,
        },
        warnings: [],
        thresholds: {
          cpuWarningPct: 90,
          memoryWarningPct: 85,
          diskWarningPct: 85,
          tempStorageWarningPct: 80,
          sustainedMinSamples: 3,
          staleSampleMs: 90_000,
        },
      },
    });

    const res = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/health?refresh=1"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(getCloudSandboxHealth).toHaveBeenCalledWith(
      "user-pro-1",
      expect.objectContaining({ bypassCache: true }),
    );
    expect(phLogger.event).toHaveBeenCalledWith(
      "cloud_sandbox_health_api_served",
      expect.objectContaining({
        status_category: "ok",
        e2b_api_calls: 2,
        process_count: 1,
      }),
    );
  });

  test("returns 504 on timeout and 503 on unavailable", async () => {
    (getCloudSandboxHealth as jest.Mock).mockResolvedValueOnce({
      ok: false,
      error: "timeout",
      cacheHit: false,
      e2bApiCalls: 1,
      acquisitionFailureReason: "provider_timeout",
    });
    const timeoutRes = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/health"),
    );
    expect(timeoutRes.status).toBe(504);

    (getCloudSandboxHealth as jest.Mock).mockResolvedValueOnce({
      ok: false,
      error: "unavailable",
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "provider_error",
    });
    const unavailRes = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/health"),
    );
    expect(unavailRes.status).toBe(503);

    // Service rejection (e.g. Redis read failure) normalizes into private 503 + telemetry.
    (phLogger.event as jest.Mock).mockClear();
    (getCloudSandboxHealth as jest.Mock).mockRejectedValueOnce(
      new Error("redis connection reset"),
    );
    const rejectedRes = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/health"),
    );
    expect(rejectedRes.status).toBe(503);
    expect(rejectedRes.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await rejectedRes.json()).toEqual({
      enabled: true,
      error: "unavailable",
    });
    expect(phLogger.event).toHaveBeenCalledWith(
      "cloud_sandbox_health_api_served",
      expect.objectContaining({
        status_category: "unavailable",
        acquisition_failure_reason: "redis_unavailable",
      }),
    );
  });
});
