jest.mock("@e2b/code-interpreter", () => ({
  Sandbox: {
    create: jest.fn(),
    getInfo: jest.fn(),
    listSnapshots: jest.fn(),
    deleteSnapshot: jest.fn(),
    kill: jest.fn(),
  },
}));

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: jest.fn(),
}));

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: jest.fn(),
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

jest.mock("@/lib/ai/tools/utils/cloud-workspace-sizing", () => ({
  resolveCloudWorkspaceSize: jest.fn(async () => "standard"),
  createAtWorkspaceSize: jest.fn(async (_size, create) => ({
    sandbox: await create({ cpuCount: 4, memoryMB: 4096 }),
    sizing: {
      size: "standard",
      current: { cpuCount: 4, memoryMB: 4096 },
      observe: false,
    },
  })),
}));

jest.mock("@/lib/cloud-network/service", () => ({
  readNetworkSettings: jest.fn(async () => ({
    policy: { mode: "restricted", allow: ["example.com"] },
    revision: 2,
    status: "applied",
  })),
  ensureCloudNetwork: jest.fn(async () => {}),
}));

jest.mock("@/lib/cloud-network/managed-egress", () => ({
  resolveManagedEgress: jest.fn(() => null),
  managedEgressForCluster: jest.fn(() => null),
  desiredE2BNetwork: jest.fn((policy) => ({
    allowOut: policy.mode === "restricted" ? policy.allow : undefined,
    denyOut: policy.mode === "restricted" ? ["0.0.0.0/0"] : undefined,
  })),
}));

import { Sandbox } from "@e2b/code-interpreter";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { getConvexClient } from "@/lib/db/convex-client";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import {
  cloudResumeFailureKey,
  cloudWorkspaceRegionKey,
  cloudWorkspaceSelectionHistoryKey,
  cloudWorkspaceStateKey,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { hasUnrecognizedWorkspaceMetadata } from "@/lib/ai/tools/utils/e2b-disk-recovery";
import {
  BackupRestoreError,
  restoreWorkspaceBackupAsNewCopy,
  switchToRestoredWorkspace,
} from "../restore";
import {
  deleteAllCloudWorkspaceBackupsForUser,
  observeCloudTaskCompletedForBackupExperiment,
  observeQualifyingResumeFailureForBackupExperiment,
  sweepExpiredAndOrphanBackups,
} from "../cleanup";
import {
  CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET,
  buildBackupSnapshotName,
  expiryZsetMember,
  listUserBackupRecords,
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
    get: jest.fn(async (key: string) => {
      const raw = kv.get(key);
      if (raw === undefined) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }),
    set: jest.fn(
      async (key: string, value: string, opts?: { nx?: boolean }) => {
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
    hset: jest.fn(async (key: string, obj: Record<string, string>) => {
      let h = hashes.get(key);
      if (!h) {
        h = new Map();
        hashes.set(key, h);
      }
      for (const [f, v] of Object.entries(obj)) h.set(f, v);
      return 1;
    }),
    hget: jest.fn(async (key: string, field: string) => {
      return hashes.get(key)?.get(field) ?? null;
    }),
    expire: jest.fn(async () => 1),
    zadd: jest.fn(
      async (key: string, entry: { score: number; member: string }) => {
        let z = zsets.get(key);
        if (!z) {
          z = new Map();
          zsets.set(key, z);
        }
        z.set(entry.member, entry.score);
        return 1;
      },
    ),
    zrem: jest.fn(async (key: string, member: string) => {
      return zsets.get(key)?.delete(member) ? 1 : 0;
    }),
    zrange: jest.fn(async (key: string, min: number, max: number) => {
      const z = zsets.get(key);
      if (!z) return [];
      return [...z.entries()]
        .filter(([, score]) => score >= min && score <= max)
        .sort((a, b) => a[1] - b[1])
        .map(([member]) => member);
    }),
    eval: jest.fn(async (script: string, keys: string[], args: string[]) => {
      // claimBackupRestore
      if (script.includes("current.status == 'restoring'")) {
        const raw = kv.get(keys[0]);
        if (raw) {
          const cur = JSON.parse(raw);
          if (cur.token === args[1]) return 2;
          if (cur.status === "restoring") return 0;
        }
        kv.set(keys[0], args[0]);
        return 1;
      }
      // switchToRestoredWorkspace
      if (script.includes("priorFailure")) {
        const consentRaw = kv.get(keys[3]);
        if (consentRaw) {
          const consent = JSON.parse(consentRaw);
          if (
            consent.status === "confirmed" ||
            consent.status === "executing"
          ) {
            return 0;
          }
        }
        const raw = kv.get(keys[0]);
        if (raw) {
          const cur = JSON.parse(raw);
          if (cur.phase !== "e2b") return 0;
          if (cur.token) {
            let h = hashes.get(keys[2]);
            if (!h) {
              h = new Map();
              hashes.set(keys[2], h);
            }
            if (!h.has(cur.token)) h.set(cur.token, raw);
          }
        }
        const failRaw = kv.get(keys[4]);
        if (failRaw) {
          const failure = JSON.parse(failRaw);
          if (failure.sandboxId !== args[2]) {
            kv.delete(keys[4]);
            if (consentRaw) kv.delete(keys[3]);
          }
        }
        kv.set(keys[1], args[0]);
        kv.set(keys[0], args[1]);
        return 1;
      }
      // markPostFailureTaskCompleted
      if (script.includes("postFailureTaskRecordedAtMs")) {
        const raw = kv.get(keys[0]);
        if (!raw) return null;
        const state = JSON.parse(raw);
        if (state.postFailureTaskRecordedAtMs !== undefined) return null;
        state.postFailureTaskRecordedAtMs = Number(args[0]);
        const next = JSON.stringify(state);
        kv.set(keys[0], next);
        return next;
      }
      // markRestoredCopyTaskCompleted
      if (script.includes("completedTaskRecordedAtMs")) {
        const raw = hashes.get(keys[0])?.get(args[0]);
        if (!raw) return null;
        const state = JSON.parse(raw);
        if (state.completedTaskRecordedAtMs !== undefined) return null;
        state.completedTaskRecordedAtMs = Number(args[1]);
        const next = JSON.stringify(state);
        hashes.get(keys[0])!.set(args[0], next);
        return next;
      }
      return 1;
    }),
  };
}

describe("Cloud workspace restore, switch, cleanup, and experiment tracking", () => {
  const userId = "user-restore-1";
  const originalSandboxId = "sbx-orig-111";
  const restoredSandboxId = "sbx-copy-222";
  const region = "us-east-1" as const;
  const nowMs = Date.parse("2026-12-30T16:00:00.000Z");
  let redis: ReturnType<typeof createFakeRedis>;
  let sampleBackup: WorkspaceBackupRecord;

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "svc-key";
    redis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(redis);
    (getConvexClient as jest.Mock).mockReturnValue({
      query: jest.fn(async () => false),
    });
    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValue(true);

    const snapName = buildBackupSnapshotName(
      userId,
      originalSandboxId,
      "2026-12-29",
    );
    sampleBackup = {
      backupId: "wsb_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      kind: "automatic_filesystem",
      snapshotId: `team/${snapName}:default`,
      snapshotName: snapName,
      sourceSandboxId: originalSandboxId,
      region,
      cluster: "us",
      template: "terminal-agent-sandbox",
      sandboxVersion: "v13",
      utcDay: "2026-12-29",
      createdAtMs: nowMs - 86_400_000,
      verifiedAtMs: nowMs - 86_400_000,
      expiresAtMs: nowMs - 86_400_000 + CLOUD_BACKUP_RETENTION_MS,
      durationMs: 3000,
      status: "verified",
    };
    await saveUserBackupRecords(userId, [sampleBackup]);

    // Original binding in Redis.
    redis.kv.set(
      cloudWorkspaceStateKey(userId),
      JSON.stringify({
        version: 1,
        phase: "e2b",
        token: "orig-token",
        sourceId: originalSandboxId,
        destinationId: originalSandboxId,
        region,
        origin: "created",
      }),
    );
    redis.kv.set(cloudWorkspaceRegionKey(userId), region);

    (Sandbox.listSnapshots as jest.Mock).mockReturnValue({
      hasNext: false,
      nextItems: jest.fn(async () => [
        {
          snapshotId: sampleBackup.snapshotId,
          names: [sampleBackup.snapshotId],
        },
      ]),
    });
  });

  test("restores to a separate copy with allow-listed metadata, current network, hygiene check, and pauses without touching original", async () => {
    const restoredMock = {
      sandboxId: restoredSandboxId,
      getInfo: jest.fn(async () => ({
        sandboxId: restoredSandboxId,
        state: "running",
        metadata: {
          userID: userId,
          template: "terminal-agent-sandbox",
          e2bCluster: "us",
          sandboxVersion: "v13",
          secure: "true",
          workspaceCreationToken: "22222222-2222-4222-8222-222222222222",
        },
      })),
      commands: {
        run: jest.fn(async () => ({ exitCode: 0, stdout: "RESTORE_OK\n" })),
      },
      pause: jest.fn(async () => true),
    };
    (Sandbox.create as jest.Mock).mockResolvedValue(restoredMock);

    const originalBindingBefore = redis.kv.get(cloudWorkspaceStateKey(userId));

    const restore = await restoreWorkspaceBackupAsNewCopy({
      userId,
      backupId: sampleBackup.backupId,
      restoreToken: "22222222-2222-4222-8222-222222222222",
      nowMs,
    });

    expect(restore.status).toBe("verified");
    expect(restore.restoredSandboxId).toBe(restoredSandboxId);

    // Original binding MUST be 100% untouched.
    expect(redis.kv.get(cloudWorkspaceStateKey(userId))).toBe(
      originalBindingBefore,
    );

    // Created sandbox metadata MUST satisfy HAC-204's strict allow-list.
    const createOpts = (Sandbox.create as jest.Mock).mock.calls[0][1];
    expect(hasUnrecognizedWorkspaceMetadata(createOpts.metadata)).toBe(false);
    expect(createOpts.network).toEqual({
      allowOut: ["example.com"],
      denyOut: ["0.0.0.0/0"],
    });
    expect(restoredMock.pause).toHaveBeenCalledTimes(1);
    expect(restoredMock.commands.run).toHaveBeenCalledWith(
      expect.stringContaining("/tmp/hackerai-background"),
      expect.any(Object),
    );
  });

  test("discards unverified restored copy on verification failure and leaves original untouched", async () => {
    const brokenCopy = {
      sandboxId: restoredSandboxId,
      getInfo: jest.fn(async () => ({
        sandboxId: restoredSandboxId,
        state: "running",
        metadata: {
          userID: userId,
          template: "terminal-agent-sandbox",
          e2bCluster: "us",
          sandboxVersion: "v13",
          secure: "true",
        },
      })),
      commands: {
        run: jest.fn(async () => ({ exitCode: 1, stdout: "" })),
      },
      pause: jest.fn(async () => true),
    };
    (Sandbox.create as jest.Mock).mockResolvedValue(brokenCopy);
    (Sandbox.kill as jest.Mock).mockResolvedValue(undefined);

    await expect(
      restoreWorkspaceBackupAsNewCopy({
        userId,
        backupId: sampleBackup.backupId,
        restoreToken: "33333333-3333-4333-8333-333333333333",
        nowMs,
      }),
    ).rejects.toBeInstanceOf(BackupRestoreError);

    expect(Sandbox.kill).toHaveBeenCalledWith(
      restoredSandboxId,
      expect.any(Object),
    );
    expect(
      JSON.parse(redis.kv.get(cloudWorkspaceStateKey(userId))!).destinationId,
    ).toBe(originalSandboxId);
  });

  test("switches cleanly to restored copy even when original workspace has a resume failure hold", async () => {
    // Original workspace is unavailable with a recorded resume failure.
    redis.kv.set(
      cloudResumeFailureKey(userId),
      JSON.stringify({
        sandboxId: originalSandboxId,
        region,
        template: "terminal-agent-sandbox",
        sandboxVersion: "v13",
        attempts: ["44444444-4444-4444-8444-444444444444"],
        uncertain: false,
        reason: "guest_agent_unresponsive",
        lastFailedAt: nowMs - 60_000,
      }),
    );

    const restoredMock = {
      sandboxId: restoredSandboxId,
      getInfo: jest.fn(async () => ({
        sandboxId: restoredSandboxId,
        state: "running",
        metadata: {
          userID: userId,
          template: "terminal-agent-sandbox",
          e2bCluster: "us",
          sandboxVersion: "v13",
          secure: "true",
        },
      })),
      commands: {
        run: jest.fn(async () => ({ exitCode: 0, stdout: "RESTORE_OK\n" })),
      },
      pause: jest.fn(async () => true),
    };
    (Sandbox.create as jest.Mock).mockResolvedValue(restoredMock);
    const token = "55555555-5555-4555-8555-555555555555";
    await restoreWorkspaceBackupAsNewCopy({
      userId,
      backupId: sampleBackup.backupId,
      restoreToken: token,
      nowMs,
    });

    (Sandbox.getInfo as jest.Mock).mockResolvedValue({
      sandboxId: restoredSandboxId,
      state: "paused",
      metadata: {
        userID: userId,
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
        sandboxVersion: "v13",
        secure: "true",
      },
    });

    const switched = await switchToRestoredWorkspace({
      userId,
      restoreToken: token,
    });

    expect(switched.workspaceId).toBe(restoredSandboxId);
    const nextBinding = JSON.parse(
      redis.kv.get(cloudWorkspaceStateKey(userId))!,
    );
    expect(nextBinding.destinationId).toBe(restoredSandboxId);
    expect(nextBinding.origin).toBe("selected");
    // Prior binding archived in selection history; stale failure cleared for old sandbox.
    expect(
      redis.hashes
        .get(cloudWorkspaceSelectionHistoryKey(userId))
        ?.has("orig-token"),
    ).toBe(true);
    expect(redis.kv.has(cloudResumeFailureKey(userId))).toBe(false);
  });

  test("expiry sweep respects evidence holds and deletes expired automatic backups", async () => {
    const expiredBackup: WorkspaceBackupRecord = {
      ...sampleBackup,
      backupId: "wsb_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      expiresAtMs: nowMs - 1_000,
    };
    await saveUserBackupRecords(userId, [expiredBackup]);
    await redis.zadd(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, {
      score: expiredBackup.expiresAtMs,
      member: expiryZsetMember(userId, expiredBackup.backupId),
    });

    // Under evidence hold: must skip deletion.
    (getConvexClient as jest.Mock).mockReturnValue({
      query: jest.fn(async () => true),
    });
    const heldRes = await sweepExpiredAndOrphanBackups({ nowMs });
    expect(heldRes.skippedHeld).toBe(1);
    expect(heldRes.deleted).toBe(0);
    expect(Sandbox.deleteSnapshot).not.toHaveBeenCalled();

    // Without evidence hold: deletes expired backup cleanly.
    (getConvexClient as jest.Mock).mockReturnValue({
      query: jest.fn(async () => false),
    });
    (Sandbox.deleteSnapshot as jest.Mock).mockResolvedValue(true);
    const cleanRes = await sweepExpiredAndOrphanBackups({ nowMs });
    expect(cleanRes.deleted).toBe(1);
    expect(await listUserBackupRecords(userId)).toHaveLength(0);
  });

  test("deleteAllCloudWorkspaceBackupsForUser removes all automatic backups cleanly", async () => {
    (Sandbox.deleteSnapshot as jest.Mock).mockResolvedValue(true);
    const res = await deleteAllCloudWorkspaceBackupsForUser(userId, {
      permanent: true,
    });
    expect(res).toEqual({ deleted: 1, failed: 0 });
    expect(Sandbox.deleteSnapshot).toHaveBeenCalledWith(
      sampleBackup.snapshotId,
      expect.any(Object),
    );
    expect(await listUserBackupRecords(userId)).toHaveLength(0);
  });

  test("records qualifying resume failure and 7-day post-failure task completion symmetrically in control arm", async () => {
    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValue(
      false,
    );

    await observeQualifyingResumeFailureForBackupExperiment({
      userId,
      sandboxId: originalSandboxId,
      region,
      failureReason: "guest_agent_unresponsive",
      nowMs,
    });

    expect(phLogger.event).toHaveBeenCalledWith(
      "cloud_workspace_backup_qualifying_resume_failure",
      expect.objectContaining({
        experiment_arm: "control",
        failure_reason: "guest_agent_unresponsive",
      }),
    );

    await observeCloudTaskCompletedForBackupExperiment({
      userId,
      sandboxId: originalSandboxId,
      nowMs: nowMs + 2 * 86_400_000,
    });

    expect(phLogger.event).toHaveBeenCalledWith(
      "cloud_workspace_backup_assigned",
      expect.objectContaining({
        experiment_arm: "control",
      }),
    );

    expect(phLogger.event).toHaveBeenCalledWith(
      "cloud_workspace_backup_post_failure_task_completed",
      expect.objectContaining({
        experiment_arm: "control",
        within_7d_window: true,
        used_restored_copy: false,
      }),
    );

    // Second Cloud task completion must NOT emit a duplicate assignment event.
    const assignedCallsBefore = (phLogger.event as jest.Mock).mock.calls.filter(
      (call) => call[0] === "cloud_workspace_backup_assigned",
    ).length;
    await observeCloudTaskCompletedForBackupExperiment({
      userId,
      sandboxId: originalSandboxId,
      nowMs: nowMs + 3 * 86_400_000,
    });
    const assignedCallsAfter = (phLogger.event as jest.Mock).mock.calls.filter(
      (call) => call[0] === "cloud_workspace_backup_assigned",
    ).length;
    expect(assignedCallsAfter).toBe(assignedCallsBefore);
  });
});
