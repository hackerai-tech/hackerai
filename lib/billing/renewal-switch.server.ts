import { stripe } from "@/app/api/stripe";
import type { RenewalSwitchOffer } from "@/lib/billing/api-types";
import { hasRecentCanceledRenewalAtRisk } from "@/lib/billing/canceled-renewal-invoice";
import { hasConflictingResume } from "@/lib/billing/pause-resume-purchase";
import {
  RENEWAL_SWITCH_CANCELLATION_REASON,
  RENEWAL_SWITCH_FLAG_KEY,
} from "@/lib/billing/renewal-switch";
import {
  evaluateRetentionOffersForUser,
  type RetentionOfferEvaluation,
} from "@/lib/billing/retention-offer-evaluation";
import { getRetentionOfferFlagState } from "@/lib/billing/retention-offers.server";
import { hasActiveSuspensionForUser } from "@/lib/suspensions";

export type RenewalSwitchDecision =
  | {
      eligible: true;
      offer: RenewalSwitchOffer;
      evaluation: RetentionOfferEvaluation;
    }
  | { eligible: false; reason: string };

type BillingIdentity = { userId: string; stripeCustomerId: string };

/**
 * Why `/api/subscribe` would refuse a new checkout after the cancellation.
 * Accepting ends the current plan first, so an offer that checkout would then
 * refuse leaves the customer with nothing.
 */
async function checkoutBlocker({
  userId,
  stripeCustomerId,
}: BillingIdentity): Promise<string | undefined> {
  const [suspended, customer, resuming, atRisk] = await Promise.all([
    hasActiveSuspensionForUser(userId),
    stripe.customers.retrieve(stripeCustomerId),
    hasConflictingResume(stripe, stripeCustomerId),
    hasRecentCanceledRenewalAtRisk(stripe, stripeCustomerId),
  ]);
  if (suspended) return "account_suspended";
  if (customer.deleted || customer.metadata.blocked === "true") {
    return "customer_blocked";
  }
  if (resuming) return "resume_in_progress";
  if (atRisk) return "previous_renewal_needs_review";
  return undefined;
}

/**
 * Can this customer switch a failed monthly Ultra renewal to Pro+ right now?
 * Shared by the billing status that shows the offer and the action that
 * accepts it. Lookup failures throw: showing treats that as no offer, and
 * accepting stops before anything is canceled.
 */
export async function evaluateRenewalSwitch(
  identity: BillingIdentity,
): Promise<RenewalSwitchDecision> {
  const flagState = await getRetentionOfferFlagState({
    flagKey: RENEWAL_SWITCH_FLAG_KEY,
    envOverride: process.env.RENEWAL_SWITCH_ENABLED,
    userId: identity.userId,
  });
  if (flagState !== "enabled") {
    return { eligible: false, reason: `flag_${flagState}` };
  }
  return evaluateRenewalSwitchBilling(identity);
}

/**
 * The same billing rules without the rollout flag. The email is queued days
 * ahead, so it checks the flag when it is sent.
 */
export async function evaluateRenewalSwitchBilling(
  identity: BillingIdentity,
): Promise<RenewalSwitchDecision> {
  const [evaluation, blocker] = await Promise.all([
    evaluateRetentionOffersForUser({
      ...identity,
      reasonCategory: RENEWAL_SWITCH_CANCELLATION_REASON.reasonCategory,
      reasonSubcategory: RENEWAL_SWITCH_CANCELLATION_REASON.reasonSubcategory,
    }),
    checkoutBlocker(identity),
  ]);
  const { subscription, downgrade, downgradeTarget } = evaluation;
  if (!downgrade.eligible) return downgrade;
  if (
    subscription.tier !== "ultra" ||
    downgrade.timing !== "now" ||
    downgradeTarget?.lookupKey !== "pro-plus-monthly-plan" ||
    downgradeTarget.unitAmountDollars === undefined ||
    !downgradeTarget.currency
  ) {
    return { eligible: false, reason: "not_a_failed_ultra_renewal" };
  }
  if (blocker) return { eligible: false, reason: blocker };

  return {
    eligible: true,
    evaluation,
    offer: {
      targetPlan: downgradeTarget.lookupKey,
      targetAmountDollars: downgradeTarget.unitAmountDollars,
      currency: downgradeTarget.currency,
    },
  };
}
