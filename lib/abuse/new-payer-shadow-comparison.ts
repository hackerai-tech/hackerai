import type {
  ClassifyNewPayerPrompt,
  NewPayerModelCompletion,
  NewPayerModelFailure,
} from "./new-payer-model";
import {
  buildNewPayerReviewPrompt,
  newPayerReviewCoverageLabel,
  reviewNewPayer,
  type NewPayerReviewResult,
  type ReviewMessage,
} from "./new-payer-review";
import type { NewPayerReviewReceiptStatus } from "./new-payer-review-receipt";
import type {
  NewPayerReviewCoverageLabel,
  NewPayerReviewVerdict,
} from "./new-payer-review-facts";
import {
  NEW_PAYER_SHADOW_COMPARISON_VERSION,
  type NewPayerShadowCandidateStatus,
  type NewPayerShadowComparisonDisposition,
  type NewPayerShadowComparisonReason,
  type NewPayerShadowIncumbentRoute,
} from "./new-payer-shadow-comparison-labels";

/**
 * Paired shadow comparison inside the scheduled new-payer review: the
 * incumbent Ergo-first review against one direct DeepSeek V4.1 Flash request
 * on the identical bounded, redacted prompt. It runs only after enforcement
 * and only once this run has recorded the invoice's review receipt, so a
 * retry, test or replay run, wrong environment, deleted account or failed
 * receipt never pays for it. Nothing here changes a label, threshold,
 * enrollment, decision, notice or the incumbent's model flow, and every
 * failure becomes a closed status: it never throws or retries the task.
 */

/** Bounds the one candidate request. */
export const NEW_PAYER_SHADOW_TIMEOUT_MS = 60_000;
/** Run time kept after the candidate for recording and task shutdown. */
export const NEW_PAYER_SHADOW_RESERVE_MS = 30_000;
const FLAG_TIMEOUT_MS = 5_000;
const RECORD_TIMEOUT_MS = 10_000;

/** Closed comparison stored once on the invoice's review receipt. */
export type NewPayerShadowComparison = {
  version: string;
  incumbentRoute: NewPayerShadowIncumbentRoute;
  /** The incumbent status and verdict are the receipt's own. */
  incumbentDisposition: NewPayerShadowComparisonDisposition;
  /** What both reviews read: the same excerpt and prompt framing. */
  excerptCoverage: NewPayerReviewCoverageLabel;
  candidateStatus: NewPayerShadowCandidateStatus;
  /** `insufficient_evidence` when the candidate labeled nothing. */
  candidateVerdict: NewPayerReviewVerdict;
  candidateDisposition: NewPayerShadowComparisonDisposition;
  candidateCost:
    | { status: "not_called" }
    | { status: "unknown" }
    | { status: "reported"; usd: number };
  reason?: NewPayerShadowComparisonReason;
};

export type NewPayerShadowComparisonStatus =
  | "receipt_not_recorded"
  | "disabled"
  | "flag_unavailable"
  | "time_budget"
  | "recorded"
  | "existing"
  | "ineligible"
  | "record_unavailable"
  | "error";

type IncumbentObservation = {
  calls: number;
  prompt?: string;
  route: NewPayerShadowIncumbentRoute;
};

/**
 * Pass-through for the incumbent classifier that remembers the prompt it
 * sent and the model whose attempt produced its answer. It never changes
 * what the incumbent sends, receives or throws.
 */
export function observeNewPayerReviewClassifier(
  classify: ClassifyNewPayerPrompt,
) {
  let ergoFailure: NewPayerModelFailure | undefined;
  let deepseekFailure: NewPayerModelFailure | undefined;
  const seen: IncumbentObservation = { calls: 0, route: "unavailable" };
  return {
    classify: async (prompt: string) => {
      seen.calls += 1;
      seen.prompt = prompt;
      seen.route = "unavailable";
      ergoFailure = undefined;
      deepseekFailure = undefined;
      const completion = await classify(prompt);
      ergoFailure = completion.primaryFailure;
      if ("failure" in completion) {
        if (completion.route === "deepseek")
          deepseekFailure = completion.failure;
        if (completion.route === "ergo") ergoFailure = completion.failure;
      }
      seen.route = completion.route ?? "unavailable";
      return completion;
    },
    observed: (): IncumbentObservation => ({ ...seen }),
    // Never spread the observation into analytics. It includes the prompt.
    failureLabels: () => ({
      ...(ergoFailure ? { review_ergo_failure: ergoFailure } : {}),
      ...(deepseekFailure ? { review_deepseek_failure: deepseekFailure } : {}),
    }),
  };
}

const dispositionOf = (
  result: NewPayerReviewResult,
): NewPayerShadowComparisonDisposition =>
  result.status === "labeled" ? result.shadowDisposition : "none";

const validCharge = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

/**
 * Compare the incumbent review with at most one candidate request on the
 * incumbent's own prompt. Sends nothing when the incumbent sent nothing,
 * already used DeepSeek, has an unknown route, used another prompt, or too
 * little time remains.
 */
export async function compareNewPayerShadowReview(args: {
  messages: ReviewMessage[];
  readLimitReached: boolean;
  incumbent: { result: NewPayerReviewResult; observed: IncumbentObservation };
  remainingMs: number;
  createClassifier: (abortSignal: AbortSignal) => ClassifyNewPayerPrompt;
  timeoutMs?: number;
}): Promise<NewPayerShadowComparison> {
  const timeoutMs = args.timeoutMs ?? NEW_PAYER_SHADOW_TIMEOUT_MS;
  const framed = buildNewPayerReviewPrompt(args.messages);
  const { result, observed } = args.incumbent;
  const base = {
    version: NEW_PAYER_SHADOW_COMPARISON_VERSION,
    incumbentRoute: observed.route,
    incumbentDisposition: dispositionOf(result),
    excerptCoverage: newPayerReviewCoverageLabel({
      messagesAvailable: args.messages.length,
      messagesReviewed: framed.messagesIncluded,
      readLimitReached: args.readLimitReached,
      promptBudgetReached: framed.budgetReached,
    }),
  };
  const skipped = (
    reason: NewPayerShadowComparisonReason,
  ): NewPayerShadowComparison => ({
    ...base,
    candidateStatus: "skipped",
    candidateVerdict: "insufficient_evidence",
    candidateDisposition: "none",
    candidateCost: { status: "not_called" },
    reason,
  });

  if (result.status === "no_messages" || result.status === "redaction_failed")
    return skipped(result.status);
  if (observed.calls !== 1 || observed.route === "unavailable")
    return skipped("incumbent_route_unavailable");
  if (observed.route === "deepseek") return skipped("same_route");
  if (observed.prompt !== framed.prompt) return skipped("excerpt_mismatch");
  if (args.remainingMs < timeoutMs + NEW_PAYER_SHADOW_RESERVE_MS)
    return skipped("time_budget");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // Resolves when the budget ends, even if the provider ignores the abort.
  const aborted = new Promise<NewPayerModelCompletion>((resolve) =>
    controller.signal.addEventListener(
      "abort",
      () => resolve({ failure: "provider_error" }),
      { once: true },
    ),
  );
  let sent = false;
  let charge: number | undefined;
  let review;
  try {
    const candidate = args.createClassifier(controller.signal);
    review = await reviewNewPayer({
      messages: args.messages,
      readLimitReached: args.readLimitReached,
      classify: async (prompt) => {
        // One request at most, and only with the incumbent's exact prompt.
        if (sent || prompt !== observed.prompt)
          throw new Error("Shadow prompt rejected");
        sent = true;
        const completion = await Promise.race([candidate(prompt), aborted]);
        charge = validCharge(completion.providerReportedUsd);
        return completion;
      },
    });
  } finally {
    clearTimeout(timer);
  }
  if (!sent) return skipped("excerpt_mismatch");

  const status = review.result.status;
  const candidateStatus: NewPayerShadowCandidateStatus =
    status === "labeled" || status === "content_filter"
      ? status
      : "unavailable";
  return {
    ...base,
    candidateStatus,
    candidateVerdict:
      review.result.status === "labeled"
        ? review.result.verdict
        : "insufficient_evidence",
    candidateDisposition: dispositionOf(review.result),
    candidateCost:
      charge !== undefined
        ? { status: "reported", usd: charge }
        : { status: "unknown" },
    ...(candidateStatus !== "labeled" && controller.signal.aborted
      ? { reason: "timeout" as const }
      : {}),
  };
}

async function within<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The side path the scheduled worker runs after recording the review
 * receipt. Only a receipt this run recorded, and an explicit `true` flag
 * decision, lead to a comparison; an unavailable decision is off. Returns a
 * closed status and never throws.
 */
export async function runNewPayerShadowComparison(args: {
  receipt: NewPayerReviewReceiptStatus;
  isEnabled: () => Promise<boolean | null>;
  /** When the task's run time ends. */
  deadlineAt: number;
  now?: () => number;
  compare: (remainingMs: number) => Promise<NewPayerShadowComparison>;
  record: (
    comparison: NewPayerShadowComparison,
  ) => Promise<{ status: "recorded" | "existing" | "ineligible" }>;
}): Promise<NewPayerShadowComparisonStatus> {
  if (args.receipt !== "recorded") return "receipt_not_recorded";
  const now = args.now ?? Date.now;
  try {
    if (args.deadlineAt - now() < FLAG_TIMEOUT_MS + RECORD_TIMEOUT_MS + 1_000)
      return "time_budget";
    const enabled = await within(
      args.isEnabled().catch(() => null),
      FLAG_TIMEOUT_MS,
    );
    if (enabled === undefined || enabled === null) return "flag_unavailable";
    if (enabled !== true) return "disabled";
    const comparison = await args.compare(args.deadlineAt - now());
    const recorded = await within(
      args.record(comparison).catch(() => undefined),
      RECORD_TIMEOUT_MS,
    );
    return recorded?.status ?? "record_unavailable";
  } catch {
    return "error";
  }
}
