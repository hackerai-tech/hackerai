"use server";

import {
  resolvePendingUltraUpgrade,
  uniqueUpgradeCustomer,
} from "@/lib/billing/pending-ultra-upgrade";
import { hasActiveSuspensionForUser } from "@/lib/suspensions";
import { annualSwitchTier } from "@/lib/billing/annual-switch";
import { stripe } from "../../app/api/stripe";
import { isExpectedBillingContextError } from "@/lib/actions/billing-action-errors";
import { getBillingStatusContext } from "@/lib/actions/billing-context";
import { phLogger } from "@/lib/posthog/server";
import type { SubscriptionCancellationStatus } from "@/lib/billing/api-types";
import {
  subscriptionCurrentPeriodEndMs,
  subscriptionPlanFromPrice,
  subscriptionTierFromPrice,
} from "@/lib/billing/current-subscription";
import { subscriptionPauseFromMetadata } from "@/lib/billing/retention-offers";
import { resolvePendingPlanChange } from "@/lib/billing/subscription-schedule";
import { hasRecentCanceledRenewalAtRisk } from "@/lib/billing/canceled-renewal-invoice";
import {
  isCurrentAutomaticRenewal,
  isPayableRenewalInvoice,
} from "@/lib/billing/renewal-invoice";
import { evaluateRenewalSwitch } from "@/lib/billing/renewal-switch.server";
import { planLookupKeyToTier } from "@/lib/analytics/paid-funnel";
import {
  invoicePaymentIntentId,
  paymentFailureGroup,
  stripeObjectId,
} from "@/lib/billing/subscription-payment-failure";

type CurrentSubscriptionStatus = NonNullable<
  SubscriptionCancellationStatus["subscriptionStatus"]
>;

function isCurrentSubscriptionStatus(
  status: string,
): status is CurrentSubscriptionStatus {
  return ["active", "trialing", "past_due", "unpaid"].includes(status);
}

function hasCurrentSubscriptionStatus<T extends { status: string }>(
  subscription: T,
): subscription is T & { status: CurrentSubscriptionStatus } {
  return isCurrentSubscriptionStatus(subscription.status);
}

export default async function getSubscriptionCancellationStatusAction(): Promise<SubscriptionCancellationStatus> {
  const startedAt = Date.now();
  const context = await getBillingStatusContext().catch((error) => {
    if (isExpectedBillingContextError(error)) {
      throw error;
    }

    phLogger.error("billing_subscription_status_action_failed", {
      event: "billing_subscription_status_action_failed",
      stage: "billing_context",
      duration_ms: Date.now() - startedAt,
      error,
    });
    throw error;
  });
  if (!context) {
    return { hasActiveSubscription: false, cancelAtPeriodEnd: false };
  }
  const stripeCustomerId = context.stripeCustomerId;
  const billingFields = {
    userId: context.user.id,
    org_id: context.organizationId,
    stripe_customer_id: stripeCustomerId,
  };

  const subscriptions: Awaited<
    ReturnType<typeof stripe.subscriptions.list>
  >["data"] = [];
  const currentSubscriptions: Array<
    (typeof subscriptions)[number] & { status: CurrentSubscriptionStatus }
  > = [];
  try {
    let startingAfter: string | undefined;
    // Omitting `status` makes Stripe return only non-canceled subscriptions
    // (active, trialing, past_due, unpaid, incomplete, paused), avoiding
    // downloading and deep-expanding canceled subscription history on every
    // billing check. Canceled renewal risk is checked separately below only
    // when no current subscription exists.
    for (let page = 0; page < 10; page += 1) {
      const history = await stripe.subscriptions.list({
        customer: stripeCustomerId,
        limit: 10,
        ...(startingAfter && { starting_after: startingAfter }),
        expand: [
          "data.items.data.price",
          "data.schedule",
          "data.latest_invoice",
          "data.latest_invoice.payments",
        ],
      });
      subscriptions.push(...history.data);
      for (const subscription of history.data) {
        if (hasCurrentSubscriptionStatus(subscription)) {
          currentSubscriptions.push(subscription);
        }
      }
      if (currentSubscriptions.length > 1) {
        break;
      }
      if (!history.has_more) break;
      startingAfter = history.data.at(-1)?.id;
      if (!startingAfter || page === 9) {
        throw new Error("Unable to determine a single current subscription");
      }
    }
  } catch (error) {
    phLogger.error("billing_subscription_status_action_failed", {
      event: "billing_subscription_status_action_failed",
      ...billingFields,
      stage: "stripe_subscription_list",
      duration_ms: Date.now() - startedAt,
      error,
    });
    throw error;
  }
  // A customer can temporarily retain overlapping subscriptions after checkout
  // or migration. Never choose a card-recovery target from ambiguous or partial
  // history; both Account settings and blocked chat must request billing review.
  if (currentSubscriptions.length > 1) {
    throw new Error("Unable to determine a single current subscription");
  }
  const currentSubscription = currentSubscriptions[0];

  if (!currentSubscription) {
    let checkoutRequiresReview: boolean;
    let billingReviewUnavailable = false;
    try {
      checkoutRequiresReview = await hasRecentCanceledRenewalAtRisk(
        stripe,
        stripeCustomerId,
      );
    } catch (error) {
      phLogger.error("billing_subscription_status_action_failed", {
        event: "billing_subscription_status_action_failed",
        ...billingFields,
        stage: "canceled_renewal_risk",
        duration_ms: Date.now() - startedAt,
        error,
      });
      checkoutRequiresReview = true;
      billingReviewUnavailable = true;
    }
    return {
      hasActiveSubscription: false,
      cancelAtPeriodEnd: false,
      billingAccountAvailable: true,
      checkoutRequiresReview,
      ...(billingReviewUnavailable && { billingReviewUnavailable: true }),
    };
  }

  // Reuse the existing status lookup. Only an actual pending update warrants
  // checking the payer and payment attempt. Never cache a hosted payment URL.
  let pendingUltraUpgrade: SubscriptionCancellationStatus["pendingUltraUpgrade"];
  let upgradeLookupUnavailable = false;
  if (currentSubscription.pending_update && subscriptions.length === 1) {
    try {
      const [customers, suspended] = await Promise.all([
        stripe.customers.list({ email: context.user.email, limit: 10 }),
        hasActiveSuspensionForUser(context.user.id),
      ]);
      const customer = uniqueUpgradeCustomer(
        customers,
        context.organizationId,
        stripeCustomerId,
      );
      if (!suspended && customer) {
        const recovery = await resolvePendingUltraUpgrade(
          stripe,
          currentSubscription,
          customer,
          {
            userId: context.user.id,
            email: context.user.email,
            organizationId: context.organizationId,
          },
        );
        pendingUltraUpgrade = recovery?.offer;
      }
    } catch {
      upgradeLookupUnavailable = true;
      phLogger.error("billing_upgrade_lookup_failed", {
        event: "billing_upgrade_lookup_failed",
        ...billingFields,
      });
    }
  }
  const invoice = currentSubscription.latest_invoice;
  const renewalPaymentRequired =
    ["past_due", "unpaid"].includes(currentSubscription.status) &&
    currentSubscription.collection_method === "charge_automatically" &&
    !currentSubscription.cancel_at_period_end &&
    !currentSubscription.cancel_at &&
    !currentSubscription.pause_collection &&
    typeof invoice === "object" &&
    invoice !== null &&
    invoice.status === "open" &&
    invoice.collection_method === "charge_automatically" &&
    invoice.billing_reason === "subscription_cycle" &&
    invoice.amount_remaining > 0;
  // Started here so its lookups overlap the ones below. Never let the optional
  // Pro+ offer hide the payment recovery it sits beside.
  const renewalSwitchLookup =
    renewalPaymentRequired &&
    subscriptionTierFromPrice(currentSubscription.items?.data[0]?.price) ===
      "ultra"
      ? evaluateRenewalSwitch({
          userId: context.user.id,
          stripeCustomerId,
        }).catch((error) => {
          phLogger.error("billing_renewal_switch_lookup_failed", {
            event: "billing_renewal_switch_lookup_failed",
            ...billingFields,
            error,
          });
          return undefined;
        })
      : undefined;
  const latestInvoiceId = stripeObjectId(currentSubscription.latest_invoice);
  // The return notice also needs the pair after payment. Never infer the
  // subscription from a bare invoice ID or a different customer's invoice.
  const verifiedRenewal =
    latestInvoiceId &&
    typeof invoice === "object" &&
    invoice &&
    (renewalPaymentRequired || invoice.status === "paid") &&
    isCurrentAutomaticRenewal(currentSubscription, invoice, stripeCustomerId);
  const item = currentSubscription.items?.data[0];
  const price = item?.price;
  const renewalAmountDollars =
    price?.unit_amount == null
      ? undefined
      : (price.unit_amount * (item.quantity ?? 1)) / 100;
  const cancelAtPeriodEnd = currentSubscription.cancel_at_period_end === true;
  const currentPeriodEnd = subscriptionCurrentPeriodEndMs(currentSubscription);
  const pause = cancelAtPeriodEnd
    ? subscriptionPauseFromMetadata(currentSubscription.metadata)
    : null;

  const paymentIntentId =
    renewalPaymentRequired && typeof invoice === "object" && invoice
      ? invoicePaymentIntentId(invoice)
      : undefined;

  const [paymentIntentResult, pendingChange, canSwitchToAnnual, renewalSwitch] =
    await Promise.all([
      paymentIntentId
        ? stripe.paymentIntents.retrieve(paymentIntentId).catch((error) => {
            // The open invoice remains authoritative if Stripe cannot provide
            // the attempt detail. Do not turn a status check into a billing outage.
            phLogger.error("billing_renewal_attempt_lookup_failed", {
              event: "billing_renewal_attempt_lookup_failed",
              ...billingFields,
              stripe_invoice_id: latestInvoiceId,
              error,
            });
            return undefined;
          })
        : Promise.resolve(undefined),
      resolvePendingPlanChange(currentSubscription.schedule, price?.id),
      annualSwitchTier(stripe, currentSubscription).catch((error) => {
        phLogger.error("billing_subscription_status_action_failed", {
          event: "billing_subscription_status_action_failed",
          ...billingFields,
          stage: "annual_switch_eligibility",
          error,
        });
        return null;
      }),
      renewalSwitchLookup ?? Promise.resolve(undefined),
    ]);

  let renewalPaymentFailure: SubscriptionCancellationStatus["renewalPaymentFailure"];
  if (paymentIntentResult) {
    const paymentError = paymentIntentResult.last_payment_error;
    // An attempt awaiting bank verification may have no recorded error.
    if (paymentIntentResult.status === "requires_action") {
      renewalPaymentFailure = "authentication_required";
    } else if (paymentError) {
      const group = paymentFailureGroup({
        failureCode: paymentError.code,
        declineCode: paymentError.decline_code,
      });
      if (group === "insufficient_funds") {
        renewalPaymentFailure = "insufficient_funds";
      } else if (group === "authentication_failed") {
        renewalPaymentFailure = "authentication_required";
      } else if (
        paymentError.decline_code ||
        group === "card_declined" ||
        group === "generic_decline" ||
        group === "do_not_honor" ||
        group === "transaction_not_allowed" ||
        paymentError.code === "payment_method_provider_decline"
      ) {
        // A processing error alone does not establish a decline.
        renewalPaymentFailure = "declined";
      }
    }
  }
  // Stripe's scheduled automatic retry, only while it is still in the future.
  const nextPaymentAttemptMs =
    renewalPaymentRequired &&
    typeof invoice === "object" &&
    invoice &&
    typeof invoice.next_payment_attempt === "number" &&
    Number.isFinite(invoice.next_payment_attempt) &&
    invoice.next_payment_attempt * 1000 > Date.now()
      ? invoice.next_payment_attempt * 1000
      : undefined;
  const pendingPrice = pendingChange?.price;
  return {
    billingAccountAvailable: true,
    ...(pendingUltraUpgrade && { pendingUltraUpgrade }),
    ...(upgradeLookupUnavailable && { upgradeLookupUnavailable }),
    ...(renewalPaymentRequired &&
      typeof invoice === "object" &&
      invoice && {
        renewalInvoiceAmountRemaining: invoice.amount_remaining,
        renewalInvoiceCurrency: invoice.currency,
        renewalInvoicePayable: isPayableRenewalInvoice(
          currentSubscription,
          invoice,
          stripeCustomerId,
        ),
      }),
    ...(renewalSwitch?.eligible && { renewalSwitch: renewalSwitch.offer }),
    ...(canSwitchToAnnual && { canSwitchToAnnual: true }),
    hasActiveSubscription: true,
    cancelAtPeriodEnd,
    currentPeriodEnd,
    subscriptionStatus: currentSubscription.status,
    ...(pause && {
      pause: {
        months: pause.months,
        resumeAt: pause.resumeAtMs,
        ...(currentPeriodEnd && { pauseEffectiveAt: currentPeriodEnd }),
      },
    }),
    ...(pendingChange && {
      pendingPlanChange: {
        effectiveAt: pendingChange.effectiveAtMs,
        ...(pendingPrice?.lookup_key && {
          targetPlan: pendingPrice.lookup_key,
          targetTier: planLookupKeyToTier(pendingPrice.lookup_key) ?? undefined,
        }),
        ...(typeof pendingPrice?.unit_amount === "number" && {
          targetAmountDollars: pendingPrice.unit_amount / 100,
        }),
        ...(pendingPrice?.currency && { currency: pendingPrice.currency }),
      },
    }),
    ...(latestInvoiceId && { latestInvoiceId }),
    ...(verifiedRenewal && { renewalSubscriptionId: currentSubscription.id }),
    ...(renewalPaymentRequired && { renewalPaymentRequired: true }),
    ...(typeof invoice === "object" &&
      invoice?.billing_reason === "subscription_cycle" &&
      invoice.status === "paid" && { renewalInvoicePaid: true }),
    ...(renewalPaymentFailure && { renewalPaymentFailure }),
    ...(nextPaymentAttemptMs && {
      renewalNextPaymentAttempt: nextPaymentAttemptMs,
    }),
    ...(price?.id && { stripePriceId: price.id }),
    ...(subscriptionPlanFromPrice(price) && {
      stripePriceLookupKey: subscriptionPlanFromPrice(price),
    }),
    ...(renewalAmountDollars !== undefined && { renewalAmountDollars }),
    ...(price?.currency && { renewalCurrency: price.currency }),
    ...(price?.recurring?.interval && {
      renewalInterval: price.recurring.interval,
    }),
    ...(price?.recurring?.interval_count && {
      renewalIntervalCount: price.recurring.interval_count,
    }),
  };
}
