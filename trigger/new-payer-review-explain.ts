import { schemaTask } from "@trigger.dev/sdk";
import {
  generateText,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
  type FinishReason,
} from "ai";
import { api } from "@/convex/_generated/api";
import { createServiceConvexClient } from "@/lib/db/service-client";
import { ABUSE_REVIEW_MODEL_KEY, myProvider } from "@/lib/ai/providers";
import { getProviderUsageRawModelCost } from "@/lib/provider-usage-cost";
import { isResearchContentFilterRefusal } from "@/lib/research/structured-output-diagnostics";
import { NEW_PAYER_REVIEW_PROVIDER_OPTIONS } from "@/lib/abuse/new-payer-review";
import {
  explainNewPayer,
  newPayerExplainSchema,
  newPayerReviewExplainPayloadSchema,
  type ClassifyNewPayerExplanation,
  type NewPayerExplainFailure,
} from "@/lib/abuse/new-payer-explain";
import { parseSealedReportPublicKey } from "@/lib/abuse/sealed-report";

// The manual prompt can cover more messages than the automatic review, and
// these tokens are shared by reasoning and the longer structured answer.
const EXPLANATION_MAX_OUTPUT_TOKENS = 16_384;

const classify: ClassifyNewPayerExplanation = async (prompt) => {
  let finishReason: FinishReason | undefined;
  let providerReportedUsd: number | undefined;
  const failed = (failure: NewPayerExplainFailure) => ({
    failure,
    providerReportedUsd,
  });
  try {
    const result = await generateText({
      model: myProvider.languageModel(ABUSE_REVIEW_MODEL_KEY),
      output: Output.object({ schema: newPayerExplainSchema }),
      providerOptions: NEW_PAYER_REVIEW_PROVIDER_OPTIONS,
      experimental_telemetry: { isEnabled: false },
      maxOutputTokens: EXPLANATION_MAX_OUTPUT_TOKENS,
      maxRetries: 0,
      prompt,
      // A completed provider step can be billed even when its output fails
      // SDK parsing. Retain only its charge and closed finish reason.
      onStepFinish: ({ finishReason: reason, usage }) => {
        finishReason = reason;
        providerReportedUsd = getProviderUsageRawModelCost(usage.raw);
      },
    });
    finishReason = result.finishReason;
    providerReportedUsd ??= getProviderUsageRawModelCost(result.usage.raw);
    if (finishReason === "content-filter") return failed("content_filter");
    if (finishReason === "length") return failed("output_limit");
    return { answer: result.output, providerReportedUsd };
  } catch (error) {
    const structured = NoObjectGeneratedError.isInstance(error);
    if (structured) {
      finishReason ??= error.finishReason;
      providerReportedUsd ??= getProviderUsageRawModelCost(error.usage?.raw);
    }
    if (
      finishReason === "content-filter" ||
      isResearchContentFilterRefusal(error)
    )
      return failed("content_filter");
    if (finishReason === "length") return failed("output_limit");
    if (structured || NoOutputGeneratedError.isInstance(error))
      return failed("invalid_output");
    return failed("provider_error");
  }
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
