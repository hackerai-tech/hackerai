"use client";

import { useEffect, useState } from "react";
import { Loader2, X } from "lucide-react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import {
  forgetRenewalSwitch,
  usePendingRenewalSwitch,
  type PendingRenewalSwitch,
} from "@/app/hooks/usePendingRenewalSwitch";
import { isTauriEnvironment } from "@/app/hooks/useTauri";
import { useUpgrade } from "@/app/hooks/useUpgrade";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import { formatPlanPrice } from "@/lib/billing/plan-price";
import { RETENTION_DOWNGRADE_CHECKOUT_SOURCE } from "@/lib/billing/retention-offers";

type Surface = "composer" | "composer_notice";

function useFinishSwitch(pending: PendingRenewalSwitch, surface: Surface) {
  const { handleUpgrade, upgradeLoading } = useUpgrade();
  const { offer, expiresAt } = pending;
  useEffect(() => {
    captureQueuedAuthenticatedEvent({
      event: "renewal_switch_finish_shown",
      properties: { surface, plan: offer.targetPlan },
      dedupeKey: `${surface}:${expiresAt}`,
    });
  }, [surface, offer.targetPlan, expiresAt]);
  return {
    price: formatPlanPrice(offer.targetAmountDollars, offer.currency),
    opening: upgradeLoading,
    continueToCheckout: () =>
      void handleUpgrade(offer.targetPlan, undefined, undefined, "free", {
        source: RETENTION_DOWNGRADE_CHECKOUT_SOURCE,
        surface,
        reason: "failed_renewal",
      }),
  };
}

/** Takes the place of the generic Pro offer where a plan is needed to chat. */
export function FinishRenewalSwitchCard({
  pending,
  onComparePlans,
}: {
  pending: PendingRenewalSwitch;
  onComparePlans: () => void;
}) {
  const { price, opening, continueToCheckout } = useFinishSwitch(
    pending,
    "composer",
  );
  return (
    <Card
      className="mx-auto my-3 w-full max-w-xl text-left"
      data-testid="finish-renewal-switch"
    >
      <CardHeader>
        <CardTitle className="text-xl">Finish switching to Pro+</CardTitle>
        <CardDescription>
          Ultra is canceled. Pro+ starts when you pay at checkout.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div>
          <p>
            <span className="text-3xl font-semibold">{price}</span>
            <span className="text-sm text-muted-foreground"> / month</span>
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Billed monthly. Renews until canceled. Usage limits apply.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button disabled={opening} onClick={continueToCheckout}>
            {opening ? "Opening checkout…" : "Continue to checkout"}
          </Button>
          <Button variant="outline" disabled={opening} onClick={onComparePlans}>
            Compare plans
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * Desktop only: checkout opens in the browser while the app stays usable, so
 * nothing else there leads back to it. On the web the same tab goes to Stripe
 * and ImmediateCheckoutNotice covers a payment that failed there.
 */
export function FinishRenewalSwitchNotice() {
  const { user, organizationId } = useAuth();
  const { subscription, isCheckingProPlan } = useGlobalStateCoreCompat();
  const [desktop] = useState(isTauriEnvironment);
  const pending = usePendingRenewalSwitch(
    desktop && user && subscription === "free" && !isCheckingProPlan
      ? `${user.id}:${organizationId ?? ""}`
      : null,
  );
  return pending ? <Notice key={pending.expiresAt} pending={pending} /> : null;
}

function Notice({ pending }: { pending: PendingRenewalSwitch }) {
  const { price, opening, continueToCheckout } = useFinishSwitch(
    pending,
    "composer_notice",
  );
  return (
    <section
      aria-label="Finish switching to Pro+"
      data-testid="finish-renewal-switch-notice"
      className="@container mb-2 flex items-start gap-2.5 rounded-[22px] border border-black/8 bg-input-chat py-3 pr-1.5 pl-3.5 text-sm sm:py-2 sm:pr-2 dark:border-border"
    >
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2 @xl:flex-row @xl:items-center @xl:gap-2.5">
        <p className="flex min-w-0 flex-1 flex-wrap gap-x-1 leading-5">
          <span className="text-foreground">Finish switching to Pro+.</span>
          <span className="text-muted-foreground">
            {`It starts when you pay ${price}/month at checkout.`}
          </span>
        </p>
        <Button
          size="sm"
          className="h-8 shrink-0 px-3.5 text-[13px] @xl:h-7 @xl:px-3 @xl:text-xs"
          disabled={opening}
          onClick={continueToCheckout}
        >
          {opening && (
            <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
          )}
          {opening ? "Opening…" : "Continue to checkout"}
        </Button>
      </div>
      <button
        type="button"
        onClick={() => forgetRenewalSwitch(pending.scope)}
        aria-label="Hide Pro+ checkout notice"
        className="flex h-8 w-8 shrink-0 -translate-y-1.5 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none @xl:h-7 @xl:w-7 @xl:translate-y-0 @xl:self-center"
      >
        <X aria-hidden="true" className="h-4 w-4" />
      </button>
    </section>
  );
}
