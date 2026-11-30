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
  PAUSE_RESUME_PAYMENT_RECHECK_MS,
  classifyPauseResumeSubscriptions,
  listCustomerSubscriptions,
  customerConfirmedResumeParams,
  isOpenSubscriptionCheckout,
  isOwnPauseResumeSubscription,
  isPaidPauseResumeSubscription,
  openCheckoutHoldUntil,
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
type ClaimedPause = NonNullable<
  FunctionReturnType<typeof api.subscriptionPauses.claimResume>
>;

/** A pause this process holds the serialized resume claim for. */
type ClaimedResume = {
  convex: ConvexClient;
  key: string;
  claimed: ClaimedPause;
  /**
   * Caller's pre-claim read. Only a fallback for claims without the origin
   * Convex records atomically (`claimed.resumeClaimOriginStatus`).
   */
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

/** An open subscription-mode Checkout that could start a competing plan. */
async function findOpenSubscriptionCheckout(
  customerId: string,
): Promise<Stripe.Checkout.Session | undefined> {
  let startingAfter: string | undefined;
  for (;;) {
    const page = await stripe.checkout.sessions.list({
      customer: customerId,
      status: "open",
      limit: 100,
      ...(startingAfter && { starting_after: startingAfter }),
    });
    const open = page.data.find(isOpenSubscriptionCheckout);
    if (open) return open;
    if (!page.has_more) return undefined;
    const lastId = page.data.at(-1)?.id;
    if (!lastId || lastId === startingAfter)
      throw new Error("Incomplete Stripe Checkout history");
    startingAfter = lastId;
  }
}

function createDefinitelyRejected(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { type, statusCode } = error as { type?: string; statusCode?: number };
  return (
    (type === "StripeInvalidRequestError" &&
      (statusCode === 400 || statusCode === 404)) ||
    type === "StripeAuthenticationError" ||
    type === "StripePermissionError"
  );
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
  claimed: ClaimedPause;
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

/** The status this claim started from, as Convex recorded it atomically. */
function claimOrigin(
  context: ClaimedResume,
): SubscriptionPauseRecord["status"] {
  return context.claimed.resumeClaimOriginStatus ?? context.priorStatus;
}

/** Automatic resume stays scheduled unless the pause had failed terminally. */
function automaticRetryRemains(context: ClaimedResume): boolean {
  return claimOrigin(context) !== "resume_failed";
}

/**
 * Release an unpaid attempt's claim without consuming the pause: restore its
 * pre-claim status and keep its scheduled resume time, deferred only while
 * one of this pause's invoices could still be paid.
 */
async function releaseUnpaidClaim(
  context: ClaimedResume,
  holdUntil?: number,
  resolvedCreateKey?: string,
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
        restoreScheduled: claimOrigin(context) === "scheduled",
        ...(resolvedCreateKey !== undefined && {
          resolvedCreateKey,
        }),
      },
      ...(lastError !== undefined && { error: lastError }),
      // A terminal failure stays terminal: a manual attempt must not opt the
      // customer back into automatic charges of the card that already failed.
      // Convex enforces this from the recorded origin as well.
      ...(automaticRetryRemains(context) && {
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
        retryScheduled: automaticRetryRemains(context),
        message:
          state.reason === "other_plan_active"
            ? PAUSE_RESUME_PAYMENT_MESSAGES.otherPlanActive
            : PAUSE_RESUME_PAYMENT_MESSAGES.otherPaymentPending,
      };
    }
    case "payment_pending":
      if (context.trigger === "cron") {
        // Automatic resume never offers or inspects the customer's payment
        // page; it only waits until Stripe can no longer collect it.
        await releaseUnpaidClaim(
          context,
          pendingPaymentHoldUntil(state.subscription, now),
          state.subscription.metadata.hackeraiResumeRequestKey,
        );
        phLogger.info("subscription_pause_resume_payment_pending", {
          event: "subscription_pause_resume_payment_pending",
          ...context.analytics,
          stripe_subscription_id: state.subscription.id,
        });
        return {
          outcome: "payment_pending",
          stripeSubscriptionId: state.subscription.id,
        };
      }
      return offerPendingPayment(context, state.subscription);
  }
}

/** Another subscription Checkout is open; wait for it instead of creating. */
async function deferForOpenCheckout(
  context: ClaimedResume,
  session: Stripe.Checkout.Session,
  resolvedCreateKey?: string,
): Promise<ResumePausedSubscriptionOutcome> {
  await releaseUnpaidClaim(
    context,
    openCheckoutHoldUntil(session, context.now),
    resolvedCreateKey,
  );
  phLogger.warn("subscription_pause_resume_conflict", {
    event: "subscription_pause_resume_conflict",
    ...context.analytics,
    conflict_reason: "checkout_open",
    stripe_checkout_session_id: session.id,
  });
  return {
    outcome: "failed",
    failureKind: "unexpected",
    retryScheduled: automaticRetryRemains(context),
    message: PAUSE_RESUME_PAYMENT_MESSAGES.otherPaymentPending,
  };
}

/** Automatic resume waits out an unresolved customer-confirmed create. */
async function deferForPendingRequest(
  context: ClaimedResume,
  until: number,
): Promise<ResumePausedSubscriptionOutcome> {
  await releaseUnpaidClaim(context, until);
  phLogger.info("subscription_pause_resume_deferred", {
    event: "subscription_pause_resume_deferred",
    ...context.analytics,
    defer_reason: "manual_request_unresolved",
    retry_at: new Date(until).toISOString(),
  });
  return { outcome: "not_claimable" };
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
    subscription.metadata.hackeraiResumeRequestKey,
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
      retryScheduled: automaticRetryRemains(context),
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

/** A known terminal Stripe object proves this particular create has finished. */
function terminalResumeRequestKey(
  history: Stripe.Subscription[],
  claimed: ClaimedPause,
) {
  const key = claimed.resumeCreateKey;
  if (!key) return undefined;
  return history.some(
    (sub) =>
      (sub.status === "incomplete_expired" || sub.status === "canceled") &&
      isOwnPauseResumeSubscription(sub, claimed) &&
      sub.metadata.hackeraiResumeRequestKey === key,
  )
    ? key
    : undefined;
}

/** "Resume now": create or re-open the hosted first-invoice payment. */
async function startCustomerConfirmedResume(
  context: ClaimedResume,
): Promise<ResumePausedSubscriptionOutcome> {
  const { claimed, convex, key, now } = context;
  let request:
    | FunctionReturnType<
        typeof api.subscriptionPauses.reserveManualResumeRequest
      >
    | undefined;
  let createSent = false;
  try {
    const history = await listCustomerSubscriptions(
      stripe,
      claimed.stripeCustomerId,
    );
    const state = classifyPauseResumeSubscriptions(history, claimed);
    if (state.kind !== "none") {
      return await settleExistingSubscription(context, state);
    }

    // Persist the key before Stripe sees it, then check Checkout: a regular
    // checkout created later observes this marker, one created earlier is
    // listed here. Within the key's horizon every retry replays the same
    // request, so an ambiguous earlier create can never be duplicated.
    request = await convex.mutation(
      api.subscriptionPauses.reserveManualResumeRequest,
      {
        serviceKey: key,
        pauseId: claimed.id,
        resumeClaimedAt: claimed.resumeClaimedAt!,
        resumeAttemptCount: claimed.resumeAttemptCount,
        now,
        terminalRequestKey: terminalResumeRequestKey(history, claimed),
      },
    );
    if (!request) return { outcome: "not_claimable" };
    if (
      !request.fresh &&
      (now >= request.until ||
        !request.idempotencyKey.startsWith("pause_resume_manual:"))
    ) {
      await releaseUnpaidClaim(context, now + PAUSE_RESUME_PAYMENT_RECHECK_MS);
      phLogger.warn("subscription_pause_resume_needs_reconciliation", {
        ...context.analytics,
        requires_manual_reconciliation: true,
      });
      return {
        outcome: "failed",
        failureKind: "unexpected",
        retryScheduled: false,
        message: PAUSE_RESUME_PAYMENT_MESSAGES.unconfirmedRequest,
      };
    }

    const checkout = await findOpenSubscriptionCheckout(
      claimed.stripeCustomerId,
    );
    if (checkout) {
      return await deferForOpenCheckout(
        context,
        checkout,
        request.fresh ? request.idempotencyKey : undefined,
      );
    }

    createSent = true;
    const subscription = await stripe.subscriptions.create(
      customerConfirmedResumeParams(claimed, {
        ...resumeMetadata(claimed, MANUAL_SURFACE),
        hackeraiResumeRequestKey: request.idempotencyKey,
      }),
      { idempotencyKey: request.idempotencyKey },
    );

    if (history.some((existing) => existing.id === subscription.id)) {
      // Stripe replayed this key's earlier response for a subscription that
      // has since expired; its page can no longer be paid.
      await releaseUnpaidClaim(context);
      phLogger.warn("subscription_pause_resume_replayed", {
        event: "subscription_pause_resume_replayed",
        ...context.analytics,
        stripe_subscription_id: subscription.id,
      });
      return {
        outcome: "failed",
        failureKind: "unexpected",
        retryScheduled: automaticRetryRemains(context),
        message: PAUSE_RESUME_PAYMENT_MESSAGES.unconfirmedRequest,
      };
    }

    if (isPaidPauseResumeSubscription(subscription, claimed)) {
      // Nothing was due (for example account credit covered the invoice).
      await recordCreatedSubscription(context, subscription);
      return { outcome: "resumed", stripeSubscriptionId: subscription.id };
    }
    return await offerPendingPayment(context, subscription);
  } catch (error) {
    // No card was charged on this path; keep the pause usable as it was.
    // A key that never reached Stripe is released; a sent one is retained.
    await releaseUnpaidClaim(
      context,
      undefined,
      request?.fresh && (!createSent || createDefinitelyRejected(error))
        ? request.idempotencyKey
        : undefined,
    );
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
      // Stripe replays a server error for this key until its horizon.
      message:
        request && createSent && !createDefinitelyRejected(error)
          ? PAUSE_RESUME_PAYMENT_MESSAGES.unconfirmedRequest
          : PAUSE_RESUME_PAYMENT_MESSAGES.resumeFailed,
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
  let chargeAttemptCount: number | undefined;
  const chargeKey = `pause_resume:${claimed.id}:${claimed.resumeAttemptCount}`;
  try {
    const history = await listCustomerSubscriptions(
      stripe,
      claimed.stripeCustomerId,
    );
    const state = classifyPauseResumeSubscriptions(history, claimed);
    if (state.kind !== "none") {
      return await settleExistingSubscription(context, state);
    }

    const terminalRequestKey = terminalResumeRequestKey(history, claimed);
    // A manual create may still be unresolved at Stripe (lost response,
    // cached error or a crash before its release); never create beside it.
    if (claimed.resumeReplayUntil !== undefined && !terminalRequestKey) {
      return await deferForPendingRequest(
        context,
        claimed.resumeReplayUntil > now
          ? claimed.resumeReplayUntil
          : now + PAUSE_RESUME_PAYMENT_RECHECK_MS,
      );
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

    const checkout = await findOpenSubscriptionCheckout(
      claimed.stripeCustomerId,
    );
    if (checkout) return await deferForOpenCheckout(context, checkout);

    // Only now is the automatic budget spent; earlier exits are uncharged.
    const attempt = await convex.mutation(
      api.subscriptionPauses.beginSavedCardResumeAttempt,
      {
        serviceKey: key,
        pauseId: claimed.id,
        resumeClaimedAt: claimed.resumeClaimedAt!,
        resumeAttemptCount: claimed.resumeAttemptCount,
        maxAttempts: PAUSE_RESUME_MAX_ATTEMPTS,
        terminalRequestKey,
        now,
      },
    );
    switch (attempt.status) {
      case "claim_lost":
        return { outcome: "not_claimable" };
      case "request_pending":
        return await deferForPendingRequest(context, attempt.until);
      case "exhausted":
        // A crashed final attempt was reconciled above and created nothing.
        await convex.mutation(api.subscriptionPauses.markResumeFailed, {
          serviceKey: key,
          pauseId: claimed.id,
          error:
            claimed.lastResumeError ?? "automatic_resume_attempts_exhausted",
          failedAt: now,
        });
        phLogger.warn("subscription_pause_resume_attempts_exhausted", {
          event: "subscription_pause_resume_attempts_exhausted",
          ...context.analytics,
        });
        return {
          outcome: "failed",
          failureKind: "unexpected",
          retryScheduled: false,
          message: BILLING_ERRORS.resumePaymentFailed,
        };
      case "reserved":
        chargeAttemptCount = attempt.chargeAttemptCount;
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
        metadata: {
          ...resumeMetadata(claimed, CRON_SURFACE),
          hackeraiResumeRequestKey: chargeKey,
        },
      },
      {
        idempotencyKey: chargeKey,
      },
    );

    await recordCreatedSubscription(context, subscription);
    return { outcome: "resumed", stripeSubscriptionId: subscription.id };
  } catch (error) {
    const paymentFailed = isStripeCardError(error);
    const retryScheduled =
      paymentFailed &&
      chargeAttemptCount !== undefined &&
      chargeAttemptCount < PAUSE_RESUME_MAX_ATTEMPTS;

    try {
      await convex.mutation(api.subscriptionPauses.markResumeFailed, {
        serviceKey: key,
        pauseId: claimed.id,
        error: errorMessage(error),
        ...(chargeAttemptCount !== undefined &&
          (paymentFailed || createDefinitelyRejected(error)) && {
            rejectedChargeKey: chargeKey,
          }),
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
  paidPlan: { priceId: string; quantity: number };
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
  if (
    !isOwnPauseResumeSubscription(subscription, pause) ||
    args.paidPlan.priceId !== pause.stripePriceId ||
    args.paidPlan.quantity !== pause.quantity
  ) {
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

  // The first invoice was paid, but Stripe can deliver it before its
  // subscription becomes active. Leave the event available for redelivery.
  if (subscription.status === "incomplete") {
    throw new Error("Paid pause-resume subscription is still incomplete");
  }
  if (subscription.status === "incomplete_expired") return "inactive";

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
