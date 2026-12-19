"use server";

import { withAuth } from "@workos-inc/authkit-nextjs";
import {
  readImmediateMarker,
  type ImmediateMarker,
} from "../billing/checkout-auth-marker";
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
  return lookup(false);
}

export async function getImmediateCheckoutAuthRecovery(): Promise<CheckoutAuthRecoveryView | null> {
  return lookup(true);
}

async function lookup(
  immediate: boolean,
): Promise<CheckoutAuthRecoveryView | null> {
  try {
    // Avoid WorkOS membership and Stripe calls on ordinary app returns.
    let marker: ImmediateMarker | null = null;
    let expectedUser: string | undefined;
    if (immediate) {
      const { user } = await withAuth();
      if (!user) return null;
      marker = await readImmediateMarker(user.id);
      if (!marker) return null;
      expectedUser = user.id;
    }
    const context = await getBillingStatusContext();
    if (
      !context ||
      (immediate && context.user.id !== expectedUser) ||
      (await hasActiveSuspensionForUser(context.user.id))
    )
      return null;
    const payer = {
      userId: context.user.id,
      organizationId: context.organizationId,
      customerId: context.stripeCustomerId,
    };
    // The email and Stripe Back link can open pricing directly. Prefer a
    // live immediate offer there too. Control retains the original experience.
    if (!immediate)
      marker = await readImmediateMarker(payer.userId).catch(() => null);
    const fast =
      marker && (immediate || marker.variant === "test")
        ? await resolveRecovery(payer, marker).catch(() => null)
        : null;
    const useImmediate = immediate || fast?.variant === "test";
    const resolved = useImmediate ? fast : await resolveRecovery(payer);
    if (!resolved) return null;
    const [renewalAtRisk, resumeConflict] = await Promise.all([
      hasRecentCanceledRenewalAtRisk(stripe, context.stripeCustomerId),
      hasConflictingResume(stripe, context.stripeCustomerId),
    ]);
    if (renewalAtRisk || resumeConflict) return null;
    return {
      ...(useImmediate
        ? { immediate: true as const, validUntil: marker?.validUntil }
        : {}),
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
