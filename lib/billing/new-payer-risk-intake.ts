import { tasks } from "@trigger.dev/sdk";
import { stripe } from "@/app/api/stripe";
import { workos } from "@/app/api/workos";
import { api } from "@/convex/_generated/api";
import { getConvexClient, getConvexUrl } from "@/lib/db/convex-client";
import { invoicePaymentIntentId } from "@/lib/billing/subscription-payment-failure";
import {
  countDeclinedCards,
  paymentPoints,
  NEW_PAYER_DECLINE_WINDOW_MS,
  NEW_PAYER_SCORE_DELAY_MS,
} from "@/lib/abuse/new-payer-risk";
import {
  targetLivemode,
  type NewPayerEnforcementTarget,
} from "@/lib/abuse/new-payer-enforcement-policy";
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

/**
 * The enforcement target this web deployment may enroll for, if any. Each
 * Vercel environment has its own explicit flag, so a value copied to the
 * other environment, or a local build, enrolls nothing.
 */
export function newPayerEnforcementEnrollmentTarget():
  NewPayerEnforcementTarget | undefined {
  const environment = process.env.VERCEL_ENV;
  if (
    environment === "production" &&
    process.env.NEW_PAYER_ENFORCEMENT_PRODUCTION_ENROLLMENT === "true"
  )
    return "production";
  if (
    environment === "preview" &&
    process.env.NEW_PAYER_ENFORCEMENT_PREVIEW_ENROLLMENT === "true"
  )
    return "preview";
  return undefined;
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

  // Optional enrollment for enforcement. Any failure here leaves the shadow
  // score and review scheduled exactly as before, without enrollment.
  const target = newPayerEnforcementEnrollmentTarget();
  let enforcement: NewPayerRiskPayload["enforcement"];
  let prepareEvidence = false;
  if (
    target &&
    invoice.id === args.invoiceId &&
    stripeCustomerId(invoice.customer) === args.customerId &&
    stripeCustomerId(charge.customer) === args.customerId &&
    invoice.livemode === charge.livemode &&
    charge.amount > 0 &&
    user.id === args.userId
  ) {
    try {
      const registration = await enrollForEnforcement({
        target,
        livemode: invoice.livemode,
        customerId: args.customerId,
        userId: args.userId,
        invoiceId: args.invoiceId,
        paidAt,
        chargeId: charge.id,
        chargeCreated: charge.created,
      });
      if (registration?.status === "enrolled") enforcement = { target };
      prepareEvidence =
        !!registration &&
        "prepareEvidence" in registration &&
        registration.prepareEvidence === true;
    } catch {
      console.warn("[New payer] Enforcement enrollment failed");
    }
  }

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
    ...(enforcement ? { enforcement } : {}),
  };

  const handle = await tasks.trigger<typeof newPayerRiskScoreTask>(
    "new-payer-risk-score",
    payload,
    {
      delay: new Date(paidAt + NEW_PAYER_SCORE_DELAY_MS),
      // A replayed webhook for the same paid start never schedules twice.
      idempotencyKey: `new-payer-risk:${args.invoiceId}`,
      idempotencyKeyTTL: "30d",
    },
  );
  if (enforcement) {
    // Only this scheduled run may act on the enrollment. Without the binding,
    // which fails closed, the run stays shadow-only.
    try {
      const { bound } = await getConvexClient().mutation(
        api.newPayerEnforcement.bindRun,
        {
          serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
          userId: args.userId,
          stripeInvoiceId: args.invoiceId,
          paidAt,
          runId: handle.id,
        },
      );
      if (!bound) console.warn("[New payer] Enforcement run not bound");
    } catch {
      console.warn("[New payer] Enforcement run not bound");
    }
  }
  if (prepareEvidence) {
    try {
      const prepared = await getConvexClient().mutation(
        api.newPayerEnforcement.prepareEvidence,
        {
          serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
          userId: args.userId,
          stripeInvoiceId: args.invoiceId,
          paidAt,
          runId: handle.id,
          amountCents: charge.amount,
          paymentPoints: paymentPoints(payload.payment),
        },
      );
      if (!prepared) console.warn("[New payer] Evidence window not prepared");
    } catch {
      console.warn("[New payer] Evidence window unavailable");
    }
  }
  return "queued";
}

function stripeCustomerId(customer: string | { id: string } | null) {
  return typeof customer === "string" ? customer : customer?.id;
}

/**
 * Enroll a verified first paid start. The invoice's Stripe mode must match
 * the target and the customer must have no earlier successful charge; Convex
 * then checks freshness, its own target and the admission percentage, and
 * enrolls each invoice and account at most once.
 */
async function enrollForEnforcement(args: {
  target: NewPayerEnforcementTarget;
  livemode: boolean;
  customerId: string;
  userId: string;
  invoiceId: string;
  paidAt: number;
  chargeId: string;
  chargeCreated: number;
}) {
  if (args.livemode !== targetLivemode(args.target)) return undefined;
  const earlier = await stripe.charges.list({
    customer: args.customerId,
    created: { lte: args.chargeCreated },
    limit: 100,
  });
  // A paying customer before, or more history than one page shows, is not
  // a first payment.
  if (
    earlier.has_more ||
    earlier.data.some((charge) => charge.paid && charge.id !== args.chargeId)
  )
    return undefined;
  return await getConvexClient().mutation(api.newPayerEnforcement.register, {
    serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
    userId: args.userId,
    stripeInvoiceId: args.invoiceId,
    stripeCustomerId: args.customerId,
    paidAt: args.paidAt,
    target: args.target,
    livemode: args.livemode,
  });
}
