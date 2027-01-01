import { idempotencyKeys, logger, schemaTask, tasks } from "@trigger.dev/sdk";
import { v5 as uuidv5 } from "uuid";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getConvexClient, setConvexUrl } from "@/lib/db/convex-client";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import {
  NEW_PAYER_RISK_VERSION,
  NEW_PAYER_REVIEW_THRESHOLD,
  scoreNewPayer,
} from "@/lib/abuse/new-payer-risk";
import {
  NEW_PAYER_REVIEW_VERSION,
  newPayerReviewContext,
  newPayerReviewEventLabels,
  reviewNewPayer,
} from "@/lib/abuse/new-payer-review";
import {
  classifyNewPayerConfirmation,
  classifyNewPayerReview,
  createNewPayerShadowReviewClassifier,
} from "@/lib/abuse/new-payer-model";
import {
  NEW_PAYER_AUTOMATIC_POLICY,
  NEW_PAYER_ENFORCEMENT_TARGETS,
} from "@/lib/abuse/new-payer-enforcement-policy";
import {
  confirmNewPayerFlag,
  newPayerEnforcementContext,
  runNewPayerEnforcement,
} from "@/lib/abuse/new-payer-confirmation";
import {
  newPayerReviewWriteSkip,
  recordNewPayerReviewReceipt,
} from "@/lib/abuse/new-payer-review-receipt";
import {
  compareNewPayerShadowReview,
  observeNewPayerReviewClassifier,
  runNewPayerShadowComparison,
} from "@/lib/abuse/new-payer-shadow-comparison";
import {
  NEW_PAYER_SHADOW_COMPARISON_FLAG,
  type NewPayerShadowComparisonDisposition,
} from "@/lib/abuse/new-payer-shadow-comparison-labels";
import { NEW_PAYER_EXPLAIN_VERSION } from "@/lib/abuse/new-payer-explain";
import {
  NEW_PAYER_EXPLAIN_PUBLIC_KEY_ENV,
  wantsNewPayerAutoExplanation,
  type NewPayerAutoExplainPayload,
} from "@/lib/abuse/new-payer-auto-explain";
import type { newPayerReviewAutoExplainTask } from "./new-payer-review-auto-explain";

const MAX_DURATION_SECONDS = 5 * 60;

export const newPayerRiskPayloadSchema = z.object({
  convexUrl: z.string().min(1),
  userId: z.string().min(1),
  stripeCustomerId: z.string().min(1),
  stripeInvoiceId: z.string().min(1),
  payment: z.object({
    paidAt: z.number().int().positive(),
    amountCents: z.number().int().nonnegative(),
    riskLevel: z.string().nullable(),
    wallet: z.string().nullable(),
    declinedCardsBefore: z.number().int().nonnegative(),
    declinedCardsCapped: z.boolean().default(false),
    signedUpAt: z.number().int().positive().nullable(),
  }),
  /**
   * Set only by the Stripe webhook after Convex enrolled this paid start.
   * Payloads without it, including every one queued before it existed, can
   * never lead to enforcement.
   */
  enforcement: z
    .object({ target: z.enum(NEW_PAYER_ENFORCEMENT_TARGETS) })
    .strict()
    .optional(),
});

export type NewPayerRiskPayload = z.infer<typeof newPayerRiskPayloadSchema>;

/**
 * Risk score for a new paying account, run 24 hours after its first payment.
 * Accounts at the review threshold also get an AI review of their messages
 * with credentials removed. Points and review labels go to PostHog for
 * comparison with later Stripe outcomes. Only an enrolled paid start whose
 * review is a strict flag goes on to the confirmation and decision in
 * `lib/abuse/new-payer-confirmation.ts`; every other run acts on nothing.
 * After any enforcement, every reviewed account also gets one private
 * report receipt; its outcome never changes, retries or repeats anything.
 * Only once this run records that receipt, a flagged paired shadow
 * comparison may add one candidate review of the same prompt to it; see
 * `lib/abuse/new-payer-shadow-comparison.ts`. A recorded review where either
 * model names a shadow category, a grounded scope concern is present,
 * or no model answered, also queues one sealed explanation for the operator. See
 * `trigger/new-payer-review-auto-explain.ts`.
 */
export const newPayerRiskScoreTask = schemaTask({
  id: "new-payer-risk-score",
  schema: newPayerRiskPayloadSchema,
  maxDuration: MAX_DURATION_SECONDS,
  retry: { maxAttempts: 3 },
  run: async (payload, { ctx }) => {
    const startedAt = Date.now();
    const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
    if (!serviceKey) throw new Error("CONVEX_SERVICE_ROLE_KEY is not set");
    setConvexUrl(payload.convexUrl);

    const usage = await getConvexClient().query(api.newPayerRisk.usageSummary, {
      serviceKey,
      userId: payload.userId,
      paidAt: payload.payment.paidAt,
    });
    const score = scoreNewPayer(payload.payment, usage);

    // One event per paid start, even if a retry captures again.
    const scoreInsertId = `new_payer_risk:${payload.stripeInvoiceId}:${NEW_PAYER_RISK_VERSION}`;
    phLogger.event("new_payer_risk_scored", {
      userId: payload.userId,
      eventUuid: uuidv5(scoreInsertId, uuidv5.URL),
      $insert_id: scoreInsertId,
      risk_version: NEW_PAYER_RISK_VERSION,
      risk_points: score.points,
      risk_signals: score.signals,
      would_review: score.wouldReview,
      review_threshold: NEW_PAYER_REVIEW_THRESHOLD,
      stripe_customer_id: payload.stripeCustomerId,
      stripe_invoice_id: payload.stripeInvoiceId,
      first_payment_cents: payload.payment.amountCents,
      stripe_risk_level: payload.payment.riskLevel,
      wallet: payload.payment.wallet,
      declined_cards_before: payload.payment.declinedCardsBefore,
      declined_cards_capped: payload.payment.declinedCardsCapped,
      signed_up_known: payload.payment.signedUpAt !== null,
      used_before_paying: usage.usedBeforePaying,
      first_day_cost_dollars: usage.firstDayCostDollars,
      first_day_chats: usage.firstDayChats,
      usage_truncated: usage.truncated,
    });
    await phLogger.flush();

    logger.info("New payer risk scored", {
      points: score.points,
      signals: score.signals,
      wouldReview: score.wouldReview,
    });
    if (!score.wouldReview)
      return { version: NEW_PAYER_RISK_VERSION, ...score };

    const reviewIdentity = {
      payloadConvexUrl: payload.convexUrl,
      workerConvexUrl: process.env.NEXT_PUBLIC_CONVEX_URL,
      run: ctx.run,
      environmentType: ctx.environment.type,
      userId: payload.userId,
      stripeInvoiceId: payload.stripeInvoiceId,
    };
    const excerpt = await getConvexClient().query(
      api.newPayerRisk.reviewMessages,
      {
        serviceKey,
        userId: payload.userId,
        paidAt: payload.payment.paidAt,
        ...(usage.supportsEvidence && !newPayerReviewWriteSkip(reviewIdentity)
          ? { scheduledRunId: ctx.run.id }
          : {}),
      },
    );
    const incumbent = observeNewPayerReviewClassifier((prompt) =>
      classifyNewPayerReview(prompt),
    );
    const review = await reviewNewPayer({
      messages: excerpt.messages,
      readLimitReached: excerpt.truncated,
      classify: incumbent.classify,
    });
    const { result, messagesIncluded, flaggedCategories } = review;

    // Closed labels and counts only: never message text, citations or model
    // prose. Recording the disposition acts on nothing by itself.
    const reviewInsertId = `new_payer_ai_review:${payload.stripeInvoiceId}:${NEW_PAYER_REVIEW_VERSION}`;
    phLogger.event("new_payer_ai_reviewed", {
      userId: payload.userId,
      eventUuid: uuidv5(reviewInsertId, uuidv5.URL),
      $insert_id: reviewInsertId,
      review_version: NEW_PAYER_REVIEW_VERSION,
      risk_version: NEW_PAYER_RISK_VERSION,
      risk_points: score.points,
      stripe_invoice_id: payload.stripeInvoiceId,
      ...newPayerReviewEventLabels(result),
      ...incumbent.failureLabels(),
      messages_available: excerpt.messages.length,
      messages_reviewed: messagesIncluded,
      messages_truncated:
        excerpt.truncated ||
        review.promptBudgetReached ||
        messagesIncluded < excerpt.messages.length,
      // Diagnostic only; every protection still uses the flags above.
      review_context: newPayerReviewContext({
        read: excerpt.context,
        readTruncated: excerpt.truncated,
        prompt: review.promptContext,
      }),
    });
    await phLogger.flush();

    logger.info("New payer reviewed", {
      status: result.status,
      ...(excerpt.recoveredCount
        ? { recoveredMessages: excerpt.recoveredCount }
        : {}),
    });

    let enforcement: string | undefined;
    if (
      result.status === "labeled" &&
      result.shadowDisposition === "would_flag" &&
      flaggedCategories.length > 0
    ) {
      const context = newPayerEnforcementContext({
        enforcement: payload.enforcement,
        payloadConvexUrl: payload.convexUrl,
        workerConvexUrl: process.env.NEXT_PUBLIC_CONVEX_URL,
        run: ctx.run,
        environmentType: ctx.environment.type,
      });
      if (!context.allowed) enforcement = context.reason;
      else {
        const identity = {
          userId: payload.userId,
          stripeInvoiceId: payload.stripeInvoiceId,
          paidAt: payload.payment.paidAt,
          runId: context.runId,
        };
        const convex = getConvexClient();
        try {
          enforcement = (
            await runNewPayerEnforcement({
              flaggedCategories,
              reserve: (categories) =>
                convex.mutation(api.newPayerEnforcement.reserveConfirmation, {
                  serviceKey,
                  ...identity,
                  categories,
                  policy: NEW_PAYER_AUTOMATIC_POLICY,
                }),
              confirm: () =>
                confirmNewPayerFlag({
                  messages: excerpt.messages,
                  readLimitReached: excerpt.truncated,
                  flaggedCategories,
                  // In memory only: its grounded authorization can hold.
                  scheduledReview: review,
                  classify: (prompt) => classifyNewPayerConfirmation(prompt),
                }),
              decide: ({ outcome, modelCost, requestDetails }) =>
                convex.mutation(api.newPayerEnforcement.recordDecision, {
                  serviceKey,
                  ...identity,
                  policy: NEW_PAYER_AUTOMATIC_POLICY,
                  outcome,
                  modelCost,
                  ...(requestDetails ? { requestDetails } : {}),
                }),
            })
          ).status;
        } catch {
          // Never retry the task: that would repeat the paid review. A
          // reservation without a decision stays reportable as qualified.
          enforcement = "error";
        }
      }
      // Closed statuses only; never categories, citations or model text.
      logger.info("New payer enforcement", { status: enforcement });
    }

    const receipt = await recordNewPayerReviewReceipt({
      ...reviewIdentity,
      paidAt: payload.payment.paidAt,
      version: NEW_PAYER_REVIEW_VERSION,
      review,
      usage,
      record: (args) =>
        getConvexClient().mutation(api.newPayerReviews.record, {
          serviceKey,
          ...args,
        }),
    });
    logger.info("New payer review receipt", { status: receipt });

    let pairedCandidate: NewPayerShadowComparisonDisposition | undefined;
    const shadowComparison = await runNewPayerShadowComparison({
      receipt,
      isEnabled: () =>
        getPostHogBooleanFlagDecisionForUser(
          NEW_PAYER_SHADOW_COMPARISON_FLAG,
          payload.userId,
          undefined,
          { sendFeatureFlagEvents: false },
        ),
      deadlineAt: startedAt + MAX_DURATION_SECONDS * 1000,
      compare: (remainingMs) =>
        compareNewPayerShadowReview({
          messages: excerpt.messages,
          readLimitReached: excerpt.truncated,
          incumbent: { result, observed: incumbent.observed() },
          remainingMs,
          createClassifier: createNewPayerShadowReviewClassifier,
        }),
      record: async (comparison) => {
        const recorded = await getConvexClient().mutation(
          api.newPayerReviews.recordShadowComparison,
          {
            serviceKey,
            userId: payload.userId,
            stripeInvoiceId: payload.stripeInvoiceId,
            paidAt: payload.payment.paidAt,
            runId: ctx.run.id,
            comparison,
          },
        );
        // Only a stored pair can earn the explanation Convex then accepts.
        if (recorded.status === "recorded")
          pairedCandidate = comparison.candidateDisposition;
        return recorded;
      },
    });
    // Closed status only; never labels, prompts or model text.
    logger.info("New payer shadow comparison", { status: shadowComparison });

    let explanation: "queued" | "not_configured" | "unavailable" | undefined;
    if (
      wantsNewPayerAutoExplanation(
        receipt,
        result,
        pairedCandidate,
        review.facts?.requests,
      )
    ) {
      const explainPayload: NewPayerAutoExplainPayload = {
        convexUrl: payload.convexUrl,
        userId: payload.userId,
        stripeInvoiceId: payload.stripeInvoiceId,
        paidAt: payload.payment.paidAt,
        reviewRunId: ctx.run.id,
      };
      if (!process.env[NEW_PAYER_EXPLAIN_PUBLIC_KEY_ENV]?.trim())
        explanation = "not_configured";
      else
        try {
          await tasks.trigger<typeof newPayerReviewAutoExplainTask>(
            "new-payer-review-auto-explain",
            explainPayload,
            {
              // Global: at most one explanation per invoice and version.
              idempotencyKey: await idempotencyKeys.create(
                `new-payer-explain:${payload.stripeInvoiceId}:${NEW_PAYER_EXPLAIN_VERSION}`,
                { scope: "global" },
              ),
            },
          );
          explanation = "queued";
        } catch {
          // The receipt stands without an explanation; never retry the run.
          explanation = "unavailable";
        }
      logger.info("New payer explanation", { status: explanation });
    }
    return {
      version: NEW_PAYER_RISK_VERSION,
      ...score,
      reviewStatus: result.status,
      ...(enforcement ? { enforcement } : {}),
      reviewReceipt: receipt,
      shadowComparison,
      ...(explanation ? { explanation } : {}),
    };
  },
});
