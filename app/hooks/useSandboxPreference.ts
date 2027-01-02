"use client";

import {
  useState,
  useEffect,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { SandboxPreference } from "@/types/chat";
import { toast } from "sonner";
import type {
  DesktopSandboxBridge,
  HeartbeatAuthSettlementOutcome,
  NativeAuthFrontendState,
} from "@/app/services/desktop-sandbox-bridge";
import {
  DESKTOP_UPDATE_URL,
  isTauriEnvironment,
  openInBrowser,
} from "@/app/hooks/useTauri";
import { getDesktopFileFailure } from "@/lib/centrifugo/desktop-file-errors";
import {
  captureAuthenticatedEvent,
  getPermittedAnalyticsUserId,
  subscribeAuthenticatedAnalytics,
} from "@/lib/analytics/client";
import { isEnvironmentPreference } from "@/lib/sandbox/environment";
import { hasPendingSavedLoginReauthCloud } from "@/app/hooks/useSavedLogins";
import { isUnauthenticatedConvexError } from "@/lib/auth/expected-auth-errors";
import { disposeDesktopEventListener } from "@/lib/utils/desktop-event-cleanup";
import { isSigningOut, onSignOut } from "@/lib/utils/sign-out-intent";
import { DesktopRelayTelemetry } from "@/lib/analytics/desktop-relay";
import {
  createDesktopReturnReporter,
  reportDesktopReturn,
} from "@/app/services/local-auto-continue-client";
import {
  readConvexAuthProviderState,
  readConvexAuthStaleServerAction,
  type ConvexAuthProviderState,
} from "@/lib/auth/convex-auth-diagnostics";
import {
  readReloadStorage,
  reloadDocument,
  requestClientStalenessReload,
} from "@/app/components/ChunkLoadRecovery";
import { LOCAL_SANDBOX_PRESENCE_GRACE_MS } from "@/lib/centrifugo/presence";

export type DesktopBridgeStatus =
  "idle" | "connecting" | "connected" | "failed";

export type SetSandboxPreference = (
  preference: SandboxPreference,
  options?: { remember?: boolean },
) => void;

interface SandboxPreferenceState {
  sandboxPreference: SandboxPreference;
  hasExplicitSandboxPreference: boolean;
  setSandboxPreference: SetSandboxPreference;
  resetSandboxPreference: () => void;
  desktopBridgeActive: boolean;
  desktopBridgeStatus: DesktopBridgeStatus;
  desktopEnvironmentId?: string;
  retryDesktopBridge: () => void;
}

// Module-level singleton to survive React strict mode double-mount
let activeBridge: DesktopSandboxBridge | null = null;
let pendingBridge: {
  bridge: DesktopSandboxBridge;
  generation: number;
  stopPromise: Promise<void> | null;
} | null = null;
let bridgeStartPromise: Promise<DesktopSandboxBridge | null> | null = null;

function stopPendingBridge(options?: {
  pageUnloading?: boolean;
  awaitDisconnect?: boolean;
}): Promise<void> | undefined {
  const pending = pendingBridge;
  pendingBridge = null;
  if (!pending) return undefined;
  pending.stopPromise ??= pending.bridge.stop(options);
  return pending.stopPromise;
}
let bridgeGeneration = 0;
let bridgeStateListener:
  | ((
      active: boolean,
      status: DesktopBridgeStatus,
      environmentId?: string,
    ) => void)
  | null = null;
let bridgeRetryListener: (() => void) | null = null;
let bridgeAuthRecoveryFlushListener: (() => void) | null = null;
let bridgeStatus: DesktopBridgeStatus = "idle";
let bridgeEnvironmentId: string | undefined;
// Page-lifetime: reports this page's reconnects so a stopped run can continue.
const desktopReturnReporter = createDesktopReturnReporter({
  report: reportDesktopReturn,
});

function publishBridgeState(
  active: boolean,
  status: DesktopBridgeStatus,
  environmentId?: string,
): void {
  bridgeStatus = status;
  if (environmentId) bridgeEnvironmentId = environmentId;
  bridgeStateListener?.(active, status, bridgeEnvironmentId);
}

const DESKTOP_BRIDGE_RECOVERY_DELAYS_MS = [
  1_000, 3_000, 8_000, 16_000, 30_000, 60_000,
];
const DESKTOP_BRIDGE_MAX_RECOVERY_ATTEMPTS = 6;
// Brief recoveries during an origin outage must not continually refill the budget.
const DESKTOP_BRIDGE_STABLE_RESET_MS = 5 * 60_000;
const DESKTOP_BRIDGE_RESUME_COOLDOWN_MS = 60_000;
type RecoverableDesktopTerminationReason =
  "connection_not_found" | "connection_inactive" | "transport_disconnected";
type DesktopBridgeRecoveryReason =
  RecoverableDesktopTerminationReason | "startup_failed";
const RECOVERABLE_DESKTOP_TERMINATIONS =
  new Set<RecoverableDesktopTerminationReason>([
    "connection_not_found",
    "connection_inactive",
    "transport_disconnected",
  ]);

function isRecoverableDesktopTermination(
  reason: string,
): reason is RecoverableDesktopTerminationReason {
  return RECOVERABLE_DESKTOP_TERMINATIONS.has(
    reason as RecoverableDesktopTerminationReason,
  );
}
let bridgeRecoveryAttempt = 0;
let bridgeRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
let bridgeStableResetTimer: ReturnType<typeof setTimeout> | null = null;
// Only transient failures may be retried on wake/network recovery. Never
// restart a bridge terminated by an authentication or ownership failure.
let bridgeRecoveryExhausted = false;
let bridgeRecoveryPausedOffline = false;
let bridgeRecoveryResumeAt = 0;
let activeBridgeOwnerId: string | undefined;
let bridgeStoppedForConvexAuthRecovery: {
  ownerId: string | undefined;
  waitingForLeaveReady: boolean;
} | null = null;
let bridgeConvexAuthRecoveryAttempted = false;
let convexAuthReadyEpoch = 0;
let lastSnapshotConvexReady = false;
let lastSnapshotOwnerId: string | undefined;
let bridgeStartAuthReadyEpoch = -1;
let bridgeConnectedAuthReadyEpoch = -1;
const bridgeTelemetry = new DesktopRelayTelemetry(captureAuthenticatedEvent);
// The bridge outlives the consumer that created it, so its auth-stop
// diagnostics read the latest committed consumer rather than a render closure.
// Each commit's snapshot object is its owner token for cleanup.
let nativeAuthFrontendSnapshot: {
  state: NativeAuthFrontendState;
  isRefreshing: boolean;
  ownerId?: string;
  consumer: symbol;
} | null = null;

function readNativeAuthFrontendState(): NativeAuthFrontendState {
  return nativeAuthFrontendSnapshot?.state ?? "unavailable";
}

function isSnapshotConvexReady(
  snapshot: typeof nativeAuthFrontendSnapshot,
): boolean {
  return (
    snapshot?.state === "owner_present_convex_authenticated" &&
    !snapshot.isRefreshing
  );
}

function readCurrentAuthReadyEpoch(): number {
  const inProviderRecovery = REGISTRATION_AUTH_WAIT_PROVIDER_STATES.has(
    readConvexAuthProviderState(),
  );
  return !inProviderRecovery &&
    isSnapshotConvexReady(nativeAuthFrontendSnapshot)
    ? convexAuthReadyEpoch
    : -1;
}

function armConvexAuthRecovery(
  baselineAuthReadyEpoch: number,
  generation: number,
  expectedOwnerId: string | undefined,
): boolean {
  if (
    bridgeConvexAuthRecoveryAttempted ||
    isSigningOut() ||
    generation !== bridgeGeneration
  ) {
    return false;
  }
  const snapshot = nativeAuthFrontendSnapshot;
  const alreadyConvexReady = isSnapshotConvexReady(snapshot);
  if (
    alreadyConvexReady &&
    snapshot?.ownerId === expectedOwnerId &&
    convexAuthReadyEpoch !== baselineAuthReadyEpoch
  ) {
    // Convex already committed fresh authentication for the same owner after
    // this attempt began; trigger the single bounded recovery restart
    // immediately instead of waiting for a non-ready transition that may never occur.
    if (activeBridge?.getConnectionId()) return false;
    bridgeConvexAuthRecoveryAttempted = true;
    bridgeStoppedForConvexAuthRecovery = null;
    advanceBridgeGeneration();
    clearBridgeRecovery(true);
    bridgeStartPromise = null;
    publishBridgeState(false, "connecting");
    bridgeRetryListener?.();
    return true;
  }
  bridgeStoppedForConvexAuthRecovery = {
    ownerId: snapshot?.ownerId,
    waitingForLeaveReady: alreadyConvexReady,
  };
  return false;
}

// A registration sent while our token recovery holds Convex in loading can
// reach the backend after the SDK clears auth for a null token. Hold it until
// Convex commits the session's auth result; provider readiness alone can
// precede the backend's acknowledgement.
const REGISTRATION_AUTH_WAIT_PROVIDER_STATES = new Set<ConvexAuthProviderState>(
  ["token_recovery", "authkit_loading_and_token_recovery"],
);
const SETTLED_REGISTRATION_AUTH_STATES = new Set<NativeAuthFrontendState>([
  "owner_present_convex_authenticated",
  // Terminal: registration proceeds and keeps its existing rejection path.
  "owner_present_convex_unauthenticated",
]);
// Woken on each committed auth/owner change and each generation change, then
// removed; a wait never outlives the commit, cancellation or stop that ends it.
// Registration and held heartbeats share these waiters.
const registrationAuthWaiters = new Set<() => void>();
// Generations whose start passed the registration gate and has not settled:
// a registration may be in flight, so this page must not unload under it.
const releasedRegistrationGenerations = new Set<number>();

function notifyRegistrationAuthWaiters(): void {
  for (const wake of [...registrationAuthWaiters]) wake();
}

function advanceBridgeGeneration(): void {
  bridgeGeneration += 1;
  notifyRegistrationAuthWaiters();
  checkHeartbeatAuthSettlement();
}

// Diagnostics only: at most one pending observation of the next committed
// Convex auth result after a heartbeat auth stop the bridge offered. Bound to
// this mounted consumer, the stop's bridge generation and session owner.
// It never wakes, starts or stops a bridge.
let heartbeatAuthSettlement: {
  generation: number;
  ownerId: string;
  consumer: symbol;
  deadline: number;
  report: (outcome: HeartbeatAuthSettlementOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
} | null = null;

function clearHeartbeatAuthSettlement(): void {
  if (!heartbeatAuthSettlement) return;
  clearTimeout(heartbeatAuthSettlement.timer);
  heartbeatAuthSettlement = null;
}

function checkHeartbeatAuthSettlement(expired = false): void {
  const pending = heartbeatAuthSettlement;
  if (!pending) return;
  const snapshot = nativeAuthFrontendSnapshot;
  if (
    pending.generation !== bridgeGeneration ||
    snapshot?.consumer !== pending.consumer ||
    snapshot.ownerId !== pending.ownerId ||
    getPermittedAnalyticsUserId() !== pending.ownerId
  ) {
    clearHeartbeatAuthSettlement();
    return;
  }

  const loading = snapshot.state === "owner_present_convex_loading";
  if (loading && !expired) return;
  clearHeartbeatAuthSettlement();

  // A suspended webview can commit before its overdue timer callback runs.
  // Do not attribute a settled result outside the observed time window.
  if (!loading && !(performance.now() < pending.deadline)) return;
  try {
    if (loading) pending.report("unsettled");
    if (snapshot.state === "owner_present_convex_authenticated")
      pending.report("authenticated");
    if (snapshot.state === "owner_present_convex_unauthenticated")
      pending.report("unauthenticated");
  } catch {
    // Diagnostics only.
  }
}

function observeHeartbeatAuthSettlement(
  generation: number,
  ownerId: string | undefined,
  report: (outcome: HeartbeatAuthSettlementOutcome) => void,
): void {
  const snapshot = nativeAuthFrontendSnapshot;
  if (
    heartbeatAuthSettlement ||
    generation !== bridgeGeneration ||
    ownerId === undefined ||
    snapshot?.ownerId !== ownerId ||
    getPermittedAnalyticsUserId() !== ownerId ||
    snapshot.state !== "owner_present_convex_loading"
  )
    return;
  const pending = {
    generation,
    ownerId,
    consumer: snapshot.consumer,
    deadline: performance.now() + LOCAL_SANDBOX_PRESENCE_GRACE_MS,
    report,
    timer: setTimeout(() => {
      if (heartbeatAuthSettlement === pending)
        checkHeartbeatAuthSettlement(true);
    }, LOCAL_SANDBOX_PRESENCE_GRACE_MS),
  };
  heartbeatAuthSettlement = pending;
}

function createRegistrationAuthGate(
  generation: number,
  ownerId: string | undefined,
) {
  // Recovery can finish during the native probes, before Convex acknowledges it.
  let waitingForConvex = REGISTRATION_AUTH_WAIT_PROVIDER_STATES.has(
    readConvexAuthProviderState(),
  );
  return (signal: AbortSignal): true | Promise<void> => {
    if (signal.aborted || generation !== bridgeGeneration) {
      throw new Error("Desktop bridge stopped during startup");
    }
    const snapshot = nativeAuthFrontendSnapshot;
    if (snapshot?.ownerId !== undefined && snapshot.ownerId !== ownerId) {
      // The owner may change while the native probes run, before the first
      // auth check. A fresh generation must own the replacement's start.
      advanceBridgeGeneration();
      bridgeStartPromise = null;
      bridgeRetryListener?.();
      throw new Error("Desktop bridge stopped during startup");
    }
    waitingForConvex ||= REGISTRATION_AUTH_WAIT_PROVIDER_STATES.has(
      readConvexAuthProviderState(),
    );
    if (
      snapshot?.state !== "owner_absent" &&
      (ownerId === undefined || snapshot?.ownerId === ownerId) &&
      (!waitingForConvex ||
        (snapshot && SETTLED_REGISTRATION_AUTH_STATES.has(snapshot.state)))
    ) {
      releasedRegistrationGenerations.add(generation);
      return true;
    }
    return new Promise<void>((resolve) => {
      const wake = () => {
        registrationAuthWaiters.delete(wake);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      registrationAuthWaiters.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  };
}

// The committed snapshot while it still belongs to this bridge generation's
// session owner; null once the generation or owner has been replaced.
function bridgeAuthOwnerSnapshot(
  generation: number,
  ownerId: string | undefined,
) {
  const snapshot = nativeAuthFrontendSnapshot;
  return generation === bridgeGeneration &&
    ownerId !== undefined &&
    snapshot?.ownerId === ownerId
    ? snapshot
    : null;
}

// The same race for an established bridge: a periodic heartbeat sent while our
// token recovery holds this owner's Convex session in loading can reach the
// backend after the SDK clears auth. The bridge bounds the hold; only a later
// committed authenticated result for the same owner and generation resumes it,
// and an ended session or replaced owner stops it unsent. Every other state
// sends as before, so the server still decides ordinary auth failures.
function createHeartbeatAuthGate(
  generation: number,
  ownerId: string | undefined,
) {
  return (
    signal: AbortSignal,
    previouslyDeferred: boolean,
  ): boolean | Promise<void> => {
    if (
      nativeAuthFrontendSnapshot?.ownerId &&
      nativeAuthFrontendSnapshot.ownerId !== ownerId
    ) {
      return false;
    }
    const snapshot = bridgeAuthOwnerSnapshot(generation, ownerId);
    if (previouslyDeferred) {
      if (
        !snapshot ||
        snapshot.state === "owner_present_convex_unauthenticated"
      )
        return false;
      if (
        snapshot.state === "owner_present_convex_authenticated" &&
        !snapshot.isRefreshing
      )
        return true;
    } else if (
      !snapshot ||
      snapshot.state !== "owner_present_convex_loading" ||
      !REGISTRATION_AUTH_WAIT_PROVIDER_STATES.has(readConvexAuthProviderState())
    ) {
      return true;
    }
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const wake = () => {
        registrationAuthWaiters.delete(wake);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      registrationAuthWaiters.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  };
}

/**
 * Whether an explicit Reconnect should reload this document instead of
 * restarting the transport. Only when this consumer's committed owner is held
 * in token recovery after the current auth context's AuthKit token call was
 * rejected as a stale Server Action, which no retry from this document can
 * fix. Never while a live connection or an in-flight registration would be
 * cut off by the unload.
 */
function shouldReloadForStaleAuthAction(
  ownerId: string | undefined,
  consumer: symbol,
): boolean {
  const snapshot = nativeAuthFrontendSnapshot;
  return (
    !!ownerId &&
    snapshot?.consumer === consumer &&
    snapshot.ownerId === ownerId &&
    snapshot.state === "owner_present_convex_loading" &&
    REGISTRATION_AUTH_WAIT_PROVIDER_STATES.has(readConvexAuthProviderState()) &&
    readConvexAuthStaleServerAction() &&
    !activeBridge?.getConnectionId() &&
    releasedRegistrationGenerations.size === 0 &&
    navigator.onLine !== false
  );
}

function clearBridgeRecovery(resetAttempt: boolean): void {
  if (bridgeRecoveryTimer) {
    clearTimeout(bridgeRecoveryTimer);
    bridgeRecoveryTimer = null;
  }
  if (bridgeStableResetTimer) {
    clearTimeout(bridgeStableResetTimer);
    bridgeStableResetTimer = null;
  }
  if (resetAttempt) {
    bridgeRecoveryAttempt = 0;
  }
}

function scheduleStableRecoveryReset(generation: number): void {
  if (bridgeStableResetTimer) clearTimeout(bridgeStableResetTimer);
  bridgeStableResetTimer = setTimeout(() => {
    bridgeStableResetTimer = null;
    if (generation !== bridgeGeneration) return;
    bridgeRecoveryAttempt = 0;
  }, DESKTOP_BRIDGE_STABLE_RESET_MS);
}

export function useSandboxPreference(
  isAuthenticated: boolean,
  // In memory only: distinguishes an account replacement that keeps
  // isAuthenticated true while registration waits.
  ownerId?: string,
  hasPendingComposerWork?: () => boolean,
): SandboxPreferenceState {
  const [desktopBridgeActive, setDesktopBridgeActive] = useState(false);
  const [desktopBridgeStatus, setDesktopBridgeStatus] =
    useState<DesktopBridgeStatus>("idle");
  const [desktopBridgeRetryAttempt, setDesktopBridgeRetryAttempt] = useState(0);
  const [desktopEnvironmentId, setDesktopEnvironmentId] = useState<string>();
  const [authConsumer] = useState(() => Symbol());

  const convexAuth = useConvexAuth();
  const { isRefreshing } = convexAuth;
  const nativeAuthFrontendState: NativeAuthFrontendState = !isAuthenticated
    ? "owner_absent"
    : convexAuth.isLoading
      ? "owner_present_convex_loading"
      : convexAuth.isAuthenticated
        ? "owner_present_convex_authenticated"
        : "owner_present_convex_unauthenticated";
  const committedOwnerId = isAuthenticated ? ownerId : undefined;
  useLayoutEffect(() => {
    const snapshot = {
      state: nativeAuthFrontendState,
      isRefreshing,
      ownerId: committedOwnerId,
      consumer: authConsumer,
    };
    nativeAuthFrontendSnapshot = snapshot;
    const ready = isSnapshotConvexReady(snapshot);
    if (
      ready &&
      (!lastSnapshotConvexReady || lastSnapshotOwnerId !== committedOwnerId)
    ) {
      convexAuthReadyEpoch += 1;
    }
    lastSnapshotConvexReady = ready;
    lastSnapshotOwnerId = committedOwnerId;
    notifyRegistrationAuthWaiters();
    checkHeartbeatAuthSettlement();
    return () => {
      if (nativeAuthFrontendSnapshot === snapshot) {
        nativeAuthFrontendSnapshot = null;
      }
    };
  }, [nativeAuthFrontendState, isRefreshing, committedOwnerId, authConsumer]);
  useLayoutEffect(
    () => () => {
      if (heartbeatAuthSettlement?.consumer === authConsumer) {
        clearHeartbeatAuthSettlement();
      }
    },
    [authConsumer],
  );

  const initialStoredPreference = (): SandboxPreference => {
    if (typeof window === "undefined") return "e2b";
    // The main window owns the local bridge. A secondary window must not
    // inherit a remembered "this computer" default or change the main one.
    if (window.__HACKERAI_TASK_WINDOW__) return "e2b";
    const stored = localStorage.getItem("sandbox-preference");
    if (stored)
      return stored === "tauri" ? "desktop" : (stored as SandboxPreference);
    return isTauriEnvironment() ? "desktop" : "e2b";
  };

  const newChatPreferenceRef = useRef<SandboxPreference>(
    initialStoredPreference(),
  );
  const [sandboxPreference, setSandboxPreferenceState] =
    useState<SandboxPreference>(() => {
      // A pending Sign in again flow starts its created chat in Cloud
      // without changing the user's remembered default for later new chats.
      return hasPendingSavedLoginReauthCloud()
        ? "e2b"
        : newChatPreferenceRef.current;
    });

  const [hasExplicitSandboxPreference, setHasExplicitSandboxPreference] =
    useState(
      () =>
        typeof window !== "undefined" &&
        !window.__HACKERAI_TASK_WINDOW__ &&
        Boolean(localStorage.getItem("sandbox-preference")),
    );
  const resolvedPreference = useQuery(
    api.localSandbox.resolveEnvironmentPreference,
    isAuthenticated &&
      sandboxPreference !== "desktop" &&
      sandboxPreference !== "e2b" &&
      !isEnvironmentPreference(sandboxPreference)
      ? { preference: sandboxPreference }
      : "skip",
  );
  // A stop waiting for this computer. It can be recorded after this page is
  // already connected, so the reporter reports again whenever it changes.
  const awaitingReturnStop = useQuery(
    api.agentLocalAutoContinues.getAwaitingReturn,
    isAuthenticated && desktopEnvironmentId
      ? { environmentId: desktopEnvironmentId }
      : "skip",
  );
  useEffect(() => {
    if (awaitingReturnStop !== undefined)
      desktopReturnReporter.onAwaitingStop(awaitingReturnStop);
  }, [awaitingReturnStop]);
  const upgradedPreference =
    sandboxPreference === "desktop" && desktopEnvironmentId
      ? `desktop-environment:${desktopEnvironmentId}`
      : resolvedPreference;
  useEffect(() => {
    if (
      typeof upgradedPreference !== "string" ||
      !isEnvironmentPreference(upgradedPreference)
    )
      return;
    if (newChatPreferenceRef.current === sandboxPreference) {
      newChatPreferenceRef.current = upgradedPreference;
      if (localStorage.getItem("sandbox-preference") === sandboxPreference) {
        localStorage.setItem("sandbox-preference", upgradedPreference);
      }
    }
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setSandboxPreferenceState((current) =>
        current === sandboxPreference ? upgradedPreference : current,
      );
    });
    return () => {
      cancelled = true;
    };
  }, [upgradedPreference, sandboxPreference]);

  const connectDesktopMutation = useMutation(api.localSandbox.connectDesktop);
  const refreshTokenMutation = useMutation(
    api.localSandbox.refreshCentrifugoTokenDesktop,
  );
  const disconnectMutation = useMutation(api.localSandbox.disconnectDesktop);

  const heartbeatMutation = useMutation(api.localSandbox.heartbeatDesktop);
  const connectDesktopRef = useRef(connectDesktopMutation);
  const refreshTokenRef = useRef(refreshTokenMutation);
  const disconnectRef = useRef(disconnectMutation);
  const heartbeatRef = useRef(heartbeatMutation);
  useEffect(() => {
    connectDesktopRef.current = connectDesktopMutation;
    refreshTokenRef.current = refreshTokenMutation;
    disconnectRef.current = disconnectMutation;
    heartbeatRef.current = heartbeatMutation;
  }, [
    connectDesktopMutation,
    refreshTokenMutation,
    disconnectMutation,
    heartbeatMutation,
  ]);

  useEffect(() => {
    let cancelled = false;
    const updateBridgeState = (
      active: boolean,
      status: DesktopBridgeStatus,
      environmentId?: string,
    ) => {
      if (cancelled) return;
      if (environmentId) setDesktopEnvironmentId(environmentId);
      setDesktopBridgeActive(active);
      setDesktopBridgeStatus(status);
    };
    const syncBridgeState = (active: boolean, status: DesktopBridgeStatus) => {
      queueMicrotask(() => {
        updateBridgeState(active, status);
      });
    };
    const syncDesktopEnvironmentId = (environmentId: string | undefined) => {
      queueMicrotask(() => {
        if (!cancelled) setDesktopEnvironmentId(environmentId);
      });
    };
    const scheduleBridgeRecovery = (
      reason: DesktopBridgeRecoveryReason,
      generation: number,
    ): boolean => {
      if (generation !== bridgeGeneration) return false;

      clearBridgeRecovery(false);
      if (bridgeRecoveryAttempt >= DESKTOP_BRIDGE_MAX_RECOVERY_ATTEMPTS) {
        const attempts = bridgeRecoveryAttempt;
        console.warn("[DesktopSandboxBridge] Automatic recovery exhausted", {
          reason,
          attempts,
        });
        captureAuthenticatedEvent("desktop_bridge_recovery_exhausted", {
          clientSurface: "desktop_bridge",
          reason,
          attempts,
        });
        clearBridgeRecovery(false);
        bridgeRecoveryExhausted = true;
        bridgeRecoveryPausedOffline = false;
        bridgeRecoveryResumeAt = Date.now() + DESKTOP_BRIDGE_RESUME_COOLDOWN_MS;
        publishBridgeState(false, "failed");
        return true;
      }
      if (navigator.onLine === false) {
        bridgeRecoveryPausedOffline = true;
        publishBridgeState(false, "connecting");
        return true;
      }

      const delayMs =
        DESKTOP_BRIDGE_RECOVERY_DELAYS_MS[
          Math.min(
            bridgeRecoveryAttempt,
            DESKTOP_BRIDGE_RECOVERY_DELAYS_MS.length - 1,
          )
        ];
      bridgeRecoveryAttempt += 1;
      const attempt = bridgeRecoveryAttempt;
      console.warn("[DesktopSandboxBridge] Automatic recovery scheduled", {
        reason,
        attempt,
        delayMs,
      });
      bridgeTelemetry.record("desktop_bridge_recovery_scheduled", {
        clientSurface: "desktop_bridge",
        reason,
        attempt,
        delayMs,
      });
      publishBridgeState(false, "connecting");
      bridgeRecoveryTimer = setTimeout(() => {
        bridgeRecoveryTimer = null;
        if (generation !== bridgeGeneration) return;
        advanceBridgeGeneration();
        bridgeStartPromise = null;
        bridgeRetryListener?.();
      }, delayMs);
      return true;
    };

    if (!isAuthenticated || !isTauriEnvironment()) {
      bridgeRecoveryExhausted = false;
      bridgeRecoveryPausedOffline = false;
      bridgeRecoveryResumeAt = 0;
      activeBridgeOwnerId = undefined;
      bridgeStoppedForConvexAuthRecovery = null;
      bridgeConvexAuthRecoveryAttempted = false;
      bridgeStartAuthReadyEpoch = -1;
      bridgeConnectedAuthReadyEpoch = -1;
      // Never carry diagnostics from a signed-out user into another session.
      bridgeTelemetry.reset();
      desktopReturnReporter.reset();
      syncDesktopEnvironmentId(undefined);
      bridgeStateListener = null;
      bridgeRetryListener = null;
      bridgeAuthRecoveryFlushListener = null;
      bridgeStatus = "idle";
      bridgeEnvironmentId = undefined;
      advanceBridgeGeneration();
      bridgeStartPromise = null;
      const bridgeToStop = activeBridge;
      activeBridge = null;
      const pendingStop = stopPendingBridge();
      clearBridgeRecovery(true);
      void bridgeToStop?.stop();
      void pendingStop;
      syncBridgeState(false, "idle");
      return () => {
        cancelled = true;
      };
    }

    const ownerChanged =
      activeBridgeOwnerId !== undefined &&
      committedOwnerId !== undefined &&
      activeBridgeOwnerId !== committedOwnerId;
    if (ownerChanged) {
      bridgeRecoveryExhausted = false;
      bridgeRecoveryPausedOffline = false;
      bridgeRecoveryResumeAt = 0;
      bridgeStoppedForConvexAuthRecovery = null;
      bridgeConvexAuthRecoveryAttempted = false;
      bridgeStartAuthReadyEpoch = -1;
      bridgeConnectedAuthReadyEpoch = -1;
      bridgeTelemetry.reset();
      desktopReturnReporter.reset();
      bridgeStatus = "idle";
      advanceBridgeGeneration();
      bridgeStartPromise = null;
      const bridgeToStop = activeBridge;
      activeBridge = null;
      const pendingStop = stopPendingBridge();
      clearBridgeRecovery(true);
      void bridgeToStop?.stop();
      void pendingStop;
    }
    if (committedOwnerId !== undefined) {
      activeBridgeOwnerId = committedOwnerId;
    }

    bridgeStateListener = updateBridgeState;
    const requestBridgeRetry = () =>
      setDesktopBridgeRetryAttempt((attempt) => attempt + 1);
    bridgeRetryListener = requestBridgeRetry;

    // The singleton survives remounts; its events and timers must target the
    // currently mounted consumer, not the component that first started it.
    const releaseBridgeForPageExit = () => {
      bridgeTelemetry.flush();
      advanceBridgeGeneration();
      clearBridgeRecovery(true);
      activeBridgeOwnerId = undefined;
      bridgeStoppedForConvexAuthRecovery = null;
      bridgeConvexAuthRecoveryAttempted = false;
      bridgeStartAuthReadyEpoch = -1;
      bridgeConnectedAuthReadyEpoch = -1;
      bridgeStartPromise = null;
      bridgeStateListener = null;
      bridgeRetryListener = null;
      bridgeAuthRecoveryFlushListener = null;
      bridgeStatus = "idle";
      bridgeEnvironmentId = undefined;
      const bridge = activeBridge;
      activeBridge = null;
      const pending = pendingBridge;
      pendingBridge = null;
      return {
        bridge,
        pending: pending && pending.bridge !== bridge ? pending : null,
      };
    };
    const handleBeforeUnload = () => {
      // A reload is not a quit: the run it stops may continue on the next
      // page. A sign-out that outran its own stop below still ends on purpose.
      const { bridge, pending } = releaseBridgeForPageExit();
      const stopOptions = { pageUnloading: !isSigningOut() };
      void bridge?.stop(stopOptions);
      if (pending) {
        pending.stopPromise ??= pending.bridge.stop(stopOptions);
        void pending.stopPromise;
      }
    };
    // An unloading page's notice may never leave it, so a sign-out ends the
    // bridge on purpose and waits for that notice before navigating. It also
    // waits for the disconnect, which Convex would otherwise ask to confirm.
    const handleSignOut = async () => {
      desktopReturnReporter.reset();
      const { bridge, pending } = releaseBridgeForPageExit();
      if (pending) {
        pending.stopPromise ??= pending.bridge.stop({ awaitDisconnect: true });
      }
      await Promise.all([
        bridge?.stop({ awaitDisconnect: true }),
        pending?.stopPromise,
      ]);
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    const removeSignOutHandler = onSignOut(handleSignOut);
    const cleanup = () => {
      cancelled = true;
      if (bridgeStateListener === updateBridgeState) bridgeStateListener = null;
      if (bridgeRetryListener === requestBridgeRetry)
        bridgeRetryListener = null;
      window.removeEventListener("beforeunload", handleBeforeUnload);
      removeSignOutHandler();
    };

    // A connection ID survives transient transport outages. Preserve the
    // actual readiness state and any backoff instead of declaring it ready.
    if (
      activeBridge?.getConnectionId() ||
      bridgeRecoveryTimer ||
      bridgeStatus === "failed" ||
      bridgeRecoveryExhausted
    ) {
      syncDesktopEnvironmentId(
        bridgeEnvironmentId ?? activeBridge?.getEnvironmentId?.(),
      );
      syncBridgeState(bridgeStatus === "connected", bridgeStatus);
      return cleanup;
    }

    if (navigator.onLine === false) {
      bridgeRecoveryPausedOffline = true;
      bridgeStatus = "connecting";
      syncBridgeState(false, "connecting");
      return cleanup;
    }
    bridgeRecoveryPausedOffline = false;

    async function startBridge() {
      const startGeneration = bridgeGeneration;
      const startOwnerId = nativeAuthFrontendSnapshot?.ownerId;
      publishBridgeState(false, "connecting");
      try {
        if (!bridgeStartPromise) {
          const generation = startGeneration;
          bridgeStartAuthReadyEpoch = readCurrentAuthReadyEpoch();
          bridgeConnectedAuthReadyEpoch = bridgeStartAuthReadyEpoch;
          let startPromise: Promise<DesktopSandboxBridge | null>;
          startPromise = import("@/app/services/desktop-sandbox-bridge")
            .then(
              async ({ DesktopSandboxBridge: DesktopSandboxBridgeClass }) => {
                if (generation !== bridgeGeneration) return null;

                let terminatedDuringStart = false;
                const bridge = new DesktopSandboxBridgeClass({
                  relayTelemetry: bridgeTelemetry,
                  connectDesktop: (args) => connectDesktopRef.current(args),
                  refreshCentrifugoTokenDesktop: (args) =>
                    refreshTokenRef.current(args),
                  disconnectDesktop: (args) => disconnectRef.current(args),
                  heartbeatDesktop: async (args) => {
                    const result = await heartbeatRef.current(args);
                    if (
                      result.success &&
                      generation === bridgeGeneration &&
                      !isSigningOut()
                    ) {
                      desktopReturnReporter.onReady(args.connectionId);
                    }
                    return result;
                  },
                  readNativeAuthFrontendState,
                  readNativeAuthProviderState: readConvexAuthProviderState,
                  registrationAuthGate: createRegistrationAuthGate(
                    generation,
                    startOwnerId,
                  ),
                  heartbeatAuthGate: createHeartbeatAuthGate(
                    generation,
                    startOwnerId,
                  ),
                  // Diagnostics only, under the heartbeat gate's own fence.
                  readHeartbeatAuthHoldFrontendState: () =>
                    bridgeAuthOwnerSnapshot(generation, startOwnerId)?.state,
                  // Diagnostics only, under the same fence, for registration rejections.
                  readRegistrationAuthRefreshing: () =>
                    bridgeAuthOwnerSnapshot(generation, startOwnerId)
                      ?.isRefreshing,
                  observeHeartbeatAuthSettlement: (report) =>
                    observeHeartbeatAuthSettlement(
                      generation,
                      startOwnerId,
                      report,
                    ),
                  onConnectionState: (state, environmentId) => {
                    if (generation !== bridgeGeneration) return;
                    desktopReturnReporter.onState(
                      state,
                      bridge.getConnectionId(),
                    );
                    if (state === "connected") {
                      bridgeRecoveryExhausted = false;
                      bridgeStoppedForConvexAuthRecovery = null;
                      bridgeConvexAuthRecoveryAttempted = false;
                      bridgeConnectedAuthReadyEpoch =
                        readCurrentAuthReadyEpoch();
                      scheduleStableRecoveryReset(generation);
                    } else if (bridgeStableResetTimer) {
                      clearTimeout(bridgeStableResetTimer);
                      bridgeStableResetTimer = null;
                    }
                    publishBridgeState(
                      state === "connected",
                      state,
                      environmentId,
                    );
                  },
                  onTerminated: (reason) => {
                    if (generation !== bridgeGeneration) return;
                    terminatedDuringStart = true;
                    desktopReturnReporter.onTerminated();
                    if (activeBridge === bridge) activeBridge = null;
                    if (!isRecoverableDesktopTermination(reason)) {
                      bridgeRecoveryExhausted = false;
                      bridgeRecoveryPausedOffline = false;
                      if (
                        reason === "unauthenticated" &&
                        isAuthenticated &&
                        armConvexAuthRecovery(
                          bridgeConnectedAuthReadyEpoch,
                          generation,
                          startOwnerId,
                        )
                      ) {
                        return;
                      }
                      if (reason !== "unauthenticated" || !isAuthenticated) {
                        bridgeStoppedForConvexAuthRecovery = null;
                      }
                      clearBridgeRecovery(true);
                      publishBridgeState(false, "failed");
                      return;
                    }
                    scheduleBridgeRecovery(reason, generation);
                  },
                });

                const pendingEntry: {
                  bridge: DesktopSandboxBridge;
                  generation: number;
                  stopPromise: Promise<void> | null;
                } = { bridge, generation, stopPromise: null };
                pendingBridge = pendingEntry;
                try {
                  await bridge.start();
                } catch (error) {
                  if (pendingBridge === pendingEntry) pendingBridge = null;
                  pendingEntry.stopPromise ??= bridge.stop();
                  await pendingEntry.stopPromise;
                  // A start canceled during its registration wait or already
                  // handled by onTerminated must not overwrite terminal state
                  // or double-schedule startup_failed recovery.
                  if (
                    generation !== bridgeGeneration ||
                    terminatedDuringStart
                  ) {
                    return null;
                  }
                  throw error;
                }

                if (pendingBridge === pendingEntry) pendingBridge = null;
                if (generation !== bridgeGeneration) {
                  pendingEntry.stopPromise ??= bridge.stop();
                  await pendingEntry.stopPromise;
                  return null;
                }
                activeBridge = bridge;
                return bridge;
              },
            )
            .finally(() => {
              releasedRegistrationGenerations.delete(generation);
              if (bridgeStartPromise === startPromise) {
                bridgeStartPromise = null;
                bridgeAuthRecoveryFlushListener?.();
              }
            });
          bridgeStartPromise = startPromise;
        }

        const bridge = await bridgeStartPromise;
        if (
          cancelled ||
          !bridge ||
          bridge !== activeBridge ||
          startGeneration !== bridgeGeneration
        )
          return;

        if (
          bridgeStatus !== "failed" &&
          bridge.isRelayConnected?.() !== false
        ) {
          bridgeStoppedForConvexAuthRecovery = null;
          bridgeConvexAuthRecoveryAttempted = false;
          bridgeConnectedAuthReadyEpoch = readCurrentAuthReadyEpoch();
          publishBridgeState(true, "connected", bridge.getEnvironmentId?.());
        }
      } catch (error) {
        if (cancelled) return;
        if (getDesktopFileFailure(error) === "native_ipc_denied") {
          bridgeRecoveryExhausted = false;
          bridgeRecoveryPausedOffline = false;
          bridgeStoppedForConvexAuthRecovery = null;
          clearBridgeRecovery(true);
          publishBridgeState(false, "failed");
          toast.error("HackerAI Desktop can't access files", {
            id: "desktop-file-access-denied",
            duration: 20_000,
            description:
              "Install the latest version, then fully quit and reopen the app. If it still fails, contact support.",
            action: {
              label: "Download update",
              onClick: () => {
                void openInBrowser(DESKTOP_UPDATE_URL).then((opened) => {
                  if (!opened) window.location.href = DESKTOP_UPDATE_URL;
                });
              },
            },
          });
          return;
        }
        if (
          (error as { data?: { code?: unknown } })?.data?.code ===
          "LOCAL_SANDBOX_ACCESS_REVOKED"
        ) {
          bridgeRecoveryExhausted = false;
          bridgeRecoveryPausedOffline = false;
          bridgeStoppedForConvexAuthRecovery = null;
          clearBridgeRecovery(true);
          publishBridgeState(false, "failed");
          return;
        }
        if (isUnauthenticatedConvexError(error)) {
          // Registration can reject before the bridge has a connection to
          // terminate. Match the heartbeat/token path: wait for Convex auth
          // recovery, an explicit retry, or a fresh sign-in instead of
          // retrying the same auth failure blindly.
          bridgeRecoveryExhausted = false;
          bridgeRecoveryPausedOffline = false;
          if (
            isAuthenticated &&
            armConvexAuthRecovery(
              bridgeStartAuthReadyEpoch,
              startGeneration,
              startOwnerId,
            )
          ) {
            return;
          }
          clearBridgeRecovery(true);
        } else {
          if (bridgeRecoveryTimer) {
            setDesktopBridgeActive(false);
            setDesktopBridgeStatus("connecting");
            return;
          }
          if (scheduleBridgeRecovery("startup_failed", startGeneration)) return;
        }
        console.error("[DesktopSandboxBridge] Failed to start:", error);
        publishBridgeState(false, "failed");
        toast.error("Desktop sandbox failed to connect.", {
          description: "Retry the local connection to use Agent mode.",
        });
      }
    }

    startBridge();

    return cleanup;
  }, [desktopBridgeRetryAttempt, isAuthenticated, committedOwnerId]);

  useEffect(() => {
    // Auth/account and consent changes invalidate pending aggregates too.
    const unsubscribe = subscribeAuthenticatedAnalytics(() => {
      bridgeTelemetry.reset();
      if (
        heartbeatAuthSettlement &&
        getPermittedAnalyticsUserId() !== heartbeatAuthSettlement.ownerId
      ) {
        clearHeartbeatAuthSettlement();
      }
    });
    const flush = () => bridgeTelemetry.flush();
    window.addEventListener("pagehide", flush);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", flush);
    };
  }, []);

  // Restoring a task or applying an availability/plan default must not change
  // the user's default for new chats. Only an explicit choice is remembered.
  const setSandboxPreference: SetSandboxPreference = useCallback(
    (preference, { remember = true } = {}) => {
      setSandboxPreferenceState(preference);
      if (remember) {
        setHasExplicitSandboxPreference(true);
        newChatPreferenceRef.current = preference;
        if (!window.__HACKERAI_TASK_WINDOW__)
          localStorage.setItem("sandbox-preference", preference);
      }
    },
    [],
  );

  const resetSandboxPreference = useCallback(() => {
    setSandboxPreferenceState(
      hasPendingSavedLoginReauthCloud() ? "e2b" : newChatPreferenceRef.current,
    );
  }, []);

  const restartDesktopBridge = useCallback(
    ({ fromAuthRecovery = false }: { fromAuthRecovery?: boolean } = {}) => {
      if (!isAuthenticated || !isTauriEnvironment()) return;
      // A live bridge owns its bounded transport recovery. Keep its callbacks
      // valid (and any running commands intact) when Retry is clicked mid-reconnect,
      // while letting an explicit Retry wake an offline-paused relay even if
      // WKWebView reports a stale `navigator.onLine === false`.
      if (activeBridge?.getConnectionId()) {
        if (!fromAuthRecovery) {
          activeBridge.resumeIfOfflinePaused?.(true);
        }
        return;
      }
      advanceBridgeGeneration();
      bridgeRecoveryExhausted = false;
      bridgeRecoveryPausedOffline = false;
      bridgeRecoveryResumeAt = 0;
      bridgeStoppedForConvexAuthRecovery = null;
      if (!fromAuthRecovery) {
        bridgeConvexAuthRecoveryAttempted = false;
      }
      clearBridgeRecovery(true);
      bridgeStartPromise = null;
      publishBridgeState(false, "connecting");
      setDesktopBridgeRetryAttempt((attempt) => attempt + 1);
    },
    [isAuthenticated],
  );

  // Automatically recover once when a bridge stopped as unauthenticated during
  // Convex auth recovery and Convex later commits authenticated for the same owner.
  useEffect(() => {
    const flushConvexAuthRecovery = () => {
      if (!isTauriEnvironment()) return;
      const pending = bridgeStoppedForConvexAuthRecovery;
      if (!pending) return;
      if (
        !isAuthenticated ||
        isSigningOut() ||
        pending.ownerId !== committedOwnerId
      ) {
        bridgeStoppedForConvexAuthRecovery = null;
        return;
      }
      if (
        nativeAuthFrontendState !== "owner_present_convex_authenticated" ||
        isRefreshing
      ) {
        pending.waitingForLeaveReady = false;
        return;
      }
      if (pending.waitingForLeaveReady) return;
      // If a rejected start is still settling its stop(), retain the pending
      // recovery record so startPromise.finally() flushes it immediately after.
      if (bridgeStartPromise) return;
      bridgeStoppedForConvexAuthRecovery = null;
      if (
        bridgeStatus !== "failed" ||
        activeBridge?.getConnectionId() ||
        bridgeRecoveryTimer
      ) {
        return;
      }
      bridgeConvexAuthRecoveryAttempted = true;
      restartDesktopBridge({ fromAuthRecovery: true });
    };
    bridgeAuthRecoveryFlushListener = flushConvexAuthRecovery;
    flushConvexAuthRecovery();
    return () => {
      if (bridgeAuthRecoveryFlushListener === flushConvexAuthRecovery) {
        bridgeAuthRecoveryFlushListener = null;
      }
    };
  }, [
    isAuthenticated,
    committedOwnerId,
    nativeAuthFrontendState,
    isRefreshing,
    restartDesktopBridge,
  ]);

  // The user's Reconnect/Retry. A document whose token calls reference a
  // Server Action the deployment no longer serves reloads once (within the
  // shared per-tab reload budget) instead of restarting a transport that would
  // wait on that same auth. Automatic recovery only restarts the transport.
  const retryDesktopBridge = useCallback(() => {
    if (!isAuthenticated || !isTauriEnvironment()) return;
    if (shouldReloadForStaleAuthAction(committedOwnerId, authConsumer)) {
      if (hasPendingComposerWork?.()) {
        toast.info("Reconnect needs to reload the app", {
          description:
            "Remove any attached files or queued messages, then try again.",
          id: "desktop-reconnect-pending-work",
        });
        return;
      }
      if (
        requestClientStalenessReload({
          storage: readReloadStorage(),
          reload: reloadDocument,
          requirePersistedCooldown: true,
        })
      )
        return;
    }
    restartDesktopBridge();
  }, [
    isAuthenticated,
    committedOwnerId,
    authConsumer,
    hasPendingComposerWork,
    restartDesktopBridge,
  ]);

  useEffect(() => {
    if (!isAuthenticated || !isTauriEnvironment()) return;
    const resumeRecovery = (event: { type: string }) => {
      if (
        (!bridgeRecoveryExhausted && !bridgeRecoveryPausedOffline) ||
        navigator.onLine === false ||
        (bridgeRecoveryExhausted && Date.now() < bridgeRecoveryResumeAt) ||
        (event.type !== "online" &&
          event.type !== "desktop-system-wake" &&
          document.visibilityState === "hidden") ||
        activeBridge?.getConnectionId() ||
        bridgeStartPromise ||
        bridgeRecoveryTimer
      )
        return;
      if (bridgeRecoveryPausedOffline) {
        bridgeRecoveryPausedOffline = false;
        advanceBridgeGeneration();
        setDesktopBridgeRetryAttempt((attempt) => attempt + 1);
      } else {
        restartDesktopBridge();
      }
    };
    let unlistenWake: (() => void) | null = null;
    let wakeListenerDisposed = false;
    void import("@tauri-apps/api/event")
      .then(({ listen }) => {
        if (wakeListenerDisposed) return null;
        return listen("desktop-system-wake", () => {
          if (wakeListenerDisposed) return;
          resumeRecovery({ type: "desktop-system-wake" });
          activeBridge?.handleSystemWake?.();
        });
      })
      .then((unlisten) => {
        if (!unlisten) return;
        if (wakeListenerDisposed) {
          disposeDesktopEventListener(unlisten, "system_wake");
        } else {
          unlistenWake = unlisten;
        }
      })
      .catch(() => {
        // Older native binaries or non-Tauri environments may not expose this event.
      });
    window.addEventListener("online", resumeRecovery);
    window.addEventListener("focus", resumeRecovery);
    document.addEventListener("visibilitychange", resumeRecovery);
    return () => {
      wakeListenerDisposed = true;
      if (unlistenWake)
        disposeDesktopEventListener(unlistenWake, "system_wake");
      unlistenWake = null;
      window.removeEventListener("online", resumeRecovery);
      window.removeEventListener("focus", resumeRecovery);
      document.removeEventListener("visibilitychange", resumeRecovery);
    };
  }, [isAuthenticated, restartDesktopBridge]);

  return {
    sandboxPreference:
      typeof upgradedPreference === "string" &&
      isEnvironmentPreference(upgradedPreference)
        ? upgradedPreference
        : sandboxPreference,
    hasExplicitSandboxPreference,
    setSandboxPreference,
    resetSandboxPreference,
    desktopBridgeActive,
    desktopBridgeStatus,
    desktopEnvironmentId,
    retryDesktopBridge,
  };
}
