import { v } from "convex/values";
import { internalMutation, mutation } from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import {
  newPayerReviewStatusValidator,
  newPayerReviewVerdictValidator,
  newPayerReviewCoverageValidator,
} from "./lib/newPayerEnforcementValidators";
import { isNewPayerIdentifier } from "../lib/abuse/new-payer-enforcement-policy";
import {
  NEW_PAYER_ABUSE_CATEGORIES,
  newPayerReviewFactsFrom,
} from "../lib/abuse/new-payer-review-facts";
import { NEW_PAYER_SCORE_DELAY_MS } from "../lib/abuse/new-payer-risk";

/** Receipts are kept this long, then removed by the daily purge. */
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
    return { status: "recorded" as const };
  },
});

/** Delete receipts reviewed before the cutoff, oldest first. */
export const purgeExpired = internalMutation({
  args: { cutoffTimeMs: v.number(), limit: v.number() },
  returns: v.object({ deletedCount: v.number() }),
  handler: async (ctx, args) => {
    const expired = await ctx.db
      .query("new_payer_reviews")
      .withIndex("by_reviewed_at", (q) =>
        q.lt("reviewed_at", args.cutoffTimeMs),
      )
      .take(Math.max(1, Math.min(args.limit, 500)));
    for (const row of expired) await ctx.db.delete(row._id);
    return { deletedCount: expired.length };
  },
});
