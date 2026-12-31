import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { getConvexUrl } from "@/lib/db/convex-client";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import { cloudWorkspaceStateKey } from "@/lib/ai/tools/utils/cloud-workspace-guard";
import {
  AUTOMATIC_BACKUP_SNAPSHOT_PREFIX,
  CLOUD_BACKUP_DISCLOSURE_VERSION,
  CLOUD_WORKSPACE_BACKUPS_FLAG,
  MAX_RESTORE_ATTEMPTS_PER_WINDOW,
  MAX_VERIFIED_BACKUPS_PER_WORKSPACE,
  RESTORE_ATTEMPT_WINDOW_MS,
  RESTORE_CLAIM_STALE_MS,
  isAutomaticBackupSnapshotName,
  shortWorkspaceId,
  type CloudBackupConfig,
  type CloudBackupExperimentArm,
  type PendingBackupAttemptRecord,
  type PublicBackupRestoreState,
  type PublicWorkspaceBackup,
  type WorkspaceBackupRecord,
  type WorkspaceBackupRestoreState,
} from "./types";

/**
 * Durable Redis store and atomic locks for automatic Cloud workspace backups
 * (HAC-363).
 *
 * Hard invariants:
 * - Never writes extra keys to `cloud_workspace_migration:v1:${userId}`.
 * - Never touches HAC-204 incident recovery keys (`cloud_recovery_*`) except
 *   read-only coordination or archiving stale failure evidence on explicit
 *   user switch to a verified restored copy.
 * - Strictly isolates automatic backups by dedicated `hac-wsb-` snapshot name
 *   prefix and explicit `kind: "automatic_filesystem"` validation.
 */

export const cloudWorkspaceBackupsConfigKey = (userId: string) =>
  `cloud_workspace_backups_config:v1:${userId}`;

export const cloudWorkspaceBackupsKey = (userId: string) =>
  `cloud_workspace_backups:v1:${userId}`;

export const cloudWorkspaceBackupDayKey = (
  userId: string,
  sandboxId: string,
  utcDay: string,
) => `cloud_workspace_backup_day:v1:${userId}:${sandboxId}:${utcDay}`;

export const cloudWorkspaceBackupLockKey = (
  userId: string,
  sandboxId: string,
) => `cloud_workspace_backup_lock:v1:${userId}:${sandboxId}`;

export const cloudWorkspaceBackupRestoreKey = (userId: string) =>
  `cloud_workspace_backup_restore:v1:${userId}`;

export const cloudWorkspaceBackupRestoreAttemptsKey = (userId: string) =>
  `cloud_workspace_backup_restore_attempts:v1:${userId}`;

export const cloudWorkspaceBackupRestoredCopiesKey = (userId: string) =>
  `cloud_workspace_backup_restored_copies:v1:${userId}`;

export const cloudWorkspaceBackupExperimentKey = (userId: string) =>
  `cloud_workspace_backup_exp:v1:${userId}`;

export const cloudWorkspaceBackupAssignedKey = (userId: string) =>
  `cloud_workspace_backup_assigned:v1:${userId}`;

export const CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET =
  "cloud_workspace_backup_expiry:v1";

export const cloudWorkspaceBackupPendingKey = (userId: string) =>
  `cloud_workspace_backup_pending:v1:${userId}`;

export const CLOUD_WORKSPACE_BACKUP_PENDING_ZSET =
  "cloud_workspace_backup_pending_expiry:v1";

export const PENDING_ATTEMPT_SWEEP_GRACE_MS = 15 * 60 * 1000;

const DAY_CLAIM_TTL_SECONDS = 36 * 60 * 60;
const WORKSPACE_LOCK_TTL_SECONDS = 10 * 60;
const RESTORE_RECORD_TTL_SECONDS = 30 * 24 * 60 * 60;
const RESTORED_COPIES_LINEAGE_TTL_SECONDS = 90 * 24 * 60 * 60;
export { RESTORE_CLAIM_STALE_MS };
const FLAG_EVAL_TIMEOUT_MS = 1_000;
const MAX_STORED_BACKUPS_PER_USER = 30;

const regionSchema = z.enum(["us-east-1", "us-west-2", "eu-central-1"]);
const clusterSchema = z.enum(["us", "eu"]);

const configSchema = z
  .object({
    enabled: z.boolean(),
    disclosureVersion: z.number().int().min(1),
    enabledAtMs: z.number().int().nonnegative().optional(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();

const backupRecordSchema = z
  .object({
    backupId: z.string().min(1).max(128),
    kind: z.literal("automatic_filesystem"),
    snapshotId: z.string().min(1).max(256),
    snapshotName: z
      .string()
      .refine(isAutomaticBackupSnapshotName, "Invalid backup snapshot name"),
    sourceSandboxId: z.string().min(1).max(128),
    region: regionSchema,
    cluster: clusterSchema,
    template: z.string().min(1).max(128),
    sandboxVersion: z.string().min(1).max(64),
    utcDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    createdAtMs: z.number().int().nonnegative(),
    verifiedAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative(),
    status: z.enum(["verified", "pending_delete"]),
    convexUrl: z.string().url().max(256).optional(),
    pruneWhenUnused: z.boolean().optional(),
    holdingRestoredSandboxIds: z
      .array(z.string().min(1).max(128))
      .max(20)
      .optional(),
  })
  .strict();

const restoreStateSchema = z
  .object({
    token: z.string().uuid(),
    backupId: z.string().min(1).max(128),
    sourceSandboxId: z.string().min(1).max(128),
    region: regionSchema,
    cluster: clusterSchema,
    status: z.enum(["restoring", "verified", "failed"]),
    startedAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    restoredSandboxId: z.string().min(1).max(128).optional(),
    checksPassedAtMs: z.number().int().nonnegative().optional(),
    restoredAtMs: z.number().int().nonnegative().optional(),
    switchedAtMs: z.number().int().nonnegative().optional(),
    sourceUnavailableAtRequest: z.boolean(),
    failureReason: z
      .enum([
        "backup_not_found",
        "backup_expired",
        "snapshot_missing",
        "entitlement_denied",
        "evidence_hold",
        "region_unavailable",
        "network_unavailable",
        "create_failed",
        "verification_failed",
        "ownership_mismatch",
        "pause_failed",
        "restore_in_progress",
        "copy_limit",
        "attempt_limit",
        "limits_unavailable",
        "workspaces_deleted",
      ])
      .optional(),
  })
  .strict();

export type BackupDayAttemptState = {
  attemptId: string;
  status: "in_progress" | "verified" | "uncertain" | "failed";
  snapshotName: string;
  snapshotId?: string;
  startedAtMs: number;
  updatedAtMs: number;
  failureReason?: string;
};

const dayAttemptSchema = z
  .object({
    attemptId: z.string().uuid(),
    status: z.enum(["in_progress", "verified", "uncertain", "failed"]),
    snapshotName: z.string().refine(isAutomaticBackupSnapshotName),
    snapshotId: z.string().min(1).max(256).optional(),
    startedAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    failureReason: z.string().max(128).optional(),
  })
  .strict();

const pendingAttemptSchema = z
  .object({
    attemptId: z.string().uuid(),
    kind: z.literal("automatic_filesystem"),
    snapshotName: z
      .string()
      .refine(isAutomaticBackupSnapshotName, "Invalid backup snapshot name"),
    snapshotId: z.string().min(1).max(256).optional(),
    sourceSandboxId: z.string().min(1).max(128),
    region: regionSchema,
    cluster: clusterSchema,
    utcDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    status: z.enum(["in_progress", "uncertain"]),
    startedAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    cleanupAfterMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative(),
    convexUrl: z.string().url().max(256).optional(),
  })
  .strict();

export type BackupExperimentFailureState = {
  arm: CloudBackupExperimentArm;
  firstFailureAtMs: number;
  hadVerifiedBackupAtFailure: boolean;
  failureReason: "guest_agent_unresponsive" | "repeated_resume_timeout";
  postFailureTaskRecordedAtMs?: number;
};

const experimentStateSchema = z
  .object({
    arm: z.enum(["treatment", "control", "unknown"]),
    firstFailureAtMs: z.number().int().nonnegative(),
    hadVerifiedBackupAtFailure: z.boolean(),
    failureReason: z.enum([
      "guest_agent_unresponsive",
      "repeated_resume_timeout",
    ]),
    postFailureTaskRecordedAtMs: z.number().int().nonnegative().optional(),
  })
  .strict();

export type RestoredCopyLineage = {
  restoredSandboxId: string;
  restoreToken: string;
  backupId: string;
  region: TriggerRunRegion;
  cluster: "us" | "eu";
  voluntaryRestore: boolean;
  createdAtMs: number;
  completedTaskRecordedAtMs?: number;
};

const restoredCopySchema = z
  .object({
    restoredSandboxId: z.string().min(1).max(128),
    restoreToken: z.string().uuid(),
    backupId: z.string().min(1).max(128),
    region: regionSchema,
    cluster: clusterSchema,
    voluntaryRestore: z.boolean(),
    createdAtMs: z.number().int().nonnegative(),
    completedTaskRecordedAtMs: z.number().int().nonnegative().optional(),
  })
  .strict();

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

/**
 * Validate that a stored Convex deployment URL targets a Convex Cloud host
 * before Preview scheduled cleanup temporarily overrides the Convex client.
 */
export function isAllowedConvexCloudUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  const trimmed = url.trim().replace(/\/$/, "");
  return /^https:\/\/[a-z0-9-]+\.convex\.cloud$/i.test(trimmed);
}

/**
 * Read the currently active Convex URL (including any Trigger `setConvexUrl`
 * override) without throwing when unset in isolated unit tests.
 */
export function readCurrentConvexUrlBestEffort(): string | undefined {
  try {
    const url = getConvexUrl()?.trim();
    return url ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Deterministic, unique per-(user, workspace, UTC day) snapshot name.
 * Never reused across days so deleting an older day's snapshot never deletes
 * builds from other days, and never collides with HAC-204 incident snapshots.
 */
export function buildBackupSnapshotName(
  userId: string,
  sandboxId: string,
  utcDay: string,
): string {
  const hash = createHash("sha256")
    .update(`hac-wsb-name:v1:${userId}:${sandboxId}`)
    .digest("hex")
    .slice(0, 16);
  const compactDay = utcDay.replace(/-/g, "");
  return `${AUTOMATIC_BACKUP_SNAPSHOT_PREFIX}${hash}-${compactDay}`;
}

/** Kill switch that disables new automatic backup writes while preserving reads/restores. */
export function areBackupWritesDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.CLOUD_WORKSPACE_BACKUPS_WRITES_DISABLED === "true";
}

/**
 * Region allowlist so US and EU clusters can be independently validated and
 * enabled. Unset or empty allows all supported Cloud regions.
 */
export function isBackupRegionEnabled(
  region: TriggerRunRegion,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.CLOUD_WORKSPACE_BACKUPS_ENABLED_REGIONS?.trim();
  if (!raw) return true;
  const allowed = new Set(
    raw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  return allowed.has(region);
}

/** Silent server-side evaluation of the HAC-363 rollout flag (fail closed). */
export async function evaluateCloudBackupsFlagDecision(
  userId: string,
): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      getPostHogBooleanFlagDecisionForUser(
        CLOUD_WORKSPACE_BACKUPS_FLAG,
        userId,
        undefined,
        { sendFeatureFlagEvents: false },
      ).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), FLAG_EVAL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function defaultBackupConfig(): CloudBackupConfig {
  return {
    enabled: false,
    disclosureVersion: CLOUD_BACKUP_DISCLOSURE_VERSION,
    updatedAtMs: 0,
  };
}

export async function readBackupConfig(
  userId: string,
): Promise<CloudBackupConfig> {
  const redis = createRedisClient();
  if (!redis) return defaultBackupConfig();
  try {
    const raw = await redis.get<unknown>(
      cloudWorkspaceBackupsConfigKey(userId),
    );
    if (raw === null) return defaultBackupConfig();
    const parsed = configSchema.safeParse(parseJsonValue(raw));
    return parsed.success ? parsed.data : defaultBackupConfig();
  } catch {
    return defaultBackupConfig();
  }
}

export async function saveBackupConfig(
  userId: string,
  enabled: boolean,
  nowMs: number = Date.now(),
): Promise<CloudBackupConfig> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup configuration store unavailable");
  const prior = await readBackupConfig(userId);
  const next: CloudBackupConfig = {
    enabled,
    disclosureVersion: CLOUD_BACKUP_DISCLOSURE_VERSION,
    enabledAtMs: enabled ? (prior.enabledAtMs ?? nowMs) : prior.enabledAtMs,
    updatedAtMs: nowMs,
  };
  await redis.set(cloudWorkspaceBackupsConfigKey(userId), JSON.stringify(next));
  return next;
}

/**
 * Strict reader for destructive cleanup and mutation callers.
 * Throws if Redis is unavailable, the read fails, or the persisted value is
 * corrupt so callers NEVER treat an unreadable store as an empty backup list.
 */
export async function listUserBackupRecordsStrict(
  userId: string,
): Promise<WorkspaceBackupRecord[]> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup store unavailable");
  const raw = await redis.get<unknown>(cloudWorkspaceBackupsKey(userId));
  if (raw === null) return [];
  const parsed = parseJsonValue(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("Backup store payload corrupt");
  }
  const valid: WorkspaceBackupRecord[] = [];
  for (const item of parsed) {
    const check = backupRecordSchema.safeParse(item);
    if (check.success) valid.push(check.data);
  }
  return valid.sort((a, b) => b.createdAtMs - a.createdAtMs);
}

export async function listUserBackupRecords(
  userId: string,
): Promise<WorkspaceBackupRecord[]> {
  try {
    return await listUserBackupRecordsStrict(userId);
  } catch {
    return [];
  }
}

export async function saveUserBackupRecords(
  userId: string,
  records: readonly WorkspaceBackupRecord[],
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup store unavailable");
  const trimmed = records
    .slice()
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
    .slice(0, MAX_STORED_BACKUPS_PER_USER);
  if (trimmed.length === 0) {
    await redis.del(cloudWorkspaceBackupsKey(userId));
    return;
  }
  await redis.set(cloudWorkspaceBackupsKey(userId), JSON.stringify(trimmed));
}

export function expiryZsetMember(userId: string, backupId: string): string {
  return `${userId}|${backupId}`;
}

export function parseExpiryZsetMember(
  member: string,
): { userId: string; backupId: string } | null {
  const sep = member.lastIndexOf("|");
  if (sep <= 0 || sep >= member.length - 1) return null;
  return {
    userId: member.slice(0, sep),
    backupId: member.slice(sep + 1),
  };
}

/**
 * Defer a ZSET expiry entry's next sweep timestamp without mutating the
 * underlying backup record's `expiresAtMs`, preventing held or transiently
 * failing entries from starving unrelated expired backups.
 */
export async function deferExpiryZsetMember(
  userId: string,
  backupId: string,
  nextAttemptAtMs: number,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  await redis
    .zadd(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, {
      score: nextAttemptAtMs,
      member: expiryZsetMember(userId, backupId),
    })
    .catch(() => {});
}

export function pendingAttemptZsetMember(
  userId: string,
  snapshotName: string,
): string {
  return `${userId}|${snapshotName}`;
}

export function parsePendingAttemptZsetMember(
  member: string,
): { userId: string; snapshotName: string } | null {
  const sep = member.lastIndexOf("|");
  if (sep <= 0 || sep >= member.length - 1) return null;
  const snapshotName = member.slice(sep + 1);
  if (!isAutomaticBackupSnapshotName(snapshotName)) return null;
  return {
    userId: member.slice(0, sep),
    snapshotName,
  };
}

/**
 * Durably persist an in-progress or uncertain snapshot creation attempt
 * (without a short TTL) and index it in the pending sweep ZSET so crashed,
 * timed-out, or unverified snapshots are always cleaned up on expiry or
 * account/workspace deletion.
 */
export async function recordPendingBackupAttempt(
  userId: string,
  attempt: PendingBackupAttemptRecord,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup store unavailable");
  const validated = pendingAttemptSchema.parse(attempt);
  await redis.hset(cloudWorkspaceBackupPendingKey(userId), {
    [validated.snapshotName]: JSON.stringify(validated),
  });
  await redis.zadd(CLOUD_WORKSPACE_BACKUP_PENDING_ZSET, {
    score: validated.cleanupAfterMs,
    member: pendingAttemptZsetMember(userId, validated.snapshotName),
  });
}

export async function removePendingBackupAttempt(
  userId: string,
  snapshotName: string,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup store unavailable");
  await redis.hdel(cloudWorkspaceBackupPendingKey(userId), snapshotName);
  await redis.zrem(
    CLOUD_WORKSPACE_BACKUP_PENDING_ZSET,
    pendingAttemptZsetMember(userId, snapshotName),
  );
}

/**
 * Strict reader for pending/uncertain backup attempts used by deletion and
 * sweep flows. Throws if Redis is unavailable or any stored record is corrupt.
 */
export async function listPendingBackupAttemptsStrict(
  userId: string,
): Promise<PendingBackupAttemptRecord[]> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup store unavailable");
  const raw = await redis.hgetall<Record<string, unknown>>(
    cloudWorkspaceBackupPendingKey(userId),
  );
  if (!raw || typeof raw !== "object") return [];
  const attempts: PendingBackupAttemptRecord[] = [];
  for (const value of Object.values(raw)) {
    const check = pendingAttemptSchema.safeParse(parseJsonValue(value));
    if (!check.success) {
      throw new Error("Pending backup attempt payload corrupt");
    }
    attempts.push(check.data);
  }
  return attempts.sort((a, b) => b.startedAtMs - a.startedAtMs);
}

export async function deferPendingAttemptZsetMember(
  userId: string,
  snapshotName: string,
  nextAttemptAtMs: number,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  await redis
    .zadd(CLOUD_WORKSPACE_BACKUP_PENDING_ZSET, {
      score: nextAttemptAtMs,
      member: pendingAttemptZsetMember(userId, snapshotName),
    })
    .catch(() => {});
}

/**
 * Atomically register a newly verified backup record in Redis while verifying
 * that the user's Cloud workspace binding is still active (`phase == "e2b"`
 * matching `record.sourceSandboxId`, not in cleanup/deletion).
 *
 * Uses a single Redis Lua script so concurrent single-backup deletes cannot
 * overwrite newly registered records, unreadable/corrupt payloads abort without
 * clobbering existing backups, and rotation is skipped when `allowRotation` is
 * false (e.g. account under an active evidence hold).
 */
export async function recordVerifiedBackupAndFindExcess(
  userId: string,
  record: WorkspaceBackupRecord,
  options: { allowRotation?: boolean } = {},
): Promise<
  | {
      registered: false;
      reason: "cleanup_or_binding_changed";
      verifiedForWorkspace: WorkspaceBackupRecord[];
      excessToRotate: WorkspaceBackupRecord[];
    }
  | {
      registered: true;
      verifiedForWorkspace: WorkspaceBackupRecord[];
      excessToRotate: WorkspaceBackupRecord[];
    }
> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup store unavailable");
  const allowRotation = options.allowRotation !== false;

  const rawResult = await redis.eval(
    `local stateRaw = redis.call('GET', KEYS[3])
     if not stateRaw then
       return cjson.encode({ status = 'rejected_cleanup' })
     end
     local stateOk, state = pcall(cjson.decode, stateRaw)
     if not stateOk or type(state) ~= 'table' or state.phase ~= 'e2b' or state.destinationId ~= ARGV[4] then
       return cjson.encode({ status = 'rejected_cleanup' })
     end

     local listRaw = redis.call('GET', KEYS[1])
     local list = {}
     if listRaw then
       local ok, parsed = pcall(cjson.decode, listRaw)
       if not ok or type(parsed) ~= 'table' then
         return cjson.encode({ status = 'corrupt' })
       end
       list = parsed
     end

     local newRec = cjson.decode(ARGV[1])
     local updated = { newRec }
     for _, item in ipairs(list) do
       if type(item) == 'table'
         and item.backupId ~= newRec.backupId
         and item.snapshotId ~= newRec.snapshotId
         and item.snapshotName ~= newRec.snapshotName
       then
         table.insert(updated, item)
       end
     end

     table.sort(updated, function(a, b)
       return (tonumber(a.createdAtMs) or 0) > (tonumber(b.createdAtMs) or 0)
     end)

     local maxStored = tonumber(ARGV[3]) or 30
     while #updated > maxStored do
       table.remove(updated)
     end

     local maxPerWs = tonumber(ARGV[2]) or 3
     local allowRot = ARGV[6] == '1'
     local verifiedForWs = {}
     local excess = {}
     for _, item in ipairs(updated) do
       if item.status == 'verified'
         and not item.pruneWhenUnused
         and item.sourceSandboxId == newRec.sourceSandboxId
         and item.cluster == newRec.cluster
       then
         if allowRot and #verifiedForWs >= maxPerWs then
           item.pruneWhenUnused = true
           table.insert(excess, item)
         else
           table.insert(verifiedForWs, item)
         end
       end
     end

     redis.call('SET', KEYS[1], cjson.encode(updated))
     redis.call('ZADD', KEYS[2], tonumber(newRec.expiresAtMs) or 0, ARGV[5] .. '|' .. newRec.backupId)
     for _, old in ipairs(excess) do
       redis.call('ZADD', KEYS[2], 0, ARGV[5] .. '|' .. old.backupId)
     end

     return cjson.encode({
       status = 'ok',
       verified = verifiedForWs,
       excess = excess,
     })`,
    [
      cloudWorkspaceBackupsKey(userId),
      CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET,
      cloudWorkspaceStateKey(userId),
    ],
    [
      JSON.stringify(record),
      String(MAX_VERIFIED_BACKUPS_PER_WORKSPACE),
      String(MAX_STORED_BACKUPS_PER_USER),
      record.sourceSandboxId,
      userId,
      allowRotation ? "1" : "0",
    ],
  );

  const decoded = parseJsonValue(rawResult) as {
    status?: string;
    verified?: unknown[];
    excess?: unknown[];
  } | null;

  if (!decoded || decoded.status === "corrupt") {
    throw new Error("Backup store payload corrupt");
  }
  if (decoded.status === "rejected_cleanup") {
    return {
      registered: false,
      reason: "cleanup_or_binding_changed",
      verifiedForWorkspace: [],
      excessToRotate: [],
    };
  }

  const parseArray = (items: unknown): WorkspaceBackupRecord[] => {
    if (!Array.isArray(items)) return [];
    const out: WorkspaceBackupRecord[] = [];
    for (const item of items) {
      const check = backupRecordSchema.safeParse(item);
      if (check.success) out.push(check.data);
    }
    return out;
  };

  return {
    registered: true,
    verifiedForWorkspace: parseArray(decoded.verified),
    excessToRotate: parseArray(decoded.excess),
  };
}

/** Atomically remove one backup record without clobbering concurrent saves. */
export async function removeBackupRecordFromStore(
  userId: string,
  backupId: string,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup store unavailable");
  const status = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if not raw then
       redis.call('ZREM', KEYS[2], ARGV[2])
       return 1
     end
     local ok, list = pcall(cjson.decode, raw)
     if not ok or type(list) ~= 'table' then
       return -1
     end
     local remaining = {}
     for _, item in ipairs(list) do
       if type(item) == 'table' and item.backupId ~= ARGV[1] then
         table.insert(remaining, item)
       end
     end
     if #remaining == 0 then
       redis.call('DEL', KEYS[1])
     else
       redis.call('SET', KEYS[1], cjson.encode(remaining))
     end
     redis.call('ZREM', KEYS[2], ARGV[2])
     return 1`,
    [cloudWorkspaceBackupsKey(userId), CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET],
    [backupId, expiryZsetMember(userId, backupId)],
  );
  if (status === -1) {
    throw new Error("Backup store payload corrupt");
  }
}

/** Atomically mark one backup record `pending_delete` without losing concurrent saves. */
export async function markBackupRecordPendingDelete(
  userId: string,
  backupId: string,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup store unavailable");
  const status = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if not raw then return 0 end
     local ok, list = pcall(cjson.decode, raw)
     if not ok or type(list) ~= 'table' then
       return -1
     end
     local changed = false
     for _, item in ipairs(list) do
       if type(item) == 'table' and item.backupId == ARGV[1] then
         item.status = 'pending_delete'
         changed = true
       end
     end
     if changed then
       redis.call('SET', KEYS[1], cjson.encode(list))
       redis.call('ZADD', KEYS[2], 0, ARGV[2])
     end
     return changed and 1 or 0`,
    [cloudWorkspaceBackupsKey(userId), CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET],
    [backupId, expiryZsetMember(userId, backupId)],
  );
  if (status === -1) {
    throw new Error("Backup store payload corrupt");
  }
}

/**
 * Keep a backup record visible (`status: "verified"`) when E2B refuses
 * deletion because one or more restored workspace copies still use it,
 * recording the holding copy IDs and optionally flagging automatic pruning
 * once those copies are deleted.
 */
export async function markBackupRecordRetainedByRestoredCopy(
  userId: string,
  backupId: string,
  options: {
    pruneWhenUnused?: boolean;
    holdingRestoredSandboxIds?: readonly string[];
    nextAttemptAtMs?: number;
  } = {},
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup store unavailable");
  const dedupedIds =
    options.holdingRestoredSandboxIds !== undefined
      ? Array.from(
          new Set(
            options.holdingRestoredSandboxIds
              .map((id) => id.trim())
              .filter(Boolean),
          ),
        ).slice(0, 20)
      : null;
  const status = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if not raw then return 0 end
     local ok, list = pcall(cjson.decode, raw)
     if not ok or type(list) ~= 'table' then
       return -1
     end
     local setPrune = ARGV[3] == '1'
     local hasIds = ARGV[4] ~= ''
     local ids = hasIds and cjson.decode(ARGV[4]) or nil
     local hasNext = ARGV[5] ~= ''
     local nextAt = hasNext and tonumber(ARGV[5]) or nil
     local changed = false
     for _, item in ipairs(list) do
       if type(item) == 'table' and item.backupId == ARGV[1] then
         item.status = 'verified'
         if setPrune then
           item.pruneWhenUnused = true
         end
         if hasIds then
           if #ids > 0 then
             item.holdingRestoredSandboxIds = ids
           else
             item.holdingRestoredSandboxIds = nil
           end
         end
         changed = true
       end
     end
     if changed then
       redis.call('SET', KEYS[1], cjson.encode(list))
       if hasNext and nextAt ~= nil then
         redis.call('ZADD', KEYS[2], nextAt, ARGV[2])
       end
     end
     return changed and 1 or 0`,
    [cloudWorkspaceBackupsKey(userId), CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET],
    [
      backupId,
      expiryZsetMember(userId, backupId),
      options.pruneWhenUnused ? "1" : "0",
      dedupedIds !== null ? JSON.stringify(dedupedIds) : "",
      options.nextAttemptAtMs !== undefined
        ? String(options.nextAttemptAtMs)
        : "",
    ],
  );
  if (status === -1) {
    throw new Error("Backup store payload corrupt");
  }
}

export async function readBackupDayAttempt(
  userId: string,
  sandboxId: string,
  utcDay: string,
): Promise<BackupDayAttemptState | null> {
  const redis = createRedisClient();
  if (!redis) return null;
  try {
    const raw = await redis.get<unknown>(
      cloudWorkspaceBackupDayKey(userId, sandboxId, utcDay),
    );
    if (raw === null) return null;
    const parsed = dayAttemptSchema.safeParse(parseJsonValue(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function writeBackupDayAttempt(
  userId: string,
  sandboxId: string,
  utcDay: string,
  state: BackupDayAttemptState,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  await redis.set(
    cloudWorkspaceBackupDayKey(userId, sandboxId, utcDay),
    JSON.stringify(state),
    { ex: DAY_CLAIM_TTL_SECONDS },
  );
}

/** Acquire exclusive per-workspace lock so backups/restores never race. */
export async function acquireWorkspaceBackupLock(
  userId: string,
  sandboxId: string,
): Promise<{ token: string; release: () => Promise<void> } | null> {
  const redis = createRedisClient();
  if (!redis) return null;
  const key = cloudWorkspaceBackupLockKey(userId, sandboxId);
  const token = randomUUID();
  const acquired = await redis.set(key, token, {
    nx: true,
    ex: WORKSPACE_LOCK_TTL_SECONDS,
  });
  if (acquired !== "OK") return null;
  return {
    token,
    release: async () => {
      try {
        await redis.eval(
          `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`,
          [key],
          [token],
        );
      } catch {
        // Lock expires automatically via TTL.
      }
    },
  };
}

export async function readBackupRestoreState(
  userId: string,
): Promise<WorkspaceBackupRestoreState | null> {
  const redis = createRedisClient();
  if (!redis) return null;
  try {
    const raw = await redis.get<unknown>(
      cloudWorkspaceBackupRestoreKey(userId),
    );
    if (raw === null) return null;
    const parsed = restoreStateSchema.safeParse(parseJsonValue(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function saveBackupRestoreState(
  userId: string,
  state: WorkspaceBackupRestoreState,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup restore store unavailable");
  await redis.set(
    cloudWorkspaceBackupRestoreKey(userId),
    JSON.stringify(state),
    { ex: RESTORE_RECORD_TTL_SECONDS },
  );
}

/**
 * Atomically update the persisted restore state ONLY if the stored token still
 * matches `expectedToken`. Prevents an older or retried restore from
 * overwriting a newer restore claim after stale-claim takeover. A null `next`
 * removes the state.
 */
export async function updateBackupRestoreStateIfTokenMatches(
  userId: string,
  expectedToken: string,
  next: WorkspaceBackupRestoreState | null,
): Promise<boolean> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup restore store unavailable");
  const updated = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if not raw then return 0 end
     local ok, cur = pcall(cjson.decode, raw)
     if not ok or type(cur) ~= 'table' or cur.token ~= ARGV[2] then
       return 0
     end
     if ARGV[1] == '' then
       redis.call('DEL', KEYS[1])
     else
       redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3]))
     end
     return 1`,
    [cloudWorkspaceBackupRestoreKey(userId)],
    [
      next ? JSON.stringify(next) : "",
      expectedToken,
      String(RESTORE_RECORD_TTL_SECONDS),
    ],
  );
  return Number(updated) === 1;
}

/**
 * Count one restore attempt. Returns 0 when it is allowed, otherwise how many
 * milliseconds remain until the window ends. Refused attempts are not counted.
 */
export async function reserveRestoreAttempt(userId: string): Promise<number> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup restore store unavailable");
  const waitMs = Number(
    await redis.eval(
      `if tonumber(redis.call('GET', KEYS[1]) or '0') >= tonumber(ARGV[1]) then
         return math.max(redis.call('PTTL', KEYS[1]), 1)
       end
       if redis.call('INCR', KEYS[1]) == 1 then
         redis.call('PEXPIRE', KEYS[1], ARGV[2])
       end
       return 0`,
      [cloudWorkspaceBackupRestoreAttemptsKey(userId)],
      [
        String(MAX_RESTORE_ATTEMPTS_PER_WINDOW),
        String(RESTORE_ATTEMPT_WINDOW_MS),
      ],
    ),
  );
  if (!Number.isFinite(waitMs)) {
    throw new Error("Backup restore store unavailable");
  }
  return waitMs;
}

/**
 * Withdraw a restore that is still creating its copy because every workspace is
 * being deleted. Call after the cleanup state is saved and before workspaces are
 * listed: a copy created earlier is then listed, and a later one is deleted by
 * the restore itself once it finds its claim gone.
 */
export async function withdrawRestoreInProgress(userId: string): Promise<void> {
  const restore = await readBackupRestoreState(userId);
  if (restore?.status === "restoring") {
    await updateBackupRestoreStateIfTokenMatches(userId, restore.token, null);
  }
}

/**
 * Atomically claim a restore attempt when no fresh restore is active.
 * Stale `restoring` claims older than `RESTORE_CLAIM_STALE_MS` (5 min, exceeding
 * the 180s route timeout) can be taken over so interrupted restores never lock
 * the user out for 30 days. A successful claim returns the state it replaced.
 */
export async function claimBackupRestore(
  userId: string,
  next: WorkspaceBackupRestoreState,
  nowMs: number = Date.now(),
): Promise<
  | { claimed: true; replaced: WorkspaceBackupRestoreState | null }
  | { claimed: false; existing: WorkspaceBackupRestoreState | null }
> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup restore store unavailable");
  const key = cloudWorkspaceBackupRestoreKey(userId);
  const staleCutoffMs = nowMs - RESTORE_CLAIM_STALE_MS;
  const rawResult = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     local staleCutoff = tonumber(ARGV[4])
     local replaced = nil
     if raw then
       local ok, current = pcall(cjson.decode, raw)
       if ok and type(current) == 'table' then
         if current.token == ARGV[2] then
           return cjson.encode({ status = 'same_token', existing = current })
         end
         if current.status == 'restoring' then
           local updated = tonumber(current.updatedAtMs) or tonumber(current.startedAtMs) or 0
           if updated > staleCutoff then
             return cjson.encode({ status = 'busy', existing = current })
           end
         end
         replaced = current
       end
     end
     redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3]))
     return cjson.encode({ status = 'claimed', replaced = replaced })`,
    [key],
    [
      JSON.stringify(next),
      next.token,
      String(RESTORE_RECORD_TTL_SECONDS),
      String(staleCutoffMs),
    ],
  );
  const decoded = parseJsonValue(rawResult) as {
    status?: string;
    existing?: unknown;
    replaced?: unknown;
  } | null;
  if (decoded?.status === "claimed") {
    const parsedReplaced = decoded.replaced
      ? restoreStateSchema.safeParse(decoded.replaced)
      : null;
    return {
      claimed: true,
      replaced: parsedReplaced?.success ? parsedReplaced.data : null,
    };
  }
  const parsedExisting = decoded?.existing
    ? restoreStateSchema.safeParse(decoded.existing)
    : null;
  return {
    claimed: false,
    existing: parsedExisting?.success
      ? parsedExisting.data
      : await readBackupRestoreState(userId),
  };
}

export async function recordRestoredCopyLineage(
  userId: string,
  lineage: RestoredCopyLineage,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  try {
    await redis.hset(cloudWorkspaceBackupRestoredCopiesKey(userId), {
      [lineage.restoredSandboxId]: JSON.stringify(lineage),
    });
    await redis.expire(
      cloudWorkspaceBackupRestoredCopiesKey(userId),
      RESTORED_COPIES_LINEAGE_TTL_SECONDS,
    );
  } catch {
    // Best-effort analytics and holding-copy lineage only.
  }
}

export async function readRestoredCopyLineage(
  userId: string,
  sandboxId: string,
): Promise<RestoredCopyLineage | null> {
  const redis = createRedisClient();
  if (!redis) return null;
  try {
    const raw = await redis.hget<unknown>(
      cloudWorkspaceBackupRestoredCopiesKey(userId),
      sandboxId,
    );
    if (raw === null) return null;
    const parsed = restoredCopySchema.safeParse(parseJsonValue(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function listRestoredCopyLineages(
  userId: string,
): Promise<RestoredCopyLineage[]> {
  const redis = createRedisClient();
  if (!redis) return [];
  try {
    const raw = await redis.hgetall<Record<string, unknown>>(
      cloudWorkspaceBackupRestoredCopiesKey(userId),
    );
    if (!raw || typeof raw !== "object") return [];
    const results: RestoredCopyLineage[] = [];
    for (const value of Object.values(raw)) {
      const parsed = restoredCopySchema.safeParse(parseJsonValue(value));
      if (parsed.success) results.push(parsed.data);
    }
    return results.sort((a, b) => b.createdAtMs - a.createdAtMs);
  } catch {
    return [];
  }
}

export async function removeRestoredCopyLineage(
  userId: string,
  sandboxId: string,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  try {
    await redis.hdel(cloudWorkspaceBackupRestoredCopiesKey(userId), sandboxId);
  } catch {
    // Best-effort cleanup only.
  }
}

/** Drop every saved reference to a restored copy that was just deleted. */
export async function forgetRestoredCopy(
  userId: string,
  sandboxId: string,
): Promise<void> {
  await removeRestoredCopyLineage(userId, sandboxId);
  try {
    const restore = await readBackupRestoreState(userId);
    if (restore?.restoredSandboxId === sandboxId) {
      await updateBackupRestoreStateIfTokenMatches(userId, restore.token, null);
    }
    for (const record of await listUserBackupRecords(userId)) {
      if (
        record.status !== "verified" ||
        !record.holdingRestoredSandboxIds?.includes(sandboxId)
      ) {
        continue;
      }
      await markBackupRecordRetainedByRestoredCopy(userId, record.backupId, {
        holdingRestoredSandboxIds: record.holdingRestoredSandboxIds.filter(
          (id) => id !== sandboxId,
        ),
      });
    }
  } catch {
    // Best-effort: the copy itself is already gone.
  }
}

export async function readBackupExperimentFailureState(
  userId: string,
): Promise<BackupExperimentFailureState | null> {
  const redis = createRedisClient();
  if (!redis) return null;
  try {
    const raw = await redis.get<unknown>(
      cloudWorkspaceBackupExperimentKey(userId),
    );
    if (raw === null) return null;
    const parsed = experimentStateSchema.safeParse(parseJsonValue(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Record user's first qualifying resume failure once across treatment and control arms. */
export async function recordFirstQualifyingFailureForExperiment(
  userId: string,
  state: BackupExperimentFailureState,
): Promise<boolean> {
  const redis = createRedisClient();
  if (!redis) return false;
  try {
    const created = await redis.set(
      cloudWorkspaceBackupExperimentKey(userId),
      JSON.stringify(state),
      { nx: true, ex: 60 * 24 * 60 * 60 },
    );
    return created === "OK";
  } catch {
    return false;
  }
}

export async function markPostFailureTaskCompleted(
  userId: string,
  completedAtMs: number,
): Promise<BackupExperimentFailureState | null> {
  const redis = createRedisClient();
  if (!redis) return null;
  try {
    const key = cloudWorkspaceBackupExperimentKey(userId);
    const updatedRaw = await redis.eval(
      `local raw = redis.call('GET', KEYS[1])
       if not raw then return nil end
       local ok, state = pcall(cjson.decode, raw)
       if not ok or type(state) ~= 'table' or state.postFailureTaskRecordedAtMs ~= nil then return nil end
       state.postFailureTaskRecordedAtMs = tonumber(ARGV[1])
       local next = cjson.encode(state)
       redis.call('SET', KEYS[1], next, 'KEEPTTL')
       return next`,
      [key],
      [String(completedAtMs)],
    );
    if (!updatedRaw) return null;
    const parsed = experimentStateSchema.safeParse(parseJsonValue(updatedRaw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function markRestoredCopyTaskCompleted(
  userId: string,
  sandboxId: string,
  completedAtMs: number,
): Promise<RestoredCopyLineage | null> {
  const redis = createRedisClient();
  if (!redis) return null;
  try {
    const key = cloudWorkspaceBackupRestoredCopiesKey(userId);
    const updatedRaw = await redis.eval(
      `local raw = redis.call('HGET', KEYS[1], ARGV[1])
       if not raw then return nil end
       local ok, state = pcall(cjson.decode, raw)
       if not ok or type(state) ~= 'table' or state.completedTaskRecordedAtMs ~= nil then return nil end
       state.completedTaskRecordedAtMs = tonumber(ARGV[2])
       local next = cjson.encode(state)
       redis.call('HSET', KEYS[1], ARGV[1], next)
       return next`,
      [key],
      [sandboxId, String(completedAtMs)],
    );
    if (!updatedRaw) return null;
    const parsed = restoredCopySchema.safeParse(parseJsonValue(updatedRaw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function toPublicBackup(
  record: WorkspaceBackupRecord,
  currentSandboxId: string | null,
  nowMs: number = Date.now(),
): PublicWorkspaceBackup {
  const expired = record.expiresAtMs <= nowMs;
  const holdingShortIds =
    record.holdingRestoredSandboxIds &&
    record.holdingRestoredSandboxIds.length > 0
      ? Array.from(
          new Set(
            record.holdingRestoredSandboxIds.map((id) => shortWorkspaceId(id)),
          ),
        )
      : undefined;
  const retainedByRestoredCopy = Boolean(
    record.pruneWhenUnused ||
    (holdingShortIds && holdingShortIds.length > 0) ||
    expired,
  );
  return {
    backupId: record.backupId,
    region: record.region,
    utcDay: record.utcDay,
    createdAtMs: record.createdAtMs,
    verifiedAtMs: record.verifiedAtMs,
    expiresAtMs: record.expiresAtMs,
    sourceWorkspaceShortId: shortWorkspaceId(record.sourceSandboxId),
    matchesCurrentWorkspace:
      currentSandboxId !== null && record.sourceSandboxId === currentSandboxId,
    ...(expired ? { expired: true } : {}),
    ...(retainedByRestoredCopy ? { retainedByRestoredCopy: true } : {}),
    ...(holdingShortIds ? { holdingWorkspaceShortIds: holdingShortIds } : {}),
  };
}

export function toPublicRestoreState(
  state: WorkspaceBackupRestoreState | null,
): PublicBackupRestoreState | null {
  if (!state) return null;
  return {
    token: state.token,
    backupId: state.backupId,
    region: state.region,
    status: state.status,
    startedAtMs: state.startedAtMs,
    updatedAtMs: state.updatedAtMs,
    ...(state.restoredSandboxId
      ? {
          restoredWorkspaceId: state.restoredSandboxId,
          restoredWorkspaceShortId: shortWorkspaceId(state.restoredSandboxId),
        }
      : {}),
    ...(state.restoredAtMs !== undefined
      ? { restoredAtMs: state.restoredAtMs }
      : {}),
    ...(state.switchedAtMs !== undefined
      ? { switchedAtMs: state.switchedAtMs }
      : {}),
    ...(state.failureReason ? { failureReason: state.failureReason } : {}),
  };
}

export function getActiveVerifiedBackups(
  records: readonly WorkspaceBackupRecord[],
  nowMs: number = Date.now(),
): WorkspaceBackupRecord[] {
  return records
    .filter((item) => item.status === "verified" && item.expiresAtMs > nowMs)
    .sort((a, b) => b.createdAtMs - a.createdAtMs);
}

/**
 * Backups that must stay visible to the user in Settings: all unexpired
 * verified backups plus any expired backup still retained in E2B because a
 * restored workspace copy depends on it.
 */
export function getVisibleUserBackups(
  records: readonly WorkspaceBackupRecord[],
  nowMs: number = Date.now(),
): WorkspaceBackupRecord[] {
  return records
    .filter(
      (item) =>
        item.status === "verified" &&
        (item.expiresAtMs > nowMs ||
          item.pruneWhenUnused === true ||
          (item.holdingRestoredSandboxIds?.length ?? 0) > 0),
    )
    .sort((a, b) => b.createdAtMs - a.createdAtMs);
}

/**
 * Pending snapshot attempts are not cleared here. The ones still listed belong to
 * a backup job that may yet create a snapshot, and are its only cleanup record.
 */
export async function clearAllUserBackupKeys(
  userId: string,
  options: { permanent?: boolean } = {},
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  const records = await listUserBackupRecords(userId);
  for (const record of records) {
    await redis
      .zrem(
        CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET,
        expiryZsetMember(userId, record.backupId),
      )
      .catch(() => {});
  }
  const keysToDelete = [
    cloudWorkspaceBackupsKey(userId),
    cloudWorkspaceBackupRestoreKey(userId),
    cloudWorkspaceBackupRestoredCopiesKey(userId),
    ...(options.permanent
      ? [
          cloudWorkspaceBackupsConfigKey(userId),
          cloudWorkspaceBackupAssignedKey(userId),
          cloudWorkspaceBackupExperimentKey(userId),
        ]
      : []),
  ];
  await redis.del(...keysToDelete).catch(() => {});
}

export async function claimBackupAssignmentOnce(
  userId: string,
  arm: CloudBackupExperimentArm,
): Promise<boolean> {
  const redis = createRedisClient();
  if (!redis) return false;
  try {
    const claimed = await redis.set(
      cloudWorkspaceBackupAssignedKey(userId),
      arm,
      { nx: true, ex: 90 * 24 * 60 * 60 },
    );
    return claimed === "OK";
  } catch {
    return false;
  }
}

export function createBackupId(): string {
  return `wsb_${randomUUID().replace(/-/g, "")}`;
}
