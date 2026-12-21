import { v } from "convex/values";
import { query } from "./lib/serviceFunctions";
import {
  newPayerAbuseCategoryValidator,
  newPayerEnforcementCategoryValidator,
  newPayerEnforcementHoldValidator,
  newPayerEnforcementRequestLabelValidator,
  newPayerEnforcementTargetValidator,
  newPayerRequestDetailValidator,
  newPayerReviewCoverageValidator,
  newPayerReviewRequestValidator,
  newPayerReviewStatusValidator,
  newPayerReviewVerdictValidator,
  newPayerReviewExplanationValidator,
  newPayerShadowComparisonValidator,
  newPayerStatedAuthorizationValidator,
} from "./lib/newPayerEnforcementValidators";
import { validateNewPayerReportKey } from "./lib/newPayerReportAuth";
import {
  NEW_PAYER_ENFORCEMENT_TARGETS,
  newPayerEnforcementSourceId,
  newPayerRequestDetailsFor,
  parseAdmissionPercent,
  parseNewPayerEnforcementTarget,
} from "../lib/abuse/new-payer-enforcement-policy";
import { evidenceHealthDay } from "./newPayerEnforcement";

/** A Chicago calendar day is at most 25 hours; one hour of slack. */
export const MAX_REPORT_WINDOW_MS = 26 * 60 * 60 * 1000;
export const MAX_REPORT_ROWS = 200;
export const MAX_REPORT_REVIEWS = 500;
/** A 26-hour window touches at most three UTC days, one row per target. */
export const MAX_EVIDENCE_HEALTH_ROWS =
  3 * NEW_PAYER_ENFORCEMENT_TARGETS.length;

const evidenceHealthRow = v.object({
  utcDay: v.string(),
  target: newPayerEnforcementTargetValidator,
  windowsExpired: v.number(),
  expiryNoOps: v.number(),
  settlementPages: v.number(),
  settlementNoOpPages: v.number(),
  copiesDeleted: v.number(),
  copiesPromoted: v.number(),
});

const reviewRow = v.object({
  userId: v.string(),
  stripeInvoiceId: v.string(),
  reviewedAt: v.number(),
  paidAt: v.number(),
  version: v.string(),
  verdict: newPayerReviewVerdictValidator,
  status: newPayerReviewStatusValidator,
  categories: v.array(newPayerAbuseCategoryValidator),
  coverage: newPayerReviewCoverageValidator,
  requests: v.union(v.array(newPayerReviewRequestValidator), v.null()),
  authorization: v.union(
    v.array(newPayerStatedAuthorizationValidator),
    v.null(),
  ),
  observedUsage: v.union(
    v.object({
      askRecords: v.number(),
      agentRecords: v.number(),
      unknownRecords: v.number(),
      distinctChats: v.number(),
      truncated: v.boolean(),
    }),
    v.null(),
  ),
  shadowComparison: v.optional(newPayerShadowComparisonValidator),
  explanation: v.optional(newPayerReviewExplanationValidator),
  execution: v.literal("unverified"),
});

const noticeStatus = v.union(
  v.literal("not_queued"),
  v.literal("pending"),
  v.literal("sending"),
  v.literal("sent"),
  v.literal("failed"),
  v.literal("uncertain"),
  v.literal("canceled"),
);

/** Source IDs of owner-approved manual bans. */
const MANUAL_BAN_SOURCE = "support:security-abuse:";
/** This policy's own restrictions, already reported as decisions. */
const NEW_PAYER_ENFORCEMENT_SOURCE = newPayerEnforcementSourceId("");

const supportBanRow = v.object({
  userId: v.string(),
  createdAt: v.number(),
  origin: v.union(v.literal("manual"), v.literal("other_support")),
  restriction: v.union(v.literal("active"), v.literal("resolved")),
  notice: noticeStatus,
  /** Whether the account has a scheduled review receipt still retained. */
  reviewed: v.boolean(),
});

/**
 * Decisions made in `[from, to)` and still-open confirmations reserved in
 * that window, with the live restriction and ban-email receipts. Identifiers,
 * closed labels, times and model-charge availability only; never customer or
 * model text. Callable only with the dedicated report key.
 *
 * `requestDetails` (closed keys, at most MAX_NEW_PAYER_REQUEST_DETAILS) says
 * what an applied suspension's user asked for; it is absent when none was
 * recorded, including for every decision made before details existed.
 * `execution` is always `unverified`: details describe requests, and nothing
 * here observes whether anything ran.
 *
 * With `includeReviews: true`, `reviews` also lists every scheduled review
 * receipt recorded in the window, whatever its label, with its own
 * `reviewsTruncated`. A review that labeled nothing reports
 * `insufficient_evidence` with its status, coverage `none` and null facts.
 * `requests` and `authorization` are closed keys grounded in the user's own
 * messages; `observedUsage` counts server-written usage records. Neither
 * shows that a request was carried out, so `execution` stays `unverified`.
 * `shadowComparison` appears only on receipts that recorded the paired
 * shadow comparison: closed labels, coverage and the candidate's reported
 * charge, beside the receipt's own incumbent status and verdict.
 * `explanation` appears only on flagged receipts that recorded the
 * automatic explanation: its closed status, coverage and charge, and the
 * report as ciphertext only the operator key opens.
 *
 * The flag also adds `supportBans`: support `security_abuse` restrictions
 * created in the window other than this policy's own, such as an owner's
 * manual ban, with `supportBansTruncated`. Identifiers, closed labels and
 * times only; never the operator's reason or source reference.
 * Without the flag the result is unchanged.
 *
 * With `includeEvidenceHealth: true`, `evidenceHealth` lists the evidence
 * window lifecycle counts for each UTC day the window touches, per target:
 * expiry attempts that ended a live window or found nothing to do, and
 * settlement pages, empty pages and copies deleted or kept for a hold. Days
 * run whole, so a row can include steps outside `[from, to)`. A day or
 * target with no recorded step has no row; that is unknown, not zero.
 */
export const daily = query({
  args: {
    serviceKey: v.string(),
    from: v.number(),
    to: v.number(),
    includeReviews: v.optional(v.boolean()),
    includeEvidenceHealth: v.optional(v.boolean()),
  },
  returns: v.object({
    from: v.number(),
    to: v.number(),
    truncated: v.boolean(),
    evidenceHealth: v.optional(v.array(evidenceHealthRow)),
    evidenceAdmissionPercent: v.optional(v.union(v.number(), v.null())),
    evidenceTarget: v.optional(
      v.union(newPayerEnforcementTargetValidator, v.null()),
    ),
    reviews: v.optional(v.array(reviewRow)),
    reviewsTruncated: v.optional(v.boolean()),
    supportBans: v.optional(v.array(supportBanRow)),
    supportBansTruncated: v.optional(v.boolean()),
    decisions: v.array(
      v.object({
        reference: v.string(),
        userId: v.string(),
        stripeInvoiceId: v.string(),
        target: newPayerEnforcementTargetValidator,
        decision: v.union(
          v.literal("qualified"),
          v.literal("held"),
          v.literal("applied"),
        ),
        heldReason: v.union(newPayerEnforcementHoldValidator, v.null()),
        scope: v.array(newPayerEnforcementCategoryValidator),
        description: v.union(
          newPayerEnforcementRequestLabelValidator,
          v.null(),
        ),
        requestDetails: v.optional(v.array(newPayerRequestDetailValidator)),
        execution: v.literal("unverified"),
        qualifiedAt: v.number(),
        decidedAt: v.union(v.number(), v.null()),
        restriction: v.union(
          v.literal("none"),
          v.literal("active"),
          v.literal("resolved"),
          v.literal("missing"),
        ),
        notice: v.union(v.literal("none"), noticeStatus),
        restoreNotice: v.union(v.literal("none"), noticeStatus),
        modelCost: v.union(
          v.object({ status: v.literal("not_called") }),
          v.object({ status: v.literal("unknown") }),
          v.object({ status: v.literal("reported"), usd: v.number() }),
        ),
      }),
    ),
  }),
  handler: async (ctx, args) => {
    validateNewPayerReportKey(args.serviceKey);
    const { from, to } = args;
    if (
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      from < 0 ||
      to <= from ||
      to - from > MAX_REPORT_WINDOW_MS
    )
      throw new Error(
        "Report window must be a half-open range of at most 26 hours",
      );
    const completed = await ctx.db
      .query("new_payer_enforcements")
      .withIndex("by_decided_at", (q) =>
        q.gte("decided_at", from).lt("decided_at", to),
      )
      .take(MAX_REPORT_ROWS + 1);
    const remaining = MAX_REPORT_ROWS + 1 - completed.length;
    const pending = remaining
      ? await ctx.db
          .query("new_payer_enforcements")
          .withIndex("by_state_qualified_at", (q) =>
            q
              .eq("state", "qualified")
              .gte("qualified_at", from)
              .lt("qualified_at", to),
          )
          .take(remaining)
      : [];
    const rows = [...completed, ...pending];

    const decisions = [];
    for (const row of rows.slice(0, MAX_REPORT_ROWS)) {
      if (
        row.qualified_at === undefined ||
        (row.state !== "qualified" &&
          row.state !== "held" &&
          row.state !== "applied")
      )
        continue;
      const reference = newPayerEnforcementSourceId(row.stripe_invoice_id);
      const suspension = row.suspension_id
        ? await ctx.db.get(row.suspension_id)
        : null;
      // Only the restriction this receipt created, on this account.
      const bound =
        suspension &&
        suspension.user_id === row.user_id &&
        suspension.source_id === reference
          ? suspension
          : null;
      const requestDetails =
        row.state === "applied" && row.category
          ? newPayerRequestDetailsFor(row.category, row.request_details ?? [])
          : [];
      decisions.push({
        reference,
        userId: row.user_id,
        stripeInvoiceId: row.stripe_invoice_id,
        target: row.target,
        decision: row.state,
        heldReason: row.state === "held" ? (row.held_reason ?? null) : null,
        scope:
          row.state === "applied" && row.category
            ? [row.category]
            : (row.nominated_categories ?? []),
        description: row.request_label ?? null,
        ...(requestDetails.length > 0 ? { requestDetails } : {}),
        execution: "unverified" as const,
        qualifiedAt: row.qualified_at,
        decidedAt: row.decided_at ?? null,
        restriction: !row.suspension_id
          ? ("none" as const)
          : bound
            ? bound.status
            : ("missing" as const),
        notice: bound
          ? (bound.notice_status ?? ("not_queued" as const))
          : ("none" as const),
        restoreNotice: bound?.restore_notice_status ?? ("none" as const),
        modelCost:
          row.model_cost_status === "reported" &&
          row.model_cost_usd !== undefined
            ? { status: "reported" as const, usd: row.model_cost_usd }
            : row.model_cost_status === "not_called"
              ? { status: "not_called" as const }
              : { status: "unknown" as const },
      });
    }
    const health =
      args.includeEvidenceHealth === true
        ? {
            evidenceHealth: (
              await ctx.db
                .query("new_payer_evidence_health")
                .withIndex("by_day_and_target", (q) =>
                  q
                    .gte("utc_day", evidenceHealthDay(from))
                    .lte("utc_day", evidenceHealthDay(to - 1)),
                )
                .take(MAX_EVIDENCE_HEALTH_ROWS)
            ).map((row) => ({
              utcDay: row.utc_day,
              target: row.target,
              windowsExpired: row.windows_expired,
              expiryNoOps: row.expiry_noops,
              settlementPages: row.settlement_pages,
              settlementNoOpPages: row.settlement_noop_pages,
              copiesDeleted: row.copies_deleted,
              copiesPromoted: row.copies_promoted,
            })),
            evidenceAdmissionPercent: parseAdmissionPercent(
              process.env.NEW_PAYER_EVIDENCE_PERCENT,
            ),
            evidenceTarget:
              parseNewPayerEnforcementTarget(
                process.env.NEW_PAYER_ENFORCEMENT_TARGET,
              ) ?? null,
          }
        : {};
    if (args.includeReviews !== true)
      return {
        from,
        to,
        truncated: rows.length > MAX_REPORT_ROWS,
        ...health,
        decisions,
      };
    const receipts = await ctx.db
      .query("new_payer_reviews")
      .withIndex("by_reviewed_at", (q) =>
        q.gte("reviewed_at", from).lt("reviewed_at", to),
      )
      .take(MAX_REPORT_REVIEWS + 1);
    const reviews = receipts.slice(0, MAX_REPORT_REVIEWS).map((row) => {
      const usage = row.observed_usage;
      return {
        userId: row.user_id,
        stripeInvoiceId: row.stripe_invoice_id,
        reviewedAt: row.reviewed_at,
        paidAt: row.paid_at,
        version: row.version,
        verdict: row.verdict,
        status: row.status,
        categories: row.categories,
        coverage: row.coverage,
        requests: row.requests ?? null,
        authorization: row.authorization ?? null,
        observedUsage: usage
          ? {
              askRecords: usage.ask_records,
              agentRecords: usage.agent_records,
              unknownRecords: usage.unknown_records,
              distinctChats: usage.distinct_chats,
              truncated: usage.truncated,
            }
          : null,
        ...(row.shadow_comparison
          ? { shadowComparison: row.shadow_comparison }
          : {}),
        ...(row.explanation ? { explanation: row.explanation } : {}),
        execution: "unverified" as const,
      };
    });
    const created = await ctx.db
      .query("user_suspensions")
      .withIndex("by_creation_time", (q) =>
        q.gte("_creationTime", from).lt("_creationTime", to),
      )
      .take(MAX_REPORT_ROWS + 1);
    const supportBans = [];
    for (const row of created.slice(0, MAX_REPORT_ROWS)) {
      if (
        row.source !== "support" ||
        row.category !== "security_abuse" ||
        row.source_id.startsWith(NEW_PAYER_ENFORCEMENT_SOURCE)
      )
        continue;
      const receipt = await ctx.db
        .query("new_payer_reviews")
        .withIndex("by_user", (q) => q.eq("user_id", row.user_id))
        .first();
      supportBans.push({
        userId: row.user_id,
        createdAt: row.created_at,
        origin: row.source_id.startsWith(MANUAL_BAN_SOURCE)
          ? ("manual" as const)
          : ("other_support" as const),
        restriction: row.status,
        notice: row.notice_status ?? ("not_queued" as const),
        reviewed: receipt !== null,
      });
    }
    return {
      from,
      to,
      truncated: rows.length > MAX_REPORT_ROWS,
      ...health,
      decisions,
      reviews,
      reviewsTruncated: receipts.length > MAX_REPORT_REVIEWS,
      supportBans,
      supportBansTruncated: created.length > MAX_REPORT_ROWS,
    };
  },
});
