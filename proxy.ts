import { authkit, type AuthkitOptions } from "@workos-inc/authkit-nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { isRateLimitError } from "@/lib/api/response";
import {
  isEndedSessionRefreshError,
  isInvalidRefreshTokenError,
} from "@/lib/auth/expected-auth-errors";
import { getRefreshFailureDiagnostics } from "@/lib/auth/refresh-failure-diagnostics";
import {
  VERCEL_REQUEST_ID_PATTERN,
  WEB_BUILD_COMMIT_PATTERN,
} from "@/lib/auth/sign-in-diagnostic-context";
import {
  REFERRAL_COOKIE_CREATED_AT_NAME,
  REFERRAL_COOKIE_NAME,
  getReferralRewardConfig,
  isValidReferralCode,
} from "@/lib/referrals/config";
import {
  FIRST_TOUCH_ATTRIBUTION_COOKIE_NAME,
  FIRST_TOUCH_ATTRIBUTION_MAX_AGE_SECONDS,
  createFirstTouchAttribution,
} from "@/lib/analytics/acquisition";
import { serializeSignedFirstTouchAttribution } from "@/lib/analytics/acquisition-cookie";
import { INFLUENCER_COOKIE } from "@/lib/influencers/policy";
import { INFLUENCER_VISITOR_COOKIE } from "@/lib/influencers/cookie";
import { INFLUENCER_VISIT_COOKIE } from "@/lib/influencers/visit-handoff";
import {
  ANALYTICS_CONSENT_COOKIE_NAME,
  countryCodeFromHeaders,
  getAnalyticsConsentDecision,
} from "@/lib/privacy/analytics-consent";

const AUTHKIT_BYPASS_PATHS = new Set([
  "/abuse",
  "/api/abuse",
  "/api/analytics-consent",
  // Tokenized lifecycle email unsubscribe; no session needed.
  "/api/email/unsubscribe",
  "/api/desktop/authorized-operation",
  "/api/extra-usage/webhook",
  "/api/fraud/webhook",
  "/api/subscription/webhook",
  "/api/influencers/webhook",
  "/api/workos/webhook",
  "/api/health/connectivity",
  "/api/health/core",
  "/api/health/trigger-agent-mode",
  "/api/health/trigger-reports",
  "/api/cron/platform-costs/convex",
  "/api/cron/platform-costs/aws",
  "/api/cron/platform-costs/posthog",
  "/api/cron/platform-costs/vercel",
  "/api/cron/subscription-pauses",
  "/api/cron/trigger-health",
  "/api/cron/influencer-analytics",
  "/api/internal/user-research",
  "/api/internal/influencers/partners",
  // Signed collector uploads; the route verifies its own per-region HMAC.
  "/api/internal/egress-telemetry",
  "/manifest.json",
  "/robots.txt",
  "/sitemap.xml",
]);
const ROOT_PAGE_PATHS = new Set(["/", "/index"]);
const PUBLIC_AUTH_CONTEXT_PROVENANCE_PATHS = new Set([
  "/",
  "/download",
  "/signup",
]);
const NEXT_ACTION_HEADER = "next-action";
// Closed labels from the patched AuthKit refresh; anything else is "unavailable".
const AUTH_REFRESH_STAGES = new Set<unknown>([
  "before_refresh_request",
  "refresh_request",
  "after_refresh_response",
]);
type AuthKitSessionPhase = Parameters<
  NonNullable<AuthkitOptions["onSessionPhase"]>
>[0];
// Closed labels from the patched AuthKit session observer.
const AUTHKIT_SESSION_PHASES = new Set<unknown>([
  "read_cookie",
  "prepare_anonymous_response",
  "verify_access_token",
  "refresh_request",
  "finish_refresh",
  "prepare_refresh_fallback",
] satisfies AuthKitSessionPhase[]);
// The platform deadline can end the request before AuthKit settles, so the
// settlement and throw logs never run. Warn once while it is still pending.
const AUTHKIT_PENDING_WARNING_MS = 10_000;

const UNAUTHENTICATED_PATHS = new Set([
  ...AUTHKIT_BYPASS_PATHS,
  "/",
  "/login",
  "/signup",
  "/signup/auth",
  "/logout",
  "/api/clear-auth-cookies",
  "/api/auth/desktop-callback",
  "/callback",
  "/desktop-login",
  "/desktop-callback",
  "/auth-error",
  "/privacy-policy",
  "/terms-of-service",
  "/trust",
  "/abuse",
  "/download",
  "/product",
  "/pricing",
]);

function getRedirectUri(request: NextRequest): string | undefined {
  if (process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL) {
    // Keep the branch origin's auth cookie usable by its allowlisted relay.
    // Never derive a callback from an arbitrary request/forwarded Host value:
    // only the branch host, or the one QA alias (PREVIEW_QA_HOST) that the
    // team points at a Preview deployment, may receive its own callback.
    const branchHost = process.env.VERCEL_BRANCH_URL;
    const qaHost = process.env.PREVIEW_QA_HOST;
    const requestHost = request.nextUrl.host;
    const host =
      branchHost && requestHost === branchHost
        ? branchHost
        : qaHost && requestHost === qaHost
          ? qaHost
          : process.env.VERCEL_URL;
    return `https://${host}/callback`;
  }
  return undefined;
}

function isDesktopApp(request: NextRequest): boolean {
  const userAgent = request.headers.get("user-agent") || "";
  return userAgent.includes("HackerAI-Desktop");
}

function isUnauthenticatedPath(pathname: string): boolean {
  if (UNAUTHENTICATED_PATHS.has(pathname)) {
    return true;
  }
  if (pathname.startsWith("/share/")) {
    return true;
  }
  if (pathname.startsWith("/invite/") || pathname.startsWith("/r/")) {
    return true;
  }
  return false;
}

function shouldBypassAuthkit(pathname: string): boolean {
  return AUTHKIT_BYPASS_PATHS.has(pathname);
}

function isUnsupportedRootPageRequest(
  request: NextRequest,
  pathname: string,
): boolean {
  if (!ROOT_PAGE_PATHS.has(pathname)) return false;
  if (request.method === "GET" || request.method === "HEAD") return false;

  return !isNextActionRequest(request);
}

function isNextActionRequest(request: NextRequest): boolean {
  return request.method === "POST" && request.headers.has(NEXT_ACTION_HEADER);
}

function isOriginParsedServerActionRequest(request: NextRequest): boolean {
  if (request.method !== "POST") return false;
  if (request.headers.has(NEXT_ACTION_HEADER)) return true;

  return (
    request.headers.get("content-type")?.startsWith("multipart/form-data") ??
    false
  );
}

function hasMalformedNextActionOrigin(request: NextRequest): boolean {
  if (!isOriginParsedServerActionRequest(request)) return false;

  const origin = request.headers.get("origin");
  if (!origin || origin === "null") return false;

  try {
    new URL(origin);
    return false;
  } catch {
    return true;
  }
}

function isBrowserRequest(request: NextRequest): boolean {
  const accept = request.headers.get("accept") ?? "";
  return accept.includes("text/html");
}

function isLikelyBot(request: NextRequest): boolean {
  const userAgent = request.headers.get("user-agent") ?? "";
  return /bot|crawler|spider|slurp|headless|facebookexternalhit|preview|uptime|betterstack/i.test(
    userAgent,
  );
}

const SESSION_HEADER = "x-workos-session";

function withAttributionCookies(
  request: NextRequest,
  response: NextResponse,
): NextResponse {
  const analyticsConsent = getAnalyticsConsentDecision({
    cookieValue: request.cookies.get(ANALYTICS_CONSENT_COOKIE_NAME)?.value,
    countryCode: countryCodeFromHeaders(request.headers),
    failClosed: process.env.NODE_ENV === "production",
  });
  if (!analyticsConsent.analyticsAllowed) {
    if (request.cookies.has(INFLUENCER_VISIT_COOKIE))
      response.cookies.delete(INFLUENCER_VISIT_COOKIE);
    // After an explicit decline, saveAnalyticsConsent owns the signed cookies
    // until visitor opt-out succeeds. Never discard its retry evidence here.
    if (analyticsConsent.consent === null) {
      for (const name of [INFLUENCER_COOKIE, INFLUENCER_VISITOR_COOKIE]) {
        if (request.cookies.has(name)) response.cookies.delete(name);
      }
    }
    if (request.cookies.has(FIRST_TOUCH_ATTRIBUTION_COOKIE_NAME)) {
      response.cookies.delete(FIRST_TOUCH_ATTRIBUTION_COOKIE_NAME);
    }
    if (request.cookies.has(REFERRAL_COOKIE_NAME)) {
      response.cookies.delete(REFERRAL_COOKIE_NAME);
    }
    if (request.cookies.has(REFERRAL_COOKIE_CREATED_AT_NAME)) {
      response.cookies.delete(REFERRAL_COOKIE_CREATED_AT_NAME);
    }
    const postHogKey = process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim();
    if (postHogKey) {
      const postHogCookieName = `ph_${postHogKey}_posthog`;
      if (request.cookies.has(postHogCookieName)) {
        response.cookies.delete(postHogCookieName);
      }
    }
    return response;
  }

  const pathname = request.nextUrl.pathname;
  const shouldCaptureFirstTouch =
    (request.method === "GET" || request.method === "HEAD") &&
    isBrowserRequest(request) &&
    !pathname.startsWith("/api/") &&
    ![
      "/callback",
      "/logout",
      "/auth-error",
      "/desktop-callback",
      "/desktop-login",
    ].includes(pathname) &&
    !isLikelyBot(request) &&
    !request.cookies.has("wos-session") &&
    !request.cookies.has(FIRST_TOUCH_ATTRIBUTION_COOKIE_NAME);

  if (shouldCaptureFirstTouch) {
    const value = serializeSignedFirstTouchAttribution(
      createFirstTouchAttribution({
        url: request.nextUrl,
        referer: request.headers.get("referer"),
      }),
    );
    if (value) {
      response.cookies.set(FIRST_TOUCH_ATTRIBUTION_COOKIE_NAME, value, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: FIRST_TOUCH_ATTRIBUTION_MAX_AGE_SECONDS,
        path: "/",
      });
    }
  }

  // Only explicit user-referral links (?referral_code= from /invite/[code])
  // or legacy /signup?ref= links write hackerai_ref; generic ?ref= on other
  // routes (including /r/[code] -> /?ref= and external referrers) must not
  // pollute user-referral cookies.
  const referralCode =
    request.nextUrl.searchParams.get("referral_code") ??
    (pathname === "/signup" || pathname === "/signup/auth"
      ? request.nextUrl.searchParams.get("ref")
      : null);
  if (!referralCode || !isValidReferralCode(referralCode)) return response;

  const config = getReferralRewardConfig();
  if (!config.enabled) return response;

  const cookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    maxAge: config.cookieMaxAgeSeconds,
    path: "/",
  };

  response.cookies.set(REFERRAL_COOKIE_NAME, referralCode, cookieOptions);
  response.cookies.set(
    REFERRAL_COOKIE_CREATED_AT_NAME,
    String(Date.now()),
    cookieOptions,
  );

  return response;
}

function withSessionCookieCleared(response: NextResponse): NextResponse {
  response.cookies.delete("wos-session");
  return response;
}

/** Observe non-GET Desktop redirect decisions without retaining request contents or affecting auth. */
function recordDesktopAuthRedirect(
  request: NextRequest,
  response: NextResponse,
  reason: "missing_session_cookie" | "ended_session",
): void {
  try {
    if (
      request.method === "GET" ||
      request.method === "HEAD" ||
      !isDesktopApp(request)
    ) {
      return;
    }

    const pathname = request.nextUrl.pathname;
    console.info(
      JSON.stringify({
        event: "desktop_auth_redirect_observed",
        diagnostic_version: 1,
        boundary: "proxy",
        reason,
        request_method: ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(
          request.method,
        )
          ? request.method
          : "OTHER",
        route_kind: pathname.startsWith("/c/")
          ? "chat_page"
          : pathname.startsWith("/api/")
            ? "api"
            : "other_protected",
        next_action_header_present: request.headers.has(NEXT_ACTION_HEADER),
        accepts_html: isBrowserRequest(request),
        redirect_status: response.status,
        destination: "desktop_callback",
      }),
    );
  } catch {
    // Diagnostics must never change authentication responses.
  }
}

/** Record when the proxy has built a pass-through response for Desktop sign-in. */
function recordDesktopSignInProxyHandoff(
  request: NextRequest,
  branch: "authkit_pass_through" | "ended_session" | "anonymous_context_retry",
): void {
  try {
    const pathname = request.nextUrl.pathname;
    if (
      request.method !== "GET" ||
      (pathname !== "/desktop-login" &&
        pathname !== "/api/auth/desktop-callback")
    ) {
      return;
    }

    const requestId = request.headers.get("x-vercel-id");
    if (!requestId || !VERCEL_REQUEST_ID_PATTERN.test(requestId)) return;

    const build = process.env.VERCEL_GIT_COMMIT_SHA;
    console.info(
      JSON.stringify({
        event: "desktop_sign_in_proxy_handoff",
        diagnostic_version: 1,
        boundary: "proxy",
        route_kind:
          pathname === "/desktop-login"
            ? "desktop_login"
            : "desktop_oauth_callback",
        branch,
        vercel_request_id: requestId,
        ...(build && WEB_BUILD_COMMIT_PATTERN.test(build)
          ? { web_build_commit: build.toLowerCase() }
          : {}),
      }),
    );
  } catch {
    // Diagnostics must never change authentication responses.
  }
}

/** Categorical request context for proxy AuthKit diagnostics; omits malformed correlation values. */
function getProxyAuthkitRequestContext(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const requestId = request.headers.get("x-vercel-id");
  const build = process.env.VERCEL_GIT_COMMIT_SHA;
  const environment = process.env.VERCEL_ENV;
  return {
    request_method: [
      "GET",
      "HEAD",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
    ].includes(request.method)
      ? request.method
      : "OTHER",
    route_kind: ROOT_PAGE_PATHS.has(pathname)
      ? "root"
      : pathname === "/login"
        ? "login"
        : pathname.startsWith("/c/")
          ? "chat_page"
          : pathname.startsWith("/api/")
            ? "api"
            : "other_page",
    ...(requestId && VERCEL_REQUEST_ID_PATTERN.test(requestId)
      ? { vercel_request_id: requestId }
      : {}),
    ...(build && WEB_BUILD_COMMIT_PATTERN.test(build)
      ? { web_build_commit: build.toLowerCase() }
      : {}),
    environment: ["production", "preview", "development"].includes(
      environment ?? "",
    )
      ? environment
      : "unknown",
  };
}

/** Observe only unexpected AuthKit throws, without retaining request or error contents. */
function recordProxyAuthkitFailure(
  request: NextRequest,
  error: unknown,
  phase: "unexpected_initial_authkit" | "anonymous_context_retry",
): void {
  try {
    console.warn(
      JSON.stringify({
        event: "proxy_authkit_failure_context",
        diagnostic_version: 1,
        boundary: "proxy",
        phase,
        ...getProxyAuthkitRequestContext(request),
        ...getRefreshFailureDiagnostics(error),
      }),
    );
  } catch {
    // Telemetry must never replace the original error or participate in auth decisions.
  }
}

/**
 * Arm one warning for a session-cookie AuthKit call that is still pending at
 * the threshold. Returns the cleanup to run as soon as that call settles.
 */
function startProxyAuthkitPendingWarning(
  request: NextRequest,
  getSessionPhase: () => AuthKitSessionPhase | undefined,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const startedAt = Date.now();
    timer = setTimeout(() => {
      try {
        const elapsedMs = Date.now() - startedAt;
        console.warn(
          JSON.stringify({
            event: "proxy_authkit_pending",
            diagnostic_version: 1,
            boundary: "proxy",
            authkit_session_phase: getSessionPhase() ?? "not_observed",
            elapsed_ms: elapsedMs,
            warning_threshold_ms: AUTHKIT_PENDING_WARNING_MS,
            timer_lateness_ms: Math.max(
              0,
              elapsedMs - AUTHKIT_PENDING_WARNING_MS,
            ),
            ...getProxyAuthkitRequestContext(request),
          }),
        );
      } catch {
        // Telemetry must never change the pending authentication result.
      }
    }, AUTHKIT_PENDING_WARNING_MS);
    timer.unref?.();
  } catch {
    // Telemetry must never prevent the AuthKit call.
  }
  return () => clearTimeout(timer);
}

/**
 * Join a public render to its platform request when an incoming session-context
 * header passes through without an AuthKit projection. Reads header presence only.
 */
function recordPublicPageAuthContextProvenance(
  request: NextRequest,
  pathname: string,
  authkitHeaders: Headers,
  hadSessionCookie: boolean,
): void {
  try {
    if (
      request.method !== "GET" ||
      !PUBLIC_AUTH_CONTEXT_PROVENANCE_PATHS.has(pathname) ||
      !request.headers.has(SESSION_HEADER) ||
      authkitHeaders.has(SESSION_HEADER)
    ) {
      return;
    }
    const requestId = request.headers.get("x-vercel-id");
    if (!requestId || !VERCEL_REQUEST_ID_PATTERN.test(requestId)) return;

    const build = process.env.VERCEL_GIT_COMMIT_SHA;
    console.warn(
      JSON.stringify({
        event: "public_page_auth_context_provenance",
        diagnostic_version: 1,
        boundary: "proxy",
        reason: "context_without_sdk_projection",
        pathname,
        request_method: "GET",
        had_session_cookie: hadSessionCookie,
        vercel_request_id: requestId,
        ...(build && WEB_BUILD_COMMIT_PATTERN.test(build)
          ? { web_build_commit: build.toLowerCase() }
          : {}),
      }),
    );
  } catch {
    // Diagnostics must never change the pass-through response.
  }
}

/** Retain the logged-out response contract and clear only the ended session cookie. */
function buildEndedSessionResponse(
  request: NextRequest,
  pathname: string,
): NextResponse {
  // A Server Action still runs after middleware. Letting an ended session
  // through on a public page means the action's `withAuth()` call has no
  // AuthKit middleware context and throws a misleading 500 instead of a clean
  // authentication response.
  if (isNextActionRequest(request)) {
    return withSessionCookieCleared(
      NextResponse.json(
        {
          code: "unauthorized:auth",
          message: "You need to sign in before continuing.",
          cause: "Session expired or invalid",
        },
        { status: 401 },
      ),
    );
  }

  if (isUnauthenticatedPath(pathname)) {
    const response = withSessionCookieCleared(
      withAttributionCookies(request, NextResponse.next()),
    );
    recordDesktopSignInProxyHandoff(request, "ended_session");
    return response;
  }

  if (!isBrowserRequest(request)) {
    return withSessionCookieCleared(
      withAttributionCookies(
        request,
        NextResponse.json(
          {
            code: "unauthorized:auth",
            message: "You need to sign in before continuing.",
            cause: "Session expired or invalid",
          },
          { status: 401 },
        ),
      ),
    );
  }

  const redirectUrl = isDesktopApp(request)
    ? new URL("/desktop-callback?error=unauthenticated", request.url)
    : new URL("/login", request.url);

  const response = withSessionCookieCleared(
    withAttributionCookies(request, NextResponse.redirect(redirectUrl)),
  );
  recordDesktopAuthRedirect(request, response, "ended_session");
  return response;
}

/** Keep Desktop cookie admission distinct from AuthKit refresh recovery and its response contract. */
export default async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;

  if (isUnsupportedRootPageRequest(request, pathname)) {
    return NextResponse.json(
      {
        code: "method_not_allowed",
        message: `${request.method} is not supported for this route.`,
      },
      {
        status: 405,
        headers: {
          Allow: request.method === "POST" ? "GET, HEAD" : "GET, HEAD, POST",
        },
      },
    );
  }

  // Next parses the Origin header before its Server Action CSRF comparison.
  // Reject malformed values here so an invalid client header cannot turn into
  // an unhandled URL-construction error. Well-formed cross-origin requests are
  // still left to Next's existing CSRF validation.
  if (hasMalformedNextActionOrigin(request)) {
    const requestId = request.headers.get("x-vercel-id");
    console.warn(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "warn",
        event: "server_action_request_rejected",
        service: "hackerai-web",
        environment:
          process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
        request_id: requestId?.slice(0, 128),
        pathname,
        reason: "malformed_origin",
      }),
    );
    return NextResponse.json(
      {
        code: "bad_request:request",
        message: "The request origin is invalid.",
      },
      { status: 400 },
    );
  }

  if (shouldBypassAuthkit(pathname)) {
    return NextResponse.next();
  }

  // Desktop app: redirect unauthenticated users to desktop-specific error page
  if (isDesktopApp(request)) {
    const hasSession = request.cookies.has("wos-session");

    if (!hasSession && !isUnauthenticatedPath(pathname)) {
      const response = withAttributionCookies(
        request,
        NextResponse.redirect(
          new URL("/desktop-callback?error=unauthenticated", request.url),
        ),
      );
      recordDesktopAuthRedirect(request, response, "missing_session_cookie");
      return response;
    }
  }

  let refreshHitRateLimit = false;
  // WorkOS timed out, failed at the network, or returned a 5xx after the
  // bounded SDK retry. AuthKit keeps the session cookie for these.
  let refreshFailedTransiently = false;
  let refreshEndedSession = false;
  const hadSessionCookie = request.cookies.has("wos-session");

  let authkitSessionPhase: AuthKitSessionPhase | undefined;
  // Anonymous requests and the malformed-cookie retry below are not timed.
  const stopAuthkitPendingWarning = hadSessionCookie
    ? startProxyAuthkitPendingWarning(request, () => authkitSessionPhase)
    : () => {};

  let authkitResult: Awaited<ReturnType<typeof authkit>>;
  try {
    authkitResult = await authkit(request, {
      redirectUri: getRedirectUri(request),
      eagerAuth: true,
      onSessionPhase: (phase) => {
        if (AUTHKIT_SESSION_PHASES.has(phase)) authkitSessionPhase = phase;
      },
      onSessionRefreshError: ({ error, isTransient, refreshStage }) => {
        if (isInvalidRefreshTokenError(error)) {
          refreshEndedSession = true;
          console.warn(
            JSON.stringify({
              event: "auth.invalid_refresh_token",
              boundary: "proxy",
            }),
          );
          return;
        }
        if (isEndedSessionRefreshError(error)) {
          refreshEndedSession = true;
          console.info(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: "info",
              event: "auth.session_refresh_ended",
              service: "hackerai-web",
              environment:
                process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
              pathname,
            }),
          );
          return;
        }

        if (isRateLimitError(error)) {
          refreshHitRateLimit = true;
          console.warn(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: "warn",
              event: "auth.session_refresh_rate_limited",
              service: "hackerai-web",
              environment:
                process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
              pathname,
            }),
          );
          return;
        }

        refreshFailedTransiently = isTransient;
        console.warn(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: "warn",
            event: "auth.session_refresh_failed",
            service: "hackerai-web",
            environment:
              process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
            pathname,
            error: error instanceof Error ? error.message : String(error),
            is_transient: isTransient,
            ...getRefreshFailureDiagnostics(error),
            auth_refresh_stage_diagnostic_version: 1,
            auth_refresh_stage: AUTH_REFRESH_STAGES.has(refreshStage)
              ? refreshStage
              : "unavailable",
          }),
        );
      },
    });
  } catch (error) {
    // Settled: clear before any recovery path, including the anonymous retry.
    stopAuthkitPendingWarning();
    if (
      hadSessionCookie &&
      error instanceof Error &&
      error.message === "Wrong mac prefix"
    ) {
      // iron-session rethrows this malformed-seal error before AuthKit's
      // refresh handler runs. Discard only this invalid session, never retry
      // the original cookie or reinterpret an unknown authentication error.
      console.warn(
        JSON.stringify({
          event: "auth.invalid_session_cookie",
          boundary: "proxy",
          reason: "wrong_mac_prefix",
        }),
      );
      if (isNextActionRequest(request) || !isUnauthenticatedPath(pathname)) {
        return buildEndedSessionResponse(request, pathname);
      }

      request.cookies.delete("wos-session");
      request.headers.delete(SESSION_HEADER);
      // Public routes still need real anonymous AuthKit context. A response
      // cookie deletion alone leaves the invalid cookie on this request.
      // An error from this second call propagates, so recovery cannot loop.
      let anonymousResult: Awaited<ReturnType<typeof authkit>>;
      try {
        anonymousResult = await authkit(request, {
          redirectUri: getRedirectUri(request),
          eagerAuth: true,
        });
      } catch (recoveryError) {
        recordProxyAuthkitFailure(
          request,
          recoveryError,
          "anonymous_context_retry",
        );
        throw recoveryError;
      }
      const { headers } = anonymousResult;
      const response = withSessionCookieCleared(
        withAttributionCookies(
          request,
          NextResponse.next({
            request: { headers: buildRequestHeaders(request, headers) },
            headers: buildResponseHeaders(headers),
          }),
        ),
      );
      recordDesktopSignInProxyHandoff(request, "anonymous_context_retry");
      return response;
    }
    if (isInvalidRefreshTokenError(error)) {
      console.warn(
        JSON.stringify({
          event: "auth.invalid_refresh_token",
          boundary: "proxy",
        }),
      );
      return buildEndedSessionResponse(request, pathname);
    }
    if (isEndedSessionRefreshError(error)) {
      return buildEndedSessionResponse(request, pathname);
    }
    recordProxyAuthkitFailure(request, error, "unexpected_initial_authkit");
    throw error;
  }
  stopAuthkitPendingWarning();

  const { session, headers, authorizationUrl } = authkitResult;

  if (refreshEndedSession) {
    return buildEndedSessionResponse(request, pathname);
  }

  const requestHeaders = buildRequestHeaders(request, headers);
  const responseHeaders = buildResponseHeaders(headers, {
    preserveSessionCookies: hadSessionCookie && refreshHitRateLimit,
  });

  if (session.user || isUnauthenticatedPath(pathname)) {
    const response = withAttributionCookies(
      request,
      NextResponse.next({
        request: { headers: requestHeaders },
        headers: responseHeaders,
      }),
    );
    recordPublicPageAuthContextProvenance(
      request,
      pathname,
      headers,
      hadSessionCookie,
    );
    recordDesktopSignInProxyHandoff(request, "authkit_pass_through");
    return response;
  }

  // A rate limit or unavailable WorkOS is not a session expiry: don't redirect
  // to login or answer 401, which some clients treat as a sign-out.
  if (hadSessionCookie && (refreshHitRateLimit || refreshFailedTransiently)) {
    // An API handler reached without a session answers 401, whatever its Accept.
    if (!isBrowserRequest(request) || pathname.startsWith("/api/")) {
      const rateLimitHeaders = new Headers(responseHeaders);
      rateLimitHeaders.set("Retry-After", "5");
      return withAttributionCookies(
        request,
        NextResponse.json(
          { code: "rate_limited", message: "Please retry shortly." },
          { status: 503, headers: rateLimitHeaders },
        ),
      );
    }
    // For browser requests, let through rather than forcing a confusing login
    // redirect. AuthKit projected no session here, so any session header is the
    // caller's own and must not reach withAuth(), which skips expiry checks.
    requestHeaders.delete(SESSION_HEADER);
    return withAttributionCookies(
      request,
      NextResponse.next({
        request: { headers: requestHeaders },
        headers: responseHeaders,
      }),
    );
  }

  if (!isBrowserRequest(request)) {
    return withAttributionCookies(
      request,
      NextResponse.json(
        {
          code: "unauthorized:auth",
          message: "You need to sign in before continuing.",
          cause: "Session expired or invalid",
        },
        { status: 401, headers: responseHeaders },
      ),
    );
  }

  if (!authorizationUrl) {
    console.error("[Auth Proxy] authorizationUrl unavailable", {
      pathname,
      hasSession: !!session.user,
    });
    const errorUrl = new URL("/auth-error", request.url);
    errorUrl.searchParams.set("code", "503");
    return withAttributionCookies(
      request,
      NextResponse.redirect(errorUrl, { headers: responseHeaders }),
    );
  }

  const redirectHeaders = buildResponseHeaders(headers, {
    preserveSessionCookies: hadSessionCookie && refreshHitRateLimit,
    preservePkceCookies: true,
  });

  return withAttributionCookies(
    request,
    NextResponse.redirect(authorizationUrl, { headers: redirectHeaders }),
  );
}

const AUTHKIT_INTERNAL_REQUEST_ONLY_HEADERS = new Set([
  "x-workos-authorization-url",
  "x-workos-pkce-state",
]);

const AUTHKIT_INTERNAL_RESPONSE_HEADERS = new Set([
  SESSION_HEADER,
  "x-workos-middleware",
  "x-url",
  "x-redirect-uri",
  "x-sign-up-paths",
  "x-middleware-cache",
  "x-workos-authorization-url",
  "x-workos-pkce-state",
]);

const PKCE_VERIFIER_COOKIE_NAME = "wos-auth-verifier";

function isPkceVerifierSetCookie(setCookieHeader: string): boolean {
  const separatorIndex = setCookieHeader.indexOf("=");
  if (separatorIndex === -1) return false;
  const cookieName = setCookieHeader.slice(0, separatorIndex).trim();
  return (
    cookieName === PKCE_VERIFIER_COOKIE_NAME ||
    cookieName.startsWith(`${PKCE_VERIFIER_COOKIE_NAME}-`)
  );
}

function getSetCookieHeaders(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const value = headers.get("set-cookie");
  return value ? [value] : [];
}

function buildRequestHeaders(
  request: NextRequest,
  authkitHeaders: Headers,
): Headers {
  const merged = new Headers(request.headers);
  authkitHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower.startsWith("x-") &&
      !AUTHKIT_INTERNAL_REQUEST_ONLY_HEADERS.has(lower)
    ) {
      merged.set(key, value);
    }
  });
  return merged;
}

function buildResponseHeaders(
  authkitHeaders: Headers,
  {
    preserveSessionCookies = false,
    preservePkceCookies = false,
  }: {
    preserveSessionCookies?: boolean;
    preservePkceCookies?: boolean;
  } = {},
): Headers {
  const responseHeaders = new Headers();

  authkitHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "set-cookie") return;
    if (
      AUTHKIT_INTERNAL_RESPONSE_HEADERS.has(lower) ||
      lower.startsWith("x-workos-")
    ) {
      return;
    }
    responseHeaders.set(key, value);
  });

  // AuthKit clears session cookies for every refresh exception. A provider
  // rate limit is transient, so forwarding those deletions would turn a
  // recoverable retry into a logged-out session.
  if (!preserveSessionCookies) {
    for (const cookie of getSetCookieHeaders(authkitHeaders)) {
      if (!preservePkceCookies && isPkceVerifierSetCookie(cookie)) {
        continue;
      }
      responseHeaders.append("set-cookie", cookie);
    }
  }

  if (
    preservePkceCookies &&
    responseHeaders.has("set-cookie") &&
    !responseHeaders.has("cache-control")
  ) {
    responseHeaders.set("cache-control", "no-store");
  }

  return responseHeaders;
}

export const config = {
  matcher: [
    // Skip Next.js internals and all static files, unless found in search params
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|avif|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes
    "/(api|trpc)(.*)",
  ],
};
