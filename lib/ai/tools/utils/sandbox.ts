import {
  finishWorkspaceCreation,
  listWorkspaceInventory,
  startWorkspaceCreation,
} from "./cloud-workspace-identity";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import {
  CloudWorkspaceUnavailableError,
  readCloudWorkspaceState,
  type ProvisioningWorkspace,
  type RecoveredWorkspace,
} from "./cloud-workspace-guard";
import {
  recordResumeFailure,
  clearResumeFailures,
} from "@/lib/cloud-recovery/store";
import {
  observeQualifyingResumeFailureForBackupExperiment,
  observeResumeTimeoutForBackupExperiment,
} from "@/lib/cloud-backups/cleanup";
import { readNetworkSettings } from "@/lib/cloud-network/service";
import { DEFAULT_NETWORK_POLICY } from "@/lib/cloud-network/policy";
import {
  desiredE2BNetwork,
  ManagedEgressUnavailableError,
  managedEgressForCluster,
  resolveManagedEgress,
} from "@/lib/cloud-network/managed-egress";
import {
  CloudAcquisitionTimeoutError,
  CLOUD_RESUME_DEADLINE_MS,
  type ReportCloudAcquisitionStage,
} from "./cloud-acquisition-budget";
import { Sandbox } from "@e2b/code-interpreter";
import { resolveE2BTemplateBuild } from "./e2b-template-build";
import {
  CURRENT_E2B_SANDBOX_VERSION,
  isRecoverableE2BSandboxVersion,
  rememberE2BSandboxVersion,
} from "./e2b-sandbox-version";
import type { SandboxBootInfo, SandboxContext } from "@/types";
import {
  SandboxError,
  TimeoutError,
  classifyE2BError,
  getE2BConnectConflictMessageSignal,
  getE2BErrorKind,
  getUserFacingE2BErrorMessage,
  isE2BPermanentError,
  isE2BSandboxUnavailableError,
  unwrapE2BUnreachableError,
} from "./e2b-errors";
import { retryWithBackoff } from "./retry-with-backoff";
import { checkpointCloudErrorContext } from "./persistence-failure";
import { fingerprintE2BTarget } from "./e2b-target-fingerprint";
import {
  E2BRegionUnavailableError,
  getE2BClusterRouting,
  type E2BCluster,
  type E2BClusterConfig,
} from "./e2b-cluster";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import {
  BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
  markE2BSandboxLeaseFresh,
} from "./e2b-lease";
import { guardWorkspaceTempStorage } from "./e2b-temp-storage-guard";
import {
  observeConnectedSandboxHealthSnapshot,
  recordWorkspaceCreatedAt,
} from "@/lib/sandbox/cloud-health-telemetry";
import {
  connectAtWorkspaceSize,
  createAtWorkspaceSize,
  resolveCloudWorkspaceSize,
  trackWorkspaceSize,
} from "./cloud-workspace-sizing";
import { CLOUD_WORKSPACE_MEMORY_RESTORE_REFUSED_MESSAGE } from "./cloud-unavailability-message";
export {
  BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
  E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
  E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS,
  E2B_SANDBOX_LEASE_REQUEST_TIMEOUT_MS,
  markE2BSandboxLeaseFresh,
  refreshE2BSandboxLease,
  refreshE2BSandboxLeaseBestEffort,
  releaseE2BSandboxIdleLeaseBestEffort,
  startE2BSandboxLeaseHeartbeat,
  withE2BSandboxLeaseHeartbeat,
} from "./e2b-lease";

type SandboxReadyPath = SandboxBootInfo["path"];
type E2BAcquisitionPhase = "routing" | "discovery" | "connect" | "create";
type CloudErrorContext = ReturnType<typeof checkpointCloudErrorContext>;
/**
 * The create-path step last entered. A create label is the signal observed
 * when the SDK was invoked, never whether a request was sent or its outcome.
 */
export type CloudCreateStep =
  | "reservation_transition"
  | `${"create" | "size_fallback"}_invoked_signal_${"aborted" | "live"}`
  | "binding_finalize"
  | "binding_persisted";

const SAFE_E2B_CODES = new Set([
  "RATE_LIMIT",
  "TIMEOUT",
  "NOT_FOUND",
  "AUTHENTICATION_ERROR",
  "TEMPLATE_ERROR",
  "INVALID_ARGUMENT",
  "SANDBOX_ERROR",
  "NOT_ENOUGH_SPACE",
  "INTERNAL_SERVER_ERROR",
  "SERVICE_UNAVAILABLE",
  "GATEWAY_TIMEOUT",
  "RESOURCE_EXHAUSTED",
]);

export class E2BAcquisitionError extends Error {
  constructor(
    message: string,
    readonly diagnostics: {
      e2b_phase: E2BAcquisitionPhase;
      e2b_error_category: ReturnType<typeof classifyE2BError>;
      e2b_error_code?: string;
      e2b_http_status?: number;
      e2b_workspace_identity_diagnostic_version?: 1;
      e2b_workspace_identity_operation?: "get_info" | "validate";
      e2b_workspace_identity_error_kind?: ReturnType<typeof getE2BErrorKind>;
      e2b_workspace_identity_get_info_context_version?: 1;
      e2b_workspace_identity_get_info_error_kind?: CloudErrorContext["cloud_error_kind"];
      e2b_workspace_identity_get_info_reported_status?: CloudErrorContext["cloud_http_status"];
      e2b_workspace_identity_get_info_type_error_signal?: CloudErrorContext["cloud_type_error_signal"];
      e2b_workspace_identity_get_info_transport_code?: CloudErrorContext["cloud_transport_code"];
      e2b_workspace_identity_requested_target_fingerprint?: string | null;
      e2b_workspace_identity_requested_cluster?: E2BCluster | null;
      e2b_connect_conflict_message_signal_version?: 1;
      e2b_connect_conflict_message_signal?: ReturnType<
        typeof getE2BConnectConflictMessageSignal
      >;
      e2b_connect_error_context_version?: 1;
      e2b_connect_error_matches_sdk_rejection?: boolean;
      e2b_connect_error_kind?: CloudErrorContext["cloud_error_kind"];
      e2b_connect_reported_status?: CloudErrorContext["cloud_http_status"];
      e2b_connect_type_error_signal?: CloudErrorContext["cloud_type_error_signal"];
      e2b_connect_transport_code?: CloudErrorContext["cloud_transport_code"];
      /** Set when no resume was sent: see resumeTimeoutHoldActive. */
      cloud_resume_timeout_hold?: true;
    },
    /** Closed SDK class of the replaced provider error; drives retry policy. */
    readonly errorKind: ReturnType<typeof getE2BErrorKind> = "other_error",
  ) {
    super(message);
    this.name = "E2BAcquisitionError";
  }
}

const MAX_DISCOVERY_RETRIES = 3;
const MAX_CONNECT_RETRIES = 3;

/**
 * E2B's refusal to restore a hung guest agent repeats on every attempt, and
 * each retry sends another resume request. Decided from the error because the
 * workspace can pause after a lookup that still saw it running.
 */
const isPermanentConnectError = (error: unknown): boolean =>
  isE2BPermanentError(error) ||
  getE2BConnectConflictMessageSignal(error) === "guest_agent_unresponsive";

// Used to prefer a compatible workspace; version changes never authorize deletion.
const SANDBOX_VERSION = CURRENT_E2B_SANDBOX_VERSION;

/**
 * Ensures a sandbox connection is established and maintained
 * Reuses existing sandboxes when possible to maintain state and improve performance
 *
 * @param context - Sandbox context containing user ID and state management
 * @param options - Configuration options for sandbox connection
 * @returns Connected sandbox instance
 *
 * Flow:
 * 1. Returns existing sandbox if already initialized
 * 2. Lists existing sandboxes for the user
 * 3. Preserves old templates and versions, including paused user files
 * 4. If found: connect to existing sandbox (works for both running and paused states)
 * 5. If not found: creates a new sandbox with auto-pause enabled
 * 6. Auto-pause automatically pauses sandbox after the configured lease expires
 * 7. Returns active sandbox ready for use
 */
export const ensureSandboxConnection = async (
  context: SandboxContext,
  options: {
    signal?: AbortSignal;
    reportStage?: ReportCloudAcquisitionStage;
    /** Diagnostic only; a throwing callback cannot affect acquisition. */
    reportCreateStep?: (step: CloudCreateStep) => void;
    initialSandbox?: Sandbox | null;
    triggerRegion?: TriggerRunRegion;
    acquisitionId?: string;
    triggerRunId?: string;
    destinationId?: string;
    reservation?: ProvisioningWorkspace;
    resolveTemplateBuild?: typeof resolveE2BTemplateBuild;
    workspaceOrigin?: RecoveredWorkspace["origin"];
    /** A size lookup the caller already started; must never reject. */
    workspaceSize?: ReturnType<typeof resolveCloudWorkspaceSize>;
  } = {},
): Promise<{ sandbox: Sandbox }> => {
  const { userID, setSandbox, onBoot } = context;
  const { initialSandbox, triggerRegion = "us-east-1", signal } = options;
  signal?.throwIfAborted();
  await assertUserCanMakeCostIncurringRequest(userID);
  // The SDK aborts fetch with this shared deadline signal. Paused restores use
  // a longer SDK timeout as well; the total acquisition deadline remains authoritative.
  const requestOptions = { signal };

  // Return existing sandbox if already connected
  if (initialSandbox && !options.destinationId && !options.reservation) {
    return { sandbox: initialSandbox };
  }
  const startedAt = performance.now();
  // Resolved alongside the provider lookups; never rejects.
  const workspaceSize =
    options.workspaceSize ?? resolveCloudWorkspaceSize(userID);
  let phase: E2BAcquisitionPhase = "routing";
  let connectState: "running" | "paused" | null = null;
  let connectSelectionSource: "pinned" | "inventory" | null = null;
  let connectRequestTimeoutMs: number | null = null;
  let connectSandboxId: string | null = null;
  let connectCluster: E2BCluster | null = null;
  let identityOperation: "get_info" | "validate" | undefined;
  let identityRequestedCluster: E2BCluster | null = null;
  const createPath: SandboxReadyPath = "create_fresh";
  const reportBoot = (path: SandboxReadyPath, attempts: number): void => {
    onBoot?.({
      path,
      duration_ms: Math.round(performance.now() - startedAt),
      create_attempts: attempts,
    });
  };
  let failedTarget:
    { sandboxId: string; template: string; sandboxVersion: string } | undefined;
  // The same identity whatever state the lookup saw: a workspace can pause
  // between the lookup and the connect, and E2B then refuses the restore.
  let refusalTarget: typeof failedTarget;
  let connectGatewayTimeout: SandboxError | undefined;
  let connectRejection: unknown;
  // Diagnostic only: boxed so a thrown undefined differs from no rejection, and
  // cleared on SDK success so a later failure reusing that object cannot match.
  // The assertion keeps TypeScript from narrowing this closure-written latch.
  let unresolvedSdkConnectRejection = null as { error: unknown } | null;
  const connectSelectedSandbox = async (
    sandboxId: string,
    connectOptions: Parameters<typeof Sandbox.connect>[1],
  ) => {
    try {
      const sandbox = await Sandbox.connect(sandboxId, connectOptions);
      unresolvedSdkConnectRejection = null;
      return sandbox;
    } catch (error) {
      unresolvedSdkConnectRejection = { error };
      connectRejection = error;
      if (error instanceof SandboxError && error.statusCode === 504)
        connectGatewayTimeout = error;
      throw error;
    }
  };
  try {
    // An enrolled account's invalid regional config stops before any provider
    // call or reservation transition, never falling back to direct egress.
    const managedEgress = resolveManagedEgress(userID);
    options.reportStage?.("routing");
    const { discoveryClusters, createCluster } =
      getE2BClusterRouting(triggerRegion);
    if (options.destinationId) {
      // The workspace is pinned to one verified sandbox. Never let
      // discovery choose an older copy or create an empty replacement.
      phase = "connect";
      options.reportStage?.("workspace_identity");
      identityOperation = "get_info";
      identityRequestedCluster = createCluster.cluster;
      const info = await Sandbox.getInfo(options.destinationId, {
        ...createCluster.connectionOptions,
        ...requestOptions,
        requestTimeoutMs: 10_000,
      });
      identityOperation = "validate";
      if (
        info.sandboxId !== options.destinationId ||
        !["running", "paused"].includes(info.state) ||
        info.metadata?.userID !== userID ||
        info.metadata?.template !== createCluster.template ||
        (!options.workspaceOrigin &&
          !isRecoverableE2BSandboxVersion(info.metadata?.sandboxVersion)) ||
        (info.metadata?.e2bCluster !== createCluster.cluster &&
          !(
            createCluster.cluster === "us" &&
            info.metadata?.e2bCluster === undefined
          ))
      )
        throw new Error("Pinned E2B workspace identity mismatch");
      identityOperation = undefined;
      if (info.metadata?.template && info.metadata?.sandboxVersion) {
        refusalTarget = {
          sandboxId: info.sandboxId,
          template: info.metadata.template,
          sandboxVersion: info.metadata.sandboxVersion,
        };
        if (info.state === "paused") failedTarget = refusalTarget;
      }
      const resumingPausedWorkspace = info.state === "paused";
      connectSandboxId = options.destinationId;
      connectCluster = createCluster.cluster;
      connectState = resumingPausedWorkspace ? "paused" : "running";
      connectSelectionSource = "pinned";
      connectRequestTimeoutMs = resumingPausedWorkspace
        ? CLOUD_RESUME_DEADLINE_MS
        : null;
      options.reportStage?.("connect", { resumingPausedWorkspace });
      const { sandbox, sizing } = await connectAtWorkspaceSize({
        userId: userID,
        sandboxId: options.destinationId,
        paused: resumingPausedWorkspace,
        current: info,
        size: workspaceSize,
        connect: (onResume) =>
          retryWithBackoff(
            () =>
              connectSelectedSandbox(options.destinationId!, {
                ...createCluster.connectionOptions,
                ...requestOptions,
                ...(resumingPausedWorkspace
                  ? { requestTimeoutMs: CLOUD_RESUME_DEADLINE_MS, retries: 0 }
                  : {}),
                ...(onResume && { onResume }),
                timeoutMs: BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
              }),
            {
              signal,
              // A failed restore can have an uncertain provider-side outcome.
              // Do not issue another resume automatically within this acquisition.
              maxRetries: resumingPausedWorkspace ? 1 : MAX_CONNECT_RETRIES,
              isPermanentError: isPermanentConnectError,
              baseDelayMs: 400,
              jitterMs: 40,
            },
          ),
      });
      signal?.throwIfAborted();
      await clearResumeFailures(userID, sandbox.sandboxId).catch(() => {});
      signal?.throwIfAborted();
      rememberE2BSandboxVersion(sandbox, info.metadata?.sandboxVersion);
      markE2BSandboxLeaseFresh(sandbox);
      trackWorkspaceSize(userID, sandbox, sizing);
      void guardWorkspaceTempStorage(userID, sandbox);
      observeConnectedSandboxHealthSnapshot(sandbox);
      setSandbox(sandbox);
      reportBoot("reuse_existing", 0);
      return { sandbox };
    }
    phase = "discovery";
    options.reportStage?.("discovery");

    // Step 1: Look only in the cluster selected for this request. Crossing
    // clusters here would defeat the regional execution policy.
    type DiscoveredSandbox = {
      info: Awaited<
        ReturnType<ReturnType<typeof Sandbox.list>["nextItems"]>
      >[number];
      cluster: E2BClusterConfig;
    };
    const discoveredSandboxes: DiscoveredSandbox[] = [];
    for (const cluster of discoveryClusters) {
      const paginator = Sandbox.list({
        ...cluster.connectionOptions,
        ...requestOptions,
        query: {
          metadata: {
            userID,
          },
          state: ["running", "paused"],
        },
      });
      let pages = 0;
      do {
        if (++pages > 100) throw new Error("E2B inventory pagination limit");
        const listedSandboxes = await retryWithBackoff(
          () => paginator.nextItems(),
          {
            signal,
            maxRetries: MAX_DISCOVERY_RETRIES,
            baseDelayMs: 400,
            jitterMs: 40,
          },
        );
        discoveredSandboxes.push(
          ...listedSandboxes.map((info) => ({ info, cluster })),
        );
      } while (paginator.hasNext);
    }

    // Prefer a running, supported workspace without forcing v12 users to
    // switch workspaces just because a newer image is available.
    const existingSandbox =
      discoveredSandboxes.find(
        ({ info }) =>
          info.state === "running" &&
          isRecoverableE2BSandboxVersion(info.metadata?.sandboxVersion),
      ) ??
      discoveredSandboxes.find(({ info }) => info.state === "running") ??
      discoveredSandboxes.find(
        ({ info }) =>
          info.state === "paused" &&
          isRecoverableE2BSandboxVersion(info.metadata?.sandboxVersion),
      ) ??
      discoveredSandboxes[0];

    const existingSandboxInfo = existingSandbox?.info;
    const existingCluster = existingSandbox?.cluster;
    const hasVersionMismatch =
      existingSandboxInfo &&
      !isRecoverableE2BSandboxVersion(
        existingSandboxInfo.metadata?.sandboxVersion,
      );
    // An old version can still contain files. Reconnect without destructive
    // replacement.
    if (existingSandboxInfo?.sandboxId && existingCluster) {
      if (options.reservation) throw new CloudWorkspaceUnavailableError();
      if (hasVersionMismatch) {
        console.warn(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "warn",
            event: "e2b_sandbox_version_migration_deferred",
            service: "chat-handler",
            environment:
              process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
            request_id: process.env.VERCEL_REQUEST_ID ?? null,
            user_id: userID,
            sandbox_id: existingSandboxInfo.sandboxId,
            sandbox_state: existingSandboxInfo.state,
            current_version:
              existingSandboxInfo.metadata?.sandboxVersion ?? "missing",
            expected_version: SANDBOX_VERSION,
          }),
        );
      }

      if (
        existingSandboxInfo.metadata?.template === createCluster.template &&
        isRecoverableE2BSandboxVersion(
          existingSandboxInfo.metadata?.sandboxVersion,
        ) &&
        existingSandboxInfo.metadata?.e2bCluster === createCluster.cluster &&
        existingCluster.cluster === createCluster.cluster
      ) {
        refusalTarget = {
          sandboxId: existingSandboxInfo.sandboxId,
          template: existingSandboxInfo.metadata.template,
          sandboxVersion: existingSandboxInfo.metadata.sandboxVersion,
        };
        if (existingSandboxInfo.state === "paused")
          failedTarget = refusalTarget;
      }
      // Step 3: Try to reuse existing sandbox (works for both running and paused states)
      // With auto-pause, we don't need to manually pause before resuming
      // Sandbox.connect() handles both running and paused sandboxes automatically
      {
        phase = "connect";
        const resumingPausedWorkspace = existingSandboxInfo.state === "paused";
        connectSandboxId = existingSandboxInfo.sandboxId;
        connectCluster = existingCluster.cluster;
        connectState = resumingPausedWorkspace
          ? "paused"
          : existingSandboxInfo.state === "running"
            ? "running"
            : null;
        connectSelectionSource = "inventory";
        connectRequestTimeoutMs = resumingPausedWorkspace
          ? CLOUD_RESUME_DEADLINE_MS
          : null;
        options.reportStage?.("connect", { resumingPausedWorkspace });
        const { sandbox, sizing } = await connectAtWorkspaceSize({
          userId: userID,
          sandboxId: existingSandboxInfo.sandboxId,
          paused: resumingPausedWorkspace,
          current: existingSandboxInfo,
          size: workspaceSize,
          connect: (onResume) =>
            retryWithBackoff(
              () =>
                connectSelectedSandbox(existingSandboxInfo.sandboxId, {
                  ...existingCluster.connectionOptions,
                  ...requestOptions,
                  ...(resumingPausedWorkspace
                    ? { requestTimeoutMs: CLOUD_RESUME_DEADLINE_MS, retries: 0 }
                    : {}),
                  ...(onResume && { onResume }),
                  timeoutMs: BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
                }),
              {
                signal,
                maxRetries: resumingPausedWorkspace ? 1 : MAX_CONNECT_RETRIES,
                isPermanentError: isPermanentConnectError,
                baseDelayMs: 400,
                jitterMs: 40,
              },
            ),
        });
        signal?.throwIfAborted();
        await clearResumeFailures(userID, sandbox.sandboxId).catch(() => {});
        signal?.throwIfAborted();
        rememberE2BSandboxVersion(
          sandbox,
          existingSandboxInfo.metadata?.sandboxVersion,
        );
        markE2BSandboxLeaseFresh(sandbox);
        trackWorkspaceSize(userID, sandbox, sizing);
        // Existing workspaces may predate the image's disk-backed /tmp.
        void guardWorkspaceTempStorage(userID, sandbox);
        observeConnectedSandboxHealthSnapshot(sandbox);
        setSandbox(sandbox);
        reportBoot("reuse_existing", 0);
        return { sandbox };
      }
    }

    // Create only after a durable, exclusive first-workspace reservation.
    phase = "create";
    options.reportStage?.("create");
    const resolveBuild =
      options.resolveTemplateBuild ?? resolveE2BTemplateBuild;
    const [
      { template: createTemplate, version: createVersion },
      networkSettings,
      reservation,
    ] = await Promise.all([
      resolveBuild(createCluster.template, {
        ...createCluster.connectionOptions,
        ...requestOptions,
      }),
      readNetworkSettings(userID),
      options.reservation !== undefined
        ? Promise.resolve(options.reservation)
        : readCloudWorkspaceState(userID),
    ]);
    signal?.throwIfAborted();
    // Shares the reconciliation builder, with the proxy of the cluster that
    // will host the workspace. Managed egress was validated before routing.
    const network = desiredE2BNetwork(
      networkSettings?.policy ?? DEFAULT_NETWORK_POLICY,
      managedEgressForCluster(managedEgress, createCluster.cluster),
    );
    if (
      !reservation ||
      reservation.phase !== "provisioning" ||
      reservation.step !== "reserved" ||
      reservation.region !== triggerRegion
    )
      throw new CloudWorkspaceUnavailableError();
    // Recheck every configured cluster immediately before the exclusive create.
    // This also catches workspaces left by an older worker since routing ran.
    if ((await listWorkspaceInventory(userID, signal)).length)
      throw new CloudWorkspaceUnavailableError();
    signal?.throwIfAborted();
    const size = await workspaceSize;
    signal?.throwIfAborted();
    const reportCreateStep = (step: CloudCreateStep) => {
      try {
        options.reportCreateStep?.(step);
      } catch {
        /* Diagnostics cannot change the create path or its error. */
      }
    };
    reportCreateStep("reservation_transition");
    const creating = await startWorkspaceCreation(userID, reservation);
    let createInvocations = 0;
    // No automatic HTTP/application retry: a failed response can hide a successful
    // provider create. A future request reconciles this token from inventory.
    // Only a size refusal, which E2B returns before creating anything, is
    // repeated, at the template's own size.
    const { sandbox, sizing } = await createAtWorkspaceSize(
      size,
      (resources) => {
        reportCreateStep(
          `${createInvocations++ ? "size_fallback" : "create"}_invoked_signal_${signal?.aborted ? "aborted" : "live"}`,
        );
        return Sandbox.create(createTemplate, {
          network,
          ...createCluster.connectionOptions,
          ...requestOptions,
          retries: 0,
          timeoutMs: BASH_SANDBOX_AUTOPAUSE_TIMEOUT,
          lifecycle: { onTimeout: "pause", autoResume: true },
          secure: true,
          ...resources,
          metadata: {
            userID,
            template: createCluster.template,
            secure: "true",
            sandboxVersion: createVersion,
            e2bCluster: createCluster.cluster,
            workspaceCreationToken: creating.token,
          },
        });
      },
    );
    reportCreateStep("binding_finalize");
    // Persist before observing abort: late success still owns these files.
    await finishWorkspaceCreation(userID, creating, sandbox.sandboxId);
    reportCreateStep("binding_persisted");
    void recordWorkspaceCreatedAt(sandbox.sandboxId);
    signal?.throwIfAborted();
    rememberE2BSandboxVersion(sandbox, createVersion);
    markE2BSandboxLeaseFresh(sandbox);
    trackWorkspaceSize(userID, sandbox, sizing);
    observeConnectedSandboxHealthSnapshot(sandbox);
    setSandbox(sandbox);
    reportBoot(createPath, 1);
    return { sandbox };
  } catch (error) {
    // Resume failure evidence is ordered by when the provider failure was
    // observed; read it before the recording's rollout checks can delay it.
    const failureObservedAt = Date.now();
    // Snapshot before any await. Identity get_info/validate have their own
    // context; this covers the remaining connect phase (stage callbacks, SDK
    // connect and post-connect publication). The match is object identity with
    // the latest unresolved SDK rejection, not a provider state or cause.
    const connectErrorSnapshot =
      phase === "connect" && identityOperation === undefined
        ? {
            // Object.is also matches a rethrown NaN rejection.
            matchesSdkRejection:
              unresolvedSdkConnectRejection !== null &&
              Object.is(unresolvedSdkConnectRejection.error, error),
            context: checkpointCloudErrorContext(error),
          }
        : undefined;
    // Only the original connect rejection is eligible. The closed signal
    // describes its message text, not provider state or the customer's cause.
    const connectConflictSignal =
      phase === "connect" && error === connectRejection
        ? getE2BConnectConflictMessageSignal(error)
        : undefined;
    // E2B refuses to restore memory captured while the guest agent was hung.
    // The refusal starts nothing and repeats on every later memory restore, so
    // unlike other 409s it is a definite failure of this paused workspace.
    const memoryRestoreRefused =
      connectConflictSignal === "guest_agent_unresponsive";
    const recordedTarget =
      failedTarget ?? (memoryRestoreRefused ? refusalTarget : undefined);
    if (recordedTarget && options.acquisitionId && options.triggerRegion) {
      const status =
        error && typeof error === "object"
          ? ((error as { statusCode?: number; status?: number }).statusCode ??
            (error as { status?: number }).status)
          : undefined;
      const timeoutOnly =
        phase === "connect" &&
        (signal?.aborted
          ? signal.reason instanceof CloudAcquisitionTimeoutError &&
            signal.reason.acquisitionStage === "connect"
          : unwrapE2BUnreachableError(error) instanceof TimeoutError
            ? !isE2BSandboxUnavailableError(error)
            : connectGatewayTimeout !== undefined &&
              error === connectGatewayTimeout);
      const backupExperimentObservation = memoryRestoreRefused
        ? observeQualifyingResumeFailureForBackupExperiment({
            userId: userID,
            sandboxId: recordedTarget.sandboxId,
            region: options.triggerRegion,
            failureReason: "guest_agent_unresponsive",
            nowMs: failureObservedAt,
          })
        : timeoutOnly
          ? observeResumeTimeoutForBackupExperiment({
              userId: userID,
              sandboxId: recordedTarget.sandboxId,
              region: options.triggerRegion,
              acquisitionId: options.acquisitionId,
              nowMs: failureObservedAt,
            })
          : Promise.resolve();
      await Promise.all([
        backupExperimentObservation.catch(() => {}),
        recordResumeFailure({
          userId: userID,
          ...recordedTarget,
          region: options.triggerRegion,
          acquisitionId: options.acquisitionId,
          observedAt: failureObservedAt,
          // A canceled connect never reaches here as the refusal: the retry
          // helper replaces its rejection with the abort reason.
          ...(memoryRestoreRefused
            ? { reason: "guest_agent_unresponsive" as const, uncertain: false }
            : {
                uncertain:
                  signal?.aborted === true ||
                  !status ||
                  ![400, 422].includes(status),
              }),
          // E2B reports its own gateway timeout as SandboxError, not TimeoutError.
          // This is still uncertain: only the consent-gated customer path may
          // reconcile exact paused identity after the complete idle window.
          // Other provider failures and cancellation remain support-only.
          timeoutOnly,
        }).catch(() => {}),
      ]);
    }
    // The refusal arrived inside the deadline. Recording it must not turn it
    // into a timeout, which would cool down and send another restore request.
    if (!(
      memoryRestoreRefused &&
      signal?.reason instanceof CloudAcquisitionTimeoutError
    ))
      signal?.throwIfAborted();
    const candidate =
      error && typeof error === "object"
        ? (error as { code?: unknown; status?: unknown; statusCode?: unknown })
        : {};
    const status = candidate.status ?? candidate.statusCode;
    const diagnostics: E2BAcquisitionError["diagnostics"] = {
      e2b_phase: phase,
      e2b_error_category: classifyE2BError(error),
      ...(identityOperation && {
        e2b_workspace_identity_diagnostic_version: 1 as const,
        e2b_workspace_identity_operation: identityOperation,
        e2b_workspace_identity_error_kind: getE2BErrorKind(error),
        // This is the requested target before identity validation, never a
        // verified connection. Keep the existing connect fields unchanged.
        e2b_workspace_identity_requested_target_fingerprint:
          fingerprintE2BTarget(identityRequestedCluster, options.destinationId),
        e2b_workspace_identity_requested_cluster: identityRequestedCluster,
      }),
      ...(typeof candidate.code === "string" &&
      SAFE_E2B_CODES.has(candidate.code)
        ? { e2b_error_code: candidate.code }
        : {}),
      ...(typeof status === "number" &&
      Number.isInteger(status) &&
      status >= 400 &&
      status <= 599
        ? { e2b_http_status: status }
        : {}),
    };
    if (connectConflictSignal) {
      diagnostics.e2b_connect_conflict_message_signal_version = 1;
      diagnostics.e2b_connect_conflict_message_signal = connectConflictSignal;
    }
    if (
      diagnostics.e2b_workspace_identity_operation === "get_info" &&
      diagnostics.e2b_workspace_identity_error_kind === "other_error"
    ) {
      const context = checkpointCloudErrorContext(error);
      diagnostics.e2b_workspace_identity_get_info_context_version = 1;
      diagnostics.e2b_workspace_identity_get_info_error_kind =
        context.cloud_error_kind;
      // This is the error's reported statusCode, not a response observation.
      diagnostics.e2b_workspace_identity_get_info_reported_status =
        context.cloud_http_status;
      if (context.cloud_type_error_signal !== undefined) {
        diagnostics.e2b_workspace_identity_get_info_type_error_signal =
          context.cloud_type_error_signal;
        diagnostics.e2b_workspace_identity_get_info_transport_code =
          context.cloud_transport_code;
      }
    }
    if (connectErrorSnapshot) {
      const { context } = connectErrorSnapshot;
      diagnostics.e2b_connect_error_context_version = 1;
      diagnostics.e2b_connect_error_matches_sdk_rejection =
        connectErrorSnapshot.matchesSdkRejection;
      diagnostics.e2b_connect_error_kind = context.cloud_error_kind;
      // The error's reported statusCode, not an observed HTTP response.
      diagnostics.e2b_connect_reported_status = context.cloud_http_status;
      if (context.cloud_type_error_signal !== undefined) {
        diagnostics.e2b_connect_type_error_signal =
          context.cloud_type_error_signal;
        diagnostics.e2b_connect_transport_code = context.cloud_transport_code;
      }
    }
    const connectTargetFingerprint =
      phase === "connect"
        ? fingerprintE2BTarget(connectCluster, connectSandboxId)
        : null;
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "error",
        event: "e2b_sandbox_acquisition_failed",
        service: "agent-worker",
        environment:
          process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
        request_id: process.env.VERCEL_REQUEST_ID ?? null,
        acquisition_id: options.acquisitionId ?? null,
        trigger_run_id: options.triggerRunId ?? null,
        user_id: userID,
        ...diagnostics,
        e2b_connect_state: phase === "connect" ? connectState : null,
        e2b_connect_selection_source:
          phase === "connect" ? connectSelectionSource : null,
        // Null means the SDK default was used, not a measured timeout of zero.
        e2b_connect_request_timeout_ms:
          phase === "connect" ? connectRequestTimeoutMs : null,
        e2b_connect_target_fingerprint: connectTargetFingerprint,
        e2b_connect_cluster: phase === "connect" ? connectCluster : null,
        duration_ms: Math.round(performance.now() - startedAt),
      }),
    );

    if (error instanceof E2BRegionUnavailableError) throw error;
    // Invalid managed-egress configuration is a deploy problem a retry cannot
    // fix. Keep the generic message but a typed kind for the acquisition budget.
    const errorKind =
      error instanceof ManagedEgressUnavailableError
        ? "egress_configuration"
        : getE2BErrorKind(error);

    // Surface specific error messages for known E2B errors
    const userMessage = getUserFacingE2BErrorMessage(error);
    if (userMessage) {
      throw new E2BAcquisitionError(userMessage, diagnostics, errorKind);
    }
    // Retrying cannot help and the workspace is not "temporarily" unavailable.
    if (memoryRestoreRefused)
      throw new E2BAcquisitionError(
        CLOUD_WORKSPACE_MEMORY_RESTORE_REFUSED_MESSAGE,
        diagnostics,
        errorKind,
      );

    throw new E2BAcquisitionError(
      "Cloud sandbox is temporarily unavailable. Please retry shortly.",
      diagnostics,
      errorKind,
    );
  }
};
