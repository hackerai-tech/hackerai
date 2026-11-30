import type Stripe from "stripe";
import type { FunctionReturnType } from "convex/server";

import { stripe } from "@/app/api/stripe";
import { api } from "@/convex/_generated/api";
import {
  PAID_FUNNEL_EVENTS,
  paidFunnelProperties,
} from "@/lib/analytics/paid-funnel";
import { BILLING_ERRORS } from "@/lib/billing/billing-errors";
import {
  PAUSE_RESUME_PAYMENT_MESSAGES,
  classifyPauseResumeSubscriptions,
  customerConfirmedResumeParams,
  isOwnPauseResumeSubscription,
  isPaidPauseResumeSubscription,
  pendingPaymentHoldUntil,
  pendingResumePayment,
  type PauseResumeSubscriptionState,
} from "@/lib/billing/pause-resume-payment";
import {
  PAUSE_RESUME_CHECKOUT_TYPE,
  PAUSE_RESUME_MAX_ATTEMPTS,
  PAUSE_RESUME_RETRY_DELAY_MS,
} from "@/lib/billing/retention-offers";
import { isTerminalStripeResourceError } from "@/lib/billing/stripe-terminal-errors";
import { stripeObjectId } from "@/lib/billing/subscription-payment-failure";
import { getConvexClient } from "@/lib/db/convex-client";
import { phLogger } from "@/lib/posthog/server";
import { assertUserCanStartBillingTransaction } from "@/lib/suspensions";

export type SubscriptionPauseRecord = NonNullable<
  FunctionReturnType<typeof api.subscriptionPauses.getActivePauseForUser>
>;

export type ResumeTrigger = "manual" | "cron";

export type ResumePausedSubscriptionOutcome =
  | { outcome: "resumed"; stripeSubscriptionId: string }
  | { outcome: "superseded"; stripeSubscriptionId: string }
  /** Manual only: the customer confirms the charge on Stripe's hosted page. */
  | {
      outcome: "payment_required";
      stripeSubscriptionId: string;
      paymentUrl: string;
    }
  /** This pause's first invoice is open or settling; nothing was created. */
  | { outcome: "payment_pending"; stripeSubscriptionId: string }
  | { outcome: "not_claimable" }
  | {
      outcome: "failed";
      failureKind: "payment_failed" | "no_payment_method" | "unexpected";
      retryScheduled: boolean;
      message: string;
    };

const PAYMENT_METHOD_MISSING_MESSAGE = BILLING_ERRORS.resumeNoPaymentMethod;
const MANUAL_SURFACE = "account_settings";
const CRON_SURFACE = "pause_resume_cron";

type ConvexClient = ReturnType<typeof getConvexClient>;

/** A pause this process holds the serialized resume claim for. */
type ClaimedResume = {
  convex: ConvexClient;
  key: string;
  claimed: SubscriptionPauseRecord;
  /** Status before this claim, restored when the attempt leaves it unpaid. */
  priorStatus: SubscriptionPauseRecord["status"];
  trigger: ResumeTrigger;
  now: number;
  analytics: ReturnType<typeof pauseAnalyticsProperties>;
};

function serviceKey(): string {
  const key = process.env.CONVEX_SERVICE_ROLE_KEY;
  if (!key) {
    throw new Error("CONVEX_SERVICE_ROLE_KEY is not set");
  }
  return key;
}

function isStripeCardError(error: unknown): boolean {
  const type =
    error && typeof error === "object"
      ? (error as { type?: unknown }).type
      : undefined;
  return type === "StripeCardError";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function listCustomerSubscriptions(
  customerId: string,
): Promise<Stripe.Subscription[]> {
  const result: Stripe.Subscription[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 100,
      ...(startingAfter && { starting_after: startingAfter }),
    });
    result.push(...page.data);
    if (!page.has_more) return result;
    const lastId = page.data.at(-1)?.id;
    if (!lastId || lastId === startingAfter)
      throw new Error("Incomplete Stripe subscription history");
    startingAfter = lastId;
  }
}

async function resolvePaymentMethodId(
  pause: SubscriptionPauseRecord,
): Promise<string | undefined> {
  if (pause.stripePaymentMethodId) {
    try {
      const paymentMethod = await stripe.paymentMethods.retrieve(
        pause.stripePaymentMethodId,
      );
      if (stripeObjectId(paymentMethod.customer) === pause.stripeCustomerId) {
        return paymentMethod.id;
      }
    } catch (error) {
      if (!isTerminalStripeResourceError(error)) throw error;
    }
  }

  const customer = await stripe.customers.retrieve(pause.stripeCustomerId);
  if (customer.deleted) return undefined;
  const customerDefault = stripeObjectId(
    customer.invoice_settings?.default_payment_method,
  );
  if (customerDefault) return customerDefault;

  const paymentMethods = await stripe.paymentMethods.list({
    customer: pause.stripeCustomerId,
    limit: 1,
  });
  return paymentMethods.data[0]?.id;
}

function pauseAnalyticsProperties(
  pause: SubscriptionPauseRecord,
  trigger: ResumeTrigger,
) {
  return {
    userId: pause.userId,
    org_id: pause.organizationId,
    subscription_tier: pause.subscriptionTier,
    plan: pause.stripePriceLookupKey,
    stripe_price_lookup_key: pause.stripePriceLookupKey,
    stripe_customer_id: pause.stripeCustomerId,
    paused_stripe_subscription_id: pause.stripeSubscriptionId,
    stripe_price_id: pause.stripePriceId,
    pause_months: pause.pauseMonths,
    pause_id: pause.id,
    resume_trigger: trigger,
    resume_attempt_count: pause.resumeAttemptCount,
  };
}

function resumeMetadata(
  pause: SubscriptionPauseRecord,
  surface: string,
): Stripe.MetadataParam {
  return {
    checkoutType: PAUSE_RESUME_CHECKOUT_TYPE,
    checkoutSource: PAUSE_RESUME_CHECKOUT_TYPE,
    checkoutSurface: surface,
    hackeraiPauseId: pause.id,
    hackeraiResumedFromSubscriptionId: pause.stripeSubscriptionId,
  };
}

function triggerFromSurface(
  subscription: Stripe.Subscription,
  fallback: ResumeTrigger,
): ResumeTrigger {
  const surface = subscription.metadata?.checkoutSurface;
  if (surface === MANUAL_SURFACE) return "manual";
  if (surface === CRON_SURFACE) return "cron";
  return fallback;
}

/**
 * Take the serialized Convex claim, then the deletion barrier, before any
 * Stripe read or write. Returns null when another worker owns the pause,
 * it is no longer resumable, or account deletion won.
 */
async function claimResume(
  pause: SubscriptionPauseRecord,
  options: { manual: boolean; now: number },
): Promise<{
  convex: ConvexClient;
  key: string;
  claimed: SubscriptionPauseRecord;
} | null> {
  const convex = getConvexClient();
  const key = serviceKey();
  const claimed = await convex.mutation(api.subscriptionPauses.claimResume, {
    serviceKey: key,
    pauseId: pause.id,
    now: options.now,
    manual: options.manual,
    maxAttempts: PAUSE_RESUME_MAX_ATTEMPTS,
  });
  if (!claimed || claimed.resumeClaimedAt === undefined) return null;

  const sideEffectAuthorized = await convex.mutation(
    api.subscriptionPauses.authorizeResumeSideEffect,
    {
      serviceKey: key,
      pauseId: claimed.id,
      resumeClaimedAt: claimed.resumeClaimedAt,
      resumeAttemptCount: claimed.resumeAttemptCount,
      authorizedAt: options.now,
    },
  );
  return sideEffectAuthorized ? { convex, key, claimed } : null;
}

/**
 * Re-create the paused subscription with the same price.
 *
 * - `cron` charges the saved card when the pause is due.
 * - `manual` ("Resume now") never charges: it returns Stripe's hosted invoice
 *   page for a `default_incomplete` subscription and the pause completes only
 *   once `invoice.paid` reconciles it (see `reconcilePaidPauseResume`).
 *
 * Every path holds the Convex claim, so concurrent clicks, cron runs and
 * webhook deliveries cannot create a second subscription.
 */
export async function resumePausedSubscription(
  pause: SubscriptionPauseRecord,
  options: { trigger: ResumeTrigger; now?: number },
): Promise<ResumePausedSubscriptionOutcome> {
  await assertUserCanStartBillingTransaction(pause.userId);
  const now = options.now ?? Date.now();
  const manual = options.trigger === "manual";

  const claim = await claimResume(pause, { manual, now });
  if (!claim) return { outcome: "not_claimable" };

  const context: ClaimedResume = {
    ...claim,
    priorStatus: pause.status,
    trigger: options.trigger,
    now,
    analytics: pauseAnalyticsProperties(claim.claimed, options.trigger),
  };
  return manual
    ? startCustomerConfirmedResume(context)
    : resumeWithSavedCard(context);
}

/**
 * Release an unpaid attempt's claim without consuming the pause: restore its
 * pre-claim status and keep its scheduled resume time, deferred only while
 * one of this pause's invoices could still be paid.
 */
async function releaseUnpaidClaim(
  context: ClaimedResume,
  holdUntil?: number,
): Promise<boolean> {
  const { convex, key, claimed, now } = context;
  const lastError = claimed.lastResumeError;
  try {
    await convex.mutation(api.subscriptionPauses.markResumeFailed, {
      serviceKey: key,
      pauseId: claimed.id,
      unchargedClaim: {
        claimedAt: claimed.resumeClaimedAt!,
        attemptCount: claimed.resumeAttemptCount,
        restoreScheduled: context.priorStatus === "scheduled",
      },
      ...(lastError !== undefined && { error: lastError }),
      // A terminal failure stays terminal: a manual attempt must not opt the
      // customer back into automatic charges of the card that already failed.
      ...(context.priorStatus !== "resume_failed" && {
        retryAt: Math.max(claimed.resumeAt, holdUntil ?? 0),
      }),
      failedAt: now,
    });
    return true;
  } catch (error) {
    // The claim expires on its own; the next claimant re-reads Stripe.
    phLogger.error("subscription_pause_resume_state_update_failed", {
      event: "subscription_pause_resume_state_update_failed",
      ...context.analytics,
      error,
    });
    return false;
  }
}

async function markSucceeded(
  context: ClaimedResume,
  subscription: Stripe.Subscription,
): Promise<void> {
  await context.convex.mutation(api.subscriptionPauses.markResumeSucceeded, {
    serviceKey: context.key,
    pauseId: context.claimed.id,
    resumedStripeSubscriptionId: subscription.id,
    resumedAt: context.now,
  });
}

function emitResumed(
  context: ClaimedResume,
  subscription: Stripe.Subscription,
  trigger: ResumeTrigger,
): void {
  const { claimed, now } = context;
  phLogger.event(
    PAID_FUNNEL_EVENTS.subscriptionPauseResumed,
    paidFunnelProperties({
      ...context.analytics,
      resume_trigger: trigger,
      stripe_subscription_id: subscription.id,
      subscription_status: subscription.status,
      paused_duration_ms: claimed.pauseEffectiveAt
        ? Math.max(0, now - claimed.pauseEffectiveAt)
        : undefined,
      // One success per pause across cron, manual and webhook reconciliation.
      $insert_id: `${PAID_FUNNEL_EVENTS.subscriptionPauseResumed}:${claimed.id}`,
      $set: {
        subscription_tier: claimed.subscriptionTier,
        last_subscription_pause_resumed_at: new Date(now).toISOString(),
      },
    }),
  );
}

/** Settle outcomes decided by subscriptions that already exist. */
async function settleExistingSubscription(
  context: ClaimedResume,
  state: Exclude<PauseResumeSubscriptionState, { kind: "none" }>,
): Promise<ResumePausedSubscriptionOutcome> {
  const { convex, key, claimed, now } = context;
  switch (state.kind) {
    case "resumed": {
      // A previous attempt (or a hosted payment) created the subscription
      // but could not record it. Reconcile it as resumed, not superseded.
      const subscription = state.subscription;
      await markSucceeded(context, subscription);
      phLogger.info("subscription_pause_resume_reconciled", {
        event: "subscription_pause_resume_reconciled",
        ...context.analytics,
        stripe_subscription_id: subscription.id,
      });
      if (isOwnPauseResumeSubscription(subscription, claimed)) {
        emitResumed(
          context,
          subscription,
          triggerFromSurface(subscription, context.trigger),
        );
      }
      return { outcome: "resumed", stripeSubscriptionId: subscription.id };
    }
    case "superseded": {
      await convex.mutation(api.subscriptionPauses.markPauseSuperseded, {
        serviceKey: key,
        pauseId: claimed.id,
        stripeSubscriptionId: state.subscription.id,
        supersededAt: now,
      });
      phLogger.info("subscription_pause_superseded", {
        event: "subscription_pause_superseded",
        ...context.analytics,
        stripe_subscription_id: state.subscription.id,
      });
      return {
        outcome: "superseded",
        stripeSubscriptionId: state.subscription.id,
      };
    }
    case "conflict": {
      await releaseUnpaidClaim(
        context,
        pendingPaymentHoldUntil(state.subscription, now),
      );
      phLogger.warn("subscription_pause_resume_conflict", {
        event: "subscription_pause_resume_conflict",
        ...context.analytics,
        conflict_reason: state.reason,
        stripe_subscription_id: state.subscription.id,
        subscription_status: state.subscription.status,
      });
      return {
        outcome: "failed",
        failureKind: "unexpected",
        retryScheduled: context.priorStatus !== "resume_failed",
        message:
          state.reason === "other_plan_active"
            ? PAUSE_RESUME_PAYMENT_MESSAGES.otherPlanActive
            : PAUSE_RESUME_PAYMENT_MESSAGES.otherPaymentPending,
      };
    }
    case "payment_pending":
      return offerPendingPayment(context, state.subscription);
  }
}

async function pendingInvoice(
  subscription: Stripe.Subscription,
): Promise<Stripe.Invoice | undefined> {
  const latest = subscription.latest_invoice;
  if (latest && typeof latest === "object") return latest;
  const invoiceId = stripeObjectId(latest);
  return invoiceId ? stripe.invoices.retrieve(invoiceId) : undefined;
}

/**
 * This pause's first invoice is unpaid. Never pay it here: the manual caller
 * gets Stripe's page back and automatic resume waits until it is paid or
 * expires, so the customer's own choice of card is never overridden.
 */
async function offerPendingPayment(
  context: ClaimedResume,
  subscription: Stripe.Subscription,
): Promise<ResumePausedSubscriptionOutcome> {
  const payment = pendingResumePayment(
    subscription,
    await pendingInvoice(subscription),
    context.claimed,
  );
  await releaseUnpaidClaim(
    context,
    pendingPaymentHoldUntil(subscription, context.now),
  );

  if (payment.status === "unavailable") {
    phLogger.warn("subscription_pause_resume_payment_unavailable", {
      event: "subscription_pause_resume_payment_unavailable",
      ...context.analytics,
      stripe_subscription_id: subscription.id,
      unavailable_reason: payment.reason,
    });
    return {
      outcome: "failed",
      failureKind: "unexpected",
      retryScheduled: context.priorStatus !== "resume_failed",
      message: PAUSE_RESUME_PAYMENT_MESSAGES.paymentPageUnavailable,
    };
  }

  phLogger.info("subscription_pause_resume_payment_pending", {
    event: "subscription_pause_resume_payment_pending",
    ...context.analytics,
    stripe_subscription_id: subscription.id,
    stripe_invoice_id: payment.invoiceId,
    payment_status: payment.status,
  });
  if (payment.status === "payable" && context.trigger === "manual") {
    return {
      outcome: "payment_required",
      stripeSubscriptionId: subscription.id,
      paymentUrl: payment.paymentUrl,
    };
  }
  return { outcome: "payment_pending", stripeSubscriptionId: subscription.id };
}

/** "Resume now": create or re-open the hosted first-invoice payment. */
async function startCustomerConfirmedResume(
  context: ClaimedResume,
): Promise<ResumePausedSubscriptionOutcome> {
  const { claimed } = context;
  try {
    const history = await listCustomerSubscriptions(claimed.stripeCustomerId);
    const state = classifyPauseResumeSubscriptions(history, claimed);
    if (state.kind !== "none") {
      return await settleExistingSubscription(context, state);
    }

    // Keep ambiguous create retries idempotent. A confirmed expired/canceled
    // predecessor starts a new invoice even inside Stripe’s key retention window.
    const predecessor = history.find((sub) =>
      isOwnPauseResumeSubscription(sub, claimed),
    );
    const subscription = await stripe.subscriptions.create(
      customerConfirmedResumeParams(
        claimed,
        resumeMetadata(claimed, MANUAL_SURFACE),
      ),
      {
        idempotencyKey: `pause_resume_manual:${claimed.id}:${predecessor?.id ?? "initial"}`,
      },
    );

    if (isPaidPauseResumeSubscription(subscription, claimed)) {
      // Nothing was due (for example account credit covered the invoice).
      await recordCreatedSubscription(context, subscription);
      return { outcome: "resumed", stripeSubscriptionId: subscription.id };
    }
    return await offerPendingPayment(context, subscription);
  } catch (error) {
    // No card was charged on this path; keep the pause usable as it was.
    await releaseUnpaidClaim(context);
    phLogger.event(
      PAID_FUNNEL_EVENTS.subscriptionPauseResumeFailed,
      paidFunnelProperties({
        ...context.analytics,
        failure_kind: "unexpected",
        retry_scheduled: false,
        $insert_id: `${PAID_FUNNEL_EVENTS.subscriptionPauseResumeFailed}:${claimed.id}:${claimed.resumeAttemptCount}`,
      }),
    );
    phLogger.error("subscription_pause_resume_failed", {
      event: "subscription_pause_resume_failed",
      ...context.analytics,
      error,
    });
    return {
      outcome: "failed",
      failureKind: "unexpected",
      retryScheduled: false,
      message: PAUSE_RESUME_PAYMENT_MESSAGES.resumeFailed,
    };
  }
}

/**
 * The subscription now exists and is paid; a failed bookkeeping write must
 * not turn the outcome into a failure or trigger another creation attempt.
 */
async function recordCreatedSubscription(
  context: ClaimedResume,
  subscription: Stripe.Subscription,
): Promise<void> {
  try {
    await markSucceeded(context, subscription);
  } catch (markError) {
    phLogger.error("subscription_pause_resume_state_update_failed", {
      event: "subscription_pause_resume_state_update_failed",
      ...context.analytics,
      stripe_subscription_id: subscription.id,
      error: markError,
    });
  }
  emitResumed(context, subscription, context.trigger);
}

/** Automatic resume at the scheduled time, charging the saved card. */
async function resumeWithSavedCard(
  context: ClaimedResume,
): Promise<ResumePausedSubscriptionOutcome> {
  const { convex, key, claimed, now } = context;
  try {
    const state = classifyPauseResumeSubscriptions(
      await listCustomerSubscriptions(claimed.stripeCustomerId),
      claimed,
    );
    if (state.kind !== "none") {
      return await settleExistingSubscription(context, state);
    }

    const paymentMethodId = await resolvePaymentMethodId(claimed);
    if (!paymentMethodId) {
      await convex.mutation(api.subscriptionPauses.markResumeFailed, {
        serviceKey: key,
        pauseId: claimed.id,
        error: "no_payment_method",
        failedAt: now,
      });
      phLogger.event(
        PAID_FUNNEL_EVENTS.subscriptionPauseResumeFailed,
        paidFunnelProperties({
          ...context.analytics,
          failure_kind: "no_payment_method",
          retry_scheduled: false,
          $insert_id: `${PAID_FUNNEL_EVENTS.subscriptionPauseResumeFailed}:${claimed.id}:${claimed.resumeAttemptCount}`,
        }),
      );
      return {
        outcome: "failed",
        failureKind: "no_payment_method",
        retryScheduled: false,
        message: PAYMENT_METHOD_MISSING_MESSAGE,
      };
    }

    // Scoped to the claim attempt: a retry after a declined card must be a
    // fresh request, while transport-level retries of this attempt cannot
    // create a second subscription.
    const subscription = await stripe.subscriptions.create(
      {
        customer: claimed.stripeCustomerId,
        items: [{ price: claimed.stripePriceId, quantity: claimed.quantity }],
        default_payment_method: paymentMethodId,
        payment_behavior: "error_if_incomplete",
        metadata: resumeMetadata(claimed, CRON_SURFACE),
      },
      {
        idempotencyKey: `pause_resume:${claimed.id}:${claimed.resumeAttemptCount}`,
      },
    );

    await recordCreatedSubscription(context, subscription);
    return { outcome: "resumed", stripeSubscriptionId: subscription.id };
  } catch (error) {
    const paymentFailed = isStripeCardError(error);
    const retryScheduled =
      paymentFailed && claimed.resumeAttemptCount < PAUSE_RESUME_MAX_ATTEMPTS;

    try {
      await convex.mutation(api.subscriptionPauses.markResumeFailed, {
        serviceKey: key,
        pauseId: claimed.id,
        error: errorMessage(error),
        ...(retryScheduled && { retryAt: now + PAUSE_RESUME_RETRY_DELAY_MS }),
        failedAt: now,
      });
    } catch (markError) {
      phLogger.error("subscription_pause_resume_state_update_failed", {
        event: "subscription_pause_resume_state_update_failed",
        ...context.analytics,
        error: markError,
      });
    }

    phLogger.event(
      PAID_FUNNEL_EVENTS.subscriptionPauseResumeFailed,
      paidFunnelProperties({
        ...context.analytics,
        failure_kind: paymentFailed ? "payment_failed" : "unexpected",
        retry_scheduled: retryScheduled,
        $insert_id: `${PAID_FUNNEL_EVENTS.subscriptionPauseResumeFailed}:${claimed.id}:${claimed.resumeAttemptCount}`,
      }),
    );
    if (!paymentFailed) {
      phLogger.error("subscription_pause_resume_failed", {
        event: "subscription_pause_resume_failed",
        ...context.analytics,
        error,
      });
    }

    return {
      outcome: "failed",
      failureKind: paymentFailed ? "payment_failed" : "unexpected",
      retryScheduled,
      message: paymentFailed
        ? BILLING_ERRORS.resumePaymentFailed
        : errorMessage(error),
    };
  }
}

export type PaidPauseResumeReconciliation =
  | "resumed"
  /** Not a pause-resume subscription. */
  | "not_applicable"
  /** The pause is already resumed, superseded or canceled, or not this customer's. */
  | "inactive";

/**
 * Complete a pause from the paid first invoice of its resume subscription.
 * Called by `invoice.paid` after its entitlement checks, through the same
 * claim and deletion barrier as every other resume. Throws while another
 * worker holds the claim so Stripe redelivers the event.
 */
export async function reconcilePaidPauseResume(args: {
  subscription: Stripe.Subscription;
  customerId: string;
  userIds: readonly string[];
  now: number;
}): Promise<PaidPauseResumeReconciliation> {
  const { subscription, customerId, now } = args;
  const pauseId = subscription.metadata?.hackeraiPauseId;
  if (
    !pauseId ||
    subscription.metadata?.checkoutType !== PAUSE_RESUME_CHECKOUT_TYPE ||
    stripeObjectId(subscription.customer) !== customerId
  ) {
    return "not_applicable";
  }

  const convex = getConvexClient();
  const key = serviceKey();
  const findPause = async () => {
    for (const userId of args.userIds) {
      const pause = await convex.query(
        api.subscriptionPauses.getActivePauseForUser,
        { serviceKey: key, userId },
      );
      if (pause?.id === pauseId && pause.stripeCustomerId === customerId) {
        return pause;
      }
    }
    return null;
  };

  const pause = await findPause();
  if (!pause) return "inactive";
  if (!isPaidPauseResumeSubscription(subscription, pause)) {
    phLogger.error("subscription_pause_resume_payment_mismatch", {
      event: "subscription_pause_resume_payment_mismatch",
      pause_id: pause.id,
      stripe_customer_id: customerId,
      stripe_subscription_id: subscription.id,
      subscription_status: subscription.status,
      requires_manual_reconciliation: true,
    });
    return "inactive";
  }

  const claim = await claimResume(pause, { manual: true, now });
  if (!claim) {
    if (await findPause()) {
      throw new Error(
        "Subscription pause resume is in progress; retry the paid invoice",
      );
    }
    return "inactive";
  }

  const trigger = triggerFromSurface(subscription, "manual");
  const context: ClaimedResume = {
    ...claim,
    priorStatus: pause.status,
    trigger,
    now,
    analytics: pauseAnalyticsProperties(claim.claimed, trigger),
  };
  // A failed write leaves the claim to expire; the throw makes Stripe retry.
  await markSucceeded(context, subscription);
  phLogger.info("subscription_pause_resume_paid", {
    event: "subscription_pause_resume_paid",
    ...context.analytics,
    stripe_subscription_id: subscription.id,
  });
  emitResumed(context, subscription, trigger);
  return "resumed";
}
