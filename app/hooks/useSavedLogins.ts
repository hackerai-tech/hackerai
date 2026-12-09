"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import type { ChatMode } from "@/types/chat";

export type SavedLoginSummary = FunctionReturnType<
  typeof api.savedLogins.list
>[number];

export type SavedLoginReauthTarget = {
  savedLoginId: Id<"saved_logins">;
  scope: "personal" | "project";
  projectId?: Id<"projects">;
  name: string;
  accountRole: string;
  origins: string[];
  checkPath?: string;
  identityMarker?: string;
  startedAt: number;
  /** Bound when the Sign in again chat sends its first Agent message. */
  chatId?: string;
};

/** Maximum lifetime for a pending Sign in again target before it expires. */
export const SAVED_LOGIN_REAUTH_TTL_MS = 30 * 60 * 1000;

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

export function useSavedLoginsList(
  shouldFetch = true,
): SavedLoginSummary[] | undefined {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const logins = useQuery(
    api.savedLogins.list,
    shouldFetch && isAuthenticated && !isLoading ? {} : "skip",
  );
  return Array.isArray(logins) ? logins : undefined;
}

/**
 * Metadata only: the list never carries saved values. The list loads even
 * with the flag off, so existing logins stay visible and deletable.
 */
export function useSavedLogins(shouldFetch = true) {
  const enabled = useSavedLoginsEnabled(shouldFetch);
  const logins = useSavedLoginsList(shouldFetch);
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
export function savedLoginRequestFields(
  chatId: string,
  mode: unknown,
  projectId?: string | null,
) {
  if (isAgentMode(mode as ChatMode)) {
    bindSavedLoginReauthChat(chatId, projectId);
  }
  const ids = getPendingSavedLoginIds(chatId);
  return ids.length && isAgentMode(mode as ChatMode)
    ? { savedLoginIds: ids }
    : {};
}

// Pending "Sign in again" metadata (no secrets) bridging Settings -> takeover
// exit so saving replaces the existing login row in place with the same id.
const REAUTH_STORAGE_KEY = "hackerai:saved-login-reauth";
let reauthTarget: SavedLoginReauthTarget | null | undefined = undefined;
const reauthListeners = new Set<() => void>();

function isReauthExpired(target: SavedLoginReauthTarget, now = Date.now()) {
  return (
    !Number.isFinite(target.startedAt) ||
    now - target.startedAt > SAVED_LOGIN_REAUTH_TTL_MS
  );
}

function parseReauthTarget(raw: unknown): SavedLoginReauthTarget | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.savedLoginId !== "string" ||
    !record.savedLoginId ||
    (record.scope !== "personal" && record.scope !== "project") ||
    typeof record.name !== "string" ||
    !record.name ||
    typeof record.accountRole !== "string" ||
    !record.accountRole ||
    !Array.isArray(record.origins) ||
    !record.origins.length ||
    !record.origins.every((origin) => typeof origin === "string" && origin) ||
    typeof record.startedAt !== "number" ||
    !Number.isFinite(record.startedAt)
  ) {
    return null;
  }
  if (record.scope === "project" && typeof record.projectId !== "string") {
    return null;
  }
  const parsed: SavedLoginReauthTarget = {
    savedLoginId: record.savedLoginId as Id<"saved_logins">,
    scope: record.scope,
    ...(record.scope === "project" && {
      projectId: record.projectId as Id<"projects">,
    }),
    name: record.name,
    accountRole: record.accountRole,
    origins: record.origins as string[],
    ...(typeof record.checkPath === "string" && record.checkPath
      ? { checkPath: record.checkPath }
      : {}),
    ...(typeof record.identityMarker === "string" && record.identityMarker
      ? { identityMarker: record.identityMarker }
      : {}),
    startedAt: record.startedAt,
    ...(typeof record.chatId === "string" && record.chatId
      ? { chatId: record.chatId }
      : {}),
  };
  return isReauthExpired(parsed) ? null : parsed;
}

function persistReauthTarget(target: SavedLoginReauthTarget | null) {
  try {
    if (typeof sessionStorage !== "undefined") {
      if (target) {
        sessionStorage.setItem(REAUTH_STORAGE_KEY, JSON.stringify(target));
      } else {
        sessionStorage.removeItem(REAUTH_STORAGE_KEY);
      }
    }
  } catch {
    // Keep the in-memory target if sessionStorage is unavailable.
  }
}

function loadReauthTarget(): SavedLoginReauthTarget | null {
  if (reauthTarget !== undefined) {
    if (reauthTarget && isReauthExpired(reauthTarget)) {
      reauthTarget = null;
      persistReauthTarget(null);
    }
    return reauthTarget;
  }
  try {
    if (typeof sessionStorage !== "undefined") {
      const stored = sessionStorage.getItem(REAUTH_STORAGE_KEY);
      if (stored) {
        reauthTarget = parseReauthTarget(JSON.parse(stored));
        if (!reauthTarget) persistReauthTarget(null);
        return reauthTarget;
      }
    }
  } catch {
    // Blocked or corrupted browser storage falls back to in-memory state.
  }
  reauthTarget = null;
  return reauthTarget;
}

function notifyReauth() {
  for (const listener of reauthListeners) listener();
}

export const getSavedLoginReauth = (): SavedLoginReauthTarget | null =>
  loadReauthTarget();

export function startSavedLoginReauth(login: SavedLoginSummary) {
  const next: SavedLoginReauthTarget = {
    savedLoginId: login._id,
    scope: login.scope,
    ...(login.scope === "project" && login.project_id
      ? { projectId: login.project_id }
      : {}),
    name: login.name,
    accountRole: login.account_role,
    origins: [...login.origins],
    ...(login.check_path ? { checkPath: login.check_path } : {}),
    ...(login.identity_marker ? { identityMarker: login.identity_marker } : {}),
    startedAt: Date.now(),
  };
  reauthTarget = next;
  persistReauthTarget(next);
  notifyReauth();
}

/** Binds an unbound Sign in again target to a matching-scope chat on first send. */
export function bindSavedLoginReauthChat(
  chatId: string,
  projectId?: string | null,
) {
  if (!chatId) return;
  const current = loadReauthTarget();
  if (!current || current.chatId) return;
  if (current.scope === "project" && current.projectId !== projectId) {
    clearSavedLoginReauth();
    return;
  }
  reauthTarget = { ...current, chatId };
  persistReauthTarget(reauthTarget);
  notifyReauth();
}

export function clearSavedLoginReauth() {
  if (reauthTarget === null) {
    persistReauthTarget(null);
    return;
  }
  reauthTarget = null;
  persistReauthTarget(null);
  notifyReauth();
}

export function useSavedLoginReauth(): SavedLoginReauthTarget | null {
  return useSyncExternalStore(
    (listener) => {
      reauthListeners.add(listener);
      return () => reauthListeners.delete(listener);
    },
    () => getSavedLoginReauth(),
    () => null,
  );
}

/** Editable Cloud takeover prompt for refreshing an existing saved login. */
export function savedLoginReauthPrompt(
  login: Pick<SavedLoginSummary, "name" | "origins" | "check_path">,
): string {
  const origin = login.origins[0] ?? "";
  const url = login.check_path ? `${origin}${login.check_path}` : origin;
  return `Open ${url} in the Cloud browser and hand over browser control to me so I can sign in again for ${JSON.stringify(login.name)}. Do not enter credentials yourself and do not close the browser.`;
}
