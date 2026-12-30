"use server";

import {
  withSubscriptionOperation,
  type SubscriptionOperation,
} from "@/lib/billing/subscription-operation";

import { randomUUID } from "node:crypto";

import type Stripe from "stripe";
import { stripe } from "../../app/api/stripe";
import { api } from "@/convex/_generated/api";
import {
  isExpectedBillingContextError,
  isExpectedSubscriptionLookupError,
} from "@/lib/actions/billing-action-errors";
import { getBillingActionContext } from "@/lib/actions/billing-context";
import { BILLING_ERRORS } from "@/lib/billing/billing-errors";
import {
  parseCancellationReasonInput,
  stripeCancellationFeedback,
  type CancellationReasonInputLike,
} from "@/lib/billing/cancellation-reason-input";
import {
  subscriptionCurrentPeriodEndMs,
  subscriptionPlanFromPrice,
  subscriptionTierFromPrice,
} from "@/lib/billing/current-subscription";
import {
  releaseSubscriptionSchedule,
  subscriptionScheduleId,
} from "@/lib/billing/subscription-schedule";
import { getConvexClient } from "@/lib/db/convex-client";
import { phLogger } from "@/lib/posthog/server";
import {
  PAID_FUNNEL_EVENTS,
  cancellationCompletionInsertId,
  paidFunnelProperties,
  subscriptionChurnHealthProperties,
} from "@/lib/analytics/paid-funnel";
import {
  priceBillingInterval,
  subscriptionMrrDollars,
} from "@/lib/billing/subscription-mrr";
import { voidUnpaidCanceledRenewalInvoice } from "@/lib/billing/canceled-renewal-invoice";
import { queueTopCustomerEmail } from "@/lib/billing/top-customer-email-queue";
import type { SubscriptionTier } from "@/types";
import {
  proMonthlyPricingAssignmentFromMetadata,
  proMonthlyPricingExperimentProperties,
  type ProMonthlyPricingExperimentAssignment,
} from "@/lib/experiments/pro-monthly-pricing";

type CancelSubscriptionInput = {
  cancellationReason?: CancellationReasonInputLike;
};

/**
 * Server-side callers only. It can only narrow what this action does: the
 * cancellation fails unless it is the immediate cancellation of an unpaid
 * renewal, and the analytics name the cheaper-plan offer that led to it.
 */
type CancelSubscriptionOptions = {
  immediateRetentionDowngrade?: { surface: string };
};

type SubscriptionItemContext = {
  price: Stripe.Price;
  quantity: number;
};

type SubscriptionContext = {
  id: string;
  status: Stripe.Subscription.Status;
  items: SubscriptionItemContext[];
  priceId?: string;
  plan?: string;
  tier?: SubscriptionTier;
  billingInterval?: ReturnType<typeof priceBillingInterval>;
  billingIntervalCount?: number;
  currentPeriodEnd?: number;
  cancelAtPeriodEnd: boolean;
  scheduleId?: string;
  pricingExperiment?: ProMonthlyPricingExperimentAssignment;
};

function parseCreatedAtMs(value: unknown): number | undefined {
  const raw = (value as { createdAt?: unknown; created_at?: unknown }) ?? {};
  const createdAt = raw.createdAt ?? raw.created_at;

  if (createdAt instanceof Date) return createdAt.getTime();
  if (typeof createdAt === "string" || typeof createdAt === "number") {
    const timestamp = new Date(createdAt).getTime();
    return Number.isFinite(timestamp) ? timestamp : undefined;
  }

  return undefined;
}

function subscriptionItemsMrrDollars(
  items: SubscriptionItemContext[],
): number | undefined {
  if (items.length === 0) return undefined;

  let totalMrrDollars = 0;
  for (const item of items) {
    const itemMrrDollars = subscriptionMrrDollars(item);
    if (itemMrrDollars === undefined) return undefined;
    totalMrrDollars += itemMrrDollars;
  }

  return totalMrrDollars;
}

async function getActiveSubscriptionContext(
  stripeCustomerId: string,
): Promise<SubscriptionContext> {
  const subscriptions = await stripe.subscriptions.list({
    customer: stripeCustomerId,
    status: "all",
    limit: 10,
    expand: ["data.items.data.price"],
  });
  const currentSubscription = subscriptions.data.find((subscription) =>
    ["active", "trialing", "past_due", "unpaid"].includes(subscription.status),
  );

  if (!currentSubscription) {
    throw new Error("No active subscription found");
  }

  const items = currentSubscription.items.data.map((item) => ({
    price: item.price,
    quantity: item.quantity ?? 1,
  }));
  const primaryItem =
    items.find((item) => Boolean(subscriptionTierFromPrice(item.price))) ??
    items[0];
  const price = primaryItem?.price;
  const billingInterval = priceBillingInterval(price);
  const billingIntervalCount = price?.recurring?.interval_count;
  const hasSharedBillingInterval = items.every(
    (item) =>
      priceBillingInterval(item.price) === billingInterval &&
      item.price.recurring?.interval_count === billingIntervalCount,
  );

  return {
    id: currentSubscription.id,
    status: currentSubscription.status,
    items,
    priceId: price?.id,
    plan: subscriptionPlanFromPrice(price),
    tier: subscriptionTierFromPrice(price),
    billingInterval: hasSharedBillingInterval ? billingInterval : undefined,
    billingIntervalCount: hasSharedBillingInterval
      ? billingIntervalCount
      : undefined,
    currentPeriodEnd: subscriptionCurrentPeriodEndMs(currentSubscription),
    cancelAtPeriodEnd: currentSubscription.cancel_at_period_end === true,
    scheduleId: subscriptionScheduleId(currentSubscription),
    pricingExperiment: proMonthlyPricingAssignmentFromMetadata(
      currentSubscription.metadata,
      price?.lookup_key,
    ),
  };
}

function shouldCancelImmediately(status: Stripe.Subscription.Status) {
  return status === "past_due" || status === "unpaid";
}

/**
 * Keep survey identity across retries while reconciling each request with Stripe.
 * After required coordination succeeds, feedback persistence is best effort.
 */
export default async function cancelSubscriptionAction(
  input: CancelSubscriptionInput,
  options: CancelSubscriptionOptions = {},
) {
  const cancellationReason = parseCancellationReasonInput(
    input.cancellationReason,
  );
  const startedAt = Date.now();
  const context = await getBillingActionContext().catch((error) => {
    if (isExpectedBillingContextError(error)) {
      throw error;
    }

    phLogger.error("billing_subscription_cancellation_action_failed", {
      event: "billing_subscription_cancellation_action_failed",
      stage: "billing_context",
      duration_ms: Date.now() - startedAt,
      error,
    });
    throw error;
  });
  return withSubscriptionOperation(
    context.stripeCustomerId,
    "cancel",
    (guard) =>
      cancelWithinOperation(
        context,
        cancellationReason,
        startedAt,
        guard,
        options.immediateRetentionDowngrade,
      ),
  );
}

async function cancelWithinOperation(
  context: Awaited<ReturnType<typeof getBillingActionContext>>,
  cancellationReason: ReturnType<typeof parseCancellationReasonInput>,
  startedAt: number,
  guard: SubscriptionOperation,
  immediateRetentionDowngrade: CancelSubscriptionOptions["immediateRetentionDowngrade"],
) {
  const { organizationId, user, stripeCustomerId } = context;
  const billingFields = {
    userId: user.id,
    org_id: organizationId,
    stripe_customer_id: stripeCustomerId,
  };

  let subscriptionContext: SubscriptionContext;
  try {
    subscriptionContext = await getActiveSubscriptionContext(stripeCustomerId);
  } catch (error) {
    if (isExpectedSubscriptionLookupError(error)) {
      throw error;
    }

    phLogger.error("billing_subscription_cancellation_action_failed", {
      event: "billing_subscription_cancellation_action_failed",
      ...billingFields,
      stage: "stripe_subscription_lookup",
      duration_ms: Date.now() - startedAt,
      error,
    });
    throw error;
  }

  const cancelImmediately = shouldCancelImmediately(subscriptionContext.status);

  // The renewal was paid (or the subscription changed) after the offer was
  // checked. Leave the subscription alone rather than schedule a cancellation
  // the customer did not ask for.
  if (immediateRetentionDowngrade && !cancelImmediately) {
    phLogger.warn("retention_downgrade_rejected", {
      ...billingFields,
      stripe_subscription_id: subscriptionContext.id,
      subscription_status: subscriptionContext.status,
      reason: "renewal_no_longer_unpaid",
    });
    throw new Error(BILLING_ERRORS.retentionOfferUnavailable);
  }
  const retentionOfferProperties = immediateRetentionDowngrade
    ? {
        retention_offer: "downgrade",
        downgrade_offer_timing: "now",
        retention_offer_surface: immediateRetentionDowngrade.surface,
      }
    : {};

  if (subscriptionContext.cancelAtPeriodEnd && !cancelImmediately) {
    return {
      canceled: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: subscriptionContext.currentPeriodEnd,
      alreadyScheduled: true,
    };
  }

  const now = Date.now();
  const accountCreatedAt = parseCreatedAtMs(user);
  const accountAgeDays = accountCreatedAt
    ? Math.max(0, Math.floor((now - accountCreatedAt) / 86_400_000))
    : undefined;
  const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  let cancellationStartRecorded = false;
  let cancellationReasonId: string | undefined;
  let shouldEmitCancellationCompleted = true;

  if (serviceKey) {
    try {
      cancellationReasonId = await getConvexClient().mutation(
        api.cancellationReasons.recordCancellationStarted,
        {
          serviceKey,
          operation: "cancel",
          userId: user.id,
          organizationId,
          stripeCustomerId,
          stripeSubscriptionId: subscriptionContext.id,
          stripePriceId: subscriptionContext.priceId,
          plan: subscriptionContext.plan,
          subscriptionTier: subscriptionContext.tier,
          reasonCategory: cancellationReason.reasonCategory,
          reasonSubcategory: cancellationReason.reasonSubcategory,
          reasonDetails: cancellationReason.reasonDetails,
          accountCreatedAt,
          accountAgeDays,
          // Use request admission time so an overlapping request that observed
          // Stripe before cancellation can still join the completed attempt.
          startedAt,
          source: "in_app",
        },
      );
      cancellationStartRecorded = true;
    } catch (error) {
      phLogger.error("Failed to record cancellation reason", {
        userId: user.id,
        org_id: organizationId,
        stripe_customer_id: stripeCustomerId,
        stripe_subscription_id: subscriptionContext.id,
        error,
      });
    }
  } else {
    phLogger.error("Failed to record cancellation reason", {
      userId: user.id,
      org_id: organizationId,
      stripe_customer_id: stripeCustomerId,
      stripe_subscription_id: subscriptionContext.id,
      error: new Error("CONVEX_SERVICE_ROLE_KEY is not set"),
    });
  }

  let updatedSubscription: Stripe.Subscription;
  try {
    // A pending retention downgrade would block the cancellation update.
    if (subscriptionContext.scheduleId) {
      await guard.write(() =>
        releaseSubscriptionSchedule(subscriptionContext.scheduleId, {
          ...billingFields,
          stripe_subscription_id: subscriptionContext.id,
          reason: "cancellation",
        }),
      );
    }
    const cancellationDetails = {
      feedback: stripeCancellationFeedback(cancellationReason.reasonCategory),
      comment: cancellationReason.reasonDetails,
    } as const;

    // SDK transport retries share this request's key. A new user request must
    // not replay a cached Stripe error/success from an earlier decision.
    const stripeRequestId = randomUUID();
    const requestOptions = cancellationReasonId
      ? {
          idempotencyKey: `cancel:${cancellationReasonId}:${stripeRequestId}:${cancelImmediately ? "immediate" : "scheduled"}`,
        }
      : undefined;
    const metadata = cancellationReasonId
      ? { hackerai_cancellation_reason_id: cancellationReasonId }
      : undefined;
    // Stripe's immediate cancel API cannot write metadata. Attach the attempt
    // first so a deleted webhook can recover completion if this request dies.
    if (cancelImmediately && metadata) {
      await guard.write(() =>
        stripe.subscriptions.update(
          subscriptionContext.id,
          { metadata },
          {
            idempotencyKey: `cancel-metadata:${cancellationReasonId}:${stripeRequestId}`,
          },
        ),
      );
    }

    updatedSubscription = await guard.write(() =>
      cancelImmediately
        ? stripe.subscriptions.cancel(
            subscriptionContext.id,
            {
              cancellation_details: cancellationDetails,
              invoice_now: false,
              prorate: false,
            },
            requestOptions,
          )
        : stripe.subscriptions.update(
            subscriptionContext.id,
            {
              cancel_at_period_end: true,
              cancellation_details: cancellationDetails,
              ...(metadata && { metadata }),
            },
            requestOptions,
          ),
    );
  } catch (error) {
    phLogger.error("billing_subscription_cancellation_action_failed", {
      event: "billing_subscription_cancellation_action_failed",
      ...billingFields,
      stage: cancelImmediately
        ? "stripe_subscription_cancel"
        : "stripe_subscription_update",
      stripe_subscription_id: subscriptionContext.id,
      duration_ms: Date.now() - startedAt,
      error,
    });
    throw error;
  }

  if (cancelImmediately) {
    try {
      const invoiceResult = await voidUnpaidCanceledRenewalInvoice(
        stripe,
        updatedSubscription,
      );
      if (invoiceResult === "paid") {
        phLogger.warn("billing_canceled_renewal_already_paid", {
          ...billingFields,
          stripe_subscription_id: subscriptionContext.id,
        });
      }
    } catch (error) {
      // Stripe canceled the subscription, but an in-flight payment may have
      // settled before the invoice could be voided. Checkout checks the live
      // invoice and stops a second payment while support reconciles it.
      phLogger.error("billing_canceled_renewal_void_failed", {
        ...billingFields,
        stripe_subscription_id: subscriptionContext.id,
        error,
      });
    }
  }

  const completedAt = updatedSubscription.canceled_at
    ? updatedSubscription.canceled_at * 1000
    : Date.now();
  const subscriptionMrr = subscriptionItemsMrrDollars(
    subscriptionContext.items,
  );

  if (serviceKey) {
    try {
      const result = await getConvexClient().mutation(
        api.cancellationReasons.markCancellationCompleted,
        {
          serviceKey,
          cancellationReasonId,
          stripeSubscriptionId: subscriptionContext.id,
          stripeCustomerId,
          userIds: [user.id],
          organizationId,
          subscriptionTier: subscriptionContext.tier,
          stripeCancellationReason:
            updatedSubscription.cancellation_details?.reason ?? undefined,
          cancelAtPeriodEnd: updatedSubscription.cancel_at_period_end,
          completedAt,
        },
      );
      shouldEmitCancellationCompleted =
        !cancellationStartRecorded || result.updatedCount > 0;
      // The webhook queues this email only when it completes the cancellation
      // first. Usually this action does.
      if (result.updatedCount > 0 && result.cancellationReasonId) {
        queueTopCustomerEmail({
          kind: "canceled",
          sourceId: result.cancellationReasonId,
          userIds: [user.id],
          tier: subscriptionContext.tier ?? null,
          customerId: stripeCustomerId,
          subscriptionId: subscriptionContext.id,
          occurredAt: completedAt,
        });
      }
    } catch (error) {
      phLogger.warn("cancellation_reason_completion_update_failed", {
        userId: user.id,
        org_id: organizationId,
        stripe_customer_id: stripeCustomerId,
        stripe_subscription_id: subscriptionContext.id,
        error,
      });
    }
  }

  phLogger.event(
    PAID_FUNNEL_EVENTS.cancellationReasonSubmitted,
    paidFunnelProperties({
      userId: user.id,
      org_id: organizationId,
      subscription_tier: subscriptionContext.tier,
      plan: subscriptionContext.plan,
      stripe_price_lookup_key: subscriptionContext.plan,
      reason_category: cancellationReason.reasonCategory,
      reason_subcategory: cancellationReason.reasonSubcategory,
      reason_details_length: cancellationReason.reasonDetails.length,
      stripe_customer_id: stripeCustomerId,
      stripe_subscription_id: subscriptionContext.id,
      ...retentionOfferProperties,
      ...proMonthlyPricingExperimentProperties(
        subscriptionContext.pricingExperiment,
      ),
    }),
  );
  if (shouldEmitCancellationCompleted) {
    phLogger.event(
      PAID_FUNNEL_EVENTS.cancellationCompleted,
      paidFunnelProperties({
        userId: user.id,
        org_id: organizationId,
        subscription_tier: subscriptionContext.tier,
        plan: subscriptionContext.plan,
        stripe_price_lookup_key: subscriptionContext.plan,
        billing_interval: subscriptionContext.billingInterval,
        billing_interval_count: subscriptionContext.billingIntervalCount,
        subscription_item_count: subscriptionContext.items.length,
        reason_category: cancellationReason.reasonCategory,
        reason_subcategory: cancellationReason.reasonSubcategory,
        cancellation_reason: "cancellation_requested",
        ...subscriptionChurnHealthProperties("cancellation_requested"),
        subscription_mrr_dollars: subscriptionMrr,
        attributed_mrr_dollars: subscriptionMrr,
        at_risk_mrr_dollars: subscriptionMrr,
        cancellation_completion_type: cancelImmediately
          ? "immediate_in_app"
          : "scheduled_in_app",
        cancel_at_period_end: updatedSubscription.cancel_at_period_end,
        stripe_customer_id: stripeCustomerId,
        stripe_subscription_id: subscriptionContext.id,
        stripe_price_id: subscriptionContext.priceId,
        ...retentionOfferProperties,
        ...proMonthlyPricingExperimentProperties(
          subscriptionContext.pricingExperiment,
        ),
        $insert_id: cancellationCompletionInsertId(
          subscriptionContext.id,
          cancellationReasonId,
        ),
      }),
    );
  }

  return {
    canceled: true,
    cancelAtPeriodEnd: updatedSubscription.cancel_at_period_end,
    ...(updatedSubscription.cancel_at_period_end
      ? {
          currentPeriodEnd:
            subscriptionCurrentPeriodEndMs(updatedSubscription) ??
            subscriptionContext.currentPeriodEnd,
        }
      : {}),
    alreadyScheduled: false,
  };
}
