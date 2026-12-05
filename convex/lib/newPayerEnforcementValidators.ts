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
  NEW_PAYER_REVIEW_COVERAGES,
  NEW_PAYER_REVIEW_REQUEST_OBJECTIVES,
  NEW_PAYER_REVIEW_STATUSES,
  NEW_PAYER_REVIEW_VERDICTS,
  NEW_PAYER_STATED_AUTHORIZATIONS,
} from "../../lib/abuse/new-payer-review-facts";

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
