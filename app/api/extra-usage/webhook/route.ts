import { NextRequest, NextResponse } from "next/server";
import { handleTeamExtraUsageWebhook } from "@/lib/billing/team-extra-usage-webhook";
import { stripe } from "@/app/api/stripe";
import { getConvexClient } from "@/lib/db/convex-client";
import { api } from "@/convex/_generated/api";
import Stripe from "stripe";
import {
  logStripeWebhookMissingSignature,
  logStripeWebhookSignatureVerificationFailed,
} from "@/lib/billing/stripe-webhook-logging";
import { logExtraUsagePurchase } from "@/lib/billing/extra-usage-purchase-logging";
import {
  fulfillPaidExtraUsagePurchase,
  logExtraUsagePurchasePending,
  parseExtraUsageCheckoutSession,
} from "@/lib/billing/extra-usage-fulfillment";

const WEBHOOK_LOG_PREFIX = "[Extra Usage Webhook]";
const WEBHOOK_LOG_CONTEXT = {
  webhook: "extra_usage",
  route: "/api/extra-usage/webhook",
} as const;

/**
 * POST /api/extra-usage/webhook
 * Handles Stripe webhook events for extra usage purchases.
 *
 * Configure this webhook in Stripe Dashboard:
 * - Endpoint URL: https://your-domain.com/api/extra-usage/webhook
 * - Events to listen: checkout.session.completed,
 *   checkout.session.async_payment_succeeded,
 *   checkout.session.async_payment_failed,
 *   checkout.session.expired (releases monthly bundle holds promptly; the
 *   checkout action also reconciles expired sessions on the next attempt)
 */
export async function POST(req: NextRequest) {
  const body = await req.text();
  const signature = req.headers.get("stripe-signature");

  if (!signature) {
    logStripeWebhookMissingSignature({
      logPrefix: WEBHOOK_LOG_PREFIX,
      ...WEBHOOK_LOG_CONTEXT,
      requestHeaders: req.headers,
      body,
      signature,
    });
    return NextResponse.json(
      { error: "Missing stripe-signature header" },
      { status: 400 },
    );
  }

  const webhookSecret = process.env.STRIPE_EXTRA_USAGE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error(
      "[Extra Usage Webhook] STRIPE_EXTRA_USAGE_WEBHOOK_SECRET is not configured",
    );
    return NextResponse.json(
      { error: "Webhook secret not configured" },
      { status: 500 },
    );
  }

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err) {
    logStripeWebhookSignatureVerificationFailed({
      logPrefix: WEBHOOK_LOG_PREFIX,
      ...WEBHOOK_LOG_CONTEXT,
      requestHeaders: req.headers,
      body,
      signature,
      error: err,
    });
    return NextResponse.json(
      { error: "Webhook signature verification failed" },
      { status: 400 },
    );
  }

  // Handle the event
  switch (event.type) {
    case "checkout.session.expired": {
      const session = event.data.object as Stripe.Checkout.Session;
      const metadata = session.metadata;
      // Only discounted bundles hold allowance; other expiries need no work.
      if (
        metadata?.type !== "extra_usage_purchase" ||
        !metadata.bundleId ||
        !metadata.userId
      ) {
        return NextResponse.json({ received: true });
      }
      const bundleLog = {
        route: WEBHOOK_LOG_CONTEXT.route,
        requestHeaders: req.headers,
        userId: metadata.userId,
        stripeCheckoutSessionId: session.id,
        paymentStatus: session.payment_status,
        bundleId: metadata.bundleId,
        bundleReservationId: metadata.bundleReservationId,
        bundleCapPeriod: metadata.bundleCapPeriod,
      };
      try {
        const { released } = await getConvexClient().mutation(
          api.extraUsageBundles.releaseBundleSessionFromStripe,
          {
            serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
            userId: metadata.userId,
            stripeCheckoutSessionId: session.id,
            ...(metadata.bundleReservationId && {
              bundleReservationId: metadata.bundleReservationId,
            }),
            reason: "stripe_session_expired",
          },
        );
        logExtraUsagePurchase("info", "extra_usage_bundle_hold_expired", {
          ...bundleLog,
          result: released ? "released" : "not_held",
        });
      } catch (error) {
        logExtraUsagePurchase("error", "extra_usage_bundle_release_failed", {
          ...bundleLog,
          result: "release_failed",
          reason: "stripe_session_expired",
          error,
        });
        return NextResponse.json(
          { error: "Failed to release bundle hold" },
          { status: 500 },
        );
      }
      return NextResponse.json({ received: true });
    }
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.metadata?.type === "team_extra_usage_purchase") {
        return handleTeamExtraUsageWebhook(event);
      }
      if (session.metadata?.type !== "extra_usage_purchase") {
        return NextResponse.json({ received: true });
      }

      const parsedResult = parseExtraUsageCheckoutSession({
        session,
        routePath: WEBHOOK_LOG_CONTEXT.route,
        requestHeaders: req.headers,
      });
      if (!parsedResult.ok) {
        if (parsedResult.reason === "invalid_purchase_metadata") {
          return NextResponse.json(
            { error: "Invalid purchase metadata" },
            { status: 500 },
          );
        }
        return NextResponse.json({ received: true });
      }

      const parsed = parsedResult.data;
      const { userId, purchase, stripePaymentIntentId, stripeInvoiceId } =
        parsed;
      const { amountDollars } = purchase;

      if (event.type === "checkout.session.async_payment_failed") {
        const convex = getConvexClient();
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
            route: "webhook",
            lastError: "stripe_async_payment_failed",
          });
          if (purchase.bundleId) {
            // Stripe confirmed this session can no longer be paid.
            await convex.mutation(
              api.extraUsageBundles.releaseBundleSessionFromStripe,
              {
                serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
                userId,
                stripeCheckoutSessionId: session.id,
                ...(purchase.bundleReservationId && {
                  bundleReservationId: purchase.bundleReservationId,
                }),
                reason: "stripe_async_payment_failed",
              },
            );
          }
        } catch (recordError) {
          logExtraUsagePurchase(
            "error",
            "extra_usage_purchase_failure_record_failed",
            {
              route: WEBHOOK_LOG_CONTEXT.route,
              requestHeaders: req.headers,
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
          return NextResponse.json(
            { error: "Failed to record payment failure" },
            { status: 500 },
          );
        }

        logExtraUsagePurchase("warn", "extra_usage_purchase_payment_failed", {
          route: WEBHOOK_LOG_CONTEXT.route,
          requestHeaders: req.headers,
          userId,
          amountDollars,
          stripeCheckoutSessionId: session.id,
          stripePaymentIntentId,
          stripeInvoiceId,
          paymentStatus: session.payment_status,
          result: "failed",
          reason: "stripe_async_payment_failed",
        });
        return NextResponse.json({ received: true });
      }

      if (session.payment_status !== "paid") {
        logExtraUsagePurchasePending({
          session,
          parsed,
          routePath: WEBHOOK_LOG_CONTEXT.route,
          requestHeaders: req.headers,
        });
        return NextResponse.json({ received: true });
      }

      // Add credits to user's balance. Idempotency key is scoped to the Checkout
      // Session so this path and the post-checkout confirm redirect (which uses
      // the same key) can race without double-crediting.
      const fulfillment = await fulfillPaidExtraUsagePurchase({
        session,
        parsed,
        fulfillmentRoute: "webhook",
        routePath: WEBHOOK_LOG_CONTEXT.route,
        requestHeaders: req.headers,
      });
      if (!fulfillment.ok) {
        // Return 500 so Stripe retries
        return NextResponse.json(
          { error: "Failed to add credits" },
          { status: 500 },
        );
      }

      break;
    }
  }

  return NextResponse.json({ received: true });
}
