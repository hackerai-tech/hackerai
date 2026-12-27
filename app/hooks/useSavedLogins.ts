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
  /**
   * Bound when a takeover in that chat first prefills the target. Later
   * browser sessions in the same chat start without it.
   */
  browserSessionId?: string;
};

/** Maximum lifetime for a pending Sign in again target before it expires. */
export const SAVED_LOGIN_REAUTH_TTL_MS = 30 * 60 * 1000;

export type SavedLoginSurface = "settings" | "composer" | "takeover_exit";

// One assignment read per page load; a failure hides saved logins (fail closed).
let enabledRequest: Promise<boolean> | null = null;
let enabledValue: boolean | undefined;

const readEnabled = () =>
  (enabledRequest ??= fetch("/api/saved-logins", { cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null))
    .then((body) => body?.enabled === true)
    .catch(() => false)
    .then((value) => {
      enabledValue = value;
      return value;
    }));

/** For tests: forget the cached assignment. */
export const resetSavedLoginsEnabled = () => {
  enabledRequest = null;
  enabledValue = undefined;
};

/** `undefined` while the assignment loads (or before it is needed). */
export function useSavedLoginsEnabled(shouldFetch = true): boolean | undefined {
  const [enabled, setEnabled] = useState<boolean | undefined>(() =>
    shouldFetch ? enabledValue : undefined,
  );
  useEffect(() => {
    if (!shouldFetch || enabledValue !== undefined) return;
    let active = true;
    void readEnabled().then((value) => {
      if (active) setEnabled(value);
    });
    return () => {
      active = false;
    };
  }, [shouldFetch]);
  return shouldFetch ? (enabled ?? enabledValue) : enabled;
}

export function useSavedLoginsList(
  shouldFetch = true,
  projectId?: Id<"projects"> | null,
): SavedLoginSummary[] | undefined {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const logins = useQuery(
    api.savedLogins.list,
    shouldFetch && isAuthenticated && !isLoading
      ? projectId === undefined
        ? {}
        : { projectId }
      : "skip",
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
  options?: { isNewChat?: boolean },
) {
  if (isAgentMode(mode as ChatMode)) {
    bindSavedLoginReauthChat(chatId, projectId, options);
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
// In-memory-only handoff marker set when Sign in again starts in this tab and
// cleared on first Agent send, any navigation to another chat, or full reload.
// Never persisted to sessionStorage so pasted URLs cannot adopt/bind a target.
let pendingReauthHandoff = false;
const reauthListeners = new Set<() => void>();

function reauthMatchesScope(
  target: SavedLoginReauthTarget,
  projectId?: string | null,
): boolean {
  return target.scope === "project"
    ? Boolean(projectId) && target.projectId === projectId
    : !projectId;
}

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
    ...(typeof record.browserSessionId === "string" && record.browserSessionId
      ? { browserSessionId: record.browserSessionId }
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
      pendingReauthHandoff = false;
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

export function startSavedLoginReauth(
  login: SavedLoginSummary,
  chatId?: string,
) {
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
    ...(chatId ? { chatId } : {}),
  };
  reauthTarget = next;
  pendingReauthHandoff = true;
  persistReauthTarget(next);
  notifyReauth();
}

/** True only while a newly started Sign in again flow is entering its new chat. */
export function hasPendingSavedLoginReauthCloud(): boolean {
  if (!pendingReauthHandoff) return false;
  if (!loadReauthTarget()) {
    pendingReauthHandoff = false;
    return false;
  }
  return true;
}

/**
 * Claims the chat id for a newly mounted Sign in again new chat (`/` or
 * `/?project=<id>`). Returns null on pasted URLs, back/forward traversals,
 * or scope mismatches so unrelated chats never adopt the pending target.
 */
export function adoptPendingSavedLoginReauthChatId(
  projectId: string | null | undefined,
  createChatId: () => string,
): string | null {
  if (!pendingReauthHandoff) return null;
  const current = loadReauthTarget();
  if (!current) {
    pendingReauthHandoff = false;
    return null;
  }
  if (!reauthMatchesScope(current, projectId)) return null;
  if (current.chatId) return current.chatId;
  const chatId = createChatId();
  reauthTarget = { ...current, chatId };
  persistReauthTarget(reauthTarget);
  notifyReauth();
  return chatId;
}

/**
 * Ends the one-shot new-chat handoff when the user navigates to another chat
 * (for example via browser back/forward) without clearing the target itself.
 */
export function disarmPendingSavedLoginReauthHandoff(routeChatId?: string) {
  if (!pendingReauthHandoff) return;
  const current = loadReauthTarget();
  if (!current || !routeChatId || current.chatId !== routeChatId) {
    pendingReauthHandoff = false;
  }
}

/**
 * Binds (or confirms) a Sign in again target on the first Agent send of the
 * new chat created by that flow. Existing chats (e.g. reached by back/forward
 * or a pasted URL), full-page reloads, and scope mismatches never bind it.
 */
export function bindSavedLoginReauthChat(
  chatId: string,
  projectId?: string | null,
  { isNewChat = true }: { isNewChat?: boolean } = {},
) {
  if (!chatId) return;
  const current = loadReauthTarget();
  if (!current) {
    pendingReauthHandoff = false;
    return;
  }
  if (!isNewChat) return;
  if (current.chatId) {
    if (current.chatId !== chatId) return;
    pendingReauthHandoff = false;
    if (!reauthMatchesScope(current, projectId)) {
      const { chatId: _detached, ...rest } = current;
      reauthTarget = rest;
      persistReauthTarget(reauthTarget);
      notifyReauth();
    }
    return;
  }
  if (!pendingReauthHandoff || !reauthMatchesScope(current, projectId)) {
    return;
  }
  pendingReauthHandoff = false;
  reauthTarget = { ...current, chatId };
  persistReauthTarget(reauthTarget);
  notifyReauth();
}

/**
 * Whether a Sign in again target may act in this chat's browser session: it
 * is bound to the chat and either unclaimed or claimed by that same session.
 */
export function savedLoginReauthBelongsTo(
  target: SavedLoginReauthTarget,
  chatId: string,
  browserSessionId?: string,
): boolean {
  return (
    target.chatId === chatId &&
    (!target.browserSessionId || target.browserSessionId === browserSessionId)
  );
}

/**
 * Claims the chat's target for the browser session whose takeover prefills
 * it, so retries in that session keep it and later sessions never reuse it.
 */
export function claimSavedLoginReauthForBrowserSession(
  chatId: string,
  browserSessionId: string,
): boolean {
  const current = loadReauthTarget();
  if (!current || !savedLoginReauthBelongsTo(current, chatId, browserSessionId))
    return false;
  if (current.browserSessionId) return true;
  reauthTarget = { ...current, browserSessionId };
  persistReauthTarget(reauthTarget);
  notifyReauth();
  return true;
}

/**
 * Moves a chat's Sign in again claim from an ordinary browser session to its
 * replacement protected viewer so save completion clears the target cleanly.
 */
export function transferSavedLoginReauthToBrowserSession(
  chatId: string,
  fromSessionId: string,
  toSessionId: string,
): boolean {
  const current = loadReauthTarget();
  if (
    !current ||
    current.chatId !== chatId ||
    (current.browserSessionId && current.browserSessionId !== fromSessionId)
  )
    return false;
  reauthTarget = { ...current, browserSessionId: toSessionId };
  persistReauthTarget(reauthTarget);
  notifyReauth();
  return true;
}

export function clearSavedLoginReauth() {
  pendingReauthHandoff = false;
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

/** Editable prompt for refreshing an existing saved login in a protected session. */
export function savedLoginReauthPrompt(
  login: Pick<SavedLoginSummary, "name" | "origins" | "check_path">,
): string {
  const origin = login.origins[0] ?? "";
  const url = login.check_path ? `${origin}${login.check_path}` : origin;
  const extraOrigins = login.origins.slice(1).filter(Boolean);
  const sites = extraOrigins.length
    ? ` (allowed sites: ${extraOrigins.join(", ")})`
    : "";
  return `Open ${url}${sites} to refresh my saved login ${JSON.stringify(login.name)} and hand over browser control to me so I can sign in again and save it. Use the protected_browser tool's start_sign_in action to open it, then call browser_handoff. Do not enter credentials yourself and do not close the browser.`;
}
