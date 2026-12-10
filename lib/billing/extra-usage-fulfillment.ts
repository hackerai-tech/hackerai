import type Stripe from "stripe";
import { after } from "next/server";
import {
  extraUsagePurchaseValueProperties,
  readExtraUsagePurchase,
} from "@/lib/billing/extra-usage-bundles";
import { getConvexClient } from "@/lib/db/convex-client";
import { api } from "@/convex/_generated/api";
import { phLogger } from "@/lib/posthog/server";
import {
  PAID_FUNNEL_EVENTS,
  paidFunnelProperties,
} from "@/lib/analytics/paid-funnel";
import { logExtraUsagePurchase } from "@/lib/billing/extra-usage-purchase-logging";

export type ExtraUsageFulfillmentRoute = "confirm" | "webhook";
export type ExtraUsageRoutePath =
  "/api/extra-usage/confirm" | "/api/extra-usage/webhook";

type ParsedExtraUsagePurchase = ReturnType<typeof readExtraUsagePurchase>;

export interface ParsedExtraUsageCheckoutSession {
  userId: string;
  purchase: ParsedExtraUsagePurchase;
  bundleLog: {
    bundleId: string | undefined;
    bundleReservationId: string | undefined;
    bundleCapPeriod: string | undefined;
  };
  stripeCustomerId: string | undefined;
  stripePaymentIntentId: string | undefined;
  stripeInvoiceId: string | undefined;
}

export function stripeObjectId(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "id" in value) {
    const id = (value as { id?: unknown }).id;
    return typeof id === "string" ? id : undefined;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type ParseExtraUsageSessionResult =
  | { ok: true; data: ParsedExtraUsageCheckoutSession }
  | {
      ok: false;
      reason: "invalid_purchase_metadata" | "invalid_session_metadata";
    };

export function parseExtraUsageCheckoutSession(params: {
  session: Stripe.Checkout.Session;
  routePath: ExtraUsageRoutePath;
  requestHeaders: Headers;
}): ParseExtraUsageSessionResult {
  const { session, routePath, requestHeaders } = params;
  const userId = session.metadata?.userId;

  let purchase: ParsedExtraUsagePurchase;
  try {
    purchase = readExtraUsagePurchase(session);
  } catch (error) {
    logExtraUsagePurchase("error", "extra_usage_purchase_invalid_metadata", {
      route: routePath,
      requestHeaders,
      stripeCheckoutSessionId: session.id,
      paymentStatus: session.payment_status,
      reason: "invalid_purchase_metadata",
      error,
    });
    return { ok: false, reason: "invalid_purchase_metadata" };
  }

  const { amountDollars } = purchase;
  const bundleLog = {
    bundleId: purchase.bundleId,
    bundleReservationId: purchase.bundleReservationId,
    bundleCapPeriod: purchase.bundleCapPeriod,
  };
  const stripeCustomerId = stripeObjectId(session.customer);
  const stripePaymentIntentId = stripeObjectId(session.payment_intent);
  const stripeInvoiceId = stripeObjectId(session.invoice);

  if (!userId || isNaN(amountDollars) || amountDollars <= 0) {
    logExtraUsagePurchase("warn", "extra_usage_purchase_invalid_metadata", {
      route: routePath,
      requestHeaders,
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId,
      stripeInvoiceId,
      paymentStatus: session.payment_status,
      reason: "invalid_session_metadata",
    });
    return { ok: false, reason: "invalid_session_metadata" };
  }

  logExtraUsagePurchase("info", "extra_usage_purchase_session_seen", {
    route: routePath,
    requestHeaders,
    userId,
    amountDollars,
    stripeCheckoutSessionId: session.id,
    stripePaymentIntentId,
    stripeInvoiceId,
    paymentStatus: session.payment_status,
    result: "session_seen",
  });

  return {
    ok: true,
    data: {
      userId,
      purchase,
      bundleLog,
      stripeCustomerId,
      stripePaymentIntentId,
      stripeInvoiceId,
    },
  };
}

export function logExtraUsagePurchasePending(params: {
  session: Stripe.Checkout.Session;
  parsed: ParsedExtraUsageCheckoutSession;
  routePath: ExtraUsageRoutePath;
  requestHeaders: Headers;
}): void {
  const { session, parsed, routePath, requestHeaders } = params;
  logExtraUsagePurchase("info", "extra_usage_purchase_payment_pending", {
    route: routePath,
    requestHeaders,
    userId: parsed.userId,
    amountDollars: parsed.purchase.amountDollars,
    stripeCheckoutSessionId: session.id,
    stripePaymentIntentId: parsed.stripePaymentIntentId,
    stripeInvoiceId: parsed.stripeInvoiceId,
    paymentStatus: session.payment_status,
    ...parsed.bundleLog,
    result: "payment_pending",
  });
}

export async function fulfillPaidExtraUsagePurchase(params: {
  session: Stripe.Checkout.Session;
  parsed: ParsedExtraUsageCheckoutSession;
  fulfillmentRoute: ExtraUsageFulfillmentRoute;
  routePath: ExtraUsageRoutePath;
  requestHeaders: Headers;
}): Promise<{ ok: true; alreadyProcessed: boolean } | { ok: false }> {
  const { session, parsed, fulfillmentRoute, routePath, requestHeaders } =
    params;
  const {
    userId,
    purchase,
    bundleLog,
    stripeCustomerId,
    stripePaymentIntentId,
    stripeInvoiceId,
  } = parsed;
  const { amountDollars } = purchase;
  const convex = getConvexClient();

  let result: { alreadyProcessed: boolean };
  try {
    await convex.mutation(api.extraUsage.recordPurchasePaidSeen, {
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
      userId,
      amountDollars,
      ...(purchase.bundleId && {
        bundleId: purchase.bundleId,
        paidAmountDollars: purchase.paidAmountDollars,
      }),
      ...(purchase.bundleReservationId && {
        bundleReservationId: purchase.bundleReservationId,
      }),
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId,
      stripeInvoiceId,
      route: fulfillmentRoute,
    });

    result = await convex.mutation(api.extraUsage.addCredits, {
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
      userId,
      amountDollars,
      ...(purchase.bundleId && {
        bundleId: purchase.bundleId,
        paidAmountDollars: purchase.paidAmountDollars,
      }),
      ...(purchase.bundleReservationId && {
        bundleReservationId: purchase.bundleReservationId,
      }),
      idempotencyKey: `cs_${session.id}`,
      revenueSource: "extra_usage_purchase",
      stripeCustomerId,
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId,
      stripeInvoiceId,
      purchaseRoute: fulfillmentRoute,
      enableExtraUsage:
        session.metadata?.enableExtraUsageAfterPurchase === "true",
    });
  } catch (error) {
    try {
      await convex.mutation(api.extraUsage.recordPurchaseFailed, {
        serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
        userId,
        amountDollars,
        ...(purchase.bundleId && {
          bundleId: purchase.bundleId,
          paidAmountDollars: purchase.paidAmountDollars,
        }),
        stripeCheckoutSessionId: session.id,
        stripePaymentIntentId,
        stripeInvoiceId,
        route: fulfillmentRoute,
        lastError: errorMessage(error),
      });
    } catch (recordError) {
      logExtraUsagePurchase(
        "error",
        "extra_usage_purchase_failure_record_failed",
        {
          route: routePath,
          requestHeaders,
          userId,
          amountDollars,
          stripeCheckoutSessionId: session.id,
          stripePaymentIntentId,
          stripeInvoiceId,
          paymentStatus: session.payment_status,
          result: "failure_record_failed",
          error: recordError,
        },
      );
    }

    logExtraUsagePurchase("error", "extra_usage_purchase_credit_failed", {
      route: routePath,
      requestHeaders,
      userId,
      amountDollars,
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId,
      stripeInvoiceId,
      paymentStatus: session.payment_status,
      ...bundleLog,
      result: "failed",
      error,
    });

    return { ok: false };
  }

  logExtraUsagePurchase(
    "info",
    result.alreadyProcessed
      ? "extra_usage_purchase_credit_skipped"
      : "extra_usage_purchase_credit_succeeded",
    {
      route: routePath,
      requestHeaders,
      userId,
      amountDollars,
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId,
      stripeInvoiceId,
      paymentStatus: session.payment_status,
      ...bundleLog,
      result: result.alreadyProcessed ? "already_processed" : "credited",
    },
  );

  try {
    // Only the route whose addCredits call granted the credit reports the
    // purchase; the other route's duplicate observation stays a log entry.
    if (!result.alreadyProcessed) {
      phLogger.event(
        PAID_FUNNEL_EVENTS.addCreditCheckoutSucceeded,
        paidFunnelProperties({
          userId,
          checkout_attempt_id: session.metadata?.checkoutAttemptId,
          checkout_type: "extra_usage_purchase",
          ...extraUsagePurchaseValueProperties(purchase),
          fulfillment_route: fulfillmentRoute,
          stripe_customer_id: stripeCustomerId,
          stripe_checkout_session_id: session.id,
          stripe_payment_intent_id: stripePaymentIntentId,
          payment_status: session.payment_status,
          $insert_id: `${PAID_FUNNEL_EVENTS.addCreditCheckoutSucceeded}:${session.id}`,
        }),
      );
      after(() => phLogger.flush());
    }
  } catch (analyticsError) {
    logExtraUsagePurchase("warn", "extra_usage_purchase_analytics_failed", {
      route: routePath,
      requestHeaders,
      userId,
      amountDollars,
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId,
      stripeInvoiceId,
      paymentStatus: session.payment_status,
      result: result.alreadyProcessed ? "already_processed" : "credited",
      error: analyticsError,
    });
  }

  return { ok: true, alreadyProcessed: result.alreadyProcessed };
}
