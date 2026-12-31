jest.mock("@e2b/code-interpreter", () => ({
  Sandbox: {
    create: jest.fn(),
    getInfo: jest.fn(),
    list: jest.fn(),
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
  getConvexUrl: jest.fn(
    () => process.env.NEXT_PUBLIC_CONVEX_URL ?? "https://default.convex.cloud",
  ),
  setConvexUrl: jest.fn(),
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

jest.mock("@/lib/evidence-holds", () => ({
  claimEvidenceDeletion: jest.fn(async () => ({
    release: jest.fn(async () => {}),
  })),
}));

jest.mock("@/lib/cloud-network/managed-egress", () => {
  const actual = jest.requireActual("@/lib/cloud-network/managed-egress");
  return {
    ...actual,
    resolveManagedEgress: jest.fn(() => null),
    managedEgressForCluster: jest.fn(() => null),
  };
});

import { randomUUID } from "node:crypto";
import { Sandbox } from "@e2b/code-interpreter";
import { ConvexError } from "convex/values";
import { getFunctionName } from "convex/server";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { getConvexClient, setConvexUrl } from "@/lib/db/convex-client";
import { claimEvidenceDeletion } from "@/lib/evidence-holds";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import {
  activityKeyFor,
  cloudResumeFailureKey,
  cloudWorkspaceRegionKey,
  cloudWorkspaceSelectionHistoryKey,
  cloudWorkspaceStateKey,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { terminateCloudSandboxesForUser } from "@/lib/ai/tools/utils/cloud-sandbox";
import {
  chooseWorkspace,
  workspaceOptions,
} from "@/lib/ai/tools/utils/cloud-workspace-options";
import { hasUnrecognizedWorkspaceMetadata } from "@/lib/ai/tools/utils/e2b-disk-recovery";
import {
  BackupRestoreError,
  BackupSwitchError,
  restoreWorkspaceBackupAsNewCopy,
  switchToRestoredWorkspace,
} from "../restore";
import { deleteRestoredCopy } from "../restored-copies";
import {
  BackupInUseByRestoredWorkspaceError,
  deleteAllCloudWorkspaceBackupsForUser,
  deleteSingleUserBackup,
  observeCloudTaskCompletedForBackupExperiment,
  observeQualifyingResumeFailureForBackupExperiment,
  sweepExpiredAndOrphanBackups,
} from "../cleanup";
import {
  CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET,
  RESTORE_CLAIM_STALE_MS,
  buildBackupSnapshotName,
  cloudWorkspaceBackupLockKey,
  cloudWorkspaceBackupRestoreKey,
  cloudWorkspaceBackupsKey,
  expiryZsetMember,
  listPendingBackupAttemptsStrict,
  listUserBackupRecords,
  readBackupRestoreState,
  recordPendingBackupAttempt,
  recordRestoredCopyLineage,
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
    hget: jest.fn(async (key: string, field: string) => {
      return hashes.get(key)?.get(field) ?? null;
    }),
    hdel: jest.fn(async (key: string, field: string) => {
      return hashes.get(key)?.delete(field) ? 1 : 0;
    }),
    hgetall: jest.fn(async (key: string) => {
      const h = hashes.get(key);
      if (!h || h.size === 0) return null;
      return Object.fromEntries(h.entries());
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
    zrange: jest.fn(
      async (
        key: string,
        min: number,
        max: number,
        opts?: { offset?: number; count?: number },
      ) => {
        const z = zsets.get(key);
        if (!z) return [];
        const sorted = [...z.entries()]
          .filter(([, score]) => score >= min && score <= max)
          .sort((a, b) => a[1] - b[1])
          .map(([member]) => member);
        const start = opts?.offset ?? 0;
        return opts?.count !== undefined
          ? sorted.slice(start, start + opts.count)
          : sorted.slice(start);
      },
    ),
    eval: jest.fn(async (script: string, keys: string[], args: string[]) => {
      // removeBackupRecordFromStore
      if (script.includes("item.backupId ~= ARGV[1]")) {
        const raw = kv.get(keys[0]);
        if (raw === undefined) {
          zsets.get(keys[1])?.delete(args[1]);
          return 1;
        }
        const list = JSON.parse(raw) as WorkspaceBackupRecord[];
        const remaining = list.filter((item) => item.backupId !== args[0]);
        if (remaining.length === 0) kv.delete(keys[0]);
        else kv.set(keys[0], JSON.stringify(remaining));
        zsets.get(keys[1])?.delete(args[1]);
        return 1;
      }
      // markBackupRecordPendingDelete
      if (script.includes("item.status = 'pending_delete'")) {
        const raw = kv.get(keys[0]);
        if (raw === undefined) return 0;
        const list = JSON.parse(raw) as WorkspaceBackupRecord[];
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
      // markBackupRecordRetainedByRestoredCopy
      if (script.includes("holdingRestoredSandboxIds")) {
        const raw = kv.get(keys[0]);
        if (raw === undefined) return 0;
        const list = JSON.parse(raw) as WorkspaceBackupRecord[];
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
      // claimBackupRestore (with stale takeover)
      if (script.includes("current.status == 'restoring'")) {
        const raw = kv.get(keys[0]);
        const staleCutoff = Number(args[3]);
        let replaced = null;
        if (raw) {
          const cur = JSON.parse(raw);
          if (cur.token === args[1]) {
            return JSON.stringify({ status: "same_token", existing: cur });
          }
          if (cur.status === "restoring") {
            const updated = Number(cur.updatedAtMs ?? cur.startedAtMs ?? 0);
            if (updated > staleCutoff) {
              return JSON.stringify({ status: "busy", existing: cur });
            }
          }
          replaced = cur;
        }
        kv.set(keys[0], args[0]);
        return JSON.stringify({ status: "claimed", replaced });
      }
      // updateBackupRestoreStateIfTokenMatches (CAS by token)
      if (script.includes("cur.token ~= ARGV[2]")) {
        const raw = kv.get(keys[0]);
        if (!raw) return 0;
        const cur = JSON.parse(raw);
        if (cur.token !== args[1]) return 0;
        if (args[0] === "") kv.delete(keys[0]);
        else kv.set(keys[0], args[0]);
        return 1;
      }
      // reserveRestoreAttempt (39.5 minutes left once the window is used up)
      if (script.includes("'INCR'")) {
        const used = Number(kv.get(keys[0]) ?? 0);
        if (used >= Number(args[0])) return 39.5 * 60_000;
        kv.set(keys[0], String(used + 1));
        return 0;
      }
      // switchToRestoredWorkspace (enforces production Lua KEYS[7] activity guard)
      if (script.includes("priorFailure")) {
        const hasActivityGuard =
          /redis\.call\(\s*['"]EXISTS['"]\s*,\s*KEYS\[7\]\s*\)/.test(script) &&
          /return\s+-1\b/.test(script);
        if (hasActivityGuard && keys[6] && kv.has(keys[6])) {
          return -1;
        }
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

type FakeSandbox = {
  sandboxId: string;
  name: string;
  state: "running" | "paused";
  startedAt: Date;
  metadata: Record<string, string>;
};

/** E2B stand-in: created copies exist, are listed, and can be deleted. */
function installFakeE2B(copyName: string) {
  const sandboxes = new Map<string, FakeSandbox>();
  const network = {
    allowOut: ["example.com"],
    denyOut: ["0.0.0.0/0"],
    rules: {},
  };
  let created = 0;
  const e2b = { sandboxes, checksPass: true };
  (Sandbox.list as jest.Mock).mockImplementation((opts) => ({
    hasNext: false,
    nextItems: async () =>
      [...sandboxes.values()].filter(
        (item) =>
          item.metadata.userID === opts.query.metadata.userID &&
          item.metadata.e2bCluster === (opts.domain ? "eu" : "us"),
      ),
  }));
  (Sandbox.create as jest.Mock).mockImplementation(async (_snapshot, opts) => {
    const sandbox: FakeSandbox = {
      sandboxId: `sbx-copy-00000${++created}`,
      name: copyName,
      state: "running",
      startedAt: new Date(Date.UTC(2026, 11, created)),
      metadata: opts.metadata,
    };
    sandboxes.set(sandbox.sandboxId, sandbox);
    return {
      sandboxId: sandbox.sandboxId,
      getInfo: async () => ({ ...sandbox, network }),
      updateNetwork: async () => {},
      commands: {
        run: async () => ({
          exitCode: e2b.checksPass ? 0 : 1,
          stdout: e2b.checksPass ? "RESTORE_OK" : "",
        }),
      },
      pause: async () => {
        sandbox.state = "paused";
        return true;
      },
    };
  });
  (Sandbox.getInfo as jest.Mock).mockImplementation(async (id: string) => {
    const sandbox = sandboxes.get(id);
    if (!sandbox) {
      throw Object.assign(new Error("sandbox not found"), {
        name: "SandboxNotFoundError",
      });
    }
    return sandbox;
  });
  (Sandbox.kill as jest.Mock).mockImplementation(async (id: string) =>
    sandboxes.delete(id),
  );
  return e2b;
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
    (claimEvidenceDeletion as jest.Mock).mockResolvedValue({
      release: jest.fn(async () => {}),
    });
    (Sandbox.kill as jest.Mock).mockResolvedValue(undefined);
    process.env.E2B_API_KEY = "us-key";
    process.env.E2B_EU_API_KEY = "eu-key";
    (Sandbox.list as jest.Mock).mockReturnValue({
      hasNext: false,
      nextItems: jest.fn(async () => []),
    });
    (getConvexClient as jest.Mock).mockReturnValue({
      query: jest.fn(async (ref) => {
        if (getFunctionName(ref) === "cloudNetwork:get") {
          return {
            policy: { mode: "restricted", allow: ["example.com"] },
            revision: 2,
            status: "failed",
          };
        }
        return false;
      }),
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
        network: {
          allowOut: ["example.com"],
          denyOut: ["0.0.0.0/0"],
          rules: {},
        },
      })),
      updateNetwork: jest.fn(async () => {}),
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
        network: {
          allowOut: ["example.com"],
          denyOut: ["0.0.0.0/0"],
          rules: {},
        },
      })),
      updateNetwork: jest.fn(async () => {}),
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

    // Without evidence hold: next hourly sweep deletes expired backup cleanly.
    (getConvexClient as jest.Mock).mockReturnValue({
      query: jest.fn(async () => false),
    });
    (Sandbox.deleteSnapshot as jest.Mock).mockResolvedValue(true);
    const cleanRes = await sweepExpiredAndOrphanBackups({
      nowMs: nowMs + 60 * 60 * 1000,
    });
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

  test("applies network policy on unselected restored copy even when saved network status is failed", async () => {
    const token = "77777777-7777-4777-8777-777777777777";
    let appliedNetwork = false;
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
          workspaceCreationToken: token,
        },
        network: appliedNetwork
          ? { allowOut: ["example.com"], denyOut: ["0.0.0.0/0"], rules: {} }
          : { allowOut: [], denyOut: [], rules: {} },
      })),
      updateNetwork: jest.fn(async () => {
        appliedNetwork = true;
      }),
      commands: {
        run: jest.fn(async () => ({ exitCode: 0, stdout: "RESTORE_OK\n" })),
      },
      pause: jest.fn(async () => true),
    };
    (Sandbox.create as jest.Mock).mockResolvedValue(restoredMock);

    const restore = await restoreWorkspaceBackupAsNewCopy({
      userId,
      backupId: sampleBackup.backupId,
      restoreToken: token,
      nowMs,
    });
    expect(restore.status).toBe("verified");
    expect(restoredMock.updateNetwork).toHaveBeenCalledWith(
      { allowOut: ["example.com"], denyOut: ["0.0.0.0/0"] },
      expect.any(Object),
    );
    // Original workspace remains selected.
    expect(
      JSON.parse(redis.kv.get(cloudWorkspaceStateKey(userId))!).destinationId,
    ).toBe(originalSandboxId);
  });

  test("reconciles interrupted restore on same-token retry and allows stale-claim takeover", async () => {
    const token = "88888888-8888-4888-8888-888888888888";
    // Simulate a restore that created + paused the copy but failed its final verified write.
    redis.kv.set(
      cloudWorkspaceBackupRestoreKey(userId),
      JSON.stringify({
        token,
        backupId: sampleBackup.backupId,
        sourceSandboxId: originalSandboxId,
        region,
        cluster: "us",
        status: "restoring",
        startedAtMs: nowMs - 10_000,
        updatedAtMs: nowMs - 5_000,
        restoredSandboxId,
        sourceUnavailableAtRequest: false,
      }),
    );

    // 1. Without `checksPassedAtMs`, same-token retry MUST NOT mark an unchecked copy verified.
    const uncheckedRetry = await restoreWorkspaceBackupAsNewCopy({
      userId,
      backupId: sampleBackup.backupId,
      restoreToken: token,
      nowMs,
    });
    expect(uncheckedRetry.status).toBe("restoring");
    expect(Sandbox.getInfo).not.toHaveBeenCalled();

    // 2. With `checksPassedAtMs` recorded after hygiene/readability checks, reconciliation promotes to verified.
    redis.kv.set(
      cloudWorkspaceBackupRestoreKey(userId),
      JSON.stringify({
        token,
        backupId: sampleBackup.backupId,
        sourceSandboxId: originalSandboxId,
        region,
        cluster: "us",
        status: "restoring",
        startedAtMs: nowMs - 10_000,
        updatedAtMs: nowMs - 5_000,
        restoredSandboxId,
        checksPassedAtMs: nowMs - 6_000,
        sourceUnavailableAtRequest: false,
      }),
    );
    (Sandbox.getInfo as jest.Mock).mockResolvedValueOnce({
      sandboxId: restoredSandboxId,
      state: "paused",
      metadata: {
        userID: userId,
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
        sandboxVersion: "v13",
        secure: "true",
        workspaceCreationToken: token,
      },
    });

    const reconciled = await restoreWorkspaceBackupAsNewCopy({
      userId,
      backupId: sampleBackup.backupId,
      restoreToken: token,
      nowMs,
    });
    expect(reconciled.status).toBe("verified");
    expect(reconciled.restoredSandboxId).toBe(restoredSandboxId);
    expect(Sandbox.create).not.toHaveBeenCalled();

    // 3. If a newer restore claim supersedes the token while reconciliation waits on getInfo, CAS refuses to overwrite it.
    const supersededToken = "88888888-8888-4888-8888-888888888881";
    const newerToken = "88888888-8888-4888-8888-888888888882";
    redis.kv.set(
      cloudWorkspaceBackupRestoreKey(userId),
      JSON.stringify({
        token: supersededToken,
        backupId: sampleBackup.backupId,
        sourceSandboxId: originalSandboxId,
        region,
        cluster: "us",
        status: "restoring",
        startedAtMs: nowMs - 10_000,
        updatedAtMs: nowMs - 5_000,
        restoredSandboxId,
        checksPassedAtMs: nowMs - 6_000,
        sourceUnavailableAtRequest: false,
      }),
    );
    (Sandbox.getInfo as jest.Mock).mockImplementationOnce(async () => {
      // Simulate a newer restore taking over while getInfo was in flight.
      redis.kv.set(
        cloudWorkspaceBackupRestoreKey(userId),
        JSON.stringify({
          token: newerToken,
          backupId: sampleBackup.backupId,
          sourceSandboxId: originalSandboxId,
          region,
          cluster: "us",
          status: "restoring",
          startedAtMs: nowMs,
          updatedAtMs: nowMs,
          sourceUnavailableAtRequest: false,
        }),
      );
      return {
        sandboxId: restoredSandboxId,
        state: "paused",
        metadata: {
          userID: userId,
          template: "terminal-agent-sandbox",
          e2bCluster: "us",
          sandboxVersion: "v13",
          secure: "true",
          workspaceCreationToken: supersededToken,
        },
      };
    });
    await expect(
      restoreWorkspaceBackupAsNewCopy({
        userId,
        backupId: sampleBackup.backupId,
        restoreToken: supersededToken,
        nowMs,
      }),
    ).rejects.toBeInstanceOf(BackupRestoreError);
    expect(
      JSON.parse(redis.kv.get(cloudWorkspaceBackupRestoreKey(userId))!).token,
    ).toBe(newerToken);

    // 4. Stale restoring claim (>5m old) with an abandoned PAUSED copy is cleaned up during takeover.
    const staleToken = "99999999-9999-4999-8999-999999999999";
    const freshToken = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const abandonedPausedCopyId = "sbx-abandoned-paused";
    redis.kv.set(
      cloudWorkspaceBackupRestoreKey(userId),
      JSON.stringify({
        token: staleToken,
        backupId: sampleBackup.backupId,
        sourceSandboxId: originalSandboxId,
        region,
        cluster: "us",
        status: "restoring",
        startedAtMs: nowMs - RESTORE_CLAIM_STALE_MS - 60_000,
        updatedAtMs: nowMs - RESTORE_CLAIM_STALE_MS - 30_000,
        restoredSandboxId: abandonedPausedCopyId,
        sourceUnavailableAtRequest: false,
      }),
    );
    (Sandbox.getInfo as jest.Mock).mockResolvedValueOnce({
      sandboxId: abandonedPausedCopyId,
      state: "paused",
      metadata: {
        userID: userId,
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
        sandboxVersion: "v13",
        secure: "true",
        workspaceCreationToken: staleToken,
      },
    });
    (Sandbox.kill as jest.Mock).mockResolvedValue(undefined);
    const freshCopy = {
      sandboxId: "sbx-fresh-copy",
      getInfo: jest.fn(async () => ({
        sandboxId: "sbx-fresh-copy",
        state: "running",
        metadata: {
          userID: userId,
          template: "terminal-agent-sandbox",
          e2bCluster: "us",
          sandboxVersion: "v13",
          secure: "true",
          workspaceCreationToken: freshToken,
        },
        network: {
          allowOut: ["example.com"],
          denyOut: ["0.0.0.0/0"],
          rules: {},
        },
      })),
      updateNetwork: jest.fn(async () => {}),
      commands: {
        run: jest.fn(async () => ({ exitCode: 0, stdout: "RESTORE_OK\n" })),
      },
      pause: jest.fn(async () => true),
    };
    (Sandbox.create as jest.Mock).mockResolvedValueOnce(freshCopy);
    const takenOver = await restoreWorkspaceBackupAsNewCopy({
      userId,
      backupId: sampleBackup.backupId,
      restoreToken: freshToken,
      nowMs,
    });
    expect(takenOver.status).toBe("verified");
    expect(takenOver.restoredSandboxId).toBe("sbx-fresh-copy");
    expect(Sandbox.kill).toHaveBeenCalledWith(
      abandonedPausedCopyId,
      expect.any(Object),
    );
  });

  test.each([
    [
      "was selected and then switched away from",
      () => {
        redis.hashes.set(
          cloudWorkspaceSelectionHistoryKey(userId),
          new Map([
            [
              "copy-binding",
              JSON.stringify({
                version: 1,
                phase: "e2b",
                token: "copy-binding",
                sourceId: "sbx-unfinished-copy",
                destinationId: "sbx-unfinished-copy",
                region,
                origin: "selected",
              }),
            ],
          ]),
        );
      },
    ],
    [
      "is being recovered",
      () => {
        redis.kv.set(
          cloudWorkspaceStateKey(userId),
          JSON.stringify({
            version: 1,
            phase: "recovery",
            token: "recovery-token",
            operatorId: "customer",
            sandboxId: "sbx-unfinished-copy",
            region,
            startedAt: new Date(nowMs).toISOString(),
            previous: null,
          }),
        );
      },
    ],
    [
      "has an unreadable selection history",
      () => {
        redis.hgetall.mockImplementationOnce(async () => {
          throw new Error("redis unavailable");
        });
      },
    ],
  ])(
    "a new restore keeps an unfinished copy that %s",
    async (_case, arrange) => {
      const staleToken = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const metadata = {
        userID: userId,
        template: "terminal-agent-sandbox",
        e2bCluster: "us",
        sandboxVersion: "v13",
        secure: "true",
      };
      redis.kv.set(
        cloudWorkspaceBackupRestoreKey(userId),
        JSON.stringify({
          token: staleToken,
          backupId: sampleBackup.backupId,
          sourceSandboxId: originalSandboxId,
          region,
          cluster: "us",
          status: "restoring",
          startedAtMs: nowMs - RESTORE_CLAIM_STALE_MS - 60_000,
          updatedAtMs: nowMs - RESTORE_CLAIM_STALE_MS - 30_000,
          restoredSandboxId: "sbx-unfinished-copy",
          sourceUnavailableAtRequest: false,
        }),
      );
      arrange();
      (Sandbox.getInfo as jest.Mock).mockResolvedValue({
        sandboxId: "sbx-unfinished-copy",
        state: "paused",
        metadata: { ...metadata, workspaceCreationToken: staleToken },
      });
      (Sandbox.create as jest.Mock).mockResolvedValue({
        sandboxId: restoredSandboxId,
        getInfo: jest.fn(async () => ({
          state: "running",
          metadata,
          network: {
            allowOut: ["example.com"],
            denyOut: ["0.0.0.0/0"],
            rules: {},
          },
        })),
        updateNetwork: jest.fn(async () => {}),
        commands: {
          run: jest.fn(async () => ({ exitCode: 0, stdout: "RESTORE_OK\n" })),
        },
        pause: jest.fn(async () => true),
      });

      const restored = await restoreWorkspaceBackupAsNewCopy({
        userId,
        backupId: sampleBackup.backupId,
        restoreToken: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        nowMs,
      });

      expect(restored).toMatchObject({ status: "verified", restoredSandboxId });
      expect(Sandbox.kill).not.toHaveBeenCalled();

      // The kept copy still blocks deleting its backup, so the refusal names it.
      (Sandbox.deleteSnapshot as jest.Mock).mockRejectedValueOnce(
        Object.assign(
          new Error(
            "400: cannot delete template because there are paused sandboxes using it",
          ),
          { statusCode: 400 },
        ),
      );
      await expect(
        deleteSingleUserBackup({ userId, backupId: sampleBackup.backupId }),
      ).rejects.toMatchObject({
        holdingWorkspaces: expect.arrayContaining([
          expect.objectContaining({ sandboxId: "sbx-unfinished-copy" }),
        ]),
      });
    },
  );

  test("rejects workspace switch when Cloud activity marker is active in Redis", async () => {
    const token = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    redis.kv.set(
      cloudWorkspaceBackupRestoreKey(userId),
      JSON.stringify({
        token,
        backupId: sampleBackup.backupId,
        sourceSandboxId: originalSandboxId,
        region,
        cluster: "us",
        status: "verified",
        startedAtMs: nowMs - 20_000,
        updatedAtMs: nowMs - 10_000,
        restoredSandboxId,
        restoredAtMs: nowMs - 10_000,
        sourceUnavailableAtRequest: false,
      }),
    );
    (Sandbox.getInfo as jest.Mock).mockResolvedValueOnce({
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
    // Mark recent Cloud workspace activity.
    redis.kv.set(activityKeyFor(userId), "1");

    await expect(
      switchToRestoredWorkspace({ userId, restoreToken: token }),
    ).rejects.toBeInstanceOf(BackupSwitchError);
    expect(
      JSON.parse(redis.kv.get(cloudWorkspaceStateKey(userId))!).destinationId,
    ).toBe(originalSandboxId);
  });

  test("expiry sweep fails closed when service key is missing, takes evidence deletion claim, defers held entries, and preserves records on read error", async () => {
    const heldUser = "user-held-sweep";
    const heldBackup: WorkspaceBackupRecord = {
      ...sampleBackup,
      backupId: "wsb_cccccccccccccccccccccccccccccccc",
      expiresAtMs: nowMs - 5_000,
    };
    const expiredBackup: WorkspaceBackupRecord = {
      ...sampleBackup,
      backupId: "wsb_dddddddddddddddddddddddddddddddd",
      expiresAtMs: nowMs - 1_000,
    };
    await saveUserBackupRecords(heldUser, [heldBackup]);
    await saveUserBackupRecords(userId, [expiredBackup]);
    await redis.zadd(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, {
      score: heldBackup.expiresAtMs,
      member: expiryZsetMember(heldUser, heldBackup.backupId),
    });
    await redis.zadd(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, {
      score: expiredBackup.expiresAtMs,
      member: expiryZsetMember(userId, expiredBackup.backupId),
    });

    // 1. Missing CONVEX_SERVICE_ROLE_KEY -> fail closed (skips all, deletes nothing).
    delete process.env.CONVEX_SERVICE_ROLE_KEY;
    const noKeyRes = await sweepExpiredAndOrphanBackups({ nowMs, limit: 1 });
    expect(noKeyRes.skippedHeld).toBe(1);
    expect(noKeyRes.deleted).toBe(0);
    expect(Sandbox.deleteSnapshot).not.toHaveBeenCalled();

    // 2. Held entry was deferred past nowMs, so next sweep with limit=1 reaches the deletable entry!
    process.env.CONVEX_SERVICE_ROLE_KEY = "svc-key";
    (Sandbox.deleteSnapshot as jest.Mock).mockResolvedValue(true);
    const secondSweep = await sweepExpiredAndOrphanBackups({ nowMs, limit: 1 });
    expect(secondSweep.deleted).toBe(1);
    expect(claimEvidenceDeletion).toHaveBeenCalledWith(userId);
    expect(await listUserBackupRecords(userId)).toHaveLength(0);

    // 3. Hold placed after initial check is caught by claimEvidenceDeletion throwing EvidenceHoldError.
    const lateHoldBackup: WorkspaceBackupRecord = {
      ...sampleBackup,
      backupId: "wsb_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      expiresAtMs: nowMs - 500,
    };
    await saveUserBackupRecords(userId, [lateHoldBackup]);
    await redis.zadd(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, {
      score: lateHoldBackup.expiresAtMs,
      member: expiryZsetMember(userId, lateHoldBackup.backupId),
    });
    (claimEvidenceDeletion as jest.Mock).mockRejectedValueOnce(
      new ConvexError({ code: "EVIDENCE_HOLD", message: "Account on hold" }),
    );
    const lateHoldRes = await sweepExpiredAndOrphanBackups({ nowMs });
    expect(lateHoldRes.skippedHeld).toBe(1);
    expect(lateHoldRes.deleted).toBe(0);
    expect(await listUserBackupRecords(userId)).toHaveLength(1);

    // 4. Bulk deletion aborts on Redis GET error without clearing backup keys.
    redis.get.mockRejectedValueOnce(new Error("redis timeout"));
    await expect(
      deleteAllCloudWorkspaceBackupsForUser(userId, { permanent: true }),
    ).rejects.toThrow("redis timeout");
    expect(redis.kv.has(cloudWorkspaceBackupsKey(userId))).toBe(true);
  });

  test("sweeps and deletes uncertain/crashed pending snapshot attempts by name or snapshotId even when source sandbox is gone", async () => {
    const unknownIdSnapName = buildBackupSnapshotName(
      userId,
      "sbx-already-deleted",
      "2026-12-28",
    );
    const knownIdSnapName = buildBackupSnapshotName(
      userId,
      "sbx-already-deleted",
      "2026-12-29",
    );

    // 1. Uncertain timed-out attempt with NO snapshotId -> sweep resolves by name (without sandboxId) and deletes.
    await recordPendingBackupAttempt(userId, {
      attemptId: "99999999-9999-4999-8999-999999999991",
      kind: "automatic_filesystem",
      snapshotName: unknownIdSnapName,
      sourceSandboxId: "sbx-already-deleted",
      region,
      cluster: "us",
      utcDay: "2026-12-28",
      status: "uncertain",
      startedAtMs: nowMs - 30 * 60_000,
      updatedAtMs: nowMs - 30 * 60_000,
      cleanupAfterMs: nowMs - 1_000,
      expiresAtMs: nowMs + CLOUD_BACKUP_RETENTION_MS,
    });

    (Sandbox.listSnapshots as jest.Mock).mockReturnValueOnce({
      hasNext: false,
      nextItems: jest.fn(async () => [
        {
          snapshotId: "snap_orphan_discovered_by_name",
          names: [`proj/${unknownIdSnapName}:latest`],
        },
      ]),
    });
    (Sandbox.deleteSnapshot as jest.Mock).mockResolvedValue(true);

    const sweepRes = await sweepExpiredAndOrphanBackups({ nowMs });
    expect(sweepRes.deleted).toBe(1);
    expect(Sandbox.listSnapshots).toHaveBeenCalledWith(
      expect.objectContaining({ name: unknownIdSnapName }),
    );
    // Lookup must NOT require sandboxId so deleted sandboxes still clean up.
    expect(
      (Sandbox.listSnapshots as jest.Mock).mock.calls[0][0].sandboxId,
    ).toBeUndefined();
    expect(Sandbox.deleteSnapshot).toHaveBeenCalledWith(
      "snap_orphan_discovered_by_name",
      expect.any(Object),
    );
    expect(await listPendingBackupAttemptsStrict(userId)).toHaveLength(0);

    // 2. Account deletion cleans up verified backups AND both known-id and unknown-id pending attempts.
    await recordPendingBackupAttempt(userId, {
      attemptId: "99999999-9999-4999-8999-999999999992",
      kind: "automatic_filesystem",
      snapshotName: knownIdSnapName,
      snapshotId: "snap_crashed_known_id",
      sourceSandboxId: "sbx-already-deleted",
      region,
      cluster: "us",
      utcDay: "2026-12-29",
      status: "in_progress",
      startedAtMs: nowMs - 60_000,
      updatedAtMs: nowMs - 60_000,
      cleanupAfterMs: nowMs + 14 * 60_000,
      expiresAtMs: nowMs + CLOUD_BACKUP_RETENTION_MS,
    });
    await recordPendingBackupAttempt(userId, {
      attemptId: "99999999-9999-4999-8999-999999999993",
      kind: "automatic_filesystem",
      snapshotName: unknownIdSnapName,
      sourceSandboxId: "sbx-already-deleted",
      region,
      cluster: "us",
      utcDay: "2026-12-28",
      status: "uncertain",
      startedAtMs: nowMs - 60_000,
      updatedAtMs: nowMs - 60_000,
      cleanupAfterMs: nowMs + 14 * 60_000,
      expiresAtMs: nowMs + CLOUD_BACKUP_RETENTION_MS,
    });

    (Sandbox.deleteSnapshot as jest.Mock).mockClear();
    (Sandbox.listSnapshots as jest.Mock).mockReturnValueOnce({
      hasNext: false,
      nextItems: jest.fn(async () => [
        {
          snapshotId: "snap_crashed_unknown_id",
          names: [unknownIdSnapName],
        },
      ]),
    });

    const delAll = await deleteAllCloudWorkspaceBackupsForUser(userId, {
      permanent: true,
    });
    expect(delAll).toEqual({ deleted: 3, failed: 0 });
    expect(Sandbox.deleteSnapshot).toHaveBeenCalledWith(
      sampleBackup.snapshotId,
      expect.any(Object),
    );
    expect(Sandbox.deleteSnapshot).toHaveBeenCalledWith(
      "snap_crashed_known_id",
      expect.any(Object),
    );
    expect(Sandbox.deleteSnapshot).toHaveBeenCalledWith(
      "snap_crashed_unknown_id",
      expect.any(Object),
    );
    expect(await listPendingBackupAttemptsStrict(userId)).toHaveLength(0);
  });

  test("backup-only delete-all preserves a concurrent backup registered during deletion", async () => {
    const concurrentBackup: WorkspaceBackupRecord = {
      ...sampleBackup,
      backupId: "wsb_ffffffffffffffffffffffffffffffff",
      snapshotId: "snap_concurrent_new",
      snapshotName: buildBackupSnapshotName(
        userId,
        originalSandboxId,
        "2026-12-31",
      ),
      utcDay: "2026-12-31",
      createdAtMs: nowMs + 1_000,
      verifiedAtMs: nowMs + 1_000,
    };

    // Simulate a new backup registering while the older backup is being deleted.
    (Sandbox.deleteSnapshot as jest.Mock).mockImplementationOnce(async () => {
      await saveUserBackupRecords(userId, [sampleBackup, concurrentBackup]);
      await redis.zadd(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, {
        score: concurrentBackup.expiresAtMs,
        member: expiryZsetMember(userId, concurrentBackup.backupId),
      });
      return true;
    });

    const res = await deleteAllCloudWorkspaceBackupsForUser(userId, {
      permanent: false,
      clearKeys: false,
    });
    expect(res).toEqual({ deleted: 1, failed: 0 });
    const remaining = await listUserBackupRecords(userId);
    expect(remaining.map((r) => r.backupId)).toEqual([
      concurrentBackup.backupId,
    ]);
    expect(
      redis.zsets
        .get(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET)
        ?.has(expiryZsetMember(userId, concurrentBackup.backupId)),
    ).toBe(true);
  });

  test("keeps backup visible and names holding restored copy when E2B refuses deletion with 400 template-in-use", async () => {
    await recordRestoredCopyLineage(userId, {
      restoredSandboxId,
      restoreToken: "88888888-8888-4888-8888-888888888888",
      backupId: sampleBackup.backupId,
      region,
      cluster: "us",
      voluntaryRestore: true,
      createdAtMs: nowMs - 60_000,
    });
    const inUseError = Object.assign(
      new Error(
        "400: cannot delete template snap_123 because there are paused sandboxes using it",
      ),
      { statusCode: 400 },
    );
    (Sandbox.deleteSnapshot as jest.Mock).mockRejectedValueOnce(inUseError);
    (Sandbox.getInfo as jest.Mock).mockResolvedValueOnce({
      sandboxId: restoredSandboxId,
      state: "paused",
    });

    await expect(
      deleteSingleUserBackup({
        userId,
        backupId: sampleBackup.backupId,
      }),
    ).rejects.toThrow(BackupInUseByRestoredWorkspaceError);

    // Backup MUST stay visible (`verified`), NOT marked `pending_delete`.
    const afterRefusal = await listUserBackupRecords(userId);
    expect(afterRefusal).toHaveLength(1);
    expect(afterRefusal[0].status).toBe("verified");
    expect(afterRefusal[0].holdingRestoredSandboxIds).toEqual([
      restoredSandboxId,
    ]);

    // Verify exact message includes short workspace ID.
    (Sandbox.deleteSnapshot as jest.Mock).mockRejectedValueOnce(inUseError);
    (Sandbox.getInfo as jest.Mock).mockResolvedValueOnce({
      sandboxId: restoredSandboxId,
      state: "paused",
    });
    await expect(
      deleteSingleUserBackup({
        userId,
        backupId: sampleBackup.backupId,
      }),
    ).rejects.toThrow(
      new RegExp(
        `restored workspace copy ${restoredSandboxId.slice(-6)} \\(US\\)`,
        "i",
      ),
    );

    // Once the restored copy is deleted and E2B allows deleteSnapshot, deletion succeeds at once.
    (Sandbox.deleteSnapshot as jest.Mock).mockResolvedValueOnce(true);
    await expect(
      deleteSingleUserBackup({
        userId,
        backupId: sampleBackup.backupId,
      }),
    ).resolves.toEqual({ deleted: true });
    expect(await listUserBackupRecords(userId)).toHaveLength(0);
  });

  test("deleteAll and expiry sweep keep backups held by restored copies visible and retry cleanly later", async () => {
    const freeBackup: WorkspaceBackupRecord = {
      ...sampleBackup,
      backupId: "wsb_22222222222222222222222222222222",
      snapshotId: "snap_free",
      snapshotName: buildBackupSnapshotName(
        userId,
        originalSandboxId,
        "2026-12-28",
      ),
      utcDay: "2026-12-28",
      createdAtMs: nowMs - 2 * 86_400_000,
      verifiedAtMs: nowMs - 2 * 86_400_000,
    };
    const heldExpiredBackup: WorkspaceBackupRecord = {
      ...sampleBackup,
      backupId: "wsb_33333333333333333333333333333333",
      snapshotId: "snap_held_expired",
      snapshotName: buildBackupSnapshotName(
        userId,
        originalSandboxId,
        "2026-11-01",
      ),
      utcDay: "2026-11-01",
      expiresAtMs: nowMs - 5_000,
      convexUrl: "https://pr-3488-preview.convex.cloud",
    };
    await saveUserBackupRecords(userId, [freeBackup, heldExpiredBackup]);
    await recordRestoredCopyLineage(userId, {
      restoredSandboxId,
      restoreToken: "88888888-8888-4888-8888-888888888889",
      backupId: heldExpiredBackup.backupId,
      region,
      cluster: "us",
      voluntaryRestore: true,
      createdAtMs: nowMs - 60_000,
    });

    const inUseError = Object.assign(
      new Error(
        "400: cannot delete template snap_held_expired because there are paused sandboxes using it",
      ),
      { statusCode: 400 },
    );
    (Sandbox.deleteSnapshot as jest.Mock).mockImplementation(
      async (id: string) => {
        if (id === "snap_held_expired") throw inUseError;
        return true;
      },
    );
    (Sandbox.getInfo as jest.Mock).mockResolvedValue({
      sandboxId: restoredSandboxId,
      state: "paused",
    });

    const delAll = await deleteAllCloudWorkspaceBackupsForUser(userId, {
      permanent: false,
      clearKeys: false,
      reason: "user_requested",
    });
    expect(delAll.deleted).toBe(1);
    expect(delAll.failed).toBe(0);
    expect(delAll.heldByRestoredCopies).toHaveLength(1);
    expect(delAll.heldByRestoredCopies?.[0].backupId).toBe(
      heldExpiredBackup.backupId,
    );
    const remainingAfterDeleteAll = await listUserBackupRecords(userId);
    expect(remainingAfterDeleteAll).toHaveLength(1);
    expect(remainingAfterDeleteAll[0].status).toBe("verified");

    // Hourly expiry sweep with allowRecordConvexUrl switches Convex URL on Preview,
    // keeps held backup visible with skippedInUse=1, and restores default URL.
    await redis.zadd(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, {
      score: heldExpiredBackup.expiresAtMs,
      member: expiryZsetMember(userId, heldExpiredBackup.backupId),
    });
    process.env.CONVEX_SERVICE_ROLE_KEY = "svc-key";
    (getConvexClient as jest.Mock).mockReturnValue({
      query: jest.fn(async () => false),
    });
    const sweepHeld = await sweepExpiredAndOrphanBackups({
      nowMs,
      allowRecordConvexUrl: true,
    });
    expect(sweepHeld.skippedInUse).toBe(1);
    expect(sweepHeld.failed).toBe(0);
    expect(setConvexUrl).toHaveBeenCalledWith(
      "https://pr-3488-preview.convex.cloud",
    );
    expect(setConvexUrl).toHaveBeenLastCalledWith(
      process.env.NEXT_PUBLIC_CONVEX_URL ?? "https://default.convex.cloud",
    );
    const stillVisible = await listUserBackupRecords(userId);
    expect(stillVisible[0].status).toBe("verified");
    expect(stillVisible[0].pruneWhenUnused).toBe(true);

    // Once restored copy is deleted, next sweep deletes the held expired backup cleanly.
    (Sandbox.deleteSnapshot as jest.Mock).mockResolvedValue(true);
    const sweepClean = await sweepExpiredAndOrphanBackups({
      nowMs: nowMs + 2 * 60 * 60 * 1000,
      allowRecordConvexUrl: true,
    });
    expect(sweepClean.deleted).toBe(1);
    expect(await listUserBackupRecords(userId)).toHaveLength(0);
  });

  test("post-failure 7-day completion ignores runs without Cloud sandbox usage or started before the failure", async () => {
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

    // 1. Run that never acquired a Cloud sandbox (e.g. failed to connect or local/text-only) must not count.
    await observeCloudTaskCompletedForBackupExperiment({
      userId,
      sandboxId: null,
      runStartedAtMs: nowMs + 5_000,
      nowMs: nowMs + 10_000,
    });
    // 2. Same run that started before the failure occurred must not count even if it finishes after.
    await observeCloudTaskCompletedForBackupExperiment({
      userId,
      sandboxId: originalSandboxId,
      runStartedAtMs: nowMs - 1_000,
      nowMs: nowMs + 20_000,
    });
    expect(
      (phLogger.event as jest.Mock).mock.calls.filter(
        ([name]) =>
          name === "cloud_workspace_backup_post_failure_task_completed",
      ),
    ).toHaveLength(0);

    // 3. Strictly later run that really acquired a Cloud workspace counts as recovery.
    await observeCloudTaskCompletedForBackupExperiment({
      userId,
      sandboxId: originalSandboxId,
      runStartedAtMs: nowMs + 60_000,
      nowMs: nowMs + 120_000,
    });
    expect(
      (phLogger.event as jest.Mock).mock.calls.filter(
        ([name]) =>
          name === "cloud_workspace_backup_post_failure_task_completed",
      ),
    ).toHaveLength(1);
  });

  describe("limits on restored copies", () => {
    let e2b: ReturnType<typeof installFakeE2B>;
    const restore = (restoreToken?: string) =>
      restoreWorkspaceBackupAsNewCopy({
        userId,
        backupId: sampleBackup.backupId,
        restoreToken,
        nowMs,
      });

    beforeEach(() => {
      e2b = installFakeE2B(sampleBackup.snapshotName);
    });

    test.each([
      ["a new token each time", () => randomUUID()],
      ["no token", () => undefined],
    ])("stops at three existing copies with %s", async (_case, nextToken) => {
      // The restored-copy records are best-effort, so the limit must hold
      // without them.
      redis.hset.mockRejectedValue(new Error("redis unavailable"));
      for (let i = 0; i < 3; i++) {
        await expect(restore(nextToken())).resolves.toMatchObject({
          status: "verified",
        });
      }

      await expect(restore(nextToken())).rejects.toMatchObject({
        reason: "copy_limit",
        status: 409,
        message: expect.stringMatching(/000001 .*000002 .*000003 /),
        copies: [
          expect.objectContaining({ id: "sbx-copy-000001" }),
          expect.objectContaining({ id: "sbx-copy-000002" }),
          expect.objectContaining({ id: "sbx-copy-000003" }),
        ],
      });
      expect(e2b.sandboxes.size).toBe(3);
      expect(Sandbox.create).toHaveBeenCalledTimes(3);
    });

    test("only one of two simultaneous restores takes the last place", async () => {
      await restore();
      await restore();

      const results = await Promise.allSettled([restore(), restore()]);

      expect(results.map(({ status }) => status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(e2b.sandboxes.size).toBe(3);
    });

    test("stops after six attempts in an hour even when every copy fails its checks", async () => {
      e2b.checksPass = false;
      for (let i = 0; i < 6; i++) {
        await expect(restore()).rejects.toMatchObject({
          reason: "verification_failed",
        });
      }

      await expect(restore()).rejects.toMatchObject({
        reason: "attempt_limit",
        status: 429,
        message: expect.stringContaining("Try again in 40 minutes"),
      });
      expect(Sandbox.create).toHaveBeenCalledTimes(6);
    });

    test("retrying with the same token returns the same copy and uses no attempt", async () => {
      const token = randomUUID();
      const first = await restore(token);
      for (let i = 0; i < 8; i++) {
        await expect(restore(token)).resolves.toEqual(first);
      }

      await expect(restore()).resolves.toMatchObject({ status: "verified" });
      expect(e2b.sandboxes.size).toBe(2);
    });

    test("creates nothing when existing copies cannot be checked, and keeps the finished restore", async () => {
      const ready = await restore();
      const token = randomUUID();
      (Sandbox.list as jest.Mock).mockImplementationOnce(() => {
        throw new Error("E2B unavailable");
      });

      await expect(restore(token)).rejects.toMatchObject({
        reason: "limits_unavailable",
        status: 503,
      });
      expect(e2b.sandboxes.size).toBe(1);
      await expect(readBackupRestoreState(userId)).resolves.toEqual(ready);

      await expect(restore(token)).resolves.toMatchObject({
        status: "verified",
        token,
      });
    });

    test("deleting a copy lets a user whose workspace is lost restore again", async () => {
      // The original no longer exists in E2B but is still the saved selection.
      redis.kv.set(
        cloudResumeFailureKey(userId),
        JSON.stringify({ sandboxId: originalSandboxId }),
      );
      await restore();
      await restore();
      const { restoredSandboxId: newest } = await restore();
      await saveUserBackupRecords(userId, [
        {
          ...sampleBackup,
          holdingRestoredSandboxIds: ["sbx-copy-000001", newest!],
        },
      ]);
      await expect(restore()).rejects.toMatchObject({ reason: "copy_limit" });

      // E2B can keep listing a deleted copy for a moment.
      const listedBefore = [...e2b.sandboxes.values()];
      await deleteRestoredCopy(userId, newest!);
      (Sandbox.list as jest.Mock).mockImplementationOnce(() => ({
        hasNext: false,
        nextItems: async () => listedBefore,
      }));

      // Nothing keeps pointing at the deleted copy.
      await expect(readBackupRestoreState(userId)).resolves.toBeNull();
      const [backup] = await listUserBackupRecords(userId);
      expect(backup.holdingRestoredSandboxIds).toEqual(["sbx-copy-000001"]);

      await expect(restore()).resolves.toMatchObject({ status: "verified" });
      expect([...e2b.sandboxes.keys()]).toEqual([
        "sbx-copy-000001",
        "sbx-copy-000002",
        "sbx-copy-000004",
      ]);
    });

    test("never deletes the selected copy, a copy under recovery, an original or another user's copy", async () => {
      await restore();
      const copy = e2b.sandboxes.get("sbx-copy-000001")!;
      const original = {
        ...copy,
        sandboxId: originalSandboxId,
        name: "terminal-agent-sandbox",
      };
      e2b.sandboxes.set(originalSandboxId, original);
      e2b.sandboxes.set("sbx-other-user", {
        ...copy,
        sandboxId: "sbx-other-user",
        metadata: { ...copy.metadata, userID: "someone-else" },
      });

      for (const id of [originalSandboxId, "sbx-other-user"]) {
        await expect(deleteRestoredCopy(userId, id)).rejects.toMatchObject({
          code: "copy_not_found",
        });
      }

      const bindings = [
        {
          version: 1,
          phase: "e2b",
          token: "copy-binding",
          sourceId: copy.sandboxId,
          destinationId: copy.sandboxId,
          region,
          origin: "selected",
        },
        {
          version: 1,
          phase: "recovery",
          token: "recovery-token",
          operatorId: "customer",
          sandboxId: copy.sandboxId,
          region,
          startedAt: new Date(nowMs).toISOString(),
          previous: null,
        },
      ];
      for (const binding of bindings) {
        redis.kv.set(cloudWorkspaceStateKey(userId), JSON.stringify(binding));
        await expect(
          deleteRestoredCopy(userId, copy.sandboxId),
        ).rejects.toMatchObject({ code: "copy_in_use" });
      }
      expect(e2b.sandboxes.size).toBe(3);
    });
  });

  describe("while workspaces are being deleted or switched", () => {
    let e2b: ReturnType<typeof installFakeE2B>;
    const restore = () =>
      restoreWorkspaceBackupAsNewCopy({
        userId,
        backupId: sampleBackup.backupId,
        nowMs,
      });

    beforeEach(() => {
      e2b = installFakeE2B(sampleBackup.snapshotName);
      e2b.sandboxes.set(originalSandboxId, {
        sandboxId: originalSandboxId,
        name: "terminal-agent-sandbox",
        state: "paused",
        startedAt: new Date(nowMs),
        metadata: {
          userID: userId,
          template: "terminal-agent-sandbox",
          e2bCluster: "us",
        },
      });

      // The saved-selection scripts that cleanup and the switcher run.
      const evalBackupScript = redis.eval.getMockImplementation()!;
      redis.eval.mockImplementation(async (script, keys, args) => {
        const { kv } = redis;
        if (!script.includes("local function equal")) {
          return evalBackupScript(script, keys, args);
        }
        if (keys[0] === cloudWorkspaceStateKey(userId)) {
          if ((kv.get(keys[0]) ?? "") !== args[0]) return 0;
          if (args[1]) kv.set(keys[0], args[1]);
          else kv.delete(keys[0]);
          return 1;
        }
        const [regionKey, stateKey, , , , , historyKey, deletionKey] = keys;
        // Refuse only what the real script refuses.
        const checksDeletion = /'EXISTS',\s*KEYS\[8\]/.test(script);
        if (
          keys.slice(2, 6).some((key) => kv.has(key)) ||
          (checksDeletion && kv.has(deletionKey)) ||
          kv.get(regionKey) !== args[0] ||
          kv.get(stateKey) !== args[1]
        ) {
          return 0;
        }
        await redis.hset(historyKey, { [JSON.parse(args[1]).token]: args[1] });
        kv.set(regionKey, args[2]);
        kv.set(stateKey, args[3]);
        return 1;
      });
      Object.assign(redis, {
        mget: async (...keys: string[]) =>
          Promise.all(keys.map((key) => redis.get(key))),
      });
    });

    test.each([
      ["account deletion", true],
      ["workspace deletion", false],
    ])(
      "%s leaves no copy when E2B creates one after the workspaces were listed",
      async (_case, permanent) => {
        const createCopy = (
          Sandbox.create as jest.Mock
        ).getMockImplementation()!;
        const requested = Promise.withResolvers<void>();
        const listed = Promise.withResolvers<void>();
        (Sandbox.create as jest.Mock).mockImplementationOnce(
          async (...args) => {
            requested.resolve();
            await listed.promise;
            return createCopy(...args);
          },
        );
        const restoring = restore().catch((error: unknown) => error);
        await requested.promise;

        // Cleanup deletes the original only after it has listed the workspaces.
        const kill = (Sandbox.kill as jest.Mock).getMockImplementation()!;
        (Sandbox.kill as jest.Mock).mockImplementationOnce(async (id) => {
          listed.resolve();
          await restoring;
          return kill(id);
        });
        await terminateCloudSandboxesForUser(userId, { permanent });

        await expect(restoring).resolves.toMatchObject({
          reason: "workspaces_deleted",
        });
        expect([...e2b.sandboxes.keys()]).toEqual([]);
        await expect(listUserBackupRecords(userId)).resolves.toEqual([]);
      },
    );

    test("creates no copy once the workspaces are being deleted", async () => {
      redis.kv.set(
        cloudWorkspaceStateKey(userId),
        JSON.stringify({ version: 1, phase: "cleanup", token: randomUUID() }),
      );

      await expect(restore()).rejects.toMatchObject({
        reason: "workspaces_deleted",
        status: 409,
      });
      expect(Sandbox.create).not.toHaveBeenCalled();
    });

    test("deleting workspaces keeps the cleanup record of a snapshot still being created", async () => {
      const snapshotName = buildBackupSnapshotName(
        userId,
        originalSandboxId,
        "2026-12-30",
      );
      await recordPendingBackupAttempt(userId, {
        attemptId: randomUUID(),
        kind: "automatic_filesystem",
        snapshotName,
        sourceSandboxId: originalSandboxId,
        region,
        cluster: "us",
        utcDay: "2026-12-30",
        status: "in_progress",
        startedAtMs: nowMs,
        updatedAtMs: nowMs,
        cleanupAfterMs: nowMs + 600_000,
        expiresAtMs: nowMs + CLOUD_BACKUP_RETENTION_MS,
      });
      const lockKey = cloudWorkspaceBackupLockKey(userId, originalSandboxId);
      redis.kv.set(lockKey, "running");
      await terminateCloudSandboxesForUser(userId, { permanent: true });

      // The backup job stopped right after E2B created the snapshot.
      redis.kv.delete(lockKey);
      (Sandbox.listSnapshots as jest.Mock).mockReturnValue({
        hasNext: false,
        nextItems: async () => [
          { snapshotId: "snap_created_late", names: [snapshotName] },
        ],
      });
      await sweepExpiredAndOrphanBackups({
        nowMs: Date.now() + CLOUD_BACKUP_RETENTION_MS,
      });

      expect(Sandbox.deleteSnapshot).toHaveBeenCalledWith(
        "snap_created_late",
        expect.any(Object),
      );
      await expect(listPendingBackupAttemptsStrict(userId)).resolves.toEqual(
        [],
      );
    });

    test("restoring again never deletes the workspace a user is switching to", async () => {
      const interrupted = await restore();
      const copyId = interrupted.restoredSandboxId!;
      redis.kv.set(
        cloudWorkspaceBackupRestoreKey(userId),
        JSON.stringify({
          ...interrupted,
          status: "restoring",
          updatedAtMs: nowMs - RESTORE_CLAIM_STALE_MS - 1,
        }),
      );
      const { token } = await workspaceOptions(userId, true);

      // The switch arrives after the retry read the current selection.
      const readHistory = redis.hgetall.getMockImplementation()!;
      let switched = false;
      redis.hgetall.mockImplementationOnce(async (key) => {
        switched = await chooseWorkspace(userId, copyId, token).then(
          () => true,
          () => false,
        );
        return readHistory(key);
      });
      await restore();

      const selected = JSON.parse(
        redis.kv.get(cloudWorkspaceStateKey(userId))!,
      ).destinationId;
      expect(selected).toBe(switched ? copyId : originalSandboxId);
      expect([...e2b.sandboxes.keys()]).toContain(selected);
    });
  });
});
