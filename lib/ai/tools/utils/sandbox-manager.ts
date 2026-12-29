import { getE2BSandboxVersion } from "./e2b-sandbox-version";
import type {
  AnySandbox,
  SandboxBootInfo,
  SandboxInfo,
  SandboxManager,
  SandboxType,
  SandboxHealthCheckToken,
} from "@/types";
import type { CloudSandboxProvider } from "./cloud-sandbox-provider";
import {
  assertCloudWorkspaceAvailable,
  registerE2BWorkspaceLease,
  CloudWorkspaceUnavailableError,
} from "./cloud-workspace-guard";
import { refreshE2BSandboxLeaseBestEffort } from "./sandbox";
import { invalidateSandboxReadiness } from "./sandbox-health";
import { SANDBOX_ENVIRONMENT_TOOLS } from "./sandbox-tools";
import {
  ensureCloudSandboxConnection,
  type CloudSandboxAcquisitionContext,
} from "./cloud-sandbox";
import {
  getCloudSandboxProviderForInstance,
  isCentrifugoSandbox,
  isE2BSandbox,
} from "./sandbox-types";
import { isExpectedAlreadyGoneCleanupError } from "@/lib/utils/cleanup-errors";
import {
  CloudAcquisitionBudget,
  type ReportCloudAcquisitionStage,
} from "./cloud-acquisition-budget";

// One failed initial readiness check plus one failed reconnect pauses cloud
// tools for the acquisition budget's cooldown. The manager only forgets its
// local SDK client; it never kills the shared per-user sandbox or another run's work.
const MAX_SANDBOX_HEALTH_FAILURES = 2;

export class DefaultSandboxManager implements SandboxManager {
  private sandbox: AnySandbox | null = null;
  private healthFailureCount = 0;
  // Advances on every recorded health failure; see beginHealthCheck.
  private healthEpoch = 0;
  private activeCloudProvider: CloudSandboxProvider;
  private acquisition: Promise<{ sandbox: AnySandbox }> | null = null;
  private readonly acquisitionBudget = new CloudAcquisitionBudget();

  constructor(
    private userID: string,
    private setSandboxCallback: (sandbox: AnySandbox) => void,
    initialSandbox?: AnySandbox | null,
    private onBoot?: (info: SandboxBootInfo) => void,
    private cloudSandboxContext?: CloudSandboxAcquisitionContext,
  ) {
    this.sandbox = initialSandbox || null;
    if (this.sandbox && isE2BSandbox(this.sandbox))
      registerE2BWorkspaceLease(this.sandbox, userID);
    this.activeCloudProvider =
      getCloudSandboxProviderForInstance(this.sandbox) ??
      cloudSandboxContext?.provider ??
      "e2b";
  }

  beginHealthCheck(): SandboxHealthCheckToken {
    return {
      epoch: this.healthEpoch,
      generation: this.acquisitionBudget.readinessGeneration(),
    };
  }

  recordHealthFailure(): boolean {
    this.healthEpoch++;
    this.healthFailureCount++;
    if (this.healthFailureCount < MAX_SANDBOX_HEALTH_FAILURES) return false;
    this.healthFailureCount = 0;
    this.acquisitionBudget.recordReadinessFailure({
      userId: this.userID,
      ...this.cloudSandboxContext,
    });
    return true;
  }

  resetHealthFailures(token?: SandboxHealthCheckToken): void {
    // A check that began before a newer failure must not erase it.
    if (token && token.epoch !== this.healthEpoch) return;
    this.healthFailureCount = 0;
    this.acquisitionBudget.recordReadinessSuccess(token?.generation);
  }

  isSandboxUnavailable(): boolean {
    return this.acquisitionBudget.isBlocked();
  }

  getSandboxUnavailableMessage(): string | undefined {
    return this.acquisitionBudget.blockedMessage();
  }

  getSandboxInfo(): SandboxInfo | null {
    return {
      type: "cloud",
      provider: this.activeCloudProvider,
      sandboxVersion: isE2BSandbox(this.sandbox)
        ? getE2BSandboxVersion(this.sandbox)
        : undefined,
    };
  }

  getEffectivePreference(): string {
    return "e2b";
  }

  getSandboxType(toolName: string): SandboxType | undefined {
    if (!SANDBOX_ENVIRONMENT_TOOLS.includes(toolName as any)) {
      return undefined;
    }
    return "cloud";
  }

  async getSandbox(): Promise<{
    sandbox: AnySandbox;
  }> {
    if (this.acquisition) return this.acquisition;
    // A cooldown's re-probe must reconnect rather than reuse the unready client.
    if (this.acquisitionBudget.blocksCachedSandbox()) {
      invalidateSandboxReadiness(this.sandbox);
      this.sandbox = null;
    }
    if (this.sandbox) {
      const cached = this.sandbox;
      let reacquire = false;
      if (isE2BSandbox(cached)) {
        try {
          await assertCloudWorkspaceAvailable(this.userID, cached.sandboxId);
          await refreshE2BSandboxLeaseBestEffort(cached, {
            source: "default_manager_cache",
            skipWorkspaceFenceCheck: true,
          });
        } catch (error) {
          if (!(error instanceof CloudWorkspaceUnavailableError)) throw error;
          reacquire = true;
        }
      }
      // A concurrent call may have replaced the client or started a cooldown
      // during the awaits; re-evaluate instead of returning a cleared cache.
      if (
        this.sandbox !== cached ||
        this.acquisitionBudget.blocksCachedSandbox()
      )
        return this.getSandbox();
      if (!reacquire) return { sandbox: cached };
      invalidateSandboxReadiness(cached);
      this.sandbox = null;
    }

    if (this.acquisition) return this.acquisition;
    this.acquisition = this.acquisitionBudget
      .run((signal, reportStage) => this.acquireSandbox(signal, reportStage), {
        userId: this.userID,
        ...this.cloudSandboxContext,
      })
      .finally(() => {
        this.acquisition = null;
      });
    return this.acquisition;
  }

  private async acquireSandbox(
    signal: AbortSignal,
    reportStage: ReportCloudAcquisitionStage,
  ): Promise<{ sandbox: AnySandbox }> {
    signal.throwIfAborted();
    const result = await ensureCloudSandboxConnection({
      signal,
      reportStage,
      userId: this.userID,
      setSandbox: (sandbox) => {
        signal.throwIfAborted();
        this.setSandboxCallback(sandbox);
      },
      onBoot: (info) => {
        signal.throwIfAborted();
        this.onBoot?.(info);
      },
      initialSandbox: this.sandbox,
      // Reconnect to the provider that actually supplied this run's files.
      context: {
        ...this.cloudSandboxContext,
        provider: this.activeCloudProvider,
      },
    });
    signal.throwIfAborted();
    this.sandbox = result.sandbox;
    this.activeCloudProvider = result.provider;

    if (!this.sandbox) {
      throw new Error("Failed to initialize sandbox");
    }

    return { sandbox: this.sandbox };
  }

  setSandbox(sandbox: AnySandbox): void {
    if (isE2BSandbox(sandbox)) registerE2BWorkspaceLease(sandbox, this.userID);
    this.sandbox = sandbox;
    this.activeCloudProvider =
      getCloudSandboxProviderForInstance(sandbox) ?? this.activeCloudProvider;
    this.setSandboxCallback(sandbox);
  }

  async resetSandbox(_reason?: string): Promise<void> {
    // Do not let an in-flight acquisition repopulate the cache after reset.
    await this.acquisition?.catch(() => undefined);
    // E2B is shared per user, so recovery only forgets its SDK connection.
    // Relay sandboxes own a websocket client, which is safe to close while the
    // underlying sandbox continues running.
    const sandbox = this.sandbox;
    invalidateSandboxReadiness(sandbox);
    this.sandbox = null;
    if (sandbox && isCentrifugoSandbox(sandbox)) {
      await sandbox.close().catch((error) => {
        if (isExpectedAlreadyGoneCleanupError(error)) {
          console.debug(`[${this.userID}] Sandbox relay was already closed`);
        } else {
          console.warn(
            `[${this.userID}] Failed to close sandbox relay during recovery:`,
            error,
          );
        }
      });
    }
  }

  async supportsInteractivePty(): Promise<boolean> {
    return true;
  }
}
