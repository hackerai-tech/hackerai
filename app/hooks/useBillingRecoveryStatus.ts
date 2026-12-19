import { useCallback, useEffect } from "react";
import useSWR, { useSWRConfig } from "swr";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { useLatestRef } from "@/app/hooks/useLatestRef";
import type { SubscriptionCancellationStatus } from "@/lib/billing/api-types";
import {
  BillingRequestError,
  BILLING_STATUS_DIRTY_EVENT,
  getSubscriptionCancellationStatus,
} from "@/lib/billing/client";

/** Healthy accounts recheck billing on tab focus at most every 30 minutes. */
export const HEALTHY_BILLING_FOCUS_THROTTLE_MS = 30 * 60_000;
/** Active payment-recovery surfaces recheck on tab focus every 30 seconds. */
export const ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS = 30_000;

export function hasActiveBillingRecoveryIssue(
  status: SubscriptionCancellationStatus | undefined,
): boolean {
  return Boolean(
    status?.renewalPaymentRequired ||
    status?.checkoutRequiresReview ||
    status?.subscriptionStatus === "past_due" ||
    status?.subscriptionStatus === "unpaid",
  );
}

function isConfirmedHealthyBillingStatus(
  status: SubscriptionCancellationStatus | undefined,
  error: unknown,
): boolean {
  return (
    status !== undefined &&
    !error &&
    !hasActiveBillingRecoveryIssue(status) &&
    // A pending upgrade invoice, or a failed lookup for one, refreshes on the
    // active-issue interval.
    !status.pendingUltraUpgrade &&
    !status.upgradeLookupUnavailable
  );
}

function hasImmediateBillingRefreshQueryParam(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const params = new URLSearchParams(window.location.search);
    return (
      params.get("billing-recovery-return") === "1" ||
      params.get("refresh") === "entitlements"
    );
  } catch {
    return false;
  }
}

// Per-SWR-cache maps so sibling hooks sharing one scope deduplicate focus
// revalidation and fresh-bypass hints without leaking across test caches.
const lastCheckByCache = new WeakMap<object, Map<string, number>>();
const freshBypassByCache = new WeakMap<object, Set<string>>();

function getScopeTimestampMap(cache: object): Map<string, number> {
  let map = lastCheckByCache.get(cache);
  if (!map) {
    map = new Map();
    lastCheckByCache.set(cache, map);
  }
  return map;
}

function getFreshBypassSet(cache: object): Set<string> {
  let set = freshBypassByCache.get(cache);
  if (!set) {
    set = new Set();
    freshBypassByCache.set(cache, set);
  }
  return set;
}

/** Only checks billing on an open billing surface, scoped to the current account. */
export function useBillingRecoveryStatus(enabled: boolean) {
  const { user, organizationId, loading } = useAuth();
  const { cache } = useSWRConfig();
  const scope = enabled && user && !loading ? user.id : null;
  const scopeKey = scope ? `${scope}:${organizationId ?? ""}` : null;
  const trackingKey = scopeKey ? `billing-recovery:${scopeKey}` : null;
  const immediateRefresh = hasImmediateBillingRefreshQueryParam();

  const swr = useSWR(
    scope ? ["billing-recovery", scope, organizationId ?? null] : null,
    async () => {
      if (trackingKey) {
        getScopeTimestampMap(cache).set(trackingKey, Date.now());
      }
      const forceFresh =
        (trackingKey ? getFreshBypassSet(cache).delete(trackingKey) : false) ||
        hasImmediateBillingRefreshQueryParam();
      return getSubscriptionCancellationStatus(
        forceFresh ? { fresh: true } : undefined,
      );
    },
    {
      dedupingInterval: immediateRefresh
        ? 0
        : ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS,
      refreshInterval: 0,
      shouldRetryOnError: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: true,
    },
  );

  const dataRef = useLatestRef(swr.data);
  const errorRef = useLatestRef(swr.error);
  const mutateRef = useLatestRef(swr.mutate);

  useEffect(() => {
    if (!trackingKey || typeof window === "undefined") return;
    const onFocus = () => {
      const immediate = hasImmediateBillingRefreshQueryParam();
      const confirmedHealthy = isConfirmedHealthyBillingStatus(
        dataRef.current,
        errorRef.current,
      );
      const throttleMs = immediate
        ? 0
        : confirmedHealthy
          ? HEALTHY_BILLING_FOCUS_THROTTLE_MS
          : ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS;
      const timestamps = getScopeTimestampMap(cache);
      const now = Date.now();
      const lastCheckedAt = timestamps.get(trackingKey) ?? 0;
      if (now - lastCheckedAt < throttleMs) return;
      timestamps.set(trackingKey, now);
      if (immediate || !confirmedHealthy) {
        getFreshBypassSet(cache).add(trackingKey);
      }
      void mutateRef.current();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [cache, dataRef, errorRef, mutateRef, trackingKey]);

  return swr;
}

async function getChatRecoveryStatus(options?: { fresh?: boolean }) {
  try {
    return await getSubscriptionCancellationStatus(
      options?.fresh ? { fresh: true } : undefined,
    );
  } catch (error) {
    // Free accounts commonly have no billing account. A failed lookup or a
    // forbidden organization must not be mistaken for exhausted paid usage.
    if (
      error instanceof BillingRequestError &&
      error.status === 404 &&
      error.message === "No billing account found for this organization"
    ) {
      return { hasActiveSubscription: false, cancelAtPeriodEnd: false };
    }
    throw error;
  }
}

/**
 * Chat billing status shared by blocked-chat recovery and the early renewal
 * notice. One key per user and organization: a scope change starts from no
 * data instead of showing the previous account's status. Never polls; each
 * caller bounds its own mount/focus checks, while active payment issues or
 * recovery/checkout returns always revalidate promptly.
 */
export function useChatBillingRecoveryStatus(
  enabled: boolean,
  {
    minIntervalMs = ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS,
  }: { minIntervalMs?: number } = {},
) {
  const { user, organizationId, loading } = useAuth();
  const { cache } = useSWRConfig();
  const scope = enabled && user && !loading ? user.id : null;
  const scopeKey = scope ? `${scope}:${organizationId ?? ""}` : null;
  const trackingKey = scopeKey ? `chat-billing-recovery:${scopeKey}` : null;
  const immediateRefresh = hasImmediateBillingRefreshQueryParam();

  const swr = useSWR(
    scope ? ["chat-billing-recovery", scope, organizationId ?? null] : null,
    async () => {
      if (trackingKey) {
        getScopeTimestampMap(cache).set(trackingKey, Date.now());
      }
      const forceFresh =
        (trackingKey ? getFreshBypassSet(cache).delete(trackingKey) : false) ||
        hasImmediateBillingRefreshQueryParam();
      return getChatRecoveryStatus(forceFresh ? { fresh: true } : undefined);
    },
    {
      // Keep SWR's internal deduping window bounded to the active recovery
      // interval so a first fetch that resolves to an active payment issue or
      // error never pins FETCH[key] for 30 minutes across remounts.
      dedupingInterval: immediateRefresh
        ? 0
        : Math.min(minIntervalMs, ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS),
      revalidateIfStale: false,
      refreshInterval: 0,
      shouldRetryOnError: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: true,
    },
  );

  const dataRef = useLatestRef(swr.data);
  const errorRef = useLatestRef(swr.error);
  const mutateRef = useLatestRef(swr.mutate);

  const checkFresh = useCallback(() => {
    if (trackingKey) {
      getScopeTimestampMap(cache).set(trackingKey, Date.now());
      getFreshBypassSet(cache).add(trackingKey);
    }
    return mutateRef.current();
  }, [cache, mutateRef, trackingKey]);

  useEffect(() => {
    if (!trackingKey || typeof window === "undefined") return;
    const maybeRevalidate = () => {
      const immediate = hasImmediateBillingRefreshQueryParam();
      const confirmedHealthy = isConfirmedHealthyBillingStatus(
        dataRef.current,
        errorRef.current,
      );
      const throttleMs = immediate
        ? 0
        : confirmedHealthy
          ? minIntervalMs
          : Math.min(minIntervalMs, ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS);
      const timestamps = getScopeTimestampMap(cache);
      const now = Date.now();
      const lastCheckedAt = timestamps.get(trackingKey) ?? 0;
      if (now - lastCheckedAt < throttleMs) return;
      timestamps.set(trackingKey, now);
      if (immediate || !confirmedHealthy) {
        getFreshBypassSet(cache).add(trackingKey);
      }
      void mutateRef.current();
    };

    // SWR already runs the initial fetch when cached data is undefined; for
    // remounts with cached data, enforce the confirmed-healthy vs active-issue
    // interval so active payment notices refresh within 30s on route return.
    if (dataRef.current !== undefined) {
      maybeRevalidate();
    }
    // Leaving for Stripe: the next return (focus, or Back restoring this page
    // from the back/forward cache) rechecks fresh instead of waiting.
    const onDirty = () => {
      getScopeTimestampMap(cache).delete(trackingKey);
      getFreshBypassSet(cache).add(trackingKey);
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) maybeRevalidate();
    };

    window.addEventListener("focus", maybeRevalidate);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener(BILLING_STATUS_DIRTY_EVENT, onDirty);
    return () => {
      window.removeEventListener("focus", maybeRevalidate);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener(BILLING_STATUS_DIRTY_EVENT, onDirty);
    };
  }, [cache, dataRef, errorRef, minIntervalMs, mutateRef, trackingKey]);

  return {
    ...swr,
    checkFresh,
    authLoading: loading,
    user,
    scopeKey,
  };
}
