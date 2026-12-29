"use client";

import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useCallback, useRef, useSyncExternalStore } from "react";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import { isTauriEnvironment } from "./useTauri";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import { useInitialConnectionPending } from "./useInitialConnectionPending";
import { connectionMatchesPreference } from "@/lib/sandbox/environment";
import {
  LOCAL_SANDBOX_HEARTBEAT_INTERVAL_MS,
  LOCAL_SANDBOX_PRESENCE_GRACE_MS,
} from "@/lib/centrifugo/presence";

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
  // Heartbeats carry server time, so on a fast clock each one looks old. A new
  // heartbeat for the same selection has just been written, which shows how far
  // ahead this clock runs. The first one can belong to a crashed computer, so
  // it shows nothing. One that took longer to arrive than the time between the
  // two was held up, such as by sleep, and shows nothing either. The smallest
  // reading wins, because a delay can only make the difference look larger.
  const selectionKey = selectedDesktopIds.join(",");
  const clockRef = useRef({
    selectionKey,
    heartbeat: NaN,
    receivedAt: NaN,
    aheadMs: Infinity,
  });
  const getHeartbeatExpiry = useCallback(() => {
    const { aheadMs } = clockRef.current;
    const allowance = Number.isFinite(aheadMs) ? aheadMs : 0;
    return latestHeartbeat + LOCAL_SANDBOX_PRESENCE_GRACE_MS + allowance;
  }, [latestHeartbeat]);
  const subscribeToHeartbeatExpiry = useCallback(
    (onStoreChange: () => void) => {
      const previous = clockRef.current;
      const receivedAt = Date.now();
      let { aheadMs } = previous;
      // Loading and a lost connection leave no heartbeat to compare with.
      const heartbeat = Number.isFinite(latestHeartbeat)
        ? latestHeartbeat
        : NaN;
      const sincePrevious = heartbeat - previous.heartbeat;
      if (
        previous.selectionKey === selectionKey &&
        sincePrevious > 0 &&
        receivedAt - previous.receivedAt <=
          sincePrevious + LOCAL_SANDBOX_HEARTBEAT_INTERVAL_MS
      ) {
        aheadMs = Math.min(aheadMs, Math.max(0, receivedAt - heartbeat));
      }
      clockRef.current = { selectionKey, heartbeat, receivedAt, aheadMs };
      if (aheadMs !== previous.aheadMs) onStoreChange();

      if (selectedNativeDesktop || !Number.isFinite(latestHeartbeat)) {
        return () => {};
      }
      // A closed/crashed computer may never persist its disconnect. Age the
      // last heartbeat even when Convex has no new row update to push.
      // CLI clients have no periodic heartbeat, so only Desktop rows expire here.
      let timer: number | undefined;
      const schedule = () => {
        const remainingMs = getHeartbeatExpiry() - Date.now() + 1;
        if (remainingMs <= 0) {
          onStoreChange();
          return;
        }
        timer = window.setTimeout(schedule, remainingMs);
      };
      const initialRemainingMs = getHeartbeatExpiry() - Date.now() + 1;
      if (initialRemainingMs <= 0) return () => {};
      timer = window.setTimeout(schedule, initialRemainingMs);
      return () => {
        if (timer !== undefined) window.clearTimeout(timer);
      };
    },
    [selectedNativeDesktop, latestHeartbeat, selectionKey, getHeartbeatExpiry],
  );
  const isSelectedHeartbeatFresh = useSyncExternalStore(
    subscribeToHeartbeatExpiry,
    () =>
      !selectedNativeDesktop &&
      Number.isFinite(latestHeartbeat) &&
      Date.now() <= getHeartbeatExpiry(),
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
