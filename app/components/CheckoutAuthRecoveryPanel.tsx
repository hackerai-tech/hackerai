"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, Loader2, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  captureAuthenticatedEvent,
  captureQueuedAuthenticatedEvent,
} from "@/lib/analytics/client";
import { getCheckoutAuthRecovery } from "@/lib/actions/checkout-auth-recovery";
import type { CheckoutAuthRecoveryView } from "@/lib/billing/checkout-auth-retry";
import { hasCheckoutNavigationHint } from "@/lib/billing/checkout-navigation-guard";
import type { CheckoutAuthRecoveryPlan } from "@/lib/billing/checkout-auth-recovery";
import { checkoutAuthExposure } from "@/lib/experiments/checkout-auth-recovery";
import { isTauriEnvironment } from "../hooks/useTauri";
import type { UpgradeResult } from "../hooks/useUpgrade";

export const PLAN_NAMES = {
  "pro-monthly-plan": "Pro",
  "pro-plus-monthly-plan": "Pro+",
  "ultra-monthly-plan": "Ultra",
} as const satisfies Record<CheckoutAuthRecoveryPlan, string>;

/** `attempt` is an opaque server token, only ever sent back to /api/subscribe. */
export type CheckoutAuthRecovery = CheckoutAuthRecoveryView;

/** Anything unexpected from the lookup is treated as "no recovery". */
export function parseRecovery(value: unknown): CheckoutAuthRecovery | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (r.variant !== "control" && r.variant !== "test") return null;
  if (typeof r.plan !== "string" || !Object.hasOwn(PLAN_NAMES, r.plan))
    return null;
  if (
    typeof r.amountCents !== "number" ||
    !Number.isInteger(r.amountCents) ||
    r.amountCents <= 0
  )
    return null;
  if (typeof r.attempt !== "string" || !r.attempt) return null;
  if (r.status !== "open" && r.status !== "expired") return null;
  return value as CheckoutAuthRecovery;
}

/** Plan and status only, named like the exposure; never the attempt or IDs. */
function recoveryEventProperties(recovery: CheckoutAuthRecovery) {
  return {
    surface: "pricing_dialog",
    requested_plan: recovery.plan,
    checkout_status: recovery.status,
  };
}

export function formatMonthlyPrice(amountCents: number) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: amountCents % 100 === 0 ? 0 : 2,
  }).format(amountCents / 100);
}

type ContinueRecovery = (
  recovery: CheckoutAuthRecovery,
) => Promise<UpgradeResult | undefined>;

/**
 * Checkout-authentication recovery for the pricing dialog. Mount only while
 * the dialog is open for an eligible signed-in personal free account, keyed by
 * that account, so closing or switching accounts discards any pending lookup.
 * The lookup is read-only; Stripe is reached only through an explicit click.
 */
export function CheckoutAuthRecoveryOffer({
  hasBillingAccount,
  onContinue,
  busy,
  analyticsUserId,
}: {
  onContinue: ContinueRecovery;
  hasBillingAccount: boolean;
  /** Another checkout from this dialog is already starting. */
  busy: boolean;
  /** Authenticated owner, available before the analytics provider commits it. */
  analyticsUserId?: string;
}) {
  // Desktop keeps its current checkout handling.
  const [web] = useState(() => !isTauriEnvironment());
  const [recovery, setRecovery] = useState<CheckoutAuthRecovery | null>(null);
  const [lookup, setLookup] = useState(0);
  const exposed = useRef(false);

  useEffect(() => {
    if (!web || (!hasBillingAccount && !hasCheckoutNavigationHint())) return;
    let current = true;
    getCheckoutAuthRecovery().then(
      (value: unknown) => {
        if (current) setRecovery(parseRecovery(value));
      },
      // Unavailable lookups fall back to the normal pricing dialog.
      () => {
        if (current) setRecovery(null);
      },
    );
    return () => {
      current = false;
    };
  }, [web, lookup, hasBillingAccount]);

  // Back from Stripe via the back/forward cache: the earlier answer may be stale.
  useEffect(() => {
    if (!web) return;
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setRecovery(null);
      setLookup((n) => n + 1);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [web]);

  useEffect(() => {
    if (!recovery || exposed.current) return;
    if (document.visibilityState === "hidden") {
      function onVisible() {
        if (document.visibilityState === "visible") recordExposure();
      }
      document.addEventListener("visibilitychange", onVisible);
      return () => document.removeEventListener("visibilitychange", onVisible);
    }
    recordExposure();

    function recordExposure() {
      if (!recovery || exposed.current) return;
      exposed.current = true;
      if (recovery.immediate) {
        captureQueuedAuthenticatedEvent({
          event: "checkout_auth_immediate_shown",
          properties: recoveryEventProperties(recovery),
          dedupeKey: `pricing_dialog:${recovery.attempt}`,
          userId: analyticsUserId,
        });
        return;
      }
      captureAuthenticatedEvent(
        "checkout_auth_recovery_exposure",
        checkoutAuthExposure(
          recovery.variant,
          "pricing_dialog",
          recovery.plan,
          recovery.status,
        ),
      );
      if (recovery.variant === "test") {
        captureAuthenticatedEvent(
          "checkout_auth_recovery_shown",
          recoveryEventProperties(recovery),
        );
      }
    }
  }, [analyticsUserId, recovery]);

  if (!recovery || recovery.variant !== "test") return null;
  return (
    <CheckoutAuthRecoveryPanel
      key={lookup}
      recovery={recovery}
      busy={busy}
      onContinue={onContinue}
      analyticsUserId={analyticsUserId}
    />
  );
}

export function CheckoutAuthRecoveryPanel({
  recovery,
  busy,
  onContinue,
  analyticsUserId,
}: {
  recovery: CheckoutAuthRecovery;
  busy: boolean;
  onContinue: ContinueRecovery;
  analyticsUserId?: string;
}) {
  const [phase, setPhase] = useState<"idle" | "opening" | "stale">("idle");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const titleId = useId();
  const planId = useId();
  const planName = PLAN_NAMES[recovery.plan];

  const continueToStripe = async () => {
    if (phase !== "idle" || busy) return;
    setPhase("opening");
    if (recovery.immediate) {
      captureQueuedAuthenticatedEvent({
        event: "checkout_auth_immediate_clicked",
        properties: recoveryEventProperties(recovery),
        dedupeKey: `pricing_dialog:${recovery.attempt}`,
        userId: analyticsUserId,
        sendInstantly: true,
      });
    } else {
      captureAuthenticatedEvent(
        "checkout_auth_recovery_clicked",
        recoveryEventProperties(recovery),
      );
    }
    try {
      const result = await onContinue(recovery);
      if (!mounted.current) return;
      // Leaving for Stripe: keep the progress state until the page unloads.
      if (result?.navigationStarted) return;
      setPhase(result?.authRecoveryStale ? "stale" : "idle");
    } catch {
      // The checkout hook already reported the failure.
      if (mounted.current) setPhase("idle");
    }
  };

  if (phase === "stale") {
    return (
      <section
        aria-labelledby={titleId}
        className="flex items-start gap-3 rounded-xl border border-border p-4 text-sm sm:p-5"
      >
        <ShieldAlert
          aria-hidden="true"
          className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground"
        />
        <div role="status" className="min-w-0 space-y-1.5">
          <h3 id={titleId} className="text-base font-semibold text-foreground">
            This checkout can’t be resumed
          </h3>
          <p className="text-muted-foreground">
            Check your subscription status before starting another checkout.
          </p>
        </div>
      </section>
    );
  }

  const opening = phase === "opening";
  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col gap-4 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm sm:p-5 md:flex-row md:items-center md:gap-6"
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <ShieldAlert
          aria-hidden="true"
          className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400"
        />
        <div className="min-w-0 space-y-1.5">
          <h3 id={titleId} className="text-base font-semibold text-foreground">
            Your bank needs to verify your {planName} payment
          </h3>
          <p className="text-muted-foreground">
            {recovery.status === "expired"
              ? `That checkout expired before verification, so ${planName} hasn’t started. Continue to Stripe to verify with your bank or use a different card.`
              : `Verification wasn’t completed, so ${planName} hasn’t started. Return to Stripe to verify with your bank or use a different card.`}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 flex-col gap-3 md:flex-row md:items-center md:gap-5">
        <p id={planId} className="pl-8 font-medium text-foreground md:pl-0">
          {planName} · {formatMonthlyPrice(recovery.amountCents)} USD / month
        </p>
        <Button
          className="h-10 w-full md:h-9 md:w-auto"
          aria-describedby={planId}
          aria-busy={opening || undefined}
          disabled={opening || busy}
          onClick={() => void continueToStripe()}
        >
          {opening ? (
            <>
              <Loader2 aria-hidden="true" className="animate-spin" />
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
    </section>
  );
}
