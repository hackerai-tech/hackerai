import { v } from "convex/values";
import {
  internalMutation,
  mutation,
  query,
  type MutationCtx,
} from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import { evidenceHoldLookup } from "./lib/evidenceHolds";
import { readReviewMessageExcerpt } from "./lib/reviewMessageExcerpt";
import {
  paymentRiskShadowOutcomeInputValidator,
  paymentRiskShadowSourceValidator,
} from "./lib/paymentRiskShadowValidators";
import { isNewPayerIdentifier } from "../lib/abuse/new-payer-enforcement-policy";
import {
  NEW_PAYER_ABUSE_CATEGORIES,
  newPayerReviewFactsFrom,
} from "../lib/abuse/new-payer-review-facts";
import {
  adjacentChicagoDays,
  AUTO_RELOAD_SHADOW_MAX_CENTS,
  AUTO_RELOAD_SHADOW_MIN_CENTS,
  autoReloadShadowTriggerAt,
  chicagoDay,
  chicagoDayStartMs,
  isChicagoDayKey,
  PAYMENT_RISK_SHADOW_READ_WINDOW_MS,
  PAYMENT_RISK_SHADOW_RULE_VERSION,
} from "../lib/billing/payment-risk-shadow-rule";

/**
 * Shadow payment-risk rule storage; see lib/billing/payment-risk-shadow-rule.ts.
 * The Stripe webhook (or an operator's explicit cohort) records each verified
 * qualifying invoice here; the fifth distinct invoice of a customer's Chicago
 * day opens at most one review, which the review worker claims, reads up to
 * the trigger time and records as closed labels. Nothing here feeds
 * enforcement, billing or notices.
 */

/** Payment rows only need to outlive late deliveries and adjacent days. */
export const PAYMENT_RISK_SHADOW_PAYMENT_RETENTION_MS =
  30 * 24 * 60 * 60 * 1000;
/** Review rows are kept like new-payer receipts, unless an evidence hold applies. */
export const PAYMENT_RISK_SHADOW_REVIEW_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
/** Stripe retries a webhook for up to three days; reconciliation can be later. */
const MAX_LIVE_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
/** A customer's day never legitimately holds more auto-reloads than this. */
const MAX_DAY_PAYMENTS = 200;
const REVIEW_VERSION = /^new-payer-review-v[0-9]{1,4}$/;
const ORGANIZATION = /^org_[A-Za-z0-9]{1,64}$/;
const MAX_COUNT = 1_000_000;
/** One bounded classification; a larger reported charge is not trusted. */
const MAX_REVIEW_CHARGE_USD = 10;
/** Same per-message clip as the scheduled new-payer review. */
const REVIEW_MESSAGE_CHARS = 4_000;
const MAX_SUMMARY_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const MAX_SUMMARY_ROWS = 5_000;

const count = (value: number) =>
  Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT;

const reviewForDay = (ctx: MutationCtx, customerId: string, day: string) =>
  ctx.db
    .query("payment_risk_shadow_reviews")
    .withIndex("by_customer_day", (q) =>
      q.eq("stripe_customer_id", customerId).eq("chicago_day", day),
    )
    .first();

// A dispatch reservation is the last durable fact before a potentially billed
// call. Even if its acknowledgement is lost, never pay again on either day.
async function adjacentModelReserved(
  ctx: MutationCtx,
  customer: string,
  day: string,
) {
  for (const adjacent of adjacentChicagoDays(day)) {
    const review = await reviewForDay(ctx, customer, adjacent);
    if (review?.model_reserved_at !== undefined) return true;
  }
  return false;
}

const reviewResult = v.union(
  v.literal("none"),
  v.literal("due"),
  v.literal("suppressed_adjacent"),
  v.literal("existing"),
  v.literal("ineligible"),
);

/**
 * Record one verified qualifying invoice, at most once per invoice, and open
 * the customer's review for its Chicago day when this makes the fifth
 * distinct invoice. Only the service key may call it, after the caller
 * verified the invoice, its PaymentIntent and its single-member personal
 * owner against Stripe and WorkOS. Convex serializes concurrent deliveries,
 * so the review opens once per customer and day. A day next to one that
 * already reserved model dispatch is recorded as suppressed without a model call.
 * `review: "due"` while the review still waits for its worker, so a
 * redelivery can queue it again under the same idempotency key.
 */
export const recordPayment = mutation({
  args: {
    serviceKey: v.string(),
    source: paymentRiskShadowSourceValidator,
    /** Cohort only: invoices paid at or after this instant are ignored. */
    cutoff: v.optional(v.number()),
    userId: v.string(),
    organizationId: v.string(),
    stripeCustomerId: v.string(),
    stripeInvoiceId: v.string(),
    paidAt: v.number(),
    amountCents: v.number(),
  },
  returns: v.object({
    payment: v.union(
      v.literal("recorded"),
      v.literal("existing"),
      v.literal("ineligible"),
    ),
    review: reviewResult,
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const now = Date.now();
    const ineligible = {
      payment: "ineligible" as const,
      review: "ineligible" as const,
    };
    const cutoff = args.cutoff;
    const timely =
      args.source === "live"
        ? cutoff === undefined &&
          args.paidAt >= now - MAX_LIVE_DELAY_MS &&
          args.paidAt <= now + CLOCK_SKEW_MS
        : cutoff !== undefined &&
          Number.isSafeInteger(cutoff) &&
          cutoff <= now + CLOCK_SKEW_MS &&
          args.paidAt < cutoff &&
          Number.isSafeInteger(args.paidAt) &&
          args.paidAt > 0 &&
          args.paidAt <= now + CLOCK_SKEW_MS &&
          chicagoDayStartMs(chicagoDay(args.paidAt)) >
            now - PAYMENT_RISK_SHADOW_REVIEW_RETENTION_MS + CLOCK_SKEW_MS;
    if (
      !isNewPayerIdentifier("user", args.userId) ||
      !isNewPayerIdentifier("customer", args.stripeCustomerId) ||
      !isNewPayerIdentifier("invoice", args.stripeInvoiceId) ||
      !ORGANIZATION.test(args.organizationId) ||
      !Number.isSafeInteger(args.paidAt) ||
      args.paidAt <= 0 ||
      !timely ||
      !Number.isSafeInteger(args.amountCents) ||
      args.amountCents < AUTO_RELOAD_SHADOW_MIN_CENTS ||
      args.amountCents > AUTO_RELOAD_SHADOW_MAX_CENTS
    )
      return ineligible;
    if (await isUserDeletionFenced(ctx.db, args.userId)) return ineligible;
    // A team pool marks a team organization; only personal reloads count.
    const teamPool = await ctx.db
      .query("team_extra_usage")
      .withIndex("by_org", (q) => q.eq("organization_id", args.organizationId))
      .first();
    if (teamPool) return ineligible;

    const day = chicagoDay(args.paidAt);
    const existing = await ctx.db
      .query("payment_risk_shadow_payments")
      .withIndex("by_invoice", (q) =>
        q.eq("stripe_invoice_id", args.stripeInvoiceId),
      )
      .first();
    if (
      existing &&
      (existing.user_id !== args.userId ||
        existing.stripe_customer_id !== args.stripeCustomerId ||
        existing.paid_at !== args.paidAt)
    )
      return ineligible;
    if (!existing)
      await ctx.db.insert("payment_risk_shadow_payments", {
        stripe_invoice_id: args.stripeInvoiceId,
        stripe_customer_id: args.stripeCustomerId,
        user_id: args.userId,
        paid_at: args.paidAt,
        chicago_day: day,
        amount_cents: args.amountCents,
        source: args.source,
        recorded_at: now,
      });
    const payment = existing ? ("existing" as const) : ("recorded" as const);

    // The paid-at index keeps the earliest invoices even on very busy days.
    const dayPayments = await ctx.db
      .query("payment_risk_shadow_payments")
      .withIndex("by_customer_day", (q) =>
        q
          .eq("stripe_customer_id", args.stripeCustomerId)
          .eq("chicago_day", day),
      )
      .take(MAX_DAY_PAYMENTS);
    // Every counted invoice must belong to this account, and a cohort counts
    // only what was paid before its cutoff.
    const counted = dayPayments.filter(
      (row) => cutoff === undefined || row.paid_at < cutoff,
    );
    if (counted.some((row) => row.user_id !== args.userId))
      return { payment, review: "ineligible" as const };
    const triggerAt = autoReloadShadowTriggerAt(
      counted.map((row) => row.paid_at),
    );
    if (triggerAt === null) return { payment, review: "none" as const };

    const review = await reviewForDay(ctx, args.stripeCustomerId, day);
    if (review) {
      if (
        (review.state === "running" || review.state === "pending") &&
        review.model_reserved_at === undefined &&
        triggerAt < review.trigger_at
      )
        await ctx.db.patch(review._id, { trigger_at: triggerAt });
      return {
        payment,
        review:
          review.state === "pending" ? ("due" as const) : ("existing" as const),
      };
    }

    const adjacentPaid = await adjacentModelReserved(
      ctx,
      args.stripeCustomerId,
      day,
    );
    await ctx.db.insert("payment_risk_shadow_reviews", {
      stripe_customer_id: args.stripeCustomerId,
      chicago_day: day,
      user_id: args.userId,
      rule_version: PAYMENT_RISK_SHADOW_RULE_VERSION,
      source: args.source,
      trigger_at: triggerAt,
      created_at: now,
      state: adjacentPaid ? "suppressed_adjacent" : "pending",
    });
    return {
      payment,
      review: adjacentPaid
        ? ("suppressed_adjacent" as const)
        : ("due" as const),
    };
  },
});

/**
 * Bind a review to one run. Its retries may recover a lost claim or excerpt
 * until model dispatch is reserved. No other run can take over the claim.
 */
export const claimReview = mutation({
  args: {
    serviceKey: v.string(),
    stripeCustomerId: v.string(),
    chicagoDay: v.string(),
    runId: v.string(),
  },
  returns: v.union(
    v.object({
      status: v.literal("claimed"),
      userId: v.string(),
      source: paymentRiskShadowSourceValidator,
    }),
    v.object({
      status: v.union(
        v.literal("not_pending"),
        v.literal("dispatch_unconfirmed"),
        v.literal("ineligible"),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (
      !isNewPayerIdentifier("customer", args.stripeCustomerId) ||
      !isChicagoDayKey(args.chicagoDay) ||
      !isNewPayerIdentifier("run", args.runId)
    )
      return { status: "ineligible" as const };
    const review = await reviewForDay(
      ctx,
      args.stripeCustomerId,
      args.chicagoDay,
    );
    if (
      !review ||
      (review.state !== "pending" &&
        !(review.state === "running" && review.trigger_run_id === args.runId))
    )
      return { status: "not_pending" as const };
    if (await isUserDeletionFenced(ctx.db, review.user_id))
      return { status: "ineligible" as const };
    if (review.model_reserved_at !== undefined)
      return { status: "dispatch_unconfirmed" as const };
    if (review.state === "pending")
      await ctx.db.patch(review._id, {
        state: "running",
        trigger_run_id: args.runId,
        claimed_at: Date.now(),
      });
    return {
      status: "claimed" as const,
      userId: review.user_id,
      source: review.source,
    };
  },
});

/**
 * The claimed review's message excerpt: the account's messages in the day
 * before the trigger time, newest kept when the read stops early. The window
 * comes from the stored review, so the worker cannot read past the trigger.
 */
export const reviewMessages = query({
  args: {
    serviceKey: v.string(),
    stripeCustomerId: v.string(),
    chicagoDay: v.string(),
    runId: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      triggerAt: v.number(),
      messages: v.array(
        v.object({
          role: v.union(v.literal("user"), v.literal("assistant")),
          text: v.string(),
        }),
      ),
      truncated: v.boolean(),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const review = await ctx.db
      .query("payment_risk_shadow_reviews")
      .withIndex("by_customer_day", (q) =>
        q
          .eq("stripe_customer_id", args.stripeCustomerId)
          .eq("chicago_day", args.chicagoDay),
      )
      .first();
    if (
      !review ||
      review.state !== "running" ||
      review.trigger_run_id !== args.runId ||
      (await isUserDeletionFenced(ctx.db, review.user_id))
    )
      return null;
    const excerpt = await readReviewMessageExcerpt(ctx, {
      userId: review.user_id,
      from: review.trigger_at - PAYMENT_RISK_SHADOW_READ_WINDOW_MS,
      to: review.trigger_at,
      keep: "newest",
      asOfCutoff: true,
      messageChars: REVIEW_MESSAGE_CHARS,
      totalChars: Number.POSITIVE_INFINITY,
    });
    return { ...excerpt, triggerAt: review.trigger_at };
  },
});

/** Commit the exact excerpt cutoff just before the classifier is invoked. */
export const reserveModel = mutation({
  args: {
    serviceKey: v.string(),
    stripeCustomerId: v.string(),
    chicagoDay: v.string(),
    runId: v.string(),
    triggerAt: v.number(),
  },
  returns: v.union(
    v.literal("reserved"),
    v.literal("cutoff_changed"),
    v.literal("ineligible"),
    v.literal("suppressed_adjacent"),
    v.literal("dispatch_unconfirmed"),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const review = await reviewForDay(
      ctx,
      args.stripeCustomerId,
      args.chicagoDay,
    );
    if (
      !review ||
      review.state !== "running" ||
      review.trigger_run_id !== args.runId ||
      (await isUserDeletionFenced(ctx.db, review.user_id))
    )
      return "ineligible" as const;
    if (review.model_reserved_at !== undefined)
      return "dispatch_unconfirmed" as const;
    if (review.trigger_at !== args.triggerAt) return "cutoff_changed" as const;
    if (
      await adjacentModelReserved(ctx, args.stripeCustomerId, args.chicagoDay)
    ) {
      await ctx.db.patch(review._id, { state: "suppressed_adjacent" });
      return "suppressed_adjacent" as const;
    }
    await ctx.db.patch(review._id, { model_reserved_at: Date.now() });
    return "reserved" as const;
  },
});

/**
 * Record the claimed review's closed outcome, once, for the run that
 * claimed it. Categories and request facts are kept only where the labels
 * allow them; counts and charges outside their bounds are not trusted.
 */
export const recordOutcome = mutation({
  args: {
    serviceKey: v.string(),
    stripeCustomerId: v.string(),
    chicagoDay: v.string(),
    runId: v.string(),
    triggerAt: v.number(),
    outcome: paymentRiskShadowOutcomeInputValidator,
  },
  returns: v.object({
    status: v.union(
      v.literal("recorded"),
      v.literal("ineligible"),
      v.literal("cutoff_changed"),
    ),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const ineligible = { status: "ineligible" as const };
    const input = args.outcome;
    if (
      !REVIEW_VERSION.test(input.version) ||
      !count(input.messagesAvailable) ||
      !count(input.messagesReviewed)
    )
      return ineligible;
    const review = await ctx.db
      .query("payment_risk_shadow_reviews")
      .withIndex("by_customer_day", (q) =>
        q
          .eq("stripe_customer_id", args.stripeCustomerId)
          .eq("chicago_day", args.chicagoDay),
      )
      .first();
    if (
      !review ||
      review.trigger_run_id !== args.runId ||
      (await isUserDeletionFenced(ctx.db, review.user_id))
    )
      return ineligible;
    if (review.state === "recorded") return { status: "recorded" as const };
    if (
      review.state !== "running" ||
      (input.cost.status !== "not_called") !==
        (review.model_reserved_at !== undefined)
    )
      return ineligible;
    if (review.trigger_at !== args.triggerAt)
      return { status: "cutoff_changed" as const };

    const labeled = input.status === "labeled";
    const flagged =
      labeled && (input.verdict === "abuse" || input.verdict === "suspicious");
    const categories = flagged
      ? NEW_PAYER_ABUSE_CATEGORIES.filter((category) =>
          input.categories.includes(category),
        )
      : [];
    const verdict = labeled
      ? input.verdict
      : ("insufficient_evidence" as const);
    const facts = labeled
      ? newPayerReviewFactsFrom(
          input.requests ?? [],
          input.authorization ?? [],
          {
            verdict,
            categories,
          },
        )
      : null;
    const cost = input.cost;
    await ctx.db.patch(review._id, {
      state: "recorded",
      outcome: {
        review_version: input.version,
        status: input.status,
        verdict,
        categories,
        coverage: labeled ? input.coverage : "none",
        ...(facts
          ? { requests: facts.requests, authorization: facts.authorization }
          : {}),
        ...(labeled && input.route ? { route: input.route } : {}),
        ...(labeled && input.shadowDisposition
          ? { shadow_disposition: input.shadowDisposition }
          : {}),
        messages_available: input.messagesAvailable,
        messages_reviewed: Math.min(
          input.messagesReviewed,
          input.messagesAvailable,
        ),
        read_truncated: input.readTruncated,
        cost:
          cost.status !== "reported"
            ? { status: cost.status }
            : Number.isFinite(cost.usd) &&
                cost.usd >= 0 &&
                cost.usd <= MAX_REVIEW_CHARGE_USD
              ? { status: "reported" as const, usd: cost.usd }
              : { status: "unknown" as const },
        recorded_at: Date.now(),
      },
    });
    return { status: "recorded" as const };
  },
});

const tally = (counts: Record<string, number>, key: string | undefined) => {
  if (key !== undefined) counts[key] = (counts[key] ?? 0) + 1;
};

/**
 * Closed coverage, outcome and cost counts for reviews opened in [from, to),
 * at most 31 days, for the operator reading the shadow results. Never
 * identifiers, labels per account or message content.
 */
export const summary = query({
  args: { serviceKey: v.string(), from: v.number(), to: v.number() },
  returns: v.object({
    paymentsRecorded: v.number(),
    reviews: v.number(),
    byState: v.record(v.string(), v.number()),
    bySource: v.record(v.string(), v.number()),
    byStatus: v.record(v.string(), v.number()),
    byVerdict: v.record(v.string(), v.number()),
    byCoverage: v.record(v.string(), v.number()),
    byShadowDisposition: v.record(v.string(), v.number()),
    reportedCostUsd: v.number(),
    costUnknown: v.number(),
    truncated: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (
      !Number.isSafeInteger(args.from) ||
      !Number.isSafeInteger(args.to) ||
      args.to <= args.from ||
      args.to - args.from > MAX_SUMMARY_WINDOW_MS
    )
      throw new Error("Window must be at most 31 days");
    const payments = await ctx.db
      .query("payment_risk_shadow_payments")
      .withIndex("by_recorded_at", (q) =>
        q.gte("recorded_at", args.from).lt("recorded_at", args.to),
      )
      .take(MAX_SUMMARY_ROWS + 1);
    const reviews = await ctx.db
      .query("payment_risk_shadow_reviews")
      .withIndex("by_created_at", (q) =>
        q.gte("created_at", args.from).lt("created_at", args.to),
      )
      .take(MAX_SUMMARY_ROWS + 1);
    const counted = reviews.slice(0, MAX_SUMMARY_ROWS);
    const result = {
      paymentsRecorded: Math.min(payments.length, MAX_SUMMARY_ROWS),
      reviews: counted.length,
      byState: {} as Record<string, number>,
      bySource: {} as Record<string, number>,
      byStatus: {} as Record<string, number>,
      byVerdict: {} as Record<string, number>,
      byCoverage: {} as Record<string, number>,
      byShadowDisposition: {} as Record<string, number>,
      reportedCostUsd: 0,
      costUnknown: 0,
      truncated:
        payments.length > MAX_SUMMARY_ROWS || reviews.length > MAX_SUMMARY_ROWS,
    };
    for (const review of counted) {
      tally(
        result.byState,
        review.state === "running" && review.model_reserved_at !== undefined
          ? "dispatch_unconfirmed"
          : review.state,
      );
      tally(result.bySource, review.source);
      const outcome = review.outcome;
      if (!outcome) continue;
      tally(result.byStatus, outcome.status);
      tally(result.byVerdict, outcome.verdict);
      tally(result.byCoverage, outcome.coverage);
      tally(result.byShadowDisposition, outcome.shadow_disposition);
      if (outcome.cost.status === "reported")
        result.reportedCostUsd += outcome.cost.usd;
      else if (outcome.cost.status === "unknown") result.costUnknown += 1;
    }
    return result;
  },
});

/** Delete payment rows recorded before the cutoff, oldest first. */
export const purgeExpiredPayments = internalMutation({
  args: { cutoffTimeMs: v.number(), limit: v.number() },
  returns: v.object({ deletedCount: v.number() }),
  handler: async (ctx, args) => {
    const expired = await ctx.db
      .query("payment_risk_shadow_payments")
      .withIndex("by_recorded_at", (q) =>
        q.lt("recorded_at", args.cutoffTimeMs),
      )
      .take(Math.max(1, Math.min(args.limit, 500)));
    for (const row of expired) await ctx.db.delete(row._id);
    return { deletedCount: expired.length };
  },
});

/**
 * Delete review rows opened before the cutoff, oldest first, except those of
 * accounts under an evidence hold. Held rows stay in the index range, so a
 * full batch returns `resumeAfter` for the next batch to start past them.
 */
export const purgeExpiredReviews = internalMutation({
  args: {
    cutoffTimeMs: v.number(),
    limit: v.number(),
    after: v.optional(v.string()),
  },
  returns: v.object({
    deletedCount: v.number(),
    resumeAfter: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    const limit = Math.max(1, Math.min(args.limit, 500));
    const {
      page: expired,
      isDone,
      continueCursor,
    } = await ctx.db
      .query("payment_risk_shadow_reviews")
      .withIndex("by_created_at", (q) => q.lt("created_at", args.cutoffTimeMs))
      .paginate({ cursor: args.after ?? null, numItems: limit });
    const held = evidenceHoldLookup(ctx.db);
    let deletedCount = 0;
    for (const row of expired) {
      if (await held(row.user_id)) continue;
      await ctx.db.delete(row._id);
      deletedCount++;
    }
    return {
      deletedCount,
      resumeAfter: isDone ? null : continueCursor,
    };
  },
});
