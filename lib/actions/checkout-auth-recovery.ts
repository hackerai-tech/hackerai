"use server";

import { stripe } from "@/app/api/stripe";
import { hasRecentCanceledRenewalAtRisk } from "@/lib/billing/canceled-renewal-invoice";
import { hasConflictingResume } from "@/lib/billing/pause-resume-purchase";
import { hasActiveSuspensionForUser } from "@/lib/suspensions";
import { getBillingStatusContext } from "./billing-context";
import {
  resolveRecovery,
  type CheckoutAuthRecoveryView,
} from "../billing/checkout-auth-retry";

/**
 * Optional checkout recovery prompt for the signed-in payer. Any failure is
 * reported as null so it can never interfere with normal checkout.
 */
export async function getCheckoutAuthRecovery(): Promise<CheckoutAuthRecoveryView | null> {
  try {
    const context = await getBillingStatusContext();
    if (!context || (await hasActiveSuspensionForUser(context.user.id)))
      return null;
    const resolved = await resolveRecovery({
      userId: context.user.id,
      organizationId: context.organizationId,
      customerId: context.stripeCustomerId,
    });
    if (!resolved) return null;
    const [renewalAtRisk, resumeConflict] = await Promise.all([
      hasRecentCanceledRenewalAtRisk(stripe, context.stripeCustomerId),
      hasConflictingResume(stripe, context.stripeCustomerId),
    ]);
    if (renewalAtRisk || resumeConflict) return null;
    return {
      variant: resolved.variant,
      plan: resolved.recovery.plan,
      amountCents: resolved.recovery.amountCents,
      attempt: resolved.attempt,
      status: resolved.recovery.status,
    };
  } catch {
    return null;
  }
}
