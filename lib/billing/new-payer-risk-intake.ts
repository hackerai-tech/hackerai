import { tasks } from "@trigger.dev/sdk";
import { stripe } from "@/app/api/stripe";
import { workos } from "@/app/api/workos";
import { getConvexUrl } from "@/lib/db/convex-client";
import { invoicePaymentIntentId } from "@/lib/billing/subscription-payment-failure";
import {
  countDeclinedCards,
  NEW_PAYER_DECLINE_WINDOW_MS,
  NEW_PAYER_SCORE_DELAY_MS,
} from "@/lib/abuse/new-payer-risk";
import type {
  NewPayerRiskPayload,
  newPayerRiskScoreTask,
} from "@/trigger/new-payer-risk";

/** Bounds the decline lookup for a customer under heavy card testing. */
const MAX_EARLIER_CHARGES = 1_000;

/** Off unless explicitly enabled for the web deployment. */
export function newPayerRiskScoringEnabled(): boolean {
  return process.env.NEW_PAYER_RISK_SCORING_ENABLED === "true";
}

function parseTime(value: string | undefined): number | null {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time > 0 ? time : null;
}

/**
 * Collect the payment facts for a new paid start and schedule its shadow risk
 * score for 24 hours after the charge. Callers run this after the webhook
 * response so a Stripe, WorkOS or Trigger failure here never affects billing;
 * a failure only loses this account's shadow score.
 */
export async function queueNewPayerRiskScore(args: {
  invoiceId: string;
  customerId: string;
  userId: string;
}): Promise<"queued" | "no_charge"> {
  const invoice = await stripe.invoices.retrieve(args.invoiceId, {
    expand: ["payments"],
  });
  const paymentIntentId = invoicePaymentIntentId(invoice);
  if (!invoice.amount_paid || !paymentIntentId) return "no_charge";

  const intent = await stripe.paymentIntents.retrieve(paymentIntentId, {
    expand: ["latest_charge"],
  });
  const charge = intent.latest_charge;
  if (!charge || typeof charge !== "object" || charge.status !== "succeeded")
    return "no_charge";

  const paidAt = charge.created * 1000;
  // Card testing can leave more than one page of failures in the window.
  const earlier = await stripe.charges
    .list({
      customer: args.customerId,
      created: {
        gte: Math.floor((paidAt - NEW_PAYER_DECLINE_WINDOW_MS) / 1000),
        lt: charge.created,
      },
      limit: 100,
    })
    .autoPagingToArray({ limit: MAX_EARLIER_CHARGES });
  const user = await workos.userManagement.getUser(args.userId);

  const payload: NewPayerRiskPayload = {
    convexUrl: getConvexUrl(),
    userId: args.userId,
    stripeCustomerId: args.customerId,
    stripeInvoiceId: args.invoiceId,
    payment: {
      paidAt,
      amountCents: charge.amount,
      riskLevel: charge.outcome?.risk_level ?? null,
      wallet: charge.payment_method_details?.card?.wallet?.type ?? null,
      declinedCardsBefore: countDeclinedCards(
        earlier.map((attempt) => ({
          status: attempt.status,
          fingerprint: attempt.payment_method_details?.card?.fingerprint,
        })),
      ),
      // At the cap the count is a lower bound; older pages went unread.
      declinedCardsCapped: earlier.length >= MAX_EARLIER_CHARGES,
      signedUpAt: parseTime(user.createdAt),
    },
  };

  await tasks.trigger<typeof newPayerRiskScoreTask>(
    "new-payer-risk-score",
    payload,
    {
      delay: new Date(paidAt + NEW_PAYER_SCORE_DELAY_MS),
      // A replayed webhook for the same paid start never schedules twice.
      idempotencyKey: `new-payer-risk:${args.invoiceId}`,
      idempotencyKeyTTL: "30d",
    },
  );
  return "queued";
}
