"use client";

import { useEffect, useRef } from "react";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { siteOrigin } from "@/convex/lib/savedLoginOrigin";
import {
  claimSavedLoginReauthForBrowserSession,
  clearSavedLoginReauth,
  savedLoginReauthBelongsTo,
  useSavedLoginReauth,
  useSavedLoginsEnabled,
  useSavedLoginsExposure,
  useSavedLoginsList,
  type SavedLoginReauthTarget,
  type SavedLoginSummary,
} from "@/app/hooks/useSavedLogins";

export type SaveLoginDraft = {
  save: boolean;
  name: string;
  accountRole: string;
  /** One site per line: an origin, a page URL, or a bare host or host:port. */
  sites: string;
  checkPath: string;
  identityMarker: string;
  scope: "personal" | "project";
  replaceSavedLoginId?: Id<"saved_logins">;
};

export const EMPTY_SAVE_LOGIN_DRAFT: SaveLoginDraft = {
  save: false,
  name: "",
  accountRole: "",
  sites: "",
  checkPath: "",
  identityMarker: "",
  scope: "personal",
};

export type SaveLoginRequest = {
  name: string;
  accountRole: string;
  origins: string[];
  checkPath?: string;
  identityMarker?: string;
  scope: "personal" | "project";
  replaceSavedLoginId?: Id<"saved_logins">;
};

/** Builds a prefilled replacement draft from an existing login or reauth target. */
export function saveLoginDraftFromTarget(
  target: SavedLoginReauthTarget | SavedLoginSummary,
): SaveLoginDraft {
  if ("savedLoginId" in target) {
    return {
      save: true,
      name: target.name,
      accountRole: target.accountRole,
      sites: target.origins.join("\n"),
      checkPath: target.checkPath ?? "",
      identityMarker: target.identityMarker ?? "",
      scope: target.scope,
      replaceSavedLoginId: target.savedLoginId,
    };
  }
  return {
    save: true,
    name: target.name,
    accountRole: target.account_role,
    sites: target.origins.join("\n"),
    checkPath: target.check_path ?? "",
    identityMarker: target.identity_marker ?? "",
    scope: target.scope,
    replaceSavedLoginId: target._id,
  };
}

const MAX_SITES = 5;

/**
 * The resume request's saveLogin field. The server applies the full rules;
 * this catches what the user can fix before leaving the browser.
 */
export function buildSaveLoginRequest(
  draft: SaveLoginDraft,
): { request: SaveLoginRequest | undefined } | { error: string } {
  if (!draft.save) return { request: undefined };
  const name = draft.name.trim();
  const accountRole = draft.accountRole.trim();
  const sites = draft.sites
    .split(/\s+/)
    .map((site) => site.trim())
    .filter(Boolean);
  if (!name) return { error: "Name the login" };
  if (!accountRole) return { error: "Add the account role" };
  if (!sites.length) return { error: "Add at least one site" };
  const origins = [...new Set(sites.map(siteOrigin))];
  if (origins.includes(null)) return { error: "Use http or https sites" };
  if (origins.length > MAX_SITES) return { error: "Add up to 5 sites" };
  const checkPath = draft.checkPath.trim();
  if (checkPath && !checkPath.startsWith("/"))
    return { error: "The check page must start with /" };
  const identityMarker = draft.identityMarker.trim();
  return {
    request: {
      name,
      accountRole,
      origins: origins as string[],
      ...(checkPath && { checkPath }),
      ...(identityMarker && { identityMarker }),
      // The fields offer "project" only in a project chat; the server
      // refuses it elsewhere.
      scope: draft.scope,
      ...(draft.replaceSavedLoginId && {
        replaceSavedLoginId: draft.replaceSavedLoginId,
      }),
    },
  };
}

const inputClass =
  "w-full rounded-lg border border-input bg-muted/40 px-3 py-2 text-base sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

/** The project of a chat, or undefined outside a project (or while loading). */
function useChatProjectId(chatId: string) {
  const chat = useQuery(api.chats.getChatByIdFromClient, { id: chatId });
  return chat && !Array.isArray(chat)
    ? (chat.project_id ?? undefined)
    : undefined;
}

/** "Save this login" in the takeover exit dialog. */
export function SaveLoginFields({
  chatId,
  browserSessionId,
  value,
  onChange,
  disabled = false,
}: {
  chatId: string;
  /** The taken-over browser session; a Sign in again prefill is bound to it. */
  browserSessionId?: string;
  value: SaveLoginDraft;
  onChange: (value: SaveLoginDraft) => void;
  disabled?: boolean;
}) {
  const enabled = useSavedLoginsEnabled();
  const logins = useSavedLoginsList(enabled === true);
  const reauth = useSavedLoginReauth();
  const projectId = useChatProjectId(chatId);
  const appliedReauthRef = useRef<string | null>(null);
  useSavedLoginsExposure("takeover_exit", enabled === true);

  const replaceable = (logins ?? []).filter(
    (login) =>
      login.scope === "personal" ||
      (projectId !== undefined && login.project_id === projectId),
  );
  // A target claimed by another browser session in this chat is not ours to
  // prefill, offer, or clear.
  const reauthMatchesChat =
    reauth !== null &&
    savedLoginReauthBelongsTo(reauth, chatId, browserSessionId);
  const reauthInScope =
    reauthMatchesChat &&
    (reauth.scope === "personal" ||
      (projectId !== undefined && reauth.projectId === projectId));
  const reauthLive =
    reauthInScope &&
    (logins === undefined ||
      replaceable.some((login) => login._id === reauth.savedLoginId));

  // Clear any selected replacement target that disappeared (from Settings or
  // another tab) even when no Sign in again reauth target is active, so the
  // next save cannot submit a deleted ID and fail with not_found.
  useEffect(() => {
    if (enabled !== true || logins === undefined) return;
    if (
      value.replaceSavedLoginId &&
      !replaceable.some((login) => login._id === value.replaceSavedLoginId)
    ) {
      if (reauthInScope && reauth?.savedLoginId === value.replaceSavedLoginId) {
        clearSavedLoginReauth();
      }
      onChange({
        ...value,
        replaceSavedLoginId: undefined,
        scope: projectId ? "project" : "personal",
      });
    }
  }, [
    enabled,
    logins,
    replaceable,
    value,
    reauth,
    reauthInScope,
    projectId,
    onChange,
  ]);

  // Prefill once when the user started "Sign in again" from Settings and opened
  // takeover exit in a matching-scope chat.
  useEffect(() => {
    if (!reauth) {
      appliedReauthRef.current = null;
      return;
    }
    if (enabled !== true) return;
    if (
      reauthInScope &&
      logins !== undefined &&
      !replaceable.some((login) => login._id === reauth.savedLoginId)
    ) {
      clearSavedLoginReauth();
      if (value.replaceSavedLoginId === reauth.savedLoginId) {
        onChange({
          ...value,
          replaceSavedLoginId: undefined,
          scope: projectId ? "project" : "personal",
        });
      }
      return;
    }
    if (!reauthLive || appliedReauthRef.current === reauth.savedLoginId) return;
    if (value.save || value.replaceSavedLoginId) return;
    if (
      browserSessionId &&
      !claimSavedLoginReauthForBrowserSession(chatId, browserSessionId)
    )
      return;
    appliedReauthRef.current = reauth.savedLoginId;
    const live = replaceable.find((login) => login._id === reauth.savedLoginId);
    onChange(saveLoginDraftFromTarget(live ?? reauth));
  }, [
    enabled,
    chatId,
    browserSessionId,
    reauth,
    reauthInScope,
    reauthLive,
    logins,
    replaceable,
    projectId,
    value,
    onChange,
  ]);

  if (enabled !== true) return null;
  const set = (patch: Partial<SaveLoginDraft>) =>
    onChange({ ...value, ...patch });
  const replacing = value.replaceSavedLoginId
    ? (replaceable.find((login) => login._id === value.replaceSavedLoginId) ??
      (reauthLive && reauth?.savedLoginId === value.replaceSavedLoginId
        ? reauth
        : undefined))
    : undefined;
  const field = (
    id: keyof SaveLoginDraft,
    label: string,
    props: React.InputHTMLAttributes<HTMLInputElement> = {},
  ) => (
    <label className="block space-y-1 text-sm">
      <span className="font-medium">{label}</span>
      <input
        className={inputClass}
        value={(value[id] as string | undefined) ?? ""}
        disabled={disabled}
        onChange={(event) => set({ [id]: event.target.value })}
        {...props}
      />
    </label>
  );

  return (
    <div className="space-y-3 rounded-xl border border-border p-3">
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={value.save}
          disabled={disabled}
          onChange={(event) =>
            set({
              save: event.target.checked,
              scope: value.replaceSavedLoginId
                ? value.scope
                : projectId
                  ? "project"
                  : "personal",
            })
          }
        />
        <span className="min-w-0">
          <span className="font-medium">Save this login</span>
          <span className="block text-muted-foreground">
            Start later Cloud runs already signed in as this account.
          </span>
        </span>
      </label>
      {value.save && (
        <div className="space-y-3">
          {(replaceable.length > 0 ||
            replacing ||
            Boolean(value.replaceSavedLoginId)) && (
            <label className="block space-y-1 text-sm">
              <span className="font-medium">Save to</span>
              <select
                className={inputClass}
                value={value.replaceSavedLoginId ?? ""}
                disabled={disabled}
                onChange={(event) => {
                  const chosenId = event.target.value;
                  if (!chosenId) {
                    if (reauthMatchesChat) clearSavedLoginReauth();
                    onChange({
                      ...value,
                      replaceSavedLoginId: undefined,
                      scope: projectId ? "project" : "personal",
                    });
                    return;
                  }
                  const picked = replaceable.find(
                    (login) => login._id === chosenId,
                  );
                  if (picked) onChange(saveLoginDraftFromTarget(picked));
                }}
              >
                <option value="">New saved login</option>
                {replaceable.map((login) => (
                  <option key={login._id} value={login._id}>
                    Update: {login.name} ({login.account_role})
                  </option>
                ))}
                {replacing &&
                  !replaceable.some(
                    (login) => login._id === value.replaceSavedLoginId,
                  ) && (
                    <option value={value.replaceSavedLoginId}>
                      Update: {replacing.name} (
                      {"account_role" in replacing
                        ? replacing.account_role
                        : replacing.accountRole}
                      )
                    </option>
                  )}
              </select>
            </label>
          )}
          {replacing && (
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              Updating &ldquo;{replacing.name}&rdquo; in place. Chats using it
              keep working.
            </p>
          )}
          {field("name", "Name", {
            maxLength: 60,
            placeholder: "Staging admin",
          })}
          {field("accountRole", "Account role", {
            maxLength: 60,
            placeholder: "admin",
          })}
          <label className="block space-y-1 text-sm">
            <span className="font-medium">Sites</span>
            <textarea
              aria-label="Sites"
              className={`${inputClass} h-16 resize-y`}
              value={value.sites}
              disabled={disabled}
              placeholder="https://app.example.com"
              onChange={(event) => set({ sites: event.target.value })}
            />
            <span className="block text-xs text-muted-foreground">
              One per line, up to 5. The first is checked on later runs.
            </span>
          </label>
          {field("checkPath", "Check page (optional)", {
            maxLength: 2048,
            placeholder: "/account",
          })}
          {field(
            "identityMarker",
            "Text shown only when signed in (optional)",
            {
              maxLength: 200,
              placeholder: "Signed in as admin",
            },
          )}
          {projectId && !value.replaceSavedLoginId && (
            <label className="block space-y-1 text-sm">
              <span className="font-medium">Keep it for</span>
              <select
                className={inputClass}
                value={value.scope}
                disabled={disabled}
                onChange={(event) =>
                  set({ scope: event.target.value as SaveLoginDraft["scope"] })
                }
              >
                <option value="project">This project</option>
                <option value="personal">All my chats</option>
              </select>
            </label>
          )}
          <p className="text-xs text-muted-foreground">
            Cookies and local storage for these sites are saved encrypted.
            Session storage and IndexedDB are not saved or restored, so some
            apps will ask you to log in again. The Agent can act as this
            account, so save only test accounts.
          </p>
        </div>
      )}
    </div>
  );
}

type SaveResult = {
  status: "pending" | "saved" | "failed";
  code?:
    | "nothing_to_save"
    | "too_large"
    | "limit"
    | "duplicate_name"
    | "not_found"
    | "unavailable"
    | "failed";
};

const FAILURE: Record<NonNullable<SaveResult["code"]>, string> = {
  nothing_to_save:
    "Login not saved: no cookies or local storage were found for those sites. Check the site list.",
  too_large: "Login not saved: it is larger than 64 KB.",
  limit:
    "Login not saved: you have reached the saved login limit. Delete one in Settings.",
  duplicate_name: "Login not saved: a saved login already uses that name.",
  not_found:
    "Login not saved: that saved login was deleted. Save it as a new login.",
  unavailable: "Login not saved: the browser session was no longer available.",
  failed: "Login not saved. Please try again.",
};

/** The takeover exit's save outcome, from the handoff row. */
export function SavedLoginSaveResult({ result }: { result: SaveResult }) {
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {result.status === "pending"
        ? "Saving the login…"
        : result.status === "saved"
          ? "Login saved. Choose it under Saved logins in the composer."
          : FAILURE[result.code ?? "failed"]}
    </p>
  );
}
