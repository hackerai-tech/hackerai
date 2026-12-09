import type { Sandbox } from "@e2b/code-interpreter";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";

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
 * reports `tmp=disk shm=ok` and changes nothing.
 */
export const TEMP_STORAGE_GUARD_SCRIPT = String.raw`
bound() {
  [ "$(findmnt -n -o FSTYPE "$1" 2>/dev/null)" = tmpfs ] || { echo disk; return; }
  set -- "$1" "$2" $(df -k --output=size,used "$1" | tail -n 1)
  want=$(( $4 + 131072 > $2 ? $4 + 131072 : $2 ))
  if [ "$want" -ge "$3" ]; then echo ok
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
const OUTCOME = /^tmp=(disk|ok|unchanged|\d+k) shm=(disk|ok|unchanged|\d+k)$/;

/**
 * Applies the guard after connecting to an existing workspace. Never throws:
 * a failure leaves the workspace as it was and the next connection retries.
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
    const result = await sandbox.commands.run(TEMP_STORAGE_GUARD_SCRIPT, {
      user: "root",
      timeoutMs: GUARD_TIMEOUT_MS,
      requestTimeoutMs: GUARD_TIMEOUT_MS,
    });
    const match = OUTCOME.exec(result.stdout.trim());
    if (!match) {
      console.info("Cloud workspace temporary storage guard", {
        sandboxId: sandbox.sandboxId,
        outcome: "unrecognized",
      });
      return;
    }
    const [, tmp, shm] = match;
    // Only report workspaces the guard changed or could not change.
    if (/^(disk|ok)$/.test(tmp) && /^(disk|ok)$/.test(shm)) return;
    console.info("Cloud workspace temporary storage guard", {
      sandboxId: sandbox.sandboxId,
      outcome: "applied",
      tmp,
      shm,
    });
  } catch {
    console.info("Cloud workspace temporary storage guard", {
      sandboxId: sandbox.sandboxId,
      outcome: "failed",
    });
  }
}
