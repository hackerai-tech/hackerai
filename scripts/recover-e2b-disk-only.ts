/**
 * Operator-only recovery. Reads the authorization record from stdin so no
 * customer identity or configuration is placed in shell arguments/history.
 * Run only for one known paused sandbox whose memory restore fails, after the
 * owner confirms that running processes and unflushed writes will be lost.
 *
 * Before running:
 * 1. Verify the target environment's Convex deployment, Redis database, E2B
 *    account/project and regional API key in their dashboards. The command
 *    compares the key proof and endpoints but cannot read the E2B
 *    account/project, so `e2bAccount` and `e2bProject` rely on that check.
 * 2. Confirm the user ID, sandbox ID, region, template and sandbox version from
 *    the workspace record and E2B inventory. The template's build-time envd
 *    must be a stable version of at least 0.5.0; older, missing or prerelease
 *    baselines need a separately approved preservation plan.
 * 3. Stop the user's Agent/chat work and app connections, quiesce inbound
 *    traffic (`autoResume` can start the sandbox), and wait for the workspace
 *    activity key to expire, 15 minutes after the last lease refresh.
 * 4. Record the owner's approval in an operator ticket. Supply the JSON on stdin
 *    with a fresh UUID idempotency key and no credentials, and set
 *    HACKERAI_ENVIRONMENT to the verified target. `expectedApiKeyHmacSha256`
 *    is HMAC-SHA256 of `hackerai-e2b-disk-recovery-target-v1` keyed by the
 *    verified regional E2B API key; compute it in a process that holds the key
 *    in its environment, never in arguments or the authorization file.
 *
 * Keep account-specific values and incident records in the owning Linear issue.
 */
import {
  DiskRecoveryError,
  recoverE2BDiskOnly,
  validateDiskRecoveryAuthorization,
} from "../lib/ai/tools/utils/e2b-disk-recovery";

async function main() {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk);
    length += buffer.length;
    if (length > 16_384) throw new Error("Authorization record exceeds 16 KiB");
    chunks.push(buffer);
  }
  const auth = validateDiskRecoveryAuthorization(
    JSON.parse(Buffer.concat(chunks).toString("utf8")),
  );
  const result = await recoverE2BDiskOnly(auth);
  // Only bounded metadata and provider IDs. Never print file names or contents.
  process.stdout.write(JSON.stringify(result) + "\n");
}

void main().catch((error: unknown) => {
  if (error instanceof DiskRecoveryError) {
    process.stderr.write(
      JSON.stringify({
        status: "stopped",
        stage: error.stage,
        message: error.message,
        ...error.details,
      }) + "\n",
    );
  } else {
    process.stderr.write(
      JSON.stringify({
        status: "stopped",
        stage: "unknown",
        message: "Inspect the durable recovery fence and provider state",
      }) + "\n",
    );
  }
  process.exitCode = 1;
});
