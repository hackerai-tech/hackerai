jest.mock("@e2b/code-interpreter", () => {
  class MockSandboxError extends Error {
    statusCode?: number;
    constructor(message: string, statusCode?: number) {
      super(message);
      this.name = "SandboxError";
      this.statusCode = statusCode;
    }
  }
  return {
    SandboxError: MockSandboxError,
    Sandbox: {
      getInfo: jest.fn(),
      getMetrics: jest.fn(),
      createSnapshot: jest.fn(),
      listSnapshots: jest.fn(),
      deleteSnapshot: jest.fn(),
      setTimeout: jest.fn(),
      connect: jest.fn(),
    },
  };
});

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: jest.fn(),
}));

jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
  phLogger: { event: jest.fn(), flush: jest.fn(async () => {}) },
}));

jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(async () => {}),
}));

jest.mock("@/lib/api/agent-run-reconciliation", () => ({
  reconcileActiveAgentRuns: jest.fn(async () => "idle"),
}));

jest.mock("@/lib/ai/tools/utils/cloud-workspace-guard", () => {
  const actual = jest.requireActual(
    "@/lib/ai/tools/utils/cloud-workspace-guard",
  );
  return {
    ...actual,
    readCloudWorkspaceState: jest.fn(),
  };
});

import { Sandbox, SandboxError } from "@e2b/code-interpreter";
import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import { reconcileActiveAgentRuns } from "@/lib/api/agent-run-reconciliation";
import { readCloudWorkspaceState } from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { runAutomaticWorkspaceBackup } from "../backup-runner";
import {
  buildBackupSnapshotName,
  cloudWorkspaceBackupDayKey,
  cloudWorkspaceBackupsConfigKey,
  listUserBackupRecords,
  saveBackupConfig,
  saveUserBackupRecords,
} from "../store";
import {
  CLOUD_BACKUP_RETENTION_MS,
  type WorkspaceBackupRecord,
} from "../types";

function createFakeRedis() {
  const kv = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  return {
    kv,
    zsets,
    get: jest.fn(async (key: string) => kv.get(key) ?? null),
    mget: jest.fn(async (...keys: string[]) =>
      keys.map((k) => kv.get(k) ?? null),
    ),
    set: jest.fn(
      async (
        key: string,
        value: string,
        opts?: { nx?: boolean; ex?: number },
      ) => {
        if (opts?.nx && kv.has(key)) return null;
        kv.set(key, typeof value === "string" ? value : JSON.stringify(value));
        return "OK";
      },
    ),
    del: jest.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (kv.delete(k)) n++;
      return n;
    }),
    zadd: jest.fn(
      async (key: string, entry: { score: number; member: string }) => {
        let map = zsets.get(key);
        if (!map) {
          map = new Map();
          zsets.set(key, map);
        }
        map.set(entry.member, entry.score);
        return 1;
      },
    ),
    zrem: jest.fn(async (key: string, member: string) => {
      return zsets.get(key)?.delete(member) ? 1 : 0;
    }),
    eval: jest.fn(async (_script: string, keys: string[], args: string[]) => {
      if (kv.get(keys[0]) === args[0]) {
        kv.delete(keys[0]);
        return 1;
      }
      return 0;
    }),
  };
}

function mockListSnapshots(
  items: Array<{ snapshotId: string; names: string[] }>,
) {
  (Sandbox.listSnapshots as jest.Mock).mockReturnValue({
    hasNext: false,
    nextItems: jest.fn(async () => items),
  });
}

describe("runAutomaticWorkspaceBackup", () => {
  const userId = "user-backup-1";
  const sandboxId = "sbx-123456";
  const region = "us-east-1" as const;
  const utcDay = "2026-12-30";
  const nowMs = Date.parse("2026-12-30T15:00:00.000Z");
  let redis: ReturnType<typeof createFakeRedis>;

  beforeEach(async () => {
    jest.clearAllMocks();
    delete process.env.CLOUD_WORKSPACE_BACKUPS_WRITES_DISABLED;
    delete process.env.CLOUD_WORKSPACE_BACKUPS_ENABLED_REGIONS;
    redis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(redis);
    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValue(true);
    (reconcileActiveAgentRuns as jest.Mock).mockResolvedValue("idle");
    (readCloudWorkspaceState as jest.Mock).mockResolvedValue({
      version: 1,
      phase: "e2b",
      token: "tok-1",
      sourceId: sandboxId,
      destinationId: sandboxId,
      region,
      origin: "created",
    });
    (Sandbox.getInfo as jest.Mock).mockResolvedValue({
      sandboxId,
      state: "running",
      envdVersion: "0.10.2",
      metadata: {
        userID: userId,
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
        sandboxVersion: "v13",
        secure: "true",
      },
    });
    (Sandbox.getMetrics as jest.Mock).mockResolvedValue([
      {
        timestamp: new Date(nowMs - 5_000),
        cpuUsedPct: 12,
        cpuCount: 4,
        memUsed: 1024 * 1024 * 1024,
        memTotal: 4096 * 1024 * 1024,
        diskUsed: 2 * 1024 ** 3,
        diskTotal: 20 * 1024 ** 3,
      },
    ]);
    (Sandbox.setTimeout as jest.Mock).mockResolvedValue(undefined);
    (Sandbox.deleteSnapshot as jest.Mock).mockResolvedValue(true);
    await saveBackupConfig(userId, true, nowMs - 10_000);
  });

  test("takes a verified filesystem-only backup, deduplicates same UTC day, and rotates beyond 3 without touching incident snapshots", async () => {
    const snapName = buildBackupSnapshotName(userId, sandboxId, utcDay);
    const snapId = `team/${snapName}:default`;

    // Seed 3 older verified automatic backups for this workspace.
    const older: WorkspaceBackupRecord[] = [
      "2026-12-29",
      "2026-12-28",
      "2026-12-27",
    ].map((day, idx) => {
      const name = buildBackupSnapshotName(userId, sandboxId, day);
      const ts = nowMs - (idx + 1) * 86_400_000;
      return {
        backupId: `wsb_${String(idx + 1).repeat(32)}`,
        kind: "automatic_filesystem",
        snapshotId: `team/${name}:default`,
        snapshotName: name,
        sourceSandboxId: sandboxId,
        region,
        cluster: "us",
        template: "terminal-agent-sandbox",
        sandboxVersion: "v13",
        utcDay: day,
        createdAtMs: ts,
        verifiedAtMs: ts,
        expiresAtMs: ts + CLOUD_BACKUP_RETENTION_MS,
        durationMs: 4200,
        status: "verified",
      };
    });
    await saveUserBackupRecords(userId, older);

    (Sandbox.createSnapshot as jest.Mock).mockResolvedValue({
      snapshotId: snapId,
      names: [snapId],
    });
    mockListSnapshots([{ snapshotId: snapId, names: [snapId] }]);

    const result = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });

    expect(result.outcome).toBe("verified");
    expect(result.verifiedBackupCount).toBe(3);
    expect(result.rotatedCount).toBe(1);
    expect(Sandbox.createSnapshot).toHaveBeenCalledWith(
      sandboxId,
      expect.objectContaining({
        mode: "filesystem",
        name: snapName,
        retries: 0,
      }),
    );
    expect(Sandbox.connect).not.toHaveBeenCalled();

    // Only the oldest (2026-12-27) automatic backup was deleted.
    const oldestName = buildBackupSnapshotName(userId, sandboxId, "2026-12-27");
    expect(Sandbox.deleteSnapshot).toHaveBeenCalledTimes(1);
    expect(Sandbox.deleteSnapshot).toHaveBeenCalledWith(
      `team/${oldestName}:default`,
      expect.any(Object),
    );

    const remaining = await listUserBackupRecords(userId);
    expect(remaining.map((r) => r.utcDay)).toEqual([
      "2026-12-30",
      "2026-12-29",
      "2026-12-28",
    ]);

    // Analytics must NEVER log raw snapshot IDs.
    const eventCall = (phLogger.event as jest.Mock).mock.calls.find(
      ([name]) => name === "cloud_workspace_backup_completed",
    );
    expect(eventCall).toBeDefined();
    expect(JSON.stringify(eventCall?.[1])).not.toContain(snapId);

    // Second invocation on the same UTC day deduplicates cleanly.
    (Sandbox.createSnapshot as jest.Mock).mockClear();
    const second = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs: nowMs + 60_000,
    });
    expect(second.outcome).toBe("skipped_already_backed_up_today");
    expect(Sandbox.createSnapshot).not.toHaveBeenCalled();
  });

  test("never wakes a paused sandbox", async () => {
    (Sandbox.getInfo as jest.Mock).mockResolvedValue({
      sandboxId,
      state: "paused",
      envdVersion: "0.10.2",
      metadata: {
        userID: userId,
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
        sandboxVersion: "v13",
        secure: "true",
      },
    });

    const result = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });

    expect(result.outcome).toBe("skipped_paused");
    expect(Sandbox.connect).not.toHaveBeenCalled();
    expect(Sandbox.createSnapshot).not.toHaveBeenCalled();
  });

  test("never silently falls back to a memory snapshot when filesystem mode is disabled or unsupported", async () => {
    const disabledError = new (
      SandboxError as unknown as new (m: string, s: number) => Error
    )("400: snapshot_filesystem_only_disabled", 400);
    (Sandbox.createSnapshot as jest.Mock).mockRejectedValueOnce(disabledError);

    const disabledRes = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });
    expect(disabledRes.outcome).toBe("failed_filesystem_snapshot_disabled");
    expect(Sandbox.createSnapshot).toHaveBeenCalledTimes(1);

    // Test 409 unsupported_node on next day: still never falls back to full.
    const unsupportedErr = new (
      SandboxError as unknown as new (m: string, s: number) => Error
    )("409: snapshot_filesystem_only_unsupported_node", 409);
    (Sandbox.createSnapshot as jest.Mock).mockRejectedValueOnce(unsupportedErr);
    const unsupportedRes = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay: "2026-12-31",
      nowMs: nowMs + 86_400_000,
    });
    expect(unsupportedRes.outcome).toBe("failed_unsupported_node");
    expect(Sandbox.createSnapshot).toHaveBeenCalledTimes(2);
  });

  test("skips busy workspaces, unhealthy saturation, and writes kill-switch", async () => {
    (reconcileActiveAgentRuns as jest.Mock).mockResolvedValueOnce("active");
    const busy = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });
    expect(busy.outcome).toBe("skipped_busy_active_tasks");
    expect(Sandbox.createSnapshot).not.toHaveBeenCalled();

    (Sandbox.getMetrics as jest.Mock).mockResolvedValueOnce([
      {
        timestamp: new Date(nowMs - 5_000),
        cpuUsedPct: 99,
        cpuCount: 4,
        memUsed: 3900 * 1024 * 1024,
        memTotal: 4096 * 1024 * 1024,
        diskUsed: 2 * 1024 ** 3,
        diskTotal: 20 * 1024 ** 3,
      },
    ]);
    const unhealthy = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });
    expect(unhealthy.outcome).toBe("skipped_unhealthy");

    process.env.CLOUD_WORKSPACE_BACKUPS_WRITES_DISABLED = "true";
    const pausedWrites = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });
    expect(pausedWrites.outcome).toBe("skipped_writes_disabled");
  });

  test("reconciles an uncertain prior timeout attempt without creating a duplicate snapshot", async () => {
    const snapName = buildBackupSnapshotName(userId, sandboxId, utcDay);
    const snapId = `team/${snapName}:default`;
    redis.kv.set(
      cloudWorkspaceBackupDayKey(userId, sandboxId, utcDay),
      JSON.stringify({
        attemptId: "11111111-1111-4111-8111-111111111111",
        status: "uncertain",
        snapshotName: snapName,
        startedAtMs: nowMs - 30_000,
        updatedAtMs: nowMs - 20_000,
        failureReason: "failed_uncertain_timeout",
      }),
    );
    mockListSnapshots([{ snapshotId: snapId, names: [snapId] }]);

    const result = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });

    expect(result.outcome).toBe("reconciled_verified");
    expect(Sandbox.createSnapshot).not.toHaveBeenCalled();
    const saved = await listUserBackupRecords(userId);
    expect(saved).toHaveLength(1);
    expect(saved[0].snapshotId).toBe(snapId);
  });

  test("skips when user has not opted in to automatic backups", async () => {
    redis.kv.delete(cloudWorkspaceBackupsConfigKey(userId));
    const result = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });
    expect(result.outcome).toBe("skipped_not_enabled");
    expect(Sandbox.createSnapshot).not.toHaveBeenCalled();
  });
});
