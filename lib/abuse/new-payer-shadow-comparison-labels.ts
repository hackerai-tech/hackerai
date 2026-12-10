/**
 * Closed labels for the paired new-payer shadow comparison, stored on the
 * per-invoice review receipt. Convex imports this file, so it depends on
 * nothing at runtime. See new-payer-shadow-comparison.ts.
 */
import type { NewPayerModelRoute } from "./new-payer-model";
import type { NewPayerShadowDisposition } from "./new-payer-review";

/**
 * Change with any change to the candidate model, its routing, its time
 * budget or these labels. The review prompt and schema are pinned by the
 * receipt's own `version`.
 */
export const NEW_PAYER_SHADOW_COMPARISON_VERSION =
  "new-payer-shadow-comparison-v1";

/** Default-off boolean PostHog flag; evaluated without exposure events. */
export const NEW_PAYER_SHADOW_COMPARISON_FLAG =
  "new-payer-shadow-review-comparison";

/** Which model produced the incumbent's final attempt, when known. */
export const NEW_PAYER_SHADOW_INCUMBENT_ROUTES = [
  "ergo",
  "deepseek",
  "unavailable",
] as const satisfies readonly (NewPayerModelRoute | "unavailable")[];
export type NewPayerShadowIncumbentRoute =
  (typeof NEW_PAYER_SHADOW_INCUMBENT_ROUTES)[number];

/** A review's shadow disposition, or `none` when it labeled nothing. */
export const NEW_PAYER_SHADOW_COMPARISON_DISPOSITIONS = [
  "would_flag",
  "manual_review",
  "no_signal",
  "none",
] as const satisfies readonly (NewPayerShadowDisposition | "none")[];
export type NewPayerShadowComparisonDisposition =
  (typeof NEW_PAYER_SHADOW_COMPARISON_DISPOSITIONS)[number];

/** Whether a review's labels name a shadow category. */
export const namesNewPayerShadowCategory = (
  disposition: NewPayerShadowComparisonDisposition | undefined,
): boolean => disposition === "would_flag" || disposition === "manual_review";

/**
 * Review statuses where every model attempt failed or refused, so the
 * account has no labels at all. The automatic explanation retries these
 * with its longer read and output limit.
 */
export const NEW_PAYER_UNANSWERED_REVIEW_STATUSES = [
  "unavailable",
  "content_filter",
] as const;

export const isUnansweredNewPayerReview = (status: string): boolean =>
  (NEW_PAYER_UNANSWERED_REVIEW_STATUSES as readonly string[]).includes(status);

/** `skipped`: no candidate request was sent; `reason` says why. */
export const NEW_PAYER_SHADOW_CANDIDATE_STATUSES = [
  "labeled",
  "content_filter",
  "unavailable",
  "skipped",
] as const;
export type NewPayerShadowCandidateStatus =
  (typeof NEW_PAYER_SHADOW_CANDIDATE_STATUSES)[number];

/**
 * Why a candidate was skipped or incomplete:
 * - same_route: the incumbent's own fallback already used DeepSeek.
 * - no_messages, redaction_failed: the incumbent sent nothing; neither may.
 * - incumbent_route_unavailable: the incumbent request's route is unknown.
 * - excerpt_mismatch: the candidate prompt was not the incumbent's.
 * - time_budget: too little run time remained to start the request.
 * - timeout: the request was aborted at its time budget.
 */
export const NEW_PAYER_SHADOW_COMPARISON_REASONS = [
  "same_route",
  "no_messages",
  "redaction_failed",
  "incumbent_route_unavailable",
  "excerpt_mismatch",
  "time_budget",
  "timeout",
] as const;
export type NewPayerShadowComparisonReason =
  (typeof NEW_PAYER_SHADOW_COMPARISON_REASONS)[number];
