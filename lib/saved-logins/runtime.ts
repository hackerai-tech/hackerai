import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { CloudNetworkOfflineError } from "@/lib/cloud-network/policy";
import { getConvexClient } from "@/lib/db/convex-client";
import { phLogger } from "@/lib/posthog/server";
import {
  SavedLoginStateError,
  browserStateValues,
  filterBrowserState,
  savedLoginValues,
  signInCookieNames,
  type SavedLoginStateErrorCode,
} from "./browser-state";
import { decryptSavedLogin, encryptSavedLogin } from "./crypto";
import {
  SIGNED_OUT_PAGE_RULE,
  classifySavedLoginCheck,
  savedLoginCheckUrl,
  type SavedLoginCheckStatus,
} from "./identity-check";
import { SavedLoginKeysError } from "./keyring";
import { hasSavedLoginRuntimeIsolation } from "@/lib/security/saved-login-runtime-isolation";
import { SavedLoginRedactor } from "./shared/redactor";
import type { SavedLoginBrowser, SavedLoginRunHooks } from "./shared/run-hooks";

type SaveFailureCode =
  | SavedLoginStateErrorCode
  | "limit"
  | "duplicate_name"
  | "not_found"
  | "unavailable";

type LoadedLogin = {
  sessionName: string;
  name: string;
  accountRole: string;
  status: Exclude<SavedLoginCheckStatus, "logged_out">;
};

type ConvexClient = Pick<
  ReturnType<typeof getConvexClient>,
  "query" | "mutation"
>;

// /dev/shm/hackerai-browser-<24hex>/sockets/<name>.sock must stay <= 107 bytes
// (Linux AF_UNIX sun_path limit minus NUL). 64 fixed bytes + <= 38 alias <= 102.
const MAX_SESSION_ALIAS_BYTES = 38;
const SESSION_PREFIX = "saved-";

/** A stable, CLI-safe session name per login, unique within the run. */
export function sessionNameFor(name: string, taken: Set<string>) {
  const baseSlug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "login";
  const makeCandidate = (suffix: string) => {
    const maxSlug =
      MAX_SESSION_ALIAS_BYTES - SESSION_PREFIX.length - suffix.length;
    const trimmed = baseSlug.slice(0, maxSlug).replace(/-+$/, "") || "login";
    return `${SESSION_PREFIX}${trimmed}${suffix}`;
  };
  let candidate = makeCandidate("");
  for (let n = 2; taken.has(candidate); n++) candidate = makeCandidate(`-${n}`);
  taken.add(candidate);
  return candidate;
}

function saveFailureCode(error: unknown): SaveFailureCode {
  if (error instanceof SavedLoginStateError) return error.code;
  if (error instanceof ConvexError) {
    const code = (error.data as { code?: unknown } | undefined)?.code;
    if (code === "SAVED_LOGIN_LIMIT") return "limit";
    if (code === "SAVED_LOGIN_DUPLICATE_NAME") return "duplicate_name";
    if (code === "SAVED_LOGIN_NOT_FOUND") return "not_found";
  }
  return "failed";
}

/*
 * Reading a failed save or load in the worker's run log. Each failure writes
 * `[saved-logins] save failed: <code> (stage: <stage>[, exit <n>])` (or
 * `load skipped: ...`) and the matching saved_login_save_failed or
 * saved_login_load_failed event with the same code, stage and exit_code. Neither
 * carries names, sites or values, and the user sees only the code.
 *
 *   keys    SAVED_LOGIN_KEYS is missing or invalid on this worker (keyring.ts).
 *   export  The live browser could not be exported. Code `unavailable` (exit 3)
 *           means its daemon had already exited; another exit code means the
 *           export command refused or failed; no exit code means the exported
 *           file could not be opened.
 *   fetch   The saved login is gone or not usable in this chat (not_found).
 *   open    The stored envelope could not be read.
 *   filter  The state held nothing for the login's sites, or was too large.
 *   seal    Encryption refused the state for a reason other than the keyring.
 *   store   Convex refused the write, for example the limit or a duplicate name.
 *   load    The browser command that loads the state failed.
 *   check   Checking the loaded session on its page failed.
 */
type FailureStage =
  | "export"
  | "filter"
  | "seal"
  | "store"
  | "fetch"
  | "open"
  | "load"
  | "check"
  | "close";

const SAVE_MUTATION_ATTEMPTS = 3;
const SAVE_MUTATION_BACKOFF_MS = 100;

async function retryMutation<T>(fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= SAVE_MUTATION_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < SAVE_MUTATION_ATTEMPTS) {
        await new Promise((resolve) =>
          setTimeout(resolve, SAVE_MUTATION_BACKOFF_MS * attempt),
        );
      }
    }
  }
  throw lastError;
}

function reportFailure(
  kind: "save" | "load",
  userId: string,
  code: string,
  stage: FailureStage,
  error?: unknown,
) {
  const at = error instanceof SavedLoginKeysError ? "keys" : stage;
  const exitCode =
    error instanceof SavedLoginStateError ? error.exitCode : undefined;
  console.warn(
    `[saved-logins] ${kind === "save" ? "save failed" : "load skipped"}: ${code} (stage: ${at}${exitCode === undefined ? "" : `, exit ${exitCode}`})`,
  );
  phLogger.event(
    kind === "save" ? "saved_login_save_failed" : "saved_login_load_failed",
    {
      userId,
      code,
      stage: at,
      ...(exitCode === undefined ? {} : { exit_code: exitCode }),
    },
  );
}

/** Raw cookie values from any state shape, so the whole saved session is masked. */
const quoteName = (value: string) => JSON.stringify(value);

/** The run context line: names, roles and status only, never a value. */
export function savedLoginRunContext(
  loaded: LoadedLogin[],
  loggedOut: string[],
  unavailable: number,
  blocked: string[] = [],
  offline = 0,
): string | undefined {
  if (
    !loaded.length &&
    !loggedOut.length &&
    !blocked.length &&
    !unavailable &&
    !offline
  )
    return undefined;
  const isolated = hasSavedLoginRuntimeIsolation();
  const lines = ["Saved test logins for this run (selected by the user):"];
  for (const login of loaded) {
    lines.push(
      `- Browser session "${login.sessionName}" is signed in as ${quoteName(login.name)} (role: ${quoteName(login.accountRole)}), ` +
        (login.status === "verified"
          ? "checked on its page."
          : "not confirmed: check which account is signed in before comparing access.") +
        (isolated
          ? ` Use the protected_browser tool with session "${login.sessionName}".`
          : ` Use agent-browser --session ${login.sessionName} ...`),
    );
  }
  if (loaded.length) {
    lines.push(
      isolated
        ? "These sessions only accept typed page actions through protected_browser and only navigate within their allowed sites. Do not try to extract cookies, storage or saved state; use the pages as that user."
        : "These sessions refuse commands that read or export cookies, storage, saved state or request headers. Do not try to extract their values; use the pages as that user.",
    );
  }
  if (loaded.length || loggedOut.length) {
    lines.push(
      `If a site asks one of these logins to sign in again, stop testing as that account and ask the user to sign in again. ${SIGNED_OUT_PAGE_RULE}`,
    );
  }
  for (const name of loggedOut) {
    lines.push(
      `- ${quoteName(name)} was not loaded: the site asked to sign in again. Do not test as that account; the user can sign in again from Settings.`,
    );
  }
  for (const name of blocked) {
    lines.push(
      `- ${quoteName(name)} was not loaded because the navigation policy blocked the login check. Do not test as that account.`,
    );
  }
  if (offline) {
    lines.push(
      `- ${offline} selected login(s) were not loaded because Cloud network is set to No internet. The user can change this in Settings > Agents.`,
    );
  }
  if (unavailable) {
    lines.push(
      `- ${unavailable} selected login(s) could not be loaded and were skipped.`,
    );
  }
  return lines.join("\n");
}

/**
 * The Trigger worker's saved logins for one Agent run. Holds the only copy of
 * decrypted values (inside the redactor) and never logs them.
 */
type SaveOutcome =
  | { status: "saved"; savedLoginId: Id<"saved_logins"> }
  | { status: "failed"; code: SaveFailureCode };

export class SavedLoginRun<Sandbox> implements SavedLoginRunHooks<Sandbox> {
  readonly redactor = new SavedLoginRedactor();
  private readonly settledSaves = new Map<string, SaveOutcome>();
  private readonly aliases = new Map<string, string>();

  constructor(
    private readonly scope: {
      userId: string;
      serviceKey: string;
      savedLoginIds: readonly string[];
      /** The chat's project, read by the worker from the chat row. */
      chatProjectId?: string;
    },
    private readonly convex: () => ConvexClient = () => getConvexClient(),
  ) {}

  async saveFromHandoff(
    sessionId: string,
    exportState: (sessionName: string) => Promise<unknown>,
  ): Promise<"settled" | "retryable"> {
    const { userId, serviceKey } = this.scope;
    const args = { serviceKey, userId, sessionId };
    let request;
    try {
      request = await retryMutation(() =>
        this.convex().mutation(
          api.browserHandoffs.takeLoginSaveForWorker,
          args,
        ),
      );
    } catch {
      console.warn("[saved-logins] save request unavailable");
      return "retryable";
    }
    if (!request) return "settled";
    const saveKey = `${sessionId}:${request.requested_at}`;
    let result = this.settledSaves.get(saveKey);
    if (!result) {
      let stage: FailureStage = "export";
      try {
        const raw = await exportState(request.session_name);
        // The live session stays open for the rest of the run and holds every
        // value read here, saved or dropped, so all of them are masked first.
        this.redactor.add(browserStateValues(raw));
        stage = "filter";
        const filtered = filterBrowserState(raw, request.origins);
        stage = "seal";
        const envelope = encryptSavedLogin(
          {
            userId,
            ...(request.project_id ? { projectId: request.project_id } : {}),
            name: request.name,
            origins: request.origins,
          },
          filtered.plaintext,
        );
        stage = "store";
        const { savedLoginId } = await this.convex().mutation(
          api.savedLogins.createForWorker,
          {
            serviceKey,
            userId,
            scope: request.scope,
            ...(request.project_id ? { projectId: request.project_id } : {}),
            name: request.name,
            accountRole: request.account_role,
            origins: request.origins,
            envelope,
            ...(request.check_path ? { checkPath: request.check_path } : {}),
            ...(request.identity_marker
              ? { identityMarker: request.identity_marker }
              : {}),
            cookieCount: filtered.cookieCount,
            storageOriginCount: filtered.storageOriginCount,
            stateBytes: filtered.stateBytes,
            ...(filtered.droppedCookieDomains.length
              ? { droppedCookieDomains: filtered.droppedCookieDomains }
              : {}),
            ...(request.replace_saved_login_id
              ? { replaceSavedLoginId: request.replace_saved_login_id }
              : {}),
            saveRequestId: saveKey,
          },
        );
        result = { status: "saved", savedLoginId };
        phLogger.event("saved_login_saved", {
          userId,
          scope: request.scope,
          replaced: !!request.replace_saved_login_id,
          cookie_count: filtered.cookieCount,
          storage_origin_count: filtered.storageOriginCount,
          state_bytes: filtered.stateBytes,
          dropped_cookie_domain_count: filtered.droppedCookieDomains.length,
        });
      } catch (error) {
        result = { status: "failed", code: saveFailureCode(error) };
        reportFailure("save", userId, result.code, stage, error);
      }
      this.settledSaves.set(saveKey, result);
    }
    try {
      await retryMutation(() =>
        this.convex().mutation(api.browserHandoffs.finishLoginSaveForWorker, {
          ...args,
          result,
        }),
      );
      this.settledSaves.delete(saveKey);
      return "settled";
    } catch {
      // Keep the settled result cached so the next pass publishes it without
      // re-exporting or hitting duplicate_name on an already-created login.
      console.warn("[saved-logins] save result unavailable");
      return "retryable";
    }
  }

  async load(
    browser: SavedLoginBrowser<Sandbox>,
    sandbox: Sandbox,
    reloadAliases?: ReadonlySet<string>,
  ): Promise<string | undefined> {
    const { userId, serviceKey, chatProjectId } = this.scope;
    const loaded: LoadedLogin[] = [];
    const loggedOut: string[] = [];
    const blocked: string[] = [];
    let unavailable = 0;
    let offline = 0;
    const taken = new Set(this.aliases.values());
    for (const savedLoginId of this.scope.savedLoginIds) {
      const alias = this.aliases.get(savedLoginId);
      if (reloadAliases && (!alias || !reloadAliases.has(alias))) continue;
      let stage: FailureStage = "fetch";
      try {
        const row = await this.convex().query(api.savedLogins.getForWorker, {
          serviceKey,
          userId,
          savedLoginId,
          ...(chatProjectId ? { chatProjectId } : {}),
        });
        if (!row) {
          unavailable++;
          reportFailure("load", userId, "not_found", stage);
          continue;
        }
        const recordStatus = (status: SavedLoginCheckStatus) =>
          this.convex()
            .mutation(api.savedLogins.recordUseForWorker, {
              serviceKey,
              userId,
              savedLoginId: row._id,
              status,
              ...(row.updated_at !== undefined
                ? { expectedUpdatedAt: row.updated_at }
                : {}),
            })
            .catch(() => console.warn("[saved-logins] status unavailable"));
        const recordExpired = async () => {
          await recordStatus("logged_out");
          phLogger.event("saved_login_expired", { userId });
        };
        stage = "open";
        const plaintext = decryptSavedLogin(
          {
            userId,
            ...(row.project_id ? { projectId: row.project_id } : {}),
            name: row.name,
            origins: row.origins,
          },
          row.envelope,
        );
        const parsed: unknown = JSON.parse(plaintext);
        stage = "filter";
        // Re-filter what was stored, in case the rules tightened since.
        let state;
        try {
          ({ state } = filterBrowserState(parsed, row.origins));
        } catch (error) {
          // It was not empty when saved, so its cookies have expired since.
          if (
            error instanceof SavedLoginStateError &&
            error.code === "nothing_to_save"
          ) {
            if (reloadAliases) {
              await recordExpired();
              loggedOut.push(row.name);
              continue;
            }
            await recordStatus("logged_out");
          }
          throw error;
        }
        // Mask the values before the browser can show them anywhere.
        this.redactor.add(savedLoginValues(state));
        const sessionName = alias ?? sessionNameFor(row.name, taken);
        this.aliases.set(savedLoginId, sessionName);
        stage = "load";
        await browser.loadSessionState(
          sandbox,
          sessionName,
          state,
          row.origins,
        );
        stage = "check";
        const target = savedLoginCheckUrl(row.origins, row.check_path);
        const cookies = signInCookieNames(state, target);
        const check = await browser.checkSession(
          sandbox,
          sessionName,
          target,
          row.identity_marker,
          cookies,
        );
        const status = check.blocked
          ? "unknown"
          : classifySavedLoginCheck({
              target,
              finalUrl: check.url ?? undefined,
              markerFound: check.marker ?? undefined,
              httpStatus: check.status ?? undefined,
            });
        if (!reloadAliases) {
          await recordStatus(status);
          phLogger.event("saved_login_loaded", { userId, status });
        } else if (status === "logged_out") {
          await recordExpired();
        }
        if (check.blocked || status === "logged_out") {
          try {
            await browser.closeSession(sandbox, sessionName);
            if (check.blocked) blocked.push(row.name);
            else loggedOut.push(row.name);
          } catch (closeError) {
            unavailable++;
            reportFailure("load", userId, "close_failed", "close", closeError);
          }
        } else {
          browser.watchSession(sessionName, {
            url: target,
            marker: row.identity_marker,
            cookies,
            cookiesOnly: !state.origins.length,
            onExpired: recordExpired,
          });
          loaded.push({
            sessionName,
            name: row.name,
            accountRole: row.account_role,
            status,
          });
        }
      } catch (error) {
        if (error instanceof CloudNetworkOfflineError) {
          offline++;
          reportFailure("load", userId, "offline", stage);
          continue;
        }
        unavailable++;
        const code =
          error instanceof SavedLoginStateError ? error.code : "failed";
        reportFailure("load", userId, code, stage, error);
      }
    }
    return savedLoginRunContext(
      loaded,
      loggedOut,
      unavailable,
      blocked,
      offline,
    );
  }
}
