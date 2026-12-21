import { v, type Infer } from "convex/values";
import { evidenceDeadline } from "./lib/newPayerEvidence";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, mutation } from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import { evidenceHoldLookup } from "./lib/evidenceHolds";
import {
  newPayerReviewStatusValidator,
  newPayerReviewVerdictValidator,
  newPayerReviewCoverageValidator,
  newPayerShadowComparisonInputValidator,
  newPayerReviewExplanationInputValidator,
} from "./lib/newPayerEnforcementValidators";
import {
  isNewPayerIdentifier,
  NEW_PAYER_ENFORCEMENT_CATEGORIES,
} from "../lib/abuse/new-payer-enforcement-policy";
import {
  NEW_PAYER_ABUSE_CATEGORIES,
  newPayerReviewFactsFrom,
  needsPersonalDataExplanation,
} from "../lib/abuse/new-payer-review-facts";
import { NEW_PAYER_SCORE_DELAY_MS } from "../lib/abuse/new-payer-risk";
import {
  isUnansweredNewPayerReview,
  namesNewPayerShadowCategory,
} from "../lib/abuse/new-payer-shadow-comparison-labels";

/**
 * Receipts are kept this long, then removed by the daily purge, unless an
 * evidence hold keeps them longer (see lib/evidenceHolds.ts).
 */
export const NEW_PAYER_REVIEW_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
/** A scheduled review runs a day after payment; later than this is not one. */
const MAX_REVIEW_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const REVIEW_VERSION = /^new-payer-review-v[0-9]{1,4}$/;
const MAX_COUNT = 1_000_000;

const count = (value: number) =>
  Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT;

/**
 * Record one private receipt for a scheduled new-payer review, at most once
 * per invoice. Only the scheduled worker calls this, with the service key;
 * the report key cannot. Anything that is not a well-formed, current
 * scheduled review of a live account writes nothing: malformed or synthetic
 * identifiers, a time outside the scheduled window, an account being
 * deleted, or an enrollment for this invoice bound to another account,
 * payment time or run. Unknown fact keys are dropped and a specific fraud
 * objective is kept only beside a matching flagged label. Receipts never
 * feed enforcement.
 */
export const record = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    stripeInvoiceId: v.string(),
    paidAt: v.number(),
    runId: v.string(),
    version: v.string(),
    status: newPayerReviewStatusValidator,
    verdict: newPayerReviewVerdictValidator,
    categories: v.array(v.string()),
    coverage: newPayerReviewCoverageValidator,
    requests: v.optional(v.array(v.string())),
    authorization: v.optional(v.array(v.string())),
    observedUsage: v.optional(
      v.object({
        askRecords: v.number(),
        agentRecords: v.number(),
        unknownRecords: v.number(),
        distinctChats: v.number(),
        truncated: v.boolean(),
      }),
    ),
  },
  returns: v.object({
    status: v.union(
      v.literal("recorded"),
      v.literal("existing"),
      v.literal("ineligible"),
    ),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const now = Date.now();
    const ineligible = { status: "ineligible" as const };
    if (
      !isNewPayerIdentifier("user", args.userId) ||
      !isNewPayerIdentifier("invoice", args.stripeInvoiceId) ||
      !isNewPayerIdentifier("run", args.runId) ||
      !REVIEW_VERSION.test(args.version) ||
      !Number.isSafeInteger(args.paidAt) ||
      now < args.paidAt + NEW_PAYER_SCORE_DELAY_MS - CLOCK_SKEW_MS ||
      now > args.paidAt + MAX_REVIEW_DELAY_MS
    )
      return ineligible;
    const existing = await ctx.db
      .query("new_payer_reviews")
      .withIndex("by_invoice", (q) =>
        q.eq("stripe_invoice_id", args.stripeInvoiceId),
      )
      .first();
    if (existing) return { status: "existing" as const };
    if (await isUserDeletionFenced(ctx.db, args.userId)) return ineligible;
    // An enrolled invoice already names its account, payment and run.
    const enrollment = await ctx.db
      .query("new_payer_enforcements")
      .withIndex("by_invoice", (q) =>
        q.eq("stripe_invoice_id", args.stripeInvoiceId),
      )
      .first();
    if (
      enrollment &&
      (enrollment.user_id !== args.userId ||
        enrollment.paid_at !== args.paidAt ||
        (enrollment.evidence_window &&
          enrollment.evidence_window.run_id !== args.runId) ||
        (enrollment.trigger_run_id !== undefined &&
          enrollment.trigger_run_id !== args.runId))
    )
      return ineligible;

    const labeled = args.status === "labeled";
    const flagged =
      labeled && (args.verdict === "abuse" || args.verdict === "suspicious");
    const categories = flagged
      ? NEW_PAYER_ABUSE_CATEGORIES.filter((category) =>
          args.categories.includes(category),
        )
      : [];
    const verdict = labeled ? args.verdict : ("insufficient_evidence" as const);
    const facts = labeled
      ? newPayerReviewFactsFrom(args.requests ?? [], args.authorization ?? [], {
          verdict,
          categories,
        })
      : null;
    const usage = args.observedUsage;
    await ctx.db.insert("new_payer_reviews", {
      user_id: args.userId,
      stripe_invoice_id: args.stripeInvoiceId,
      paid_at: args.paidAt,
      reviewed_at: now,
      trigger_run_id: args.runId,
      version: args.version,
      status: args.status,
      verdict,
      categories,
      coverage: labeled ? args.coverage : "none",
      ...(facts
        ? { requests: facts.requests, authorization: facts.authorization }
        : {}),
      ...(usage &&
      count(usage.askRecords) &&
      count(usage.agentRecords) &&
      count(usage.unknownRecords) &&
      count(usage.distinctChats)
        ? {
            observed_usage: {
              ask_records: usage.askRecords,
              agent_records: usage.agentRecords,
              unknown_records: usage.unknownRecords,
              distinct_chats: usage.distinctChats,
              truncated: usage.truncated,
            },
          }
        : {}),
    });
    // Replace provisional protection with the ordinary flagged receipt
    // atomically. Unknown outcomes get only the original short timeout.
    if (
      enrollment?.evidence_window?.run_id === args.runId &&
      (flagged || verdict === "legitimate")
    ) {
      const startedAt = enrollment.evidence_window.started_at;
      await ctx.db.patch(enrollment._id, { evidence_window: undefined });
      await ctx.scheduler.runAfter(
        0,
        internal.evidenceHolds.settleReviewCopies,
        {
          userId: args.userId,
          startedAt,
          deadline: evidenceDeadline(args.paidAt),
          target: enrollment.target,
        },
      );
    }
    return { status: "recorded" as const };
  },
});

const COMPARISON_VERSION = /^new-payer-shadow-comparison-v[0-9]{1,4}$/;
/** The comparison follows the receipt in the same five-minute run. */
const MAX_COMPARISON_DELAY_MS = 15 * 60 * 1000;
/** One bounded classification; a larger reported charge is not trusted. */
const MAX_COMPARISON_CHARGE_USD = 10;

type ShadowComparisonInput = Infer<
  typeof newPayerShadowComparisonInputValidator
>;

/**
 * The comparison exactly as stored, or null when its closed fields
 * contradict each other or the receipt: a candidate sent only beside an
 * Ergo-routed incumbent that sent a prompt, labels only on a labeled
 * review, a charge only for a sent request, and a reason for every skip.
 */
function coherentShadowComparison(
  receipt: Doc<"new_payer_reviews">,
  input: ShadowComparisonInput,
  comparedAt: number,
) {
  const skipped = input.candidateStatus === "skipped";
  const candidateLabeled = input.candidateStatus === "labeled";
  const incumbentSent =
    receipt.status !== "no_messages" && receipt.status !== "redaction_failed";
  const reason = input.reason;
  if (
    !COMPARISON_VERSION.test(input.version) ||
    (receipt.status === "labeled") !==
      (input.incumbentDisposition !== "none") ||
    (receipt.status === "labeled" &&
      input.excerptCoverage !== receipt.coverage) ||
    (input.excerptCoverage !== "complete" &&
      (input.incumbentDisposition === "would_flag" ||
        input.candidateDisposition === "would_flag")) ||
    candidateLabeled !== (input.candidateDisposition !== "none") ||
    (!candidateLabeled && input.candidateVerdict !== "insufficient_evidence") ||
    skipped !== (input.candidateCost.status === "not_called") ||
    (skipped && (reason === undefined || reason === "timeout")) ||
    (!skipped && reason !== undefined && reason !== "timeout") ||
    (!skipped && (!incumbentSent || input.incumbentRoute !== "ergo")) ||
    (candidateLabeled && reason !== undefined) ||
    (!incumbentSent && reason !== receipt.status) ||
    ((reason === "no_messages" || reason === "redaction_failed") &&
      reason !== receipt.status) ||
    (reason === "same_route" && input.incumbentRoute !== "deepseek")
  )
    return null;
  const cost = input.candidateCost;
  return {
    version: input.version,
    incumbentRoute: input.incumbentRoute,
    incumbentDisposition: input.incumbentDisposition,
    excerptCoverage: input.excerptCoverage,
    candidateStatus: input.candidateStatus,
    candidateVerdict: input.candidateVerdict,
    candidateDisposition: input.candidateDisposition,
    candidateCost:
      cost.status !== "reported"
        ? { status: cost.status }
        : Number.isFinite(cost.usd) &&
            cost.usd >= 0 &&
            cost.usd <= MAX_COMPARISON_CHARGE_USD
          ? { status: "reported" as const, usd: cost.usd }
          : { status: "unknown" as const },
    ...(reason !== undefined ? { reason } : {}),
    comparedAt,
  };
}

/**
 * Append the paired shadow comparison to one review receipt, at most once.
 * Only the scheduled worker calls this, with the service key, right after
 * its own run recorded that receipt: the receipt must exist for this
 * invoice, account, payment time and run, be recent, and belong to an
 * account not being deleted. Closed fields only; it shares the receipt's
 * deletion and retention and never feeds scoring or enforcement.
 */
export const recordShadowComparison = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    stripeInvoiceId: v.string(),
    paidAt: v.number(),
    runId: v.string(),
    comparison: newPayerShadowComparisonInputValidator,
  },
  returns: v.object({
    status: v.union(
      v.literal("recorded"),
      v.literal("existing"),
      v.literal("ineligible"),
    ),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const now = Date.now();
    const ineligible = { status: "ineligible" as const };
    if (
      !isNewPayerIdentifier("user", args.userId) ||
      !isNewPayerIdentifier("invoice", args.stripeInvoiceId) ||
      !isNewPayerIdentifier("run", args.runId)
    )
      return ineligible;
    const receipt = await ctx.db
      .query("new_payer_reviews")
      .withIndex("by_invoice", (q) =>
        q.eq("stripe_invoice_id", args.stripeInvoiceId),
      )
      .first();
    if (
      !receipt ||
      receipt.user_id !== args.userId ||
      receipt.paid_at !== args.paidAt ||
      receipt.trigger_run_id !== args.runId
    )
      return ineligible;
    if (receipt.shadow_comparison) return { status: "existing" as const };
    if (
      now < receipt.reviewed_at - CLOCK_SKEW_MS ||
      now > receipt.reviewed_at + MAX_COMPARISON_DELAY_MS ||
      (await isUserDeletionFenced(ctx.db, args.userId))
    )
      return ineligible;
    const comparison = coherentShadowComparison(receipt, args.comparison, now);
    if (!comparison) return ineligible;
    await ctx.db.patch(receipt._id, { shadow_comparison: comparison });
    return { status: "recorded" as const };
  },
});

const EXPLANATION_VERSION = /^new-payer-review-explain-v[0-9]{1,4}$/;
/** Queued right after the receipt; allow for a backed-up queue. */
const MAX_EXPLANATION_DELAY_MS = 24 * 60 * 60 * 1000;
/** One bounded explanation; a larger reported charge is not trusted. */
const MAX_EXPLANATION_CHARGE_USD = 10;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/**
 * Exact base64 lengths of a 2048-bit RSA-wrapped key, a 12-byte nonce and a
 * 16-byte tag, and a ciphertext bound far above the explanation's capped
 * findings and prose.
 */
const SEALED_LENGTHS = { wrappedKey: 344, iv: 16, tag: 24 } as const;
const MAX_SEALED_CIPHERTEXT_CHARS = 64 * 1024;

type ExplanationInput = Infer<typeof newPayerReviewExplanationInputValidator>;

const wellFormedSealedReport = (report: ExplanationInput["report"]) =>
  !!report &&
  (Object.keys(SEALED_LENGTHS) as Array<keyof typeof SEALED_LENGTHS>).every(
    (field) =>
      report[field].length === SEALED_LENGTHS[field] &&
      BASE64.test(report[field]),
  ) &&
  report.ciphertext.length > 0 &&
  report.ciphertext.length <= MAX_SEALED_CIPHERTEXT_CHARS &&
  BASE64.test(report.ciphertext);

/**
 * Attach the automatic sealed explanation to one review receipt, at most
 * once. Only the explanation task calls this, with the service key, for the
 * receipt its scheduled run recorded: the receipt must exist for this
 * invoice, account, payment time and run, be recent, and belong to an
 * account not being deleted. It must also be labeled abuse or suspicious in
 * a shadow category, carry a pair whose candidate named one, have a grounded
 * personal-data scope concern, or record that no model answered. Only the
 * operator key opens the sealed report. It shares the receipt's deletion
 * and retention and never feeds enforcement.
 */
export const recordExplanation = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    stripeInvoiceId: v.string(),
    paidAt: v.number(),
    runId: v.string(),
    explanation: newPayerReviewExplanationInputValidator,
  },
  returns: v.object({
    status: v.union(
      v.literal("recorded"),
      v.literal("existing"),
      v.literal("ineligible"),
    ),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const now = Date.now();
    const ineligible = { status: "ineligible" as const };
    const input = args.explanation;
    if (
      !isNewPayerIdentifier("user", args.userId) ||
      !isNewPayerIdentifier("invoice", args.stripeInvoiceId) ||
      !isNewPayerIdentifier("run", args.runId) ||
      !EXPLANATION_VERSION.test(input.version) ||
      (input.status === "sealed") !== (input.report !== undefined) ||
      (input.report !== undefined && !wellFormedSealedReport(input.report))
    )
      return ineligible;
    const receipt = await ctx.db
      .query("new_payer_reviews")
      .withIndex("by_invoice", (q) =>
        q.eq("stripe_invoice_id", args.stripeInvoiceId),
      )
      .first();
    if (
      !receipt ||
      receipt.user_id !== args.userId ||
      receipt.paid_at !== args.paidAt ||
      receipt.trigger_run_id !== args.runId
    )
      return ineligible;
    if (receipt.explanation) return { status: "existing" as const };
    const flagged =
      receipt.status === "labeled" &&
      (receipt.verdict === "abuse" || receipt.verdict === "suspicious") &&
      receipt.categories.some((category) =>
        (NEW_PAYER_ENFORCEMENT_CATEGORIES as readonly string[]).includes(
          category,
        ),
      );
    // The same cases the worker queues; see wantsNewPayerAutoExplanation.
    const pairFlagged =
      receipt.status === "labeled" &&
      namesNewPayerShadowCategory(
        receipt.shadow_comparison?.candidateDisposition,
      );
    const scopeReview =
      receipt.status === "labeled" &&
      needsPersonalDataExplanation(receipt.requests);
    if (
      !(
        flagged ||
        pairFlagged ||
        scopeReview ||
        isUnansweredNewPayerReview(receipt.status)
      ) ||
      now < receipt.reviewed_at - CLOCK_SKEW_MS ||
      now > receipt.reviewed_at + MAX_EXPLANATION_DELAY_MS ||
      (await isUserDeletionFenced(ctx.db, args.userId))
    )
      return ineligible;
    const usd = input.providerReportedUsd;
    await ctx.db.patch(receipt._id, {
      explanation: {
        version: input.version,
        status: input.status,
        coverage: input.coverage,
        ...(input.report ? { report: input.report } : {}),
        cost:
          usd !== undefined &&
          Number.isFinite(usd) &&
          usd >= 0 &&
          usd <= MAX_EXPLANATION_CHARGE_USD
            ? { status: "reported" as const, usd }
            : { status: "unknown" as const },
        explainedAt: now,
      },
    });
    return { status: "recorded" as const };
  },
});

/**
 * Delete receipts reviewed before the cutoff, oldest first, except those of
 * accounts under an evidence hold. Held receipts stay in the index range, so a
 * full batch returns `resumeAfter` for the next batch to start past them.
 */
export const purgeExpired = internalMutation({
  args: {
    cutoffTimeMs: v.number(),
    limit: v.number(),
    after: v.optional(v.number()),
  },
  returns: v.object({
    deletedCount: v.number(),
    resumeAfter: v.union(v.number(), v.null()),
  }),
  handler: async (ctx, args) => {
    const limit = Math.max(1, Math.min(args.limit, 500));
    const after = args.after;
    const expired = await ctx.db
      .query("new_payer_reviews")
      .withIndex("by_reviewed_at", (q) =>
        after === undefined
          ? q.lt("reviewed_at", args.cutoffTimeMs)
          : q.gt("reviewed_at", after).lt("reviewed_at", args.cutoffTimeMs),
      )
      .take(limit);
    const held = evidenceHoldLookup(ctx.db);
    let deletedCount = 0;
    for (const row of expired) {
      if (await held(row.user_id)) continue;
      await ctx.db.delete(row._id);
      deletedCount++;
    }
    return {
      deletedCount,
      resumeAfter:
        expired.length === limit
          ? expired[expired.length - 1].reviewed_at
          : null,
    };
  },
});
