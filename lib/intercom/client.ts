import { isAbuseReportingPath } from "@/lib/abuse/privacy";
import type { IntercomMessengerIdentity } from "@/lib/intercom/messenger";

type IntercomFunction = ((command: string, ...args: unknown[]) => void) & {
  loaderQueue?: unknown;
  q?: unknown[];
};

type IntercomWindow = Window & {
  Intercom?: IntercomFunction;
};

const INTERCOM_LOADER_SCRIPT_ID = "_intercom_npm_loader";
export const INTERCOM_IDENTITY_TIMEOUT_MS = 5_000;
export const INTERCOM_READY_TIMEOUT_MS = 4_000;
const INTERCOM_READY_POLL_MS = 50;

let activeUserId: string | null = null;
let hasInitializedMessenger = false;
let sessionGeneration = 0;
let activeOpenAttemptId = 0;
const pendingCancellers = new Set<() => void>();

function isValidIntercomIdentity(
  value: unknown,
): value is IntercomMessengerIdentity {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.appId === "string" &&
    candidate.appId.length > 0 &&
    typeof candidate.apiBase === "string" &&
    candidate.apiBase.length > 0 &&
    typeof candidate.userId === "string" &&
    candidate.userId.length > 0 &&
    typeof candidate.userJwt === "string" &&
    candidate.userJwt.length > 0
  );
}

/**
 * `@intercom/messenger-js-sdk` installs a placeholder `queueHolder` function
 * (`loaderQueue` + `q`) before the external widget script loads.
 */
function isPlaceholderIntercomQueue(fn: IntercomFunction | undefined): boolean {
  return (
    typeof fn === "function" &&
    typeof fn.loaderQueue === "function" &&
    Array.isArray(fn.q)
  );
}

function isLoadedIntercomRuntime(): boolean {
  const intercom = (window as IntercomWindow).Intercom;
  return (
    typeof intercom === "function" && !isPlaceholderIntercomQueue(intercom)
  );
}

function cleanupUnloadedIntercomLoader(): void {
  activeUserId = null;
  hasInitializedMessenger = false;
  if (typeof document !== "undefined") {
    document.getElementById(INTERCOM_LOADER_SCRIPT_ID)?.remove();
  }
  if (typeof window !== "undefined") {
    const win = window as IntercomWindow;
    if (isPlaceholderIntercomQueue(win.Intercom)) {
      delete win.Intercom;
    }
  }
}

async function fetchIntercomIdentity(
  timeoutMs: number,
): Promise<IntercomMessengerIdentity | null> {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let onAbortCancel: (() => void) | undefined;

  const cancel = () => {
    controller.abort();
    onAbortCancel?.();
  };
  pendingCancellers.add(cancel);

  try {
    const abortPromise = new Promise<never>((_, reject) => {
      onAbortCancel = () =>
        reject(new Error("Intercom identity request aborted"));
      timeoutId = setTimeout(() => {
        controller.abort();
        reject(new Error("Intercom identity request timed out"));
      }, timeoutMs);
    });

    const response = await Promise.race([
      fetch("/api/intercom/identity", {
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
      }),
      abortPromise,
    ]);
    if (!response.ok) return null;

    const payload = (await Promise.race([response.json(), abortPromise])) as {
      identity?: unknown;
    };
    return isValidIntercomIdentity(payload?.identity) ? payload.identity : null;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    pendingCancellers.delete(cancel);
  }
}

/**
 * Waits for the external Intercom widget to actually load (or signal `onShow`)
 * rather than treating the SDK's offline command queue as success.
 */
function waitForIntercomReadiness(
  registerOnShow: (callback: () => void) => void,
  timeoutMs: number,
): Promise<boolean> {
  if (isLoadedIntercomRuntime()) {
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const script =
      typeof document !== "undefined"
        ? document.getElementById(INTERCOM_LOADER_SCRIPT_ID)
        : null;

    const cancel = () => settle(false);

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearInterval(pollTimer);
      script?.removeEventListener("error", onScriptError);
      script?.removeEventListener("load", onScriptLoad);
      pendingCancellers.delete(cancel);
    };

    const settle = (ready: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ready);
    };

    const onScriptError = () => settle(false);
    const onScriptLoad = () => {
      if (isLoadedIntercomRuntime()) {
        settle(true);
      }
    };

    const timeoutTimer = setTimeout(() => settle(false), timeoutMs);
    const pollTimer = setInterval(() => {
      if (isLoadedIntercomRuntime()) {
        settle(true);
      }
    }, INTERCOM_READY_POLL_MS);

    pendingCancellers.add(cancel);
    script?.addEventListener("error", onScriptError, { once: true });
    script?.addEventListener("load", onScriptLoad, { once: true });

    try {
      registerOnShow(() => settle(true));
    } catch {
      // Fall back to runtime/script readiness detection.
    }
  });
}

export type OpenIntercomSupportMessageResult =
  "opened" | "cancelled" | "failed";

/**
 * Lazily fetches a signed Messenger identity, loads `@intercom/messenger-js-sdk`
 * on demand, boots or updates the user's hidden session, opens a support draft,
 * and confirms the external widget actually became ready within a bounded window.
 * Returns `"cancelled"` when a session change or shutdown supersedes the attempt,
 * or `"failed"` when Messenger is unavailable or blocked so callers can fall back.
 */
export async function openIntercomSupportMessage(
  message: string,
  {
    timeoutMs = INTERCOM_READY_TIMEOUT_MS,
    identityTimeoutMs = INTERCOM_IDENTITY_TIMEOUT_MS,
  }: { timeoutMs?: number; identityTimeoutMs?: number } = {},
): Promise<OpenIntercomSupportMessageResult> {
  if (typeof window === "undefined") return "failed";
  if (isAbuseReportingPath(window.location.pathname)) return "failed";

  const generation = sessionGeneration;
  const attemptId = ++activeOpenAttemptId;
  const isCurrentAttempt = () =>
    generation === sessionGeneration && attemptId === activeOpenAttemptId;

  try {
    const identity = await fetchIntercomIdentity(identityTimeoutMs);
    if (!isCurrentAttempt()) return "cancelled";
    if (!identity) return "failed";

    const intercom = await import("@intercom/messenger-js-sdk");
    if (!isCurrentAttempt() || isAbuseReportingPath(window.location.pathname)) {
      return "cancelled";
    }

    const settings = {
      app_id: identity.appId,
      api_base: identity.apiBase,
      intercom_user_jwt: identity.userJwt,
      hide_default_launcher: true,
      hide_notifications: true,
    };

    if (!hasInitializedMessenger) {
      intercom.default(settings);
      hasInitializedMessenger = true;
    } else if (!activeUserId) {
      intercom.boot(settings);
    } else if (activeUserId === identity.userId) {
      intercom.update(settings);
    } else {
      intercom.shutdown();
      intercom.boot(settings);
    }

    activeUserId = identity.userId;
    const readiness = waitForIntercomReadiness(
      (callback) => intercom.onShow(callback),
      timeoutMs,
    );
    intercom.showNewMessage(message);

    const ready = await readiness;
    if (!isCurrentAttempt()) {
      return "cancelled";
    }
    if (!ready) {
      cleanupUnloadedIntercomLoader();
      return "failed";
    }

    return "opened";
  } catch {
    if (!isCurrentAttempt()) {
      return "cancelled";
    }
    if (!isLoadedIntercomRuntime()) {
      cleanupUnloadedIntercomLoader();
    }
    return "failed";
  }
}

/** Expires one Messenger cookie for a specific host or parent domain. */
function expireCookie(name: string, domain?: string) {
  const domainAttribute = domain ? `; domain=${domain}` : "";
  const secureAttribute =
    window.location.protocol === "https:" ? "; Secure" : "";

  document.cookie = `${name}=; Max-Age=0; path=/${domainAttribute}; SameSite=Lax${secureAttribute}`;
}

/** Clears Messenger state so another person on a shared browser cannot inherit it. */
export function shutdownIntercomSession() {
  sessionGeneration += 1;
  activeUserId = null;
  for (const cancel of Array.from(pendingCancellers)) {
    cancel();
  }
  if (typeof window === "undefined") return;

  const win = window as IntercomWindow;
  if (isPlaceholderIntercomQueue(win.Intercom)) {
    cleanupUnloadedIntercomLoader();
  } else {
    try {
      win.Intercom?.("shutdown");
    } catch {
      // Cookie cleanup below is the fallback when the widget is unavailable.
    }
  }

  const intercomCookies = document.cookie
    .split(";")
    .map((cookie) => cookie.trim().split("=", 1)[0])
    .filter((name) => name.startsWith("intercom-"));

  if (intercomCookies.length === 0) return;

  const hostnameParts = window.location.hostname.split(".");
  const candidateDomains = new Set<string>();
  for (let index = 0; index < hostnameParts.length - 1; index += 1) {
    const domain = hostnameParts.slice(index).join(".");
    candidateDomains.add(domain);
    candidateDomains.add(`.${domain}`);
  }

  for (const name of intercomCookies) {
    expireCookie(name);
    for (const domain of candidateDomains) {
      expireCookie(name, domain);
    }
  }
}
