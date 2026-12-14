import { withFlashRoutingUser } from "@/lib/experiments/deepseek-flash-1214";
import { logger, schemaTask } from "@trigger.dev/sdk";
import { api } from "@/convex/_generated/api";
import { createServiceConvexClient } from "@/lib/db/service-client";
import { explainNewPayer } from "@/lib/abuse/new-payer-explain";
import { classifyNewPayerExplanation } from "@/lib/abuse/new-payer-model";
import {
  NEW_PAYER_EXPLAIN_PUBLIC_KEY_ENV,
  newPayerAutoExplainPayloadSchema,
  runNewPayerAutoExplanation,
} from "@/lib/abuse/new-payer-auto-explain";

/**
 * Triggered only by `new-payer-risk-score` after it records a review whose
 * labels name a shadow category. Runs the manual explanation's prompt and
 * models over the explanation's longer message read, seals the result to
 * the operator key in `NEW_PAYER_EXPLAIN_REPORT_PUBLIC_KEY`, and attaches it
 * to that review's receipt. One attempt: a retry would repeat the paid call.
 * It records no analytics and changes nothing on the account.
 */
export const newPayerReviewAutoExplainTask = schemaTask({
  id: "new-payer-review-auto-explain",
  schema: newPayerAutoExplainPayloadSchema,
  maxDuration: 5 * 60,
  retry: { maxAttempts: 1 },
  run: async (payload, { ctx }) => {
    const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
    const workerConvexUrl = process.env.NEXT_PUBLIC_CONVEX_URL?.trim();
    if (!serviceKey || !workerConvexUrl)
      throw new Error("New payer explanation backend is not configured");
    const convex = createServiceConvexClient(workerConvexUrl);
    const identity = {
      serviceKey,
      userId: payload.userId,
      stripeInvoiceId: payload.stripeInvoiceId,
      paidAt: payload.paidAt,
      runId: payload.reviewRunId,
    };
    const result = await runNewPayerAutoExplanation({
      payload,
      workerConvexUrl,
      run: ctx.run,
      environmentType: ctx.environment.type,
      publicKey: process.env[NEW_PAYER_EXPLAIN_PUBLIC_KEY_ENV],
      read: () =>
        convex.query(api.newPayerRisk.reviewMessages, {
          serviceKey,
          userId: payload.userId,
          paidAt: payload.paidAt,
          read: "explanation",
        }),
      explain: (args) =>
        explainNewPayer({
          ...args,
          classify: (prompt) =>
            withFlashRoutingUser(payload.userId, () =>
              classifyNewPayerExplanation(prompt),
            ),
        }),
      record: (explanation) =>
        convex.mutation(api.newPayerReviews.recordExplanation, {
          ...identity,
          explanation,
        }),
    });
    // Closed statuses only; never labels, prompts or model text.
    logger.info("New payer automatic explanation", result);
    return result;
  },
});
