import { NextRequest, NextResponse } from "next/server";
import { stripe } from "@/app/api/stripe";
import type Stripe from "stripe";
import { handleTeamExtraUsageWebhook } from "@/lib/billing/team-extra-usage-webhook";
import {
  logStripeWebhookMissingSignature,
  logStripeWebhookSignatureVerificationFailed,
} from "@/lib/billing/stripe-webhook-logging";

const WEBHOOK_LOG_PREFIX = "[Team Extra Usage Webhook]";
const WEBHOOK_LOG_CONTEXT = {
  webhook: "team_extra_usage",
  route: "/api/team/extra-usage/webhook",
};

/**
 * POST /api/team/extra-usage/webhook
 * Handles Stripe webhook events for team extra usage purchases.
 *
 * Optional dedicated destination. The shared Extra Usage webhook also handles Team events.
 * - Endpoint URL: https://your-domain.com/api/team/extra-usage/webhook
 * - Subscribe to checkout.session.completed and checkout.session.async_payment_succeeded.
 *   Failed or pending payments have no credits to reverse.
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

  const webhookSecret =
    process.env.STRIPE_TEAM_EXTRA_USAGE_WEBHOOK_SECRET ??
    process.env.STRIPE_EXTRA_USAGE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error(
      "[Team Extra Usage Webhook] No webhook secret configured (STRIPE_TEAM_EXTRA_USAGE_WEBHOOK_SECRET or STRIPE_EXTRA_USAGE_WEBHOOK_SECRET)",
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

  return handleTeamExtraUsageWebhook(event);
}
