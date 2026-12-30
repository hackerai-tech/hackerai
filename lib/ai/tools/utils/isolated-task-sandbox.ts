import { Sandbox } from "@e2b/code-interpreter";
import type {
  AnySandbox,
  SandboxBootInfo,
  SandboxHealthCheckToken,
  SandboxInfo,
  SandboxManager,
  SandboxType,
} from "@/types";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import {
  managedEgressForCluster,
  ManagedEgressUnavailableError,
  resolveManagedEgress,
  type ManagedEgress,
} from "@/lib/cloud-network/managed-egress";
import { selectWorkspaceEgress } from "@/lib/cloud-network/egress-attribution";
import {
  DEFAULT_NETWORK_POLICY,
  type NetworkPolicy,
} from "@/lib/cloud-network/policy";
import {
  assertDestinationWithinLimits,
  desiredTaskE2BNetwork,
  isDestinationCoveredByAllowlist,
  normalizeTaskDestination,
  verifyTaskNetworkReadback,
  type IsolatedTaskNetworkMode,
  type TaskE2BNetworkConfig,
  type TaskNetworkPolicy,
} from "@/lib/cloud-network/task-policy";
import {
  trackTaskNetworkApplied,
  type TaskNetworkApplyFailureReason,
} from "@/lib/cloud-network/task-analytics";
import {
  clearIsolatedTaskRunSandbox,
  recordTaskNetworkDecisionInChatState,
  saveIsolatedTaskRunSandbox,
} from "@/lib/cloud-network/task-store";
import { getE2BClusterRouting, type E2BClusterConfig } from "./e2b-cluster";
import { e2bCostPerMs } from "./e2b-cost";
import {
  CLOUD_WORKSPACE_SIZES,
  rememberE2BSandboxBilledResources,
  type WorkspaceResources,
} from "./e2b-workspace-size";
import {
  CURRENT_E2B_SANDBOX_VERSION,
  getE2BSandboxVersion,
} from "./e2b-sandbox-version";
import { SANDBOX_ENVIRONMENT_TOOLS } from "./sandbox-tools";
import { isExpectedMissingResourceCleanupError } from "@/lib/utils/cleanup-errors";

/**
 * Dedicated purpose tag for isolated per-task Cloud sandboxes (HAC-361).
 *
 * Intentionally OMITS `metadata.userID` so shared-workspace discovery
 * (`listWorkspaceInventory` / HAC-204 recovery) NEVER adopts or collides with
 * an isolated per-task VM. Ownership is bound via `metadata.purpose` +
 * `metadata.taskUserID` + `metadata.taskId`.
 */
export const ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE = "isolated_cloud_task";

export const ISOLATED_TASK_SANDBOX_TTL_MS = 15 * 60 * 1000;
const ISOLATED_TASK_HEARTBEAT_INTERVAL_MS = 4 * 60 * 1000;
const PROVIDER_REQUEST_TIMEOUT_MS = 20_000;
const CREATE_REQUEST_TIMEOUT_MS = 60_000;

export class TaskNetworkVerificationError extends Error {
  constructor(
    message: string,
    readonly failureReason: TaskNetworkApplyFailureReason,
  ) {
    super(message);
    this.name = "TaskNetworkVerificationError";
  }
}

export type IsolatedTaskNetworkBrowserSync = {
  syncTaskNetwork: (
    buildExpected: (egress: ManagedEgress | null) => TaskE2BNetworkConfig,
    verify: (
      actual: Awaited<ReturnType<Sandbox["getInfo"]>>["network"],
      expected: TaskE2BNetworkConfig,
      egress: ManagedEgress | null,
      cluster: E2BClusterConfig["cluster"],
    ) => boolean,
  ) => Promise<void>;
  killOnNetworkFailure?: () => Promise<void>;
};

export type IsolatedTaskNetworkController = {
  readonly userId: string;
  readonly chatId: string;
  readonly runId?: string;
  readonly taskKey: string;
  readonly policy: TaskNetworkPolicy & { mode: IsolatedTaskNetworkMode };
  readonly workspacePolicy: NetworkPolicy;
  readonly sandboxManager: SandboxManager;
  getApprovedDestinations: () => string[];
  getDeniedDestinations: () => string[];
  isPolicyVerified: () => boolean;
  getStartupDurationMs: () => number | undefined;
  getCounters: () => {
    deniedAccessCount: number;
    infraErrorCount: number;
    approvalRequestedCount: number;
    approvalApprovedCount: number;
    approvalDeniedCount: number;
  };
  recordDeniedAccess: () => void;
  recordInfraError: () => void;
  recordApprovalRequested: () => void;
  recordApprovalOutcome: (decision: "approved" | "denied") => void;
  /** Resolve exact desired E2B network for a given cluster (for main VM or protected browser VM). */
  buildDesiredNetworkForCluster: (
    cluster: E2BClusterConfig,
    sandboxIdForAttribution?: string,
  ) => Promise<{
    network: TaskE2BNetworkConfig;
    egress: ManagedEgress | null;
  }>;
  /** Validate and check whether a destination is already allowed/denied/blocked. */
  classifyRequestedDestination: (
    rawDestination: string,
  ) =>
    | { kind: "blocked_by_policy"; destination?: string; reason: string }
    | { kind: "already_approved"; destination: string }
    | { kind: "already_denied"; destination: string }
    | { kind: "needs_approval"; destination: string };
  /**
   * Expand network access for `ask_before_connecting` AFTER explicit user approval.
   * Performs full atomic replacement on main VM + any active protected browser VM
   * with mandatory `getInfo()` readback verification. Fails closed on mismatch.
   */
  expandApprovedDestination: (destination: string) => Promise<{
    verified: boolean;
    error?: string;
  }>;
  /** Persist a user denial for this task only so we never re-prompt. */
  recordDeniedDestination: (destination: string) => Promise<void>;
  /** Register an active protected browser manager so live approvals update both VMs. */
  attachBrowserSync: (sync: IsolatedTaskNetworkBrowserSync | null) => void;
  /** Hard-kill the isolated task sandbox and clear its run-sandbox mapping. */
  cleanup: () => Promise<void>;
  /** Compute billable runtime/cost of this isolated task VM. */
  getUsage: () => { runtimeMs: number; costDollars: number };
};

export type IsolatedTaskSandboxManagerOptions = {
  userId: string;
  chatId: string;
  runId?: string;
  taskKey: string;
  policy: TaskNetworkPolicy & { mode: IsolatedTaskNetworkMode };
  workspacePolicy?: NetworkPolicy;
  initialApprovedDestinations?: readonly string[];
  initialDeniedDestinations?: readonly string[];
  triggerRegion?: TriggerRunRegion;
  subscription?: string;
  resources?: WorkspaceResources;
  signal?: AbortSignal;
  setSandboxCallback?: (sandbox: AnySandbox) => void;
  onBoot?: (info: SandboxBootInfo) => void;
  /** Test hook: override E2B Sandbox.create. */
  createSandbox?: (
    template: string,
    opts: Record<string, unknown>,
  ) => Promise<Sandbox>;
  /** Test hook: override E2B Sandbox.kill. */
  killSandbox?: (sandbox: Sandbox, cluster: E2BClusterConfig) => Promise<void>;
};

function utcDayString(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

async function defaultKillSandbox(
  sandbox: Sandbox,
  cluster: E2BClusterConfig,
): Promise<void> {
  try {
    if (typeof sandbox.kill === "function") {
      await sandbox.kill();
      return;
    }
    if (cluster.connectionOptions) {
      await Sandbox.kill(sandbox.sandboxId, cluster.connectionOptions);
    } else {
      await Sandbox.kill(sandbox.sandboxId);
    }
  } catch (error) {
    if (isExpectedMissingResourceCleanupError(error)) return;
    throw error;
  }
}

/**
 * Dedicated ephemeral E2B sandbox manager for one isolated Cloud task (HAC-361).
 *
 * Hard isolation invariants:
 * - NEVER touches the user's shared Cloud workspace sandbox or its network rules.
 * - OMITS `metadata.userID` so persistent workspace recovery never adopts this VM.
 * - Applies complete atomic E2B network config + `MANDATORY_DENY_OUT` +
 *   `egressProxy` + `exposeLocalhostPorts: false` on creation and every live update.
 * - Verifies `sandbox.getInfo()` readback + ownership BEFORE allowing work.
 * - Fails closed and kills the sandbox immediately if verification fails.
 * - Hard-kills the sandbox on task completion, cancel, or timeout.
 */
export class IsolatedTaskSandboxManager
  implements SandboxManager, IsolatedTaskNetworkController
{
  readonly userId: string;
  readonly chatId: string;
  readonly runId?: string;
  readonly taskKey: string;
  readonly policy: TaskNetworkPolicy & { mode: IsolatedTaskNetworkMode };
  readonly workspacePolicy: NetworkPolicy;
  readonly sandboxManager: SandboxManager = this;

  private readonly resources: WorkspaceResources;
  private readonly approved = new Set<string>();
  private readonly denied = new Set<string>();
  private sandbox: Sandbox | null = null;
  private cluster: E2BClusterConfig | null = null;
  private readonly quarantinedSandboxes: Array<{
    sandbox: Sandbox;
    cluster: E2BClusterConfig;
  }> = [];
  private activeEgress: ManagedEgress | null = null;
  private pending: Promise<{ sandbox: AnySandbox }> | null = null;
  private browserSync: IsolatedTaskNetworkBrowserSync | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private verified = false;
  private startupDurationMs: number | undefined;
  private startedAtPerf: number | null = null;
  private settledRuntimeMs = 0;
  private healthEpoch = 0;
  private updateQueue: Promise<void> = Promise.resolve();

  private deniedAccessCount = 0;
  private infraErrorCount = 0;
  private approvalRequestedCount = 0;
  private approvalApprovedCount = 0;
  private approvalDeniedCount = 0;

  constructor(private readonly options: IsolatedTaskSandboxManagerOptions) {
    this.userId = options.userId;
    this.chatId = options.chatId;
    this.runId = options.runId;
    this.taskKey = options.taskKey;
    this.policy = options.policy;
    this.workspacePolicy = options.workspacePolicy ?? DEFAULT_NETWORK_POLICY;
    this.resources = options.resources ?? CLOUD_WORKSPACE_SIZES.standard;
    for (const d of options.policy.allow) this.approved.add(d);
    for (const d of options.initialApprovedDestinations ?? []) {
      this.approved.add(d);
    }
    for (const d of options.initialDeniedDestinations ?? []) {
      this.denied.add(d);
    }
  }

  getApprovedDestinations(): string[] {
    return Array.from(this.approved).sort();
  }

  getDeniedDestinations(): string[] {
    return Array.from(this.denied).sort();
  }

  isPolicyVerified(): boolean {
    return this.verified;
  }

  getStartupDurationMs(): number | undefined {
    return this.startupDurationMs;
  }

  getCounters() {
    return {
      deniedAccessCount: this.deniedAccessCount,
      infraErrorCount: this.infraErrorCount,
      approvalRequestedCount: this.approvalRequestedCount,
      approvalApprovedCount: this.approvalApprovedCount,
      approvalDeniedCount: this.approvalDeniedCount,
    };
  }

  recordDeniedAccess(): void {
    this.deniedAccessCount += 1;
  }

  recordInfraError(): void {
    this.infraErrorCount += 1;
  }

  recordApprovalRequested(): void {
    this.approvalRequestedCount += 1;
  }

  recordApprovalOutcome(decision: "approved" | "denied"): void {
    if (decision === "approved") this.approvalApprovedCount += 1;
    else this.approvalDeniedCount += 1;
  }

  attachBrowserSync(sync: IsolatedTaskNetworkBrowserSync | null): void {
    this.browserSync = sync;
  }

  beginHealthCheck(): SandboxHealthCheckToken {
    return { epoch: this.healthEpoch, generation: 0 };
  }

  recordHealthFailure(): boolean {
    this.healthEpoch += 1;
    return false;
  }

  resetHealthFailures(): void {}

  isSandboxUnavailable(): boolean {
    return this.closed;
  }

  getSandboxUnavailableMessage(): string | undefined {
    return this.closed ? "This isolated Cloud task has ended." : undefined;
  }

  getSandboxInfo(): SandboxInfo | null {
    return {
      type: "cloud",
      provider: "e2b",
      sandboxVersion: this.sandbox
        ? getE2BSandboxVersion(this.sandbox)
        : CURRENT_E2B_SANDBOX_VERSION,
    };
  }

  setSandbox(sandbox: AnySandbox): void {
    this.options.setSandboxCallback?.(sandbox);
  }

  getEffectivePreference(): string {
    return "e2b";
  }

  getSandboxType(toolName: string): SandboxType | undefined {
    if (!SANDBOX_ENVIRONMENT_TOOLS.includes(toolName as never)) {
      return undefined;
    }
    return "cloud";
  }

  private resolveRegionEgress(cluster: E2BClusterConfig): ManagedEgress | null {
    try {
      return managedEgressForCluster(
        resolveManagedEgress(this.userId),
        cluster.cluster,
      );
    } catch (error) {
      if (error instanceof ManagedEgressUnavailableError) {
        throw new TaskNetworkVerificationError(
          error.message,
          "managed_egress_unavailable",
        );
      }
      throw new TaskNetworkVerificationError(
        "Managed network egress is unavailable.",
        "managed_egress_unavailable",
      );
    }
  }

  async buildDesiredNetworkForCluster(
    cluster: E2BClusterConfig,
    sandboxIdForAttribution?: string,
  ): Promise<{
    network: TaskE2BNetworkConfig;
    egress: ManagedEgress | null;
  }> {
    const regionEgress = this.resolveRegionEgress(cluster);
    let effectiveEgress = regionEgress;
    if (regionEgress && sandboxIdForAttribution) {
      const selected = await selectWorkspaceEgress(
        regionEgress,
        undefined,
        this.userId,
        sandboxIdForAttribution,
      );
      effectiveEgress = selected.egress;
    }
    const network = desiredTaskE2BNetwork(
      this.policy,
      effectiveEgress,
      this.getApprovedDestinations(),
    );
    return { network, egress: effectiveEgress };
  }

  classifyRequestedDestination(
    rawDestination: string,
  ):
    | { kind: "blocked_by_policy"; destination?: string; reason: string }
    | { kind: "already_approved"; destination: string }
    | { kind: "already_denied"; destination: string }
    | { kind: "needs_approval"; destination: string } {
    let normalized: string;
    try {
      normalized = normalizeTaskDestination(rawDestination);
    } catch (error) {
      return {
        kind: "blocked_by_policy",
        reason:
          error instanceof Error
            ? error.message
            : "Destination is not allowed by policy.",
      };
    }

    const cluster = getE2BClusterRouting(
      this.options.triggerRegion,
    ).createCluster;
    let regionEgress: ManagedEgress | null = null;
    try {
      regionEgress = this.resolveRegionEgress(cluster);
    } catch (error) {
      return {
        kind: "blocked_by_policy",
        destination: normalized,
        reason:
          error instanceof Error
            ? error.message
            : "Managed network settings are unavailable.",
      };
    }

    try {
      assertDestinationWithinLimits(
        normalized,
        this.workspacePolicy,
        regionEgress,
      );
    } catch (error) {
      return {
        kind: "blocked_by_policy",
        destination: normalized,
        reason:
          error instanceof Error
            ? error.message
            : "Destination exceeds workspace or account network limits.",
      };
    }

    if (
      isDestinationCoveredByAllowlist(
        normalized,
        this.getApprovedDestinations(),
      )
    ) {
      return { kind: "already_approved", destination: normalized };
    }
    if (this.denied.has(normalized)) {
      return { kind: "already_denied", destination: normalized };
    }
    return { kind: "needs_approval", destination: normalized };
  }

  async getSandbox(): Promise<{ sandbox: AnySandbox }> {
    if (this.closed) {
      throw new Error("Isolated Cloud task sandbox has ended.");
    }
    // Wait for any in-flight network update/rollback so concurrent acquisition
    // reuses a successfully rolled-back VM instead of creating and orphaning one.
    await this.updateQueue;
    if (this.closed) {
      throw new Error("Isolated Cloud task sandbox has ended.");
    }
    if (this.sandbox && this.verified) {
      return { sandbox: this.sandbox };
    }
    if (this.pending) {
      return this.pending;
    }

    const creation = this.createAndVerifyIsolatedSandbox().finally(() => {
      if (this.pending === creation) this.pending = null;
    });
    this.pending = creation;
    return creation;
  }

  private async createAndVerifyIsolatedSandbox(): Promise<{
    sandbox: AnySandbox;
  }> {
    this.options.signal?.throwIfAborted();
    const startPerf = performance.now();
    const cluster = getE2BClusterRouting(
      this.options.triggerRegion,
    ).createCluster;
    let regionEgress: ManagedEgress | null;
    let desired: TaskE2BNetworkConfig;
    try {
      const built = await this.buildDesiredNetworkForCluster(cluster);
      regionEgress = built.egress;
      desired = built.network;
    } catch (error) {
      this.recordInfraError();
      trackTaskNetworkApplied({
        userId: this.userId,
        taskKey: this.taskKey,
        mode: this.policy.mode,
        status: "failed",
        stage: "policy_rejected",
        failureReason:
          error instanceof TaskNetworkVerificationError
            ? error.failureReason
            : "policy_invalid",
        destinationCount: this.getApprovedDestinations().length,
        latencyMs: performance.now() - startPerf,
        utcDay: utcDayString(),
        subscription: this.options.subscription,
      });
      throw error;
    }

    const metadata: Record<string, string> = {
      purpose: ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
      taskUserID: this.userId,
      taskId: this.taskKey,
      chatId: this.chatId,
      template: cluster.template,
      sandboxVersion: CURRENT_E2B_SANDBOX_VERSION,
      e2bCluster: cluster.cluster,
      secure: "true",
      ...(this.runId ? { runId: this.runId } : {}),
    };

    const createOpts = {
      ...cluster.connectionOptions,
      network: desired,
      retries: 0,
      requestTimeoutMs: CREATE_REQUEST_TIMEOUT_MS,
      timeoutMs: ISOLATED_TASK_SANDBOX_TTL_MS,
      lifecycle: { onTimeout: "kill" as const, autoResume: false },
      secure: true,
      metadata,
    };

    let created: Sandbox;
    try {
      created = this.options.createSandbox
        ? await this.options.createSandbox(cluster.template, createOpts)
        : await Sandbox.create(cluster.template, createOpts);
    } catch (error) {
      this.recordInfraError();
      trackTaskNetworkApplied({
        userId: this.userId,
        taskKey: this.taskKey,
        mode: this.policy.mode,
        status: "failed",
        stage: "create",
        failureReason:
          error instanceof Error && /timeout/i.test(error.message)
            ? "provider_timeout"
            : "provider_error",
        destinationCount: this.getApprovedDestinations().length,
        latencyMs: performance.now() - startPerf,
        utcDay: utcDayString(),
        subscription: this.options.subscription,
      });
      throw error;
    }

    rememberE2BSandboxBilledResources(created, this.resources);
    const killCreated = async () => {
      const killer = this.options.killSandbox ?? defaultKillSandbox;
      await killer(created, cluster).catch(() => undefined);
    };

    if (this.closed || this.options.signal?.aborted) {
      await killCreated();
      throw new Error(
        "Isolated Cloud task was canceled before startup completed.",
      );
    }

    // Apply attributed managed egress identity if enabled, then verify
    // effective network rules via live `getInfo()` readback BEFORE work proceeds.
    let expectedNetwork = desired;
    let effectiveEgress = regionEgress;
    try {
      const info = await created.getInfo({
        signal: this.options.signal,
        requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
      });
      if (
        info.metadata?.purpose !== ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE ||
        info.metadata?.taskUserID !== this.userId ||
        info.metadata?.taskId !== this.taskKey
      ) {
        throw new TaskNetworkVerificationError(
          "Isolated task sandbox ownership verification failed.",
          "readback_mismatch",
        );
      }

      if (regionEgress?.attribution) {
        const selected = await selectWorkspaceEgress(
          regionEgress,
          info.network?.egressProxy,
          this.userId,
          created.sandboxId,
        );
        effectiveEgress = selected.egress;
        expectedNetwork = desiredTaskE2BNetwork(
          this.policy,
          effectiveEgress,
          this.getApprovedDestinations(),
        );
        if (
          selected.replacesShared ||
          !verifyTaskNetworkReadback(
            info.network,
            expectedNetwork,
            effectiveEgress,
            cluster.cluster,
          )
        ) {
          await created.updateNetwork(expectedNetwork, {
            signal: this.options.signal,
            requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
          });
          const postUpdateInfo = await created.getInfo({
            signal: this.options.signal,
            requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
          });
          if (
            !verifyTaskNetworkReadback(
              postUpdateInfo.network,
              expectedNetwork,
              effectiveEgress,
              cluster.cluster,
            )
          ) {
            throw new TaskNetworkVerificationError(
              "Isolated task network rules could not be verified after applying egress policy.",
              "readback_mismatch",
            );
          }
        }
      } else if (
        !verifyTaskNetworkReadback(
          info.network,
          expectedNetwork,
          effectiveEgress,
          cluster.cluster,
        )
      ) {
        throw new TaskNetworkVerificationError(
          "Isolated task network rules could not be verified before starting work.",
          "readback_mismatch",
        );
      }
    } catch (error) {
      await killCreated();
      this.recordInfraError();
      const failureReason: TaskNetworkApplyFailureReason =
        error instanceof TaskNetworkVerificationError
          ? error.failureReason
          : error instanceof Error && /timeout/i.test(error.message)
            ? "provider_timeout"
            : "provider_error";
      trackTaskNetworkApplied({
        userId: this.userId,
        taskKey: this.taskKey,
        mode: this.policy.mode,
        status: "failed",
        stage: "readback",
        failureReason,
        destinationCount: this.getApprovedDestinations().length,
        latencyMs: performance.now() - startPerf,
        utcDay: utcDayString(),
        subscription: this.options.subscription,
      });
      throw error;
    }

    const durationMs = Math.max(0, performance.now() - startPerf);
    this.sandbox = created;
    this.cluster = cluster;
    this.activeEgress = effectiveEgress;
    this.verified = true;
    this.startupDurationMs = durationMs;
    this.startedAtPerf = performance.now();
    this.startHeartbeat(created);

    if (this.runId) {
      await saveIsolatedTaskRunSandbox({
        sandboxId: created.sandboxId,
        userId: this.userId,
        chatId: this.chatId,
        runId: this.runId,
        taskKey: this.taskKey,
        cluster: cluster.cluster,
        region: this.options.triggerRegion,
        mode: this.policy.mode,
        createdAtMs: Date.now(),
      }).catch(() => undefined);
    }

    this.options.setSandboxCallback?.(created);
    this.options.onBoot?.({
      path: "create_fresh",
      duration_ms: Math.round(durationMs),
      create_attempts: 1,
    });

    trackTaskNetworkApplied({
      userId: this.userId,
      taskKey: this.taskKey,
      mode: this.policy.mode,
      status: "verified",
      stage: "create",
      failureReason: "none",
      destinationCount: this.getApprovedDestinations().length,
      latencyMs: durationMs,
      utcDay: utcDayString(),
      subscription: this.options.subscription,
    });

    return { sandbox: created };
  }

  private startHeartbeat(sandbox: Sandbox): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.closed || this.sandbox !== sandbox) return;
      if (typeof sandbox.setTimeout === "function") {
        void sandbox
          .setTimeout(ISOLATED_TASK_SANDBOX_TTL_MS)
          .catch(() => undefined);
      }
    }, ISOLATED_TASK_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Expand network access for one newly approved destination in
   * `ask_before_connecting` mode. Serialized via `updateQueue`, re-sends the
   * FULL atomic E2B network object (preserving mandatory deny + egress proxy +
   * all prior grants), verifies live `getInfo()` readback on BOTH main VM and
   * any active protected browser VM, and fails closed if verification fails.
   */
  async expandApprovedDestination(
    rawDestination: string,
  ): Promise<{ verified: boolean; error?: string }> {
    const op = this.updateQueue.then(async () => {
      // Wait for any in-flight sandbox creation to settle so approvals granted
      // during startup are applied live to the newly created VM rather than dropped.
      if (this.pending) {
        await this.pending.catch(() => undefined);
      }
      const startPerf = performance.now();
      const cluster =
        this.cluster ??
        getE2BClusterRouting(this.options.triggerRegion).createCluster;

      let dest: string;
      let candidateAllow: string[];
      let previousNetwork: TaskE2BNetworkConfig;
      let nextNetwork: TaskE2BNetworkConfig;
      let effectiveEgress: ManagedEgress | null;
      try {
        const regionEgress = this.resolveRegionEgress(cluster);
        dest = assertDestinationWithinLimits(
          rawDestination,
          this.workspacePolicy,
          regionEgress,
        );
        effectiveEgress = this.activeEgress ?? regionEgress;
        const previousAllow = this.getApprovedDestinations();
        candidateAllow = [...new Set([...previousAllow, dest])].sort();
        previousNetwork = desiredTaskE2BNetwork(
          this.policy,
          effectiveEgress,
          previousAllow,
        );
        nextNetwork = desiredTaskE2BNetwork(
          this.policy,
          effectiveEgress,
          candidateAllow,
        );
      } catch (error) {
        const reason =
          error instanceof Error
            ? error.message
            : "Destination outside policy limits.";
        trackTaskNetworkApplied({
          userId: this.userId,
          taskKey: this.taskKey,
          mode: this.policy.mode,
          status: "failed",
          stage: "policy_rejected",
          failureReason: "outside_limits",
          destinationCount: this.getApprovedDestinations().length,
          latencyMs: performance.now() - startPerf,
          utcDay: utcDayString(),
          subscription: this.options.subscription,
        });
        return { verified: false, error: reason };
      }

      const failClosedRestoreOrKillMain = async (): Promise<void> => {
        this.verified = false;
        const active = this.sandbox;
        const activeCluster = this.cluster ?? cluster;
        if (!active) return;
        try {
          await active.updateNetwork(previousNetwork, {
            signal: this.options.signal,
            requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
          });
          const rollbackInfo = await active.getInfo({
            signal: this.options.signal,
            requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
          });
          if (
            verifyTaskNetworkReadback(
              rollbackInfo.network,
              previousNetwork,
              effectiveEgress,
              activeCluster.cluster,
            )
          ) {
            this.verified = true;
            return;
          }
        } catch {
          // Fall through and hard-kill the unverified VM.
        }
        this.stopHeartbeat();
        if (this.startedAtPerf !== null) {
          this.settledRuntimeMs += Math.max(
            0,
            performance.now() - this.startedAtPerf,
          );
          this.startedAtPerf = null;
        }
        this.sandbox = null;
        this.cluster = null;
        this.verified = false;
        if (this.runId) {
          await clearIsolatedTaskRunSandbox(this.runId).catch(() => undefined);
        }
        const killer = this.options.killSandbox ?? defaultKillSandbox;
        try {
          await killer(active, activeCluster);
        } catch {
          // Retain quarantined handle so run-end cleanup retries termination.
          this.quarantinedSandboxes.push({
            sandbox: active,
            cluster: activeCluster,
          });
        }
      };

      // If the main sandbox is already live, apply atomic update + readback verify.
      if (this.sandbox) {
        try {
          await this.sandbox.updateNetwork(nextNetwork, {
            signal: this.options.signal,
            requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
          });
          const readback = await this.sandbox.getInfo({
            signal: this.options.signal,
            requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
          });
          if (
            !verifyTaskNetworkReadback(
              readback.network,
              nextNetwork,
              effectiveEgress,
              cluster.cluster,
            )
          ) {
            throw new TaskNetworkVerificationError(
              "Live network update could not be verified on the task sandbox.",
              "readback_mismatch",
            );
          }
        } catch (error) {
          // Even when updateNetwork rejects (for example a network timeout after
          // the provider applied the change), roll back and verify or hard-kill
          // the running VM so it can never be orphaned with expanded rules.
          await failClosedRestoreOrKillMain();
          this.recordInfraError();
          trackTaskNetworkApplied({
            userId: this.userId,
            taskKey: this.taskKey,
            mode: this.policy.mode,
            status: "failed",
            stage:
              error instanceof TaskNetworkVerificationError
                ? "readback"
                : "update",
            failureReason:
              error instanceof TaskNetworkVerificationError
                ? error.failureReason
                : "provider_error",
            destinationCount: this.getApprovedDestinations().length,
            latencyMs: performance.now() - startPerf,
            utcDay: utcDayString(),
            subscription: this.options.subscription,
          });
          return {
            verified: false,
            error:
              "Network update failed verification; access remains blocked for safety.",
          };
        }
      }

      // Keep any active protected browser sandbox synchronized using its OWN
      // egress identity (never copying the main VM's attributed credentials).
      if (this.browserSync) {
        try {
          await this.browserSync.syncTaskNetwork(
            (browserEgress) =>
              desiredTaskE2BNetwork(this.policy, browserEgress, candidateAllow),
            (actual, browserExpected, browserEgress, browserCluster) =>
              verifyTaskNetworkReadback(
                actual,
                browserExpected,
                browserEgress,
                browserCluster,
              ),
          );
        } catch {
          await this.browserSync
            .killOnNetworkFailure?.()
            .catch(() => undefined);
          if (this.sandbox) {
            await failClosedRestoreOrKillMain();
          } else {
            this.verified = false;
          }
          this.recordInfraError();
          trackTaskNetworkApplied({
            userId: this.userId,
            taskKey: this.taskKey,
            mode: this.policy.mode,
            status: "failed",
            stage: "browser_update",
            failureReason: "readback_mismatch",
            destinationCount: this.getApprovedDestinations().length,
            latencyMs: performance.now() - startPerf,
            utcDay: utcDayString(),
            subscription: this.options.subscription,
          });
          return {
            verified: false,
            error:
              "Protected browser network update failed verification; destination remains blocked.",
          };
        }
      }

      this.approved.add(dest);
      this.denied.delete(dest);
      await recordTaskNetworkDecisionInChatState({
        chatId: this.chatId,
        userId: this.userId,
        destination: dest,
        outcome: "approved",
      }).catch(() => undefined);

      trackTaskNetworkApplied({
        userId: this.userId,
        taskKey: this.taskKey,
        mode: this.policy.mode,
        status: "verified",
        stage: "update",
        failureReason: "none",
        destinationCount: this.getApprovedDestinations().length,
        latencyMs: performance.now() - startPerf,
        utcDay: utcDayString(),
        subscription: this.options.subscription,
      });

      return { verified: true };
    });

    this.updateQueue = op.then(
      () => undefined,
      () => undefined,
    );
    return op;
  }

  async recordDeniedDestination(rawDestination: string): Promise<void> {
    try {
      const dest = normalizeTaskDestination(rawDestination);
      this.denied.add(dest);
      this.recordDeniedAccess();
      await recordTaskNetworkDecisionInChatState({
        chatId: this.chatId,
        userId: this.userId,
        destination: dest,
        outcome: "denied",
      }).catch(() => undefined);
    } catch {
      this.recordDeniedAccess();
    }
  }

  getUsage(): { runtimeMs: number; costDollars: number } {
    const runningMs =
      this.startedAtPerf !== null
        ? Math.max(0, performance.now() - this.startedAtPerf)
        : 0;
    const runtimeMs = this.settledRuntimeMs + runningMs;
    return {
      runtimeMs,
      costDollars: runtimeMs * e2bCostPerMs(this.resources),
    };
  }

  async cleanup(): Promise<void> {
    this.closed = true;
    this.stopHeartbeat();
    if (this.pending) {
      await this.pending.catch(() => undefined);
    }
    const active = this.sandbox;
    const activeCluster = this.cluster;
    if (this.startedAtPerf !== null) {
      this.settledRuntimeMs += Math.max(
        0,
        performance.now() - this.startedAtPerf,
      );
      this.startedAtPerf = null;
    }
    this.sandbox = null;
    this.cluster = null;
    if (this.runId) {
      await clearIsolatedTaskRunSandbox(this.runId).catch(() => undefined);
    }
    const killer = this.options.killSandbox ?? defaultKillSandbox;
    if (active && activeCluster) {
      await killer(active, activeCluster).catch(() => undefined);
    }
    if (this.quarantinedSandboxes.length > 0) {
      const quarantined = this.quarantinedSandboxes.splice(0);
      await Promise.all(
        quarantined.map((entry) =>
          killer(entry.sandbox, entry.cluster).catch(() => undefined),
        ),
      );
    }
  }
}

/**
 * Read-only attachment manager for subagents spawned inside an isolated Cloud
 * task. Connects ONLY to the parent's verified isolated sandbox, never falls
 * back to the shared workspace, and never kills the parent's sandbox on exit.
 */
export class AttachedIsolatedTaskSandboxManager implements SandboxManager {
  private sandbox: Sandbox | null = null;
  private healthEpoch = 0;

  constructor(
    private readonly args: {
      sandboxId: string;
      userId: string;
      taskKey: string;
      region?: TriggerRunRegion;
      signal?: AbortSignal;
    },
  ) {}

  beginHealthCheck(): SandboxHealthCheckToken {
    return { epoch: this.healthEpoch, generation: 0 };
  }

  recordHealthFailure(): boolean {
    this.healthEpoch += 1;
    return false;
  }

  resetHealthFailures(): void {}
  isSandboxUnavailable(): boolean {
    return false;
  }
  getSandboxUnavailableMessage(): string | undefined {
    return undefined;
  }
  getSandboxInfo(): SandboxInfo | null {
    return {
      type: "cloud",
      provider: "e2b",
      sandboxVersion: this.sandbox
        ? getE2BSandboxVersion(this.sandbox)
        : CURRENT_E2B_SANDBOX_VERSION,
    };
  }
  setSandbox(): void {}
  getEffectivePreference(): string {
    return "e2b";
  }
  getSandboxType(toolName: string): SandboxType | undefined {
    if (!SANDBOX_ENVIRONMENT_TOOLS.includes(toolName as never)) {
      return undefined;
    }
    return "cloud";
  }

  async getSandbox(): Promise<{ sandbox: AnySandbox }> {
    if (this.sandbox) return { sandbox: this.sandbox };
    const cluster = getE2BClusterRouting(this.args.region).createCluster;
    const info = await Sandbox.getInfo(this.args.sandboxId, {
      ...cluster.connectionOptions,
      signal: this.args.signal,
      requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
    });
    if (
      info.state !== "running" ||
      info.metadata?.purpose !== ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE ||
      info.metadata?.taskUserID !== this.args.userId ||
      info.metadata?.taskId !== this.args.taskKey
    ) {
      throw new Error(
        "Parent isolated Cloud task sandbox is no longer active or failed ownership verification.",
      );
    }
    const connected = await Sandbox.connect(this.args.sandboxId, {
      ...cluster.connectionOptions,
      signal: this.args.signal,
      requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
    });
    this.sandbox = connected;
    return { sandbox: connected };
  }
}
