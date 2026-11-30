import type Stripe from "stripe";

import { api } from "@/convex/_generated/api";
import { listCustomerSubscriptions } from "@/lib/billing/pause-resume-payment";
import { CURRENT_SUBSCRIPTION_STATUSES } from "@/lib/billing/current-subscription";
import { PAUSE_RESUME_CHECKOUT_TYPE } from "@/lib/billing/retention-offers";
import { getConvexClient } from "@/lib/db/convex-client";

export const RESUME_PURCHASE_CONFLICT = {
  code: "subscription_resume_in_progress",
  error:
    "Your previous plan has a restart payment or an active subscription. Open Settings → Account to finish the payment or manage your plan.",
};

/** Also covers the interval between sending a Stripe create and receiving its result. */
export async function hasConflictingResume(
  stripe: Stripe,
  stripeCustomerId: string,
): Promise<boolean> {
  const gate = await getConvexClient().query(
    api.subscriptionPauses.getResumePurchaseState,
    {
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
      stripeCustomerId,
      now: Date.now(),
    },
  );
  if (gate === "in_progress") return true;
  if (gate === "no_pause") return false;
  const history = await listCustomerSubscriptions(stripe, stripeCustomerId);
  return history.some(
    (sub) =>
      sub.metadata?.checkoutType === PAUSE_RESUME_CHECKOUT_TYPE &&
      Boolean(sub.metadata.hackeraiPauseId) &&
      (sub.status === "incomplete" ||
        CURRENT_SUBSCRIPTION_STATUSES.has(sub.status)),
  );
}
