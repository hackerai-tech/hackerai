"use client";

import { useSyncExternalStore } from "react";
import { disposeDesktopEventListener } from "@/lib/utils/desktop-event-cleanup";

const DESKTOP_WINDOW_VISIBILITY_EVENT = "desktop-window-visibility";
const GET_DESKTOP_WINDOW_VISIBLE_COMMAND = "get_desktop_window_visible";
const SECOND_TICK_INTERVAL_MS = 1_000;

type Listener = () => void;

type DesktopWindowVisibilityPayload = {
  visible?: boolean;
};

const activityListeners = new Set<Listener>();
const secondTickListeners = new Set<Listener>();

let desktopWindowVisible = true;
let visibilityListenerAttached = false;
let desktopBridgeStarted = false;
let desktopBridgeGeneration = 0;
let desktopUnlisten: (() => void) | null = null;
let lastActiveState: boolean | null = null;

let secondTickNow = 0;
let secondTickInterval: ReturnType<typeof setInterval> | null = null;

function readPageVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState !== "hidden" && !document.hidden;
}

function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    (window as Window & { __TAURI_INTERNALS__?: unknown })
      .__TAURI_INTERNALS__ !== undefined
  );
}

/**
 * Returns true only when both the browser document and (when running in Tauri
 * Desktop) the native window are visible and not hidden/occluded.
 */
export function isVisuallyActive(): boolean {
  return readPageVisible() && desktopWindowVisible;
}

function notifyActivityListeners(): void {
  for (const listener of activityListeners) {
    listener();
  }
}

function notifySecondTickListeners(): void {
  for (const listener of secondTickListeners) {
    listener();
  }
}

function stopSecondTickTimer(): void {
  if (secondTickInterval !== null) {
    clearInterval(secondTickInterval);
    secondTickInterval = null;
  }
}

function startSecondTickTimer(): void {
  if (secondTickInterval !== null) return;
  if (typeof globalThis.setInterval !== "function") return;
  secondTickInterval = setInterval(() => {
    if (secondTickListeners.size === 0 || !isVisuallyActive()) {
      stopSecondTickTimer();
      return;
    }
    secondTickNow = Date.now();
    notifySecondTickListeners();
  }, SECOND_TICK_INTERVAL_MS);
}

function syncSecondTickTimer(becameActive: boolean): void {
  if (secondTickListeners.size === 0 || !isVisuallyActive()) {
    stopSecondTickTimer();
    return;
  }
  if (becameActive) {
    secondTickNow = Date.now();
    notifySecondTickListeners();
  }
  startSecondTickTimer();
}

function syncVisualActivity(): void {
  const nextActive = isVisuallyActive();
  const prevActive = lastActiveState;
  lastActiveState = nextActive;

  if (prevActive !== null && prevActive === nextActive) {
    return;
  }

  const becameActive = prevActive === false && nextActive;
  notifyActivityListeners();
  syncSecondTickTimer(becameActive);
}

function handleVisibilityChange(): void {
  syncVisualActivity();
}

function setDesktopWindowVisible(visible: boolean): void {
  if (desktopWindowVisible === visible) return;
  desktopWindowVisible = visible;
  syncVisualActivity();
}

function startDesktopVisibilityBridge(): void {
  desktopBridgeStarted = true;
  const generation = ++desktopBridgeGeneration;
  let receivedEvent = false;

  void (async () => {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      if (generation !== desktopBridgeGeneration) return;
      const unlisten = await listen<DesktopWindowVisibilityPayload>(
        DESKTOP_WINDOW_VISIBILITY_EVENT,
        (event) => {
          if (generation !== desktopBridgeGeneration) return;
          const payload = event.payload;
          if (payload && typeof payload.visible === "boolean") {
            receivedEvent = true;
            setDesktopWindowVisible(payload.visible);
          }
        },
      );
      if (generation !== desktopBridgeGeneration) {
        disposeDesktopEventListener(unlisten, "window_visibility");
        return;
      }
      desktopUnlisten = unlisten;
    } catch {
      // Older Desktop binaries or non-Tauri environments do not expose this event.
    }
  })();

  void (async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      if (generation !== desktopBridgeGeneration) return;
      const visible = await invoke<boolean>(GET_DESKTOP_WINDOW_VISIBLE_COMMAND);
      if (generation !== desktopBridgeGeneration) return;
      if (!receivedEvent && typeof visible === "boolean") {
        setDesktopWindowVisible(visible);
      }
    } catch {
      // Older Desktop binaries or non-Tauri environments do not expose this command.
    }
  })();
}

function ensureInitialized(): void {
  if (typeof document !== "undefined" && !visibilityListenerAttached) {
    document.addEventListener("visibilitychange", handleVisibilityChange);
    visibilityListenerAttached = true;
    lastActiveState = isVisuallyActive();
  }
  if (!desktopBridgeStarted && isTauriRuntime()) {
    startDesktopVisibilityBridge();
  }
}

function maybeCleanupPageListener(): void {
  if (activityListeners.size > 0 || secondTickListeners.size > 0) return;
  if (typeof document !== "undefined" && visibilityListenerAttached) {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    visibilityListenerAttached = false;
  }
  lastActiveState = null;
}

/**
 * Subscribes to visual activity transitions (document visibility and native
 * Desktop window visibility). Returns an unsubscribe callback.
 */
export function subscribeVisualActivity(listener: Listener): () => void {
  ensureInitialized();
  activityListeners.add(listener);
  return () => {
    activityListeners.delete(listener);
    maybeCleanupPageListener();
  };
}

function getVisualActivityServerSnapshot(): boolean {
  return true;
}

/** React hook that returns whether the app is currently visually active. */
export function useIsVisuallyActive(): boolean {
  return useSyncExternalStore(
    subscribeVisualActivity,
    isVisuallyActive,
    getVisualActivityServerSnapshot,
  );
}

const noopSubscribe = () => () => undefined;

function subscribeSecondTick(listener: Listener): () => void {
  ensureInitialized();
  const wasEmpty = secondTickListeners.size === 0;
  secondTickListeners.add(listener);

  if (wasEmpty) {
    const now = Date.now();
    if (
      secondTickNow === 0 ||
      now < secondTickNow ||
      now - secondTickNow >= 100
    ) {
      secondTickNow = now;
    }
  }

  if (isVisuallyActive()) {
    startSecondTickTimer();
  } else {
    stopSecondTickTimer();
  }

  return () => {
    secondTickListeners.delete(listener);
    if (secondTickListeners.size === 0) {
      stopSecondTickTimer();
      secondTickNow = 0;
      maybeCleanupPageListener();
    }
  };
}

function getSecondTickSnapshot(): number {
  if (secondTickNow === 0 && typeof window !== "undefined") {
    secondTickNow = Date.now();
  }
  return secondTickNow;
}

function getInactiveSecondTickSnapshot(): number {
  return 0;
}

function getSecondTickServerSnapshot(): number {
  return 0;
}

/**
 * Shared coalesced 1 Hz epoch-ms clock. Runs a single interval across all
 * active callers only while the app is visually active, snaps immediately on
 * hidden -> visible transitions, and clears the interval when no active
 * callers remain or when hidden.
 */
export function useVisibleSecondTick(active: boolean): number {
  return useSyncExternalStore(
    active ? subscribeSecondTick : noopSubscribe,
    active ? getSecondTickSnapshot : getInactiveSecondTickSnapshot,
    getSecondTickServerSnapshot,
  );
}

/** Test-only helper to simulate native Desktop window visibility changes. */
export function __setDesktopWindowVisibleForTests(visible: boolean): void {
  ensureInitialized();
  setDesktopWindowVisible(visible);
}

/** Test-only helper to reset visual activity listeners, timers, and state. */
export function __resetVisualActivityForTests(): void {
  stopSecondTickTimer();
  activityListeners.clear();
  secondTickListeners.clear();
  if (typeof document !== "undefined" && visibilityListenerAttached) {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    visibilityListenerAttached = false;
  }
  desktopBridgeGeneration += 1;
  if (desktopUnlisten) {
    const unlisten = desktopUnlisten;
    desktopUnlisten = null;
    disposeDesktopEventListener(unlisten, "window_visibility");
  }
  desktopBridgeStarted = false;
  desktopWindowVisible = true;
  lastActiveState = null;
  secondTickNow = 0;
}
