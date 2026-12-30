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
  phLogger: {
    event: jest.fn(),
    warn: jest.fn(),
    flush: jest.fn(async () => {}),
  },
}));

jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(async () => {}),
}));

jest.mock("@/lib/api/agent-run-reconciliation", () => ({
  reconcileActiveAgentRuns: jest.fn(async () => "idle"),
}));

jest.mock("@/lib/evidence-holds", () => ({
  claimEvidenceDeletion: jest.fn(async () => ({
    release: jest.fn(async () => {}),
  })),
}));

jest.mock("@/lib/ai/tools/utils/cloud-background-processes", () => ({
  listCloudBackgroundProcesses: jest.fn(async () => []),
}));

const mockClientTrigger = jest.fn(async () => ({ id: "run-backup-1" }));
const mockTriggerClientCtor = jest.fn(() => ({
  tasks: {
    trigger: mockClientTrigger,
  },
}));

jest.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: {
    create: jest.fn(async (key: string) => `idem:${key}`),
  },
  TriggerClient: jest.fn((...args: unknown[]) =>
    mockTriggerClientCtor(...args),
  ),
  tasks: {
    trigger: jest.fn(async () => ({ id: "run-backup-1" })),
  },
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
import { claimEvidenceDeletion } from "@/lib/evidence-holds";
import { listCloudBackgroundProcesses } from "@/lib/ai/tools/utils/cloud-background-processes";
import { idempotencyKeys } from "@trigger.dev/sdk";
import {
  cloudRecoveryConsentKey,
  cloudResumeFailureKey,
  cloudWorkspaceStateKey,
  readCloudWorkspaceState,
  recoveryResultKeyFor,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { runAutomaticWorkspaceBackup } from "../backup-runner";
import { scheduleAutomaticCloudWorkspaceBackupIfEligible } from "../dispatch";
import {
  CLOUD_WORKSPACE_BACKUP_PENDING_ZSET,
  buildBackupSnapshotName,
  cloudWorkspaceBackupDayKey,
  cloudWorkspaceBackupsConfigKey,
  cloudWorkspaceBackupsKey,
  listPendingBackupAttemptsStrict,
  listUserBackupRecords,
  markBackupRecordPendingDelete,
  recordRestoredCopyLineage,
  removeBackupRecordFromStore,
  saveBackupConfig,
  saveUserBackupRecords,
} from "../store";
import {
  CLOUD_BACKUP_RETENTION_MS,
  type WorkspaceBackupRecord,
} from "../types";

function createFakeRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const zsets = new Map<string, Map<string, number>>();
  return {
    kv,
    hashes,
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
      for (const k of keys) {
        if (kv.delete(k)) n++;
        if (hashes.delete(k)) n++;
      }
      return n;
    }),
    hset: jest.fn(async (key: string, obj: Record<string, string>) => {
      let h = hashes.get(key);
      if (!h) {
        h = new Map();
        hashes.set(key, h);
      }
      for (const [f, v] of Object.entries(obj)) h.set(f, v);
      return 1;
    }),
    hdel: jest.fn(async (key: string, field: string) => {
      return hashes.get(key)?.delete(field) ? 1 : 0;
    }),
    hgetall: jest.fn(async (key: string) => {
      const h = hashes.get(key);
      if (!h || h.size === 0) return null;
      return Object.fromEntries(h.entries());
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
    eval: jest.fn(async (script: string, keys: string[], args: string[]) => {
      // recordVerifiedBackupAndFindExcess atomic Lua script
      if (script.includes("rejected_cleanup")) {
        const stateRaw = kv.get(keys[2]);
        if (!stateRaw) return JSON.stringify({ status: "rejected_cleanup" });
        const state = JSON.parse(stateRaw);
        if (state.phase !== "e2b" || state.destinationId !== args[3]) {
          return JSON.stringify({ status: "rejected_cleanup" });
        }
        const listRaw = kv.get(keys[0]);
        let list: WorkspaceBackupRecord[] = [];
        if (listRaw !== undefined) {
          try {
            const parsed = JSON.parse(listRaw);
            if (!Array.isArray(parsed)) {
              return JSON.stringify({ status: "corrupt" });
            }
            list = parsed;
          } catch {
            return JSON.stringify({ status: "corrupt" });
          }
        }
        const newRec = JSON.parse(args[0]) as WorkspaceBackupRecord;
        const maxPerWs = Number(args[1]) || 3;
        const maxStored = Number(args[2]) || 30;
        const userIdArg = args[4];
        const allowRot = args[5] === "1";
        const updated = [
          newRec,
          ...list.filter(
            (item) =>
              item.backupId !== newRec.backupId &&
              item.snapshotId !== newRec.snapshotId &&
              item.snapshotName !== newRec.snapshotName,
          ),
        ]
          .sort((a, b) => b.createdAtMs - a.createdAtMs)
          .slice(0, maxStored);
        const verified: WorkspaceBackupRecord[] = [];
        const excess: WorkspaceBackupRecord[] = [];
        for (const item of updated) {
          if (
            item.status === "verified" &&
            !item.pruneWhenUnused &&
            item.sourceSandboxId === newRec.sourceSandboxId &&
            item.cluster === newRec.cluster
          ) {
            if (allowRot && verified.length >= maxPerWs) {
              item.pruneWhenUnused = true;
              excess.push(item);
            } else {
              verified.push(item);
            }
          }
        }
        kv.set(keys[0], JSON.stringify(updated));
        let z = zsets.get(keys[1]);
        if (!z) {
          z = new Map();
          zsets.set(keys[1], z);
        }
        z.set(`${userIdArg}|${newRec.backupId}`, newRec.expiresAtMs);
        for (const old of excess) {
          z.set(`${userIdArg}|${old.backupId}`, 0);
        }
        return JSON.stringify({ status: "ok", verified, excess });
      }
      // removeBackupRecordFromStore atomic Lua script
      if (script.includes("item.backupId ~= ARGV[1]")) {
        const raw = kv.get(keys[0]);
        if (raw === undefined) {
          zsets.get(keys[1])?.delete(args[1]);
          return 1;
        }
        let list: WorkspaceBackupRecord[];
        try {
          const parsed = JSON.parse(raw);
          if (!Array.isArray(parsed)) return -1;
          list = parsed;
        } catch {
          return -1;
        }
        const remaining = list.filter((item) => item.backupId !== args[0]);
        if (remaining.length === 0) kv.delete(keys[0]);
        else kv.set(keys[0], JSON.stringify(remaining));
        zsets.get(keys[1])?.delete(args[1]);
        return 1;
      }
      // markBackupRecordPendingDelete atomic Lua script
      if (script.includes("item.status = 'pending_delete'")) {
        const raw = kv.get(keys[0]);
        if (raw === undefined) return 0;
        let list: WorkspaceBackupRecord[];
        try {
          const parsed = JSON.parse(raw);
          if (!Array.isArray(parsed)) return -1;
          list = parsed;
        } catch {
          return -1;
        }
        let changed = false;
        for (const item of list) {
          if (item.backupId === args[0]) {
            item.status = "pending_delete";
            changed = true;
          }
        }
        if (changed) {
          kv.set(keys[0], JSON.stringify(list));
          let z = zsets.get(keys[1]);
          if (!z) {
            z = new Map();
            zsets.set(keys[1], z);
          }
          z.set(args[1], 0);
        }
        return changed ? 1 : 0;
      }
      // markBackupRecordRetainedByRestoredCopy atomic Lua script
      if (script.includes("holdingRestoredSandboxIds")) {
        const raw = kv.get(keys[0]);
        if (raw === undefined) return 0;
        let list: WorkspaceBackupRecord[];
        try {
          const parsed = JSON.parse(raw);
          if (!Array.isArray(parsed)) return -1;
          list = parsed;
        } catch {
          return -1;
        }
        const setPrune = args[2] === "1";
        const hasIds = args[3] !== "";
        const ids = hasIds ? (JSON.parse(args[3]) as string[]) : null;
        const hasNext = args[4] !== "";
        const nextAt = hasNext ? Number(args[4]) : null;
        let changed = false;
        for (const item of list) {
          if (item.backupId === args[0]) {
            item.status = "verified";
            if (setPrune) item.pruneWhenUnused = true;
            if (hasIds) {
              if (ids && ids.length > 0) item.holdingRestoredSandboxIds = ids;
              else delete item.holdingRestoredSandboxIds;
            }
            changed = true;
          }
        }
        if (changed) {
          kv.set(keys[0], JSON.stringify(list));
          if (hasNext && nextAt !== null) {
            let z = zsets.get(keys[1]);
            if (!z) {
              z = new Map();
              zsets.set(keys[1], z);
            }
            z.set(args[1], nextAt);
          }
        }
        return changed ? 1 : 0;
      }
      // Lock release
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
    (claimEvidenceDeletion as jest.Mock).mockResolvedValue({
      release: jest.fn(async () => {}),
    });
    (listCloudBackgroundProcesses as jest.Mock).mockResolvedValue([]);
    (Sandbox.connect as jest.Mock).mockResolvedValue({ sandboxId });
    const activeBinding = {
      version: 1,
      phase: "e2b",
      token: "tok-1",
      sourceId: sandboxId,
      destinationId: sandboxId,
      region,
      origin: "created",
    };
    (readCloudWorkspaceState as jest.Mock).mockResolvedValue(activeBinding);
    redis.kv.set(cloudWorkspaceStateKey(userId), JSON.stringify(activeBinding));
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
    // Real background process registry was inspected on the already-running sandbox.
    expect(listCloudBackgroundProcesses).toHaveBeenCalledTimes(1);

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
    expect(listCloudBackgroundProcesses).not.toHaveBeenCalled();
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

  test("skips with skipped_busy_background_work when real background registry reports a running process", async () => {
    (listCloudBackgroundProcesses as jest.Mock).mockResolvedValueOnce([
      {
        id: "bg-12345678",
        pid: 9001,
        startedAt: nowMs - 10_000,
        label: "python3 scan.py",
        logPath: "/tmp/hackerai-background/bg-12345678.log",
      },
    ]);

    const result = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });
    expect(result.outcome).toBe("skipped_busy_background_work");
    expect(Sandbox.connect).toHaveBeenCalledTimes(1);
    expect(Sandbox.createSnapshot).not.toHaveBeenCalled();
  });

  test("retains excess backups without deleting or marking pending_delete when account is under evidence hold", async () => {
    const existing: WorkspaceBackupRecord[] = [1, 2, 3].map((daysAgo) => ({
      backupId: `wsb_0000000000000000000000000000000${daysAgo}`,
      kind: "automatic_filesystem",
      snapshotId: `team/hac-wsb-aaa-2026122${9 - daysAgo}:default`,
      snapshotName: buildBackupSnapshotName(
        userId,
        sandboxId,
        `2026-12-2${9 - daysAgo}`,
      ),
      sourceSandboxId: sandboxId,
      region,
      cluster: "us",
      template: "terminal-agent-sandbox",
      sandboxVersion: "v13",
      utcDay: `2026-12-2${9 - daysAgo}`,
      createdAtMs: nowMs - daysAgo * 86_400_000,
      verifiedAtMs: nowMs - daysAgo * 86_400_000,
      expiresAtMs: nowMs + CLOUD_BACKUP_RETENTION_MS,
      durationMs: 4000,
      status: "verified",
    }));
    await saveUserBackupRecords(userId, existing);

    (claimEvidenceDeletion as jest.Mock).mockRejectedValueOnce(
      new Error("EVIDENCE_HOLD"),
    );
    const snapName = buildBackupSnapshotName(userId, sandboxId, utcDay);
    const snapId = `team/${snapName}:default`;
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
    expect(result.rotatedCount).toBe(0);
    expect(Sandbox.deleteSnapshot).not.toHaveBeenCalled();
    const stored = await listUserBackupRecords(userId);
    expect(stored).toHaveLength(4);
    expect(stored.every((item) => item.status === "verified")).toBe(true);
  });

  test("deletes newly created snapshot and skips registration if user cleanup started mid-snapshot", async () => {
    const snapName = buildBackupSnapshotName(userId, sandboxId, utcDay);
    const snapId = `team/${snapName}:default`;
    (Sandbox.createSnapshot as jest.Mock).mockImplementationOnce(async () => {
      // Simulate concurrent account/workspace cleanup transitioning state to cleanup.
      redis.kv.set(
        cloudWorkspaceStateKey(userId),
        JSON.stringify({ version: 1, phase: "cleanup", token: "clean-1" }),
      );
      return { snapshotId: snapId, names: [snapId] };
    });
    mockListSnapshots([{ snapshotId: snapId, names: [snapId] }]);
    (Sandbox.deleteSnapshot as jest.Mock).mockResolvedValue(true);

    const result = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });

    expect(result.outcome).toBe("skipped_recovery_or_cleanup");
    expect(Sandbox.deleteSnapshot).toHaveBeenCalledWith(
      snapId,
      expect.any(Object),
    );
    expect(await listUserBackupRecords(userId)).toHaveLength(0);
  });

  test("rejects atomic list mutations when backup store payload is corrupt without clobbering stored data", async () => {
    redis.kv.set(cloudWorkspaceBackupsKey(userId), "{corrupt-json");
    await expect(
      markBackupRecordPendingDelete(
        userId,
        "wsb_11111111111111111111111111111111",
      ),
    ).rejects.toThrow(/corrupt/i);
    await expect(
      removeBackupRecordFromStore(
        userId,
        "wsb_11111111111111111111111111111111",
      ),
    ).rejects.toThrow(/corrupt/i);
    expect(redis.kv.get(cloudWorkspaceBackupsKey(userId))).toBe(
      "{corrupt-json",
    );
  });

  test("dispatch detaches from parent context, passes region/version, and uses a short coalescing window", async () => {
    const prevVersion = process.env.TRIGGER_VERSION;
    process.env.TRIGGER_VERSION = "20261230.1";
    try {
      const scheduled = await scheduleAutomaticCloudWorkspaceBackupIfEligible({
        userId,
        region: "eu-central-1",
        nowMs,
      });
      // Binding in setup is us-east-1, so eu-central-1 skips; test matching region.
      expect(scheduled).toBe(false);

      const scheduledUs = await scheduleAutomaticCloudWorkspaceBackupIfEligible(
        {
          userId,
          region,
          convexUrl: "https://pr-3488-preview.convex.cloud",
          nowMs,
        },
      );
      expect(scheduledUs).toBe(true);
      expect(mockTriggerClientCtor).toHaveBeenCalledWith({
        inheritContext: false,
      });
      expect(idempotencyKeys.create).toHaveBeenCalledTimes(1);
      expect(mockClientTrigger).toHaveBeenCalledWith(
        "cloud-workspace-backup",
        expect.objectContaining({
          userId,
          sandboxId,
          region,
          convexUrl: "https://pr-3488-preview.convex.cloud",
        }),
        expect.objectContaining({
          region,
          delay: "20s",
          version: "20261230.1",
          idempotencyKeyTTL: "10m",
        }),
      );

      // A later run after the 5-minute coalescing window gets a fresh key so
      // an earlier transient skip never suppresses backups for 24 hours.
      const firstKey = (
        mockClientTrigger.mock.calls[0][2] as {
          idempotencyKey: string;
        }
      ).idempotencyKey;
      await scheduleAutomaticCloudWorkspaceBackupIfEligible({
        userId,
        region,
        nowMs: nowMs + 6 * 60_000,
      });
      const secondKey = (
        mockClientTrigger.mock.calls[1][2] as {
          idempotencyKey: string;
        }
      ).idempotencyKey;
      expect(secondKey).not.toBe(firstKey);
    } finally {
      if (prevVersion === undefined) delete process.env.TRIGGER_VERSION;
      else process.env.TRIGGER_VERSION = prevVersion;
    }
  });

  test("does not skip backups for completed recovery markers or obsolete resume failures, while skipping active recovery", async () => {
    const snapName = buildBackupSnapshotName(userId, sandboxId, utcDay);
    const snapId = `team/${snapName}:default`;
    (Sandbox.createSnapshot as jest.Mock).mockResolvedValue({
      snapshotId: snapId,
      names: [snapId],
    });
    mockListSnapshots([{ snapshotId: snapId, names: [snapId] }]);

    // Retained completed recovery result + declined consent + failure for a different sandbox must not block backups.
    redis.kv.set(
      cloudRecoveryConsentKey(userId),
      JSON.stringify({ status: "declined", token: "tok-old" }),
    );
    redis.kv.set(
      recoveryResultKeyFor(userId),
      JSON.stringify({
        token: "tok-old",
        status: "verified_ready",
        sandboxId: "sbx-older",
        region,
      }),
    );
    redis.kv.set(
      cloudResumeFailureKey(userId),
      JSON.stringify({ sandboxId: "sbx-older", region }),
    );

    const allowed = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });
    expect(allowed.outcome).toBe("verified");

    // Active confirmed recovery consent still skips cleanly.
    const nextDay = "2026-12-31";
    redis.kv.set(
      cloudRecoveryConsentKey(userId),
      JSON.stringify({ status: "confirmed", token: "tok-active" }),
    );
    const blocked = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay: nextDay,
      nowMs: nowMs + 86_400_000,
    });
    expect(blocked.outcome).toBe("skipped_recovery_or_cleanup");

    // Executing consent with a matching verified_ready result permits backup,
    // while mismatched token, sandboxId, or region each blocks backup.
    const validConsent = {
      status: "executing",
      token: "tok-exec-1",
      target: { sandboxId, region },
    };
    const validResult = {
      token: "tok-exec-1",
      status: "verified_ready",
      sandboxId,
      region,
    };
    for (const badResult of [
      { ...validResult, token: "tok-wrong" },
      { ...validResult, sandboxId: "sbx-wrong" },
      { ...validResult, region: "eu-central-1" },
    ]) {
      redis.kv.set(
        cloudRecoveryConsentKey(userId),
        JSON.stringify(validConsent),
      );
      redis.kv.set(recoveryResultKeyFor(userId), JSON.stringify(badResult));
      redis.kv.delete(cloudResumeFailureKey(userId));
      const mismatch = await runAutomaticWorkspaceBackup({
        userId,
        sandboxId,
        region,
        utcDay: nextDay,
        nowMs: nowMs + 86_400_000,
      });
      expect(mismatch.outcome).toBe("skipped_recovery_or_cleanup");
    }

    redis.kv.set(cloudRecoveryConsentKey(userId), JSON.stringify(validConsent));
    redis.kv.set(recoveryResultKeyFor(userId), JSON.stringify(validResult));
    const snapName2 = buildBackupSnapshotName(userId, sandboxId, nextDay);
    const snapId2 = `team/${snapName2}:default`;
    (Sandbox.createSnapshot as jest.Mock).mockResolvedValueOnce({
      snapshotId: snapId2,
      names: [snapId2],
    });
    mockListSnapshots([{ snapshotId: snapId2, names: [snapId2] }]);
    const execMatched = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay: nextDay,
      nowMs: nowMs + 86_400_000,
    });
    expect(execMatched.outcome).toBe("verified");
  });

  test("marks ambiguous provider errors uncertain and allows dispatch after stale in_progress attempts", async () => {
    const snapName = buildBackupSnapshotName(userId, sandboxId, utcDay);
    (Sandbox.createSnapshot as jest.Mock).mockRejectedValueOnce(
      new Error("502 bad gateway"),
    );
    const failed = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });
    expect(failed.outcome).toBe("failed_provider_error");
    const dayRaw = redis.kv.get(
      cloudWorkspaceBackupDayKey(userId, sandboxId, utcDay),
    );
    expect(JSON.parse(dayRaw!).status).toBe("uncertain");

    // Fresh in_progress blocks dispatch; stale in_progress (>10m) allows dispatch.
    redis.kv.set(
      cloudWorkspaceBackupDayKey(userId, sandboxId, utcDay),
      JSON.stringify({
        attemptId: "22222222-2222-4222-8222-222222222222",
        status: "in_progress",
        snapshotName: snapName,
        startedAtMs: nowMs,
        updatedAtMs: nowMs,
      }),
    );
    expect(
      await scheduleAutomaticCloudWorkspaceBackupIfEligible({
        userId,
        region,
        nowMs: nowMs + 2 * 60_000,
      }),
    ).toBe(false);
    expect(
      await scheduleAutomaticCloudWorkspaceBackupIfEligible({
        userId,
        region,
        nowMs: nowMs + 11 * 60_000,
      }),
    ).toBe(true);
  });

  test("durably registers uncertain timeout and verification-failed attempts for cleanup and clears pending on verification", async () => {
    const snapName = buildBackupSnapshotName(userId, sandboxId, utcDay);

    // 1. Timeout on createSnapshot records a durable uncertain pending attempt without snapshotId.
    (Sandbox.createSnapshot as jest.Mock).mockRejectedValueOnce(
      new Error("request timed out"),
    );
    const timeoutRes = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });
    expect(timeoutRes.outcome).toBe("failed_uncertain_timeout");

    const afterTimeout = await listPendingBackupAttemptsStrict(userId);
    expect(afterTimeout).toHaveLength(1);
    expect(afterTimeout[0]).toMatchObject({
      snapshotName: snapName,
      status: "uncertain",
      sourceSandboxId: sandboxId,
      region,
    });
    expect(afterTimeout[0].snapshotId).toBeUndefined();
    expect(
      redis.zsets
        .get(CLOUD_WORKSPACE_BACKUP_PENDING_ZSET)
        ?.has(`${userId}|${snapName}`),
    ).toBe(true);

    // 2. Verification failure after snapshotId is returned persists that exact snapshotId durably.
    const day2 = "2026-12-31";
    const snapName2 = buildBackupSnapshotName(userId, sandboxId, day2);
    (Sandbox.createSnapshot as jest.Mock).mockResolvedValueOnce({
      snapshotId: "snap_unverified_id",
      names: [snapName2],
    });
    (Sandbox.listSnapshots as jest.Mock).mockReturnValueOnce({
      hasNext: false,
      nextItems: jest.fn(async () => []),
    });
    const unverifiedRes = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay: day2,
      nowMs: nowMs + 86_400_000,
    });
    expect(unverifiedRes.outcome).toBe("failed_verification");

    const afterUnverified = await listPendingBackupAttemptsStrict(userId);
    expect(
      afterUnverified.find((a) => a.snapshotName === snapName2),
    ).toMatchObject({
      snapshotName: snapName2,
      snapshotId: "snap_unverified_id",
      status: "uncertain",
    });

    // 3. Successful verified backup removes its pending attempt cleanly.
    const day3 = "2027-01-01";
    const snapName3 = buildBackupSnapshotName(userId, sandboxId, day3);
    (Sandbox.createSnapshot as jest.Mock).mockResolvedValueOnce({
      snapshotId: "snap_verified_ok",
      names: [snapName3],
    });
    (Sandbox.listSnapshots as jest.Mock).mockReturnValueOnce({
      hasNext: false,
      nextItems: jest.fn(async () => [
        { snapshotId: "snap_verified_ok", names: [snapName3] },
      ]),
    });
    const okRes = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay: day3,
      nowMs: nowMs + 2 * 86_400_000,
    });
    expect(okRes.outcome).toBe("verified");
    const afterVerified = await listPendingBackupAttemptsStrict(userId);
    expect(
      afterVerified.find((a) => a.snapshotName === snapName3),
    ).toBeUndefined();
  });

  test("does not delete rejected snapshot without an evidence-deletion claim and keeps a durable pending cleanup record", async () => {
    const day4 = "2027-01-02";
    const snapName4 = buildBackupSnapshotName(userId, sandboxId, day4);
    (claimEvidenceDeletion as jest.Mock).mockRejectedValueOnce(
      new Error("evidence hold active"),
    );
    (Sandbox.createSnapshot as jest.Mock).mockImplementationOnce(async () => {
      // Simulate workspace binding changing during snapshot creation.
      redis.kv.delete(cloudWorkspaceStateKey(userId));
      return { snapshotId: "snap_held_rejected", names: [snapName4] };
    });
    (Sandbox.listSnapshots as jest.Mock).mockReturnValueOnce({
      hasNext: false,
      nextItems: jest.fn(async () => [
        { snapshotId: "snap_held_rejected", names: [snapName4] },
      ]),
    });

    const res = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay: day4,
      nowMs: nowMs + 3 * 86_400_000,
    });
    expect(res.outcome).toBe("skipped_recovery_or_cleanup");
    // Must NOT delete without an active evidence-deletion claim.
    expect(Sandbox.deleteSnapshot).not.toHaveBeenCalled();
    // Must keep a durable pending cleanup record with snapshotId for the hold-aware sweep.
    const pending = await listPendingBackupAttemptsStrict(userId);
    expect(pending.find((a) => a.snapshotName === snapName4)).toMatchObject({
      snapshotName: snapName4,
      snapshotId: "snap_held_rejected",
      status: "uncertain",
      cleanupAfterMs: 0,
    });
  });

  test("rotation keeps oldest backup visible with pruneWhenUnused when E2B refuses deletion because a restored copy exists", async () => {
    const oldestId = "wsb_33333333333333333333333333333333";
    const older: WorkspaceBackupRecord[] = [
      { day: "2026-12-29", id: "wsb_11111111111111111111111111111111" },
      { day: "2026-12-28", id: "wsb_22222222222222222222222222222222" },
      { day: "2026-12-27", id: oldestId },
    ].map(({ day, id }, idx) => {
      const name = buildBackupSnapshotName(userId, sandboxId, day);
      const ts = nowMs - (idx + 1) * 86_400_000;
      return {
        backupId: id,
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
    await recordRestoredCopyLineage(userId, {
      restoredSandboxId: "sbx-restored-copy99",
      restoreToken: "55555555-5555-4555-8555-555555555555",
      backupId: oldestId,
      region,
      cluster: "us",
      voluntaryRestore: true,
      createdAtMs: nowMs - 10_000,
    });

    const snapName = buildBackupSnapshotName(userId, sandboxId, utcDay);
    const snapId = `team/${snapName}:default`;
    (Sandbox.createSnapshot as jest.Mock).mockResolvedValueOnce({
      snapshotId: snapId,
      names: [snapId],
    });
    mockListSnapshots([{ snapshotId: snapId, names: [snapId] }]);
    (Sandbox.deleteSnapshot as jest.Mock).mockRejectedValueOnce(
      new SandboxError(
        "400: cannot delete template old because there are paused sandboxes using it",
        400,
      ),
    );
    (Sandbox.getInfo as jest.Mock)
      .mockResolvedValueOnce({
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
      })
      .mockResolvedValueOnce({
        sandboxId: "sbx-restored-copy99",
        state: "paused",
      });

    const result = await runAutomaticWorkspaceBackup({
      userId,
      sandboxId,
      region,
      utcDay,
      nowMs,
    });
    expect(result.outcome).toBe("verified");
    expect(result.rotatedCount).toBe(0);

    const stored = await listUserBackupRecords(userId);
    const keptOldest = stored.find((item) => item.backupId === oldestId);
    expect(keptOldest).toBeDefined();
    expect(keptOldest?.status).toBe("verified");
    expect(keptOldest?.pruneWhenUnused).toBe(true);
    expect(keptOldest?.holdingRestoredSandboxIds).toEqual([
      "sbx-restored-copy99",
    ]);
  });
});
