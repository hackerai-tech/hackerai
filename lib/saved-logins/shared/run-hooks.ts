import type { SavedLoginRedactor } from "./redactor";

/** Where a check page landed (origin and path only) and whether the marker showed. */
export type SavedLoginCheckResult = {
  url: string | null;
  marker: boolean | null;
  /** A refused navigation is conclusive even when no destination was loaded. */
  blocked?: boolean;
};

/** What the saved-login runtime needs from the run's browser owner. */
export interface SavedLoginBrowser<Sandbox> {
  loadSessionState(
    sandbox: Sandbox,
    sessionName: string,
    state: object,
    origins?: readonly string[],
  ): Promise<void>;
  checkSession(
    sandbox: Sandbox,
    sessionName: string,
    url: string,
    marker?: string,
  ): Promise<SavedLoginCheckResult>;
  closeSession(sandbox: Sandbox, sessionName: string): Promise<void>;
}

/**
 * Injected by the Trigger worker into the tool factory, which never imports
 * the runtime itself (only the worker holds SAVED_LOGIN_KEYS).
 */
export interface SavedLoginRunHooks<Sandbox> {
  readonly redactor: SavedLoginRedactor;
  /**
   * Runs a pending "Save this login" for one browser session. Never throws.
   * Returns "retryable" when a transient backend mutation prevented claiming
   * or publishing the result so the admission gate can retry.
   */
  saveFromHandoff(
    sessionId: string,
    exportState: (sessionName: string) => Promise<unknown>,
  ): Promise<"settled" | "retryable" | void>;
  /** Loads the chat's selected logins; returns the run context for the model. */
  load(
    browser: SavedLoginBrowser<Sandbox>,
    sandbox: Sandbox,
    reloadAliases?: ReadonlySet<string>,
  ): Promise<string | undefined>;
}
