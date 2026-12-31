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
  cancelPendingTaskNetworkApprovalForRun,
  clearIsolatedTaskRunSandbox,
  deleteChatTaskNetworkState,
  deleteUserTaskNetworkChatsIndex,
  listUserTaskNetworkChatIds,
  readChatTaskNetworkStateStrict,
  recordTaskNetworkDecisionInChatState,
  saveIsolatedTaskRunSandbox,
  updateChatTaskNetworkActiveSandbox,
} from "@/lib/cloud-network/task-store";
import {
  getConfiguredE2BClustersForCleanup,
  getE2BClusterRouting,
  type E2BCluster,
  type E2BClusterConfig,
} from "./e2b-cluster";
import { e2bCostPerMs } from "./e2b-cost";
import {
  E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
  releaseE2BSandboxIdleLeaseBestEffort,
} from "./e2b-lease";
import {
  CLOUD_WORKSPACE_SIZES,
  rememberE2BSandboxBilledResources,
  type WorkspaceResources,
} from "./e2b-workspace-size";
import {
  CURRENT_E2B_SANDBOX_VERSION,
  getE2BSandboxVersion,
} from "./e2b-sandbox-version";
import { markE2BSandboxRequiresWorkerFileRelay } from "./sandbox-types";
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
/** Safety-net retention so orphaned paused isolated sandboxes expire automatically. */
export const ISOLATED_TASK_SANDBOX_PAUSED_RETENTION_MS =
  7 * 24 * 60 * 60 * 1000;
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
  /** Pause heartbeat and shorten idle timeout before Trigger suspends for user input/approval. */
  suspendForWait: () => Promise<void>;
  /** Resume lease handling after Trigger wakes from a wait so the next tool reconnects cleanly. */
  resumeAfterWait: () => void;
  /**
   * Release the verified isolated sandbox to auto-pause at normal run end so
   * files persist across messages in the same chat. Unverified or quarantined
   * sandboxes are still hard-killed.
   */
  releaseIdle: (options?: { skipIdleLeaseShorten?: boolean }) => Promise<void>;
  /** Hard-kill the isolated task sandbox and clear its persisted/run mappings. */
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
  /** Previously persisted isolated sandbox for this chat, if any. */
  initialSandboxId?: string;
  initialSandboxCluster?: E2BCluster;
  initialSandboxRegion?: TriggerRunRegion;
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
  /** Test hook: override E2B Sandbox.getInfo. */
  getSandboxInfo?: (
    sandboxId: string,
    cluster: E2BClusterConfig,
  ) => Promise<Awaited<ReturnType<typeof Sandbox.getInfo>>>;
  /** Test hook: override E2B Sandbox.connect. */
  connectSandbox?: (
    sandboxId: string,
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
 * Dedicated isolated E2B sandbox manager for one Cloud chat/task (HAC-361).
 *
 * Hard isolation invariants:
 * - NEVER touches the user's shared Cloud workspace sandbox or its network rules.
 * - OMITS `metadata.userID` so persistent workspace recovery never adopts this VM.
 * - Applies complete atomic E2B network config + `MANDATORY_DENY_OUT` +
 *   `egressProxy` + `exposeLocalhostPorts: false` on creation, reconnect, and
 *   every live update.
 * - Verifies `sandbox.getInfo()` readback + ownership BEFORE allowing work.
 * - Fails closed and kills the sandbox immediately if verification fails.
 * - Auto-pauses on idle / long waits (`onTimeout: "pause", autoResume: true`) so
 *   files persist across messages and long pauses within the same chat, and
 *   terminates cleanly on chat deletion, workspace deletion, or verification failure.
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
  private persistedSandboxId: string | null;
  private persistedSandboxCluster: E2BCluster | null;
  private persistedSandboxRegion: TriggerRunRegion | undefined;
  private sandboxPersistedToChatState = false;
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
  private waitSuspendCount = 0;
  private startupDurationMs: number | undefined;
  private startedAtPerf: number | null = null;
  private idlePauseRequestedAtPerf: number | null = null;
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
    this.persistedSandboxId = options.initialSandboxId ?? null;
    this.persistedSandboxCluster = options.initialSandboxCluster ?? null;
    this.persistedSandboxRegion = options.initialSandboxRegion;
    this.sandboxPersistedToChatState = Boolean(options.initialSandboxId);
    for (const d of options.policy.allow) this.approved.add(d);
    for (const d of options.initialApprovedDestinations ?? []) {
      this.approved.add(d);
    }
    for (const d of options.initialDeniedDestinations ?? []) {
      this.denied.add(d);
    }
  }

  private requiresWorkerFileRelay(): boolean {
    return this.policy.mode !== "internet";
  }

  private resolvePersistedCluster(): E2BClusterConfig {
    if (this.persistedSandboxCluster === "eu") {
      return getE2BClusterRouting("eu-central-1").createCluster;
    }
    if (this.persistedSandboxCluster === "us") {
      return getE2BClusterRouting("us-east-1").createCluster;
    }
    return getE2BClusterRouting(
      this.persistedSandboxRegion ?? this.options.triggerRegion,
    ).createCluster;
  }

  private settleRunningSegment(nowPerf = performance.now()): void {
    if (this.startedAtPerf !== null) {
      this.settledRuntimeMs += Math.max(0, nowPerf - this.startedAtPerf);
      this.startedAtPerf = null;
    }
  }

  private settleIdlePauseTail(nowPerf = performance.now()): void {
    if (this.idlePauseRequestedAtPerf !== null) {
      const boundedIdleMs = Math.min(
        Math.max(0, nowPerf - this.idlePauseRequestedAtPerf),
        E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
      );
      this.settledRuntimeMs += boundedIdleMs;
      this.idlePauseRequestedAtPerf = null;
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

  async resetSandbox(_reason?: string): Promise<void> {
    this.stopHeartbeat();
    this.settleRunningSegment();
    this.sandbox = null;
    this.verified = false;
  }

  async suspendForWait(): Promise<void> {
    if (this.closed) return;
    this.waitSuspendCount += 1;
    this.stopHeartbeat();
    if (this.pending) {
      await this.pending.catch(() => undefined);
    }
    const active = this.sandbox;
    if (active && !this.closed) {
      const nowPerf = performance.now();
      this.settleRunningSegment(nowPerf);
      this.idlePauseRequestedAtPerf ??= nowPerf;
      await releaseE2BSandboxIdleLeaseBestEffort(active);
    }
  }

  resumeAfterWait(): void {
    if (this.waitSuspendCount > 0) {
      this.waitSuspendCount -= 1;
    }
    if (this.waitSuspendCount > 0 || this.closed) return;
    this.settleIdlePauseTail();
    // Drop the pre-wait SDK handle while keeping persistedSandboxId so the
    // very next tool call reconnects/resumes the paused sandbox and refreshes
    // its lease cleanly instead of failing on a stale connection.
    this.sandbox = null;
    this.verified = false;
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

    const acquisition = this.acquireAndVerifyIsolatedSandbox().finally(() => {
      if (this.pending === acquisition) this.pending = null;
    });
    this.pending = acquisition;
    return acquisition;
  }

  private async adoptLatestPersistedSandboxFromStore(): Promise<void> {
    const latestState = await readChatTaskNetworkStateStrict(this.chatId).catch(
      () => null,
    );
    if (
      latestState &&
      latestState.userId === this.userId &&
      latestState.activeSandboxId &&
      latestState.activeSandboxId !== this.persistedSandboxId
    ) {
      this.persistedSandboxId = latestState.activeSandboxId;
      this.persistedSandboxCluster = latestState.activeSandboxCluster ?? null;
      this.persistedSandboxRegion = latestState.activeSandboxRegion;
    }
  }

  private async acquireAndVerifyIsolatedSandbox(): Promise<{
    sandbox: AnySandbox;
  }> {
    let expiredPriorSandbox = false;
    // Re-read Redis before reconnecting or creating so a parent run (or later
    // sibling subagent) adopts a sandbox created and persisted by a subagent
    // earlier in the same turn instead of spinning up a second isolated VM.
    await this.adoptLatestPersistedSandboxFromStore();
    if (this.persistedSandboxId) {
      const triedSandboxId = this.persistedSandboxId;
      const reconnected =
        await this.reconnectAndVerifyIsolatedSandbox(triedSandboxId);
      if (reconnected) {
        return reconnected;
      }
      expiredPriorSandbox = true;
      // If another concurrent worker replaced the expired sandbox while our
      // reconnect checked it, adopt and reconnect to the replacement.
      await this.adoptLatestPersistedSandboxFromStore();
      if (
        this.persistedSandboxId &&
        this.persistedSandboxId !== triedSandboxId
      ) {
        const replacement = await this.reconnectAndVerifyIsolatedSandbox(
          this.persistedSandboxId,
        );
        if (replacement) {
          return replacement;
        }
      }
    }
    return this.createAndVerifyIsolatedSandbox(expiredPriorSandbox);
  }

  private async reconnectAndVerifyIsolatedSandbox(
    sandboxId: string,
  ): Promise<{ sandbox: AnySandbox } | null> {
    this.options.signal?.throwIfAborted();
    const startPerf = performance.now();
    const cluster = this.resolvePersistedCluster();

    const clearPersistedRef = async () => {
      if (this.persistedSandboxId === sandboxId) {
        this.persistedSandboxId = null;
        this.persistedSandboxCluster = null;
        this.persistedSandboxRegion = undefined;
      }
      await updateChatTaskNetworkActiveSandbox({
        chatId: this.chatId,
        userId: this.userId,
        sandboxId: null,
        expectedCurrentSandboxId: sandboxId,
      }).catch(() => undefined);
    };

    let info: Awaited<ReturnType<typeof Sandbox.getInfo>>;
    try {
      info = this.options.getSandboxInfo
        ? await this.options.getSandboxInfo(sandboxId, cluster)
        : await Sandbox.getInfo(sandboxId, {
            ...cluster.connectionOptions,
            signal: this.options.signal,
            requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
          });
    } catch (error) {
      if (isExpectedMissingResourceCleanupError(error)) {
        await clearPersistedRef();
        return null;
      }
      this.recordInfraError();
      trackTaskNetworkApplied({
        userId: this.userId,
        taskKey: this.taskKey,
        mode: this.policy.mode,
        status: "failed",
        stage: "reconnect",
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

    if (
      info.metadata?.purpose !== ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE ||
      info.metadata?.taskUserID !== this.userId ||
      info.metadata?.taskId !== this.taskKey ||
      (info.metadata?.chatId && info.metadata.chatId !== this.chatId)
    ) {
      await clearPersistedRef();
      this.recordInfraError();
      trackTaskNetworkApplied({
        userId: this.userId,
        taskKey: this.taskKey,
        mode: this.policy.mode,
        status: "failed",
        stage: "readback",
        failureReason: "readback_mismatch",
        destinationCount: this.getApprovedDestinations().length,
        latencyMs: performance.now() - startPerf,
        utcDay: utcDayString(),
        subscription: this.options.subscription,
      });
      throw new TaskNetworkVerificationError(
        "Isolated task sandbox ownership verification failed.",
        "readback_mismatch",
      );
    }

    let regionEgress: ManagedEgress | null;
    try {
      regionEgress = this.resolveRegionEgress(cluster);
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

    const connectOpts = {
      ...cluster.connectionOptions,
      timeoutMs: ISOLATED_TASK_SANDBOX_TTL_MS,
      signal: this.options.signal,
      requestTimeoutMs: CREATE_REQUEST_TIMEOUT_MS,
    };

    let connected: Sandbox;
    try {
      connected = this.options.connectSandbox
        ? await this.options.connectSandbox(sandboxId, connectOpts)
        : await Sandbox.connect(sandboxId, connectOpts);
    } catch (error) {
      if (isExpectedMissingResourceCleanupError(error)) {
        await clearPersistedRef();
        return null;
      }
      this.recordInfraError();
      trackTaskNetworkApplied({
        userId: this.userId,
        taskKey: this.taskKey,
        mode: this.policy.mode,
        status: "failed",
        stage: "reconnect",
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

    markE2BSandboxRequiresWorkerFileRelay(
      connected,
      this.requiresWorkerFileRelay(),
    );
    rememberE2BSandboxBilledResources(connected, this.resources);
    const killConnected = async () => {
      const killer = this.options.killSandbox ?? defaultKillSandbox;
      try {
        await killer(connected, cluster);
      } catch {
        this.quarantinedSandboxes.push({ sandbox: connected, cluster });
      }
    };

    if (this.closed || this.options.signal?.aborted) {
      await releaseE2BSandboxIdleLeaseBestEffort(connected).catch(
        () => undefined,
      );
      throw new Error(
        "Isolated Cloud task was canceled before reconnect completed.",
      );
    }

    let effectiveEgress = regionEgress;
    let expectedNetwork: TaskE2BNetworkConfig;
    let attemptedNetworkWrite = false;
    try {
      const liveInfo = await connected.getInfo({
        signal: this.options.signal,
        requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
      });
      if (
        liveInfo.metadata?.purpose !== ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE ||
        liveInfo.metadata?.taskUserID !== this.userId ||
        liveInfo.metadata?.taskId !== this.taskKey ||
        (liveInfo.metadata?.chatId && liveInfo.metadata.chatId !== this.chatId)
      ) {
        throw new TaskNetworkVerificationError(
          "Isolated task sandbox ownership verification failed.",
          "readback_mismatch",
        );
      }

      if (regionEgress?.attribution) {
        const selected = await selectWorkspaceEgress(
          regionEgress,
          liveInfo.network?.egressProxy,
          this.userId,
          connected.sandboxId,
        );
        effectiveEgress = selected.egress;
      }
      expectedNetwork = desiredTaskE2BNetwork(
        this.policy,
        effectiveEgress,
        this.getApprovedDestinations(),
      );
      if (
        !verifyTaskNetworkReadback(
          liveInfo.network,
          expectedNetwork,
          effectiveEgress,
          cluster.cluster,
        )
      ) {
        attemptedNetworkWrite = true;
        await connected.updateNetwork(expectedNetwork, {
          signal: this.options.signal,
          requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
        });
        const postUpdateInfo = await connected.getInfo({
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
            "Isolated task network rules could not be verified after resuming the sandbox.",
            "readback_mismatch",
          );
        }
      }
    } catch (error) {
      // Only destroy the persisted sandbox on an actual ownership/policy
      // mismatch or an uncertain post-write failure; a transient read-only
      // timeout before any network change should preserve the user's files.
      const mustDestroySandbox =
        error instanceof TaskNetworkVerificationError || attemptedNetworkWrite;
      if (mustDestroySandbox) {
        await killConnected();
        await clearPersistedRef();
      } else {
        await releaseE2BSandboxIdleLeaseBestEffort(connected).catch(
          () => undefined,
        );
      }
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
    this.sandbox = connected;
    this.cluster = cluster;
    this.activeEgress = effectiveEgress;
    this.verified = true;
    this.persistedSandboxId = connected.sandboxId;
    this.persistedSandboxCluster = cluster.cluster;
    this.startupDurationMs ??= durationMs;
    this.startedAtPerf = performance.now();
    this.idlePauseRequestedAtPerf = null;
    this.startHeartbeat(connected);

    const savedReconnect = await updateChatTaskNetworkActiveSandbox({
      chatId: this.chatId,
      userId: this.userId,
      sandboxId: connected.sandboxId,
      cluster: cluster.cluster,
      region: this.persistedSandboxRegion ?? this.options.triggerRegion,
      verified: true,
    }).catch(() => null);
    if (savedReconnect?.activeSandboxId === connected.sandboxId) {
      this.sandboxPersistedToChatState = true;
    }

    if (this.runId) {
      await saveIsolatedTaskRunSandbox({
        sandboxId: connected.sandboxId,
        userId: this.userId,
        chatId: this.chatId,
        runId: this.runId,
        taskKey: this.taskKey,
        cluster: cluster.cluster,
        region: this.persistedSandboxRegion ?? this.options.triggerRegion,
        mode: this.policy.mode,
        createdAtMs: Date.now(),
      }).catch(() => undefined);
    }

    this.options.setSandboxCallback?.(connected);
    this.options.onBoot?.({
      path: "reuse_existing",
      duration_ms: Math.round(durationMs),
      create_attempts: 0,
    });

    trackTaskNetworkApplied({
      userId: this.userId,
      taskKey: this.taskKey,
      mode: this.policy.mode,
      status: "verified",
      stage: "reconnect",
      failureReason: "none",
      destinationCount: this.getApprovedDestinations().length,
      latencyMs: durationMs,
      utcDay: utcDayString(),
      subscription: this.options.subscription,
    });

    return { sandbox: connected };
  }

  private async createAndVerifyIsolatedSandbox(afterExpired = false): Promise<{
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
      lifecycle: {
        onTimeout: "pause" as const,
        autoResume: true,
        pausedRetentionMs: ISOLATED_TASK_SANDBOX_PAUSED_RETENTION_MS,
      },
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

    markE2BSandboxRequiresWorkerFileRelay(
      created,
      this.requiresWorkerFileRelay(),
    );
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
    this.persistedSandboxId = created.sandboxId;
    this.persistedSandboxCluster = cluster.cluster;
    this.persistedSandboxRegion = this.options.triggerRegion;
    this.startupDurationMs = durationMs;
    this.startedAtPerf = performance.now();
    this.idlePauseRequestedAtPerf = null;
    this.startHeartbeat(created);

    const savedCreated = await updateChatTaskNetworkActiveSandbox({
      chatId: this.chatId,
      userId: this.userId,
      sandboxId: created.sandboxId,
      cluster: cluster.cluster,
      region: this.options.triggerRegion,
      verified: true,
    }).catch(() => null);
    this.sandboxPersistedToChatState =
      savedCreated?.activeSandboxId === created.sandboxId;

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
      path: afterExpired ? "create_after_expired" : "create_fresh",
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
      // Wait for any in-flight sandbox creation/reconnect to settle so approvals
      // granted during startup are applied live to the VM rather than dropped.
      if (this.pending) {
        await this.pending.catch(() => undefined);
      }
      // If the sandbox paused while waiting for the user's approval decision,
      // reconnect it first so the live atomic network update and readback run
      // against the resumed VM.
      if (!this.sandbox && this.persistedSandboxId && !this.closed) {
        try {
          await this.reconnectAndVerifyIsolatedSandbox(this.persistedSandboxId);
        } catch {
          return {
            verified: false,
            error:
              "Could not reconnect the isolated task sandbox to apply the network update; destination remains blocked.",
          };
        }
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
        this.settleRunningSegment();
        this.sandbox = null;
        this.cluster = null;
        this.verified = false;
        if (this.persistedSandboxId === active.sandboxId) {
          this.persistedSandboxId = null;
          this.persistedSandboxCluster = null;
          this.persistedSandboxRegion = undefined;
        }
        await updateChatTaskNetworkActiveSandbox({
          chatId: this.chatId,
          userId: this.userId,
          sandboxId: null,
          verified: false,
        }).catch(() => undefined);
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
    const nowPerf = performance.now();
    const runningMs =
      this.startedAtPerf !== null
        ? Math.max(0, nowPerf - this.startedAtPerf)
        : 0;
    const pendingIdleTailMs =
      this.idlePauseRequestedAtPerf !== null
        ? Math.min(
            Math.max(0, nowPerf - this.idlePauseRequestedAtPerf),
            E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
          )
        : 0;
    const runtimeMs = this.settledRuntimeMs + runningMs + pendingIdleTailMs;
    return {
      runtimeMs,
      costDollars: runtimeMs * e2bCostPerMs(this.resources),
    };
  }

  async releaseIdle(options?: {
    skipIdleLeaseShorten?: boolean;
  }): Promise<void> {
    this.closed = true;
    this.stopHeartbeat();
    if (this.pending) {
      await this.pending.catch(() => undefined);
    }
    const active = this.sandbox;
    const activeCluster = this.cluster;
    const wasVerified = this.verified;
    const nowPerf = performance.now();
    this.settleRunningSegment(nowPerf);
    this.settleIdlePauseTail(nowPerf);
    this.sandbox = null;
    this.cluster = null;
    if (this.runId) {
      await clearIsolatedTaskRunSandbox(this.runId).catch(() => undefined);
    }
    const killer = this.options.killSandbox ?? defaultKillSandbox;
    if (active && activeCluster) {
      if (wasVerified && this.sandboxPersistedToChatState) {
        if (!options?.skipIdleLeaseShorten) {
          await releaseE2BSandboxIdleLeaseBestEffort(active).catch(
            () => undefined,
          );
        }
      } else {
        if (this.persistedSandboxId === active.sandboxId) {
          this.persistedSandboxId = null;
          this.persistedSandboxCluster = null;
          this.persistedSandboxRegion = undefined;
        }
        this.sandboxPersistedToChatState = false;
        await updateChatTaskNetworkActiveSandbox({
          chatId: this.chatId,
          userId: this.userId,
          sandboxId: null,
          verified: false,
          expectedCurrentSandboxId: active.sandboxId,
        }).catch(() => undefined);
        await killer(active, activeCluster).catch(() => undefined);
      }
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

  async cleanup(): Promise<void> {
    this.closed = true;
    this.stopHeartbeat();
    if (this.pending) {
      await this.pending.catch(() => undefined);
    }
    const active = this.sandbox;
    const activeCluster = this.cluster;
    const nowPerf = performance.now();
    this.settleRunningSegment(nowPerf);
    this.settleIdlePauseTail(nowPerf);
    this.sandbox = null;
    this.cluster = null;
    this.persistedSandboxId = null;
    this.persistedSandboxCluster = null;
    this.persistedSandboxRegion = undefined;
    await updateChatTaskNetworkActiveSandbox({
      chatId: this.chatId,
      userId: this.userId,
      sandboxId: null,
      verified: false,
    }).catch(() => undefined);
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
 * Cancel any still-pending Ask approval for this chat/run and complete its
 * Trigger wait token so a late Allow click cannot succeed after stop/delete.
 */
export async function cancelPendingTaskNetworkApprovalAndToken(args: {
  chatId: string;
  userId: string;
  runId?: string;
}): Promise<boolean> {
  const canceled = await cancelPendingTaskNetworkApprovalForRun(args).catch(
    () => null,
  );
  if (!canceled) return false;
  const { wait } = await import("@trigger.dev/sdk");
  await wait
    .completeToken(canceled.tokenId, {
      decision: "canceled",
      decidedAtMs: canceled.decidedAtMs ?? Date.now(),
    })
    .catch(() => undefined);
  return true;
}

async function killSandboxByIdAcrossClusters(
  sandboxId: string,
  preferredCluster?: E2BCluster,
): Promise<boolean> {
  const configured = getConfiguredE2BClustersForCleanup();
  const preferred = preferredCluster
    ? configured.filter((c) => c.cluster === preferredCluster)
    : configured;
  const targets = preferred.length > 0 ? preferred : configured;
  for (const cluster of targets) {
    try {
      if (cluster.connectionOptions) {
        await Sandbox.kill(sandboxId, cluster.connectionOptions);
      } else {
        await Sandbox.kill(sandboxId);
      }
      return true;
    } catch (error) {
      if (isExpectedMissingResourceCleanupError(error)) {
        return true;
      }
    }
  }
  return false;
}

async function listAndKillIsolatedTaskSandboxes(args: {
  userId: string;
  chatId?: string;
}): Promise<{ allSucceeded: boolean; killedIds: Set<string> }> {
  const killedIds = new Set<string>();
  if (typeof Sandbox.list !== "function") {
    return { allSucceeded: true, killedIds };
  }
  let allSucceeded = true;
  const metadata: Record<string, string> = {
    purpose: ISOLATED_CLOUD_TASK_SANDBOX_PURPOSE,
    taskUserID: args.userId,
    ...(args.chatId ? { chatId: args.chatId } : {}),
  };
  for (const cluster of getConfiguredE2BClustersForCleanup()) {
    try {
      const paginator = Sandbox.list({
        ...cluster.connectionOptions,
        query: {
          metadata,
          state: ["running", "paused"],
        },
      });
      const seen = new Set<string>();
      do {
        const items = await paginator.nextItems();
        for (const item of items) {
          if (!item?.sandboxId || seen.has(item.sandboxId)) continue;
          seen.add(item.sandboxId);
          try {
            if (cluster.connectionOptions) {
              await Sandbox.kill(item.sandboxId, cluster.connectionOptions);
            } else {
              await Sandbox.kill(item.sandboxId);
            }
            killedIds.add(item.sandboxId);
          } catch (error) {
            if (isExpectedMissingResourceCleanupError(error)) {
              killedIds.add(item.sandboxId);
            } else {
              allSucceeded = false;
            }
          }
        }
      } while (paginator.hasNext);
    } catch {
      allSucceeded = false;
    }
  }
  return { allSucceeded, killedIds };
}

/**
 * Best-effort server cleanup when a chat is deleted: terminates all persisted
 * or paused isolated task sandboxes owned by that chat/user, cancels any
 * pending approval, and deletes the chat's task-network Redis keys.
 */
export async function cleanupIsolatedTaskStateForDeletedChat(args: {
  chatId: string;
  userId: string;
}): Promise<void> {
  await cancelPendingTaskNetworkApprovalAndToken({
    chatId: args.chatId,
    userId: args.userId,
  }).catch(() => undefined);

  let state: Awaited<ReturnType<typeof readChatTaskNetworkStateStrict>>;
  try {
    state = await readChatTaskNetworkStateStrict(args.chatId);
  } catch {
    // Preserve the Redis cleanup record on read failures so any persisted
    // activeSandboxId is not orphaned before termination can be confirmed.
    return;
  }
  if (state && state.userId !== args.userId) {
    return;
  }

  const listCleanup = await listAndKillIsolatedTaskSandboxes({
    userId: args.userId,
    chatId: args.chatId,
  });

  let activeSandboxTerminated = true;
  if (
    state?.activeSandboxId &&
    !listCleanup.killedIds.has(state.activeSandboxId)
  ) {
    activeSandboxTerminated = await killSandboxByIdAcrossClusters(
      state.activeSandboxId,
      state.activeSandboxCluster,
    );
  }

  if (listCleanup.allSucceeded && activeSandboxTerminated) {
    await deleteChatTaskNetworkState(args.chatId, args.userId);
  }
}

/**
 * Server cleanup for bulk "Delete all chats": terminates every running or
 * paused isolated task sandbox owned by `userId`, cancels pending approvals,
 * and removes all saved per-chat task-network Redis records for that user.
 */
export async function cleanupAllIsolatedTaskStatesForUser(args: {
  userId: string;
}): Promise<void> {
  const trackedChatIds = await listUserTaskNetworkChatIds(args.userId);
  for (const chatId of trackedChatIds) {
    await cancelPendingTaskNetworkApprovalAndToken({
      chatId,
      userId: args.userId,
    }).catch(() => undefined);
  }

  const listCleanup = await listAndKillIsolatedTaskSandboxes({
    userId: args.userId,
  });

  let allChatsCleared = listCleanup.allSucceeded;
  for (const chatId of trackedChatIds) {
    let state: Awaited<ReturnType<typeof readChatTaskNetworkStateStrict>>;
    try {
      state = await readChatTaskNetworkStateStrict(chatId);
    } catch {
      allChatsCleared = false;
      continue;
    }
    if (state && state.userId !== args.userId) {
      continue;
    }
    let chatSandboxTerminated = true;
    if (
      state?.activeSandboxId &&
      !listCleanup.killedIds.has(state.activeSandboxId)
    ) {
      chatSandboxTerminated = await killSandboxByIdAcrossClusters(
        state.activeSandboxId,
        state.activeSandboxCluster,
      );
    }
    if (listCleanup.allSucceeded && chatSandboxTerminated) {
      await deleteChatTaskNetworkState(chatId, args.userId);
    } else {
      allChatsCleared = false;
    }
  }

  if (allChatsCleared) {
    await deleteUserTaskNetworkChatsIndex(args.userId);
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
      mode?: IsolatedTaskNetworkMode;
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
  async resetSandbox(): Promise<void> {
    this.sandbox = null;
  }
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
      (info.state !== "running" && info.state !== "paused") ||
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
      timeoutMs: ISOLATED_TASK_SANDBOX_TTL_MS,
      signal: this.args.signal,
      requestTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
    });
    if (this.args.mode !== undefined && this.args.mode !== "internet") {
      markE2BSandboxRequiresWorkerFileRelay(connected, true);
    }
    this.sandbox = connected;
    return { sandbox: connected };
  }
}
