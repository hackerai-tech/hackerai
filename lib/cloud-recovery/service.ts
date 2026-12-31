import { isRecoverableE2BSandboxVersion } from "@/lib/ai/tools/utils/e2b-sandbox-version";
import { reconcileCompletedRecovery } from "./completed";
import { createHmac } from "node:crypto";
import {
  Sandbox,
  SandboxError,
  RateLimitError,
  ServiceBusyError,
} from "@e2b/code-interpreter";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import { z } from "zod";
import {
  getActiveTriggerRunsForUser,
  getCurrentAgentEntitlementContext,
} from "@/lib/db/actions";
import { listActiveSubagentsForUser } from "@/lib/db/subagents";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import { getE2BClusterRouting } from "@/lib/ai/tools/utils/e2b-cluster";
import {
  readCloudWorkspaceState,
  activityKeyFor,
  readE2BDiskRecoveryResult,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import {
  recoverE2BDiskOnly,
  DiskRecoveryError,
  hasUnrecognizedWorkspaceMetadata,
  validateDiskRecoveryAuthorization,
  type DiskRecoveryAuthorization,
  type DiskRecoveryInventoryStep,
} from "@/lib/ai/tools/utils/e2b-disk-recovery";
import {
  RECOVERY_FLAG,
  claimRecoveryViewEvent,
  consentKey,
  guestUnresponsiveRecoveryEnabled,
  readConsent,
  readFailures,
  recoveryRedis,
  offerConsent,
  decideConsent,
  failConsent,
  renewConsent,
  retryPreflightConsent,
  type RecoveryConsent,
  type ResumeFailureReason,
  type ResumeFailures,
} from "./store";

const manifestSchema = z
  .object({
    environment: z.enum(["preview", "production"]),
    e2bAccount: z.string().min(1),
    e2bProject: z.string().min(1),
    expectedApiKeyHmacSha256: z.string().regex(/^[a-f0-9]{64}$/),
    expectedRedisHost: z.string().min(1),
    expectedConvexUrl: z.url(),
    // Pin regional endpoint and PostHog project selection independently on web and worker.
    expectedDomain: z.string().min(1),
    expectedPostHogKeyHmacSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type RecoveryView = {
  status:
    | "hidden"
    | "waiting"
    | "support"
    | "offered"
    | "declined"
    | "recovering"
    | "recovered";
  token?: string;
  step?: string;
  reference?: string;
  // Closed label on an offer, so its exposure can be attributed to a rollout.
  failureReason?: ResumeFailureReason;
};
export class RecoveryUnavailable extends Error {}
class RecoveryBusy extends RecoveryUnavailable {}
// Closed explanations for a status read. They feed analytics only and are
// never returned to the browser.
type RecoveryViewReason =
  | "insufficient_failures"
  | "uncertain_outcome"
  | "refusal_rollout_disabled"
  | "ineligible"
  | "consent_conflict"
  | "rollout_disabled"
  | "recovery_failed"
  | "recovery_stalled"
  | "target_changed"
  | "failure_after_recovery";
type ResolvedRecoveryView = RecoveryView & {
  reason?: RecoveryViewReason;
  eligibilityStage?: RecoveryStage;
  providerIdentityCheck?: ProviderIdentityCheck;
};
function eligibilityFailureStatus(error: unknown): "waiting" | "support" {
  // Only retry status reads. Consent and recovery mutations still fail closed.
  // The SDK's REST request deadline rejects with a DOM TimeoutError.
  const temporaryReadFailure =
    (error instanceof DOMException && error.name === "TimeoutError") ||
    (error instanceof TypeError && error.message === "fetch failed") ||
    error instanceof RateLimitError ||
    error instanceof ServiceBusyError ||
    (error instanceof SandboxError &&
      [500, 502, 504, 529].includes(error.statusCode ?? 0));
  return error instanceof RecoveryBusy || temporaryReadFailure
    ? "waiting"
    : "support";
}
function targetAuthorization(userId: string, consent: RecoveryConsent) {
  const all = z
    .partialRecord(
      z.enum(["us-east-1", "us-west-2", "eu-central-1"]),
      manifestSchema,
    )
    .parse(JSON.parse(process.env.CLOUD_DISK_RECOVERY_TARGETS ?? "{}"));
  const config = all[consent.target.region];
  if (!config) throw new RecoveryUnavailable();
  const cluster = getE2BClusterRouting(consent.target.region).createCluster;
  const key =
    consent.target.region === "eu-central-1"
      ? process.env.E2B_EU_API_KEY
      : process.env.E2B_API_KEY;
  if (
    !key ||
    process.env.E2B_API_URL ||
    process.env.E2B_SANDBOX_URL ||
    process.env.E2B_DEBUG?.toLowerCase() === "true" ||
    (process.env.E2B_DOMAIN &&
      process.env.E2B_DOMAIN !== config.expectedDomain) ||
    (cluster.connectionOptions?.domain ?? "e2b.app") !==
      config.expectedDomain ||
    !process.env.NEXT_PUBLIC_POSTHOG_KEY ||
    createHmac("sha256", key)
      .update(process.env.NEXT_PUBLIC_POSTHOG_KEY)
      .digest("hex") !== config.expectedPostHogKeyHmacSha256 ||
    consent.target.template !== cluster.template ||
    !isRecoverableE2BSandboxVersion(consent.target.sandboxVersion)
  )
    throw new RecoveryUnavailable();
  return validateDiskRecoveryAuthorization({
    ...config,
    version: 1,
    userId,
    sandboxId: consent.target.sandboxId,
    region: consent.target.region,
    expectedTemplate: consent.target.template,
    expectedSandboxVersion: consent.target.sandboxVersion,
    operatorId: `customer:${userId}`,
    idempotencyKey: consent.token,
    intent: "I accept loss of running processes and unflushed writes",
    trafficQuiesced: true,
  });
}
async function enabled(userId: string) {
  if (!process.env.CLOUD_DISK_RECOVERY_TARGETS) return false;
  return (
    (await getPostHogBooleanFlagDecisionForUser(
      RECOVERY_FLAG,
      userId,
      undefined,
      { sendFeatureFlagEvents: false },
    )) === true
  );
}
export async function assertNoActiveWork(userId: string) {
  const [parents, children] = await Promise.all([
    getActiveTriggerRunsForUser({ userId }),
    listActiveSubagentsForUser(userId),
  ]);
  if (
    parents.hasMore ||
    parents.runs.length ||
    children.hasMore ||
    children.runs.length
  )
    throw new RecoveryBusy();
}
/**
 * Whether recorded failures can justify an offer. E2B's guest-agent refusal is
 * permanent for that snapshot, so one is enough inside its rollout. Any other
 * failure can be transient and needs a second distinct acquisition.
 */
async function failureEvidence(
  userId: string,
  failures: ResumeFailures,
): Promise<
  | "recoverable"
  | Extract<
      RecoveryViewReason,
      "insufficient_failures" | "uncertain_outcome" | "refusal_rollout_disabled"
    >
> {
  const refused =
    failures.reason === "guest_agent_unresponsive" && !failures.uncertain;
  const refusalEnabled =
    refused && (await guestUnresponsiveRecoveryEnabled(userId));
  if (failures.attempts.length < (refusalEnabled ? 1 : 2))
    return "insufficient_failures";
  // With its rollout disabled a refusal counts like any other failure: one is
  // an ordinary retry, and repeated ones are support-only as the 409 always was.
  if (refused && !refusalEnabled) return "refusal_rollout_disabled";
  if (failures.uncertain && failures.timeoutOnly !== true)
    return "uncertain_outcome";
  return "recoverable";
}
function sameTarget(a: ResumeFailures, b: ResumeFailures) {
  return (
    a.sandboxId === b.sandboxId &&
    a.region === b.region &&
    a.template === b.template &&
    a.sandboxVersion === b.sandboxVersion
  );
}
/**
 * The reason of the evidence that currently permits an offer. A consent keeps
 * the failures it was issued for, and a later refusal of the same workspace
 * replaces them as the evidence eligibility checks.
 */
function currentFailureReason(
  consent: RecoveryConsent | null,
  failures: ResumeFailures | null,
) {
  const evidence =
    failures && (!consent || sameTarget(failures, consent.target))
      ? failures
      : consent?.target;
  return evidence?.reason;
}
type RecoveryStage =
  | "dispatch"
  | "consent_age"
  | "manifest"
  | "failure_evidence"
  | "idle_window"
  | "workspace_state"
  | "activity"
  | "active_runs"
  | "provider_identity"
  | "provider_inventory"
  | "entitlement"
  | "suspension"
  | "disk_recovery";
// The first check that refused within the provider_identity stage.
type ProviderIdentityCheck =
  | "routing"
  | "lookup"
  | "sandbox_id"
  | "paused_state"
  | "owner"
  | "cluster"
  | "template"
  | "version"
  | "lifecycle"
  | "metadata";
const diskRecoveryStages = new Set([
  "capability",
  "idempotency",
  "fenced",
  "traffic",
  "preservation",
  "authorization",
  "identity",
  "readiness",
  "reboot",
  "inventory",
  "backup",
  "pause",
  "normal_resume",
  "final_pause",
  "reconnect",
  "release",
]);
const diskRecoveryInventorySteps: ReadonlySet<unknown> =
  new Set<DiskRecoveryInventoryStep>([
    "probe_write",
    "probe_read",
    "probe_mismatch",
    "readiness",
    "listing",
    "inventory_bound",
    "metadata",
    "runtime_diagnostics",
    "claim_record",
  ]);

async function assertEligible(
  userId: string,
  consent: RecoveryConsent,
  reportStage: (
    stage: RecoveryStage,
    identityCheck?: ProviderIdentityCheck,
  ) => void = () => {},
): Promise<DiskRecoveryAuthorization> {
  reportStage("manifest");
  const auth = targetAuthorization(userId, consent);
  reportStage("failure_evidence");
  const failures = await readFailures(userId);
  if (
    !failures ||
    !sameTarget(failures, consent.target) ||
    (await failureEvidence(userId, failures)) !== "recoverable" ||
    Date.now() - failures.lastFailedAt > 86400000
  )
    throw new RecoveryUnavailable();
  // A connection deadline is not evidence that the provider stopped. Drain the
  // full idle window and then independently inspect paused identity. The single
  // reboot request must be refused by E2B if a conflicting start is in flight.
  reportStage("idle_window");
  if (failures.uncertain && Date.now() - failures.lastFailedAt < 15 * 60000)
    throw new RecoveryBusy();
  reportStage("workspace_state");
  const workspace = await readCloudWorkspaceState(userId);
  if (
    workspace &&
    (workspace.phase !== "e2b" ||
      workspace.destinationId !== auth.sandboxId ||
      workspace.region !== auth.region ||
      workspace.recoveryPending !== undefined ||
      Object.keys(workspace).some(
        (key) =>
          ![
            "version",
            "phase",
            "token",
            "sourceId",
            "destinationId",
            "region",
            "origin",
          ].includes(key),
      ))
  )
    throw new RecoveryUnavailable();
  reportStage("activity");
  if (await recoveryRedis().exists(activityKeyFor(userId)))
    throw new RecoveryBusy();
  reportStage("active_runs");
  await assertNoActiveWork(userId);
  reportStage("provider_identity", "routing");
  const cluster = getE2BClusterRouting(auth.region).createCluster;
  reportStage("provider_identity", "lookup");
  const info = await Sandbox.getInfo(auth.sandboxId, {
    ...cluster.connectionOptions,
    requestTimeoutMs: 10000,
  });
  const refuseIdentity = (check: ProviderIdentityCheck): never => {
    reportStage("provider_identity", check);
    throw new RecoveryUnavailable();
  };
  if (info.sandboxId !== auth.sandboxId) refuseIdentity("sandbox_id");
  if (info.state !== "paused") refuseIdentity("paused_state");
  if (info.metadata?.userID !== userId) refuseIdentity("owner");
  if (info.metadata?.e2bCluster !== cluster.cluster) refuseIdentity("cluster");
  if (info.metadata?.template !== auth.expectedTemplate)
    refuseIdentity("template");
  if (info.metadata?.sandboxVersion !== auth.expectedSandboxVersion)
    refuseIdentity("version");
  if (
    typeof info.lifecycle?.autoResume !== "boolean" ||
    info.lifecycle?.onTimeout !== "pause"
  )
    refuseIdentity("lifecycle");
  if (hasUnrecognizedWorkspaceMetadata(info.metadata))
    refuseIdentity("metadata");
  reportStage("provider_inventory");
  // An exact pin distinguishes the target from retained copies. Inventory reads
  // never connect, pause, delete or otherwise modify any of those other disks.
  const list = Sandbox.list({
    ...cluster.connectionOptions,
    requestTimeoutMs: 10000,
    query: { metadata: { userID: userId }, state: ["running", "paused"] },
  });
  const items: Awaited<ReturnType<typeof list.nextItems>> = [];
  let pages = 0;
  do {
    if (++pages > 10) throw new RecoveryUnavailable();
    items.push(...(await list.nextItems()));
  } while (list.hasNext);
  if (
    items.filter((item) => item.sandboxId === auth.sandboxId).length !== 1 ||
    (!workspace && items.length !== 1) ||
    items.some(
      (item) =>
        item.metadata?.userID !== userId ||
        item.metadata?.e2bCluster !== cluster.cluster ||
        item.metadata?.template !== auth.expectedTemplate,
    )
  )
    throw new RecoveryUnavailable();
  if (items.some((item) => item.state !== "paused")) throw new RecoveryBusy();
  return auth;
}
/** Runs every eligibility check and names the stage that refused, if any. */
async function eligibilityRefusal(
  userId: string,
  consent: RecoveryConsent,
): Promise<ResolvedRecoveryView | null> {
  let eligibilityStage: RecoveryStage = "manifest";
  let providerIdentityCheck: ProviderIdentityCheck | undefined;
  try {
    await assertEligible(userId, consent, (stage, identityCheck) => {
      eligibilityStage = stage;
      providerIdentityCheck = identityCheck;
    });
    return null;
  } catch (error) {
    return {
      status: eligibilityFailureStatus(error),
      reason: "ineligible",
      eligibilityStage,
      providerIdentityCheck,
    };
  }
}
/**
 * The worker refuses a Free organization before reboot, so renewing approval
 * for one only repeats that failure. Missing or unresolved entitlement is
 * refused the same way.
 */
async function entitlementRefusal(
  userId: string,
  organizationId: string | undefined,
): Promise<ResolvedRecoveryView | null> {
  try {
    if (
      organizationId &&
      (await getCurrentAgentEntitlementContext({ userId, organizationId }))
        .subscription !== "free"
    )
      return null;
  } catch {
    // An unresolved lookup is not evidence of a paid plan.
  }
  return {
    status: "support",
    reason: "ineligible",
    eligibilityStage: "entitlement",
  };
}
async function currentRecoveryView(
  userId: string,
  organizationId: string | undefined,
  reconciled = false,
): Promise<ResolvedRecoveryView> {
  if (!process.env.CLOUD_DISK_RECOVERY_TARGETS) return { status: "hidden" };
  const active = await enabled(userId);
  let consent = await readConsent(userId);
  if (!active && (!consent || ["offered", "declined"].includes(consent.status)))
    return { status: "hidden" };
  if (consent) {
    const workspace = await readCloudWorkspaceState(userId);
    const result = (await readE2BDiskRecoveryResult(userId)) as {
      token?: string;
      status?: string;
      sandboxId?: string;
      region?: string;
      completedAt?: string;
    } | null;
    if (
      result?.token === consent.token &&
      result.status === "verified_ready" &&
      result.sandboxId === consent.target.sandboxId &&
      result.region === consent.target.region &&
      workspace?.phase === "e2b" &&
      workspace.destinationId === consent.target.sandboxId &&
      workspace.region === consent.target.region &&
      workspace.recoveryPending === undefined
    ) {
      const failures = await readFailures(userId);
      const completedAt = Date.parse(result.completedAt ?? "");
      if (
        active &&
        !reconciled &&
        failures &&
        failures.lastFailedAt > completedAt
      ) {
        // New incidents need fresh eligibility and fresh owner confirmation.
        if (await reconcileCompletedRecovery(userId))
          return currentRecoveryView(userId, organizationId, true);
        if (await recoveryRedis().exists(activityKeyFor(userId)))
          return { status: "waiting" };
      }
      return Number.isFinite(completedAt) &&
        (!failures || failures.lastFailedAt <= completedAt)
        ? { status: "recovered" }
        : { status: "support", reason: "failure_after_recovery" };
    }
    // Turning off a rollout prevents new action, but must not hide an incident
    // that already consumed consent or strand the customer without support.
    if (!active) return { status: "support", reason: "rollout_disabled" };
    if (
      !reconciled &&
      consent.status === "confirmed" &&
      Date.now() - (consent.confirmedAt ?? consent.issuedAt) > 10 * 60000
    ) {
      // A delayed worker cannot claim after this atomic revocation. If it won
      // first, the executing receipt is unchanged; no provider action is retried.
      await failConsent(userId, consent.token, Date.now() - 10 * 60000);
      return currentRecoveryView(userId, organizationId, true);
    }
    if (consent.status === "failed") {
      if (consent.failurePhase !== "before_reboot")
        return { status: "support", reason: "recovery_failed" };
      const failures = await readFailures(userId);
      // Expired incident evidence is not a permanent failed approval. Normal
      // acquisition can establish fresh failures; never manufacture timestamps.
      if (!failures) return { status: "hidden" };
      if (!sameTarget(failures, consent.target))
        return { status: "support", reason: "target_changed" };
      const refusal =
        (await eligibilityRefusal(userId, consent)) ??
        (await entitlementRefusal(userId, organizationId));
      if (refusal) return refusal;
      const renewed = await retryPreflightConsent(userId, consent, failures);
      return renewed
        ? { status: "offered", token: renewed.token }
        : { status: "waiting" };
    }
    if (
      workspace?.phase === "recovery" ||
      ["confirmed", "executing"].includes(consent.status)
    ) {
      const started =
        workspace?.phase === "recovery"
          ? Date.parse(workspace.startedAt)
          : (consent.confirmedAt ?? consent.issuedAt);
      // Interrupted/expired work remains fenced and is never retried by the UI.
      const stalled =
        (workspace?.phase === "recovery" &&
          workspace.step === "support_required") ||
        Date.now() - started > 25 * 60000;
      return {
        status: stalled ? "support" : "recovering",
        ...(stalled && { reason: "recovery_stalled" as const }),
        step: workspace?.phase === "recovery" ? workspace.step : "queued",
      };
    }
    const currentFailures = await readFailures(userId);
    if (!currentFailures) return { status: "hidden" };
    if (!sameTarget(currentFailures, consent.target)) {
      // Only an unconsumed warning may move to a new incident. Fresh consent
      // and every eligibility check still precede any provider action.
      const renewed = await renewConsent(userId, consent, currentFailures);
      if (!renewed) return { status: "waiting" };
      consent = renewed;
    }
    if (consent.status === "declined")
      return { status: "declined", token: consent.token };
    if (Date.now() - consent.issuedAt > 10 * 60000) {
      // A stale warning can be reviewed again; it never granted permission to act.
      const renewed = await renewConsent(userId, consent);
      if (!renewed) return { status: "waiting" };
      consent = renewed;
    }
    return (
      (await eligibilityRefusal(userId, consent)) ?? {
        status: "offered",
        token: consent.token,
      }
    );
  }
  const failures = await readFailures(userId);
  if (!failures) return { status: "hidden" };
  const evidence = await failureEvidence(userId, failures);
  if (evidence === "insufficient_failures")
    return { status: "hidden", reason: evidence };
  if (evidence !== "recoverable")
    return { status: "support", reason: evidence };
  const candidate: RecoveryConsent = {
    token: crypto.randomUUID(),
    target: failures,
    status: "offered",
    issuedAt: Date.now(),
  };
  const refusal = await eligibilityRefusal(userId, candidate);
  if (refusal) return refusal;
  const offered = await offerConsent(userId, failures);
  return offered.status === "offered"
    ? { status: "offered", token: offered.token }
    : { status: "support", reason: "consent_conflict" };
}
export async function recoveryView(
  userId: string,
  organizationId?: string,
): Promise<RecoveryView> {
  const { reason, eligibilityStage, providerIdentityCheck, ...view } =
    await currentRecoveryView(userId, organizationId);
  // A hidden view without recorded failures is the ordinary case: no reads.
  if (view.status === "hidden" && !reason) return view;
  let consent: RecoveryConsent | null = null;
  let failures: ResumeFailures | null = null;
  try {
    consent = await readConsent(userId);
    failures = await readFailures(userId);
  } catch (error) {
    // These reads only label the view. A hidden view needs neither, and a
    // consent already carries the reason it was issued for.
    if (view.status === "hidden") return view;
    if (!consent) throw error;
  }
  const failureReason = currentFailureReason(consent, failures);
  await reportRecoveryView(userId, {
    recovery_view_status: view.status === "hidden" ? "not_needed" : view.status,
    recovery_view_reason: reason,
    recovery_eligibility_stage: eligibilityStage,
    recovery_failure_reason: failureReason ?? "other",
    ...(providerIdentityCheck && {
      recovery_provider_identity_check: providerIdentityCheck,
    }),
  });
  if (view.status === "hidden") return view;
  const incident = consent?.token ?? failures?.attempts[0];
  return {
    ...view,
    ...(incident && { reference: `CR-${incident.slice(0, 8)}` }),
    ...(view.status === "offered" && failureReason && { failureReason }),
  };
}

/**
 * Counts customers by recovery state, for example those only support can help.
 * Closed labels only: no workspace, chat, token or provider text. Status is
 * polled, so an unchanged state is reported at most once a day. The caller
 * flushes: a status read emits fewer events than the batch threshold.
 */
async function reportRecoveryView(
  userId: string,
  fields: Record<string, string | undefined>,
) {
  try {
    if (!(await claimRecoveryViewEvent(userId, JSON.stringify(fields)))) return;
    phLogger.event("cloud_workspace_recovery_view_resolved", {
      userId,
      ...fields,
      cloud_workspace_recovery_view_event_version: 1,
    });
  } catch {
    /* Analytics must never change what the customer is shown. */
  }
}

export async function reopenRecovery(userId: string, token: string) {
  if (!(await enabled(userId))) throw new RecoveryUnavailable();
  const consent = await readConsent(userId);
  if (!consent || consent.token !== token || consent.status !== "declined")
    throw new RecoveryUnavailable();
  await renewConsent(userId, consent);
}

export async function confirmRecovery(
  userId: string,
  token: string,
  confirmed: boolean,
  organizationId?: string,
) {
  if (!(await enabled(userId))) throw new RecoveryUnavailable();
  const consent = await readConsent(userId);
  if (!consent || consent.token !== token) throw new RecoveryUnavailable();
  if (consent.status !== "offered") return null;
  if (Date.now() - consent.issuedAt > 10 * 60000)
    throw new RecoveryUnavailable();
  if (confirmed) {
    if (!organizationId) throw new RecoveryUnavailable();
    await assertEligible(userId, consent);
  }
  if (!(await decideConsent(userId, consent, confirmed, organizationId)))
    return null;
  return confirmed ? consent : null;
}
export async function executeCustomerRecovery(
  userId: string,
  token: string,
  region: ResumeFailures["region"],
) {
  const consent = await readConsent(userId);
  if (!consent || consent.token !== token || consent.status !== "confirmed")
    throw new RecoveryUnavailable();
  let stage: RecoveryStage = "dispatch";
  const failureReason = currentFailureReason(
    consent,
    await readFailures(userId).catch(() => null),
  );
  try {
    // Settle only this still-confirmed receipt. A duplicate worker must never
    // release an executing recovery's fence, even if the rollout was disabled.
    if (consent.target.region !== region || !(await enabled(userId)))
      throw new RecoveryUnavailable();
    stage = "consent_age";
    // A delayed dispatch is not permission to reboot hours after confirmation.
    if (Date.now() - (consent.confirmedAt ?? consent.issuedAt) > 10 * 60000)
      throw new RecoveryUnavailable();
    const auth = await assertEligible(userId, consent, (next) => {
      stage = next;
    });
    stage = "entitlement";
    // Bind billing authority to the authenticated session that granted consent.
    // Legacy receipts without that binding cannot authorize provider work.
    if (!consent.organizationId) throw new RecoveryUnavailable();
    const entitlement = await getCurrentAgentEntitlementContext({
      userId,
      organizationId: consent.organizationId,
    });
    if (entitlement.subscription === "free") throw new RecoveryUnavailable();
    stage = "suspension";
    await assertUserCanMakeCostIncurringRequest(userId);
    stage = "disk_recovery";
    await recoverE2BDiskOnly(auth, {
      consentKey: consentKey(userId),
      assertIdle: () => assertNoActiveWork(userId),
    });
    phLogger.event("cloud_workspace_customer_recovery_completed", {
      userId,
      outcome: "verified",
      recovery_failure_reason: failureReason ?? "other",
    });
  } catch (error) {
    await failConsent(userId, token).catch(() => {});
    phLogger.event("cloud_workspace_customer_recovery_completed", {
      userId,
      outcome: "support_required",
      recovery_failure_reason: failureReason ?? "other",
      recovery_stage: stage,
      recovery_reason:
        error instanceof RecoveryBusy
          ? "busy"
          : error instanceof RecoveryUnavailable
            ? "ineligible"
            : "operation_failed",
      ...(error instanceof DiskRecoveryError &&
      diskRecoveryStages.has(error.stage)
        ? { disk_recovery_stage: error.stage }
        : {}),
      ...(error instanceof DiskRecoveryError &&
      error.stage === "inventory" &&
      diskRecoveryInventorySteps.has(error.details?.inventoryStep)
        ? { disk_recovery_inventory_step: error.details?.inventoryStep }
        : {}),
    });
    // No provider error messages, snapshots, workspace ids or authorization in task output.
    throw new RecoveryUnavailable("Recovery requires support reconciliation");
  } finally {
    // The short-lived worker may exit with fewer events than the batch threshold.
    // Analytics delivery must never change the durable recovery outcome.
    await phLogger.flush().catch(() => {});
  }
  return { status: "verified" };
}
