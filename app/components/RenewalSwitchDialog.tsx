"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useCommittedRef } from "@/app/hooks/useLatestRef";
import { rememberRenewalSwitch } from "@/app/hooks/usePendingRenewalSwitch";
import { useUpgrade } from "@/app/hooks/useUpgrade";
import {
  downgradeSubscription,
  getSubscriptionCancellationStatus,
  markSubscriptionStatusDirty,
} from "@/lib/billing/client";
import { PRO_PLUS_SHARE_OF_ULTRA_USAGE_PERCENT } from "@/lib/billing/plan-price";
import {
  onOpenRenewalSwitch,
  type RenewalSwitchRequest,
} from "@/lib/billing/renewal-switch-dialog";
import { RETENTION_DOWNGRADE_CHECKOUT_SOURCE } from "@/lib/billing/retention-offers";

type Phase = "confirm" | "switching" | "checkout";

/**
 * True when Ultra is gone even though the request failed, for example after a
 * lost response. The customer then needs checkout, not another cancellation.
 */
async function ultraAlreadyCanceled(): Promise<boolean> {
  try {
    const status = await getSubscriptionCancellationStatus({ fresh: true });
    return !status.hasActiveSubscription && !status.checkoutRequiresReview;
  } catch {
    return false;
  }
}

/**
 * Replaces a failed Ultra renewal with Pro+: cancels the unpaid plan, then
 * opens checkout. Mounted once in the app layout.
 */
export function RenewalSwitchDialog() {
  const { user, organizationId } = useAuth();
  const scope = user ? `${user.id}:${organizationId ?? ""}` : null;
  const [request, setRequest] = useState<
    (RenewalSwitchRequest & { scope: string }) | null
  >(null);
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>("confirm");
  const [error, setError] = useState("");
  const busy = useRef(false);
  const scopeRef = useCommittedRef(scope);
  const { handleUpgrade, upgradeLoading } = useUpgrade();

  useEffect(
    () =>
      onOpenRenewalSwitch((next) => {
        if (!scopeRef.current || busy.current) return;
        setRequest({ ...next, scope: scopeRef.current });
        setPhase("confirm");
        setError("");
        setOpen(true);
      }),
    [scopeRef],
  );

  // Another account or organization must never see or resume this switch.
  if (request && request.scope !== scope) {
    setRequest(null);
    setOpen(false);
  }
  // Keep the last request while closed so the exit animation has content.
  if (!request || request.scope !== scope) return null;
  const { offer, surface, renewalAmount } = request;
  const price = new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: offer.currency.toUpperCase(),
  }).format(offer.targetAmountDollars);

  const startCheckout = () =>
    handleUpgrade(offer.targetPlan, undefined, undefined, "free", {
      source: RETENTION_DOWNGRADE_CHECKOUT_SOURCE,
      surface,
      reason: "failed_renewal",
    });

  const accept = async () => {
    if (busy.current) return;
    busy.current = true;
    setPhase("switching");
    setError("");
    const isCurrent = () => scopeRef.current === request.scope;
    try {
      let failure: unknown;
      try {
        await downgradeSubscription({
          renewalSwitchSurface: surface,
          offerTiming: "now",
        });
      } catch (caught) {
        failure = caught;
      }
      if (!isCurrent()) return;
      if (failure && !(await ultraAlreadyCanceled())) {
        if (!isCurrent()) return;
        setPhase("confirm");
        setError(
          failure instanceof Error
            ? failure.message
            : "We couldn’t switch your plan. Please try again.",
        );
        void request.onChanged().catch(() => {});
        return;
      }
      if (!isCurrent()) return;
      setPhase("checkout");
      // This dialog can be closed, and the app outlives a browser checkout.
      rememberRenewalSwitch(request.scope, offer);
      markSubscriptionStatusDirty();
      void request.onChanged().catch(() => {});
      void startCheckout();
    } finally {
      busy.current = false;
    }
  };

  const switching = phase === "switching";
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!switching) setOpen(next);
      }}
    >
      <DialogContent
        className="grid max-h-[90dvh] gap-5 overflow-y-auto sm:max-w-md"
        showCloseButton={!switching}
      >
        {phase === "checkout" ? (
          <>
            <DialogHeader className="text-left">
              <DialogTitle className="leading-6">
                Finish at checkout
              </DialogTitle>
              <DialogDescription>
                {`Ultra is canceled and we won’t retry the failed renewal payment. Pro+ starts when you pay ${price} at checkout.`}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                className="h-10 sm:h-9"
                disabled={upgradeLoading}
                onClick={() => setOpen(false)}
              >
                Not now
              </Button>
              <Button
                className="h-10 sm:h-9"
                disabled={upgradeLoading}
                onClick={() => void startCheckout()}
              >
                {upgradeLoading && (
                  <Loader2 aria-hidden="true" className="animate-spin" />
                )}
                {upgradeLoading ? "Opening checkout…" : "Continue to checkout"}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader className="text-left">
              <DialogTitle className="leading-6">Switch to Pro+</DialogTitle>
              <DialogDescription>
                We cancel Ultra now and take you to checkout. You’re on Free
                until you pay for Pro+.
              </DialogDescription>
            </DialogHeader>
            <dl className="divide-y border-y text-sm">
              <div className="flex justify-between gap-4 py-3 text-muted-foreground">
                <dt>Unpaid Ultra renewal</dt>
                <dd className="text-right tabular-nums">
                  {renewalAmount && (
                    <>
                      <s>{renewalAmount}</s>{" "}
                    </>
                  )}
                  canceled
                </dd>
              </div>
              <div className="flex justify-between gap-4 py-3 font-medium">
                <dt>Pro+, billed monthly</dt>
                <dd className="text-right tabular-nums">{price}</dd>
              </div>
            </dl>
            <p className="text-sm text-muted-foreground">
              {`Pro+ includes about ${PRO_PLUS_SHARE_OF_ULTRA_USAGE_PERCENT}% of Ultra’s monthly usage. Your chats and files stay.`}
            </p>
            {error && (
              <p role="alert" className="text-sm text-foreground">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button
                variant="outline"
                className="h-10 sm:h-9"
                disabled={switching}
                onClick={() => setOpen(false)}
              >
                Keep Ultra
              </Button>
              <Button
                className="h-10 sm:h-9"
                disabled={switching}
                aria-busy={switching || undefined}
                onClick={() => void accept()}
              >
                {switching && (
                  <Loader2 aria-hidden="true" className="animate-spin" />
                )}
                {switching ? "Switching…" : "Switch to Pro+"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
