import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getConvexClient } from "@/lib/db/convex-client";
import { phLogger } from "@/lib/posthog/server";
import {
  SavedLoginStateError,
  browserStateValues,
  filterBrowserState,
  savedLoginValues,
  type SavedLoginStateErrorCode,
} from "./browser-state";
import { decryptSavedLogin, encryptSavedLogin } from "./crypto";
import {
  classifySavedLoginCheck,
  savedLoginCheckUrl,
  type SavedLoginCheckStatus,
} from "./identity-check";
import { SavedLoginKeysError } from "./keyring";
import { SavedLoginRedactor } from "./shared/redactor";
import type { SavedLoginBrowser, SavedLoginRunHooks } from "./shared/run-hooks";

type SaveFailureCode =
  SavedLoginStateErrorCode | "limit" | "duplicate_name" | "unavailable";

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

/** A stable, CLI-safe session name per login, unique within the run. */
function sessionNameFor(name: string, taken: Set<string>) {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "login";
  let candidate = `saved-${slug}`;
  for (let n = 2; taken.has(candidate); n++) candidate = `saved-${slug}-${n}`;
  taken.add(candidate);
  return candidate;
}

function saveFailureCode(error: unknown): SaveFailureCode {
  if (error instanceof SavedLoginStateError) return error.code;
  if (error instanceof ConvexError) {
    const code = (error.data as { code?: unknown } | undefined)?.code;
    if (code === "SAVED_LOGIN_LIMIT") return "limit";
    if (code === "SAVED_LOGIN_DUPLICATE_NAME") return "duplicate_name";
  }
  return "failed";
}

/** Raw cookie values from any state shape, so the whole saved session is masked. */
const quoteName = (value: string) => JSON.stringify(value);

/** The run context line: names, roles and status only, never a value. */
export function savedLoginRunContext(
  loaded: LoadedLogin[],
  loggedOut: string[],
  unavailable: number,
): string | undefined {
  if (!loaded.length && !loggedOut.length && !unavailable) return undefined;
  const lines = ["Saved test logins for this run (selected by the user):"];
  for (const login of loaded) {
    lines.push(
      `- Browser session "${login.sessionName}" is signed in as ${quoteName(login.name)} (role: ${quoteName(login.accountRole)}), ` +
        (login.status === "verified"
          ? "checked on its page."
          : "not confirmed: check which account is signed in before comparing access.") +
        ` Use agent-browser --session ${login.sessionName} ...`,
    );
  }
  if (loaded.length) {
    lines.push(
      "These sessions refuse commands that read or export cookies, storage, saved state or request headers. Do not try to extract their values; use the pages as that user.",
    );
  }
  for (const name of loggedOut) {
    lines.push(
      `- ${quoteName(name)} was not loaded: the site asked to sign in again. Do not test as that account; the user can sign in again from Settings.`,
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
export class SavedLoginRun<Sandbox> implements SavedLoginRunHooks<Sandbox> {
  readonly redactor = new SavedLoginRedactor();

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
  ): Promise<void> {
    const { userId, serviceKey } = this.scope;
    const args = { serviceKey, userId, sessionId };
    let request;
    try {
      request = await this.convex().mutation(
        api.browserHandoffs.takeLoginSaveForWorker,
        args,
      );
    } catch {
      console.warn("[saved-logins] save request unavailable");
      return;
    }
    if (!request) return;
    let result:
      | { status: "saved"; savedLoginId: Id<"saved_logins"> }
      | { status: "failed"; code: SaveFailureCode };
    // Operators only: the user-facing code stays generic for most failures.
    let stage: "export" | "filter" | "seal" | "store" = "export";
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
      const failedAt = error instanceof SavedLoginKeysError ? "keys" : stage;
      const exitCode =
        error instanceof SavedLoginStateError ? error.exitCode : undefined;
      console.warn(
        `[saved-logins] save failed: ${result.code} (stage: ${failedAt}${exitCode === undefined ? "" : `, exit ${exitCode}`})`,
      );
      phLogger.event("saved_login_save_failed", {
        userId,
        code: result.code,
        stage: failedAt,
        ...(exitCode === undefined ? {} : { exit_code: exitCode }),
      });
    }
    try {
      await this.convex().mutation(
        api.browserHandoffs.finishLoginSaveForWorker,
        {
          ...args,
          result,
        },
      );
    } catch {
      // The claim expires and the request becomes visible to a later pass.
      console.warn("[saved-logins] save result unavailable");
    }
  }

  async load(
    browser: SavedLoginBrowser<Sandbox>,
    sandbox: Sandbox,
  ): Promise<string | undefined> {
    const { userId, serviceKey, chatProjectId } = this.scope;
    const loaded: LoadedLogin[] = [];
    const loggedOut: string[] = [];
    let unavailable = 0;
    const taken = new Set<string>();
    for (const savedLoginId of this.scope.savedLoginIds) {
      try {
        const row = await this.convex().query(api.savedLogins.getForWorker, {
          serviceKey,
          userId,
          savedLoginId,
          ...(chatProjectId ? { chatProjectId } : {}),
        });
        if (!row) {
          unavailable++;
          phLogger.event("saved_login_load_failed", {
            userId,
            code: "not_found",
          });
          continue;
        }
        const plaintext = decryptSavedLogin(
          {
            userId,
            ...(row.project_id ? { projectId: row.project_id } : {}),
            name: row.name,
            origins: row.origins,
          },
          row.envelope,
        );
        // Re-filter what was stored, in case the rules tightened since.
        const { state } = filterBrowserState(
          JSON.parse(plaintext),
          row.origins,
        );
        // Mask the values before the browser can show them anywhere.
        this.redactor.add(savedLoginValues(state));
        const sessionName = sessionNameFor(row.name, taken);
        await browser.loadSessionState(sandbox, sessionName, state);
        const target = savedLoginCheckUrl(row.origins, row.check_path);
        const check = await browser.checkSession(
          sandbox,
          sessionName,
          target,
          row.identity_marker,
        );
        const status = classifySavedLoginCheck({
          target,
          finalUrl: check.url ?? undefined,
          markerFound: check.marker ?? undefined,
        });
        await this.convex()
          .mutation(api.savedLogins.recordUseForWorker, {
            serviceKey,
            userId,
            savedLoginId: row._id,
            status,
          })
          .catch(() => console.warn("[saved-logins] status unavailable"));
        phLogger.event("saved_login_loaded", { userId, status });
        if (status === "logged_out") {
          await browser.closeSession(sandbox, sessionName).catch(() => {});
          loggedOut.push(row.name);
        } else {
          loaded.push({
            sessionName,
            name: row.name,
            accountRole: row.account_role,
            status,
          });
        }
      } catch (error) {
        unavailable++;
        const code =
          error instanceof SavedLoginStateError ? error.code : "failed";
        console.warn(`[saved-logins] load skipped: ${code}`);
        phLogger.event("saved_login_load_failed", { userId, code });
      }
    }
    return savedLoginRunContext(loaded, loggedOut, unavailable);
  }
}
