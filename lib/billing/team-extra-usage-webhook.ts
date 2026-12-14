import { after, NextResponse } from "next/server";
import { getConvexClient } from "@/lib/db/convex-client";
import { api } from "@/convex/_generated/api";
import type Stripe from "stripe";
import { phLogger } from "@/lib/posthog/server";
import {
  PAID_FUNNEL_EVENTS,
  paidFunnelProperties,
} from "@/lib/analytics/paid-funnel";

// Both endpoints verify the raw body with their own signing secret first.
export async function handleTeamExtraUsageWebhook(event: Stripe.Event) {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const session = event.data.object as Stripe.Checkout.Session;
      // Delayed methods complete Checkout before money settles. Both paid
      // events and the return page share one Checkout-session receipt.
      if (
        session.metadata?.type !== "team_extra_usage_purchase" ||
        session.payment_status !== "paid"
      ) {
        return NextResponse.json({ received: true });
      }

      const organizationId = session.metadata.organizationId;
      const amountDollars = session.metadata.amountDollars
        ? Number(session.metadata.amountDollars)
        : NaN;

      if (
        !organizationId ||
        !Number.isFinite(amountDollars) ||
        amountDollars <= 0
      ) {
        console.error(
          "[Team Extra Usage Webhook] Invalid metadata in checkout session:",
          session.id,
        );
        // Ack receipt — malformed metadata won't heal on retry, and 4xx would
        // cause Stripe to redeliver for ~3 days.
        return NextResponse.json({ received: true });
      }

      try {
        const result = await getConvexClient().mutation(
          api.teamExtraUsage.addTeamCredits,
          {
            serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
            organizationId,
            amountDollars,
            idempotencyKey: `cs_${session.id}`,
            revenueSource: "team_extra_usage_purchase",
            stripeCustomerId:
              typeof session.customer === "string"
                ? session.customer
                : session.customer?.id,
            stripeCheckoutSessionId: session.id,
            stripePaymentIntentId:
              typeof session.payment_intent === "string"
                ? session.payment_intent
                : session.payment_intent?.id,
          },
        );

        if (result.alreadyProcessed) {
          console.log(
            `[Team Extra Usage Webhook] Checkout session ${session.id} already processed, skipping`,
          );
        }
        phLogger.event(
          PAID_FUNNEL_EVENTS.addCreditCheckoutSucceeded,
          paidFunnelProperties({
            org_id: organizationId,
            checkout_attempt_id: session.metadata.checkoutAttemptId,
            checkout_type: "team_extra_usage_purchase",
            amount_dollars: amountDollars,
            stripe_customer_id:
              typeof session.customer === "string"
                ? session.customer
                : session.customer?.id,
            stripe_checkout_session_id: session.id,
            stripe_payment_intent_id:
              typeof session.payment_intent === "string"
                ? session.payment_intent
                : session.payment_intent?.id,
            payment_status: session.payment_status,
            $insert_id: `${PAID_FUNNEL_EVENTS.addCreditCheckoutSucceeded}:${session.id}`,
          }),
        );
        after(() => phLogger.flush());
      } catch (error) {
        console.error(
          "[Team Extra Usage Webhook] FAILED to add credits:",
          error,
        );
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
