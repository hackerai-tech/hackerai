import { isNewPayerIdentifier } from "./new-payer-enforcement-policy";
import type {
  NewPayerObservedUsage,
  NewPayerReviewCoverageLabel,
  NewPayerReviewFacts,
  NewPayerReviewVerdict,
} from "./new-payer-review-facts";
import type { NewPayerReviewResult } from "./new-payer-review";

/** Trigger environments whose scheduled runs are real reviews. */
const SUPPORTED_ENVIRONMENTS: ReadonlySet<unknown> = new Set([
  "PRODUCTION",
  "PREVIEW",
]);

export type NewPayerReviewReceiptSkip =
  | "test_or_replay_run"
  | "unsupported_environment"
  | "convex_target_mismatch"
  | "invalid_identity";

/** What the worker sends; Convex re-checks and normalizes every field. */
export type NewPayerReviewReceipt = {
  userId: string;
  stripeInvoiceId: string;
  paidAt: number;
  runId: string;
  version: string;
  status: NewPayerReviewResult["status"];
  verdict: NewPayerReviewVerdict;
  categories: string[];
  coverage: NewPayerReviewCoverageLabel;
  requests?: string[];
  authorization?: string[];
  observedUsage?: NewPayerObservedUsage;
};

export type NewPayerReviewReceiptStatus =
  | "recorded"
  | "existing"
  | "ineligible"
  | "unavailable"
  | NewPayerReviewReceiptSkip;

/** The first-day usage read, from any deployment version. */
type FirstDayUsage = {
  firstDayChats: number;
  truncated: boolean;
  firstDayRecords?: { ask: number; agent: number; unknown: number };
};

/**
 * Why a run may not write a review record, or null when it may: only an
 * explicitly non-test, non-replay run on a Production or Preview Trigger
 * environment whose configured Convex deployment is the payload's, with
 * well-formed identifiers (so manual `:test` invoices are skipped). Shared
 * by the receipt and its automatic explanation.
 */
export function newPayerReviewWriteSkip(args: {
  payloadConvexUrl: string;
  workerConvexUrl: string | undefined;
  run: { id: unknown; isTest: unknown; isReplay: unknown };
  environmentType: unknown;
  userId: string;
  stripeInvoiceId: string;
}): NewPayerReviewReceiptSkip | null {
  if (args.run.isTest !== false || args.run.isReplay !== false)
    return "test_or_replay_run";
  if (!SUPPORTED_ENVIRONMENTS.has(args.environmentType))
    return "unsupported_environment";
  const worker = args.workerConvexUrl?.trim();
  if (!worker || worker !== args.payloadConvexUrl)
    return "convex_target_mismatch";
  if (
    !isNewPayerIdentifier("run", args.run.id) ||
    !isNewPayerIdentifier("user", args.userId) ||
    !isNewPayerIdentifier("invoice", args.stripeInvoiceId)
  )
    return "invalid_identity";
  return null;
}

/**
 * Record the private receipt for one scheduled review when
 * `newPayerReviewWriteSkip` allows it. Every failure becomes a closed
 * status: the caller never retries, repeats the model call, or lets this
 * affect enforcement.
 */
export async function recordNewPayerReviewReceipt(args: {
  payloadConvexUrl: string;
  workerConvexUrl: string | undefined;
  run: { id: unknown; isTest: unknown; isReplay: unknown };
  environmentType: unknown;
  userId: string;
  stripeInvoiceId: string;
  paidAt: number;
  version: string;
  review: {
    result: NewPayerReviewResult;
    coverage: NewPayerReviewCoverageLabel;
    facts: NewPayerReviewFacts | null;
  };
  usage: FirstDayUsage;
  record: (
    receipt: NewPayerReviewReceipt,
  ) => Promise<{ status: "recorded" | "existing" | "ineligible" }>;
}): Promise<NewPayerReviewReceiptStatus> {
  const skip = newPayerReviewWriteSkip(args);
  if (skip) return skip;

  const { result, coverage, facts } = args.review;
  const records = args.usage.firstDayRecords;
  const receipt: NewPayerReviewReceipt = {
    userId: args.userId,
    stripeInvoiceId: args.stripeInvoiceId,
    paidAt: args.paidAt,
    runId: args.run.id as string,
    version: args.version,
    status: result.status,
    ...(result.status === "labeled"
      ? {
          verdict: result.verdict,
          categories: result.categories,
          coverage,
          ...(facts
            ? { requests: facts.requests, authorization: facts.authorization }
            : {}),
        }
      : {
          verdict: "insufficient_evidence",
          categories: [],
          coverage: "none",
        }),
    ...(records
      ? {
          observedUsage: {
            askRecords: records.ask,
            agentRecords: records.agent,
            unknownRecords: records.unknown,
            distinctChats: args.usage.firstDayChats,
            truncated: args.usage.truncated,
          },
        }
      : {}),
  };
  try {
    return (await args.record(receipt)).status;
  } catch {
    // Includes a deployment that predates receipts.
    return "unavailable";
  }
}
