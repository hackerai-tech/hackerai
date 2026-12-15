import { withFlashRoutingUser } from "@/lib/experiments/deepseek-flash-1214";
import { matchesPaymentRiskPreview } from "@/lib/billing/payment-risk-shadow-preview";
import { logger, retry, schemaTask } from "@trigger.dev/sdk";
import { v5 as uuidv5 } from "uuid";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getConvexClient, setConvexUrl } from "@/lib/db/convex-client";
import { phLogger } from "@/lib/posthog/server";
import {
  NEW_PAYER_REVIEW_VERSION,
  newPayerReviewEventLabels,
  reviewNewPayer,
} from "@/lib/abuse/new-payer-review";
import {
  classifyNewPayerReview,
  type ClassifyNewPayerPrompt,
} from "@/lib/abuse/new-payer-model";
import type { NewPayerModelCost } from "@/lib/abuse/new-payer-enforcement-policy";
import {
  isChicagoDayKey,
  PAYMENT_RISK_SHADOW_RULE_VERSION,
} from "@/lib/billing/payment-risk-shadow-rule";

export const paymentRiskShadowReviewPayloadSchema = z.object({
  convexUrl: z.string().min(1),
  previewProof: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  stripeCustomerId: z.string().regex(/^cus_[A-Za-z0-9]{1,64}$/),
  chicagoDay: z.string().refine(isChicagoDayKey),
});

export type PaymentRiskShadowReviewPayload = z.infer<
  typeof paymentRiskShadowReviewPayloadSchema
>;

/**
 * Count calls and keep the reported charge of the one classification, so
 * the outcome records what the review cost without estimating.
 */
export function meterClassifier(classify: ClassifyNewPayerPrompt) {
  let calls = 0;
  let charge: number | undefined;
  return {
    classify: async (prompt: string) => {
      calls += 1;
      const completion = await classify(prompt);
      charge = completion.providerReportedUsd;
      return completion;
    },
    cost: (): NewPayerModelCost =>
      calls === 0
        ? { status: "not_called" }
        : charge !== undefined && Number.isFinite(charge) && charge >= 0
          ? { status: "reported", usd: charge }
          : { status: "unknown" },
  };
}

/**
 * Shadow review for the payment-risk rule (lib/billing/payment-risk-shadow-rule.ts):
 * the new-payer review-only classifier over the account's redacted messages
 * from the day before the trigger payment. Convex lets one run claim each
 * customer-day and fixes the read window, so a retried or duplicate run
 * calls no model. Only closed labels, coverage counts and the reported cost
 * are recorded; nothing here enforces, refunds, notifies or enrolls.
 */
export const paymentRiskShadowReviewTask = schemaTask({
  id: "payment-risk-shadow-review",
  schema: paymentRiskShadowReviewPayloadSchema,
  maxDuration: 5 * 60,
  // A retry can resume a claim up to the durable model dispatch reservation.
  retry: { maxAttempts: 3 },
  run: async (payload, { ctx }) => {
    const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
    if (!serviceKey) throw new Error("CONVEX_SERVICE_ROLE_KEY is not set");
    const configuredUrl = process.env.NEXT_PUBLIC_CONVEX_URL?.trim();
    if (
      !configuredUrl ||
      (payload.convexUrl !== configuredUrl &&
        !(
          ctx.environment.type === "PREVIEW" &&
          matchesPaymentRiskPreview(
            payload,
            ctx.environment.branchName,
            serviceKey,
          )
        ))
    )
      return { status: "environment_mismatch" };
    setConvexUrl(payload.convexUrl);
    const identity = {
      serviceKey,
      stripeCustomerId: payload.stripeCustomerId,
      chicagoDay: payload.chicagoDay,
      runId: ctx.run.id,
    };

    const claim = await getConvexClient().mutation(
      api.paymentRiskShadow.claimReview,
      identity,
    );
    if (claim.status !== "claimed") {
      logger.info("Payment risk shadow review skipped", {
        status: claim.status,
      });
      return { status: claim.status };
    }

    const excerpt = await getConvexClient().query(
      api.paymentRiskShadow.reviewMessages,
      identity,
    );
    if (!excerpt) return { status: "ineligible" };
    const { messages, truncated: readTruncated } = excerpt;
    const metered = meterClassifier((prompt) =>
      withFlashRoutingUser(claim.userId, () => classifyNewPayerReview(prompt)),
    );
    const snapshot = { ...identity, triggerAt: excerpt.triggerAt };
    const reserve = () =>
      getConvexClient().mutation(api.paymentRiskShadow.reserveModel, snapshot);
    const dispatch: {
      status?: Awaited<ReturnType<typeof reserve>> | "reserving";
    } = {};
    const review = await reviewNewPayer({
      messages,
      readLimitReached: readTruncated,
      classify: async (prompt) => {
        dispatch.status = "reserving";
        dispatch.status = await reserve();
        if (dispatch.status !== "reserved")
          throw new Error("Model dispatch withheld");
        return metered.classify(prompt);
      },
    });
    // The classifier maps thrown errors to an unavailable label. A failed
    // reservation instead needs a fresh claim/read, without storing that label.
    if (dispatch.status === "reserving" || dispatch.status === "cutoff_changed")
      throw new Error("Retry the payment-risk evidence read");
    if (dispatch.status && dispatch.status !== "reserved")
      return { status: dispatch.status };
    const { result, messagesIncluded } = review;
    const cost = metered.cost();

    const recorded = await retry.onThrow(
      () =>
        getConvexClient().mutation(api.paymentRiskShadow.recordOutcome, {
          ...snapshot,
          outcome: {
            version: NEW_PAYER_REVIEW_VERSION,
            status: result.status,
            verdict:
              result.status === "labeled"
                ? result.verdict
                : "insufficient_evidence",
            categories: result.status === "labeled" ? result.categories : [],
            coverage: review.coverage,
            ...(review.facts
              ? {
                  requests: review.facts.requests,
                  authorization: review.facts.authorization,
                }
              : {}),
            ...(result.status === "labeled"
              ? {
                  route: result.route,
                  shadowDisposition: result.shadowDisposition,
                }
              : {}),
            messagesAvailable: messages.length,
            messagesReviewed: messagesIncluded,
            readTruncated,
            cost,
          },
        }),
      { maxAttempts: 3, minTimeoutInMs: 250, maxTimeoutInMs: 1000, factor: 2 },
    );

    if (recorded.status === "cutoff_changed")
      throw new Error("Retry the payment-risk evidence read");
    if (recorded.status !== "recorded") return { status: recorded.status };

    // Closed labels and counts only: never identifiers beyond the account,
    // message text, citations or model prose.
    // One event per customer-day, keyed by a UUID so no Stripe id is sent.
    const eventUuid = uuidv5(
      `payment_risk_shadow_reviewed:${payload.stripeCustomerId}:${payload.chicagoDay}:${PAYMENT_RISK_SHADOW_RULE_VERSION}`,
      uuidv5.URL,
    );
    phLogger.event("payment_risk_shadow_reviewed", {
      userId: claim.userId,
      eventUuid,
      $insert_id: eventUuid,
      rule_version: PAYMENT_RISK_SHADOW_RULE_VERSION,
      review_version: NEW_PAYER_REVIEW_VERSION,
      source: claim.source,
      ...newPayerReviewEventLabels(result),
      review_coverage: review.coverage,
      messages_available: messages.length,
      messages_reviewed: messagesIncluded,
      messages_truncated:
        readTruncated ||
        review.promptBudgetReached ||
        messagesIncluded < messages.length,
      cost_status: cost.status,
      ...(cost.status === "reported" ? { cost_usd: cost.usd } : {}),
      outcome_recorded: recorded.status === "recorded",
    });
    await phLogger.flush();

    logger.info("Payment risk shadow reviewed", {
      status: result.status,
      recorded: recorded.status,
      costStatus: cost.status,
    });
    return { status: result.status, recorded: recorded.status };
  },
});
