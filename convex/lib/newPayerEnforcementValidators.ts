import { v } from "convex/values";
import {
  NEW_PAYER_CONFIRMATION_HOLDS,
  NEW_PAYER_ENFORCEMENT_CATEGORIES,
  NEW_PAYER_ENFORCEMENT_HOLDS,
  NEW_PAYER_ENFORCEMENT_REQUEST_LABELS,
  NEW_PAYER_ENFORCEMENT_TARGETS,
  NEW_PAYER_MODEL_COST_STATUSES,
  NEW_PAYER_REQUEST_DETAIL_KEYS,
} from "../../lib/abuse/new-payer-enforcement-policy";
import {
  NEW_PAYER_ABUSE_CATEGORIES,
  NEW_PAYER_EXPLANATION_STATUSES,
  NEW_PAYER_REVIEW_COVERAGES,
  NEW_PAYER_REVIEW_REQUEST_OBJECTIVES,
  NEW_PAYER_REVIEW_STATUSES,
  NEW_PAYER_REVIEW_VERDICTS,
  NEW_PAYER_STATED_AUTHORIZATIONS,
} from "../../lib/abuse/new-payer-review-facts";
import {
  NEW_PAYER_SHADOW_CANDIDATE_STATUSES,
  NEW_PAYER_SHADOW_COMPARISON_DISPOSITIONS,
  NEW_PAYER_SHADOW_COMPARISON_REASONS,
  NEW_PAYER_SHADOW_INCUMBENT_ROUTES,
} from "../../lib/abuse/new-payer-shadow-comparison-labels";

const literals = <T extends string>(values: readonly T[]) =>
  v.union(...values.map((value) => v.literal(value)));

export const newPayerEnforcementTargetValidator = literals(
  NEW_PAYER_ENFORCEMENT_TARGETS,
);
export const newPayerEnforcementCategoryValidator = literals(
  NEW_PAYER_ENFORCEMENT_CATEGORIES,
);
export const newPayerEnforcementHoldValidator = literals(
  NEW_PAYER_ENFORCEMENT_HOLDS,
);
export const newPayerConfirmationHoldValidator = literals(
  NEW_PAYER_CONFIRMATION_HOLDS,
);
export const newPayerEnforcementRequestLabelValidator = literals(
  Object.values(NEW_PAYER_ENFORCEMENT_REQUEST_LABELS),
);
export const newPayerRequestDetailValidator = literals(
  NEW_PAYER_REQUEST_DETAIL_KEYS,
);
export const newPayerModelCostStatusValidator = literals(
  NEW_PAYER_MODEL_COST_STATUSES,
);
export const newPayerModelCostValidator = v.union(
  v.object({ status: v.literal("not_called") }),
  v.object({ status: v.literal("unknown") }),
  v.object({ status: v.literal("reported"), usd: v.number() }),
);

export const newPayerReviewVerdictValidator = literals(
  NEW_PAYER_REVIEW_VERDICTS,
);
export const newPayerReviewStatusValidator = literals(
  NEW_PAYER_REVIEW_STATUSES,
);
export const newPayerReviewCoverageValidator = literals(
  NEW_PAYER_REVIEW_COVERAGES,
);
export const newPayerAbuseCategoryValidator = literals(
  NEW_PAYER_ABUSE_CATEGORIES,
);
export const newPayerReviewRequestValidator = literals(
  NEW_PAYER_REVIEW_REQUEST_OBJECTIVES,
);
export const newPayerStatedAuthorizationValidator = literals(
  NEW_PAYER_STATED_AUTHORIZATIONS,
);

const shadowComparisonFields = {
  incumbentRoute: literals(NEW_PAYER_SHADOW_INCUMBENT_ROUTES),
  incumbentDisposition: literals(NEW_PAYER_SHADOW_COMPARISON_DISPOSITIONS),
  excerptCoverage: newPayerReviewCoverageValidator,
  candidateStatus: literals(NEW_PAYER_SHADOW_CANDIDATE_STATUSES),
  candidateVerdict: newPayerReviewVerdictValidator,
  candidateDisposition: literals(NEW_PAYER_SHADOW_COMPARISON_DISPOSITIONS),
  candidateCost: newPayerModelCostValidator,
  reason: v.optional(literals(NEW_PAYER_SHADOW_COMPARISON_REASONS)),
};

/** What the scheduled worker sends; Convex re-checks it before storing. */
export const newPayerShadowComparisonInputValidator = v.object({
  version: v.string(),
  ...shadowComparisonFields,
});

/** Stored on a review receipt, and reported, with its record time. */
export const newPayerShadowComparisonValidator = v.object({
  version: v.string(),
  ...shadowComparisonFields,
  comparedAt: v.number(),
});

/** A `sealed-report-v1` envelope (lib/abuse/sealed-report.ts); opaque here. */
const sealedReportValidator = v.object({
  version: v.literal("sealed-report-v1"),
  wrappedKey: v.string(),
  iv: v.string(),
  tag: v.string(),
  ciphertext: v.string(),
});

const explanationFields = {
  version: v.string(),
  status: literals(NEW_PAYER_EXPLANATION_STATUSES),
  coverage: newPayerReviewCoverageValidator,
  report: v.optional(sealedReportValidator),
};

/** What the automatic explanation task sends; Convex re-checks it. */
export const newPayerReviewExplanationInputValidator = v.object({
  ...explanationFields,
  providerReportedUsd: v.optional(v.number()),
});

/** Stored on a review receipt, and reported, with its record time. */
export const newPayerReviewExplanationValidator = v.object({
  ...explanationFields,
  cost: v.union(
    v.object({ status: v.literal("unknown") }),
    v.object({ status: v.literal("reported"), usd: v.number() }),
  ),
  explainedAt: v.number(),
});
