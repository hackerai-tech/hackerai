import type Stripe from "stripe";
import type { FunctionArgs, FunctionReturnType } from "convex/server";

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
  PAUSE_RESUME_TRANSIENT_RETRY_MS,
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
      /** Convex confirmed automatic resume will try this pause again. */
      retryScheduled: boolean;
      message: string;
    };

const PAYMENT_METHOD_MISSING_MESSAGE = BILLING_ERRORS.resumeNoPaymentMethod;
const MANUAL_SURFACE = "account_settings";
const CRON_SURFACE = "pause_resume_cron";
/** Saved-card (automatic) create keys; manual ones are `pause_resume_manual:`. */
const SAVED_CARD_REQUEST_KEY_PREFIX = "pause_resume:";

/** Terminal state for a saved-card resume subscription canceled after creation. */
const RESUME_SUBSCRIPTION_CANCELED_ERROR = "resume_subscription_canceled";

type ConvexClient = ReturnType<typeof getConvexClient>;
type ClaimedPause = NonNullable<
  FunctionReturnType<typeof api.subscriptionPauses.claimResume>
>;
/** What Convex applied for a failure or release; never assumed from intent. */
type FailureWrite = FunctionReturnType<
  typeof api.subscriptionPauses.markResumeFailed
>;
const FAILURE_NOT_WRITTEN: FailureWrite = {
  applied: false,
  retryScheduled: false,
};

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

/**
 * Read open Checkout first, then subscription history. The resume claim
 * already stops regular checkout from issuing new URLs, so any Checkout that
 * could still start a plan is listed here, and one that completed before
 * this read has its subscription in the later history.
 */
async function readCustomerBillingState(claimed: ClaimedPause) {
  const checkout = await findOpenSubscriptionCheckout(claimed.stripeCustomerId);
  const history = await listCustomerSubscriptions(
    stripe,
    claimed.stripeCustomerId,
  );
  return { checkout, history };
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
  const manual = options.trigger === "manual";
  if (manual) {
    await assertUserCanStartBillingTransaction(pause.userId);
  }
  const now = options.now ?? Date.now();

  const claim = await claimResume(pause, { manual, now });
  if (!claim) return { outcome: "not_claimable" };

  const context: ClaimedResume = {
    ...claim,
    priorStatus: pause.status,
    trigger: options.trigger,
    now,
    analytics: pauseAnalyticsProperties(claim.claimed, options.trigger),
  };
  if (!manual) {
    // Defense-in-depth during deploy skew before Convex enforces active
    // suspensions inside claimResume. Release the uncharged claim on failure
    // so a transient lookup error does not leave the pause stuck resuming.
    try {
      await assertUserCanStartBillingTransaction(pause.userId);
    } catch (error) {
      await releaseUnpaidClaim(context);
      throw error;
    }
  }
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
 * Record a failure or release for this claim. A failed write, a lost claim
 * or an older Convex deployment's `null` all report nothing scheduled; the
 * claim then expires and the next claimant re-reads Stripe.
 */
async function writeResumeFailure(
  context: ClaimedResume,
  args: Omit<
    FunctionArgs<typeof api.subscriptionPauses.markResumeFailed>,
    "serviceKey" | "pauseId" | "failedAt"
  >,
): Promise<FailureWrite> {
  const { convex, key, claimed, now } = context;
  try {
    const write: FailureWrite | null = await convex.mutation(
      api.subscriptionPauses.markResumeFailed,
      { serviceKey: key, pauseId: claimed.id, ...args, failedAt: now },
    );
    return write?.applied === true ? write : FAILURE_NOT_WRITTEN;
  } catch (error) {
    phLogger.error("subscription_pause_resume_state_update_failed", {
      event: "subscription_pause_resume_state_update_failed",
      ...context.analytics,
      error,
    });
    return FAILURE_NOT_WRITTEN;
  }
}

/**
 * Release an unpaid attempt's claim without consuming the pause: restore its
 * pre-claim status and keep its scheduled resume time, deferred only while
 * one of this pause's invoices could still be paid.
 */
function releaseUnpaidClaim(
  context: ClaimedResume,
  {
    holdUntil,
    resolvedCreateKey,
    error,
  }: { holdUntil?: number; resolvedCreateKey?: string; error?: string } = {},
): Promise<FailureWrite> {
  const { claimed } = context;
  const lastError = error ?? claimed.lastResumeError;
  return writeResumeFailure(context, {
    unchargedClaim: {
      claimedAt: claimed.resumeClaimedAt!,
      attemptCount: claimed.resumeAttemptCount,
      restoreScheduled: claimOrigin(context) === "scheduled",
      ...(resolvedCreateKey !== undefined && { resolvedCreateKey }),
    },
    ...(lastError !== undefined && { error: lastError }),
    // A terminal failure stays terminal: a manual attempt must not opt the
    // customer back into automatic charges of the card that already failed.
    // Convex enforces this from the recorded origin as well.
    ...(automaticRetryRemains(context) && {
      retryAt: Math.max(claimed.resumeAt, holdUntil ?? 0),
    }),
  });
}

/** Terminal writes apply only while this exact claim holds the pause. */
function claimFence(context: ClaimedResume) {
  return {
    claimedAt: context.claimed.resumeClaimedAt!,
    attemptCount: context.claimed.resumeAttemptCount,
  };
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
      const release = await releaseUnpaidClaim(context, {
        holdUntil: pendingPaymentHoldUntil(state.subscription, now),
      });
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
        retryScheduled: release.retryScheduled,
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
        await releaseUnpaidClaim(context, {
          holdUntil: pendingPaymentHoldUntil(state.subscription, now),
          resolvedCreateKey:
            state.subscription.metadata.hackeraiResumeRequestKey,
        });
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
  const release = await releaseUnpaidClaim(context, {
    holdUntil: openCheckoutHoldUntil(session, context.now),
    resolvedCreateKey,
  });
  phLogger.warn("subscription_pause_resume_conflict", {
    event: "subscription_pause_resume_conflict",
    ...context.analytics,
    conflict_reason: "checkout_open",
    stripe_checkout_session_id: session.id,
  });
  return {
    outcome: "failed",
    failureKind: "unexpected",
    retryScheduled: release.retryScheduled,
    message: PAUSE_RESUME_PAYMENT_MESSAGES.otherPaymentPending,
  };
}

/**
 * Automatic resume waits out a create it cannot reissue: a customer-confirmed
 * one, a legacy saved-card one without a pinned card, or any past its replay
 * horizon. It keeps rechecking Stripe history and never mints a new key.
 */
async function deferForPendingRequest(
  context: ClaimedResume,
): Promise<ResumePausedSubscriptionOutcome> {
  const { claimed, now } = context;
  const replayUntil = claimed.resumeReplayUntil ?? now;
  const until =
    replayUntil > now ? replayUntil : now + PAUSE_RESUME_PAYMENT_RECHECK_MS;
  const release = await releaseUnpaidClaim(context, { holdUntil: until });
  // Only Stripe's request log can prove such a create made no charge.
  const needsOperator =
    replayUntil <= now ||
    claimed.resumeCreateKey?.startsWith(SAVED_CARD_REQUEST_KEY_PREFIX) === true;
  (needsOperator ? phLogger.warn : phLogger.info)(
    "subscription_pause_resume_deferred",
    {
      event: "subscription_pause_resume_deferred",
      ...context.analytics,
      defer_reason: "request_unresolved",
      ...(release.retryScheduled && {
        retry_at: new Date(until).toISOString(),
      }),
      ...(needsOperator && { requires_manual_reconciliation: true }),
    },
  );
  return { outcome: "not_claimable" };
}

/** The pinned saved-card create may still be reissued under its own key. */
function savedCardRequestReplayable(claimed: ClaimedPause, now: number) {
  return (
    claimed.resumeCreateKey?.startsWith(SAVED_CARD_REQUEST_KEY_PREFIX) ===
      true &&
    claimed.resumeCreatePaymentMethodId !== undefined &&
    claimed.resumeReplayUntil !== undefined &&
    now < claimed.resumeReplayUntil
  );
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
  const release = await releaseUnpaidClaim(context, {
    holdUntil: pendingPaymentHoldUntil(subscription, context.now),
    resolvedCreateKey: subscription.metadata.hackeraiResumeRequestKey,
  });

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
      retryScheduled: release.retryScheduled,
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
  // A canceled saved-card subscription was charged when it was created, so
  // it never frees that request's charge for another attempt.
  const savedCard = key.startsWith(SAVED_CARD_REQUEST_KEY_PREFIX);
  return history.some(
    (sub) =>
      (sub.status === "incomplete_expired" ||
        (sub.status === "canceled" && !savedCard)) &&
      isOwnPauseResumeSubscription(sub, claimed) &&
      sub.metadata.hackeraiResumeRequestKey === key,
  )
    ? key
    : undefined;
}

/**
 * The subscription `requestKey` (a pinned saved-card create) produced, now
 * canceled. Its charge is final, so the request is terminal without freeing
 * another charge, whatever Stripe's idempotency cache still returns for it.
 */
function canceledSavedCardSubscription(
  subscriptions: readonly Stripe.Subscription[],
  claimed: ClaimedPause,
  requestKey = claimed.resumeCreateKey,
): Stripe.Subscription | undefined {
  if (!requestKey?.startsWith(SAVED_CARD_REQUEST_KEY_PREFIX)) return undefined;
  return subscriptions.find(
    (sub) =>
      sub.status === "canceled" &&
      isOwnPauseResumeSubscription(sub, claimed) &&
      sub.metadata.hackeraiResumeRequestKey === requestKey,
  );
}

/**
 * Settle a canceled saved-card resume: clear its request and fail the pause
 * terminally, so automatic resume never charges again and nothing reports a
 * resume. The customer may still restart from account settings, and a paid
 * first invoice still reconciles through `reconcilePaidPauseResume`.
 */
async function settleCanceledResume(
  context: ClaimedResume,
  subscription: Stripe.Subscription,
): Promise<ResumePausedSubscriptionOutcome> {
  const write = await writeResumeFailure(context, {
    error: RESUME_SUBSCRIPTION_CANCELED_ERROR,
    claim: claimFence(context),
    resolvedCreateKey: subscription.metadata.hackeraiResumeRequestKey,
  });
  phLogger.warn("subscription_pause_resume_canceled", {
    event: "subscription_pause_resume_canceled",
    ...context.analytics,
    stripe_subscription_id: subscription.id,
    state_recorded: write.applied,
  });
  return {
    outcome: "failed",
    failureKind: "unexpected",
    retryScheduled: write.retryScheduled,
    message: PAUSE_RESUME_PAYMENT_MESSAGES.restartCanceled,
  };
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
    const { checkout, history } = await readCustomerBillingState(claimed);
    const state = classifyPauseResumeSubscriptions(history, claimed);
    if (state.kind !== "none") {
      return await settleExistingSubscription(context, state);
    }
    const canceled = canceledSavedCardSubscription(history, claimed);
    if (canceled) return await settleCanceledResume(context, canceled);

    // Persist the key before Stripe sees it. Within the key's horizon every
    // retry replays the same request, so an ambiguous earlier create can
    // never be duplicated.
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
      // A manual click never sends a saved-card request. Automatic resume
      // reissues a pinned one under its key on its own schedule.
      const cronReissues = savedCardRequestReplayable(claimed, now);
      const release = await releaseUnpaidClaim(context, {
        holdUntil: cronReissues
          ? undefined
          : now + PAUSE_RESUME_PAYMENT_RECHECK_MS,
      });
      if (!cronReissues) {
        phLogger.warn("subscription_pause_resume_needs_reconciliation", {
          ...context.analytics,
          requires_manual_reconciliation: true,
        });
      }
      return {
        outcome: "failed",
        failureKind: "unexpected",
        retryScheduled: release.retryScheduled,
        message: PAUSE_RESUME_PAYMENT_MESSAGES.unconfirmedRequest,
      };
    }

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
      const release = await releaseUnpaidClaim(context);
      phLogger.warn("subscription_pause_resume_replayed", {
        event: "subscription_pause_resume_replayed",
        ...context.analytics,
        stripe_subscription_id: subscription.id,
      });
      return {
        outcome: "failed",
        failureKind: "unexpected",
        retryScheduled: release.retryScheduled,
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
    // A key that never reached Stripe, or whose own first request Stripe
    // rejected, is released. A replay's rejection (authentication,
    // permission, validation or idempotency) can precede execution and says
    // nothing about the original request, so that key is retained.
    const unconfirmed =
      createSent &&
      request != null &&
      (!request.fresh || !createDefinitelyRejected(error));
    const release = await releaseUnpaidClaim(context, {
      resolvedCreateKey:
        request?.fresh && !unconfirmed ? request.idempotencyKey : undefined,
    });
    emitResumeFailed(context, "unexpected", release.retryScheduled);
    phLogger.error("subscription_pause_resume_failed", {
      event: "subscription_pause_resume_failed",
      ...context.analytics,
      error,
    });
    return {
      outcome: "failed",
      failureKind: "unexpected",
      retryScheduled: release.retryScheduled,
      // Stripe replays a server error for this key until its horizon.
      message: unconfirmed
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

type SavedCardRequest = {
  idempotencyKey: string;
  paymentMethodId: string;
  chargeAttemptCount: number;
  /**
   * Resent under a key an earlier claim already sent. Stripe may answer with
   * the original's cached result or with a rejection of this resend alone.
   */
  replay: boolean;
};

/** Built only from immutable pause fields and the pinned request. */
function savedCardResumeParams(
  claimed: ClaimedPause,
  request: SavedCardRequest,
): Stripe.SubscriptionCreateParams {
  return {
    customer: claimed.stripeCustomerId,
    items: [{ price: claimed.stripePriceId, quantity: claimed.quantity }],
    default_payment_method: request.paymentMethodId,
    payment_behavior: "error_if_incomplete",
    metadata: {
      ...resumeMetadata(claimed, CRON_SURFACE),
      hackeraiResumeRequestKey: request.idempotencyKey,
    },
  };
}

/** Automatic resume at the scheduled time, charging the saved card. */
async function resumeWithSavedCard(
  context: ClaimedResume,
): Promise<ResumePausedSubscriptionOutcome> {
  const { convex, key, claimed, now } = context;
  let request: SavedCardRequest | undefined;
  try {
    const { checkout, history } = await readCustomerBillingState(claimed);
    const state = classifyPauseResumeSubscriptions(history, claimed);
    if (state.kind !== "none") {
      return await settleExistingSubscription(context, state);
    }
    const canceled = canceledSavedCardSubscription(history, claimed);
    if (canceled) return await settleCanceledResume(context, canceled);

    const terminalRequestKey = terminalResumeRequestKey(history, claimed);
    // An earlier create may still be unresolved at Stripe (lost response,
    // cached error or a crash around sending it). Only its exact pinned
    // saved-card request may be sent again; never create beside anything else.
    const unresolved =
      claimed.resumeReplayUntil !== undefined && !terminalRequestKey;
    const reissue = unresolved && savedCardRequestReplayable(claimed, now);
    if (unresolved && !reissue) return await deferForPendingRequest(context);

    const paymentMethodId = reissue
      ? undefined
      : await resolvePaymentMethodId(claimed);
    if (!reissue && !paymentMethodId) {
      // A request history proved terminal is cleared with the failure, so it
      // stops holding regular checkout; any other request is kept.
      const write = await writeResumeFailure(context, {
        error: "no_payment_method",
        claim: claimFence(context),
        resolvedCreateKey: terminalRequestKey,
      });
      emitResumeFailed(context, "no_payment_method", write.retryScheduled);
      return {
        outcome: "failed",
        failureKind: "no_payment_method",
        retryScheduled: write.retryScheduled,
        message: PAYMENT_METHOD_MISSING_MESSAGE,
      };
    }

    if (checkout) return await deferForOpenCheckout(context, checkout);

    // Only a new reservation spends the automatic budget; a reissue returns
    // the pinned request with its original charge number.
    const attempt = await convex.mutation(
      api.subscriptionPauses.beginSavedCardResumeAttempt,
      {
        serviceKey: key,
        pauseId: claimed.id,
        resumeClaimedAt: claimed.resumeClaimedAt!,
        resumeAttemptCount: claimed.resumeAttemptCount,
        maxAttempts: PAUSE_RESUME_MAX_ATTEMPTS,
        terminalRequestKey,
        paymentMethodId,
        now,
      },
    );
    if (attempt.status === "claim_lost") return { outcome: "not_claimable" };
    if (attempt.status === "request_pending") {
      return await deferForPendingRequest(context);
    }
    if (attempt.status === "exhausted") {
      // A crashed final attempt was reconciled above and created nothing.
      const write = await writeResumeFailure(context, {
        error: claimed.lastResumeError ?? "automatic_resume_attempts_exhausted",
        claim: claimFence(context),
        resolvedCreateKey: terminalRequestKey,
      });
      phLogger.warn("subscription_pause_resume_attempts_exhausted", {
        event: "subscription_pause_resume_attempts_exhausted",
        ...context.analytics,
      });
      return {
        outcome: "failed",
        failureKind: "unexpected",
        retryScheduled: write.retryScheduled,
        message: BILLING_ERRORS.resumePaymentFailed,
      };
    }
    if (!attempt.idempotencyKey || !attempt.paymentMethodId) {
      // An older Convex deployment did not pin the request; never send an
      // unkeyed charge.
      throw new Error("Saved-card resume request is not pinned");
    }
    request = {
      idempotencyKey: attempt.idempotencyKey,
      paymentMethodId: attempt.paymentMethodId,
      chargeAttemptCount: attempt.chargeAttemptCount,
      replay: attempt.status === "replay",
    };

    // The key belongs to this charge: a retry after a declined card is a new
    // request, while every resend of this one replays Stripe's result.
    const subscription = await stripe.subscriptions.create(
      savedCardResumeParams(claimed, request),
      { idempotencyKey: request.idempotencyKey },
    );
    if (request.replay) {
      return await settleReplayedSubscription(context, request, subscription);
    }

    await recordCreatedSubscription(context, subscription);
    return { outcome: "resumed", stripeSubscriptionId: subscription.id };
  } catch (error) {
    return request
      ? await settleSavedCardCreateError(context, request, error)
      : await retryBeforeCharge(context, error);
  }
}

/**
 * A replay may return Stripe's cached response from the original create,
 * which shows that subscription as it was then. Settle by its current state;
 * if that cannot be read, keep the request pinned and record nothing.
 */
async function settleReplayedSubscription(
  context: ClaimedResume,
  request: SavedCardRequest,
  replayed: Stripe.Subscription,
): Promise<ResumePausedSubscriptionOutcome> {
  let current: Stripe.Subscription;
  try {
    current = await stripe.subscriptions.retrieve(replayed.id);
  } catch (error) {
    return holdUnconfirmedRequest(context, request, error);
  }
  const canceled = canceledSavedCardSubscription(
    [current],
    context.claimed,
    request.idempotencyKey,
  );
  if (canceled) return settleCanceledResume(context, canceled);
  const state = classifyPauseResumeSubscriptions([current], context.claimed);
  if (state.kind !== "none") return settleExistingSubscription(context, state);
  // For example expired: the next run's history settles the request.
  return holdUnconfirmedRequest(
    context,
    request,
    new Error(`Replayed resume subscription is ${current.status}`),
  );
}

/**
 * Stripe may have charged under this request, or its outcome is otherwise
 * unproven. Keep it counted once and pinned (it holds regular checkout); the
 * next run rechecks history and reissues it under the same key. Past the
 * replay horizon only an operator can resolve it.
 */
async function holdUnconfirmedRequest(
  context: ClaimedResume,
  request: SavedCardRequest,
  error: unknown,
): Promise<ResumePausedSubscriptionOutcome> {
  const release = await releaseUnpaidClaim(context, {
    holdUntil: context.now + PAUSE_RESUME_TRANSIENT_RETRY_MS,
    error: errorMessage(error),
  });
  emitResumeFailed(context, "unexpected", release.retryScheduled);
  phLogger.error("subscription_pause_resume_unconfirmed", {
    event: "subscription_pause_resume_unconfirmed",
    ...context.analytics,
    charge_attempt_count: request.chargeAttemptCount,
    request_replayed: request.replay,
    error,
  });
  return {
    outcome: "failed",
    failureKind: "unexpected",
    retryScheduled: release.retryScheduled,
    message: errorMessage(error),
  };
}

function emitResumeFailed(
  context: ClaimedResume,
  failureKind: string,
  retryScheduled: boolean,
): void {
  const { claimed } = context;
  phLogger.event(
    PAID_FUNNEL_EVENTS.subscriptionPauseResumeFailed,
    paidFunnelProperties({
      ...context.analytics,
      failure_kind: failureKind,
      retry_scheduled: retryScheduled,
      $insert_id: `${PAID_FUNNEL_EVENTS.subscriptionPauseResumeFailed}:${claimed.id}:${claimed.resumeAttemptCount}`,
    }),
  );
}

/**
 * Nothing reached Stripe's create, so nothing was charged and no budget was
 * spent: retry a transient read or bookkeeping failure after a short hold.
 * Any request reserved before the failure stays pinned for reissue.
 */
async function retryBeforeCharge(
  context: ClaimedResume,
  error: unknown,
): Promise<ResumePausedSubscriptionOutcome> {
  const message = errorMessage(error);
  const release = await releaseUnpaidClaim(context, {
    holdUntil: context.now + PAUSE_RESUME_TRANSIENT_RETRY_MS,
    error: message,
  });
  phLogger.error("subscription_pause_resume_failed", {
    event: "subscription_pause_resume_failed",
    ...context.analytics,
    charge_sent: false,
    error,
  });
  return {
    outcome: "failed",
    failureKind: "unexpected",
    retryScheduled: release.retryScheduled,
    message,
  };
}

/** The saved-card create was sent; settle by what Stripe proved. */
async function settleSavedCardCreateError(
  context: ClaimedResume,
  request: SavedCardRequest,
  error: unknown,
): Promise<ResumePausedSubscriptionOutcome> {
  const { now } = context;
  // A card error is the executed request's result, which Stripe also
  // replays from its cache. Other rejections of a resend (authentication,
  // permission, validation, idempotency) can precede execution and prove
  // nothing about the original request.
  const paymentFailed = isStripeCardError(error);
  if (!paymentFailed && (request.replay || !createDefinitelyRejected(error))) {
    return holdUnconfirmedRequest(context, request, error);
  }

  const write = await writeResumeFailure(context, {
    error: errorMessage(error),
    rejectedChargeKey: request.idempotencyKey,
    claim: claimFence(context),
    ...(paymentFailed &&
      request.chargeAttemptCount < PAUSE_RESUME_MAX_ATTEMPTS && {
        retryAt: now + PAUSE_RESUME_RETRY_DELAY_MS,
      }),
  });
  const { retryScheduled } = write;
  emitResumeFailed(
    context,
    paymentFailed ? "payment_failed" : "unexpected",
    retryScheduled,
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
