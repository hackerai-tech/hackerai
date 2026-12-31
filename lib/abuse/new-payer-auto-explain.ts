import { z } from "zod";
import type { KeyObject } from "node:crypto";
import type { NewPayerExplainOutput } from "./new-payer-explain";
import type { NewPayerReviewResult, ReviewMessage } from "./new-payer-review";
import {
  newPayerReviewWriteSkip,
  type NewPayerReviewReceiptSkip,
  type NewPayerReviewReceiptStatus,
} from "./new-payer-review-receipt";
import {
  isUnansweredNewPayerReview,
  namesNewPayerShadowCategory,
  type NewPayerShadowComparisonDisposition,
} from "./new-payer-shadow-comparison-labels";
import { needsPersonalDataExplanation } from "./new-payer-review-facts";
import { parseSealedReportPublicKey } from "./sealed-report";

/** Trigger variable holding the operator's base64 SPKI report key. */
export const NEW_PAYER_EXPLAIN_PUBLIC_KEY_ENV =
  "NEW_PAYER_EXPLAIN_REPORT_PUBLIC_KEY";

export const newPayerAutoExplainPayloadSchema = z
  .object({
    convexUrl: z.string().min(1),
    userId: z.string().min(1),
    stripeInvoiceId: z.string().min(1),
    paidAt: z.number().int().positive(),
    /** The scheduled run that recorded the review receipt. */
    reviewRunId: z.string().min(1),
  })
  .strict();

export type NewPayerAutoExplainPayload = z.infer<
  typeof newPayerAutoExplainPayloadSchema
>;

/**
 * Only a review this run just recorded gets the automatic explanation, and
 * only when its labels name a shadow category (`would_flag` or
 * `manual_review`), the paired comparison this run recorded names one,
 * a grounded scope concern was recorded, or no model answered.
 * A retry finds an existing receipt and queues nothing.
 * Convex's `recordExplanation` accepts the same cases.
 */
export const wantsNewPayerAutoExplanation = (
  receipt: NewPayerReviewReceiptStatus,
  result: NewPayerReviewResult,
  /** The candidate's disposition, only when this run recorded the pair. */
  pairedCandidate?: NewPayerShadowComparisonDisposition,
  requests?: readonly string[],
): boolean =>
  receipt === "recorded" &&
  (result.status === "labeled"
    ? namesNewPayerShadowCategory(result.shadowDisposition) ||
      namesNewPayerShadowCategory(pairedCandidate) ||
      needsPersonalDataExplanation(requests)
    : isUnansweredNewPayerReview(result.status));

/** What Convex keeps: the task's clear output, never plaintext. */
export type NewPayerAutoExplanation = Pick<
  NewPayerExplainOutput,
  "version" | "status" | "coverage" | "providerReportedUsd" | "report"
>;

export type NewPayerAutoExplainStatus =
  | "recorded"
  | "existing"
  | "ineligible"
  | "unavailable"
  | "not_configured"
  | NewPayerReviewReceiptSkip;

/**
 * Explain one flagged or unanswered review, sealed to the operator key, and
 * attach it to that review's receipt. Gated like the receipt itself, and a no-op until
 * the operator key is configured. Reads nothing before every gate passes.
 * Model and write failures become closed statuses; nothing here retries,
 * acts on the account, or changes enforcement.
 */
export async function runNewPayerAutoExplanation(args: {
  payload: NewPayerAutoExplainPayload;
  workerConvexUrl: string | undefined;
  run: { isTest: unknown; isReplay: unknown };
  environmentType: unknown;
  publicKey: string | undefined;
  read: () => Promise<{
    messages: ReviewMessage[];
    truncated: boolean;
    context?: string;
  }>;
  explain: (args: {
    messages: ReviewMessage[];
    readLimitReached: boolean;
    readContext?: string;
    publicKey: KeyObject;
  }) => Promise<NewPayerExplainOutput>;
  record: (
    explanation: NewPayerAutoExplanation,
  ) => Promise<{ status: "recorded" | "existing" | "ineligible" }>;
}): Promise<{
  status: NewPayerAutoExplainStatus;
  explanation?: NewPayerExplainOutput["status"];
}> {
  const { payload } = args;
  const skip = newPayerReviewWriteSkip({
    payloadConvexUrl: payload.convexUrl,
    workerConvexUrl: args.workerConvexUrl,
    // The review run's ID is the one its receipt is bound to.
    run: { ...args.run, id: payload.reviewRunId },
    environmentType: args.environmentType,
    userId: payload.userId,
    stripeInvoiceId: payload.stripeInvoiceId,
  });
  if (skip) return { status: skip };
  let publicKey: KeyObject;
  try {
    publicKey = parseSealedReportPublicKey(args.publicKey?.trim() ?? "");
  } catch {
    return { status: "not_configured" };
  }

  const excerpt = await args.read();
  const output = await args.explain({
    messages: excerpt.messages,
    readLimitReached: excerpt.truncated,
    readContext: excerpt.context,
    publicKey,
  });
  const { version, status, coverage, providerReportedUsd, report } = output;
  try {
    const recorded = await args.record({
      version,
      status,
      coverage,
      ...(providerReportedUsd !== undefined ? { providerReportedUsd } : {}),
      ...(report ? { report } : {}),
    });
    return { status: recorded.status, explanation: status };
  } catch {
    // Includes a deployment that predates explanations.
    return { status: "unavailable", explanation: status };
  }
}
