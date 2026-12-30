import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import {
  AUTOMATIC_BACKUP_SNAPSHOT_PREFIX,
  CLOUD_BACKUP_DISCLOSURE_VERSION,
  CLOUD_BACKUP_RETENTION_MS,
  CLOUD_WORKSPACE_BACKUPS_FLAG,
  MAX_VERIFIED_BACKUPS_PER_WORKSPACE,
  isAutomaticBackupSnapshotName,
  shortWorkspaceId,
  type CloudBackupConfig,
  type CloudBackupExperimentArm,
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

export const cloudWorkspaceBackupRestoredCopiesKey = (userId: string) =>
  `cloud_workspace_backup_restored_copies:v1:${userId}`;

export const cloudWorkspaceBackupExperimentKey = (userId: string) =>
  `cloud_workspace_backup_exp:v1:${userId}`;

export const cloudWorkspaceBackupAssignedKey = (userId: string) =>
  `cloud_workspace_backup_assigned:v1:${userId}`;

export const CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET =
  "cloud_workspace_backup_expiry:v1";

const DAY_CLAIM_TTL_SECONDS = 36 * 60 * 60;
const WORKSPACE_LOCK_TTL_SECONDS = 10 * 60;
const RESTORE_RECORD_TTL_SECONDS = 30 * 24 * 60 * 60;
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

export async function listUserBackupRecords(
  userId: string,
): Promise<WorkspaceBackupRecord[]> {
  const redis = createRedisClient();
  if (!redis) return [];
  try {
    const raw = await redis.get<unknown>(cloudWorkspaceBackupsKey(userId));
    if (raw === null) return [];
    const parsed = parseJsonValue(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: WorkspaceBackupRecord[] = [];
    for (const item of parsed) {
      const check = backupRecordSchema.safeParse(item);
      if (check.success) valid.push(check.data);
    }
    return valid.sort((a, b) => b.createdAtMs - a.createdAtMs);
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
 * Persist a newly verified backup record and register its 30-day expiry in
 * the global expiry ZSET. Returns older verified records for the same
 * workspace that exceed MAX_VERIFIED_BACKUPS_PER_WORKSPACE so the caller can
 * rotate them out ONLY AFTER the new backup is durably saved.
 */
export async function recordVerifiedBackupAndFindExcess(
  userId: string,
  record: WorkspaceBackupRecord,
): Promise<{
  verifiedForWorkspace: WorkspaceBackupRecord[];
  excessToRotate: WorkspaceBackupRecord[];
}> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup store unavailable");

  const existing = await listUserBackupRecords(userId);
  const deduped = existing.filter(
    (item) =>
      item.backupId !== record.backupId &&
      item.snapshotId !== record.snapshotId &&
      item.snapshotName !== record.snapshotName,
  );
  const updated = [record, ...deduped].sort(
    (a, b) => b.createdAtMs - a.createdAtMs,
  );

  const verifiedForWorkspace = updated.filter(
    (item) =>
      item.status === "verified" &&
      item.sourceSandboxId === record.sourceSandboxId &&
      item.cluster === record.cluster,
  );

  const excessToRotate = verifiedForWorkspace.slice(
    MAX_VERIFIED_BACKUPS_PER_WORKSPACE,
  );
  const excessIds = new Set(excessToRotate.map((item) => item.backupId));
  const persisted = updated.map((item) =>
    excessIds.has(item.backupId)
      ? { ...item, status: "pending_delete" as const }
      : item,
  );

  await saveUserBackupRecords(userId, persisted);
  await redis.zadd(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, {
    score: record.expiresAtMs,
    member: expiryZsetMember(userId, record.backupId),
  });
  for (const old of excessToRotate) {
    // Score 0 prioritizes pending_delete records on the very next orphan sweep
    // if immediate provider deletion fails transiently.
    await redis.zadd(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, {
      score: 0,
      member: expiryZsetMember(userId, old.backupId),
    });
  }

  return {
    verifiedForWorkspace: verifiedForWorkspace.slice(
      0,
      MAX_VERIFIED_BACKUPS_PER_WORKSPACE,
    ),
    excessToRotate,
  };
}

export async function removeBackupRecordFromStore(
  userId: string,
  backupId: string,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  const existing = await listUserBackupRecords(userId);
  const remaining = existing.filter((item) => item.backupId !== backupId);
  await saveUserBackupRecords(userId, remaining);
  await redis
    .zrem(
      CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET,
      expiryZsetMember(userId, backupId),
    )
    .catch(() => {});
}

export async function markBackupRecordPendingDelete(
  userId: string,
  backupId: string,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  const existing = await listUserBackupRecords(userId);
  const next = existing.map((item) =>
    item.backupId === backupId
      ? { ...item, status: "pending_delete" as const }
      : item,
  );
  await saveUserBackupRecords(userId, next);
  await redis
    .zadd(CLOUD_WORKSPACE_BACKUP_EXPIRY_ZSET, {
      score: 0,
      member: expiryZsetMember(userId, backupId),
    })
    .catch(() => {});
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

/** Atomically claim a restore attempt when no other restore is active. */
export async function claimBackupRestore(
  userId: string,
  next: WorkspaceBackupRestoreState,
): Promise<
  | { claimed: true }
  | { claimed: false; existing: WorkspaceBackupRestoreState | null }
> {
  const redis = createRedisClient();
  if (!redis) throw new Error("Backup restore store unavailable");
  const key = cloudWorkspaceBackupRestoreKey(userId);
  const result = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if raw then
       local ok, current = pcall(cjson.decode, raw)
       if ok and type(current) == 'table' then
         if current.token == ARGV[2] then return 2 end
         if current.status == 'restoring' then return 0 end
       end
     end
     redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3]))
     return 1`,
    [key],
    [JSON.stringify(next), next.token, String(RESTORE_RECORD_TTL_SECONDS)],
  );
  if (result === 1) return { claimed: true };
  return { claimed: false, existing: await readBackupRestoreState(userId) };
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
      CLOUD_BACKUP_RETENTION_MS / 1000,
    );
  } catch {
    // Best-effort analytics lineage only.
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
): PublicWorkspaceBackup {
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
