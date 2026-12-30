import { Sandbox } from "@e2b/code-interpreter";
import { BROWSER_SESSION_MAX_LIFETIME_MS } from "@/lib/ai/browser-handoff/constants";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import {
  desiredE2BNetwork,
  managedEgressForCluster,
  resolveManagedEgress,
  type ManagedEgress,
} from "@/lib/cloud-network/managed-egress";
import {
  CloudNetworkOfflineError,
  DEFAULT_NETWORK_POLICY,
} from "@/lib/cloud-network/policy";
import { readNetworkSettings } from "@/lib/cloud-network/service";
import {
  verifyTaskNetworkReadback,
  type TaskE2BNetworkConfig,
} from "@/lib/cloud-network/task-policy";
import type { IsolatedTaskNetworkController } from "./isolated-task-sandbox";
import { hasSavedLoginRuntimeIsolation } from "@/lib/security/saved-login-runtime-isolation";
import { getE2BClusterRouting, type E2BClusterConfig } from "./e2b-cluster";
import { e2bCostPerMs } from "./e2b-cost";
import { resolveE2BTemplateBuild } from "./e2b-template-build";
import {
  CLOUD_WORKSPACE_SIZES,
  rememberE2BSandboxBilledResources,
  type WorkspaceResources,
} from "./e2b-workspace-size";

/**
 * Distinct sandbox purpose tag. Ephemeral browser sandboxes intentionally omit
 * `metadata.userID` so persistent workspace discovery (`listWorkspaceInventory`)
 * never adopts or collides with them, while browser preview verifies
 * `metadata.purpose === ISOLATED_BROWSER_SANDBOX_PURPOSE` and
 * `metadata.browserUserID === session.userId`.
 */
export const ISOLATED_BROWSER_SANDBOX_PURPOSE = "saved_login_browser";

/** Default sliding TTL per lease renewal; auto-kills if worker dies. */
export const ISOLATED_BROWSER_SANDBOX_TTL_MS = 15 * 60 * 1000;

/** Hard maximum lifetime for one ephemeral browser sandbox. */
export const ISOLATED_BROWSER_SANDBOX_MAX_LIFETIME_MS = Math.min(
  BROWSER_SESSION_MAX_LIFETIME_MS,
  60 * 60 * 1000,
);

// E2B rounds timeouts up to seconds. Round down before sending a lease so
// the provider cannot round it past the configured limit.
function wholeSecondsMs(ms: number): number {
  return Math.floor(ms / 1_000) * 1_000;
}

export type IsolatedBrowserSandboxUsage = {
  runtimeMs: number;
  costDollars: number;
};

export type IsolatedBrowserSandboxCreateArgs = {
  userId: string;
  template: string;
  cluster: E2BClusterConfig;
  timeoutMs: number;
  metadata: Record<string, string>;
  resources: WorkspaceResources;
};

export type IsolatedBrowserSandboxOptions = {
  userId: string;
  resolveTemplateBuild?: typeof resolveE2BTemplateBuild;
  runId?: string;
  triggerRegion?: TriggerRunRegion;
  ttlMs?: number;
  maxLifetimeMs?: number;
  resources?: WorkspaceResources;
  nowPerf?: () => number;
  nowWall?: () => number;
  createSandbox?: (args: IsolatedBrowserSandboxCreateArgs) => Promise<Sandbox>;
  killSandbox?: (sandbox: Sandbox, cluster: E2BClusterConfig) => Promise<void>;
  /** Isolated per-task network controller (HAC-361); enforces task policy on browser VM too. */
  taskNetwork?: IsolatedTaskNetworkController;
};

async function prepareSandboxCreation(
  args: IsolatedBrowserSandboxCreateArgs,
  resolveBuild = resolveE2BTemplateBuild,
  taskNetwork?: IsolatedTaskNetworkController,
): Promise<{
  create: () => Promise<Sandbox>;
  expectedTaskNetwork?: TaskE2BNetworkConfig;
  expectedTaskEgress?: ManagedEgress | null;
}> {
  if (taskNetwork) {
    // Refuse protected browser creation when task policy blocks all outbound traffic.
    if (taskNetwork.policy.mode === "offline") {
      taskNetwork.recordDeniedAccess();
      throw new CloudNetworkOfflineError();
    }
    const { network, egress } = await taskNetwork.buildDesiredNetworkForCluster(
      args.cluster,
    );
    if (
      (taskNetwork.policy.mode === "restricted" ||
        taskNetwork.policy.mode === "ask_before_connecting") &&
      network.allowOut.length === 0
    ) {
      taskNetwork.recordDeniedAccess();
      throw new CloudNetworkOfflineError();
    }
    const { template } = await resolveBuild(
      args.template,
      args.cluster.connectionOptions,
    );
    return {
      expectedTaskNetwork: network,
      expectedTaskEgress: egress,
      create: () =>
        Sandbox.create(template, {
          ...args.cluster.connectionOptions,
          network,
          retries: 0,
          timeoutMs: args.timeoutMs,
          lifecycle: { onTimeout: "kill", autoResume: false },
          secure: true,
          metadata: args.metadata,
        }),
    };
  }
  const egress = managedEgressForCluster(
    resolveManagedEgress(args.userId),
    args.cluster.cluster,
  );
  const settings = await readNetworkSettings(args.userId);
  // Every page would only time out, so refuse before paying for a VM.
  if (settings?.policy.mode === "offline") throw new CloudNetworkOfflineError();
  const { template } = await resolveBuild(
    args.template,
    args.cluster.connectionOptions,
  );
  return {
    create: () =>
      Sandbox.create(template, {
        ...args.cluster.connectionOptions,
        network: {
          ...desiredE2BNetwork(
            settings?.policy ?? DEFAULT_NETWORK_POLICY,
            egress,
          ),
          // envd >= 0.12.0. Older builds must refuse creation. The takeover
          // relay binds to all interfaces, so it remains reachable.
          exposeLocalhostPorts: false,
        },
        retries: 0,
        timeoutMs: args.timeoutMs,
        lifecycle: { onTimeout: "kill", autoResume: false },
        secure: true,
        metadata: args.metadata,
      }),
  };
}

async function defaultKillSandbox(
  sandbox: Sandbox,
  cluster: E2BClusterConfig,
): Promise<void> {
  if (typeof sandbox.kill === "function") {
    await sandbox.kill();
    return;
  }
  if (cluster.connectionOptions) {
    await Sandbox.kill(sandbox.sandboxId, cluster.connectionOptions);
  } else {
    await Sandbox.kill(sandbox.sandboxId);
  }
}

/**
 * Lazy, ephemeral E2B sandbox dedicated to protected saved-login browsing.
 * Created only when a run loads a saved login or starts a protected sign-in /
 * sign-in-and-save flow, bounded by a TTL, hard-killed at run end, and billed
 * into the run's e2bCostDollars.
 */
export class IsolatedBrowserSandboxManager {
  private readonly ttlMs: number;
  private readonly maxLifetimeMs: number;
  private readonly resources: WorkspaceResources;
  private readonly nowPerf: () => number;
  private readonly nowWall: () => number;
  private readonly killSandboxFn: (
    sandbox: Sandbox,
    cluster: E2BClusterConfig,
  ) => Promise<void>;

  private sandbox: Sandbox | null = null;
  private cluster: E2BClusterConfig | null = null;
  private taskEgress: ManagedEgress | null = null;
  private pending: Promise<Sandbox> | null = null;
  private startedAtPerf: number | null = null;
  private leaseExpiresAtPerf = 0;
  private hardDeadlinePerf = 0;
  private expiresAtWall: number | null = null;
  private settledRuntimeMs = 0;
  private closed = false;
  private killPromise: Promise<void> | null = null;

  constructor(private readonly options: IsolatedBrowserSandboxOptions) {
    const ttlMs = options.ttlMs ?? ISOLATED_BROWSER_SANDBOX_TTL_MS;
    const maxLifetimeMs =
      options.maxLifetimeMs ?? ISOLATED_BROWSER_SANDBOX_MAX_LIFETIME_MS;
    if (
      !Number.isSafeInteger(ttlMs) ||
      ttlMs < 1_000 ||
      !Number.isSafeInteger(maxLifetimeMs) ||
      maxLifetimeMs < 1_000
    ) {
      throw new RangeError(
        "Sandbox durations must be integer milliseconds of at least one second.",
      );
    }
    this.maxLifetimeMs = Math.min(
      maxLifetimeMs,
      ISOLATED_BROWSER_SANDBOX_MAX_LIFETIME_MS,
    );
    this.ttlMs = wholeSecondsMs(Math.min(ttlMs, this.maxLifetimeMs));
    this.resources = options.resources ?? CLOUD_WORKSPACE_SIZES.standard;
    this.nowPerf = options.nowPerf ?? (() => performance.now());
    this.nowWall = options.nowWall ?? (() => Date.now());
    this.killSandboxFn = options.killSandbox ?? defaultKillSandbox;
    this.options.taskNetwork?.attachBrowserSync({
      syncTaskNetwork: async (buildExpected, verify) => {
        await this.syncTaskNetwork(buildExpected, verify);
      },
      killOnNetworkFailure: async () => {
        await this.kill();
      },
    });
  }

  /**
   * Synchronize a live `ask_before_connecting` network expansion onto an
   * active protected browser sandbox using the browser VM's own egress
   * identity, then verify live `getInfo()` readback.
   */
  async syncTaskNetwork(
    buildExpected: (egress: ManagedEgress | null) => TaskE2BNetworkConfig,
    verify: (
      actual: Awaited<ReturnType<Sandbox["getInfo"]>>["network"],
      expected: TaskE2BNetworkConfig,
      egress: ManagedEgress | null,
      cluster: E2BClusterConfig["cluster"],
    ) => boolean,
  ): Promise<void> {
    if (this.closed || !this.sandbox || !this.cluster) return;
    const active = this.sandbox;
    const cluster = this.cluster;
    const expected = buildExpected(this.taskEgress);
    await active.updateNetwork(expected, { requestTimeoutMs: 15_000 });
    const info = await active.getInfo({ requestTimeoutMs: 15_000 });
    if (!verify(info.network, expected, this.taskEgress, cluster.cluster)) {
      throw new Error("Protected browser network readback mismatch");
    }
  }

  get active(): boolean {
    return this.currentSandbox !== null;
  }

  get currentSandbox(): Sandbox | null {
    return this.closed || this.remainingLifetimeMs() <= 0 ? null : this.sandbox;
  }

  get expiresAt(): number | null {
    return this.expiresAtWall;
  }

  private runningTimeMs(): number {
    if (this.startedAtPerf === null) return 0;
    const end = Math.min(
      this.nowPerf(),
      this.leaseExpiresAtPerf,
      this.hardDeadlinePerf,
    );
    return Math.max(0, end - this.startedAtPerf);
  }

  private settleRunningTime(): void {
    this.settledRuntimeMs += this.runningTimeMs();
    this.startedAtPerf = null;
  }

  /** Lazily creates the isolated browser VM on first protected use. */
  async acquire(signal?: AbortSignal): Promise<Sandbox> {
    if (!hasSavedLoginRuntimeIsolation()) {
      throw new Error("Protected browser runtime is not enabled.");
    }
    signal?.throwIfAborted();
    if (this.closed) {
      throw new Error("Protected browser session has ended.");
    }
    if (this.sandbox) {
      const sandbox = this.sandbox;
      await this.renewLease().catch(() => undefined);
      signal?.throwIfAborted();
      if (this.remainingLifetimeMs() <= 0) {
        await this.releaseExpired();
        throw new Error("Protected browser session expired.");
      }
      if (this.closed || this.sandbox !== sandbox) {
        throw new Error("Protected browser session has ended.");
      }
      return sandbox;
    }
    if (this.pending) {
      return this.pending;
    }

    const cluster = getE2BClusterRouting(
      this.options.triggerRegion,
    ).createCluster;
    const initialTimeoutMs = this.ttlMs;
    const metadata: Record<string, string> = {
      purpose: ISOLATED_BROWSER_SANDBOX_PURPOSE,
      browserUserID: this.options.userId,
      template: cluster.template,
      secure: "true",
      e2bCluster: cluster.cluster,
      ...(this.options.runId ? { runId: this.options.runId } : {}),
    };

    const creation = (async () => {
      const args = {
        userId: this.options.userId,
        template: cluster.template,
        cluster,
        timeoutMs: initialTimeoutMs,
        metadata,
        resources: this.resources,
      };
      const { createSandbox, resolveTemplateBuild, taskNetwork } = this.options;
      const prepared = createSandbox
        ? { create: () => createSandbox(args) }
        : await prepareSandboxCreation(args, resolveTemplateBuild, taskNetwork);
      signal?.throwIfAborted();
      if (this.closed) throw new Error("Protected browser session has ended.");
      const requestedAt = this.nowPerf();
      const created = await prepared.create();
      // Failed creation attempts cost nothing. Settle the successful round
      // trip once, separately from the live VM's sliding lease.
      const createdAtPerf = this.nowPerf();
      this.settledRuntimeMs += Math.max(0, createdAtPerf - requestedAt);
      const createdAtWall = this.nowWall();
      rememberE2BSandboxBilledResources(created, this.resources);

      if (prepared.expectedTaskNetwork) {
        let verified = false;
        try {
          const readback = await created.getInfo({
            signal,
            requestTimeoutMs: 15_000,
          });
          verified = verifyTaskNetworkReadback(
            readback.network,
            prepared.expectedTaskNetwork,
            prepared.expectedTaskEgress ?? null,
            cluster.cluster,
          );
        } catch {
          verified = false;
        }
        if (!verified) {
          this.settledRuntimeMs += Math.max(0, this.nowPerf() - createdAtPerf);
          await this.killSandboxFn(created, cluster).catch(() => undefined);
          throw new Error(
            "Protected browser network policy could not be verified.",
          );
        }
      }

      if (this.closed || signal?.aborted) {
        this.settledRuntimeMs += Math.max(0, this.nowPerf() - createdAtPerf);
        await this.killSandboxFn(created, cluster).catch(() => undefined);
        signal?.throwIfAborted();
        throw new Error("Protected browser session has ended.");
      }

      this.sandbox = created;
      this.cluster = cluster;
      this.taskEgress = prepared.expectedTaskEgress ?? null;
      this.startedAtPerf = createdAtPerf;
      this.leaseExpiresAtPerf = createdAtPerf + initialTimeoutMs;
      this.hardDeadlinePerf = createdAtPerf + this.maxLifetimeMs;
      this.expiresAtWall = createdAtWall + this.maxLifetimeMs;
      return created;
    })();

    this.pending = creation;
    try {
      return await creation;
    } finally {
      if (this.pending === creation) this.pending = null;
    }
  }

  /** Only a live lease can use the remaining hard lifetime for renewal. */
  private remainingLifetimeMs(now = this.nowPerf()): number {
    if (now >= this.leaseExpiresAtPerf) return 0;
    return Math.max(0, Math.floor(this.hardDeadlinePerf - now));
  }

  /** Renews the sliding TTL up to the hard lifetime ceiling. */
  async renewLease(): Promise<void> {
    if (this.closed || !this.sandbox) return;
    const now = this.nowPerf();
    const remaining = this.remainingLifetimeMs(now);
    if (remaining <= 0) return;
    const nextTimeoutMs = Math.min(this.ttlMs, wholeSecondsMs(remaining));
    const deadline = now + nextTimeoutMs;
    if (deadline < this.leaseExpiresAtPerf) return;
    const sandbox = this.sandbox;
    if (typeof sandbox.setTimeout === "function") {
      await sandbox.setTimeout(nextTimeoutMs);
      if (!this.closed && this.sandbox === sandbox) {
        // Concurrent renewals may complete out of order.
        this.leaseExpiresAtPerf = Math.max(this.leaseExpiresAtPerf, deadline);
      }
    }
  }

  /** Runtime and dollar cost of the ephemeral browser VM; zero if never started. */
  getUsage(): IsolatedBrowserSandboxUsage {
    const runtimeMs = this.settledRuntimeMs + this.runningTimeMs();
    return {
      runtimeMs,
      costDollars: runtimeMs * e2bCostPerMs(this.resources),
    };
  }

  /** Retire an expired VM without ending the run or clearing its build pin. */
  async releaseExpired(): Promise<void> {
    if (!this.closed && this.sandbox && !this.active) await this.killOnce();
  }

  /** Drop a failed first open without closing the run or a later VM. */
  async releaseUnused(sandbox: Sandbox): Promise<void> {
    if (!this.closed && this.sandbox === sandbox) await this.killOnce();
  }

  /** Hard-kills the ephemeral browser VM and settles its billable runtime. */
  kill(): Promise<void> {
    this.closed = true;
    this.options.taskNetwork?.attachBrowserSync(null);
    this.killPromise ??= this.killOnce();
    return this.killPromise;
  }

  private async killOnce(): Promise<void> {
    const pending = this.pending;
    if (pending) {
      await pending.catch(() => undefined);
    }
    const activeSandbox = this.sandbox;
    const activeCluster = this.cluster;
    this.settleRunningTime();
    this.sandbox = null;
    this.cluster = null;
    if (!activeSandbox || !activeCluster) return;
    let result: "killed" | "failed" = "killed";
    try {
      await this.killSandboxFn(activeSandbox, activeCluster);
    } catch {
      result = "failed";
      console.warn("[isolated-browser-sandbox] kill incomplete");
    } finally {
      try {
        console.info(
          JSON.stringify({
            event: "isolated_browser_sandbox_killed",
            diagnostic_version: 1,
            result,
            runtime_ms: Math.round(this.settledRuntimeMs),
            ...(this.options.runId
              ? { trigger_run_id: this.options.runId }
              : {}),
            ...(activeSandbox.sandboxId
              ? { sandbox_id: activeSandbox.sandboxId }
              : {}),
          }),
        );
      } catch {
        // Diagnostics never change kill settlement.
      }
    }
  }
}
