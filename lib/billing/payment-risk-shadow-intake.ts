import { signPaymentRiskPreview } from "./payment-risk-shadow-preview";
import { tasks } from "@trigger.dev/sdk";
import { stripe } from "@/app/api/stripe";
import { api } from "@/convex/_generated/api";
import { getConvexClient, getConvexUrl } from "@/lib/db/convex-client";
import { invoicePaymentIntentId } from "@/lib/billing/subscription-payment-failure";
import { resolveUserIdsFromCustomer } from "@/lib/billing/resolve-customer-users";
import {
  autoReloadPaymentMismatch,
  chicagoDay,
  PAYMENT_RISK_SHADOW_RULE_VERSION,
  qualifyAutoReloadInvoice,
  type AutoReloadIneligibleReason,
} from "@/lib/billing/payment-risk-shadow-rule";
import type {
  PaymentRiskShadowReviewPayload,
  paymentRiskShadowReviewTask,
} from "@/trigger/payment-risk-shadow";

/**
 * Off unless explicitly enabled for the web deployment that receives the
 * Stripe `invoice.paid` webhook. Each Vercel environment sets its own value.
 */
export function paymentRiskShadowEnabled(): boolean {
  return process.env.PAYMENT_RISK_SHADOW_ENABLED === "true";
}

export type PaymentRiskShadowIntakeStatus =
  | AutoReloadIneligibleReason
  | "environment_mismatch"
  | "not_personal_owner"
  | "after_cutoff"
  | "qualified"
  | "ineligible"
  | "counted"
  | "review_queued"
  | "review_suppressed_adjacent"
  | "review_existing";

export type PaymentRiskShadowIntakeSource =
  | { source: "live" }
  /**
   * An operator's explicit historical cohort: only invoices paid before
   * `cutoff` count, and nothing is written or queued unless `execute`.
   */
  | { source: "cohort"; cutoff: number; execute: boolean };

/**
 * Verify one paid invoice against Stripe and WorkOS and, when it qualifies,
 * record it for the shadow rule and queue the day's review once it is due.
 * The webhook calls this after its response, so a Stripe, WorkOS, Convex or
 * Trigger failure here never affects a payment, its credit or a Stripe
 * retry; it only loses this observation. Returns a closed status.
 */
export async function observeAutoReloadPayment(
  args: { invoiceId: string } & PaymentRiskShadowIntakeSource,
): Promise<PaymentRiskShadowIntakeStatus> {
  // The event payload can be stale; Stripe's current invoice is canonical.
  const invoice = await stripe.invoices.retrieve(args.invoiceId, {
    expand: ["payments"],
  });
  const target = process.env.VERCEL_ENV;
  if (
    (target !== "production" &&
      target !== "preview" &&
      target !== "development") ||
    invoice.livemode !== (target === "production")
  )
    return "environment_mismatch";
  const qualified = qualifyAutoReloadInvoice(invoice);
  if (!qualified.qualified) return qualified.reason;
  const paymentIntentId = invoicePaymentIntentId(invoice);
  if (!paymentIntentId) return "missing_payment";
  const mismatch = autoReloadPaymentMismatch(
    await stripe.paymentIntents.retrieve(paymentIntentId),
    qualified,
  );
  if (mismatch) return mismatch;

  // Personal: the customer's organization has exactly one active member,
  // the account the invoice was charged for.
  const owner = await resolveUserIdsFromCustomer(
    qualified.customerId,
    "Payment risk shadow",
  );
  if (owner.reason === "lookup_failed")
    throw new Error("Payment risk ownership lookup unavailable");
  if (
    !owner.orgId ||
    owner.userIds.length !== 1 ||
    owner.userIds[0] !== qualified.userId
  )
    return "not_personal_owner";

  if (args.source === "cohort") {
    if (qualified.paidAt >= args.cutoff) return "after_cutoff";
    if (!args.execute) return "qualified";
  }

  const { review } = await getConvexClient().mutation(
    api.paymentRiskShadow.recordPayment,
    {
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
      source: args.source,
      ...(args.source === "cohort" ? { cutoff: args.cutoff } : {}),
      userId: qualified.userId,
      organizationId: owner.orgId,
      stripeCustomerId: qualified.customerId,
      stripeInvoiceId: invoice.id ?? args.invoiceId,
      paidAt: qualified.paidAt,
      amountCents: qualified.amountCents,
    },
  );
  if (review === "ineligible") return "ineligible";
  if (review === "none") return "counted";
  if (review === "suppressed_adjacent") return "review_suppressed_adjacent";
  if (review === "existing") return "review_existing";

  const day = chicagoDay(qualified.paidAt);
  const payload: PaymentRiskShadowReviewPayload = {
    convexUrl: getConvexUrl(),
    stripeCustomerId: qualified.customerId,
    chicagoDay: day,
  };
  if (target === "preview" && process.env.VERCEL_GIT_COMMIT_REF) {
    payload.previewProof = signPaymentRiskPreview(
      payload,
      process.env.VERCEL_GIT_COMMIT_REF,
      process.env.CONVEX_SERVICE_ROLE_KEY!,
    );
  }
  await tasks.trigger<typeof paymentRiskShadowReviewTask>(
    "payment-risk-shadow-review",
    payload,
    {
      // Every delivery of a due day queues under one key; the Convex claim
      // still lets only one run call the model.
      idempotencyKey: `payment-risk-shadow:${PAYMENT_RISK_SHADOW_RULE_VERSION}:${qualified.customerId}:${day}`,
      idempotencyKeyTTL: "30d",
    },
  );
  return "review_queued";
}
