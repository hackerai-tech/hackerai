"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Loader2,
  ShieldAlert,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import type { PendingUltraUpgrade } from "@/lib/billing/api-types";
import {
  BillingRequestError,
  markSubscriptionStatusDirty,
  resumePendingUltraUpgrade,
} from "@/lib/billing/client";
import { openSubscriptionCheckout } from "@/app/hooks/useTauri";

const FROM_PLAN_NAMES: Record<PendingUltraUpgrade["fromTier"], string> = {
  pro: "Pro",
  "pro-plus": "Pro+",
};

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

/** Local deadline; the year only when it differs from today's. */
function formatDeadline(ms: number) {
  const sameYear = new Date(ms).getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(undefined, {
    year: sameYear ? undefined : "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(ms);
}

function describeUltraOffer(offer: PendingUltraUpgrade) {
  const monthly = offer.plan === "ultra-monthly-plan";
  return {
    verify: offer.action === "authenticate",
    interval: monthly ? "monthly" : "annual",
    billed: monthly ? "Billed monthly." : "Billed annually.",
    amount: `${usd.format(offer.amountRemaining / 100)} USD`,
    deadline: formatDeadline(offer.expiresAt),
    fromPlan: FROM_PLAN_NAMES[offer.fromTier],
  };
}

const eventProperties = (surface: string, offer: PendingUltraUpgrade) => ({
  surface,
  plan: offer.plan,
  action: offer.action,
});

// In memory only, so chat switches that remount the notice record one exposure.
const shownOffers = new Set<string>();

/** Records one exposure per offer and surface; never the invoice or its URL. */
function useShownEvent(surface: string, offer: PendingUltraUpgrade) {
  const { invoiceId, plan, action } = offer;
  useEffect(() => {
    const key = `${surface}:${invoiceId}`;
    if (shownOffers.has(key)) return;
    if (
      captureAuthenticatedEvent("ultra_upgrade_recovery_shown", {
        surface,
        plan,
        action,
      })
    )
      shownOffers.add(key);
  }, [surface, invoiceId, plan, action]);
}

/** Expires the offer in a tab that stays open past Stripe's deadline. */
function useExpired(expiresAt: number) {
  const [expired, setExpired] = useState(() => expiresAt <= Date.now());
  useEffect(() => {
    if (expired) return;
    const timer = setTimeout(
      () => setExpired(true),
      // Offers last about a day; clamp to setTimeout's 32-bit limit anyway.
      Math.min(Math.max(0, expiresAt - Date.now()), 2_147_483_647),
    );
    return () => clearTimeout(timer);
  }, [expired, expiresAt]);
  return expired;
}

type ResumePhase = "idle" | "opening" | "failed" | "stale";

/**
 * Reopens the existing upgrade invoice on Stripe. Only an explicit click starts
 * it; a stale offer (409) is never retried or replaced by a new upgrade.
 */
function useResumeUltra({
  offer,
  surface,
  blocked,
  onOpenedInBrowser,
  onStale,
}: {
  offer: PendingUltraUpgrade;
  surface: string;
  /** Read when the link arrives: chat work may have started meanwhile. */
  blocked?: boolean;
  onOpenedInBrowser?: () => void;
  onStale: () => void;
}) {
  const [phase, setPhase] = useState<ResumePhase>("idle");
  const busy = useRef(false);
  const mounted = useRef(true);
  const blockedRef = useRef(blocked);
  useLayoutEffect(() => {
    blockedRef.current = blocked;
  }, [blocked]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Back from Stripe can restore this page mid-"Opening…".
  useEffect(() => {
    const reset = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      busy.current = false;
      setPhase("idle");
    };
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);

  const resume = async () => {
    if (busy.current || blockedRef.current) return;
    busy.current = true;
    setPhase("opening");
    captureAuthenticatedEvent(
      "ultra_upgrade_recovery_clicked",
      eventProperties(surface, offer),
    );
    try {
      const url = await resumePendingUltraUpgrade(offer);
      // Unmounted, account switched, or chat work started: never navigate.
      if (!mounted.current) return;
      if (blockedRef.current) {
        busy.current = false;
        setPhase("idle");
        return;
      }
      markSubscriptionStatusDirty();
      const openedInBrowser = await openSubscriptionCheckout(url, {
        nextStep:
          "Finish paying the invoice in your browser, then return here.",
      });
      // The web app is navigating away; keep showing progress until it does.
      if (!openedInBrowser || !mounted.current) return;
      busy.current = false;
      setPhase("idle");
      onOpenedInBrowser?.();
    } catch (error) {
      if (!mounted.current) return;
      busy.current = false;
      if (error instanceof BillingRequestError && error.status === 409) {
        setPhase("stale");
        onStale();
      } else {
        setPhase("failed");
      }
    }
  };

  return { phase, resume };
}

function ResumeLabel({
  phase,
  verify,
}: {
  phase: ResumePhase;
  verify: boolean;
}) {
  if (phase === "opening")
    return (
      <>
        <Loader2 aria-hidden="true" className="animate-spin" />
        Opening…
      </>
    );
  if (phase === "failed") return <>Try again</>;
  return (
    <>
      {verify ? "Verify on Stripe" : "Pay on Stripe"}
      <ArrowUpRight aria-hidden="true" />
    </>
  );
}

/**
 * Compact chat notice for a Pro or Pro+ subscriber whose Ultra upgrade still
 * awaits payment. Non-blocking: it never disables Send or charges anything.
 */
export function PendingUltraUpgradeNotice({
  offer,
  actionDisabled,
  onDismiss,
  onStale,
}: {
  offer: PendingUltraUpgrade;
  actionDisabled: boolean;
  onDismiss: () => void;
  onStale: () => void;
}) {
  const expired = useExpired(offer.expiresAt);
  const { phase, resume } = useResumeUltra({
    offer,
    surface: "chat_notice",
    blocked: actionDisabled,
    onStale,
  });
  if (expired || phase === "stale") return null;
  return (
    <ShownPendingUltraUpgradeNotice
      offer={offer}
      actionDisabled={actionDisabled}
      phase={phase}
      onResume={() => void resume()}
      onDismiss={onDismiss}
    />
  );
}

function ShownPendingUltraUpgradeNotice({
  offer,
  actionDisabled,
  phase,
  onResume,
  onDismiss,
}: {
  offer: PendingUltraUpgrade;
  actionDisabled: boolean;
  phase: ResumePhase;
  onResume: () => void;
  onDismiss: () => void;
}) {
  useShownEvent("chat_notice", offer);
  const { verify, interval, amount, deadline, fromPlan } =
    describeUltraOffer(offer);
  const Icon = verify ? ShieldAlert : AlertTriangle;
  return (
    <section
      aria-label="Ultra upgrade payment"
      data-testid="ultra-upgrade-notice"
      className="mb-2 flex items-start gap-2.5 rounded-[22px] border border-black/8 bg-input-chat py-3 pr-1.5 pl-3.5 text-sm sm:items-center sm:py-2 sm:pr-2 dark:border-border"
    >
      <Icon
        aria-hidden="true"
        className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 sm:mt-0 dark:text-amber-400"
      />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2 sm:flex-row sm:items-center sm:gap-2.5">
        <div className="min-w-0 flex-1 leading-5">
          <p className="text-foreground">
            {offer.action === "retry_authentication"
              ? `Bank verification failed for Ultra ${interval}. Re-enter your card on Stripe.`
              : verify
                ? `Your bank needs to verify your Ultra ${interval} upgrade.`
                : `Your Ultra ${interval} upgrade payment didn’t go through.`}
          </p>
          {phase === "failed" && <p role="status">Couldn’t open Stripe.</p>}
          <p className="flex flex-wrap gap-x-1.5 text-muted-foreground">
            <span className="sm:whitespace-nowrap">
              {amount} due by {deadline}.
            </span>
            <span className="sm:whitespace-nowrap">
              You stay on {fromPlan} until it’s paid.
            </span>
          </p>
        </div>
        <Button
          size="sm"
          className="h-8 shrink-0 px-3.5 text-[13px] sm:h-7 sm:px-3 sm:text-xs"
          aria-busy={phase === "opening" || undefined}
          disabled={phase === "opening" || actionDisabled}
          title={
            actionDisabled ? "Available when the response finishes" : undefined
          }
          onClick={onResume}
        >
          <ResumeLabel phase={phase} verify={verify} />
        </Button>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Hide Ultra upgrade payment notice"
        className="flex h-8 w-8 shrink-0 -translate-y-1.5 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:h-7 sm:w-7 sm:translate-y-0"
      >
        <X aria-hidden="true" className="h-4 w-4" />
      </button>
    </section>
  );
}

/**
 * Replaces the upgrade dialog's charge preview and footer while the same
 * Ultra upgrade awaits payment, so a second upgrade cannot be confirmed.
 */
export function PendingUltraUpgradeDialogContent({
  offer,
  surface,
  onClose,
  onOpenedInBrowser,
}: {
  offer: PendingUltraUpgrade;
  surface: string;
  onClose: () => void;
  onOpenedInBrowser: () => void;
}) {
  useShownEvent(surface, offer);
  const expired = useExpired(offer.expiresAt);
  const { phase, resume } = useResumeUltra({
    offer,
    surface,
    onOpenedInBrowser,
    onStale: () => {},
  });
  const { verify, billed, amount, deadline, fromPlan } =
    describeUltraOffer(offer);
  const Icon = verify ? ShieldAlert : AlertTriangle;
  const unavailable = expired || phase === "stale";
  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <div className="border-b pb-4">
          <div className="text-lg font-medium">HackerAI Ultra subscription</div>
          <div className="mt-1 text-sm text-muted-foreground">
            {billed} You stay on {fromPlan} until it’s paid.
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b pb-4 text-xl font-semibold">
          <span>Amount due</span>
          <span className="whitespace-nowrap tabular-nums">{amount}</span>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b pb-4 text-base">
          <span className="font-medium">Pay by</span>
          <span className="sm:whitespace-nowrap">{deadline}</span>
        </div>
      </div>
      <p
        role={unavailable || phase === "failed" ? "status" : undefined}
        className="flex items-start gap-2 text-sm text-foreground"
      >
        <Icon
          aria-hidden="true"
          className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
        />
        {unavailable
          ? "This upgrade changed. Close and reopen to see current details."
          : phase === "failed"
            ? "Couldn’t open Stripe. Try again."
            : offer.action === "retry_authentication"
              ? "Bank verification failed. Re-enter your card on Stripe to try again."
              : verify
                ? "Your bank needs to verify this payment."
                : "Your last payment attempt failed. Pay with this or another card."}
      </p>
      <div className="flex flex-wrap items-center justify-end gap-3">
        <Button
          variant="outline"
          size="lg"
          onClick={onClose}
          className="w-full sm:w-auto sm:px-8"
        >
          Cancel
        </Button>
        <Button
          size="lg"
          className="w-full sm:w-auto sm:px-6"
          aria-busy={phase === "opening" || undefined}
          disabled={phase === "opening" || unavailable}
          onClick={() => void resume()}
        >
          <ResumeLabel phase={phase} verify={verify} />
        </Button>
      </div>
    </div>
  );
}
