import { withFlashRoutingUser } from "@/lib/experiments/deepseek-flash-1214";
import { schemaTask } from "@trigger.dev/sdk";
import { api } from "@/convex/_generated/api";
import { createServiceConvexClient } from "@/lib/db/service-client";
import {
  explainNewPayer,
  newPayerReviewExplainPayloadSchema,
} from "@/lib/abuse/new-payer-explain";
import { classifyNewPayerExplanation } from "@/lib/abuse/new-payer-model";
import { parseSealedReportPublicKey } from "@/lib/abuse/sealed-report";

/**
 * Manual only: never scheduled or triggered by application code. Explains one
 * new payer's review from the same message window and model routes as
 * `new-payer-risk-score`, and returns the explanation sealed to the
 * operator's public key with a coarse status. It records no analytics and
 * changes nothing on the account.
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
      {
        serviceKey,
        userId: payload.userId,
        paidAt: payload.paidAt,
        read: "explanation",
      },
    );
    return explainNewPayer({
      messages: excerpt.messages,
      readLimitReached: excerpt.truncated,
      publicKey,
      classify: (prompt) =>
        withFlashRoutingUser(payload.userId, () =>
          classifyNewPayerExplanation(prompt),
        ),
    });
  },
});
