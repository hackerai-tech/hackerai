"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "@/convex/_generated/api";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import type { ChatMode } from "@/types/chat";

export type SavedLoginSummary = FunctionReturnType<
  typeof api.savedLogins.list
>[number];

export type SavedLoginSurface = "settings" | "composer" | "takeover_exit";

// One assignment read per page load; a failure hides saved logins (fail closed).
let enabledRequest: Promise<boolean> | null = null;

const readEnabled = () =>
  (enabledRequest ??= fetch("/api/saved-logins", { cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null))
    .then((body) => body?.enabled === true)
    .catch(() => false));

/** For tests: forget the cached assignment. */
export const resetSavedLoginsEnabled = () => {
  enabledRequest = null;
};

/** `undefined` while the assignment loads (or before it is needed). */
export function useSavedLoginsEnabled(shouldFetch = true): boolean | undefined {
  const [enabled, setEnabled] = useState<boolean>();
  useEffect(() => {
    if (!shouldFetch) return;
    let active = true;
    void readEnabled().then((value) => {
      if (active) setEnabled(value);
    });
    return () => {
      active = false;
    };
  }, [shouldFetch]);
  return enabled;
}

/**
 * Metadata only: the list never carries saved values. The list loads even
 * with the flag off, so existing logins stay visible and deletable.
 */
export function useSavedLogins(shouldFetch = true) {
  const enabled = useSavedLoginsEnabled(shouldFetch);
  const { isAuthenticated, isLoading } = useConvexAuth();
  const logins = useQuery(
    api.savedLogins.list,
    shouldFetch && isAuthenticated && !isLoading ? {} : "skip",
  );
  return { enabled, logins };
}

export const useRemoveSavedLogin = () => useMutation(api.savedLogins.remove);
export const useSetChatSavedLogins = () =>
  useMutation(api.savedLogins.setForChat);

/** Records one exposure per mounted surface, once it actually shows. */
export function useSavedLoginsExposure(
  surface: SavedLoginSurface,
  shown: boolean,
) {
  const recorded = useRef(false);
  useEffect(() => {
    if (!shown || recorded.current) return;
    recorded.current = true;
    captureAuthenticatedEvent("saved_test_logins_exposed", { surface });
  }, [shown, surface]);
}

// A new chat has no row to hold the composer's choice yet, so it rides on
// the first Agent request; the server applies it once the chat exists.
const pendingChoices = new Map<string, string[]>();
const pendingListeners = new Set<() => void>();
const EMPTY: string[] = [];

export const getPendingSavedLoginIds = (chatId: string) =>
  pendingChoices.get(chatId) ?? EMPTY;

export function setPendingSavedLoginIds(chatId: string, ids: string[]) {
  if (ids.length) pendingChoices.set(chatId, ids);
  else pendingChoices.delete(chatId);
  for (const listener of pendingListeners) listener();
}

export function usePendingSavedLoginIds(chatId: string) {
  return useSyncExternalStore(
    (listener) => {
      pendingListeners.add(listener);
      return () => pendingListeners.delete(listener);
    },
    () => getPendingSavedLoginIds(chatId),
    () => EMPTY,
  );
}

/** Request fields for a send: the pending choice, on Agent requests only. */
export function savedLoginRequestFields(chatId: string, mode: unknown) {
  const ids = getPendingSavedLoginIds(chatId);
  return ids.length && isAgentMode(mode as ChatMode)
    ? { savedLoginIds: ids }
    : {};
}
