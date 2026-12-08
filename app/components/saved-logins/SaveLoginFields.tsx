"use client";

import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import {
  useSavedLoginsEnabled,
  useSavedLoginsExposure,
} from "@/app/hooks/useSavedLogins";

export type SaveLoginDraft = {
  save: boolean;
  name: string;
  accountRole: string;
  /** One site per line: an origin, a page URL or a bare host. */
  sites: string;
  checkPath: string;
  identityMarker: string;
  scope: "personal" | "project";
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
};

const MAX_SITES = 5;

function siteOrigin(site: string) {
  try {
    const url = new URL(
      /^[a-z][a-z0-9+.-]*:/i.test(site) ? site : `https://${site}`,
    );
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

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
    },
  };
}

const inputClass =
  "w-full rounded-lg border border-input bg-muted/40 px-3 py-2 text-base sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

/** The project of a chat, or undefined outside a project (or while loading). */
function useChatProjectId(chatId: string) {
  const chat = useQuery(api.chats.getChatByIdFromClient, { id: chatId });
  return chat?.project_id ?? undefined;
}

/** "Save this login" in the takeover exit dialog. */
export function SaveLoginFields({
  chatId,
  value,
  onChange,
  disabled = false,
}: {
  chatId: string;
  value: SaveLoginDraft;
  onChange: (value: SaveLoginDraft) => void;
  disabled?: boolean;
}) {
  const enabled = useSavedLoginsEnabled();
  const projectId = useChatProjectId(chatId);
  useSavedLoginsExposure("takeover_exit", enabled === true);
  if (enabled !== true) return null;
  const set = (patch: Partial<SaveLoginDraft>) =>
    onChange({ ...value, ...patch });
  const field = (
    id: keyof SaveLoginDraft,
    label: string,
    props: React.InputHTMLAttributes<HTMLInputElement> = {},
  ) => (
    <label className="block space-y-1 text-sm">
      <span className="font-medium">{label}</span>
      <input
        className={inputClass}
        value={value[id] as string}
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
              scope: projectId ? "project" : "personal",
            })
          }
        />
        <span>
          <span className="font-medium">Save this login</span>
          <span className="block text-muted-foreground">
            Start later Cloud runs already signed in as this account.
          </span>
        </span>
      </label>
      {value.save && (
        <div className="space-y-3">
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
          {projectId && (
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
