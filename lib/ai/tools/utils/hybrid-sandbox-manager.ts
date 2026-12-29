import { DesktopFileBridgeError } from "@/lib/centrifugo/desktop-file-errors";
import { CONNECTED_AGENT_BROWSER_GUIDANCE } from "@/lib/ai/browser-guidance";
import { WINDOWS_COMMAND_SHELL_GUIDANCE } from "@/lib/ai/windows-guidance";
import { getE2BSandboxVersion } from "./e2b-sandbox-version";
import { ChatSDKError } from "@/lib/errors";
import {
  Centrifuge,
  type Subscription,
  type SubscriptionErrorContext,
} from "centrifuge";
import { trackPresenceTraffic } from "@/lib/centrifugo/presence-traffic";
import {
  watchLocalRunConnection,
  type LocalRunConnectionWatch,
} from "@/lib/centrifugo/watch-local-run-connection";
import {
  LocalConnectionLostError,
  type LocalRunRecoverySummary,
  type LocalStopReason,
} from "@/lib/chat/local-connection-stop";
import type {
  AnySandbox,
  SandboxBootInfo,
  SandboxInfo,
  LateLocalSaves,
  SandboxManager,
  SandboxType,
  SubscriptionTier,
  SandboxHealthCheckToken,
} from "@/types";
import {
  CentrifugoSandbox,
  serializePromptText,
  type CentrifugoConfig,
} from "./centrifugo-sandbox";
import {
  getCloudSandboxProviderForInstance,
  isCentrifugoSandbox,
  isE2BSandbox,
  hostRecoversSession,
  type ConnectionInfo,
} from "./sandbox-types";
import {
  refreshE2BSandboxLeaseBestEffort,
  releaseE2BSandboxIdleLeaseBestEffort,
} from "./sandbox";
import {
  EarlyCloudConnection,
  type EmitConnectionEffect,
} from "./early-cloud-connection";
import { phLogger } from "@/lib/posthog/server";
import { invalidateSandboxReadiness } from "./sandbox-health";
import {
  assertCloudWorkspaceAvailable,
  registerE2BWorkspaceLease,
  CloudWorkspaceUnavailableError,
} from "./cloud-workspace-guard";
import { getConvexClient } from "@/lib/db/convex-client";
import { api } from "@/convex/_generated/api";
import { SANDBOX_ENVIRONMENT_TOOLS } from "./sandbox-tools";
import {
  getPlatformDisplayName,
  normalizeSandboxPlatform,
} from "./platform-utils";
import { generateCentrifugoToken } from "@/lib/centrifugo/jwt";
import { sandboxConnectionChannel } from "@/lib/centrifugo/types";
import {
  LOCAL_SANDBOX_PRESENCE_GRACE_MS,
  LOCAL_SANDBOX_RETIRE_AFTER_MS,
  presenceHasConnectionId,
} from "@/lib/centrifugo/presence";
import {
  batchPresenceViaCentrifugoServerApi,
  isCentrifugoServerApiConfigured,
} from "@/lib/centrifugo/server-api";
import { isExpectedAlreadyGoneCleanupError } from "@/lib/utils/cleanup-errors";
import {
  ensureCloudSandboxConnection,
  type CloudSandboxAcquisitionContext,
} from "./cloud-sandbox";
import type { CloudSandboxProvider } from "./cloud-sandbox-provider";
import {
  CloudAcquisitionBudget,
  type ReportCloudAcquisitionStage,
} from "./cloud-acquisition-budget";
import {
  connectionMatchesPreference,
  environmentPreference,
  isDesktopPreference,
  resolveEnvironmentConnection,
} from "@/lib/sandbox/environment";
import {
  desktopFileProbeError,
  selectedComputerOfflineError,
  selectedComputerPreferenceKind,
  type SelectedComputerLookup,
} from "@/lib/sandbox/selected-computer-diagnostics";

type SandboxInstance = AnySandbox;

// "e2b" for cloud sandbox, "desktop" for Tauri desktop app, or a connectionId UUID for a specific local connection.
// Uses `string & {}` to preserve autocomplete for well-known values while allowing arbitrary strings.
export type SandboxPreference = "e2b" | "desktop" | (string & {});

/**
 * Restricts a run to one exact local connection. A server-started automatic
 * continuation is admitted for the connection its signed-in session returned
 * on; the environment's newest connection may belong to another sign-in
 * session. `connectionId: null` means a pin was required but none was
 * admitted, so no local connection is usable.
 */
export interface LocalConnectionPin {
  connectionId: string | null;
}

export interface SandboxFallbackInfo {
  occurred: boolean;
  reason?: "connection_unavailable" | "no_local_connections";
  requestedPreference: SandboxPreference;
  actualSandbox: "e2b" | string; // "e2b" or connectionId
  actualSandboxName?: string; // Human-readable name for local sandboxes
}

/**
 * Hybrid sandbox manager that acquires the selected local or cloud sandbox.
 *
 * Supports:
 * - Multiple local connections per user
 * - Chat-level sandbox preference
 * - Reconnect-required errors when the selected computer is unavailable
 * - Dangerous mode (no Docker) with OS context for AI
 */
// Match DefaultSandboxManager: after the initial readiness check and one
// reconnect both fail, cloud tools cool down and a local sandbox stops for this
// run. E2B reset remains connection-only and never kills the shared sandbox.
const MAX_SANDBOX_HEALTH_FAILURES = 2;
export { LOCAL_SANDBOX_PRESENCE_GRACE_MS };
const LOCAL_SANDBOX_PRESENCE_TIMEOUT_MS = 2_000;
// A canceled run has five seconds for all of its remaining work.
const EARLY_CONNECTION_RELEASE_WAIT_MS = 2_000;

interface PresenceProbeResult {
  reliable: boolean;
  onlineConnectionIds: Set<string>;
  durationMs: number;
  error?: unknown;
}

interface PresenceFilterResult {
  availableConnections: ConnectionInfo[];
  /** Absent from presence and unheard within the presence grace. */
  staleConnections: ConnectionInfo[];
  /** Stale and silent long enough that no run can still be waiting for it. */
  retiredConnections: ConnectionInfo[];
}

/** Requires a full local host identity match before changing connection IDs. */
export function isSameLocalMachine(
  current: ConnectionInfo,
  candidate: ConnectionInfo,
): boolean {
  // Runner IDs, names, and OS fields are client supplied. A replacement
  // runner must be selected explicitly in the browser.
  if (!current.isDesktop || !candidate.isDesktop) return false;
  if (current.environmentId || candidate.environmentId) {
    return Boolean(
      current.environmentId &&
      current.environmentId === candidate.environmentId &&
      current.isDesktop === candidate.isDesktop,
    );
  }
  if (!current.osInfo || !candidate.osInfo) return false;

  return (
    current.name === candidate.name &&
    current.isDesktop === candidate.isDesktop &&
    normalizeSandboxPlatform(current.osInfo.platform) ===
      normalizeSandboxPlatform(candidate.osInfo.platform) &&
    current.osInfo.arch === candidate.osInfo.arch &&
    current.osInfo.release === candidate.osInfo.release &&
    current.osInfo.hostname === candidate.osInfo.hostname
  );
}

/** Compare the original rejection with the abort reason without exposing it. */
function localLookupAbortContext(
  error: unknown,
  context?: CloudSandboxAcquisitionContext,
) {
  let state: "unavailable" | "active" | "aborted" | "unreadable" =
    "unavailable";
  let matches: "unavailable" | "yes" | "no" | "unreadable" = "unavailable";
  try {
    const signal = context?.signal;
    if (signal) {
      const aborted = signal.aborted;
      if (aborted === true) {
        state = "aborted";
        matches = signal.reason === error ? "yes" : "no";
      } else if (aborted === false) {
        state = "active";
      } else {
        state = "unreadable";
        matches = "unreadable";
      }
    }
  } catch {
    state = "unreadable";
    matches = "unreadable";
  }
  return {
    local_lookup_abort_context_version: 1,
    local_lookup_signal_state: state,
    local_lookup_matches_abort_reason: matches,
  };
}

const logStructured = (
  level: "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
) => {
  const payload = {
    timestamp: new Date().toISOString(),
    level,
    event,
    service: "chat-handler",
    environment:
      process.env.TRIGGER_ENV ??
      process.env.VERCEL_ENV ??
      process.env.NODE_ENV ??
      "unknown",
    request_id: process.env.VERCEL_REQUEST_ID ?? null,
    ...fields,
  };

  const message = JSON.stringify(payload);
  if (level === "error") {
    console.error(message);
  } else {
    console.warn(message);
  }
};

export function filterConnectionsByPresence(
  connections: ConnectionInfo[],
  onlineConnectionIds: Set<string>,
  now = Date.now(),
  { watchedConnectionId }: { watchedConnectionId?: string | null } = {},
): PresenceFilterResult {
  const availableConnections: ConnectionInfo[] = [];
  const staleConnections: ConnectionInfo[] = [];
  const retiredConnections: ConnectionInfo[] = [];

  for (const connection of connections) {
    const silentMs =
      connection.lastSeen == null
        ? Number.POSITIVE_INFINITY
        : now - connection.lastSeen;
    if (
      onlineConnectionIds.has(connection.connectionId) ||
      silentMs <= LOCAL_SANDBOX_PRESENCE_GRACE_MS ||
      // The run's watcher owns its host's recovery window; a sweep must not
      // end it early. A disconnected row is never listed, so this stays closed.
      connection.connectionId === watchedConnectionId
    ) {
      availableConnections.push(connection);
    } else {
      staleConnections.push(connection);
      // Another run may still be waiting for this host to return.
      if (silentMs > LOCAL_SANDBOX_RETIRE_AFTER_MS)
        retiredConnections.push(connection);
    }
  }

  return { availableConnections, staleConnections, retiredConnections };
}

async function queryLiveSandboxConnectionIds(
  userId: string,
  connectionIds: string[],
  _chatId?: string,
): Promise<PresenceProbeResult> {
  if (connectionIds.length === 0) {
    return {
      reliable: true,
      onlineConnectionIds: new Set(),
      durationMs: 0,
    };
  }

  if (isCentrifugoServerApiConfigured()) {
    const start = Date.now();
    try {
      const channels = connectionIds.map((connectionId) =>
        sandboxConnectionChannel(userId, connectionId),
      );
      const presenceByChannel = await batchPresenceViaCentrifugoServerApi(
        channels,
        { timeoutMs: LOCAL_SANDBOX_PRESENCE_TIMEOUT_MS },
      );
      const onlineConnectionIds = new Set<string>();
      for (const connectionId of connectionIds) {
        const result = presenceByChannel.get(
          sandboxConnectionChannel(userId, connectionId),
        );
        if (result && presenceHasConnectionId(result, connectionId)) {
          onlineConnectionIds.add(connectionId);
        }
      }
      return {
        reliable: true,
        onlineConnectionIds,
        durationMs: Date.now() - start,
      };
    } catch (error) {
      return {
        reliable: false,
        onlineConnectionIds: new Set(),
        durationMs: Date.now() - start,
        error,
      };
    }
  }

  const wsUrl = process.env.CENTRIFUGO_WS_URL;
  if (!wsUrl) {
    return {
      reliable: false,
      onlineConnectionIds: new Set(),
      durationMs: 0,
      error: new Error("CENTRIFUGO_WS_URL is not configured"),
    };
  }

  const start = Date.now();
  let client: Centrifuge | null = null;
  const subscriptions: Subscription[] = [];
  const finishTraffic: Array<() => void> = [];
  const cleanups: Array<() => void> = [];

  try {
    const token = await generateCentrifugoToken(userId, 30);
    client = new Centrifuge(wsUrl, { token, name: "hackerai-sandbox-manager" });
    const onlineConnectionIds = new Set<string>();

    const probes = connectionIds.map(
      (connectionId) =>
        new Promise<void>((resolve, reject) => {
          const sub = client!.newSubscription(
            sandboxConnectionChannel(userId, connectionId),
          );
          subscriptions.push(sub);
          finishTraffic.push(trackPresenceTraffic(sub, "sandbox-manager"));

          const timeout = setTimeout(() => {
            cleanup();
            reject(
              new Error(
                `Centrifugo presence timeout for connection ${connectionId}`,
              ),
            );
          }, LOCAL_SANDBOX_PRESENCE_TIMEOUT_MS);

          const cleanup = () => {
            clearTimeout(timeout);
            sub.removeListener("subscribed", onSubscribed);
            sub.removeListener("error", onError);
          };
          cleanups.push(cleanup);

          const onSubscribed = async () => {
            try {
              const result = await sub.presence();
              cleanup();
              if (presenceHasConnectionId(result, connectionId)) {
                onlineConnectionIds.add(connectionId);
              }
              resolve();
            } catch (error) {
              cleanup();
              reject(error);
            }
          };

          const onError = (ctx: SubscriptionErrorContext) => {
            cleanup();
            reject(
              new Error(ctx.error?.message ?? "Centrifugo subscription error"),
            );
          };

          sub.on("subscribed", onSubscribed);
          sub.on("error", onError);
          sub.subscribe();
        }),
    );

    client.connect();
    await Promise.all(probes);

    return {
      reliable: true,
      onlineConnectionIds,
      durationMs: Date.now() - start,
    };
  } catch (error) {
    return {
      reliable: false,
      onlineConnectionIds: new Set(),
      durationMs: Date.now() - start,
      error,
    };
  } finally {
    cleanups.forEach((cleanup) => cleanup());
    finishTraffic.forEach((finish) => finish());
    try {
      for (const sub of subscriptions) {
        sub.removeAllListeners();
        sub.unsubscribe();
      }
      client?.disconnect();
    } catch {
      // Ignore cleanup failures.
    }
  }
}

export class HybridSandboxManager implements SandboxManager {
  private onLocalConnectionLost?: (error: LocalConnectionLostError) => void;
  private localConnectionWatch?: LocalRunConnectionWatch;
  private watchedConnectionId?: string;
  /** Sandboxes admitted by this run's watch; their commands are reconciled. */
  private readonly gatedSandboxes = new Set<CentrifugoSandbox>();
  /** Set when this run's local monitoring is disposed; no new local sandbox. */
  private localMonitoringEnded = false;
  /** The first loss; every later access rethrows it with its original cause. */
  private localConnectionLost?: LocalConnectionLostError;

  stopOnLocalDisconnect(
    onLost: (error: LocalConnectionLostError) => void,
  ): (lateSaves?: LateLocalSaves) => void {
    this.onLocalConnectionLost = onLost;
    if (this.currentConnectionId) {
      const sandbox =
        this.sandbox &&
        isCentrifugoSandbox(this.sandbox) &&
        this.sandbox.getConnectionId() === this.currentConnectionId
          ? this.sandbox
          : undefined;
      // Without known host metadata the watch keeps fail-closed departure.
      const info = sandbox?.getConnectionInfo();
      this.watchRunConnection({
        connectionId: this.currentConnectionId,
        isDesktop: info?.isDesktop,
        capabilities: info?.capabilities,
      });
    }
    return (lateSaves) => {
      // A local acquisition still pending must not publish its sandbox, and
      // none may start: a new run owns a new manager.
      this.localMonitoringEnded = true;
      this.localAcquisitionGeneration++;
      const stop = () => {
        // The stopped watch stays attached: a run-owned sandbox captured by
        // queued or later work can never publish after the run ends.
        this.localConnectionWatch?.stop();
        this.gatedSandboxes.clear();
        this.onLocalConnectionLost = undefined;
      };
      if (!lateSaves) return stop();
      // One save is several requests, and a stopped watch refuses the rest.
      this.onLocalConnectionLost = lateSaves.onLost;
      void lateSaves.settled.then(stop, stop);
    };
  }

  /** Outages this run's watched host recovered from; content-free. */
  getLocalRecoverySummary(): LocalRunRecoverySummary | undefined {
    return this.localConnectionWatch?.recoverySummary();
  }

  /**
   * Completion boundary: a fresh lookup (and Desktop session proof) of the
   * watched connection, never a cached readiness. Unwatched runs (Cloud, or
   * after the run's own monitoring ended) have nothing to confirm.
   */
  async confirmLocalConnection(signal?: AbortSignal): Promise<void> {
    if (this.localConnectionLost) throw this.localConnectionLost;
    const watch = this.localConnectionWatch;
    if (!watch || !this.onLocalConnectionLost) return;
    try {
      await watch.confirmReady(signal);
    } catch (error) {
      // The watch's own loss is recorded here first; prefer that instance.
      throw this.localConnectionLost ?? error;
    }
    if (this.localConnectionLost) throw this.localConnectionLost;
  }

  private loseRunConnection(
    reason: LocalConnectionLostError | LocalStopReason,
  ): LocalConnectionLostError {
    if (!this.localConnectionLost) {
      this.localConnectionLost =
        reason instanceof LocalConnectionLostError
          ? reason
          : new LocalConnectionLostError(reason, {
              connectionId: this.watchedConnectionId,
            });
      this.sandboxUnavailable = true;
      // Pending and later dispatch fails with this loss's own cause.
      this.localConnectionWatch?.stop(this.localConnectionLost);
      this.onLocalConnectionLost?.(this.localConnectionLost);
    }
    return this.localConnectionLost;
  }

  private watchRunConnection(
    connection: Pick<
      ConnectionInfo,
      "connectionId" | "isDesktop" | "capabilities"
    >,
  ): void {
    if (this.localConnectionLost) throw this.localConnectionLost;
    if (!this.onLocalConnectionLost) return;
    const { connectionId } = connection;
    if (this.watchedConnectionId === connectionId) return;
    if (this.watchedConnectionId)
      throw this.loseRunConnection("watched_connection_replaced");
    this.watchedConnectionId = connectionId;
    this.localConnectionWatch = watchLocalRunConnection({
      userId: this.userID,
      connectionId,
      onLost: (error) => {
        this.loseRunConnection(error);
      },
      // A host that cannot prove its session never answers a challenge, so
      // its departure stays terminal.
      ...(hostRecoversSession(connection) && {
        desktopSession: {
          ...(connection.isDesktop && {
            pageReplaced: () =>
              getConvexClient(AbortSignal.timeout(3000)).query(
                api.localSandbox.isDesktopPageReplacedForBackend,
                {
                  serviceKey: this.serviceKey,
                  userId: this.userID,
                  connectionId,
                },
              ),
          }),
          publishedCommands: () =>
            [...this.gatedSandboxes].flatMap((sandbox) =>
              sandbox.getConnectionId() === connectionId
                ? sandbox.getPublishedCommands()
                : [],
            ),
        },
      }),
    });
    if (
      this.sandbox &&
      isCentrifugoSandbox(this.sandbox) &&
      this.sandbox.getConnectionId() === connectionId
    )
      this.gateSandbox(this.sandbox);
  }

  /** New publications on the watched connection wait for its readiness. */
  private gateSandbox(sandbox: CentrifugoSandbox): void {
    const watch = this.localConnectionWatch;
    if (!watch || sandbox.getConnectionId() !== this.watchedConnectionId)
      return;
    sandbox.setDispatchGate(watch);
    this.gatedSandboxes.add(sandbox);
  }
  private sandbox: SandboxInstance | null = null;
  private isLocal = false;
  private currentConnectionId: string | null = null;
  private currentConnectionName: string | null = null;
  private pendingFallbackInfo: SandboxFallbackInfo | null = null;
  private reportedFallbackKeys = new Set<string>();
  private quarantinedConnectionIds = new Set<string>();
  private persistedQuarantinedConnectionIds = new Set<string>();
  private requiredConnectionIdAfterQuarantine: string | null = null;
  private healthFailureCount = 0;
  // Advances on every recorded health failure; see beginHealthCheck.
  private healthEpoch = 0;
  private sandboxUnavailable = false;
  private activeCloudProvider: CloudSandboxProvider;
  private localSelection: {
    generation: number;
    promise: Promise<{ sandbox: SandboxInstance }>;
  } | null = null;
  private localAcquisitionGeneration = 0;
  private localAcquisition: Promise<void> | null = null;
  private cloudAcquisition: Promise<{ sandbox: AnySandbox }> | null = null;
  /** Set until a tool takes the connection or its original failure. */
  private earlyConnection: EarlyCloudConnection | null = null;
  /** At most one early connect per run, and none once a sandbox was asked for. */
  private mayConnectEarly = true;
  private readonly acquisitionBudget = new CloudAcquisitionBudget();
  private readonly connectionListingDiagnostics = new WeakMap<
    ConnectionInfo[],
    { preference: string; lookup: SelectedComputerLookup }
  >();

  constructor(
    private userID: string,
    private setSandboxCallback: (sandbox: SandboxInstance) => void,
    private sandboxPreference: SandboxPreference = "e2b",
    private serviceKey: string,
    initialSandbox?: AnySandbox | null,
    private subscription?: SubscriptionTier,
    private onBoot?: (info: SandboxBootInfo) => void,
    private workingDirectory?: string,
    private requestId?: string,
    private chatId?: string,
    private cloudSandboxContext?: CloudSandboxAcquisitionContext,
    private readonly localConnectionPin?: LocalConnectionPin,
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
    if (this.healthFailureCount >= MAX_SANDBOX_HEALTH_FAILURES) {
      // Don't auto-fallback from local to E2B — the user explicitly chose local
      // and switching environments mid-conversation loses files, network context,
      // and tools the agent was working with.
      if (this.isLocal) {
        console.warn(
          `[${this.userID}] Local sandbox health failures exceeded threshold, marking unavailable`,
        );
        this.sandboxUnavailable = true;
      } else {
        this.healthFailureCount = 0;
        this.acquisitionBudget.recordReadinessFailure({
          userId: this.userID,
          chatId: this.chatId,
          ...this.cloudSandboxContext,
        });
        return true;
      }
    }
    return this.sandboxUnavailable;
  }

  resetHealthFailures(token?: SandboxHealthCheckToken): void {
    // A check that began before a newer failure must not erase it.
    if (token && token.epoch !== this.healthEpoch) return;
    this.healthFailureCount = 0;
    this.sandboxUnavailable = false;
    if (!this.isLocal)
      this.acquisitionBudget.recordReadinessSuccess(token?.generation);
  }

  isSandboxUnavailable(): boolean {
    return (
      this.sandboxUnavailable ||
      (!this.isLocal && this.acquisitionBudget.isBlocked())
    );
  }

  getSandboxUnavailableMessage(): string | undefined {
    if (this.sandboxUnavailable || this.isLocal) return undefined;
    return this.acquisitionBudget.blockedMessage();
  }

  async quarantineLocalConnection(
    connectionId: string,
    reason: "command_unresponsive",
  ): Promise<void> {
    // Upload recovery must remain bound to the computer the user selected.
    // Keep this requirement across resetSandbox() so reacquisition fails before
    // another local connection or E2B can be instantiated.
    this.requiredConnectionIdAfterQuarantine = connectionId;
    if (this.persistedQuarantinedConnectionIds.has(connectionId)) return;

    if (!this.quarantinedConnectionIds.has(connectionId)) {
      this.quarantinedConnectionIds.add(connectionId);
      logStructured("warn", "local_sandbox_connection_quarantined", {
        service: this.requestId ? "agent-long" : "chat-handler",
        request_id: this.requestId ?? process.env.VERCEL_REQUEST_ID ?? null,
        user_id: this.userID,
        connection_id: connectionId,
        reason,
      });
    }

    const maxAttempts = 3;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await getConvexClient().mutation(api.localSandbox.disconnectByBackend, {
          serviceKey: this.serviceKey,
          connectionId,
          reason,
        });
        this.persistedQuarantinedConnectionIds.add(connectionId);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts) {
          const retryDelayMs = attempt * 500;
          logStructured("warn", "local_sandbox_connection_quarantine_retry", {
            service: this.requestId ? "agent-long" : "chat-handler",
            request_id: this.requestId ?? process.env.VERCEL_REQUEST_ID ?? null,
            user_id: this.userID,
            connection_id: connectionId,
            reason,
            attempt,
            max_attempts: maxAttempts,
            retry_delay_ms: retryDelayMs,
            error: error instanceof Error ? error.message : String(error),
          });
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
      }
    }

    logStructured("error", "local_sandbox_connection_quarantine_failed", {
      service: this.requestId ? "agent-long" : "chat-handler",
      request_id: this.requestId ?? process.env.VERCEL_REQUEST_ID ?? null,
      user_id: this.userID,
      connection_id: connectionId,
      reason,
      attempts: maxAttempts,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });
    throw lastError;
  }

  /** Recovers a pre-publish relay failure without switching physical hosts. */
  async recoverLocalConnection(
    connectionId: string,
    reason: "command_relay_unsubscribed",
  ): Promise<{ sandbox: SandboxInstance }> {
    if (this.localConnectionLost) throw this.localConnectionLost;
    if (this.onLocalConnectionLost)
      throw this.loseRunConnection("local_recovery_requested");
    if (
      !this.sandbox ||
      !isCentrifugoSandbox(this.sandbox) ||
      this.sandbox.getConnectionId() !== connectionId
    ) {
      throw new Error(
        "The selected local sandbox changed before it could be reconnected. Try the command again.",
      );
    }

    const previousConnection = this.sandbox.getConnectionInfo();
    const beforeReset = this.localAcquisitionGeneration;
    await this.quarantineLocalConnection(connectionId, "command_unresponsive");
    this.assertLocalAcquisitionCurrent(beforeReset);
    await this.resetSandbox(reason);
    // This recovery owns one reset; any additional invalidation supersedes it.
    const generation = beforeReset + 1;
    this.assertLocalAcquisitionCurrent(generation);
    const connections = await this.listConnections();
    this.assertLocalAcquisitionCurrent(generation);
    const replacement = connections
      .filter(
        (connection) =>
          connection.connectionId !== connectionId &&
          connection.capabilities?.commands !== false &&
          isSameLocalMachine(previousConnection, connection),
      )
      .sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))[0];

    if (!replacement) {
      logStructured("warn", "local_sandbox_same_machine_recovery_unavailable", {
        service: this.requestId ? "agent-long" : "chat-handler",
        request_id: this.requestId ?? process.env.VERCEL_REQUEST_ID ?? null,
        user_id: this.userID,
        connection_id: connectionId,
        reason,
      });
      throw new Error(
        "The selected local sandbox stopped responding. Reconnect it in Remote Control, then try again.",
      );
    }

    await this.useCentrifugoConnection(replacement);
    this.assertLocalAcquisitionCurrent(generation);
    this.requiredConnectionIdAfterQuarantine = null;
    if (this.sandboxPreference !== "desktop") {
      this.sandboxPreference = environmentPreference(replacement);
    }
    this.resetHealthFailures();

    logStructured("warn", "local_sandbox_same_machine_recovered", {
      service: this.requestId ? "agent-long" : "chat-handler",
      request_id: this.requestId ?? process.env.VERCEL_REQUEST_ID ?? null,
      user_id: this.userID,
      stale_connection_id: connectionId,
      replacement_connection_id: replacement.connectionId,
      reason,
    });

    return { sandbox: this.sandbox! };
  }

  /**
   * Get the effective sandbox preference after any fallbacks.
   * Returns the logical environment in use, retaining legacy IDs for old clients.
   * Use this instead of the original sandboxPreference to persist accurate state.
   */
  getEffectivePreference(): SandboxPreference {
    if (this.isLocal && this.currentConnectionId) {
      if (this.sandbox && isCentrifugoSandbox(this.sandbox)) {
        const connection = this.sandbox.getConnectionInfo();
        if (connection.environmentId) return environmentPreference(connection);
      }
      return this.sandboxPreference === "desktop"
        ? "desktop"
        : this.currentConnectionId;
    }
    // If we've initialized a sandbox and it's not local, it's E2B
    if (this.sandbox && !this.isLocal) {
      return "e2b";
    }
    // Sandbox hasn't been initialized yet; return original preference
    return this.sandboxPreference;
  }

  /**
   * Get OS context for AI when using dangerous mode.
   * Returns null if using E2B.
   */
  getOsContext(): string | null {
    if (this.sandbox instanceof CentrifugoSandbox) {
      return this.sandbox.getOsContext();
    }
    return null;
  }

  /**
   * Close current sandbox if it's a CentrifugoSandbox (to prevent WebSocket leaks)
   */
  private async closeCurrentSandbox(): Promise<void> {
    if (this.sandbox instanceof CentrifugoSandbox) {
      await this.sandbox.close().catch((err) => {
        if (isExpectedAlreadyGoneCleanupError(err)) {
          console.debug(`[${this.userID}] Sandbox was already closed:`, err);
        } else {
          console.warn(`[${this.userID}] Failed to close sandbox:`, err);
        }
      });
    }
  }

  /**
   * Set the sandbox preference for this chat
   * @param preference - Cloud, a logical environment, or a legacy connection ID.
   */
  async setSandboxPreference(preference: SandboxPreference): Promise<void> {
    if (preference !== this.sandboxPreference)
      this.localAcquisitionGeneration++;
    this.sandboxPreference = preference;
    // Force re-evaluation on next getSandbox call
    if (
      preference !== "e2b" &&
      !(
        this.sandbox &&
        isCentrifugoSandbox(this.sandbox) &&
        connectionMatchesPreference(
          this.sandbox.getConnectionInfo(),
          preference,
        )
      )
    ) {
      await this.closeCurrentSandbox();
      this.sandbox = null;
    }
  }

  /**
   * Peek at any pending fallback info without clearing it.
   * Returns null if no fallback occurred, otherwise returns the fallback details.
   */
  peekFallbackInfo(): SandboxFallbackInfo | null {
    return this.pendingFallbackInfo;
  }

  clearFallbackInfo(): void {
    this.pendingFallbackInfo = null;
  }

  /**
   * Get and clear any pending fallback info.
   * Returns null if no fallback occurred, otherwise returns the fallback details.
   * Clears the info after returning so it's only reported once.
   */
  consumeFallbackInfo(): SandboxFallbackInfo | null {
    const info = this.pendingFallbackInfo;
    this.pendingFallbackInfo = null;
    if (info) {
      this.reportedFallbackKeys.add(this.getFallbackKey(info));
    }
    return info;
  }

  private getFallbackKey(info: SandboxFallbackInfo): string {
    return [
      info.reason ?? "unknown",
      info.requestedPreference,
      info.actualSandbox,
    ].join(":");
  }

  getSandboxInfo(): SandboxInfo | null {
    if (!this.isLocal) {
      return {
        type: "cloud",
        provider: this.activeCloudProvider,
        sandboxVersion: isE2BSandbox(this.sandbox)
          ? getE2BSandboxVersion(this.sandbox)
          : undefined,
      };
    }
    const type: SandboxType = isDesktopPreference(this.sandboxPreference)
      ? "desktop"
      : "remote-connection";
    return { type, name: this.currentConnectionName ?? undefined };
  }

  getSandboxType(toolName: string): SandboxType | undefined {
    if (!(SANDBOX_ENVIRONMENT_TOOLS as readonly string[]).includes(toolName)) {
      return undefined;
    }
    if (!this.isLocal) {
      return "cloud";
    }
    return isDesktopPreference(this.sandboxPreference)
      ? "desktop"
      : "remote-connection";
  }

  async supportsInteractivePty(): Promise<boolean> {
    if (!this.isLocal) {
      return true;
    }

    // Capabilities are written once, when a connection registers its ID.
    if (
      this.sandbox &&
      isCentrifugoSandbox(this.sandbox) &&
      this.sandbox.getConnectionId() === this.currentConnectionId
    ) {
      return this.sandbox.supportsPty();
    }

    const connection = await this.getPreferredConnection();
    if (!connection) {
      return this.subscription !== "free";
    }

    return connection.capabilities?.pty !== false;
  }

  /**
   * List available connections for this user
   */
  async listConnections(): Promise<ConnectionInfo[]> {
    const requestedKind = selectedComputerPreferenceKind(
      this.sandboxPreference,
    );
    try {
      // Old saved UUIDs can be upgraded only through their authenticated,
      // user-owned session record. Never infer identity from host metadata.
      if (/^[0-9a-f-]{36}$/i.test(this.sandboxPreference)) {
        this.sandboxPreference = await getConvexClient(
          this.cloudSandboxContext?.signal,
        ).query(api.localSandbox.resolveEnvironmentPreferenceForBackend, {
          serviceKey: this.serviceKey,
          userId: this.userID,
          preference: this.sandboxPreference,
        });
      }
      const pin = this.localConnectionPin;
      // Every local selection (acquisition, prompt context, PTY support and
      // same-machine recovery) reads this list, so a pinned run can never
      // reach another connection, and fails closed once its own is gone.
      const storedConnections = (
        await getConvexClient(this.cloudSandboxContext?.signal).query(
          api.localSandbox.listConnectionsForBackend,
          {
            serviceKey: this.serviceKey,
            userId: this.userID,
          },
        )
      ).filter(
        (connection) => !pin || connection.connectionId === pin.connectionId,
      );
      const connections = storedConnections.filter(
        (connection) =>
          !this.quarantinedConnectionIds.has(connection.connectionId),
      );
      const preference = this.sandboxPreference;
      const matchesSelection = (connection: ConnectionInfo) =>
        connectionMatchesPreference(connection, preference);
      const lookup: SelectedComputerLookup = {
        requestedKind,
        resolvedKind: selectedComputerPreferenceKind(this.sandboxPreference),
        registryMatch: storedConnections.some(matchesSelection),
        quarantinedMatch: storedConnections.some(
          (connection) =>
            matchesSelection(connection) &&
            this.quarantinedConnectionIds.has(connection.connectionId),
        ),
        staleMatch: false,
        otherAvailable: connections.some(
          (connection) => !matchesSelection(connection),
        ),
        presence: "not_checked",
      };
      const listing = { preference, lookup };
      this.connectionListingDiagnostics.set(connections, listing);
      if (connections.length === 0) {
        return connections;
      }
      // filterConnectionsByPresence keeps the watched connection whatever the
      // relay answers, so with nothing else listed the lookup decides nothing.
      if (
        connections.every(
          (connection) => connection.connectionId === this.watchedConnectionId,
        )
      ) {
        return connections;
      }

      const presence = await queryLiveSandboxConnectionIds(
        this.userID,
        connections.map((connection) => connection.connectionId),
        this.chatId,
      );
      if (!presence.reliable) {
        lookup.presence = "unavailable";
        logStructured("warn", "local_sandbox_presence_unavailable", {
          user_id: this.userID,
          connection_count: connections.length,
          duration_ms: presence.durationMs,
          error:
            presence.error instanceof Error
              ? presence.error.message
              : String(presence.error ?? "unknown"),
        });
        return connections;
      }

      const { availableConnections, staleConnections, retiredConnections } =
        filterConnectionsByPresence(
          connections,
          presence.onlineConnectionIds,
          Date.now(),
          { watchedConnectionId: this.watchedConnectionId },
        );
      lookup.presence = "reliable";
      lookup.staleMatch = staleConnections.some(matchesSelection);
      if (
        lookup.staleMatch &&
        lookup.requestedKind === "legacy_session" &&
        lookup.resolvedKind === "legacy_session"
      ) {
        // A single stale session can identify its registration origin. Another
        // available computer (or an ambiguous registry) cannot speak for it.
        try {
          const matches = storedConnections.filter(matchesSelection);
          if (matches.length === 1) {
            const flag = Object.getOwnPropertyDescriptor(
              matches[0],
              "isDesktop",
            )?.value;
            if (typeof flag === "boolean") lookup.staleIsDesktop = flag;
          }
        } catch {
          // Missing diagnostic evidence must not change selection or retirement.
        }
      }
      lookup.otherAvailable = availableConnections.some(
        (connection) => !matchesSelection(connection),
      );
      this.connectionListingDiagnostics.set(availableConnections, listing);

      if (staleConnections.length > 0) {
        logStructured("warn", "local_sandbox_stale_connections_filtered", {
          user_id: this.userID,
          stale_connection_count: staleConnections.length,
          available_connection_count: availableConnections.length,
          online_connection_count: presence.onlineConnectionIds.size,
          duration_ms: presence.durationMs,
          stale_connection_ids: staleConnections.map(
            (connection) => connection.connectionId,
          ),
          retired_connection_count: retiredConnections.length,
        });

        const disconnectResults = await Promise.allSettled(
          retiredConnections.map((connection) =>
            getConvexClient().mutation(api.localSandbox.disconnectByBackend, {
              serviceKey: this.serviceKey,
              connectionId: connection.connectionId,
            }),
          ),
        );

        const failedDisconnects = disconnectResults.filter(
          (result) => result.status === "rejected",
        );
        if (failedDisconnects.length > 0) {
          logStructured("error", "local_sandbox_stale_disconnect_failed", {
            user_id: this.userID,
            failed_count: failedDisconnects.length,
            stale_connection_count: staleConnections.length,
            errors: failedDisconnects.map((result) =>
              result.status === "rejected" && result.reason instanceof Error
                ? result.reason.message
                : String(
                    result.status === "rejected" ? result.reason : "unknown",
                  ),
            ),
          });
        }
      }

      return availableConnections;
    } catch (error) {
      logStructured("error", "local_sandbox_connections_list_failed", {
        user_id: this.userID,
        ...localLookupAbortContext(error, this.cloudSandboxContext),
        error: error instanceof Error ? error.message : String(error),
      });
      if (this.sandboxPreference !== "e2b") {
        throw new ChatSDKError(
          "bad_request:sandbox",
          "Could not check the selected computer's connection. Try again shortly.",
          { localConnectionLookupFailed: true },
        );
      }
      return [];
    }
  }

  /** Reject old evidence when a concurrent lookup changes the selected computer. */
  private selectedComputerLookup(connections: ConnectionInfo[]) {
    const listing = this.connectionListingDiagnostics.get(connections);
    return listing?.preference === this.sandboxPreference
      ? listing.lookup
      : undefined;
  }

  /**
   * Start connecting while the model still writes its first sandbox call. The
   * first `getSandbox()` takes the result or the original failure. This must
   * not return the connect: the SDK awaits it before showing the call.
   */
  connectEarly(): void {
    if (!this.mayConnectEarly) return;
    this.mayConnectEarly = false;
    const signal = this.cloudSandboxContext?.signal;
    if (
      this.sandboxPreference !== "e2b" ||
      this.subscription === "free" ||
      this.sandbox ||
      signal?.aborted
    )
      return;
    this.earlyConnection = new EarlyCloudConnection((emit) =>
      this.startCloudAcquisition(emit),
    );
    signal?.addEventListener(
      "abort",
      () => void this.releaseEarlyConnection(),
      { once: true },
    );
  }

  /**
   * End an early connection no tool took, so it cannot keep the workspace
   * awake. A connect in flight finishes first: interrupting a resume leaves the
   * workspace on its full lease and records a failed resume against it.
   */
  async releaseEarlyConnection(): Promise<void> {
    this.mayConnectEarly = false;
    const early = this.earlyConnection;
    if (!early) return;
    const released = early.drop(async (failed) => {
      this.earlyConnection = null;
      this.reportEarlyConnection(early, failed ? "failed" : "unused");
      if (failed) return;
      const sandbox = this.sandbox;
      this.sandbox = null;
      if (isE2BSandbox(sandbox))
        await releaseE2BSandboxIdleLeaseBestEffort(sandbox);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      released,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, EARLY_CONNECTION_RELEASE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  private reportEarlyConnection(
    early: EarlyCloudConnection,
    outcome: "used" | "failed" | "unused" | "replaced",
  ): void {
    phLogger.event("cloud_sandbox_early_connection", {
      userId: this.userID,
      chat_id: this.chatId,
      trigger_run_id: this.cloudSandboxContext?.triggerRunId,
      subscription_tier: this.subscription,
      trigger_region: this.cloudSandboxContext?.triggerRegion,
      outcome,
      ...early.timing(),
      cloud_sandbox_early_connection_event_version: 1,
    });
  }

  async getSandbox(): Promise<{ sandbox: SandboxInstance }> {
    this.mayConnectEarly = false;
    if (this.localConnectionLost) throw this.localConnectionLost;
    const generation = this.localAcquisitionGeneration;
    if (this.requiredConnectionIdAfterQuarantine) {
      throw new Error(
        "The selected local sandbox stopped responding. Reconnect it in Remote Control, then try again.",
      );
    }

    // Once this Agent run has fallen back to Cloud, keep using that same
    // filesystem for the rest of the run. A local connection may reappear
    // while the model is streaming; switching at that point would split
    // commands and transcript files across two unrelated sandboxes.
    if (!this.isLocal && this.sandbox) {
      return this.getCloudSandbox();
    }

    // If preference is E2B, always use E2B (but block for free users)
    if (this.sandboxPreference === "e2b") {
      if (this.subscription === "free") {
        throw new Error("Cloud sandbox requires a paid plan.");
      }
      return this.getCloudSandbox();
    }

    if (this.localSelection?.generation === generation)
      return this.localSelection.promise;
    const selection = {
      generation,
      promise: this.getSelectedLocalSandbox(generation),
    };
    this.localSelection = selection;
    try {
      return await selection.promise;
    } finally {
      if (this.localSelection === selection) this.localSelection = null;
    }
  }

  private async getSelectedLocalSandbox(
    generation: number,
  ): Promise<{ sandbox: SandboxInstance }> {
    // Share lookup as well as the probe: concurrent health snapshots can choose
    // different connections, and must not close the first caller's sandbox.
    const connections = await this.listConnections();

    // Find the preferred connection
    const preferredConnection = resolveEnvironmentConnection(
      connections,
      this.sandboxPreference,
      this.currentConnectionId,
    );

    this.assertLocalAcquisitionCurrent(generation);
    if (preferredConnection) {
      // Use the preferred local connection
      if (
        this.currentConnectionId !== preferredConnection.connectionId ||
        !this.sandbox
      ) {
        await this.useCentrifugoConnection(preferredConnection);
      }
      this.assertLocalAcquisitionCurrent(generation);
      return { sandbox: this.sandbox! };
    }

    if (this.watchedConnectionId)
      throw this.loseRunConnection("selected_connection_unavailable");
    // Legacy session IDs and the Desktop alias select a computer just as
    // persistent environment IDs do. Fail before acquiring a different host
    // so all offline selections reach the reconnect-required recovery path.
    throw selectedComputerOfflineError(
      this.selectedComputerLookup(connections),
      "acquisition",
    );
  }

  private async getPreferredConnection(): Promise<ConnectionInfo | null> {
    return (
      resolveEnvironmentConnection(
        await this.listConnections(),
        this.sandboxPreference,
        this.currentConnectionId,
      ) ?? null
    );
  }

  private assertLocalAcquisitionCurrent(generation: number): void {
    if (generation !== this.localAcquisitionGeneration) {
      throw new Error(
        "Sandbox selection changed while connecting. Retry with the current selection.",
      );
    }
  }

  /**
   * Create and wire up a CentrifugoSandbox for the given connection.
   */
  private async useCentrifugoConnection(
    connection: ConnectionInfo,
  ): Promise<void> {
    const generation = this.localAcquisitionGeneration;
    while (this.localAcquisition) {
      await this.localAcquisition.catch(() => undefined);
      this.assertLocalAcquisitionCurrent(generation);
      if (this.currentConnectionId === connection.connectionId && this.sandbox)
        return;
    }
    this.localAcquisition = this.acquireCentrifugoConnection(
      connection,
      generation,
    );
    try {
      await this.localAcquisition;
    } finally {
      this.localAcquisition = null;
    }
  }

  private async acquireCentrifugoConnection(
    connection: ConnectionInfo,
    generation: number,
  ): Promise<void> {
    if (this.localMonitoringEnded)
      throw new Error(
        "This run has ended its local connection monitoring. Start a new run to use this computer.",
      );
    this.watchRunConnection(connection);
    await this.closeCurrentSandbox();
    this.assertLocalAcquisitionCurrent(generation);
    const centrifugoWsUrl = process.env.CENTRIFUGO_WS_URL;
    const centrifugoTokenSecret = process.env.CENTRIFUGO_TOKEN_SECRET;
    if (!centrifugoWsUrl || !centrifugoTokenSecret) {
      throw new Error("Missing Centrifugo environment variables");
    }
    const centrifugoConfig: CentrifugoConfig = {
      wsUrl: centrifugoWsUrl,
      tokenSecret: centrifugoTokenSecret,
    };
    const sandbox = new CentrifugoSandbox(
      this.userID,
      connection,
      centrifugoConfig,
      this.workingDirectory,
      this.requestId,
      this.chatId,
    );
    try {
      await sandbox.confirmNativeFileRelay();
    } catch (error) {
      // Never expose a Desktop that cannot persist output, or silently select a
      // different computer. The caller can retry acquisition after reconnecting.
      await sandbox.close();
      if (error instanceof DesktopFileBridgeError) {
        throw desktopFileProbeError(error.message);
      }
      throw error;
    }
    if (generation !== this.localAcquisitionGeneration) {
      // Close only this unpublished instance, never a newer selected sandbox.
      await sandbox.close();
      this.assertLocalAcquisitionCurrent(generation);
    }
    if (connection.isDesktop && !sandbox.supportsNativeFileRelay()) {
      await sandbox.close();
      throw new ChatSDKError(
        "bad_request:sandbox",
        "Desktop file access is unavailable. Update and restart the HackerAI Desktop app, reconnect this computer, then retry. Agent mode needs the native file bridge to save terminal output safely.",
      );
    }
    this.gateSandbox(sandbox);
    this.sandbox = sandbox;
    this.isLocal = true;
    this.currentConnectionId = connection.connectionId;
    this.currentConnectionName = connection.name;
    this.setSandboxCallback(this.sandbox);
  }

  private async getCloudSandbox(): Promise<{ sandbox: AnySandbox }> {
    const early = this.earlyConnection;
    if (early) {
      const failure = await early.outcome(this.cloudSandboxContext?.signal);
      if (failure) {
        // Parallel calls of one step share this attempt, as they would share a
        // connect in flight; keep it until all of them have asked.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (this.earlyConnection === early) {
          this.earlyConnection = null;
          this.reportEarlyConnection(early, "failed");
          try {
            early.take();
          } catch {
            /* A closed stream cannot mask the connection failure. */
          }
        }
        throw failure.error;
      }
    }
    if (this.cloudAcquisition) return this.cloudAcquisition;
    // A cooldown's re-probe must reconnect rather than reuse the unready client.
    if (
      !this.isLocal &&
      this.sandbox &&
      this.acquisitionBudget.blocksCachedSandbox()
    ) {
      invalidateSandboxReadiness(this.sandbox);
      this.sandbox = null;
    }
    if (!this.isLocal && this.sandbox) {
      const cached = this.sandbox;
      let reacquire = false;
      if (isE2BSandbox(cached)) {
        try {
          await assertCloudWorkspaceAvailable(this.userID, cached.sandboxId);
          const refreshed = await refreshE2BSandboxLeaseBestEffort(cached, {
            source: "hybrid_manager_cache",
          });
          // No heartbeat protects an unused early connection, so its workspace
          // may have paused since; connect again instead of handing it over.
          if (!refreshed && this.earlyConnection) reacquire = true;
        } catch (error) {
          if (!(error instanceof CloudWorkspaceUnavailableError)) throw error;
          reacquire = true;
        }
      }
      // A concurrent call may have replaced the client, switched transport, or
      // started a cooldown during the awaits; re-evaluate instead of returning
      // a cleared or stale cache.
      // A switch to the local transport goes back through getSandbox so the
      // selected Desktop connection is kept rather than replaced by cloud.
      if (this.isLocal) return this.getSandbox();
      if (
        this.sandbox !== cached ||
        this.acquisitionBudget.blocksCachedSandbox()
      )
        return this.getCloudSandbox();
      if (!reacquire) {
        const used = this.earlyConnection;
        this.earlyConnection = null;
        if (used) {
          this.reportEarlyConnection(used, "used");
          used.take();
        }
        return { sandbox: cached };
      }
      invalidateSandboxReadiness(cached);
      this.sandbox = null;
    }

    if (this.cloudAcquisition) return this.cloudAcquisition;
    if (this.earlyConnection)
      this.reportEarlyConnection(this.earlyConnection, "replaced");
    this.earlyConnection = null;
    return this.startCloudAcquisition();
  }

  /** With `holdEffects`, this connect is early: see `connectEarly`. */
  private startCloudAcquisition(
    holdEffects?: EmitConnectionEffect,
  ): Promise<{ sandbox: AnySandbox }> {
    const emit: EmitConnectionEffect =
      holdEffects ?? ((effect: () => void) => effect());
    const context = this.cloudSandboxContext;
    this.cloudAcquisition = this.acquisitionBudget
      .run(
        (signal, reportStage) =>
          this.acquireCloudSandbox(signal, reportStage, emit),
        {
          userId: this.userID,
          chatId: this.chatId,
          ...context,
          onTimeout: () => emit(() => context?.onTimeout?.()),
          // A stop releases an early connect instead of interrupting it.
          ...(holdEffects && { signal: undefined }),
        },
      )
      .finally(() => {
        this.cloudAcquisition = null;
      });
    return this.cloudAcquisition;
  }

  private async acquireCloudSandbox(
    signal: AbortSignal,
    reportStage: ReportCloudAcquisitionStage,
    emit: EmitConnectionEffect,
  ): Promise<{ sandbox: AnySandbox }> {
    reportStage("closing_connection");
    await this.closeCurrentSandbox();
    signal.throwIfAborted();
    const result = await ensureCloudSandboxConnection({
      signal,
      reportStage,
      userId: this.userID,
      setSandbox: (sandbox) => {
        signal.throwIfAborted();
        emit(() => this.setSandboxCallback(sandbox));
      },
      onBoot: (info) => {
        signal.throwIfAborted();
        emit(() => this.onBoot?.(info));
      },
      initialSandbox: this.isLocal ? null : this.sandbox,
      // A reconnect must retain the provider that supplied this run's files.
      context: {
        ...this.cloudSandboxContext,
        onFailure: () => emit(() => this.cloudSandboxContext?.onFailure?.()),
        provider: this.activeCloudProvider,
      },
    });

    signal.throwIfAborted();
    this.sandbox = result.sandbox;
    this.activeCloudProvider = result.provider;
    this.isLocal = false;
    this.currentConnectionId = null;
    this.currentConnectionName = null;

    return { sandbox: result.sandbox };
  }

  setSandbox(sandbox: SandboxInstance): void {
    this.localAcquisitionGeneration++;
    if (isE2BSandbox(sandbox)) registerE2BWorkspaceLease(sandbox, this.userID);
    this.sandbox = sandbox;
    this.activeCloudProvider =
      getCloudSandboxProviderForInstance(sandbox) ?? this.activeCloudProvider;
    this.isLocal = isCentrifugoSandbox(sandbox);
    if (this.isLocal && isCentrifugoSandbox(sandbox)) {
      this.watchRunConnection(sandbox.getConnectionInfo());
      if (sandbox instanceof CentrifugoSandbox) this.gateSandbox(sandbox);
      this.currentConnectionId = sandbox.getConnectionId();
      this.currentConnectionName = sandbox.getConnectionName();
    } else {
      this.currentConnectionId = null;
      this.currentConnectionName = null;
    }
    this.setSandboxCallback(sandbox);
  }

  async resetSandbox(reason?: string): Promise<void> {
    if (this.onLocalConnectionLost && this.watchedConnectionId) {
      throw this.loseRunConnection("local_reset_requested");
    }
    const generation = ++this.localAcquisitionGeneration;
    // Settle acquisition before clearing its result; never destroy the VM.
    await this.cloudAcquisition?.catch(() => undefined);
    await this.localAcquisition?.catch(() => undefined);
    if (generation !== this.localAcquisitionGeneration) return;
    const sandbox = this.sandbox;
    invalidateSandboxReadiness(sandbox);
    this.sandbox = null;
    this.isLocal = false;
    this.currentConnectionId = null;
    this.currentConnectionName = null;

    if (!sandbox) return;

    if (sandbox instanceof CentrifugoSandbox) {
      await sandbox.close().catch((error) => {
        const message = `[${this.userID}] Failed to close local sandbox during reset${reason ? ` (${reason})` : ""}:`;
        if (isExpectedAlreadyGoneCleanupError(error)) {
          console.debug(message, error);
        } else {
          console.warn(message, error);
        }
      });
      return;
    }
    // E2B sandboxes are shared per user. Forget this worker's SDK connection
    // and let the next acquisition reconnect without terminating commands
    // owned by another Agent run.
  }

  /**
   * Get expected sandbox context for the system prompt based on preference.
   * Confirm missing Desktop file support before model work. Cloud uses the
   * default prompt and does not initialize a sandbox here.
   */
  async getSandboxContextForPrompt(): Promise<string | null> {
    if (this.sandboxPreference === "e2b") {
      return null;
    }

    const connections = await this.listConnections();
    const preferredConnection = resolveEnvironmentConnection(
      connections,
      this.sandboxPreference,
      this.currentConnectionId,
    );

    if (preferredConnection) {
      this.watchRunConnection(preferredConnection);
      if (
        preferredConnection.isDesktop &&
        preferredConnection.capabilities?.files !== true
      ) {
        // Resolve missing Desktop file support before starting model work, not
        // after the first terminal command has already lost its checkpoint.
        const { sandbox } = await this.getSandbox();
        if (isCentrifugoSandbox(sandbox)) {
          return this.buildSandboxContext(sandbox.getConnectionInfo());
        }
      }
      // Cache early so getSandboxType()/getSandboxInfo() work before getSandbox() is called
      this.currentConnectionName = preferredConnection.name;
      return this.buildSandboxContext(preferredConnection);
    }

    if (this.watchedConnectionId)
      throw this.loseRunConnection("selected_connection_unavailable");
    throw selectedComputerOfflineError(
      this.selectedComputerLookup(connections),
      "prompt_context",
    );
  }

  private buildSandboxContext(connection: ConnectionInfo): string | null {
    const { osInfo } = connection;

    if (osInfo) {
      const { platform: reportedPlatform, arch, release, hostname } = osInfo;
      const platform = normalizeSandboxPlatform(reportedPlatform);
      const platformName = getPlatformDisplayName(platform);

      const uploadPath =
        platform === "win32"
          ? "C:\\temp\\hackerai-upload"
          : "/tmp/hackerai-upload";
      const agentBrowserProbe =
        platform === "win32"
          ? "where agent-browser && agent-browser --version"
          : "command -v agent-browser && agent-browser --version";

      return `<sandbox_environment>
IMPORTANT: You are connected to a LOCAL machine in DANGEROUS MODE. Commands run directly on the host OS without Docker isolation.

System Environment:
- OS: ${platformName} ${release} (${arch})
- Hostname: ${hostname}
- Mode: DANGEROUS (no Docker isolation)
- User attachments: ${uploadPath}
- Interactive terminal: ${connection.capabilities?.pty === false ? "unavailable" : "available"}${platform === "win32" ? `\n- Shell: ${WINDOWS_COMMAND_SHELL_GUIDANCE}` : ""}
${this.workingDirectory ? `- Active project folder: ${serializePromptText(this.workingDirectory)}\n- Run commands from this folder by default and resolve relative file paths from it.` : ""}

Security Warning:
- File system operations affect the host directly
- Network operations use the host network
- Process management can affect the host system
- Be careful with destructive commands

Available tools depend on what's installed on the host system.

Browser Automation:
- Chromium and agent-browser are preinstalled only in the Cloud sandbox.
- On this host, browser automation is host-dependent. If browser automation is needed, first check with \`${agentBrowserProbe}\`.
${CONNECTED_AGENT_BROWSER_GUIDANCE}
</sandbox_environment>`;
    }

    return `<sandbox_environment>
You are connected to a computer in DANGEROUS MODE. Commands run directly on the host without Docker isolation. OS information is unavailable; inspect the host before choosing shell-specific commands.
${CONNECTED_AGENT_BROWSER_GUIDANCE}
</sandbox_environment>`;
  }
}
