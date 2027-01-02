import { rethrowBrowserHandoffReadError } from "@/lib/ai/browser-handoff/read-error";
import { BrowserHandoffAbandonedError } from "@/lib/chat/manual-agent-resume";
import { randomBytes } from "node:crypto";
import type { ToolSet } from "ai";
import { abortableDelay } from "@/lib/utils/abortable-delay";
import type { AnySandbox } from "@/types";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { isE2BSandbox } from "./sandbox-types";
import { buildSandboxCommandOptions } from "./sandbox-command-options";
import {
  BROWSER_SESSION_ROOT_REMOVED,
  BROWSER_STATE_UNCHECKED,
  brokerBrowserCommand,
  browserSessionCommand,
  savedLoginCommand,
} from "./browser-session-program";
import { AGENT_BROWSER_IDLE_TIMEOUT_MS } from "./agent-browser-runtime";
import { hasSavedLoginRuntimeIsolation } from "@/lib/security/saved-login-runtime-isolation";
import {
  assertProtectedNavigationAllowed,
  buildProtectedOriginSet,
  isProtectedUrlAllowed,
  normalizeAllowedOrigin,
  ProtectedNavigationBlockedError,
} from "@/lib/saved-logins/shared/navigation-lock";
import type { IsolatedBrowserSandboxManager } from "./isolated-browser-sandbox";
import { CloudNetworkOfflineError } from "@/lib/cloud-network/policy";
import { phLogger } from "@/lib/posthog/server";
import {
  SavedLoginStateError,
  browserStateValues,
  openAgentBrowserState,
  sealAgentBrowserState,
  type BrowserState,
} from "@/lib/saved-logins/browser-state";
import {
  SIGNED_OUT_PAGE_RULE,
  classifySavedLoginCheck,
  isAmbiguousCheckHttpStatus,
} from "@/lib/saved-logins/identity-check";
import type {
  SavedLoginBrowser,
  SavedLoginCheckResult,
  SavedLoginWatch,
} from "@/lib/saved-logins/shared/run-hooks";

import { BROWSER_SESSION_MAX_LIFETIME_MS } from "@/lib/ai/browser-handoff/constants";
export { BROWSER_SESSION_MAX_LIFETIME_MS } from "@/lib/ai/browser-handoff/constants";

type BrowserSession = {
  sessionId: string;
  sandbox: AnySandbox;
  directory: string;
  isolated: boolean;
  ready: Promise<string | undefined>;
  registered: boolean;
  registration?: Promise<void>;
  preparationReason: BrowserPreparationReason;
  preparationReported?: boolean;
  /** Start of the latest held-browser keepalive, including failed attempts. */
  keepaliveAt?: number;
  keepalive?: Promise<void>;
  reportedConnectedKeepalive?: boolean;
  reportedFailedKeepalive?: boolean;
};

export type ProtectedBrowserAction =
  | { action: "open"; url: string }
  | {
      action: "snapshot";
      interactive?: boolean;
      compact?: boolean;
      full?: boolean;
      depth?: number;
      selector?: string;
    }
  | {
      action: "click" | "dblclick" | "hover" | "focus" | "check" | "uncheck";
      target: string;
    }
  | { action: "fill"; target: string; value: string }
  | { action: "type"; target: string; value: string; clear?: boolean }
  | { action: "select"; target: string; value: string }
  | { action: "press"; key: string }
  | {
      action: "scroll";
      direction?: "up" | "down" | "left" | "right";
      amount?: number;
      selector?: string;
    }
  | {
      action: "wait";
      selector?: string;
      text?: string;
      url?: string;
      load?: "load" | "domcontentloaded" | "networkidle";
      timeoutMs?: number;
    }
  | {
      action: "back" | "forward" | "reload" | "get_url" | "get_title" | "close";
    }
  | { action: "get_text"; target?: string }
  | { action: "get_value"; target: string };

export type ProtectedBrowserActionResult = {
  ok: boolean;
  session: string;
  url?: string;
  reloadContext?: string;
  output?: string;
  closed?: boolean;
  blocked?: boolean;
  blockedOrigin?: string | null;
  /** The site signed this saved login out during the run; its session is closed. */
  loginExpired?: true;
  notice?: string;
  error?: string;
};

/** What the broker saw after a page hinted that a watched login was signed out. */
type SignInRecheck = {
  check: SavedLoginCheckResult;
  /** A page this login opened earlier in the run now asks to sign in. */
  previous?: boolean;
  /** The site removed every sign-in cookie, even after its check page. */
  cookiesGone?: boolean;
};

const LOGIN_EXPIRED_ERROR = `This saved login expired during the run: the site signed the account out. The session is closed. Stop testing as this account and ask the user to sign in again, with start_sign_in and browser_handoff or from Settings. ${SIGNED_OUT_PAGE_RULE}`;
const MAYBE_SIGNED_OUT_NOTICE = `This saved login may be signed out: this page looks like a sign-in page and the login could not be confirmed. Check that the account is still signed in before you continue. ${SIGNED_OUT_PAGE_RULE}`;
// Added to the action's own limit: a recheck is capped at 60 s plus 20 s to return.
const LOGIN_RECHECK_TIMEOUT_MS = 90_000;

// The native daemon closes an idle browser after AGENT_BROWSER_IDLE_TIMEOUT_MS
// (6 minutes). Ping every 2 minutes while a human holds the page for a 3x margin.
export const HANDOFF_KEEPALIVE_INTERVAL_MS = 2 * 60 * 1000;
const HANDOFF_KEEPALIVE_STATES = new Set(["waiting", "human", "recovery"]);

// The abandonment close is idempotent; retry only it, never browser/tool work.
const ABANDON_ATTEMPTS = 3;
const ABANDON_ATTEMPT_TIMEOUT_MS = 10_000;
// Worker/backend clock skew must not turn a defeated deadline into a hot loop.
const ABANDON_RECHECK_MS = 5_000;

/**
 * New cookie and storage text one run may collect for masking. A site that
 * rewrites large storage on every action would otherwise fill the worker.
 */
const MAX_SESSION_VALUE_CHARS = 16 * 1024 * 1024;

type BrowserExitNote = {
  id: string;
  text: string;
  createdAt?: number;
  /** HackerAI wrote it about the browser. The user did not. */
  isStatus?: boolean;
};

type AbandonResult = "abandoned" | "not_due" | null | "unknown";

type LoginSaveHandler = (
  sessionId: string,
  exportState: (sessionName: string) => Promise<unknown>,
) => Promise<"settled" | "retryable" | void>;

/** The nonzero exit code of a failed sandbox command, read without getters. */
function commandExitCode(error: unknown): number | undefined {
  try {
    const own = Object.getOwnPropertyDescriptor(error, "exitCode")?.value;
    if (typeof own === "number") return own;
    // E2B's CommandExitError stores CommandResult as own data and exposes
    // exitCode via a prototype getter.
    const result = Object.getOwnPropertyDescriptor(error, "result")?.value;
    const nested =
      result && typeof result === "object"
        ? Object.getOwnPropertyDescriptor(result, "exitCode")?.value
        : undefined;
    return typeof nested === "number" ? nested : undefined;
  } catch {
    return undefined;
  }
}

type BrowserPreparationReason =
  "gate_only" | "recognized_browser_command" | "interactive_shell" | "internal";

type BrowserHandoffScope = {
  userId: string;
  chatId: string;
  runId: string;
  agentId: string;
  triggerRegion?: string;
  serviceKey: string;
};

const diagnosticId = (value: string, secret: string) =>
  /^[A-Za-z0-9:_-]{1,128}$/.test(value) && (!secret || !value.includes(secret))
    ? value
    : "unknown";

/** Only the complete constant line from a successful cleanup is evidence. */
function observedRootRemoval(result: { stdout?: unknown }) {
  try {
    return result.stdout === `${BROWSER_SESSION_ROOT_REMOVED}\n`
      ? ("observed" as const)
      : ("unknown" as const);
  } catch {
    return "unknown" as const;
  }
}

/**
 * One snapshot per registered session after its existing close attempt. Times
 * are worker clock bounds, not the sandbox deletion time; an acknowledged
 * close does not prove a backend row existed. Never logs output or errors.
 */
function reportOwnerCleanup(
  session: BrowserSession,
  scope: BrowserHandoffScope,
  observation: {
    cleanup_requested_at: number;
    cleanup_settled_at: number;
    cleanup_result: "succeeded" | "failed";
    owner_root_removal: "observed" | "unknown";
    close_requested_at: number;
    close_settled_at: number;
    close_request: "acknowledged" | "rejected";
  },
) {
  try {
    console.info(
      JSON.stringify({
        event: "browser_session_owner_cleanup",
        diagnostic_version: 1,
        browser_session_id: diagnosticId(session.sessionId, scope.serviceKey),
        trigger_run_id: diagnosticId(scope.runId, scope.serviceKey),
        ...observation,
      }),
    );
  } catch {
    // Diagnostics cannot change cleanup, close or their reported failures.
  }
}

// Convex HTTP reads can outlive Stop; detach the waiter without admitting work.
function withCancellation<T>(
  work: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Classifies a recheck of a login that was accepted when it was loaded, so a
 * check page that is now refused means the site sent it elsewhere to sign in.
 */
function classifySignInRecheck(
  watch: SavedLoginWatch,
  { check, previous, cookiesGone }: SignInRecheck,
) {
  if (check.blocked) return "logged_out";
  if (check.url === null || isAmbiguousCheckHttpStatus(check.status))
    return "unknown";
  const status = classifySavedLoginCheck({
    target: watch.url,
    finalUrl: check.url,
    markerFound: check.marker ?? undefined,
    httpStatus: check.status ?? undefined,
  });
  return status === "unknown" &&
    (previous || (cookiesGone && watch.cookiesOnly))
    ? "logged_out"
    : status;
}

/** One owner per tool factory, never shared between a parent and its children. */
export class BrowserSessions implements SavedLoginBrowser<AnySandbox> {
  private readonly encryptionKey = randomBytes(32).toString("hex");
  /** Dedicated key for the isolated browser VM; never passed to the Agent VM. */
  private readonly protectedEncryptionKey = randomBytes(32).toString("hex");
  private readonly expiresAt = Date.now() + BROWSER_SESSION_MAX_LIFETIME_MS;
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly failedSessions = new Set<BrowserSession>();
  private readonly protectedSessionOrigins = new Map<string, string[]>();
  private readonly viewerIds = new Set<string>();
  private viewer?: BrowserSession;
  private viewerRegistration?: Promise<void>;
  private pendingProtectedOpens = 0;
  private readonly userDeclaredOrigins: string[];
  private isolatedSession?: BrowserSession;
  private retirement?: Promise<void>;
  private readonly savedSessionNames = new Set<string>();
  private readonly loginWatches = new Map<string, SavedLoginWatch>();
  /** Saved sessions the site signed out; each later action gets the same answer. */
  private readonly expiredLogins = new Set<string>();
  private reloading?: Promise<string | void>;
  private transition?: Promise<boolean | null>;
  private transitionNotice?: BrowserExitNote;
  private unreportedSignInFailure?: { sessionId: string; requestedAt: number };
  private protectedSignInCounter = 0;
  private closed = false;
  private cleanupPromise?: Promise<void>;
  private admissionProbeCount = 0;
  private readonly readCounts = {
    state: { calls: 0, succeeded: 0, rejected: 0 },
    notes: { calls: 0, succeeded: 0, rejected: 0 },
  };
  /** Committed abandonment receipt; every later gate stops the same way. */
  private abandoned = false;
  /** The exact row whose close this owner requested; its receipt outranks ownership loss. */
  private abandonCandidate?: BrowserSession;
  private abandonment?: Promise<AbandonResult>;
  private abandonNotBefore = 0;
  private loginSaveHandler?: LoginSaveHandler;
  private sessionValuesHandler?: (values: string[]) => void;
  private readonly sessionValues = new Set<string>();
  private sessionValueChars = 0;
  private loginSave?: { sessionId: string; promise: Promise<boolean> };

  /**
   * `onHandoffAbandoned` opts a parent run into the backend abandonment
   * deadline. Without it an uncontrolled handoff keeps holding the run.
   */
  constructor(
    private readonly handoffScope?: BrowserHandoffScope,
    private readonly onOwnershipLost?: () => void,
    private readonly onHandoffAbandoned?: () => void,
    private readonly isolatedBrowser?: IsolatedBrowserSandboxManager,
    userDeclaredOrigins?: readonly string[],
  ) {
    this.userDeclaredOrigins = buildProtectedOriginSet(
      userDeclaredOrigins ?? [],
    );
  }

  /**
   * Compare-and-close the owned handoff after its backend deadline. Waiters
   * share one bounded request; a lost response is resolved by retrying the
   * idempotent close, which then returns the committed receipt.
   */
  private requestAbandonment(session: BrowserSession): Promise<AbandonResult> {
    const scope = this.handoffScope;
    if (!scope) return Promise.resolve(null);
    if (this.abandonment) return this.abandonment;
    this.abandonCandidate = session;
    const request = (async (): Promise<AbandonResult> => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await getConvexClient(
            AbortSignal.timeout(ABANDON_ATTEMPT_TIMEOUT_MS),
          ).mutation(api.browserHandoffs.abandonForBackend, {
            serviceKey: scope.serviceKey,
            userId: scope.userId,
            sessionId: session.sessionId,
          });
        } catch {
          if (attempt >= ABANDON_ATTEMPTS) return "unknown";
          await abortableDelay(250 * 2 ** (attempt - 1));
        }
      }
    })();
    this.abandonment = request;
    void request.then((result) => {
      if (result === "abandoned") {
        this.abandoned = true;
        return;
      }
      if (this.abandonment === request) this.abandonment = undefined;
      this.abandonNotBefore = Date.now() + ABANDON_RECHECK_MS;
    });
    return request;
  }

  private stopForAbandonment(signal?: AbortSignal): never {
    this.abandoned = true;
    // The first stop wins: an earlier user Stop or replacement keeps its reason.
    this.onHandoffAbandoned?.();
    signal?.throwIfAborted();
    throw new BrowserHandoffAbandonedError();
  }

  private async observeRead<T>(
    kind: "state" | "notes",
    read: () => Promise<T>,
  ): Promise<T> {
    const counts = this.readCounts[kind];
    counts.calls++;
    try {
      const result = await read();
      counts.succeeded++;
      return result;
    } catch (error) {
      counts.rejected++;
      throw error;
    }
  }

  private reportReadSummary() {
    const { state, notes } = this.readCounts;
    if (!this.handoffScope || state.calls + notes.calls === 0) return;
    try {
      // One snapshot per used owner. SDK retries are inside each logical read;
      // fulfilled reads do not establish control admission or customer recovery.
      // Stop can detach a pending read, which may settle after this snapshot.
      console.info(
        JSON.stringify({
          event: "browser_handoff_read_summary",
          trigger_run_id: diagnosticId(
            this.handoffScope.runId,
            this.handoffScope.serviceKey,
          ),
          agent_id: diagnosticId(
            this.handoffScope.agentId,
            this.handoffScope.serviceKey,
          ),
          summary_phase: "cleanup_start",
          counts_unit: "logical_query",
          state_read_calls: state.calls,
          state_read_succeeded: state.succeeded,
          state_read_rejected: state.rejected,
          state_read_pending: state.calls - state.succeeded - state.rejected,
          note_read_calls: notes.calls,
          note_read_succeeded: notes.succeeded,
          note_read_rejected: notes.rejected,
          note_read_pending: notes.calls - notes.succeeded - notes.rejected,
        }),
      );
    } catch {
      // Diagnostics cannot replace cleanup or the original ownership/read error.
    }
  }

  hasHandoffScope(): boolean {
    if (!this.handoffScope) return false;
    if (this.closed || this.abandoned || Date.now() < this.expiresAt)
      return true;

    // Approval can outlast ownership after guardTools has admitted a command.
    // Keep prepare's final stop for registered or still-registering sessions.
    // Without either, no handoff can start and ordinary commands may continue.
    return Array.from(this.sessions.values()).some(
      (session) => session.registered || session.registration !== undefined,
    );
  }

  /** A completion repair may only wait on this owner's already-live browser. */
  async canRecoverHumanHandoff(signal?: AbortSignal): Promise<boolean> {
    if (!this.handoffScope || this.closed || Date.now() >= this.expiresAt)
      return false;
    const scope = this.handoffScope;
    for (const session of [...this.sessions.values()].reverse()) {
      if (!session.registered || !isE2BSandbox(session.sandbox)) continue;
      try {
        const state = await withCancellation(
          this.observeRead("state", () =>
            getConvexClient(signal).query(api.browserHandoffs.getForBackend, {
              serviceKey: scope.serviceKey,
              userId: scope.userId,
              sessionId: session.sessionId,
            }),
          ),
          signal,
        );
        if (!state?.runActive) continue;
        const result = await withCancellation(
          session.sandbox.commands.run(
            browserSessionCommand("status", session.directory, this.expiresAt),
            {
              ...buildSandboxCommandOptions(session.sandbox),
              timeoutMs: 5_000,
            },
          ),
          signal,
        );
        if (result.exitCode !== 0) return false;
        const parsed = JSON.parse(result.stdout);
        const data = parsed.data ?? parsed;
        return (
          !this.closed &&
          !signal?.aborted &&
          parsed.success === true &&
          data.connected === true &&
          Number.isInteger(data.port) &&
          data.port > 0 &&
          data.port <= 65535
        );
      } catch {
        // Missing ownership, socket or stream is not permission to reopen it.
        return false;
      }
    }
    return false;
  }

  private readViewer(
    scope: BrowserHandoffScope,
    sessionId: string,
    signal?: AbortSignal,
  ) {
    return withCancellation(
      this.observeRead("state", () =>
        getConvexClient(signal).query(api.browserHandoffs.getForBackend, {
          serviceKey: scope.serviceKey,
          userId: scope.userId,
          sessionId,
        }),
      ).catch(rethrowBrowserHandoffReadError),
      signal,
    );
  }

  /** Sharing a declined attempt is just as important as sharing a successful one. */
  private ensureViewer(
    session: BrowserSession,
    sandboxId: string,
    signal?: AbortSignal,
  ) {
    session.registration ??= this.registerViewer(session, sandboxId).finally(
      () => {
        session.registration = undefined;
      },
    );
    return withCancellation(session.registration, signal);
  }

  private retireExpiredBrowser(): Promise<void> | undefined {
    if (this.retirement) return this.retirement;
    const session = this.isolatedSession;
    if (!session || this.isolatedBrowser?.active || this.closed) return;
    this.retirement = (async () => {
      await session.registration?.catch(() => undefined);
      if (this.closed || this.isolatedSession !== session) return;
      if (session.registered && this.handoffScope) {
        await getConvexClient().mutation(api.browserHandoffs.closeForBackend, {
          serviceKey: this.handoffScope.serviceKey,
          sessionId: session.sessionId,
        });
        session.registered = false;
      }
      if (this.viewer === session) this.viewer = undefined;
      this.isolatedSession = undefined;
      if (isE2BSandbox(session.sandbox))
        this.sessions.delete(session.sandbox.sandboxId);
      this.protectedSessionOrigins.clear();
      await this.isolatedBrowser?.releaseExpired();
    })().finally(() => {
      this.retirement = undefined;
    });
    return this.retirement;
  }

  /** One viewer per run/agent, even when two independent VMs are prepared concurrently. */
  private async registerViewer(session: BrowserSession, sandboxId: string) {
    const scope = this.handoffScope;
    if (!scope) return;
    while (this.viewerRegistration) await this.viewerRegistration;
    if (this.closed || this.abandoned || Date.now() >= this.expiresAt)
      throw new Error("Browser session ownership has ended.");
    if (session.registered) {
      if (session.isolated) {
        // A different worker may have replaced this viewer. Only our own
        // acknowledged transfers below can authorize a fresh registration.
        const id = session.sessionId;
        const state = await this.readViewer(scope, id);
        if (
          !state?.runActive ||
          state.state === "closed" ||
          this.closed ||
          this.viewer !== session ||
          session.sessionId !== id
        )
          throw new Error("Protected browser handoff ownership has ended.");
      }
      return;
    }
    const previous = this.viewer;
    // Preparing a terminal must not take control from a protected browser.
    if (
      previous?.isolated &&
      !session.isolated &&
      (this.pendingProtectedOpens || this.protectedSessionOrigins.size)
    )
      return;

    // A transfer retires the previous grant, never the VM. Retain the old
    // IDs for reading handoff notes, but never offer one for registration again.
    const transfer = previous && (previous.isolated || session.isolated);
    if (this.viewerIds.has(session.sessionId))
      session.sessionId = randomBytes(16).toString("hex");
    const sessionId = session.sessionId;
    this.viewerRegistration = getConvexClient()
      .mutation(api.browserHandoffs.registerForBackend, {
        ...scope,
        sessionId,
        sandboxId,
        directory: session.directory,
        expiresAt: this.expiresAt,
        ...(transfer && { replacingSessionId: previous.sessionId }),
        ...(session.isolated && { isolatedBrowser: true }),
        ...(this.loginSaveHandler && { acceptsLoginSaves: true }),
      })
      .then((registered) => {
        if (!registered) return;
        if (transfer) previous.registered = false;
        this.viewerIds.add(sessionId);
        session.registered = true;
        this.viewer = session;
      })
      .catch(() => {
        // Ordinary automation can operate without the optional viewer.
        console.warn("[browser-sessions] viewer registration unavailable");
      })
      .finally(() => {
        this.viewerRegistration = undefined;
      });
    await this.viewerRegistration;
    if (this.closed) throw new Error("Browser session ownership has ended.");
    if (session.isolated && !session.registered)
      throw new Error("Protected browser handoff registration failed.");
  }

  /** Retry failed setup on the next call, retaining every attempt for cleanup. */
  async prepare(
    sandbox: AnySandbox,
    reason: BrowserPreparationReason = "internal",
  ): Promise<Record<string, string>> {
    if (this.closed || this.abandoned) {
      throw new Error(
        "Browser session ownership has ended. Start a new Agent run.",
      );
    }
    // Only Cloud sandboxes have a private, gated browser namespace.
    if (!isE2BSandbox(sandbox)) return {};
    if (Date.now() >= this.expiresAt)
      throw new Error(
        "Browser session ownership has ended. Start a new Agent run.",
      );
    const sandboxId = sandbox.sandboxId;
    if (!sandboxId)
      throw new Error("Browser session sandbox identity is unavailable.");
    const gate = !!this.handoffScope;
    let session = this.sessions.get(sandboxId);
    if (!session) {
      // Publish the preparation promise before awaiting sandbox I/O, so two
      // commands preparing the same sandbox retain one owner and namespace.
      const directory = `/dev/shm/hackerai-browser-${randomBytes(12).toString("hex")}`;
      const ready = (async () => {
        const result = await sandbox.commands.run(
          browserSessionCommand("prepare", directory, this.expiresAt, gate),
          { ...buildSandboxCommandOptions(sandbox), timeoutMs: 20000 },
        );
        if (result.exitCode !== 0)
          throw new Error("Could not prepare private browser sessions.");
        if (gate && !result.stdout?.trim())
          throw new Error("Browser command gate is unavailable.");
        return gate ? result.stdout.trim() : undefined;
      })();
      session = {
        sessionId: randomBytes(16).toString("hex"),
        sandbox,
        directory,
        isolated: false,
        ready,
        registered: false,
        preparationReason: [
          "gate_only",
          "recognized_browser_command",
          "interactive_shell",
        ].includes(reason)
          ? reason
          : "internal",
      };
      this.sessions.set(sandboxId, session);
      const created = session;
      ready.catch(() => {
        if (!this.closed && this.sessions.get(sandboxId) === created) {
          this.sessions.delete(sandboxId);
          this.failedSessions.add(created);
        }
      });
    }
    session.sandbox = sandbox;
    const originalPath = await session.ready;
    if (this.closed) throw new Error("Browser session ownership has ended.");
    if (gate) {
      if (this.isolatedSession || this.retirement)
        await this.retireExpiredBrowser();
      await this.ensureViewer(session, sandboxId);
    }
    if (
      session.registered &&
      this.handoffScope &&
      !session.preparationReported
    ) {
      // Attribute root creation, not CLI execution or browser readiness. Keep
      // the first caller even when later commands reuse this gated namespace.
      session.preparationReported = true;
      const scope = this.handoffScope;
      try {
        phLogger.info("browser_session_preparation_diagnostics", {
          diagnostic_version: 1,
          observation_scope: "initial_registered_root",
          preparation_reason: session.preparationReason,
          browser_session_id: diagnosticId(session.sessionId, scope.serviceKey),
          trigger_run_id: diagnosticId(scope.runId, scope.serviceKey),
          agent_id: diagnosticId(scope.agentId, scope.serviceKey),
        });
      } catch {
        // Optional delivery cannot change setup, admission or terminal results.
      }
    }
    return {
      AGENT_BROWSER_SOCKET_DIR: `${session.directory}/sockets`,
      AGENT_BROWSER_SESSION: "default",
      AGENT_BROWSER_CONFIG: `${session.directory}/config.json`,
      // Explicit checkpoints only. Never let the CLI auto-save in ~/.agent-browser.
      AGENT_BROWSER_ENCRYPTION_KEY: this.encryptionKey,
      HACKERAI_BROWSER_STATE_DIR: `${session.directory}/state`,
      ...(gate && originalPath
        ? {
            PATH: `/tmp/${session.directory.split("/").at(-1)}/bin:${originalPath}`,
          }
        : {}),
    };
  }

  /** Lazily acquires and prepares the dedicated ephemeral browser VM. */
  async prepareIsolated(
    signal?: AbortSignal,
    purpose: "setup" | "action" = "setup",
  ): Promise<{
    session: BrowserSession;
    env: Record<string, string>;
  }> {
    if (!hasSavedLoginRuntimeIsolation() || !this.isolatedBrowser) {
      throw new SavedLoginStateError("unavailable");
    }
    if (this.closed || this.abandoned || Date.now() >= this.expiresAt) {
      throw new Error(
        "Browser session ownership has ended. Start a new Agent run.",
      );
    }
    if (this.isolatedSession || this.retirement)
      await this.retireExpiredBrowser();
    // Page commands earn an extension only after they succeed.
    const sandbox =
      (purpose === "action" && this.isolatedBrowser.currentSandbox) ||
      (await this.isolatedBrowser.acquire(signal));
    const sandboxId = sandbox.sandboxId;
    if (!sandboxId) {
      throw new SavedLoginStateError("unavailable");
    }
    const gate = this.hasHandoffScope();
    let session = this.sessions.get(sandboxId);
    if (!session) {
      const directory = `/dev/shm/hackerai-browser-${randomBytes(12).toString("hex")}`;
      const ready = (async () => {
        const result = await sandbox.commands.run(
          browserSessionCommand("prepare", directory, this.expiresAt, gate),
          { ...buildSandboxCommandOptions(sandbox), timeoutMs: 20_000 },
        );
        if (result.exitCode !== 0)
          throw new Error("Could not prepare isolated browser sessions.");
        if (gate && !result.stdout?.trim())
          throw new Error("Browser command gate is unavailable.");
        return gate ? result.stdout.trim() : undefined;
      })();
      session = {
        sessionId: randomBytes(16).toString("hex"),
        sandbox,
        directory,
        isolated: true,
        ready,
        registered: false,
        preparationReason: "internal",
      };
      this.sessions.set(sandboxId, session);
      this.isolatedSession = session;
      const created = session;
      ready.catch(() => {
        if (!this.closed && this.sessions.get(sandboxId) === created) {
          this.sessions.delete(sandboxId);
          if (this.isolatedSession === created)
            this.isolatedSession = undefined;
          this.failedSessions.add(created);
        }
      });
    }
    session.sandbox = sandbox;
    await session.ready;
    if (this.closed) throw new Error("Browser session ownership has ended.");
    if (gate) await this.ensureViewer(session, sandboxId, signal);
    return {
      session,
      env: {
        AGENT_BROWSER_IDLE_TIMEOUT_MS: String(AGENT_BROWSER_IDLE_TIMEOUT_MS),
        AGENT_BROWSER_SOCKET_DIR: `${session.directory}/sockets`,
        AGENT_BROWSER_SESSION: "default",
        AGENT_BROWSER_CONFIG: `${session.directory}/config.json`,
        AGENT_BROWSER_ENCRYPTION_KEY: this.protectedEncryptionKey,
        HACKERAI_BROWSER_STATE_DIR: `${session.directory}/state`,
      },
    };
  }

  hasIsolatedSession(): boolean {
    return (
      !this.closed &&
      !!this.isolatedBrowser?.active &&
      (this.viewer?.isolated ?? !!this.isolatedSession)
    );
  }

  listProtectedSessions(): Array<{
    sessionName: string;
    allowedOrigins: string[];
  }> {
    if (!this.isolatedBrowser?.active) return [];
    return [...this.protectedSessionOrigins.entries()].map(
      ([sessionName, allowedOrigins]) => ({
        sessionName,
        allowedOrigins: [...allowedOrigins],
      }),
    );
  }

  /**
   * Starts a protected sign-in / sign-in-and-save session in the isolated
   * browser sandbox and opens `url`, locking navigation to its origin plus
   * any declared scope origins.
   */
  async startProtectedSignIn(
    url: string,
    declaredOrigins: readonly string[] = [],
    signal?: AbortSignal,
  ): Promise<{
    sessionName: string;
    url: string;
    allowedOrigins: string[];
  }> {
    const targetOrigin = normalizeAllowedOrigin(url);
    if (!targetOrigin) {
      throw new ProtectedNavigationBlockedError(null);
    }
    const allowedOrigins = buildProtectedOriginSet(
      [targetOrigin, ...declaredOrigins],
      this.userDeclaredOrigins,
    );
    this.protectedSignInCounter += 1;
    const sessionName =
      this.protectedSignInCounter === 1
        ? "sign-in"
        : `sign-in-${this.protectedSignInCounter}`;
    this.pendingProtectedOpens++;
    try {
      const result = await this.runProtectedAction(
        sessionName,
        { action: "open", url },
        allowedOrigins,
        signal,
      );
      if (result.blocked)
        throw new ProtectedNavigationBlockedError(result.blockedOrigin ?? null);
      if (!result.ok || result.closed) {
        let closed = Boolean(result.closed);
        if (!closed) {
          const closeResult = await this.runProtectedAction(
            sessionName,
            { action: "close" },
            allowedOrigins,
            signal,
          ).catch(() => null);
          closed = Boolean(closeResult?.ok && closeResult.closed);
        }
        if (!closed) {
          this.protectedSessionOrigins.set(sessionName, allowedOrigins);
        }
        throw new Error(
          result.error === BROWSER_STATE_UNCHECKED
            ? closed
              ? "Could not check cookies and storage on the sign-in page, so the session was closed. Start sign-in again."
              : "Could not check cookies and storage on the sign-in page, and the session could not be confirmed closed. Close the session before starting again."
            : (result.error ?? "Could not open sign-in page."),
        );
      }
      this.protectedSessionOrigins.set(sessionName, allowedOrigins);
      return {
        sessionName,
        url: result.url ?? url.split(/[?#]/, 1)[0],
        allowedOrigins: [...allowedOrigins],
      };
    } finally {
      this.pendingProtectedOpens--;
    }
  }

  /**
   * Executes a single typed browser action inside the isolated browser VM,
   * enforcing the origin navigation lock before and after execution.
   */
  async executeProtectedAction(
    sessionName: string,
    action: ProtectedBrowserAction,
    signal?: AbortSignal,
    reloadSavedLogins?: (
      aliases: ReadonlySet<string>,
    ) => Promise<string | void>,
  ): Promise<ProtectedBrowserActionResult> {
    signal?.throwIfAborted();
    if (this.expiredLogins.has(sessionName))
      return this.loginExpiredResult(sessionName);
    const refreshing = this.reloading;
    await this.retireExpiredBrowser();
    // Never replay an interaction selected against the previous page.
    const expired =
      this.savedSessionNames.has(sessionName) &&
      !this.protectedSessionOrigins.has(sessionName);
    let reload = refreshing ?? this.reloading;
    if (reload || expired) {
      if (action.action !== "snapshot" || (!reload && !reloadSavedLogins))
        throw new Error(
          "Saved browser session expired. Take a fresh snapshot to reload the login.",
        );
      if (!reload && reloadSavedLogins) {
        this.reloading = reload = reloadSavedLogins(
          new Set(this.savedSessionNames),
        )
          .then((context) => {
            for (const name of this.savedSessionNames)
              if (!this.protectedSessionOrigins.has(name))
                this.savedSessionNames.delete(name);
            return context;
          })
          .finally(() => {
            this.reloading = undefined;
          });
      }
    }
    const reloadContext = reload && (await withCancellation(reload, signal));
    const allowedOrigins = this.protectedSessionOrigins.get(sessionName);
    if (!allowedOrigins?.length) {
      if (reloadContext)
        return { ok: false, session: sessionName, error: reloadContext };
      throw new Error(`Unknown protected browser session "${sessionName}".`);
    }
    const result = await this.runProtectedAction(
      sessionName,
      action,
      allowedOrigins,
      signal,
    );
    return reloadContext ? { ...result, reloadContext } : result;
  }

  watchSession(sessionName: string, watch: SavedLoginWatch) {
    this.loginWatches.set(sessionName, watch);
  }

  private loginExpiredResult(session: string): ProtectedBrowserActionResult {
    return {
      ok: false,
      session,
      loginExpired: true,
      error: LOGIN_EXPIRED_ERROR,
    };
  }

  /** Ends a saved login's session once, even if its browser cannot be closed. */
  private async expireLogin(
    sandbox: AnySandbox,
    sessionName: string,
    watch: SavedLoginWatch,
    signal?: AbortSignal,
  ) {
    if (this.expiredLogins.has(sessionName)) return;
    this.expiredLogins.add(sessionName);
    this.forgetSession(sessionName);
    const cleanup = Promise.all([
      watch.onExpired().catch(() => undefined),
      this.closeSession(sandbox, sessionName).catch(() =>
        console.warn("[browser-sessions] expired login not closed"),
      ),
    ]);
    await withCancellation(cleanup, signal);
  }

  private forgetSession(sessionName: string) {
    this.savedSessionNames.delete(sessionName);
    this.protectedSessionOrigins.delete(sessionName);
    this.loginWatches.delete(sessionName);
  }

  private async runProtectedAction(
    sessionName: string,
    action: ProtectedBrowserAction,
    allowedOrigins: readonly string[],
    signal?: AbortSignal,
  ): Promise<ProtectedBrowserActionResult> {
    if (!hasSavedLoginRuntimeIsolation() || !this.isolatedBrowser) {
      throw new Error("Protected browser runtime is not enabled.");
    }
    let normalizedAction: ProtectedBrowserAction = action;
    if (action.action === "open") {
      const validatedUrl = assertProtectedNavigationAllowed(
        action.url,
        allowedOrigins,
      );
      normalizedAction = { action: "open", url: validatedUrl };
    }
    const { session, env } = await this.prepareIsolated(signal, "action");
    signal?.throwIfAborted();
    if (this.closed || this.isolatedBrowser.currentSandbox !== session.sandbox)
      throw new Error("Protected browser session expired.");
    if (this.expiredLogins.has(sessionName))
      return this.loginExpiredResult(sessionName);
    // Only a loaded saved login is watched, never a page where the user signs in.
    const watch = this.loginWatches.get(sessionName);
    const payload = JSON.stringify({
      ...normalizedAction,
      allowedOrigins,
      ...(watch && {
        login: { url: watch.url, marker: watch.marker, cookies: watch.cookies },
      }),
    });
    const result = await session.sandbox.commands.run(
      brokerBrowserCommand(session.directory, sessionName),
      {
        ...buildSandboxCommandOptions(session.sandbox, undefined, {
          ...env,
          HACKERAI_BROWSER_BROKER_ACTION: payload,
        }),
        timeoutMs:
          (normalizedAction.action === "open" ? 90_000 : 60_000) +
          (watch ? LOGIN_RECHECK_TIMEOUT_MS : 0),
      },
    );
    if (result.exitCode !== 0) {
      throw new Error("Protected browser action failed.");
    }
    let reply: Omit<ProtectedBrowserActionResult, "session"> & {
      state?: unknown;
      signIn?: SignInRecheck;
    };
    try {
      reply = JSON.parse(result.stdout);
    } catch {
      // The parser's own message quotes the page.
      throw new Error("Protected browser action failed.");
    }
    // The state holds live cookies. It ends here, whatever the result is.
    const { state, signIn, ...parsed } = reply;
    let notice: string | undefined;
    if (watch && signIn) {
      const status = classifySignInRecheck(watch, signIn);
      if (status === "logged_out")
        await this.expireLogin(session.sandbox, sessionName, watch, signal);
      else if (status === "unknown") notice = MAYBE_SIGNED_OUT_NOTICE;
    }
    // Another action may have ended this login while this one was running.
    if (this.expiredLogins.has(sessionName))
      return this.loginExpiredResult(sessionName);
    if (parsed.ok && !parsed.closed && !this.maskSessionState(state))
      return {
        ok: false,
        session: sessionName,
        error: BROWSER_STATE_UNCHECKED,
      };
    if (parsed.ok && !parsed.blocked && !parsed.closed) {
      if (this.isolatedBrowser.currentSandbox !== session.sandbox)
        throw new Error("Protected browser session expired.");
      await this.isolatedBrowser.renewLease().catch(() => undefined);
      signal?.throwIfAborted();
      if (
        this.closed ||
        this.isolatedBrowser.currentSandbox !== session.sandbox
      )
        throw new Error("Protected browser session expired.");
      if (this.expiredLogins.has(sessionName))
        return this.loginExpiredResult(sessionName);
    }
    if (parsed.ok && parsed.closed) this.forgetSession(sessionName);
    if (parsed.blocked) {
      return {
        ok: false,
        session: sessionName,
        blocked: true,
        blockedOrigin: parsed.blockedOrigin ?? null,
        url: parsed.url,
        error:
          new ProtectedNavigationBlockedError(parsed.blockedOrigin ?? null)
            .message +
          " Go back, open an allowed page and take a fresh snapshot, or close the session.",
        ...(notice && { notice }),
      };
    }
    return { ...parsed, session: sessionName, ...(notice && { notice }) };
  }

  /**
   * Hands the values a protected session holds now to the run's redactor,
   * before the page text that may show them is returned. False when they
   * cannot all be masked: the caller must then withhold that text.
   */
  private maskSessionState(state: unknown): boolean {
    const raw = state as { cookies?: unknown; origins?: unknown } | null;
    if (
      !this.sessionValuesHandler ||
      !Array.isArray(raw?.cookies) ||
      !Array.isArray(raw.origins)
    )
      return false;
    const added = [...new Set(browserStateValues(raw))].filter(
      (value) => !this.sessionValues.has(value),
    );
    this.sessionValueChars += added.reduce(
      (sum, { length }) => sum + length,
      0,
    );
    // Deliberately final: values left out here could show up on any later page,
    // so the count is kept and the run reads no protected page again.
    if (this.sessionValueChars > MAX_SESSION_VALUE_CHARS) return false;
    for (const value of added) this.sessionValues.add(value);
    this.sessionValuesHandler(added);
    return true;
  }

  /** Query the owned daemon without launching it; each check has its own deadline. */
  private async probeHandoffBrowser(
    session: BrowserSession,
    signal?: AbortSignal,
  ) {
    const remaining = this.expiresAt - Date.now();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 3_000);
    let envIdleTimeout = "unavailable";
    let result:
      | "connected"
      | "disconnected"
      | "invalid_response"
      | "command_failed"
      | "transport_error"
      | "deadline"
      | "stopped" = "invalid_response";
    try {
      const response = await withCancellation(
        session.sandbox.commands.run(
          browserSessionCommand("status", session.directory, this.expiresAt),
          {
            ...buildSandboxCommandOptions(session.sandbox),
            timeoutMs: 2_000,
            requestTimeoutMs: 3_000,
          },
        ),
        AbortSignal.any([deadline.signal, ...(signal ? [signal] : [])]),
      );
      if (response.exitCode !== 0) result = "command_failed";
      else if (
        typeof response.stdout === "string" &&
        response.stdout.length <= 65_536
      ) {
        try {
          const parsed = JSON.parse(response.stdout);
          const ambientIdle = parsed?.hackerai_env_idle_timeout;
          if (
            typeof ambientIdle === "string" &&
            [
              "unset",
              "disabled",
              "lt_15m",
              "15m",
              "gt_15m",
              "unparsed",
            ].includes(ambientIdle)
          )
            envIdleTimeout = ambientIdle;
          const data = parsed?.data ?? parsed;
          if (parsed?.success === true && data?.connected === false)
            result = "disconnected";
          else if (
            parsed?.success === true &&
            data?.connected === true &&
            Number.isInteger(data.port) &&
            data.port > 0 &&
            data.port <= 65_535
          )
            result = "connected";
        } catch {
          // Raw daemon output and parser errors are never diagnostic fields.
        }
      }
    } catch (error) {
      let commandFailed = false;
      try {
        // The SDK throws on nonzero exits. Read only its finite own data tag,
        // without invoking getters or serializing command output/errors.
        commandFailed =
          Object.getOwnPropertyDescriptor(error, "name")?.value ===
          "CommandExitError";
      } catch {
        // Optional attribution must not change handoff control flow.
      }
      result = signal?.aborted
        ? "stopped"
        : deadline.signal.aborted
          ? "deadline"
          : commandFailed
            ? "command_failed"
            : "transport_error";
    } finally {
      clearTimeout(timer);
    }
    return {
      admission_probe_result: result,
      // Ambient command environment only; launch flags can override the daemon.
      admission_env_idle_timeout: envIdleTimeout,
      admission_owner_remaining:
        remaining <= 0
          ? "expired"
          : remaining < 60_000
            ? "lt_1m"
            : remaining < 600_000
              ? "lt_10m"
              : "gte_10m",
    };
  }

  /**
   * Touch each held browser's owned daemon so its idle timeout cannot discard
   * the user's page. Status never launches a browser and its result never
   * changes control. Waiters share one attempt bounded by its own deadline.
   */
  private async keepHandoffBrowsersAlive(
    sessions: BrowserSession[],
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (this.closed || Date.now() >= this.expiresAt) return;
    const attempts = sessions.map((session) => {
      if (
        !session.keepalive &&
        Date.now() - (session.keepaliveAt ?? -Infinity) >=
          HANDOFF_KEEPALIVE_INTERVAL_MS
      ) {
        session.keepaliveAt = Date.now();
        session.keepalive = Promise.allSettled([
          this.probeHandoffBrowser(session),
          session.isolated ? this.isolatedBrowser?.renewLease() : undefined,
        ]).then(([probe]) => {
          session.keepalive = undefined;
          if (probe.status !== "fulfilled") return;
          const result = probe.value.admission_probe_result;
          // Admission only observes the start. Sample each outcome class once
          // per held browser, even when multiple waiters share the probe.
          const scope = this.handoffScope;
          const reported =
            result === "connected"
              ? "reportedConnectedKeepalive"
              : "reportedFailedKeepalive";
          if (!scope || session[reported]) return;
          session[reported] = true;
          try {
            phLogger.info("browser_handoff_keepalive_diagnostics", {
              diagnostic_version: 1,
              browser_session_id: diagnosticId(
                session.sessionId,
                scope.serviceKey,
              ),
              trigger_run_id: diagnosticId(scope.runId, scope.serviceKey),
              keepalive_result: result,
            });
          } catch {
            // A missing observation must never interrupt a handoff.
          }
        });
      }
      return session.keepalive;
    });
    await withCancellation(Promise.all(attempts), signal);
  }

  /** Cap optional telemetry independently of required availability checks. */
  private reportHandoffAdmission(
    session: BrowserSession,
    observation: Awaited<ReturnType<BrowserSessions["probeHandoffBrowser"]>>,
    accepted: boolean,
    beforeWait: boolean,
    requestAnotherTakeover: boolean,
  ): void {
    const scope = this.handoffScope;
    if (!scope || this.admissionProbeCount >= 2) return;
    const attempt = ++this.admissionProbeCount;
    try {
      phLogger.info("browser_handoff_admission_diagnostics", {
        diagnostic_version: beforeWait ? 4 : 3,
        ...observation,
        admission_probe_attempt: attempt,
        admission_request_accepted: accepted,
        admission_observation_phase: beforeWait
          ? "before_wait_request"
          : "after_accepted_wait_request",
        admission_state_before: "agent",
        admission_request_another: requestAnotherTakeover,
        browser_session_id: diagnosticId(session.sessionId, scope.serviceKey),
        trigger_run_id: diagnosticId(scope.runId, scope.serviceKey),
        agent_id: diagnosticId(scope.agentId, scope.serviceKey),
      });
    } catch {
      // Optional delivery cannot change admission or control ownership.
    }
  }

  /** Park a requested handoff without occupying a foreground wait process. */
  async waitForHumanHandoff(
    signal?: AbortSignal,
    requestAnotherTakeover = false,
  ): Promise<void> {
    signal?.throwIfAborted();
    const scope = this.handoffScope;
    if (!scope || this.closed)
      throw new Error("Browser handoff is unavailable for this run.");
    if (this.isolatedSession || this.retirement)
      await this.retireExpiredBrowser();
    const sessions = [...this.sessions.values()].filter((s) => s.registered);
    const states = await withCancellation(
      Promise.all(
        sessions.map(async (session) => ({
          session,
          state: await this.observeRead("state", () =>
            getConvexClient(signal).query(api.browserHandoffs.getForBackend, {
              serviceKey: scope.serviceKey,
              userId: scope.userId,
              sessionId: session.sessionId,
            }),
          ),
        })),
      ),
      signal,
    );
    signal?.throwIfAborted();
    const current = states.find(({ state }) => state?.runActive);
    if (!current?.state)
      throw new Error(
        "Open a browser in this Cloud Agent run before requesting handoff.",
      );
    // Older backends omit the receipt flag. Preserve their admission contract
    // during deploy skew; only explicit repeat requests are certainly new then.
    // A completed takeover remains fulfilled even after its browser closes.
    const needsBrowser =
      current.state.state === "agent" &&
      (requestAnotherTakeover || current.state.hasCompletedTakeover === false);
    const readiness = needsBrowser
      ? await this.probeHandoffBrowser(current.session, signal)
      : undefined;
    signal?.throwIfAborted();
    if (this.closed || Date.now() >= this.expiresAt)
      throw new Error("Browser session ownership has ended.");
    if (readiness && readiness.admission_probe_result !== "connected") {
      this.reportHandoffAdmission(
        current.session,
        readiness,
        false,
        true,
        requestAnotherTakeover,
      );
      throw new Error(
        readiness.admission_probe_result === "deadline" ||
          readiness.admission_probe_result === "transport_error"
          ? "Browser availability could not be confirmed. Inspect the owned Cloud browser and retry. No handoff was requested."
          : "Open the required page in the owned Cloud browser before requesting human input. No handoff was requested.",
      );
    }
    const accepted = await withCancellation(
      getConvexClient().mutation(api.browserHandoffs.requestWaitForBackend, {
        serviceKey: scope.serviceKey,
        userId: scope.userId,
        sessionId: current.session.sessionId,
        expectedUpdatedAt: current.state.updatedAt,
        ...(requestAnotherTakeover ? { requestAnotherTakeover: true } : {}),
      }),
      signal,
    );
    signal?.throwIfAborted();
    if (!accepted)
      throw new Error(
        "Browser ownership changed. Read the handoff context and inspect the current browser before deciding what to do next.",
      );
    // The readiness check cannot authorize control: the unchanged CAS above
    // rejects ownership changes while it ran. Keep legacy/fulfilled observations
    // after admission, and never mislabel a pre-wait measurement as post-wait.
    const observation =
      readiness ??
      (current.state.state === "agent" && this.admissionProbeCount < 2
        ? await this.probeHandoffBrowser(current.session, signal)
        : undefined);
    signal?.throwIfAborted();
    if (observation) {
      this.reportHandoffAdmission(
        current.session,
        observation,
        true,
        readiness !== undefined,
        requestAnotherTakeover,
      );
    }
    // Uses the same cancellation, ownership and recovery gate as every other
    // tool. Resume only admits work after the private note and browser gate
    // have been committed; no foreground sandbox timer needs to finish.
    await this.waitForAgentControl(signal);
  }

  /** Receives every value a protected session holds, for the run's redactor. */
  setSessionValuesHandler(handler: (values: string[]) => void) {
    this.sessionValuesHandler = handler;
  }

  /** Set by the Trigger worker when saved logins are enabled for the run. */
  setLoginSaveHandler(handler: LoginSaveHandler) {
    this.loginSaveHandler = handler;
  }

  /**
   * Run a pending "Save this login" before admitting the next action. One at
   * a time; each requested session runs its own save before returning.
   */
  private async runPendingLoginSaves(
    sessions: BrowserSession[],
  ): Promise<{ ran: boolean; retryable: boolean }> {
    const handler = this.loginSaveHandler;
    if (!handler || !sessions.length) return { ran: false, retryable: false };
    let ran = false;
    let retryable = false;
    for (const session of sessions) {
      while (this.loginSave && this.loginSave.sessionId !== session.sessionId) {
        await this.loginSave.promise;
      }
      if (!this.loginSave) {
        const entry = {
          sessionId: session.sessionId,
          promise: handler(session.sessionId, (name) =>
            this.exportSessionState(session, name),
          )
            .then((outcome) => outcome !== "retryable")
            .finally(() => {
              if (this.loginSave === entry) this.loginSave = undefined;
            }),
        };
        this.loginSave = entry;
      }
      const settled = await this.loginSave.promise;
      ran = true;
      if (!settled) retryable = true;
    }
    return { ran, retryable };
  }

  /** The live session's state, decrypted in worker memory only. */
  private async exportSessionState(
    session: BrowserSession,
    sessionName: string,
  ): Promise<unknown> {
    // When runtime isolation is active, a login can be saved only from a
    // session that lived exclusively inside the dedicated browser sandbox.
    if (hasSavedLoginRuntimeIsolation() && !session.isolated) {
      throw new SavedLoginStateError("unavailable");
    }
    let stdout: string;
    try {
      const result = await session.sandbox.commands.run(
        savedLoginCommand("save-login", session.directory, sessionName),
        { ...buildSandboxCommandOptions(session.sandbox), timeoutMs: 30_000 },
      );
      if (result.exitCode !== 0) throw result;
      stdout = result.stdout;
    } catch (error) {
      // Exit 3: no live browser for that session. Never read command output.
      const exitCode = commandExitCode(error);
      throw new SavedLoginStateError(
        exitCode === 3 ? "unavailable" : "failed",
        exitCode,
      );
    }
    return openAgentBrowserState(
      Buffer.from(stdout.trim(), "base64"),
      session.isolated ? this.protectedEncryptionKey : this.encryptionKey,
    );
  }

  /** The environment for saved-login operations: isolated VM when isolation is active. */
  private async savedLoginEnv(sandbox: AnySandbox) {
    if (hasSavedLoginRuntimeIsolation()) {
      if (!this.isolatedBrowser) throw new SavedLoginStateError("unavailable");
      return this.prepareIsolated();
    }
    const { PATH: _gatePath, ...env } = await this.prepare(sandbox, "internal");
    const session = isE2BSandbox(sandbox)
      ? this.sessions.get(sandbox.sandboxId)
      : undefined;
    if (!session || !env.AGENT_BROWSER_SOCKET_DIR)
      throw new SavedLoginStateError("unavailable");
    return {
      session,
      env: {
        AGENT_BROWSER_IDLE_TIMEOUT_MS: String(AGENT_BROWSER_IDLE_TIMEOUT_MS),
        ...env,
      },
    };
  }

  /** Load a saved state into its own session; the file lives only for the call. */
  async loadSessionState(
    sandbox: AnySandbox,
    sessionName: string,
    state: object,
    origins?: readonly string[],
  ): Promise<void> {
    const allowedOrigins = hasSavedLoginRuntimeIsolation()
      ? buildProtectedOriginSet(origins ?? [], this.userDeclaredOrigins)
      : undefined;
    if (allowedOrigins && !allowedOrigins.length)
      throw new SavedLoginStateError("unavailable");
    if (allowedOrigins) this.pendingProtectedOpens++;
    try {
      const { session, env } = await this.savedLoginEnv(sandbox);
      const key = session.isolated
        ? this.protectedEncryptionKey
        : this.encryptionKey;
      const result = await session.sandbox.commands.run(
        savedLoginCommand("load-login", session.directory, sessionName),
        {
          ...buildSandboxCommandOptions(session.sandbox, undefined, {
            ...env,
            ...(allowedOrigins && {
              HACKERAI_BROWSER_ALLOWED_ORIGINS: JSON.stringify(allowedOrigins),
            }),
            HACKERAI_SAVED_LOGIN_STATE: sealAgentBrowserState(
              state as BrowserState,
              key,
            ).toString("base64"),
          }),
          timeoutMs: 90_000,
        },
      );
      if (result.exitCode !== 0) throw result;
      if (allowedOrigins) {
        this.expiredLogins.delete(sessionName);
        this.savedSessionNames.add(sessionName);
        this.protectedSessionOrigins.set(sessionName, allowedOrigins);
      }
    } catch (error) {
      if (
        error instanceof SavedLoginStateError ||
        error instanceof CloudNetworkOfflineError
      )
        throw error;
      throw new SavedLoginStateError("failed", commandExitCode(error));
    } finally {
      if (allowedOrigins) this.pendingProtectedOpens--;
    }
  }

  async checkSession(
    sandbox: AnySandbox,
    sessionName: string,
    url: string,
    marker?: string,
    cookies?: string[],
  ): Promise<SavedLoginCheckResult> {
    const blocked = { url: null, marker: false, blocked: true };
    try {
      const { session, env } = await this.savedLoginEnv(sandbox);
      const origins = session.isolated
        ? this.protectedSessionOrigins.get(sessionName)
        : undefined;
      if (session.isolated && !origins?.length) return blocked;
      const result = await session.sandbox.commands.run(
        savedLoginCommand("check-login", session.directory, sessionName, {
          url: origins ? assertProtectedNavigationAllowed(url, origins) : url,
          marker,
          cookies,
        }),
        {
          ...buildSandboxCommandOptions(session.sandbox, undefined, {
            ...env,
            ...(origins && {
              HACKERAI_BROWSER_ALLOWED_ORIGINS: JSON.stringify(origins),
            }),
          }),
          timeoutMs: 60_000,
        },
      );
      const parsed = JSON.parse(result.stdout);
      if (
        origins &&
        (parsed?.blocked === true ||
          (typeof parsed?.url === "string" &&
            !isProtectedUrlAllowed(parsed.url, origins)))
      )
        return blocked;
      return {
        url: typeof parsed?.url === "string" ? parsed.url : null,
        marker: typeof parsed?.marker === "boolean" ? parsed.marker : null,
        ...(typeof parsed?.status === "number" && { status: parsed.status }),
      };
    } catch (error) {
      if (error instanceof ProtectedNavigationBlockedError) return blocked;
      return { url: null, marker: null };
    }
  }

  async closeSession(sandbox: AnySandbox, sessionName: string): Promise<void> {
    const { session, env } = await this.savedLoginEnv(sandbox);
    const result = await session.sandbox.commands.run(
      savedLoginCommand("close-login", session.directory, sessionName),
      {
        ...buildSandboxCommandOptions(session.sandbox, undefined, env),
        timeoutMs: 20_000,
      },
    );
    if (result.exitCode !== 0)
      throw new SavedLoginStateError("failed", result.exitCode);
    this.forgetSession(sessionName);
  }

  /** Opening the isolated page does not itself admit a human takeover. */
  private async requestProtectedHandoff(signal?: AbortSignal) {
    const scope = this.handoffScope;
    const session = this.isolatedSession;
    if (!scope || !session?.registered)
      throw new Error("Protected browser handoff is unavailable.");
    const args = {
      serviceKey: scope.serviceKey,
      userId: scope.userId,
      sessionId: session.sessionId,
    };
    const before = await this.readViewer(scope, args.sessionId, signal);
    if (!before?.runActive)
      throw new Error("Protected browser handoff ownership has ended.");
    const accepted = await withCancellation(
      getConvexClient(signal).mutation(
        api.browserHandoffs.requestWaitForBackend,
        {
          ...args,
          expectedUpdatedAt: before.updatedAt,
          // A previous takeover on this viewer cannot fulfill a fresh sign-in.
          requestAnotherTakeover: true,
        },
      ),
      signal,
    );
    if (accepted) return;
    const latest = await this.readViewer(scope, args.sessionId, signal);
    const completed =
      before.hasCompletedTakeover === false && latest?.hasCompletedTakeover;
    if (
      !latest?.runActive ||
      latest.state === "closed" ||
      (latest.state === "agent" && !completed)
    )
      throw new Error("Protected browser handoff was not accepted.");
  }

  /** Return the viewer first so the failed save stays visible on a live session. */
  private async releaseFailedTransition(
    previous: BrowserSession,
    signal?: AbortSignal,
  ) {
    const browser = this.isolatedBrowser;
    const unused = browser?.currentSandbox;
    if (
      !unused ||
      !browser ||
      this.protectedSessionOrigins.size ||
      this.pendingProtectedOpens
    )
      return;
    if (
      this.viewer?.isolated &&
      !previous.isolated &&
      isE2BSandbox(previous.sandbox)
    ) {
      await this.ensureViewer(previous, previous.sandbox.sandboxId, signal);
    }
    if (
      this.viewer?.isolated ||
      this.protectedSessionOrigins.size ||
      this.pendingProtectedOpens ||
      browser.currentSandbox !== unused
    )
      return;
    this.sessions.delete(unused.sandboxId);
    this.isolatedSession = undefined;
    await browser.releaseUnused(unused);
  }

  private async transitionToSignIn(
    session: BrowserSession,
    requestedAt: number | undefined,
    signal?: AbortSignal,
  ) {
    const scope = this.handoffScope!;
    const originalId = session.sessionId;
    const identity = { serviceKey: scope.serviceKey, userId: scope.userId };
    const wasActive = this.isolatedBrowser?.active;
    let reason: string | undefined;
    const checkOwnership = (error: unknown) => {
      signal?.throwIfAborted();
      if (this.closed || this.abandoned || Date.now() >= this.expiresAt)
        throw error;
    };

    try {
      const request = await withCancellation(
        getConvexClient(signal).mutation(
          api.browserHandoffs.takeProtectedSignInForWorker,
          { ...identity, sessionId: originalId },
        ),
        signal,
      );
      if (!request) return null;
      requestedAt = request.requested_at;
      await this.startProtectedSignIn(
        request.target_url,
        request.origins,
        signal,
      );
    } catch (error) {
      checkOwnership(error);
      reason =
        error instanceof ProtectedNavigationBlockedError
          ? "The navigation policy blocked the sign-in page."
          : error instanceof CloudNetworkOfflineError
            ? error.message
            : "The protected browser could not open the sign-in page.";
      if (!wasActive) await this.releaseFailedTransition(session, signal);
    }

    // Retry only the outcome. Never repeat the browser side effect when a
    // response is lost, even if the backend is down for multiple steps.
    if (requestedAt !== undefined) {
      const outcome = {
        sessionId: this.viewer?.sessionId ?? originalId,
        requestedAt,
      };
      try {
        await this.publishSignInOutcome(outcome, !!reason, signal);
      } catch (error) {
        checkOwnership(error);
        reason ??= "Could not confirm the sign-in request.";
        this.unreportedSignInFailure = outcome;
        await this.retrySignInFailure(signal);
      }
    }
    if (reason) {
      this.transitionNotice = {
        id: `sign-in-${originalId}-${requestedAt}`,
        text:
          "Browser status: Login not saved. " +
          reason +
          " Tell the user they can retry the save. No takeover occurred.",
        createdAt: Date.now(),
        isStatus: true,
      };
      return false;
    }
    this.transitionNotice = undefined;
    await this.requestProtectedHandoff(signal);
    return true;
  }

  private publishSignInOutcome(
    outcome: { sessionId: string; requestedAt: number },
    failed: boolean,
    signal?: AbortSignal,
  ) {
    const { serviceKey, userId } = this.handoffScope!;
    return withCancellation(
      getConvexClient(signal).mutation(
        api.browserHandoffs.finishProtectedSignInForWorker,
        { serviceKey, userId, ...outcome, failed },
      ),
      signal,
    );
  }

  private async retrySignInFailure(signal?: AbortSignal) {
    const pending = this.unreportedSignInFailure;
    if (!pending) return;
    try {
      await this.publishSignInOutcome(pending, true, signal);
      if (this.unreportedSignInFailure === pending)
        this.unreportedSignInFailure = undefined;
    } catch {
      signal?.throwIfAborted();
      // Leave the timestamped receipt for the next control boundary.
    }
  }

  /** Hold the owning Agent at model, tool and normal-completion boundaries. */
  async waitForAgentControl(signal?: AbortSignal): Promise<boolean> {
    let waited = false;
    if (this.unreportedSignInFailure && !this.closed && !this.abandoned) {
      signal?.throwIfAborted();
      await this.retrySignInFailure(signal);
    }
    let retryableSaveAttempts = 0;
    const settledSaves = new Set<string>();
    while (true) {
      signal?.throwIfAborted();
      if (this.closed) throw new Error("Browser session ownership has ended.");
      if (this.abandoned) this.stopForAbandonment(signal);
      if (!this.handoffScope) return waited;
      if (this.isolatedSession || this.retirement)
        await this.retireExpiredBrowser();
      if (this.transition) {
        if (await withCancellation(this.transition, signal)) waited = true;
        continue;
      }
      const scope = this.handoffScope;
      const sessions = [...this.sessions.values()].filter((s) => s.registered);
      if (!sessions.length) return waited;
      const polledViewerId = this.viewer?.sessionId;
      if (Date.now() >= this.expiresAt)
        throw new Error("Browser session ownership has ended.");
      const states = await withCancellation(
        Promise.all(
          sessions.map((session) =>
            this.observeRead("state", () =>
              getConvexClient(signal).query(api.browserHandoffs.getForBackend, {
                serviceKey: scope.serviceKey,
                userId: scope.userId,
                sessionId: session.sessionId,
              }),
            ),
          ),
        ).catch(rethrowBrowserHandoffReadError),
        signal,
      );
      signal?.throwIfAborted();
      // Replaced sandboxes remain in our map for cleanup. Only the latest
      // registered owner can authorize work; stale rows must not block it.
      const current = sessions.flatMap((session, index) => {
        const state = states[index];
        return state?.runActive ? [{ session, state }] : [];
      });
      if (states.length > 0 && current.length === 0) {
        // Our own committed close also ends ownership. A concurrent waiter or a
        // lost response must not report it as generic ownership loss.
        if (this.onHandoffAbandoned && this.abandonCandidate) {
          const receipt = await withCancellation(
            this.requestAbandonment(this.abandonCandidate),
            signal,
          );
          signal?.throwIfAborted();
          if (receipt === "abandoned") this.stopForAbandonment(signal);
          if (receipt === "unknown") {
            // The close may have committed. Stay parked until we can classify it.
            await abortableDelay(ABANDON_RECHECK_MS, signal);
            continue;
          }
        }
        // A transfer can retire the polled row before its registration
        // response arrives. Poll the new viewer before declaring ownership lost.
        if (this.viewerRegistration)
          await withCancellation(this.viewerRegistration, signal);
        if (this.viewer?.sessionId !== polledViewerId) continue;
        // Fail closed before any action, but let the owning worker settle its
        // already-produced output/usage as cancellation instead of provider error.
        this.onOwnershipLost?.();
        signal?.throwIfAborted();
        throw new Error("Browser session ownership has ended.");
      }
      const pending =
        hasSavedLoginRuntimeIsolation() &&
        current.find(
          ({ session, state }) =>
            state.state === "agent" &&
            state.protectedSignInPending &&
            this.transitionNotice?.id !==
              `sign-in-${session.sessionId}-${state.protectedSignInRequestedAt}`,
        );
      if (pending) {
        this.transition ??= this.transitionToSignIn(
          pending.session,
          pending.state.protectedSignInRequestedAt,
          signal,
        ).finally(() => {
          this.transition = undefined;
        });
        const outcome = await withCancellation(this.transition, signal);
        if (outcome !== null) {
          if (outcome) waited = true;
          // Even a failed open may have replaced the viewer. Recheck control.
          continue;
        }
      }
      const pendingSaves = current.flatMap(({ session, state }) => {
        if (state.state !== "agent" || !state.loginSavePending) return [];
        const key = `${session.sessionId}:${state.loginSaveRequestedAt ?? "legacy"}`;
        return settledSaves.has(key) ? [] : [{ session, key }];
      });
      if (pendingSaves.length) {
        const { ran, retryable } = await withCancellation(
          this.runPendingLoginSaves(pendingSaves.map(({ session }) => session)),
          signal,
        );
        if (ran) {
          if (retryable && retryableSaveAttempts + 1 < 3) {
            retryableSaveAttempts += 1;
            await abortableDelay(1000, signal);
            continue;
          }
          retryableSaveAttempts = 0;
          for (const { key } of pendingSaves) {
            settledSaves.add(key);
          }
          // Re-read ownership after the save settles or exhausts retries so a
          // takeover that started during the save or a newly pending
          // replacement browser is never bypassed by the pre-save snapshot.
          continue;
        }
      }
      if (current.every(({ state }) => state.state === "agent")) return waited;
      // A non-agent state means a new handoff is underway; allow future saves
      // on these sessions once handoff finishes.
      settledSaves.clear();
      // Expired grants become recovery, which still requires an explicit resume.
      waited = true;
      // Older backends omit the deadline and keep holding the run. Each poll
      // compares the backend's deadline only; the close rechecks it atomically.
      const due =
        this.onHandoffAbandoned && Date.now() >= this.abandonNotBefore
          ? current.find(
              ({ state }) =>
                state.abandonAfter !== undefined &&
                state.abandonAfter <= Date.now(),
            )
          : undefined;
      if (due) {
        const result = await withCancellation(
          this.requestAbandonment(due.session),
          signal,
        );
        signal?.throwIfAborted();
        if (result === "abandoned") this.stopForAbandonment(signal);
        // A controller that committed first keeps its semantics; poll again.
        continue;
      }
      await this.keepHandoffBrowsersAlive(
        current.flatMap(({ session, state }) =>
          HANDOFF_KEEPALIVE_STATES.has(state.state) &&
          isE2BSandbox(session.sandbox)
            ? [session]
            : [],
        ),
        signal,
      );
      await abortableDelay(1000, signal);
    }
  }

  guardTools(tools: ToolSet, signal?: AbortSignal): ToolSet {
    return Object.fromEntries(
      Object.entries(tools).map(([name, definition]) => {
        const execute = definition.execute;
        if (!execute) return [name, definition];
        return [
          name,
          {
            ...definition,
            execute: async (...args: Parameters<typeof execute>) => {
              const signals = [signal, args[1].abortSignal].filter(
                (s): s is AbortSignal => !!s,
              );
              const waited = await this.waitForAgentControl(
                signals.length ? AbortSignal.any(signals) : undefined,
              );
              if (waited)
                return {
                  error:
                    "Human browser takeover completed. This queued action was not executed. Read the user's handoff context and take a fresh browser snapshot before deciding the next action.",
                };
              return await execute(...args);
            },
          },
        ];
      }),
    ) as ToolSet;
  }

  async getExitNotes(signal?: AbortSignal): Promise<BrowserExitNote[]> {
    if (!this.handoffScope || this.closed) return [];
    const scope = this.handoffScope;
    // Preview registration is optional, but saved notes are user instructions.
    // A failed read must not silently let the Agent act without those updates.
    const notes = await Promise.all(
      [...this.viewerIds].map((sessionId) =>
        this.observeRead("notes", () =>
          getConvexClient(signal).query(
            api.browserHandoffs.getExitNotesForBackend,
            {
              serviceKey: scope.serviceKey,
              userId: scope.userId,
              sessionId,
            },
          ),
        ),
      ),
    ).catch(rethrowBrowserHandoffReadError);
    return this.transitionNotice
      ? [...notes.flat(), this.transitionNotice]
      : notes.flat();
  }

  /** End ownership once, preventing any subsequent browser preparation. */
  cleanup(): Promise<void> {
    this.closed = true;
    if (!this.cleanupPromise) this.reportReadSummary();
    this.cleanupPromise ??= this.cleanupAll();
    return this.cleanupPromise;
  }

  /** Drain in-flight setup before erasing active and failed directories. */
  private async cleanupAll(): Promise<void> {
    await this.viewerRegistration;
    const results = await Promise.allSettled(
      [...this.sessions.values(), ...this.failedSessions].map(
        async (session) => {
          const { sandbox } = session;
          await session.ready.catch(() => undefined);
          const cleanupRequestedAt = Date.now();
          let cleanupResult: "succeeded" | "failed" = "failed";
          let rootRemoval: "observed" | "unknown" = "unknown";
          try {
            const result = await sandbox.commands.run(
              browserSessionCommand(
                "cleanup",
                session.directory,
                this.expiresAt,
              ),
              { ...buildSandboxCommandOptions(sandbox), timeoutMs: 20_000 },
            );
            if (result.exitCode !== 0)
              throw new Error("Browser cleanup failed.");
            cleanupResult = "succeeded";
            rootRemoval = observedRootRemoval(result);
          } finally {
            const cleanupSettledAt = Date.now();
            if (session.registered && this.handoffScope) {
              const scope = this.handoffScope;
              const closeRequestedAt = Date.now();
              let closeRequest: "acknowledged" | "rejected" = "rejected";
              try {
                await getConvexClient()
                  .mutation(api.browserHandoffs.closeForBackend, {
                    serviceKey: scope.serviceKey,
                    sessionId: session.sessionId,
                  })
                  .then(
                    () => {
                      closeRequest = "acknowledged";
                    },
                    () => {
                      console.warn(
                        "[browser-sessions] viewer revocation unavailable",
                      );
                    },
                  );
              } finally {
                reportOwnerCleanup(session, scope, {
                  cleanup_requested_at: cleanupRequestedAt,
                  cleanup_settled_at: cleanupSettledAt,
                  cleanup_result: cleanupResult,
                  owner_root_removal: rootRemoval,
                  close_requested_at: closeRequestedAt,
                  close_settled_at: Date.now(),
                  close_request: closeRequest,
                });
              }
            }
          }
        },
      ),
    );
    // Do not log command bodies, SDK errors, paths, or the encryption key.
    if (results.some((result) => result.status === "rejected")) {
      console.warn("[browser-sessions] cleanup incomplete");
    }
    this.sessions.clear();
    this.viewerIds.clear();
    this.savedSessionNames.clear();
    this.loginWatches.clear();
    this.transitionNotice = undefined;
    this.viewer = undefined;
    this.failedSessions.clear();
    this.protectedSessionOrigins.clear();
    this.isolatedSession = undefined;
    await this.isolatedBrowser?.kill();
  }
}
