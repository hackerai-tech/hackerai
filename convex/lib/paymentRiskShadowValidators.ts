import { v } from "convex/values";
import {
  newPayerAbuseCategoryValidator,
  newPayerModelCostValidator,
  newPayerReviewCoverageValidator,
  newPayerReviewRequestValidator,
  newPayerReviewStatusValidator,
  newPayerReviewVerdictValidator,
  newPayerStatedAuthorizationValidator,
} from "./newPayerEnforcementValidators";

/** `live` from the Stripe webhook; `cohort` from an operator's explicit backfill. */
export const paymentRiskShadowSourceValidator = v.union(
  v.literal("live"),
  v.literal("cohort"),
);

const routeValidator = v.union(v.literal("ergo"), v.literal("deepseek"));
const shadowDispositionValidator = v.union(
  v.literal("would_flag"),
  v.literal("manual_review"),
  v.literal("no_signal"),
);

/**
 * What the review worker sends. Convex keeps categories and facts only
 * where the labels allow them, as for new-payer receipts.
 */
export const paymentRiskShadowOutcomeInputValidator = v.object({
  version: v.string(),
  status: newPayerReviewStatusValidator,
  verdict: newPayerReviewVerdictValidator,
  categories: v.array(v.string()),
  coverage: newPayerReviewCoverageValidator,
  requests: v.optional(v.array(v.string())),
  authorization: v.optional(v.array(v.string())),
  route: v.optional(routeValidator),
  shadowDisposition: v.optional(shadowDispositionValidator),
  messagesAvailable: v.number(),
  messagesReviewed: v.number(),
  readTruncated: v.boolean(),
  cost: newPayerModelCostValidator,
});

/** Stored on a review row with its record time. Closed values and counts. */
export const paymentRiskShadowOutcomeValidator = v.object({
  review_version: v.string(),
  status: newPayerReviewStatusValidator,
  verdict: newPayerReviewVerdictValidator,
  categories: v.array(newPayerAbuseCategoryValidator),
  coverage: newPayerReviewCoverageValidator,
  requests: v.optional(v.array(newPayerReviewRequestValidator)),
  authorization: v.optional(v.array(newPayerStatedAuthorizationValidator)),
  route: v.optional(routeValidator),
  shadow_disposition: v.optional(shadowDispositionValidator),
  messages_available: v.number(),
  messages_reviewed: v.number(),
  read_truncated: v.boolean(),
  cost: newPayerModelCostValidator,
  recorded_at: v.number(),
});
