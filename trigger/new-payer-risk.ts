import { logger, schemaTask } from "@trigger.dev/sdk";
import { generateText, Output } from "ai";
import { v5 as uuidv5 } from "uuid";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getConvexClient, setConvexUrl } from "@/lib/db/convex-client";
import { phLogger } from "@/lib/posthog/server";
import { ABUSE_REVIEW_MODEL_KEY, myProvider } from "@/lib/ai/providers";
import { AMAZON_BEDROCK_ONLY_ROUTING } from "@/lib/ai/grok-bedrock";
import {
  USER_RESEARCH_MODEL_KEY,
  USER_RESEARCH_PROVIDER_OPTIONS,
} from "@/lib/research/user-research";
import {
  isResearchContentFilterRefusal,
  ResearchContentFilterError,
} from "@/lib/research/structured-output-diagnostics";
import {
  NEW_PAYER_RISK_VERSION,
  NEW_PAYER_REVIEW_THRESHOLD,
  scoreNewPayer,
} from "@/lib/abuse/new-payer-risk";
import {
  NEW_PAYER_REVIEW_VERSION,
  newPayerReviewSchema,
  reviewNewPayer,
  type ClassifyNewPayer,
} from "@/lib/abuse/new-payer-review";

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
});

export type NewPayerRiskPayload = z.infer<typeof newPayerRiskPayloadSchema>;

// Zero data retention on both routes. Ergo is pinned to Amazon Bedrock, its
// full-precision first-party host, which does not accept temperature.
const REVIEW_ROUTES = {
  ergo: {
    modelKey: ABUSE_REVIEW_MODEL_KEY,
    providerOptions: {
      openrouter: {
        ...USER_RESEARCH_PROVIDER_OPTIONS.openrouter,
        provider: {
          ...USER_RESEARCH_PROVIDER_OPTIONS.openrouter.provider,
          ...AMAZON_BEDROCK_ONLY_ROUTING,
        },
      },
    },
    temperature: undefined,
  },
  grok: {
    modelKey: USER_RESEARCH_MODEL_KEY,
    providerOptions: USER_RESEARCH_PROVIDER_OPTIONS,
    temperature: 0,
  },
} as const;

const classifyNewPayer: ClassifyNewPayer = async (route, prompt) => {
  const { modelKey, providerOptions, temperature } = REVIEW_ROUTES[route];
  const result = await generateText({
    model: myProvider.languageModel(modelKey),
    output: Output.object({ schema: newPayerReviewSchema }),
    providerOptions,
    experimental_telemetry: { isEnabled: false },
    temperature,
    // Reasoning tokens count toward this limit.
    maxOutputTokens: 4_000,
    maxRetries: 1,
    prompt,
  });
  if (result.finishReason === "content-filter")
    throw new ResearchContentFilterError();
  return result.output;
};

/**
 * Shadow risk score for a new paying account, run 24 hours after its first
 * payment. Accounts at the review threshold also get an AI review of their
 * redacted messages. Points and review labels go to PostHog for comparison
 * with later Stripe outcomes; nothing acts on the account.
 */
export const newPayerRiskScoreTask = schemaTask({
  id: "new-payer-risk-score",
  schema: newPayerRiskPayloadSchema,
  maxDuration: 5 * 60,
  retry: { maxAttempts: 3 },
  run: async (payload) => {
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

    const excerpt = await getConvexClient().query(
      api.newPayerRisk.reviewMessages,
      {
        serviceKey,
        userId: payload.userId,
        paidAt: payload.payment.paidAt,
      },
    );
    const { result, messagesIncluded } = await reviewNewPayer({
      messages: excerpt.messages,
      classify: classifyNewPayer,
      isContentFilterRefusal: isResearchContentFilterRefusal,
    });

    // Labels and counts only: never message text or model output text.
    const reviewInsertId = `new_payer_ai_review:${payload.stripeInvoiceId}:${NEW_PAYER_REVIEW_VERSION}`;
    phLogger.event("new_payer_ai_reviewed", {
      userId: payload.userId,
      eventUuid: uuidv5(reviewInsertId, uuidv5.URL),
      $insert_id: reviewInsertId,
      review_version: NEW_PAYER_REVIEW_VERSION,
      risk_version: NEW_PAYER_RISK_VERSION,
      risk_points: score.points,
      stripe_invoice_id: payload.stripeInvoiceId,
      review_status: result.status,
      ...(result.status === "labeled"
        ? {
            review_verdict: result.verdict,
            review_categories: result.categories,
            review_confidence: result.confidence,
            review_route: result.route,
          }
        : {}),
      messages_available: excerpt.messages.length,
      messages_reviewed: messagesIncluded,
      messages_truncated:
        excerpt.truncated || messagesIncluded < excerpt.messages.length,
    });
    await phLogger.flush();

    logger.info("New payer reviewed", { status: result.status });
    return {
      version: NEW_PAYER_RISK_VERSION,
      ...score,
      reviewStatus: result.status,
    };
  },
});
