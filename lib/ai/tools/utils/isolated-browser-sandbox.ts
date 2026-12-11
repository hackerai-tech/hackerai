import { Sandbox } from "@e2b/code-interpreter";
import { BROWSER_SESSION_MAX_LIFETIME_MS } from "@/lib/ai/browser-handoff/constants";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import { hasSavedLoginRuntimeIsolation } from "@/lib/security/saved-login-runtime-isolation";
import { getE2BClusterRouting, type E2BClusterConfig } from "./e2b-cluster";
import { e2bCostPerMs } from "./e2b-cost";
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

export type IsolatedBrowserSandboxUsage = {
  runtimeMs: number;
  costDollars: number;
};

export type IsolatedBrowserSandboxCreateArgs = {
  template: string;
  cluster: E2BClusterConfig;
  timeoutMs: number;
  metadata: Record<string, string>;
  resources: WorkspaceResources;
};

export type IsolatedBrowserSandboxOptions = {
  userId: string;
  runId?: string;
  triggerRegion?: TriggerRunRegion;
  ttlMs?: number;
  maxLifetimeMs?: number;
  resources?: WorkspaceResources;
  nowPerf?: () => number;
  nowWall?: () => number;
  createSandbox?: (args: IsolatedBrowserSandboxCreateArgs) => Promise<Sandbox>;
  killSandbox?: (sandbox: Sandbox, cluster: E2BClusterConfig) => Promise<void>;
};

async function defaultCreateSandbox(
  args: IsolatedBrowserSandboxCreateArgs,
): Promise<Sandbox> {
  return Sandbox.create(args.template, {
    ...args.cluster.connectionOptions,
    retries: 0,
    timeoutMs: args.timeoutMs,
    lifecycle: { onTimeout: "kill", autoResume: false },
    secure: true,
    metadata: args.metadata,
  });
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
  private readonly createSandboxFn: (
    args: IsolatedBrowserSandboxCreateArgs,
  ) => Promise<Sandbox>;
  private readonly killSandboxFn: (
    sandbox: Sandbox,
    cluster: E2BClusterConfig,
  ) => Promise<void>;

  private sandbox: Sandbox | null = null;
  private cluster: E2BClusterConfig | null = null;
  private pending: Promise<Sandbox> | null = null;
  private startedAtPerf: number | null = null;
  private expiresAtWall: number | null = null;
  private settledRuntimeMs = 0;
  private closed = false;
  private killPromise: Promise<void> | null = null;

  constructor(private readonly options: IsolatedBrowserSandboxOptions) {
    this.ttlMs = Math.max(
      1_000,
      options.ttlMs ?? ISOLATED_BROWSER_SANDBOX_TTL_MS,
    );
    this.maxLifetimeMs = Math.max(
      this.ttlMs,
      Math.min(
        BROWSER_SESSION_MAX_LIFETIME_MS,
        options.maxLifetimeMs ?? ISOLATED_BROWSER_SANDBOX_MAX_LIFETIME_MS,
      ),
    );
    this.resources = options.resources ?? CLOUD_WORKSPACE_SIZES.standard;
    this.nowPerf = options.nowPerf ?? (() => performance.now());
    this.nowWall = options.nowWall ?? (() => Date.now());
    this.createSandboxFn = options.createSandbox ?? defaultCreateSandbox;
    this.killSandboxFn = options.killSandbox ?? defaultKillSandbox;
  }

  get active(): boolean {
    return this.sandbox !== null && !this.closed;
  }

  get currentSandbox(): Sandbox | null {
    return this.closed ? null : this.sandbox;
  }

  get expiresAt(): number | null {
    return this.expiresAtWall;
  }

  private settleRunningTime(): void {
    if (this.startedAtPerf === null) return;
    this.settledRuntimeMs += Math.max(0, this.nowPerf() - this.startedAtPerf);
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
      const remaining = this.remainingLifetimeMs();
      if (remaining <= 0) {
        await this.kill();
        throw new Error("Protected browser session expired.");
      }
      await this.renewLease().catch(() => undefined);
      return this.sandbox;
    }
    if (this.pending) {
      return this.pending;
    }

    const cluster = getE2BClusterRouting(
      this.options.triggerRegion,
    ).createCluster;
    const initialTimeoutMs = Math.min(this.ttlMs, this.maxLifetimeMs);
    const metadata: Record<string, string> = {
      purpose: ISOLATED_BROWSER_SANDBOX_PURPOSE,
      browserUserID: this.options.userId,
      template: cluster.template,
      secure: "true",
      e2bCluster: cluster.cluster,
      ...(this.options.runId ? { runId: this.options.runId } : {}),
    };

    const creation = (async () => {
      const created = await this.createSandboxFn({
        template: cluster.template,
        cluster,
        timeoutMs: initialTimeoutMs,
        metadata,
        resources: this.resources,
      });
      const createdAtPerf = this.nowPerf();
      const createdAtWall = this.nowWall();
      rememberE2BSandboxBilledResources(created, this.resources);

      if (this.closed || signal?.aborted) {
        this.settledRuntimeMs += Math.max(0, this.nowPerf() - createdAtPerf);
        await this.killSandboxFn(created, cluster).catch(() => undefined);
        signal?.throwIfAborted();
        throw new Error("Protected browser session has ended.");
      }

      this.sandbox = created;
      this.cluster = cluster;
      this.startedAtPerf = createdAtPerf;
      this.expiresAtWall = createdAtWall + this.maxLifetimeMs;
      return created;
    })();

    this.pending = creation;
    void creation.finally(() => {
      if (this.pending === creation) this.pending = null;
    });
    return creation;
  }

  private remainingLifetimeMs(): number {
    if (this.expiresAtWall === null) return 0;
    return Math.max(0, this.expiresAtWall - this.nowWall());
  }

  /** Renews the sliding TTL up to the hard lifetime ceiling. */
  async renewLease(): Promise<void> {
    if (this.closed || !this.sandbox) return;
    const remaining = this.remainingLifetimeMs();
    if (remaining <= 0) {
      await this.kill();
      return;
    }
    const nextTimeoutMs = Math.min(this.ttlMs, remaining);
    if (typeof this.sandbox.setTimeout === "function") {
      await this.sandbox.setTimeout(nextTimeoutMs);
    }
  }

  /** Runtime and dollar cost of the ephemeral browser VM; zero if never started. */
  getUsage(): IsolatedBrowserSandboxUsage {
    const runningMs =
      this.startedAtPerf !== null
        ? Math.max(0, this.nowPerf() - this.startedAtPerf)
        : 0;
    const runtimeMs = this.settledRuntimeMs + runningMs;
    return {
      runtimeMs,
      costDollars: runtimeMs * e2bCostPerMs(this.resources),
    };
  }

  /** Hard-kills the ephemeral browser VM and settles its billable runtime. */
  kill(): Promise<void> {
    this.closed = true;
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
    try {
      await this.killSandboxFn(activeSandbox, activeCluster);
    } catch {
      console.warn("[isolated-browser-sandbox] kill incomplete");
    }
  }
}
