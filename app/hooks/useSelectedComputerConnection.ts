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

// The wall clock can be corrected and the other one can pause during sleep, so
// the larger difference is the time that really passed.
const readClocks = () => ({ wall: Date.now(), steady: performance.now() });
const elapsedSince = (then: ReturnType<typeof readClocks>) =>
  Math.max(Date.now() - then.wall, performance.now() - then.steady);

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
  // Heartbeats carry server time, so with a fast clock here each one looks old.
  // One that arrives while this page watches is recent whatever the clock says,
  // unless it was held up for longer than the time since the one before it,
  // such as by sleep. The first one can belong to a computer that crashed.
  const selectionKey = selectedDesktopIds.join(",");
  const receivedRef = useRef({
    selectionKey,
    heartbeat: NaN,
    at: { wall: NaN, steady: NaN },
    live: false,
  });
  const getRemainingMs = useCallback(() => {
    const byClock =
      latestHeartbeat + LOCAL_SANDBOX_PRESENCE_GRACE_MS - Date.now();
    const { heartbeat, at, live } = receivedRef.current;
    return live && heartbeat === latestHeartbeat
      ? Math.max(byClock, LOCAL_SANDBOX_PRESENCE_GRACE_MS - elapsedSince(at))
      : byClock;
  }, [latestHeartbeat]);
  const subscribeToHeartbeatExpiry = useCallback(
    (onStoreChange: () => void) => {
      const previous = receivedRef.current;
      const sameSelection = previous.selectionKey === selectionKey;
      if (!sameSelection || previous.heartbeat !== latestHeartbeat) {
        const gap = latestHeartbeat - previous.heartbeat;
        const live =
          sameSelection &&
          Number.isFinite(gap) &&
          gap > 0 &&
          elapsedSince(previous.at) <=
            gap + LOCAL_SANDBOX_HEARTBEAT_INTERVAL_MS;
        receivedRef.current = {
          selectionKey,
          heartbeat: latestHeartbeat,
          at: readClocks(),
          live,
        };
        onStoreChange();
      }
      if (selectedNativeDesktop || !Number.isFinite(latestHeartbeat)) {
        return () => {};
      }
      // A closed/crashed computer may never persist its disconnect. Age the
      // last heartbeat even when Convex has no new row update to push.
      // CLI clients have no periodic heartbeat, so only Desktop rows expire here.
      let timer: number | undefined;
      const schedule = () => {
        const remainingMs = getRemainingMs() + 1;
        if (remainingMs <= 0) {
          onStoreChange();
          return;
        }
        timer = window.setTimeout(schedule, remainingMs);
      };
      const initialRemainingMs = getRemainingMs() + 1;
      if (initialRemainingMs <= 0) return () => {};
      timer = window.setTimeout(schedule, initialRemainingMs);
      return () => {
        if (timer !== undefined) window.clearTimeout(timer);
      };
    },
    [selectedNativeDesktop, latestHeartbeat, selectionKey, getRemainingMs],
  );
  const isSelectedHeartbeatFresh = useSyncExternalStore(
    subscribeToHeartbeatExpiry,
    () =>
      !selectedNativeDesktop &&
      Number.isFinite(latestHeartbeat) &&
      getRemainingMs() >= 0,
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
