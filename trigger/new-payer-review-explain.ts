import { schemaTask } from "@trigger.dev/sdk";
import { generateText, Output } from "ai";
import { api } from "@/convex/_generated/api";
import { createServiceConvexClient } from "@/lib/db/service-client";
import { ABUSE_REVIEW_MODEL_KEY, myProvider } from "@/lib/ai/providers";
import { getProviderUsageRawModelCost } from "@/lib/provider-usage-cost";
import {
  isResearchContentFilterRefusal,
  ResearchContentFilterError,
} from "@/lib/research/structured-output-diagnostics";
import {
  NEW_PAYER_REVIEW_MAX_OUTPUT_TOKENS,
  NEW_PAYER_REVIEW_PROVIDER_OPTIONS,
} from "@/lib/abuse/new-payer-review";
import {
  explainNewPayer,
  newPayerExplainSchema,
  newPayerReviewExplainPayloadSchema,
  type ClassifyNewPayerExplanation,
} from "@/lib/abuse/new-payer-explain";
import { parseSealedReportPublicKey } from "@/lib/abuse/sealed-report";

const classify: ClassifyNewPayerExplanation = async (prompt) => {
  const result = await generateText({
    model: myProvider.languageModel(ABUSE_REVIEW_MODEL_KEY),
    output: Output.object({ schema: newPayerExplainSchema }),
    providerOptions: NEW_PAYER_REVIEW_PROVIDER_OPTIONS,
    experimental_telemetry: { isEnabled: false },
    maxOutputTokens: NEW_PAYER_REVIEW_MAX_OUTPUT_TOKENS,
    // One paid diagnostic request: no SDK retries.
    maxRetries: 0,
    prompt,
  });
  if (result.finishReason === "content-filter")
    throw new ResearchContentFilterError();
  return {
    answer: result.output,
    providerReportedUsd: getProviderUsageRawModelCost(result.usage.raw),
  };
};

/**
 * Manual only: never scheduled or triggered by application code. Explains one
 * new payer's review from the same message window and Ergo route as
 * `new-payer-risk-score`, and returns the explanation sealed to the
 * operator's public key with a coarse status. It records no analytics and
 * changes nothing on the account. See docs/abuse-response.md.
 */
export const newPayerReviewExplainTask = schemaTask({
  id: "new-payer-review-explain",
  schema: newPayerReviewExplainPayloadSchema,
  maxDuration: 5 * 60,
  retry: { maxAttempts: 1 },
  run: async (payload) => {
    const publicKey = parseSealedReportPublicKey(payload.reportPublicKey);
    const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
    const convexUrl = process.env.NEXT_PUBLIC_CONVEX_URL?.trim();
    if (!serviceKey || !convexUrl)
      throw new Error("New payer explanation backend is not configured");

    const excerpt = await createServiceConvexClient(convexUrl).query(
      api.newPayerRisk.reviewMessages,
      { serviceKey, userId: payload.userId, paidAt: payload.paidAt },
    );
    return explainNewPayer({
      messages: excerpt.messages,
      readLimitReached: excerpt.truncated,
      publicKey,
      classify,
      isContentFilterRefusal: isResearchContentFilterRefusal,
    });
  },
});
