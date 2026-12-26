"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useState,
} from "react";
import { usePathname } from "next/navigation";
import { useAuth, useAccessToken } from "@workos-inc/authkit-nextjs/components";
import { beginServerActionDiagnostic } from "@/lib/analytics/server-action-diagnostics";
import { classifyServerActionUnavailable } from "@/lib/analytics/server-action-privacy";
import { CrossTabMutex } from "@/lib/auth/cross-tab-mutex";
import {
  clearExpiredSharedToken,
  getFreshSharedTokenWithFallback,
} from "@/lib/auth/shared-token";
import { isTauriEnvironment } from "@/app/hooks/useTauri";
import { isCrossTabTokenSharingEnabled } from "@/lib/auth/feature-flags";
import { tokenMatchesWorkOSSession } from "@/lib/auth/workos-token-scope";
import {
  advanceConvexAuthTokenDecisionContext,
  beginConvexAuthRecoveryDecision,
  beginConvexAuthTokenDecision,
  createConvexAuthTokenDecisionOwner,
  deriveConvexAuthProviderState,
  publishConvexAuthProviderState,
  setConvexAuthStaleServerAction,
} from "@/lib/auth/convex-auth-diagnostics";

// Singleton mutex shared across all hook instances in this tab
const refreshMutex = new CrossTabMutex({
  lockKey: "hackerai-token-refresh",
  lockTimeoutMs: 15000,
  onLog: (msg) => console.log(`[Convex Auth] ${msg}`),
});

const REFRESH_COOLDOWN_MS = 10_000;
// A refresh still rejected after a minute rarely recovers in this document (its
// Server Action or session is gone), so a visible window then asks less often.
// It never stops: a deployment rollback can bring the old action back.
const PROMPT_RECOVERY_ATTEMPTS = 6;
const SLOW_RECOVERY_RETRY_MS = 60_000;
const DESKTOP_HIDDEN_RECOVERY_BACKOFF_MS = [
  10_000, 20_000, 40_000, 60_000,
] as const;

/**
 * Next's client rejection of a Server Action reference this document's build
 * still sends but the deployment no longer serves. Only this exact shape shows
 * that another token attempt from the same document cannot succeed.
 */
function isStaleServerActionRejection(error: unknown): boolean {
  const match = classifyServerActionUnavailable(error);
  return (
    match?.matched_pattern === "next_unrecognized_action_message" &&
    match.reference_shape === "hex42"
  );
}

/**
 * Observe each actual AuthKit token call: classify it with the shared Server
 * Action diagnostic, and report a stale-action rejection to `onStale`. The
 * settlement handlers attach to the call's own promise before the caller
 * awaits it, so a recognized rejection is recorded before any fallback
 * handles it, and the caller still receives the identical promise, value and
 * rejection.
 */
function observeAuthKitTokenCall<T>(
  call: () => Promise<T>,
  isCurrent: () => boolean,
  onStale: () => void,
  staleRecovery = false,
): Promise<T> {
  if (!isCurrent()) return call();
  const settleDiagnostic = beginServerActionDiagnostic(
    "convex_auth_token",
    staleRecovery,
  );
  const settle = (error?: unknown) => {
    if (!isCurrent()) return;
    settleDiagnostic(error);
    if (isStaleServerActionRejection(error)) onStale();
  };
  let pending: Promise<T>;
  try {
    pending = call();
  } catch (error) {
    settle(error);
    throw error;
  }
  void Promise.resolve(pending).then(() => settle(), settle);
  return pending;
}

/** The token AuthKit holds, and when it arrived in this tab. */
type HeldToken = { token?: string; since: number };

/** AuthKit's answer to a call, and a time before its request if known. */
type AuthKitAnswer = { token?: string; requestedAfter?: number };

/**
 * AuthKit runs one request at a time and shares it between callers. A token
 * that replaces the held one was therefore requested after that one arrived.
 * The time of our own call proves less: it may have joined a request that was
 * sent before the computer went to sleep.
 */
async function withRequestTime(
  answer: Promise<string | undefined>,
  heldTokenRef: { readonly current: HeldToken },
): Promise<AuthKitAnswer> {
  // On page load the first call runs just before React hands over the token
  // that AuthKit read from the page cookie.
  await null;
  const held = heldTokenRef.current;
  const token = await answer;
  // With no token to replace, the answer can come from the page cookie or the
  // server's session, and already be minutes old.
  return held.token && token !== held.token
    ? { token, requestedAfter: held.since }
    : { token };
}

export function useSharedTokenCleanup(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    clearExpiredSharedToken();
  }, [enabled]);
}

export type ConvexAuthState = {
  isLoading: boolean;
  isAuthenticated: boolean;
  fetchAccessToken: (args?: {
    forceRefreshToken?: boolean;
  }) => Promise<string | null>;
};

export type AuthKitDeps = {
  useAuth: typeof useAuth;
  useAccessToken: typeof useAccessToken;
  mutex: CrossTabMutex;
  matchesToken?: typeof tokenMatchesWorkOSSession;
  isCrossTabEnabled?: (userId: string | undefined) => boolean;
};

const defaultDeps: AuthKitDeps = {
  useAuth,
  useAccessToken,
  mutex: refreshMutex,
  isCrossTabEnabled: isCrossTabTokenSharingEnabled,
};

export function useAuthFromAuthKit(
  deps: AuthKitDeps = defaultDeps,
): ConvexAuthState {
  const {
    user,
    loading: isLoading,
    organizationId,
    entitlements,
    sessionId,
    refreshAuth,
  } = deps.useAuth();
  const { getAccessToken, accessToken, refresh } = deps.useAccessToken();
  const pathname = usePathname();
  const retryPromptlyRef = useRef<(() => void) | undefined>(undefined);
  const accessTokenRef = useRef<string | undefined>(undefined);
  const heldTokenRef = useRef<HeldToken>({ since: 0 });
  const recoveryRequestRef = useRef<Promise<unknown> | null>(null);
  const lastRefreshErrorAt = useRef<number>(0);
  const resolvedOrgIdRef = useRef<string | undefined>(undefined);
  const inFlightOrgIdRef = useRef<string | undefined>(undefined);
  const resolvedOrgUserIdRef = useRef<string | undefined>(undefined);
  const authContext = JSON.stringify([user?.id, sessionId, organizationId]);
  const authContextRef = useRef(authContext);
  const userId = user?.id;
  const matchesToken = deps.matchesToken ?? tokenMatchesWorkOSSession;
  // AuthKit's token store (seeded from a one-shot cookie), its cached token
  // and the profile-wide shared tab token are not bound to this committed
  // session. Only an unexpired token issued for it may reach Convex from any
  // path, including the cached cooldown and exception fallbacks.
  const isUsableToken = useCallback(
    (
      token: string | null | undefined,
      requestedAfter?: number,
    ): token is string =>
      !!token &&
      !!userId &&
      matchesToken(
        token,
        { userId, sessionId, organizationId },
        requestedAfter,
      ),
    [userId, sessionId, organizationId, matchesToken],
  );
  // Diagnostics only: this provider's stable token-decision owner. It is never
  // set, so it adds no updates, and is published only with committed state.
  const [tokenDecisions] = useState(createConvexAuthTokenDecisionOwner);
  useLayoutEffect(() => {
    authContextRef.current = authContext;
    advanceConvexAuthTokenDecisionContext(tokenDecisions);
  }, [authContext, tokenDecisions]);
  const [recovery, setRecovery] = useState<{
    context: string;
    failedToken: string | undefined;
  } | null>(null);
  const isRecovering = !!user && recovery?.context === authContext;
  // Diagnostics distinguish which provider boolean holds Convex in loading.
  const providerState = deriveConvexAuthProviderState({
    ownerPresent: !!user,
    authKitLoading: !!isLoading,
    tokenRecovering: isRecovering,
  });
  useLayoutEffect(
    () => publishConvexAuthProviderState(providerState, tokenDecisions),
    [providerState, tokenDecisions],
  );
  const sessionRecoveryRef = useRef<{
    userId: string;
    startedAt: number;
    pending: Promise<boolean>;
  } | null>(null);

  const isCrossTabEnabled = useMemo(
    () => (deps.isCrossTabEnabled ?? isCrossTabTokenSharingEnabled)(user?.id),
    [deps.isCrossTabEnabled, user?.id],
  );

  useSharedTokenCleanup(isCrossTabEnabled);

  // Eagerly ensure session is scoped to the user's organization so JWTs
  // include entitlements (e.g. "pro-plus-plan"). Skip the mount rotation when
  // the verified initial token already resolved this organization and its
  // entitlements; still refresh if the organization changes or entitlements
  // are missing.
  useEffect(() => {
    if (!userId) {
      resolvedOrgUserIdRef.current = undefined;
      resolvedOrgIdRef.current = undefined;
      inFlightOrgIdRef.current = undefined;
      return;
    }
    if (resolvedOrgUserIdRef.current !== userId) {
      resolvedOrgUserIdRef.current = userId;
      resolvedOrgIdRef.current = undefined;
      inFlightOrgIdRef.current = undefined;
    }
    if (!organizationId || !refreshAuth) return;
    if (
      resolvedOrgIdRef.current === organizationId ||
      inFlightOrgIdRef.current === organizationId
    ) {
      return;
    }

    if (
      resolvedOrgIdRef.current === undefined &&
      Array.isArray(entitlements) &&
      entitlements.length > 0
    ) {
      resolvedOrgIdRef.current = organizationId;
      return;
    }

    inFlightOrgIdRef.current = organizationId;
    refreshAuth({ organizationId })
      .then((result) => {
        if (
          resolvedOrgUserIdRef.current === userId &&
          (!result || !("error" in result))
        ) {
          resolvedOrgIdRef.current = organizationId;
        }
      })
      .catch(() => {
        // Non-fatal: the token may still include entitlements if the
        // session was already org-scoped.
      })
      .finally(() => {
        if (inFlightOrgIdRef.current === organizationId) {
          inFlightOrgIdRef.current = undefined;
        }
      });
  }, [userId, organizationId, entitlements, refreshAuth]);

  useEffect(() => {
    accessTokenRef.current = accessToken;
    heldTokenRef.current = { token: accessToken, since: Date.now() };
  }, [accessToken]);

  const isAuthenticated = !!user;

  useEffect(() => {
    setRecovery((current) =>
      current?.context === authContext ? current : null,
    );
    lastRefreshErrorAt.current = 0;
    sessionRecoveryRef.current = null;
  }, [authContext]);

  const reconcileMissingToken = useCallback(async (): Promise<boolean> => {
    if (!user || !refreshAuth) return false;
    const previous = sessionRecoveryRef.current;
    if (
      previous?.userId === user.id &&
      Date.now() - previous.startedAt < 10_000
    ) {
      return previous.pending;
    }

    // Token refresh updates AuthKit's token store, but not its cached user.
    // Reconcile that user before Convex renders the signed-out page. Unlike
    // getAuth, refreshAuth preserves the user on transient request failures.
    const pending = (async () => {
      try {
        const result = await refreshAuth();
        return result !== undefined;
      } catch {
        // A failed session check is not evidence that the user signed out.
        return true;
      }
    })();
    sessionRecoveryRef.current = {
      userId: user.id,
      startedAt: Date.now(),
      pending,
    };
    return pending;
  }, [user, refreshAuth]);

  const startRecovery = useCallback(() => {
    if (authContextRef.current !== authContext) return;
    setRecovery((current) =>
      current?.context === authContext
        ? current
        : { context: authContext, failedToken: accessTokenRef.current },
    );
  }, [authContext]);

  // A token AuthKit fetched on its own restarts recovery at once. The answer to
  // recovery's own request must not: the attempt would cancel itself and ask
  // again, endlessly on a fast clock, where every answer is a new token.
  useEffect(() => {
    if (recoveryRequestRef.current) return;
    setRecovery((current) => current && { ...current });
  }, [accessToken]);

  // A token-store refresh alone does not restart Convex after it has cleared
  // auth: AuthKit's getAccessToken/refresh callbacks have stable identities.
  // Keep transient failures in loading state until a usable token returns (or
  // the session check clears the user). The loading transition makes
  // ConvexProviderWithAuth register auth again without rotating every token.
  useEffect(() => {
    if (!isRecovering) return;
    let cancelled = false;
    let pending = false;
    let clearPendingStep: (() => void) | undefined;
    let refreshMismatchedToken = false;
    let hiddenDesktopFailureCount = 0;
    let visibleRejectionCount = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let nextAttemptAt = lastRefreshErrorAt.current + REFRESH_COOLDOWN_MS;

    const isOffline = () => navigator.onLine === false;
    const retry = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (cancelled || pending) return;
      if (isOffline()) {
        // Event-driven: the `online` listener wakes retry() when connectivity returns.
        return;
      }
      const isHidden = document.visibilityState === "hidden";
      const isDesktop = isTauriEnvironment();
      if (isHidden && !isDesktop) {
        // Event-driven on hidden web tabs: visibility/focus/pageshow wake retry().
        return;
      }
      if (!isHidden && hiddenDesktopFailureCount > 0) {
        hiddenDesktopFailureCount = 0;
        nextAttemptAt = Math.min(
          nextAttemptAt,
          lastRefreshErrorAt.current + REFRESH_COOLDOWN_MS,
        );
      }
      const remainingMs = nextAttemptAt - Date.now();
      if (remainingMs > 0) {
        timer = setTimeout(retry, remainingMs);
        return;
      }
      pending = true;
      const { settle, enterStep, clearStep } = beginConvexAuthRecoveryDecision(
        tokenDecisions,
        authContextRef.current === recovery?.context,
      );
      clearPendingStep = clearStep;
      const requestContext = tokenDecisions.context;
      const setStale = (stale: boolean) =>
        setConvexAuthStaleServerAction(tokenDecisions, requestContext, stale);
      try {
        // AuthKit checks JWT expiry and deduplicates concurrent wake refreshes.
        // The SDK can keep returning an unexpired token after a failed refresh.
        // If reconciling the session left it in place, bypass that cache on the
        // next bounded retry.
        enterStep(refreshMismatchedToken ? "refresh" : "get_access_token");
        const request = observeAuthKitTokenCall(
          refreshMismatchedToken ? refresh : getAccessToken,
          () =>
            !cancelled &&
            authContextRef.current === recovery?.context &&
            tokenDecisions.context === requestContext,
          () => setStale(true),
          tokenDecisions.staleServerActionContext === requestContext,
        );
        recoveryRequestRef.current = request;
        const { token: fetched, requestedAfter } = await withRequestTime(
          request,
          heldTokenRef,
        ).finally(() => {
          if (recoveryRequestRef.current === request)
            recoveryRequestRef.current = null;
        });
        // Any answer ends the streak. One without a usable token may mean the
        // session ended, so its session check keeps the prompt cadence.
        visibleRejectionCount = 0;
        if (cancelled || authContextRef.current !== recovery?.context) {
          settle("context_superseded");
          return;
        }
        // Another account's, session's or organization's token counts as
        // missing, so the session check reconciles AuthKit's committed scope.
        const token = isUsableToken(fetched, requestedAfter)
          ? fetched
          : undefined;
        refreshMismatchedToken = !!fetched && !token;
        if (!token) {
          enterStep("reconcile_session");
          await reconcileMissingToken();
        }
        if (cancelled || authContextRef.current !== recovery?.context) {
          settle("context_superseded");
          return;
        }
        if (token) {
          settle("token");
          setStale(false);
          accessTokenRef.current = token;
          lastRefreshErrorAt.current = 0;
          setRecovery(null);
          return;
        }
        settle("null");
      } catch {
        visibleRejectionCount += 1;
        // A transport/provider failure is not evidence of sign-out.
        settle(
          cancelled || authContextRef.current !== recovery?.context
            ? "context_superseded"
            : "exception_fallback",
        );
      } finally {
        clearPendingStep = undefined;
        pending = false;
      }
      if (!cancelled) {
        const now = Date.now();
        lastRefreshErrorAt.current = now;
        if (isOffline()) {
          nextAttemptAt = now + REFRESH_COOLDOWN_MS;
          return;
        }
        const hiddenAfterAttempt = document.visibilityState === "hidden";
        const desktopAfterAttempt = isTauriEnvironment();
        if (hiddenAfterAttempt && !desktopAfterAttempt) {
          nextAttemptAt = now + REFRESH_COOLDOWN_MS;
          return;
        }
        let delayMs = REFRESH_COOLDOWN_MS;
        if (hiddenAfterAttempt && desktopAfterAttempt) {
          delayMs =
            DESKTOP_HIDDEN_RECOVERY_BACKOFF_MS[
              Math.min(
                hiddenDesktopFailureCount,
                DESKTOP_HIDDEN_RECOVERY_BACKOFF_MS.length - 1,
              )
            ];
          hiddenDesktopFailureCount += 1;
          visibleRejectionCount = 0;
        } else {
          hiddenDesktopFailureCount = 0;
          if (visibleRejectionCount >= PROMPT_RECOVERY_ATTEMPTS)
            delayMs = SLOW_RECOVERY_RETRY_MS;
        }
        nextAttemptAt = now + delayMs;
        timer = setTimeout(retry, delayMs);
      }
    };

    // Leave the slow cadence, but keep the cooldown since the last failure and
    // the hidden Desktop steps.
    const retryPromptly = () => {
      if (visibleRejectionCount >= PROMPT_RECOVERY_ATTEMPTS)
        nextAttemptAt = lastRefreshErrorAt.current + REFRESH_COOLDOWN_MS;
      // Keep -1: the extra first attempt may still be pending.
      visibleRejectionCount = Math.min(visibleRejectionCount, 0);
      void retry();
    };

    // The SDK may have already recovered in the background during cooldown.
    const heldToken = heldTokenRef.current.token;
    if (heldToken && heldToken !== recovery?.failedToken) {
      nextAttemptAt = 0;
      // This attempt is extra: the prompt ones still cover the first minute.
      visibleRejectionCount = -1;
    }
    void retry();
    window.addEventListener("online", retryPromptly);
    window.addEventListener("focus", retryPromptly);
    window.addEventListener("pageshow", retryPromptly);
    document.addEventListener("visibilitychange", retryPromptly);
    retryPromptlyRef.current = retryPromptly;
    return () => {
      cancelled = true;
      recoveryRequestRef.current = null;
      // The SDK call may outlive this effect without a newer token attempt.
      clearPendingStep?.();
      clearTimeout(timer);
      window.removeEventListener("online", retryPromptly);
      window.removeEventListener("focus", retryPromptly);
      window.removeEventListener("pageshow", retryPromptly);
      document.removeEventListener("visibilitychange", retryPromptly);
      retryPromptlyRef.current = undefined;
    };
  }, [
    isRecovering,
    recovery,
    getAccessToken,
    refresh,
    isUsableToken,
    reconcileMissingToken,
    tokenDecisions,
  ]);

  // Token calls post to the current URL, and the proxy lets an ended session's
  // call reach AuthKit only on public pages. A navigation can therefore turn a
  // rejected refresh into a confirmed sign-out.
  useEffect(() => retryPromptlyRef.current?.(), [pathname]);

  const fetchAccessToken = useCallback(
    async ({
      forceRefreshToken,
    }: { forceRefreshToken?: boolean } = {}): Promise<string | null> => {
      const settle = beginConvexAuthTokenDecision(
        tokenDecisions,
        forceRefreshToken ? "forced_refresh" : "ordinary",
        authContextRef.current === authContext,
      );
      if (authContextRef.current !== authContext) {
        settle("context_superseded", false);
        return null;
      }
      if (!user) {
        settle("no_owner", false);
        return null;
      }

      // A cached token is a fallback only for this committed session.
      const usableCachedToken = () =>
        isUsableToken(accessTokenRef.current) ? accessTokenRef.current : null;
      const requestContext = tokenDecisions.context;
      const isCurrentRequest = () =>
        authContextRef.current === authContext &&
        tokenDecisions.context === requestContext;
      const setStale = (stale: boolean) =>
        setConvexAuthStaleServerAction(tokenDecisions, requestContext, stale);
      let answer: AuthKitAnswer | undefined;
      const ask = async (call: typeof getAccessToken) => {
        answer = await withRequestTime(
          observeAuthKitTokenCall(call, isCurrentRequest, () => setStale(true)),
          heldTokenRef,
        );
        return answer.token;
      };
      // Only AuthKit's answer to this very request is judged by its request
      // time. A cached token, or one from another tab, still must not look
      // expired.
      const isUsableAnswer = (token: string) =>
        isUsableToken(
          token,
          token === answer?.token ? answer.requestedAfter : undefined,
        );
      const getObservedAccessToken = () => ask(getAccessToken);
      try {
        let token: string | null | undefined;
        let refreshed = false;
        const refreshOnce = () => {
          refreshed = true;
          return ask(refresh);
        };
        if (forceRefreshToken) {
          // Cooldown: skip refresh if we recently hit an error (e.g., rate limit)
          // to prevent Convex retry loops from hammering the server
          if (Date.now() - lastRefreshErrorAt.current < REFRESH_COOLDOWN_MS) {
            console.log(
              "[Convex Auth] Skipping refresh during cooldown, using cached token",
            );
            const cached = usableCachedToken();
            settle("cooldown_fallback", !!cached);
            return cached;
          }

          // Use new cross-tab coordination if feature flag is enabled
          if (isCrossTabEnabled) {
            // Convex is asking for a fresh token because the current one was
            // rejected. Never hand back that exact rejected token from
            // localStorage for up to 60s; still accept a newer token refreshed
            // by another tab.
            const rejectedToken = accessTokenRef.current;
            const isFreshReplacementToken = (candidate: string) =>
              isUsableToken(candidate) &&
              (!rejectedToken || candidate !== rejectedToken);

            // Coordinate refresh across tabs to avoid redundant API calls.
            const refreshWithLock = async () => {
              const token = await deps.mutex.withLock(async () => {
                // Double-check after acquiring lock - another tab may have refreshed while we waited
                return getFreshSharedTokenWithFallback(
                  refreshOnce,
                  isFreshReplacementToken,
                );
              });
              // If lock timed out, fall back to getAccessToken
              return (
                token ??
                (await getFreshSharedTokenWithFallback(
                  getObservedAccessToken,
                  isFreshReplacementToken,
                ))
              );
            };

            token = await getFreshSharedTokenWithFallback(
              refreshWithLock,
              isFreshReplacementToken,
            );
          } else {
            // Legacy behavior: direct refresh without cross-tab coordination
            token = await refreshOnce();
          }
        } else {
          token = await getObservedAccessToken();
        }
        if (authContextRef.current !== authContext) {
          settle("context_superseded", false);
          return null;
        }
        if (token && !isUsableAnswer(token)) {
          // Ask the current session cookie for a usable token once.
          if (!refreshed) {
            token = await refreshOnce();
            if (authContextRef.current !== authContext) {
              settle("context_superseded", false);
              return null;
            }
          }
          if (token && !isUsableAnswer(token)) {
            // Keep Convex loading while AuthKit recovers a usable token
            // for the committed session.
            startRecovery();
            settle("null", false);
            return null;
          }
        }
        if (!token) {
          const recoveryFailed = await reconcileMissingToken();
          if (authContextRef.current !== authContext) {
            settle("context_superseded", false);
            return null;
          }
          if (recoveryFailed) {
            const cachedToken = usableCachedToken();
            startRecovery();
            settle("cached_fallback", !!cachedToken);
            return cachedToken;
          }
          accessTokenRef.current = undefined;
        } else {
          accessTokenRef.current = token;
          sessionRecoveryRef.current = null;
          setStale(false);
        }
        const returned = token ?? null;
        settle(token ? "token" : "null", !!returned);
        return returned;
      } catch {
        if (authContextRef.current !== authContext) {
          settle("context_superseded", false);
          return null;
        }
        // Preserve the shell while the token is unavailable. Returning an old
        // token alone can leave Convex signed out even after AuthKit recovers.
        lastRefreshErrorAt.current = Date.now();
        startRecovery();
        console.log("[Convex Auth] Using cached token during network issues");
        const cached = usableCachedToken();
        settle("exception_fallback", !!cached);
        return cached;
      }
    },
    [
      user,
      getAccessToken,
      isUsableToken,
      refresh,
      deps.mutex,
      isCrossTabEnabled,
      reconcileMissingToken,
      startRecovery,
      authContext,
      tokenDecisions,
    ],
  );

  return {
    isLoading: isLoading || isRecovering,
    isAuthenticated,
    fetchAccessToken,
  };
}
