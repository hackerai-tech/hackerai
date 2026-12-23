"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ArrowUpRight, Loader2, ShieldAlert, X } from "lucide-react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { Button } from "@/components/ui/button";
import { useGlobalState } from "@/app/contexts/GlobalState";
import {
  HEALTHY_BILLING_FOCUS_THROTTLE_MS,
  hasActiveBillingRecoveryIssue,
  useChatBillingRecoveryStatus,
} from "@/app/hooks/useBillingRecoveryStatus";
import { useCommittedRef } from "@/app/hooks/useLatestRef";
import { useUpgrade } from "@/app/hooks/useUpgrade";
import { isTauriEnvironment } from "@/app/hooks/useTauri";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import { getImmediateCheckoutAuthRecovery } from "@/lib/actions/checkout-auth-recovery";
import { hasCheckoutNavigationHint } from "@/lib/billing/checkout-navigation-guard";
import {
  PLAN_NAMES,
  formatMonthlyPrice,
  parseRecovery,
  type CheckoutAuthRecovery,
} from "./CheckoutAuthRecoveryPanel";

const SURFACE = "chat_notice";
const IMMEDIATE_FLAG = "checkout-auth-immediate";
const HIDDEN_KEY_PREFIX = "hackerai:immediate-checkout-notice:hidden:";
/** Mount and focus reuse a recent answer; chat switches never repeat a lookup. */
const LOOKUP_MAX_AGE_MS = 60_000;
/** A visible offer is rechecked sooner on focus so a paid or replaced one hides. */
const VISIBLE_LOOKUP_MAX_AGE_MS = 10_000;
/** The failure webhook can land after a quick return from Stripe. */
const FOLLOW_UP_DELAYS_MS = [4_000, 12_000] as const;

type Lookup = {
  scope: string;
  recovery: CheckoutAuthRecovery | null;
  checkedAt: number;
};

// Shared by every chat mount in this tab, keyed by account.
let lastLookup: Lookup | null = null;
let inFlight: {
  scope: string;
  promise: Promise<CheckoutAuthRecovery | null | undefined>;
} | null = null;
const followedUpScopes = new Set<string>();
const exposedOffers = new Set<string>();

/** Only an open offer marked immediate by the server is shown here. */
function parseImmediate(value: unknown): CheckoutAuthRecovery | null {
  const recovery = parseRecovery(value);
  return recovery?.immediate === true && recovery.status === "open"
    ? recovery
    : null;
}

/** `undefined` means the lookup failed and the offer is withdrawn. */
function lookupImmediate(
  scope: string,
  maxAgeMs: number,
): Promise<CheckoutAuthRecovery | null | undefined> {
  if (
    lastLookup?.scope === scope &&
    Date.now() - lastLookup.checkedAt < maxAgeMs
  )
    return Promise.resolve(lastLookup.recovery);
  if (inFlight?.scope === scope) return inFlight.promise;
  const promise = getImmediateCheckoutAuthRecovery().then(
    (value: unknown) => {
      const recovery = parseImmediate(value);
      lastLookup = { scope, recovery, checkedAt: Date.now() };
      return recovery;
    },
    () => {
      forgetLookup(scope);
      return undefined;
    },
  );
  const request = { scope, promise };
  inFlight = request;
  void promise.finally(() => {
    if (inFlight === request) inFlight = null;
  });
  return promise;
}

function forgetLookup(scope: string) {
  if (lastLookup?.scope === scope) lastLookup = null;
}

const subscribeLocation = (onChange: () => void) => {
  window.addEventListener("hashchange", onChange);
  window.addEventListener("popstate", onChange);
  return () => {
    window.removeEventListener("hashchange", onChange);
    window.removeEventListener("popstate", onChange);
  };
};
const getPricingOpen = () => window.location.hash === "#pricing";
const subscribeVisibility = (onChange: () => void) => {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
};
const getPageVisible = () => document.visibilityState !== "hidden";
const getServerFalse = () => false;

function isHidden(key: string) {
  try {
    return window.sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function offerProperties(recovery: CheckoutAuthRecovery) {
  return {
    surface: SURFACE,
    requested_plan: recovery.plan,
    checkout_status: recovery.status,
  };
}

/**
 * Compact notice above the composer for a signed-in personal free web account
 * that returned after its bank did not verify a checkout. Read-only until the
 * user clicks; it never redirects, charges, or disables Send.
 */
export function ImmediateCheckoutNotice({
  actionDisabled,
  suppressed,
}: {
  /** Chat work is in flight: opening Stripe would navigate away from it. */
  actionDisabled: boolean;
  /** Another blocking billing surface already owns the chat. */
  suppressed: boolean;
}) {
  const { user, organizationId, loading } = useAuth();
  const analyticsUserId = user?.id;
  const {
    subscription,
    chatModeAccessResolved,
    isCheckingProPlan,
    teamPricingDialogOpen,
  } = useGlobalState();
  const [web] = useState(() => !isTauriEnvironment());
  const eligible =
    web &&
    !loading &&
    !!user &&
    chatModeAccessResolved &&
    !isCheckingProPlan &&
    subscription === "free";
  const scope = eligible && user ? `${user.id}:${organizationId ?? ""}` : null;
  // Same key and interval as the renewal notice, so no extra billing request.
  const billing = useChatBillingRecoveryStatus(eligible, {
    minIntervalMs: HEALTHY_BILLING_FOCUS_THROTTLE_MS,
  });
  const billingHealthy =
    !!scope &&
    billing.scopeKey === scope &&
    billing.data !== undefined &&
    !billing.error &&
    (billing.data.billingAccountAvailable || hasCheckoutNavigationHint()) &&
    !billing.data.hasActiveSubscription &&
    !hasActiveBillingRecoveryIssue(billing.data);
  const lookupScope = billingHealthy ? scope : null;

  const pricingOpen =
    useSyncExternalStore(subscribeLocation, getPricingOpen, getServerFalse) ||
    teamPricingDialogOpen;
  const pageVisible = useSyncExternalStore(
    subscribeVisibility,
    getPageVisible,
    getServerFalse,
  );

  const [answer, setAnswer] = useState<{
    scope: string;
    recovery: CheckoutAuthRecovery | null;
  } | null>(null);
  const recovery = answer && answer.scope === scope ? answer.recovery : null;
  const recoveryRef = useCommittedRef(recovery);
  // A late answer for a previous account or blocked billing is dropped.
  const scopeRef = useCommittedRef(lookupScope);

  const check = useCallback(
    (forScope: string, maxAgeMs: number) =>
      lookupImmediate(forScope, maxAgeMs).then((result) => {
        if (scopeRef.current !== forScope) return result;
        setAnswer((current) =>
          result !== undefined &&
          current?.scope === forScope &&
          current.recovery?.attempt === result?.attempt
            ? current
            : { scope: forScope, recovery: result ?? null },
        );
        return result;
      }),
    [scopeRef],
  );

  // Back can restore the pre-checkout page, including an account with no
  // billing history. Re-read the navigation hint and restart the bounded
  // lookup cycle even when the account and billing data are unchanged.
  const [restoreCount, setRestoreCount] = useState(0);
  useEffect(() => {
    if (!scope) return;
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      forgetLookup(scope);
      followedUpScopes.delete(scope);
      setAnswer(null);
      setRestoreCount((count) => count + 1);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [scope]);

  // Entry: one lookup per account, then a bounded follow-up after a quick
  // return from Stripe in case the failure webhook has not landed yet.
  useEffect(() => {
    if (!lookupScope) return;
    let active = true;
    const timers: ReturnType<typeof setTimeout>[] = [];
    void check(lookupScope, LOOKUP_MAX_AGE_MS).then((result) => {
      if (
        !active ||
        result ||
        followedUpScopes.has(lookupScope) ||
        !hasCheckoutNavigationHint()
      )
        return;
      followedUpScopes.add(lookupScope);
      for (const delay of FOLLOW_UP_DELAYS_MS) {
        timers.push(
          setTimeout(() => {
            if (active && !recoveryRef.current) void check(lookupScope, 0);
          }, delay),
        );
      }
    });
    return () => {
      active = false;
      timers.forEach(clearTimeout);
    };
  }, [check, lookupScope, recoveryRef, restoreCount]);

  // Ordinary refocuses reuse a recent result.
  useEffect(() => {
    if (!lookupScope) return;
    const recheck = () => {
      if (document.visibilityState === "hidden") return;
      void check(
        lookupScope,
        recoveryRef.current ? VISIBLE_LOOKUP_MAX_AGE_MS : LOOKUP_MAX_AGE_MS,
      );
    };
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => {
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, [check, lookupScope, recoveryRef]);

  // Do not leave a stale action on a tab that stays in the foreground.
  useEffect(() => {
    if (!lookupScope || !recovery?.validUntil) return;
    const timer = setTimeout(
      () => {
        forgetLookup(lookupScope);
        setAnswer(null);
      },
      Math.max(0, recovery.validUntil - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [lookupScope, recovery]);

  // Hidden in memory even when session storage is unavailable or throws.
  const [hiddenKeys, setHiddenKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const offerKey =
    lookupScope && recovery ? `${lookupScope}:${recovery.attempt}` : null;
  const hiddenKey = offerKey ? `${HIDDEN_KEY_PREFIX}${offerKey}` : null;
  const hidden =
    !!hiddenKey && (hiddenKeys.has(hiddenKey) || isHidden(hiddenKey));
  const encountered =
    !!offerKey && !!recovery && !hidden && !suppressed && !pricingOpen;

  // Both arms record the return when the notice would be on screen.
  useEffect(() => {
    if (!encountered || !pageVisible || !offerKey || !recovery) return;
    if (exposedOffers.has(offerKey)) return;
    exposedOffers.add(offerKey);
    captureQueuedAuthenticatedEvent({
      event: "checkout_auth_immediate_return",
      properties: {
        [`$feature/${IMMEDIATE_FLAG}`]: recovery.variant,
        variant: recovery.variant,
        ...offerProperties(recovery),
      },
      dedupeKey: `${SURFACE}:${recovery.attempt}`,
      userId: analyticsUserId,
    });
    if (recovery.variant === "test")
      captureQueuedAuthenticatedEvent({
        event: "checkout_auth_immediate_shown",
        properties: offerProperties(recovery),
        dedupeKey: `${SURFACE}:${recovery.attempt}`,
        userId: analyticsUserId,
      });
  }, [analyticsUserId, encountered, offerKey, pageVisible, recovery]);

  if (
    !encountered ||
    !recovery ||
    recovery.variant !== "test" ||
    !lookupScope ||
    !offerKey ||
    !hiddenKey
  )
    return null;

  return (
    <ImmediateCheckoutNoticePanel
      // A new offer starts with no in-flight or stale state.
      key={offerKey}
      recovery={recovery}
      actionDisabled={actionDisabled}
      analyticsUserId={analyticsUserId}
      onStale={() => forgetLookup(lookupScope)}
      onDismiss={() => {
        // Hidden for this tab session only, for this exact offer.
        try {
          window.sessionStorage.setItem(hiddenKey, "1");
        } catch {}
        setHiddenKeys((keys) => new Set(keys).add(hiddenKey));
      }}
    />
  );
}

function ImmediateCheckoutNoticePanel({
  recovery,
  actionDisabled,
  analyticsUserId,
  onStale,
  onDismiss,
}: {
  recovery: CheckoutAuthRecovery;
  actionDisabled: boolean;
  analyticsUserId?: string;
  onStale: () => void;
  onDismiss: () => void;
}) {
  const { upgradeLoading, handleUpgrade } = useUpgrade();
  const [phase, setPhase] = useState<"idle" | "opening" | "stale">("idle");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const reset = (event: PageTransitionEvent) => {
      if (event.persisted) setPhase("idle");
    };
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);
  const planName = PLAN_NAMES[recovery.plan];
  const opening = phase === "opening";

  const continueToStripe = async () => {
    if (phase !== "idle" || actionDisabled || upgradeLoading) return;
    setPhase("opening");
    captureQueuedAuthenticatedEvent({
      event: "checkout_auth_immediate_clicked",
      properties: offerProperties(recovery),
      dedupeKey: `${SURFACE}:${recovery.attempt}`,
      sendInstantly: true,
      userId: analyticsUserId,
    });
    try {
      const result = await handleUpgrade(
        recovery.plan,
        undefined,
        undefined,
        "free",
        {
          source: "checkout_auth_immediate",
          surface: SURFACE,
          authRecoveryAttempt: recovery.attempt,
        },
      );
      if (!mounted.current) return;
      // Leaving for Stripe: keep the progress state until the page unloads.
      if (result.navigationStarted) return;
      if (result.authRecoveryStale) {
        onStale();
        setPhase("stale");
        return;
      }
      setPhase("idle");
    } catch {
      // The checkout hook already reported the failure.
      if (mounted.current) setPhase("idle");
    }
  };

  return (
    <section
      aria-label="Payment verification"
      data-testid="immediate-checkout-notice"
      className="mb-2 flex items-start gap-2.5 rounded-[22px] border border-black/8 bg-input-chat py-3 pr-1.5 pl-3.5 text-sm sm:items-center sm:py-2 sm:pr-2 dark:border-border"
    >
      <ShieldAlert
        aria-hidden="true"
        className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 sm:mt-0 dark:text-amber-400"
      />
      {phase === "stale" ? (
        <p role="status" className="min-w-0 flex-1 leading-5 text-foreground">
          This checkout can’t be resumed.
        </p>
      ) : (
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2 sm:flex-row sm:items-center sm:gap-2.5">
          <p className="flex min-w-0 flex-1 flex-wrap gap-x-1.5 leading-5">
            <span className="text-foreground">
              Your bank needs to verify your {planName} payment.
            </span>
            <span className="whitespace-nowrap text-muted-foreground">
              {formatMonthlyPrice(recovery.amountCents)} USD / month
            </span>
          </p>
          <Button
            size="sm"
            className="h-8 shrink-0 px-3.5 text-[13px] sm:h-7 sm:px-3 sm:text-xs"
            aria-busy={opening || undefined}
            disabled={opening || actionDisabled || upgradeLoading}
            title={
              actionDisabled
                ? "Available when the response finishes"
                : undefined
            }
            onClick={() => void continueToStripe()}
          >
            {opening ? (
              <>
                <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                Opening…
              </>
            ) : (
              <>
                Verify or change card
                <ArrowUpRight aria-hidden="true" />
              </>
            )}
          </Button>
        </div>
      )}
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Hide payment verification notice"
        className="flex h-8 w-8 shrink-0 -translate-y-1.5 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:h-7 sm:w-7 sm:translate-y-0"
      >
        <X aria-hidden="true" className="h-4 w-4" />
      </button>
    </section>
  );
}
