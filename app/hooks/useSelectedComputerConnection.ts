"use client";

import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useCallback, useSyncExternalStore } from "react";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import { isTauriEnvironment } from "./useTauri";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import { useInitialConnectionPending } from "./useInitialConnectionPending";
import { connectionMatchesPreference } from "@/lib/sandbox/environment";
import { LOCAL_SANDBOX_PRESENCE_GRACE_MS } from "@/lib/centrifugo/presence";

// The native environment is fixed for the page lifetime. Use a server snapshot
// so hydration starts with the same environment as the server render.
const subscribeToEnvironment = () => () => {};
const getServerEnvironment = () => false;

/** Share connection readiness between the composer and all Agent send paths. */
export function useSelectedComputerConnection() {
  const {
    chatMode,
    sandboxPreference,
    desktopBridgeStatus,
    desktopEnvironmentId,
    localConnections,
  } = useGlobalStateCoreCompat();
  const isNative = useSyncExternalStore(
    subscribeToEnvironment,
    isTauriEnvironment,
    getServerEnvironment,
  );

  const selectedNativeDesktop =
    isNative &&
    (sandboxPreference === "desktop" ||
      (desktopEnvironmentId !== undefined &&
        sandboxPreference === `desktop-environment:${desktopEnvironmentId}`));
  const selectedDesktopIds = (localConnections ?? [])
    .filter(
      (connection) =>
        connection.isDesktop &&
        connectionMatchesPreference(connection, sandboxPreference),
    )
    .map((connection) => connection.connectionId)
    .sort();
  const heartbeats = useQuery(
    api.localSandbox.getConnectionHeartbeats,
    !selectedNativeDesktop && selectedDesktopIds.length > 0
      ? { connectionIds: selectedDesktopIds }
      : "skip",
  );
  const latestHeartbeat = Math.max(
    ...(heartbeats ?? [])
      .filter((heartbeat) =>
        selectedDesktopIds.includes(heartbeat.connectionId),
      )
      .map((heartbeat) => heartbeat.lastSeen)
      .filter(Number.isFinite),
  );
  const heartbeatPending =
    !selectedNativeDesktop &&
    selectedDesktopIds.length > 0 &&
    heartbeats === undefined;
  const subscribeToHeartbeatExpiry = useCallback(
    (onStoreChange: () => void) => {
      if (selectedNativeDesktop || !Number.isFinite(latestHeartbeat)) {
        return () => {};
      }
      // A closed/crashed computer may never persist its disconnect. Age the
      // last heartbeat even when Convex has no new row update to push.
      // CLI clients have no periodic heartbeat, so only Desktop rows expire here.
      let timer: number | undefined;
      const schedule = () => {
        const remainingMs =
          latestHeartbeat + LOCAL_SANDBOX_PRESENCE_GRACE_MS - Date.now() + 1;
        if (remainingMs <= 0) {
          onStoreChange();
          return;
        }
        timer = window.setTimeout(schedule, remainingMs);
      };
      const initialRemainingMs =
        latestHeartbeat + LOCAL_SANDBOX_PRESENCE_GRACE_MS - Date.now() + 1;
      if (initialRemainingMs <= 0) return () => {};
      timer = window.setTimeout(schedule, initialRemainingMs);
      return () => {
        if (timer !== undefined) window.clearTimeout(timer);
      };
    },
    [selectedNativeDesktop, latestHeartbeat],
  );
  const isSelectedHeartbeatFresh = useSyncExternalStore(
    subscribeToHeartbeatExpiry,
    () =>
      !selectedNativeDesktop &&
      Number.isFinite(latestHeartbeat) &&
      Date.now() - latestHeartbeat <= LOCAL_SANDBOX_PRESENCE_GRACE_MS,
    () => !selectedNativeDesktop && Number.isFinite(latestHeartbeat),
  );
  const connected = selectedNativeDesktop
    ? desktopBridgeStatus === "connected"
    : localConnections?.some(
        (connection) =>
          connectionMatchesPreference(connection, sandboxPreference) &&
          (!connection.isDesktop || isSelectedHeartbeatFresh),
      );

  const initialConnectionPending = useInitialConnectionPending({
    connected: Boolean(connected),
    connectionCount: localConnections?.length,
    preference: sandboxPreference,
  });
  const computerConnectionPending = selectedNativeDesktop
    ? desktopBridgeStatus === "idle" || desktopBridgeStatus === "connecting"
    : heartbeatPending || initialConnectionPending;
  // Why an Agent turn could not run on the selected computer, whatever the
  // current mode: a send that switches to Agent checks it before switching.
  const agentSendDisabledReason =
    sandboxPreference !== "e2b" && !connected
      ? computerConnectionPending
        ? "Checking your computer connection"
        : "Reconnect your computer or choose another environment"
      : undefined;
  const selectedComputerUnavailable =
    isAgentMode(chatMode) && agentSendDisabledReason !== undefined;
  const sendDisabledReason = selectedComputerUnavailable
    ? agentSendDisabledReason
    : undefined;

  return {
    selectedNativeDesktop,
    computerConnectionPending,
    selectedComputerUnavailable,
    sendDisabledReason,
    agentSendDisabledReason,
  };
}
