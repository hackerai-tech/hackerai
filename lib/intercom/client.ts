import { isAbuseReportingPath } from "@/lib/abuse/privacy";
import type { IntercomMessengerIdentity } from "@/lib/intercom/messenger";

type IntercomWindow = Window & {
  Intercom?: (command: string, ...args: unknown[]) => void;
};

let activeUserId: string | null = null;
let hasInitializedMessenger = false;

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
 * Lazily fetches a signed Messenger identity, loads `@intercom/messenger-js-sdk`
 * on demand, boots or updates the user's hidden session, and opens a support draft.
 * Returns `false` when Messenger is unavailable so callers can fall back cleanly.
 */
export async function openIntercomSupportMessage(
  message: string,
): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (isAbuseReportingPath(window.location.pathname)) return false;

  try {
    const response = await fetch("/api/intercom/identity", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) return false;

    const payload = (await response.json()) as { identity?: unknown };
    if (!isValidIntercomIdentity(payload?.identity)) return false;

    const identity = payload.identity;
    const intercom = await import("@intercom/messenger-js-sdk");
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
    intercom.showNewMessage(message);
    return true;
  } catch {
    return false;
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
  activeUserId = null;
  if (typeof window === "undefined") return;

  try {
    (window as IntercomWindow).Intercom?.("shutdown");
  } catch {
    // Cookie cleanup below is the fallback when the widget is unavailable.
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
