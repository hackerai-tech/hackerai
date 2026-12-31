import { resolveCloudWorkspaceRegion } from "./cloud-workspace-routing";
import { DEFAULT_TRIGGER_RUN_REGION } from "@/lib/api/trigger-region";
import {
  readFailures,
  resumeTimeoutHoldActive,
} from "@/lib/cloud-recovery/store";
import { CLOUD_WORKSPACE_RESUME_TIMEOUT_HOLD_MESSAGE } from "./cloud-unavailability-message";
import {
  ensureCloudNetwork,
  parseCloudNetworkSuboperation,
  type CloudNetworkSuboperation,
} from "@/lib/cloud-network/service";
import { checkpointCloudErrorContext } from "./persistence-failure";
import {
  parseCloudAcquisitionStage,
  type CloudAcquisitionStage,
  type ReportCloudAcquisitionStage,
} from "./cloud-acquisition-budget";
import type { AnySandbox, SandboxBootInfo, SubscriptionTier } from "@/types";
import { randomUUID } from "node:crypto";
import { Sandbox } from "@e2b/code-interpreter";
import type {
  CloudSandboxProvider,
  CloudSandboxSelectionReason,
} from "./cloud-sandbox-provider";
import {
  ensureSandboxConnection,
  E2BAcquisitionError,
  type CloudCreateStep,
} from "./sandbox";
import { resolveCloudWorkspaceSize } from "./cloud-workspace-sizing";
import type { resolveE2BTemplateBuild } from "./e2b-template-build";
import { isE2BSandbox } from "./sandbox-types";
import { phLogger } from "@/lib/posthog/server";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import {
  getConfiguredE2BClustersForCleanup,
  getE2BClusterRouting,
} from "./e2b-cluster";
import { ISOLATED_BROWSER_SANDBOX_PURPOSE } from "./isolated-browser-sandbox";
import { ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE } from "./isolated-task-sandbox";
import { hasSavedLoginRuntimeIsolation } from "@/lib/security/saved-login-runtime-isolation";
import {
  readCloudWorkspaceState,
  assertCloudWorkspaceAvailable,
  CloudWorkspaceUnavailableError,
  claimCloudWorkspaceCleanup,
  registerE2BWorkspaceLease,
} from "./cloud-workspace-guard";
import { deleteAllCloudWorkspaceBackupsForUser } from "@/lib/cloud-backups/cleanup";

export type CloudSandboxAcquisitionContext = {
  resolveTemplateBuild?: typeof resolveE2BTemplateBuild;
  signal?: AbortSignal;
  onTimeout?: () => void;
  onFailure?: () => void;
  acquisitionId?: string;
  provider?: CloudSandboxProvider;
  selectionReason?: CloudSandboxSelectionReason;
  subscription?: SubscriptionTier;
  chatId?: string;
  triggerRunId?: string;
  runKind?: "parent" | "subagent";
  triggerRegion?: TriggerRunRegion;
  environment?: string;
};

/**
 * Acquire only the caller's authorized workspace and publish it after validation.
 * Failure telemetry records bounded catch-entry context before cleanup mutates it;
 * the original rejection and request-wide acquisition budget remain authoritative.
 */
export async function ensureCloudSandboxConnection(options: {
  reportStage?: ReportCloudAcquisitionStage;
  userId: string;
  signal?: AbortSignal;
  initialSandbox?: AnySandbox | null;
  setSandbox: (sandbox: AnySandbox) => void;
  onBoot?: (info: SandboxBootInfo) => void;
  context?: CloudSandboxAcquisitionContext;
}): Promise<{ sandbox: Sandbox; provider: CloudSandboxProvider }> {
  const startedAt = Date.now();
  const acquisitionId = randomUUID();
  // The assertion keeps TypeScript from narrowing this closure-written latch.
  let lastReportedStage = "unknown" as CloudAcquisitionStage;
  // Keep the selection as reported when the provider connect starts.
  // Later verification reports do not describe that selected connect.
  let connectPausedResumeSelected: boolean | undefined;
  const reportStage: ReportCloudAcquisitionStage = (...args) => {
    lastReportedStage = parseCloudAcquisitionStage(args[0]) ?? "unknown";
    if (args[0] === "connect") {
      const pausedResume = args[1]?.resumingPausedWorkspace;
      if (typeof pausedResume === "boolean")
        connectPausedResumeSelected = pausedResume;
    }
    options.reportStage?.(...args);
  };
  let bootInfo: SandboxBootInfo | undefined;
  let selectionReason = options.context?.selectionReason ?? "e2b_only";
  let workspaceGuardDiagnostics:
    | {
        workspace_guard_reason:
          | "workspace_phase_unavailable"
          | "trigger_region_missing"
          | "workspace_region_mismatch";
        workspace_phase:
          "e2b" | "cleanup" | "deleted" | "recovery" | "provisioning";
        workspace_region?: TriggerRunRegion;
      }
    | undefined;
  // Names only the verification boundary active when a failure escaped; it is
  // not a cause, and stays unset for failures before verification began.
  let workspaceVerificationPhase:
    | "stage_report"
    | "availability_check"
    | "network_check"
    | "post_checks"
    | undefined;
  // The network step last entered by this acquisition; "unknown" until the
  // shared network service reports one. Exported only for network_check.
  let networkSuboperation: CloudNetworkSuboperation | "unknown" = "unknown";
  // The create step last entered; exported only while the create stage is the
  // last one reported, so success or a later stage never carries it.
  let createStep: CloudCreateStep | undefined;
  const recordOutcome = (outcome: "success" | "error") => {
    const fields = {
      chat_id: options.context?.chatId,
      trigger_run_id: options.context?.triggerRunId,
      acquisition_id: acquisitionId,
      agent_run_kind: options.context?.runKind ?? "parent",
      subscription_tier: options.context?.subscription,
      trigger_region: options.context?.triggerRegion,
      preferred_provider: "e2b",
      provider_selection_reason: selectionReason,
      sandbox_provider: "e2b",
      sandbox_type: "cloud",
      outcome,
      fallback_used: false,
      duration_ms: Date.now() - startedAt,
      sandbox_boot_path: bootInfo?.path,
      image_version: bootInfo?.image_version,
      sandbox_create_attempts: bootInfo?.create_attempts,
      cloud_sandbox_acquisition_completed_event_version: 1,
      ...(connectPausedResumeSelected !== undefined
        ? { e2b_connect_paused_resume_selected: connectPausedResumeSelected }
        : {}),
      ...workspaceGuardDiagnostics,
    };
    if (outcome === "error")
      console.warn("Cloud sandbox acquisition completed", fields);
    else console.info("Cloud sandbox acquisition completed", fields);
    phLogger.event("cloud_sandbox_acquisition_completed", {
      ...fields,
      userId: options.userId,
    });
  };

  try {
    options.signal?.throwIfAborted();
    // A paused resume waits for the size, so read it during the checks below.
    const workspaceSize = resolveCloudWorkspaceSize(options.userId);
    reportStage("workspace_lookup");
    let state = await readCloudWorkspaceState(options.userId);
    options.signal?.throwIfAborted();
    if (state && state.phase !== "e2b" && state.phase !== "provisioning") {
      workspaceGuardDiagnostics = {
        workspace_guard_reason: "workspace_phase_unavailable",
        workspace_phase: state.phase,
      };
      throw new CloudWorkspaceUnavailableError();
    }
    const workspaceRegion = await resolveCloudWorkspaceRegion({
      userId: options.userId,
      preferredRegion:
        options.context?.triggerRegion ??
        state?.region ??
        DEFAULT_TRIGGER_RUN_REGION,
      signal: options.signal,
    });
    if (
      options.context?.triggerRunId &&
      (!options.context.triggerRegion ||
        getE2BClusterRouting(options.context.triggerRegion).createCluster
          .cluster !==
          getE2BClusterRouting(workspaceRegion).createCluster.cluster)
    ) {
      workspaceGuardDiagnostics = {
        workspace_guard_reason: options.context.triggerRegion
          ? "workspace_region_mismatch"
          : "trigger_region_missing",
        workspace_phase: "e2b",
        workspace_region: workspaceRegion,
      };
      throw new CloudWorkspaceUnavailableError();
    }
    options.signal?.throwIfAborted();
    // Routing may have adopted an existing ID or reserved first creation.
    state = await readCloudWorkspaceState(options.userId);
    if (!state || (state.phase !== "e2b" && state.phase !== "provisioning"))
      throw new CloudWorkspaceUnavailableError();
    // ensureSandboxConnection discovers, connects and creates only in this
    // cluster, so its result is hosted here; it selects that region's egress.
    const workspaceCluster =
      getE2BClusterRouting(workspaceRegion).createCluster.cluster;
    if (state) {
      if (
        getE2BClusterRouting(state.region).createCluster.cluster !==
        workspaceCluster
      ) {
        workspaceGuardDiagnostics = {
          workspace_guard_reason: "workspace_region_mismatch",
          workspace_phase: state.phase,
          ...(state.phase === "e2b" ? { workspace_region: state.region } : {}),
        };
        throw new CloudWorkspaceUnavailableError();
      }
      if (state.phase === "e2b" && !state.origin)
        selectionReason = "recovered_workspace";
    }
    const failed = await readFailures(options.userId);
    const destinationId =
      state?.phase === "e2b" ? state.destinationId : failed?.sandboxId;
    if (
      failed &&
      (getE2BClusterRouting(failed.region).createCluster.cluster !==
        workspaceCluster ||
        (state?.phase === "e2b" && state.destinationId !== failed.sandboxId))
    )
      throw new CloudWorkspaceUnavailableError();
    // Checked before activity is registered: recovery needs 15 quiet minutes.
    // A timed-out resume can still finish at E2B, so hold only while the
    // workspace is verifiably paused; a read failure resumes normally.
    if (
      failed &&
      destinationId === failed.sandboxId &&
      (await resumeTimeoutHoldActive(options.userId, failed, destinationId)) &&
      (await Sandbox.getInfo(destinationId, {
        ...getE2BClusterRouting(workspaceRegion).createCluster
          .connectionOptions,
        requestTimeoutMs: 10_000,
      }).then(
        (info) => info.sandboxId === destinationId && info.state === "paused",
        () => false,
      ))
    ) {
      options.signal?.throwIfAborted();
      throw new E2BAcquisitionError(
        CLOUD_WORKSPACE_RESUME_TIMEOUT_HOLD_MESSAGE,
        {
          e2b_phase: "connect",
          e2b_error_category: "permanent",
          cloud_resume_timeout_hold: true,
        },
      );
    }
    // Ordinary retries must remain pinned to the known failed workspace. A
    // temporarily empty inventory cannot authorize an empty replacement.
    // Register activity before any provider connect or create. The recovery
    // claim requires this 15-minute activity key to be absent, so it cannot
    // fence an acquisition after lookup but before the provider request.
    await assertCloudWorkspaceAvailable(options.userId, destinationId);
    const result = await ensureSandboxConnection(
      {
        userID: options.userId,
        // Publish only after the workspace guard is rechecked below.
        setSandbox: () => {},
        onBoot: (info) => {
          bootInfo = info;
          options.onBoot?.(info);
        },
      },
      {
        signal: options.signal,
        reportStage,
        reportCreateStep: (step) => {
          createStep = step;
        },
        initialSandbox:
          options.initialSandbox && isE2BSandbox(options.initialSandbox)
            ? options.initialSandbox
            : null,
        triggerRegion: workspaceRegion,
        resolveTemplateBuild: options.context?.resolveTemplateBuild,
        acquisitionId,
        triggerRunId: options.context?.triggerRunId,
        destinationId,
        reservation: state?.phase === "provisioning" ? state : undefined,
        workspaceOrigin: state?.phase === "e2b" ? state.origin : undefined,
        workspaceSize,
      },
    );
    workspaceVerificationPhase = "stage_report";
    reportStage("workspace_verification");
    workspaceVerificationPhase = "availability_check";
    await assertCloudWorkspaceAvailable(
      options.userId,
      result.sandbox.sandboxId,
    );
    workspaceVerificationPhase = "network_check";
    await ensureCloudNetwork(
      result.sandbox,
      options.userId,
      workspaceCluster,
      options.signal,
      (suboperation) => {
        networkSuboperation =
          parseCloudNetworkSuboperation(suboperation) ?? "unknown";
      },
    );
    workspaceVerificationPhase = "post_checks";
    registerE2BWorkspaceLease(result.sandbox, options.userId);
    options.signal?.throwIfAborted();
    options.setSandbox(result.sandbox);
    recordOutcome("success");
    return { ...result, provider: "e2b" };
  } catch (error) {
    // Capture before onFailure: its cleanup may itself abort the signal.
    // Identity with the abort reason is context, not proof of the failure cause.
    let failureProvenance: Record<string, string | boolean | number> = {};
    try {
      const aborted = options.signal?.aborted === true;
      failureProvenance = {
        ...(workspaceVerificationPhase
          ? {
              workspace_verification_diagnostic_version: 1,
              workspace_verification_phase: workspaceVerificationPhase,
            }
          : {}),
        acquisition_signal_aborted: aborted,
        acquisition_error_is_signal_reason:
          aborted && Object.is(error, options.signal?.reason),
        acquisition_thrown_kind:
          error instanceof Error
            ? "error"
            : error === null
              ? "null"
              : typeof error,
        acquisition_last_reported_stage: lastReportedStage,
        ...(aborted && lastReportedStage === "create"
          ? {
              acquisition_create_step:
                createStep ?? "before_reservation_transition",
            }
          : {}),
      };
    } catch {
      /* Optional diagnostics cannot mask the original acquisition failure. */
    }
    let networkVerificationDiagnostics: Record<string, string | number> = {};
    if (workspaceVerificationPhase === "network_check") {
      networkVerificationDiagnostics = {
        network_verification_diagnostic_version: 1,
        network_verification_suboperation: networkSuboperation,
      };
      try {
        // Reuse the bounded own-data projector; present only for TypeErrors.
        const transportCode =
          checkpointCloudErrorContext(error).cloud_transport_code;
        if (transportCode !== undefined)
          networkVerificationDiagnostics.network_verification_transport_code =
            transportCode;
      } catch {
        /* The step label remains useful without a transport label. */
      }
    }
    try {
      options.context?.onFailure?.();
    } catch {
      /* A closed stream cannot mask the acquisition failure. */
    }
    recordOutcome("error");
    phLogger.event("cloud_sandbox_acquisition_failed", {
      userId: options.userId,
      chat_id: options.context?.chatId,
      trigger_run_id: options.context?.triggerRunId,
      acquisition_id: acquisitionId,
      provider: "e2b",
      sandbox_type: "cloud",
      sandbox_provider: "e2b",
      cloud_sandbox_transport: "e2b_sdk",
      subscription: options.context?.subscription,
      subscription_tier: options.context?.subscription,
      agent_run_kind: options.context?.runKind ?? "parent",
      trigger_region: options.context?.triggerRegion,
      failure_stage: "ensure_cloud_sandbox",
      duration_ms: Date.now() - startedAt,
      error_name: error instanceof Error ? error.name : "UnknownError",
      ...(error instanceof E2BAcquisitionError ? error.diagnostics : {}),
      ...failureProvenance,
      ...networkVerificationDiagnostics,
      cloud_sandbox_acquisition_failed_event_version: 7,
      ...workspaceGuardDiagnostics,
    });
    throw error;
  }
}

/**
 * Keep the cleanup fence until every configured cluster has been checked,
 * then finalize ownership even when provider cleanup fails. Lifecycle records
 * are best effort and never contain the persisted ownership state.
 */
export async function terminateCloudSandboxesForUser(
  userId: string,
  options: { permanent?: boolean } = {},
): Promise<{ total: number; killed: number; alreadyGone: number }> {
  const cleanupId = randomUUID();
  const startedAt = Date.now();
  const recordCleanup = (
    phase: "claim" | "provider_cleanup" | "finalize",
    outcome: "started" | "success" | "error",
    providerCleanupSucceeded?: boolean,
    claimFailureReason?: CloudWorkspaceUnavailableError["cleanupClaimFailureReason"],
  ) => {
    // Diagnostics must not affect ownership, deletion or finalization. Never
    // include the persisted fence, sandbox identifiers or provider errors.
    const fields = {
      userId,
      cleanup_id: cleanupId,
      permanent: !!options.permanent,
      phase,
      outcome,
      duration_ms: Math.max(0, Date.now() - startedAt),
      ...(providerCleanupSucceeded !== undefined
        ? { provider_cleanup_succeeded: providerCleanupSucceeded }
        : {}),
      ...(claimFailureReason !== undefined
        ? { claim_failure_reason: claimFailureReason }
        : {}),
    };
    try {
      console.info("Cloud sandbox cleanup lifecycle", fields);
    } catch {
      // A failed console sink must not prevent independent event capture.
    }
    try {
      phLogger.event("cloud_sandbox_cleanup_lifecycle", fields);
    } catch {
      // Best-effort telemetry only; preserve the cleanup operation's result.
    }
  };
  recordCleanup("claim", "started");
  let cleanup: Awaited<ReturnType<typeof claimCloudWorkspaceCleanup>>;
  try {
    cleanup = await claimCloudWorkspaceCleanup(userId, !!options.permanent);
  } catch (error) {
    recordCleanup(
      "claim",
      "error",
      undefined,
      CloudWorkspaceUnavailableError.getCleanupClaimFailureReason(error),
    );
    throw error;
  }
  recordCleanup("claim", "success");
  let success = false;
  try {
    if (cleanup.migration && !process.env.E2B_API_KEY?.trim())
      throw new CloudWorkspaceUnavailableError();
    const totals = { total: 0, killed: 0, alreadyGone: 0 };
    const failures: unknown[] = [];
    for (const cluster of getConfiguredE2BClustersForCleanup()) {
      try {
        const sandboxes = [];
        const seenSandboxIds = new Set<string>();
        const queries: Array<{
          metadata: Record<string, string>;
          state: ("running" | "paused")[];
        }> = [
          { metadata: { userID: userId }, state: ["running", "paused"] },
          {
            metadata: {
              taskUserID: userId,
              purpose: ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
            },
            state: ["running", "paused"] as ("running" | "paused")[],
          },
          ...(hasSavedLoginRuntimeIsolation()
            ? [
                {
                  metadata: {
                    browserUserID: userId,
                    purpose: ISOLATED_BROWSER_SANDBOX_PURPOSE,
                  },
                  state: ["running", "paused"] as ("running" | "paused")[],
                },
              ]
            : []),
        ];
        for (const query of queries) {
          const paginator = Sandbox.list({
            ...cluster.connectionOptions,
            // Never rely on a cluster's default list filter during data deletion.
            query: {
              metadata: query.metadata,
              state: [...query.state],
            },
          });
          do {
            for (const item of await paginator.nextItems()) {
              if (!seenSandboxIds.has(item.sandboxId)) {
                seenSandboxIds.add(item.sandboxId);
                sandboxes.push(item);
              }
            }
          } while (paginator.hasNext);
        }
        let killed = 0;
        let alreadyGone = 0;
        const { isExpectedMissingResourceCleanupError } =
          await import("@/lib/utils/cleanup-errors");
        for (const sandbox of sandboxes) {
          try {
            if (cluster.connectionOptions) {
              await Sandbox.kill(sandbox.sandboxId, cluster.connectionOptions);
            } else {
              await Sandbox.kill(sandbox.sandboxId);
            }
            killed++;
          } catch (error) {
            if (isExpectedMissingResourceCleanupError(error)) {
              alreadyGone++;
              console.debug(
                `Sandbox ${sandbox.sandboxId} was already gone during delete`,
                error,
              );
              continue;
            }
            console.error(
              `Failed to kill sandbox ${sandbox.sandboxId}:`,
              error,
            );
            throw error;
          }
        }
        totals.total += sandboxes.length;
        totals.killed += killed;
        totals.alreadyGone += alreadyGone;
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Cloud sandbox cleanup failed");
    // Delete automatic user backup snapshots owned by this user while keeping
    // incident/support snapshots strictly untouched.
    await deleteAllCloudWorkspaceBackupsForUser(userId, {
      permanent: !!options.permanent,
      clearKeys: true,
    }).catch(() => {});
    success = true;
    return totals;
  } finally {
    recordCleanup("provider_cleanup", success ? "success" : "error", success);
    recordCleanup("finalize", "started", success);
    try {
      await cleanup.finish(success);
      recordCleanup("finalize", "success", success);
    } catch (error) {
      recordCleanup("finalize", "error", success);
      throw error;
    }
  }
}
