import { createHmac, timingSafeEqual } from "node:crypto";
import { Sandbox, type SandboxInfo } from "@e2b/code-interpreter";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import { getE2BClusterRouting } from "./e2b-cluster";
import {
  envdVersionAtLeast,
  readE2BRuntimeDiagnostics,
} from "./e2b-runtime-diagnostics";
import {
  claimE2BDiskRecovery,
  readCloudWorkspaceState,
  readE2BDiskRecoveryResult,
} from "./cloud-workspace-guard";

export const REBOOT_REQUEST_TIMEOUT_MS = 300_000;
const VERIFICATION_TIMEOUT_MS = 30_000;
const WORKSPACE_PATH = "/home/user";
const INTENT = "I accept loss of running processes and unflushed writes";
const KEY_PROOF_CONTEXT = "hackerai-e2b-disk-recovery-target-v1";

export type DiskRecoveryAuthorization = {
  version: 1;
  environment: "preview" | "production";
  operatorId: string;
  idempotencyKey: string;
  userId: string;
  sandboxId: string;
  region: TriggerRunRegion;
  e2bAccount: string;
  e2bProject: string;
  expectedApiKeyHmacSha256: string;
  expectedRedisHost: string;
  expectedConvexUrl: string;
  expectedTemplate: string;
  expectedSandboxVersion: string;
  intent: typeof INTENT;
  trafficQuiesced: true;
};

export class DiskRecoveryError extends Error {
  constructor(
    readonly stage: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DiskRecoveryError";
  }
}

// The operation that stopped a customer recovery within its inventory stage.
export type DiskRecoveryInventoryStep =
  | "probe_write"
  | "probe_read"
  | "probe_mismatch"
  | "readiness"
  | "listing"
  | "inventory_bound"
  | "metadata"
  | "runtime_diagnostics"
  | "claim_record";

const hmac = (key: string, value: string) =>
  createHmac("sha256", key).update(value).digest("hex");
const matchesHmac = (actual: string, expected: string) =>
  timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));

export function validateDiskRecoveryAuthorization(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): DiskRecoveryAuthorization {
  if (!raw || typeof raw !== "object")
    throw new DiskRecoveryError(
      "authorization",
      "Invalid authorization record",
    );
  const value = raw as Record<string, unknown>;
  const strings = [
    "operatorId",
    "idempotencyKey",
    "userId",
    "sandboxId",
    "e2bAccount",
    "e2bProject",
    "expectedRedisHost",
    "expectedConvexUrl",
    "expectedTemplate",
    "expectedSandboxVersion",
  ];
  if (
    value.version !== 1 ||
    strings.some(
      (key) => typeof value[key] !== "string" || !(value[key] as string).trim(),
    ) ||
    !["preview", "production"].includes(value.environment as string) ||
    !["us-east-1", "us-west-2", "eu-central-1"].includes(
      value.region as string,
    ) ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      value.idempotencyKey as string,
    ) ||
    value.intent !== INTENT ||
    value.trafficQuiesced !== true ||
    typeof value.expectedApiKeyHmacSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.expectedApiKeyHmacSha256)
  )
    throw new DiskRecoveryError(
      "authorization",
      "Incomplete or invalid authorization record",
    );
  const auth = value as DiskRecoveryAuthorization;
  const key =
    auth.region === "eu-central-1" ? env.E2B_EU_API_KEY : env.E2B_API_KEY;
  const redisUrl = env.UPSTASH_REDIS_REST_URL;
  if (
    !key ||
    !redisUrl ||
    !env.UPSTASH_REDIS_REST_TOKEN ||
    !matchesHmac(hmac(key, KEY_PROOF_CONTEXT), auth.expectedApiKeyHmacSha256) ||
    new URL(redisUrl).host !== auth.expectedRedisHost ||
    env.NEXT_PUBLIC_CONVEX_URL !== auth.expectedConvexUrl ||
    env.HACKERAI_ENVIRONMENT !== auth.environment
  )
    throw new DiskRecoveryError(
      "authorization",
      "Runtime environment does not match the authorized target",
    );
  return auth;
}

function assertIdentity(
  info: SandboxInfo,
  auth: DiskRecoveryAuthorization,
  expectedState: "paused" | "running" = "paused",
): void {
  const cluster = getE2BClusterRouting(auth.region).createCluster;
  if (
    info.sandboxId !== auth.sandboxId ||
    info.state !== expectedState ||
    info.metadata?.userID !== auth.userId ||
    info.metadata?.e2bCluster !== cluster.cluster ||
    info.metadata?.template !== auth.expectedTemplate ||
    info.metadata?.sandboxVersion !== auth.expectedSandboxVersion
  )
    throw new DiskRecoveryError(
      "identity",
      "Paused sandbox identity or region changed",
    );
}

function assertTemplateSnapshotSupport(templateBuildVersion: string): void {
  // Snapshot docs specify the template's build-time minimum. This establishes
  // the baseline capability, NOT the live envd version after automatic updates.
  // An older/unknown baseline needs separate operator evidence; never wake the
  // source merely to inspect its binary. https://docs.e2b.dev/sandbox/snapshots
  if (envdVersionAtLeast(templateBuildVersion, [0, 5, 0]) !== true)
    throw new DiskRecoveryError(
      "capability",
      "Snapshot support is unverified from the template build-time envd version; operator review required",
    );
}

async function observeWorkspace(
  sandbox: Sandbox,
  key: string,
  reportStep: (step: DiskRecoveryInventoryStep) => void = () => {},
): Promise<{ count: number; metadataHmacSha256: string }> {
  reportStep("readiness");
  const command = await sandbox.commands.run("true", {
    timeoutMs: VERIFICATION_TIMEOUT_MS,
    requestTimeoutMs: VERIFICATION_TIMEOUT_MS,
  });
  if (command.exitCode !== 0)
    throw new DiskRecoveryError("readiness", "Harmless command failed");
  reportStep("listing");
  const entries = await sandbox.files.list(WORKSPACE_PATH, {
    requestTimeoutMs: VERIFICATION_TIMEOUT_MS,
  });
  if (entries.length > 1000) {
    reportStep("inventory_bound");
    throw new DiskRecoveryError(
      "inventory",
      "Top-level inventory exceeds safe bound",
    );
  }
  reportStep("metadata");
  const metadata = entries
    .map(({ name, type, size, modifiedTime }) => ({
      name,
      type,
      size,
      modifiedTime: modifiedTime?.toISOString() ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    count: entries.length,
    metadataHmacSha256: hmac(key, JSON.stringify(metadata)),
  };
}

// Every key HackerAI writes when it creates a workspace. Anything else can
// encode a preservation hold or provider action and needs operator review.
const CUSTOMER_RECOVERY_METADATA_KEYS: readonly string[] = [
  "userID",
  "e2bCluster",
  "template",
  "sandboxVersion",
  "secure",
  "workspaceCreationToken",
];
export const hasUnrecognizedWorkspaceMetadata = (
  metadata: Record<string, unknown> | undefined,
): boolean =>
  Object.keys(metadata ?? {}).some(
    (key) => !CUSTOMER_RECOVERY_METADATA_KEYS.includes(key),
  );

export async function recoverE2BDiskOnly(
  auth: DiskRecoveryAuthorization,
  customer?: { consentKey: string; assertIdle: () => Promise<void> },
): Promise<Record<string, unknown>> {
  // Enforce authorization even if a future caller bypasses the CLI.
  validateDiskRecoveryAuthorization(auth);
  const existingResult = await readE2BDiskRecoveryResult(
    auth.userId,
    auth.idempotencyKey,
  );
  if (
    existingResult &&
    typeof existingResult === "object" &&
    (existingResult as { token?: string }).token === auth.idempotencyKey
  ) {
    if (
      !["verified_paused", "verified_ready"].includes(
        (existingResult as { status?: string }).status ?? "",
      ) ||
      (existingResult as { sandboxId?: string }).sandboxId !== auth.sandboxId ||
      (existingResult as { region?: string }).region !== auth.region
    )
      throw new DiskRecoveryError(
        "idempotency",
        "Stored result does not match the authorized sandbox",
      );
    return existingResult as Record<string, unknown>;
  }
  const state = await readCloudWorkspaceState(auth.userId);
  if (state?.phase === "recovery")
    throw new DiskRecoveryError(
      "fenced",
      "Recovery is already fenced; inspect provider state before any continuation",
    );
  const cluster = getE2BClusterRouting(auth.region).createCluster;
  const fingerprintKey =
    auth.region === "eu-central-1"
      ? process.env.E2B_EU_API_KEY!
      : process.env.E2B_API_KEY!;
  // Recovery mutations must each be issued once. The SDK otherwise retries
  // transport failures, whose provider-side outcome can be unknown.
  const connectionOptions = { ...cluster.connectionOptions, retries: 0 };
  const getInfo = () =>
    Sandbox.getInfo(auth.sandboxId, {
      ...connectionOptions,
      // Read-only verification can retry within the SDK's request deadline.
      retries: 3,
      requestTimeoutMs: VERIFICATION_TIMEOUT_MS,
    });
  const assertTarget = async () => {
    const info = await getInfo();
    assertIdentity(info, auth);
    assertTemplateSnapshotSupport(info.envdVersion);
    if (
      customer &&
      (typeof info.lifecycle?.autoResume !== "boolean" ||
        info.lifecycle?.onTimeout !== "pause")
    )
      throw new DiskRecoveryError(
        "traffic",
        "Workspace lifecycle is unverified",
      );
    if (customer && hasUnrecognizedWorkspaceMetadata(info.metadata))
      throw new DiskRecoveryError(
        "preservation",
        "Workspace requires operator review",
      );
    return info;
  };
  const originalInfo = await assertTarget();
  const before = await readE2BRuntimeDiagnostics(
    originalInfo,
    connectionOptions,
  );
  if (customer) await customer.assertIdle();
  const claim = await claimE2BDiskRecovery({
    userId: auth.userId,
    sandboxId: auth.sandboxId,
    region: auth.region,
    token: auth.idempotencyKey,
    operatorId: auth.operatorId,
    ...(customer && {
      customerConsent: { key: customer.consentKey, token: auth.idempotencyKey },
    }),
  });
  let stage = "identity";
  let inventoryStep: DiskRecoveryInventoryStep = "probe_write";
  const startedAt = Date.now();
  let runtimeAfter: Awaited<
    ReturnType<typeof readE2BRuntimeDiagnostics>
  > | null = null;
  let rebootRequested = false;
  try {
    // Recheck after fencing. E2B arbitrates a later inbound race: an in-flight
    // restore refuses reboot; an already-running sandbox is returned unchanged.
    // Never pause a newly running sandbox here merely to force a reboot.
    await assertTarget();
    if (customer) await customer.assertIdle();
    stage = "reboot";
    const connectStartedAt = Date.now();
    // Persist the irreversible boundary before sending the provider request.
    // An uncertain marker write remains fenced even if no request was sent.
    await claim.update({ step: "reboot_requested" });
    rebootRequested = true;
    const sandbox = await Sandbox.connect(auth.sandboxId, {
      ...connectionOptions,
      onResume: "reboot",
      requestTimeoutMs: REBOOT_REQUEST_TIMEOUT_MS,
      timeoutMs: 30 * 60 * 1000,
    });
    if (sandbox.sandboxId !== auth.sandboxId)
      throw new DiskRecoveryError(
        stage,
        "Provider returned a different sandbox",
      );
    const connectDurationMs = Date.now() - connectStartedAt;
    const readyInfo = await getInfo();
    assertIdentity(readyInfo, auth, "running");
    await claim.update({ step: "reboot_connected" });
    stage = "inventory";
    const probePath = `/home/user/.hackerai-recovery-${auth.idempotencyKey}`;
    const probe = hmac(fingerprintKey, auth.idempotencyKey);
    // The random path is exclusive to this attempt. Test only our own bytes,
    // for operator recovery as well as customer-confirmed recovery.
    await sandbox.files.write(probePath, probe, {
      requestTimeoutMs: VERIFICATION_TIMEOUT_MS,
    });
    inventoryStep = "probe_read";
    if (
      (await sandbox.files.read(probePath, {
        requestTimeoutMs: VERIFICATION_TIMEOUT_MS,
      })) !== probe
    ) {
      inventoryStep = "probe_mismatch";
      throw new DiskRecoveryError(
        "file_access",
        "Recovery probe readback failed",
      );
    }
    const observed = await observeWorkspace(sandbox, fingerprintKey, (step) => {
      inventoryStep = step;
    });
    inventoryStep = "runtime_diagnostics";
    runtimeAfter = await readE2BRuntimeDiagnostics(
      readyInfo,
      connectionOptions,
      sandbox,
    );
    inventoryStep = "claim_record";
    await claim.update({ step: "inventory_observed", ...observed });
    stage = "backup";
    // This backs up recovered state, not the pre-reboot memory. Original RAM
    // cannot be restored into the running sandbox; the next pause (including
    // onTimeout=pause) replaces the stored state. A fence does not stop that.
    const backup = await sandbox.createSnapshot({
      retries: 0,
      requestTimeoutMs: REBOOT_REQUEST_TIMEOUT_MS,
    });
    if (!backup.snapshotId)
      throw new DiskRecoveryError(
        "backup",
        "Provider did not return a backup receipt",
      );
    const backups = Sandbox.listSnapshots({
      ...connectionOptions,
      retries: 3,
      sandboxId: auth.sandboxId,
      requestTimeoutMs: VERIFICATION_TIMEOUT_MS,
    });
    let found = false;
    let pages = 0;
    do {
      if (++pages > 10)
        throw new DiskRecoveryError(
          "backup",
          "Backup inventory exceeds safe bound",
        );
      found = (await backups.nextItems()).some(
        (item) => item.snapshotId === backup.snapshotId,
      );
    } while (!found && backups.hasNext);
    if (!found)
      throw new DiskRecoveryError(
        "backup",
        "Backup could not be independently verified",
      );
    await claim.update({
      step: "backup_created",
      backupSnapshotId: backup.snapshotId,
    });
    stage = "pause";
    if (
      !(await sandbox.pause({
        retries: 0,
        requestTimeoutMs: REBOOT_REQUEST_TIMEOUT_MS,
      }))
    )
      throw new DiskRecoveryError(
        stage,
        "Provider did not confirm a new snapshot",
      );
    await assertTarget();
    await claim.update({ step: "recovered_state_paused" });
    stage = "normal_resume";
    const resumed = await Sandbox.connect(auth.sandboxId, {
      ...connectionOptions,
      requestTimeoutMs: REBOOT_REQUEST_TIMEOUT_MS,
      timeoutMs: 30 * 60 * 1000,
    });
    if (resumed.sandboxId !== auth.sandboxId)
      throw new DiskRecoveryError(
        "normal_resume",
        "Provider returned a different sandbox",
      );
    assertIdentity(await getInfo(), auth, "running");
    if (
      (await resumed.files.read(probePath, {
        requestTimeoutMs: VERIFICATION_TIMEOUT_MS,
      })) !== probe
    )
      throw new DiskRecoveryError(
        "file_persistence",
        "Recovery probe did not persist across normal resume",
      );
    const after = await observeWorkspace(resumed, fingerprintKey);
    if (after.metadataHmacSha256 !== observed.metadataHmacSha256)
      throw new DiskRecoveryError(
        stage,
        "Top-level file metadata changed after normal resume",
      );
    await claim.update({ step: "normal_resume_verified" });
    await resumed.files.remove(probePath, {
      requestTimeoutMs: VERIFICATION_TIMEOUT_MS,
    });
    stage = "final_pause";
    if (
      !(await resumed.pause({
        retries: 0,
        requestTimeoutMs: REBOOT_REQUEST_TIMEOUT_MS,
      }))
    )
      throw new DiskRecoveryError(
        stage,
        "Provider did not confirm a final snapshot",
      );
    await assertTarget();
    await claim.update({ step: "final_state_paused" });
    if (customer) {
      // Restore access ourselves. No chat action or prior process is replayed.
      // A concurrent auto-resume may return the running sandbox; readiness and
      // exact identity still must pass. A conflict/timeout never retries reboot.
      stage = "reconnect";
      await claim.update({ step: "reconnecting" });
      const ready = await Sandbox.connect(auth.sandboxId, {
        ...connectionOptions,
        requestTimeoutMs: REBOOT_REQUEST_TIMEOUT_MS,
        timeoutMs: 30 * 60 * 1000,
      });
      if (ready.sandboxId !== auth.sandboxId)
        throw new DiskRecoveryError(
          stage,
          "Provider returned a different sandbox",
        );
      const readyInfo = await getInfo();
      assertIdentity(readyInfo, auth, "running");
      await observeWorkspace(ready, fingerprintKey);
    }
    const result = {
      token: auth.idempotencyKey,
      status: customer ? "verified_ready" : "verified_paused",
      sandboxId: auth.sandboxId,
      region: auth.region,
      entryCount: observed.count,
      metadataHmacSha256: observed.metadataHmacSha256,
      backupSnapshotId: backup.snapshotId,
      completedAt: new Date().toISOString(),
      diagnostics: {
        before,
        after: runtimeAfter,
        connectDurationMs,
        durationMs: Date.now() - startedAt,
      },
    };
    stage = "release";
    await claim.finish(JSON.stringify(result));
    return result;
  } catch (error) {
    if (
      customer &&
      !rebootRequested &&
      (await claim.cancelBeforeReboot().catch(() => false))
    ) {
      throw new DiskRecoveryError(
        stage,
        "Recovery stopped before reboot; fresh approval is required",
        {
          originalMemoryPreservation: "not_changed_by_this_attempt",
        },
      );
    }
    if (customer)
      await claim.update({ step: "support_required" }).catch(() => {});
    // This fence intentionally has no TTL. A timed-out SDK call can still
    // finish provider-side, and automatic retries could discard more state.
    let fence: "retained" | "unknown" = "unknown";
    try {
      const completed = await readE2BDiskRecoveryResult(auth.userId);
      if (
        stage === "release" &&
        completed &&
        typeof completed === "object" &&
        (completed as { token?: string }).token === auth.idempotencyKey &&
        ["verified_paused", "verified_ready"].includes(
          (completed as { status?: string }).status ?? "",
        ) &&
        (completed as { sandboxId?: string }).sandboxId === auth.sandboxId &&
        (completed as { region?: string }).region === auth.region
      )
        return completed as Record<string, unknown>;
      const current = await readCloudWorkspaceState(auth.userId);
      if (
        current?.phase === "recovery" &&
        current.token === auth.idempotencyKey
      )
        fence = "retained";
    } catch {
      // A failed readback must never be described as a confirmed fence.
    }
    throw new DiskRecoveryError(
      stage,
      fence === "retained"
        ? "Recovery stopped; durable fence retained. Inspect the exact sandbox before manual continuation"
        : "Recovery stopped; fence status uncertain. Inspect Redis and the exact sandbox before any continuation",
      {
        fence,
        diagnostics: {
          before,
          after: runtimeAfter,
          durationMs: Date.now() - startedAt,
        },
        // A retained application fence cannot freeze provider lifecycle or
        // establish that an uncertain reboot left the original snapshot intact.
        originalMemoryPreservation: rebootRequested
          ? "not_guaranteed"
          : "not_changed_by_this_attempt",
        providerStatus:
          error && typeof error === "object" && "statusCode" in error
            ? (error as { statusCode: unknown }).statusCode
            : undefined,
        reason: error instanceof Error ? error.name : "unknown",
        // Customer analytics only: the operator command prints every detail.
        ...(customer && stage === "inventory" && { inventoryStep }),
      },
    );
  }
}
