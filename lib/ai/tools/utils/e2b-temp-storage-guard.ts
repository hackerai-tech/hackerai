import type { Sandbox } from "@e2b/code-interpreter";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import { createRedisClient } from "@/lib/rate-limit/redis";

/**
 * Rollout for bounding temporary storage in existing Cloud workspaces. A
 * missing flag or failed evaluation is off.
 */
export const TEMP_STORAGE_GUARD_FLAG = "cloud-workspace-temp-storage-guard";

/**
 * Workspaces created before the image kept /tmp on disk (docker/Dockerfile)
 * still mount /tmp and /dev/shm as tmpfs of half the RAM each. Filling them
 * leaves memory the kernel cannot free by killing a process, so the guest
 * agent stops answering and the workspace can only be recovered by a cold
 * reboot. Shrink both live mounts without removing files: to 1 GiB and
 * 512 MiB, or to current usage plus 128 MiB when more is already stored, so a
 * full mount reports "No space left on device" instead. Then make the next
 * cold reboot match the current image. Idempotent; a new-image workspace
 * reports `tmp=disk shm=ok` and changes nothing. A mount whose type or usage
 * cannot be read reports `unknown`, never `disk` or `ok`.
 */
export const TEMP_STORAGE_GUARD_SCRIPT = String.raw`
bound() {
  fs=$(findmnt -n -o FSTYPE -T "$1" 2>/dev/null) && [ -n "$fs" ] ||
    { echo unknown; return; }
  [ "$fs" = tmpfs ] || { echo disk; return; }
  set -- "$1" "$2" $(df -k --output=size,used "$1" 2>/dev/null | tail -n 1)
  [ "$3" -gt 0 ] 2>/dev/null && [ "$4" -ge 0 ] 2>/dev/null ||
    { echo unknown; return; }
  want=$(( $4 + 131072 > $2 ? $4 + 131072 : $2 ))
  if [ "$3" -le "$2" ]; then echo ok
  elif [ "$want" -ge "$3" ]; then echo unchanged
  elif mount -o remount,size="$want"k "$1" 2>/dev/null; then echo "$want"k
  else echo unchanged; fi
}
printf 'tmp=%s shm=%s\n' "$(bound /tmp 1048576)" "$(bound /dev/shm 524288)"
[ -e /etc/systemd/system/tmp.mount ] ||
  ln -s /dev/null /etc/systemd/system/tmp.mount 2>/dev/null
grep -qs '^[^#]*[[:space:]]/dev/shm[[:space:]]' /etc/fstab ||
  echo 'tmpfs /dev/shm tmpfs rw,nosuid,nodev,size=512M 0 0' >> /etc/fstab 2>/dev/null
exit 0
`;

const GUARD_TIMEOUT_MS = 10_000;
/**
 * One run per workspace across servers, and the spacing between retries of a
 * run that failed or left a mount unbounded. Outlasts the command deadline so
 * a run cannot overlap the next one.
 */
const RETRY_AFTER_SECONDS = 60;
/** A workspace whose mounts were verified bounded is checked again after this. */
const RECHECK_AFTER_SECONDS = 24 * 60 * 60;
const OUTCOME =
  /^tmp=(disk|ok|unchanged|unknown|\d+k) shm=(disk|ok|unchanged|unknown|\d+k)$/;
const BOUNDED = /^(disk|ok|\d+k)$/;
const ALREADY_BOUNDED = /^(disk|ok)$/;

// Extends only the claim this run made, so a run that outlived its claim
// cannot postpone a newer one.
const KEEP_CLAIM_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('EXPIRE', KEYS[1], ARGV[2])
end
return 0`;

export const tempStorageGuardKey = (sandboxId: string) =>
  `cloud_workspace_temp_storage_guard:v1:${sandboxId}`;

type GuardReport =
  | {
      outcome: "applied" | "protected" | "incomplete";
      tmp: string;
      shm: string;
    }
  | { outcome: "unrecognized" | "failed" };

/**
 * `applied`: a mount was shrunk and both are now bounded. `protected`: both
 * were already bounded. `incomplete`: a mount could not be inspected or
 * shrunk. These and `unrecognized` output or a `failed` run retry later.
 */
function readReport(stdout: string): GuardReport {
  const match = OUTCOME.exec(stdout.trim());
  if (!match) return { outcome: "unrecognized" };
  const [, tmp, shm] = match;
  if (!BOUNDED.test(tmp) || !BOUNDED.test(shm)) {
    return { outcome: "incomplete", tmp, shm };
  }
  if (ALREADY_BOUNDED.test(tmp) && ALREADY_BOUNDED.test(shm)) {
    return { outcome: "protected", tmp, shm };
  }
  return { outcome: "applied", tmp, shm };
}

/**
 * Claims the workspace's next run. Without coordination the guard is skipped
 * rather than run on every connection.
 */
async function claimRun(sandboxId: string) {
  try {
    const redis = createRedisClient();
    if (!redis) return null;
    const key = tempStorageGuardKey(sandboxId);
    const token = crypto.randomUUID();
    const claimed = await redis.set(key, token, {
      nx: true,
      ex: RETRY_AFTER_SECONDS,
    });
    return claimed === "OK" ? { redis, key, token } : null;
  } catch {
    return null;
  }
}

/**
 * Applies the guard after connecting to an existing workspace, at most once a
 * minute per workspace and once a day after its mounts are verified bounded.
 * A failure can leave a partial change. A later connection retries it.
 */
export async function guardWorkspaceTempStorage(
  userId: string,
  sandbox: Pick<Sandbox, "sandboxId" | "commands">,
): Promise<void> {
  try {
    const enabled = await getPostHogBooleanFlagDecisionForUser(
      TEMP_STORAGE_GUARD_FLAG,
      userId,
      undefined,
      { sendFeatureFlagEvents: false },
    );
    if (enabled !== true) return;
  } catch {
    return;
  }
  const claim = await claimRun(sandbox.sandboxId);
  if (!claim) return;

  let report: GuardReport;
  try {
    const result = await sandbox.commands.run(TEMP_STORAGE_GUARD_SCRIPT, {
      user: "root",
      timeoutMs: GUARD_TIMEOUT_MS,
      requestTimeoutMs: GUARD_TIMEOUT_MS,
    });
    report = readReport(result.stdout);
  } catch {
    report = { outcome: "failed" };
  }
  if (report.outcome === "applied" || report.outcome === "protected") {
    try {
      await claim.redis.eval(
        KEEP_CLAIM_SCRIPT,
        [claim.key],
        [claim.token, String(RECHECK_AFTER_SECONDS)],
      );
    } catch {
      // The claim still expires on its own; the workspace is rechecked sooner.
    }
  }
  console.info("Cloud workspace temporary storage guard", {
    sandboxId: sandbox.sandboxId,
    ...report,
  });
}
