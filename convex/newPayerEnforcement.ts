import { v } from "convex/values";
import { internal } from "./_generated/api";
import { evidenceDeadline, evidenceEnabled } from "./lib/newPayerEvidence";
import {
  NEW_PAYER_FREE_USE_WINDOW_MS,
  NEW_PAYER_SCORE_DELAY_MS,
} from "../lib/abuse/new-payer-risk";
import {
  internalMutation,
  mutation,
  type MutationCtx,
} from "./lib/serviceFunctions";
import type { Doc } from "./_generated/dataModel";
import { validateServiceKey } from "./lib/utils";
import { queueSuspensionNotice } from "./lib/suspensionNotices";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import { suspensionNoticeConfigured } from "../lib/suspension-notice-mail";
import {
  newPayerConfirmationHoldValidator,
  newPayerEnforcementCategoryValidator,
  newPayerEnforcementHoldValidator,
  newPayerEnforcementTargetValidator,
  newPayerModelCostValidator,
} from "./lib/newPayerEnforcementValidators";
import {
  NEW_PAYER_AUTOMATIC_POLICY,
  NEW_PAYER_ENFORCEMENT_CATEGORIES,
  NEW_PAYER_ENFORCEMENT_REQUEST_LABELS,
  hasNewPayerAutomaticProof,
  isFreshPaidStart,
  isNewPayerAutomaticCategory,
  isNewPayerIdentifier,
  newPayerAdmissionBucket,
  newPayerRequestDetailsFor,
  newPayerEnforcementSourceId,
  parseAdmissionPercent,
  parseNewPayerEnforcementTarget,
  targetLivemode,
  type NewPayerEnforcementHold,
  type NewPayerEnforcementTarget,
  type NewPayerModelCost,
} from "../lib/abuse/new-payer-enforcement-policy";

// Automatic suspension of a new payer whose scheduled review and a second,
// independent confirmation agree on clear, non-consensual credential theft,
// impersonation or wallet theft (NEW_PAYER_AUTOMATIC_OBJECTIVES). The Stripe
// webhook registers the paid start and binds its scheduled Trigger run; the
// run reserves one confirmation, then records one decision. Every step
// re-checks the exact invoice, account, payment time and run, so a test run,
// replay, old payload or fabricated account cannot act. Deployment settings
// (all fail closed when unset):
// - NEW_PAYER_ENFORCEMENT_TARGET: "production" or "preview"; must match the
//   caller's target.
// - NEW_PAYER_ENFORCEMENT_ADMISSION_PERCENT: integer 0-100, default 0.
// - NEW_PAYER_ENFORCEMENT_APPLY_ENABLED: "true" to allow reservations and
//   suspensions; anything else holds them. Checked on every reserve and apply.

const identityArgs = {
  serviceKey: v.string(),
  userId: v.string(),
  stripeInvoiceId: v.string(),
  paidAt: v.number(),
};
const runArgs = { ...identityArgs, runId: v.string() };
/** Absent from workers that predate the automatic policy; they never apply. */
// Accept the previous marker to record a visible hold for pinned workers.
// Only the current marker passes either enforcement gate.
const policyArg = v.optional(
  v.union(
    v.literal("automatic-policy-v2"),
    v.literal(NEW_PAYER_AUTOMATIC_POLICY),
  ),
);

const configuredTarget = () =>
  parseNewPayerEnforcementTarget(process.env.NEW_PAYER_ENFORCEMENT_TARGET);
const applyEnabled = () =>
  process.env.NEW_PAYER_ENFORCEMENT_APPLY_ENABLED === "true";

/**
 * The enrollment for exactly this invoice, account, payment time and, when
 * given, bound run, on a deployment configured for its target. Anything
 * else returns null and nothing is written.
 */
async function enrollmentFor(
  ctx: MutationCtx,
  args: {
    userId: string;
    stripeInvoiceId: string;
    paidAt: number;
    runId?: string;
  },
): Promise<Doc<"new_payer_enforcements"> | null> {
  if (
    !isNewPayerIdentifier("user", args.userId) ||
    !isNewPayerIdentifier("invoice", args.stripeInvoiceId) ||
    !Number.isSafeInteger(args.paidAt) ||
    (args.runId !== undefined && !isNewPayerIdentifier("run", args.runId))
  )
    return null;
  const rows = await ctx.db
    .query("new_payer_enforcements")
    .withIndex("by_invoice", (q) =>
      q.eq("stripe_invoice_id", args.stripeInvoiceId),
    )
    .take(2);
  const row = rows.length === 1 ? rows[0] : null;
  if (
    !row ||
    row.user_id !== args.userId ||
    row.paid_at !== args.paidAt ||
    row.target !== configuredTarget() ||
    (args.runId !== undefined && row.trigger_run_id !== args.runId)
  )
    return null;
  return row;
}

/**
 * Register a verified first paid start. Only the Stripe webhook calls this,
 * once per invoice, within a day of the charge; a replay, an older charge, a
 * second paid start for the account or a target mismatch never enrolls.
 */
export const register = mutation({
  args: {
    ...identityArgs,
    stripeCustomerId: v.string(),
    target: newPayerEnforcementTargetValidator,
    livemode: v.boolean(),
  },
  returns: v.object({
    status: v.union(
      v.literal("enrolled"),
      v.literal("not_admitted"),
      v.literal("existing"),
      v.literal("ineligible"),
    ),
    prepareEvidence: v.optional(v.boolean()),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const now = Date.now();
    if (
      !isNewPayerIdentifier("user", args.userId) ||
      !isNewPayerIdentifier("invoice", args.stripeInvoiceId) ||
      !isNewPayerIdentifier("customer", args.stripeCustomerId) ||
      configuredTarget() !== args.target ||
      targetLivemode(args.target) !== args.livemode ||
      !isFreshPaidStart(args.paidAt, now) ||
      (await isUserDeletionFenced(ctx.db, args.userId))
    )
      return { status: "ineligible" as const };
    const existing =
      (await ctx.db
        .query("new_payer_enforcements")
        .withIndex("by_invoice", (q) =>
          q.eq("stripe_invoice_id", args.stripeInvoiceId),
        )
        .first()) ??
      (await ctx.db
        .query("new_payer_enforcements")
        .withIndex("by_user", (q) => q.eq("user_id", args.userId))
        .first());
    if (existing) return { status: "existing" as const };
    const admitted =
      (await newPayerAdmissionBucket(args.userId)) <
      parseAdmissionPercent(
        process.env.NEW_PAYER_ENFORCEMENT_ADMISSION_PERCENT,
      );
    await ctx.db.insert("new_payer_enforcements", {
      user_id: args.userId,
      stripe_invoice_id: args.stripeInvoiceId,
      stripe_customer_id: args.stripeCustomerId,
      paid_at: args.paidAt,
      target: args.target,
      state: admitted ? "enrolled" : "not_admitted",
      enrolled_at: now,
    });
    return {
      status: admitted ? ("enrolled" as const) : ("not_admitted" as const),
      ...((await evidenceEnabled(args.userId))
        ? { prepareEvidence: true }
        : {}),
    };
  },
});

/** Bind the enrollment to the one scheduled Trigger run that may act on it. */
export const bindRun = mutation({
  args: runArgs,
  returns: v.object({ bound: v.boolean() }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const { runId, ...identity } = args;
    if (!isNewPayerIdentifier("run", runId)) return { bound: false };
    const row = await enrollmentFor(ctx, identity);
    if (!row || row.state !== "enrolled") return { bound: false };
    if (row.trigger_run_id !== undefined)
      return { bound: row.trigger_run_id === runId };
    await ctx.db.patch(row._id, { trigger_run_id: runId });
    return { bound: true };
  },
});

// Separate from the binding so a failed or mixed-version evidence
// setup cannot prevent scoring or change admission for enforcement.
export const prepareEvidence = mutation({
  args: { ...runArgs, amountCents: v.number(), paymentPoints: v.number() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const now = Date.now();
    if (
      !isNewPayerIdentifier("run", args.runId) ||
      !isFreshPaidStart(args.paidAt, now) ||
      now >= args.paidAt + NEW_PAYER_SCORE_DELAY_MS ||
      !Number.isSafeInteger(args.amountCents) ||
      args.amountCents <= 0 ||
      !Number.isFinite(args.paymentPoints) ||
      !(await evidenceEnabled(args.userId))
    )
      return false;
    const row = await enrollmentFor(ctx, {
      userId: args.userId,
      stripeInvoiceId: args.stripeInvoiceId,
      paidAt: args.paidAt,
    });
    if (
      !row ||
      (row.state !== "not_admitted" &&
        (row.state !== "enrolled" || row.trigger_run_id !== args.runId)) ||
      (await isUserDeletionFenced(ctx.db, args.userId))
    )
      return false;
    if (row.evidence_window) return row.evidence_window.run_id === args.runId;
    const before = await ctx.db
      .query("messages")
      .withIndex("by_user_id", (q) =>
        q
          .eq("user_id", args.userId)
          .gte("_creationTime", args.paidAt - NEW_PAYER_FREE_USE_WINDOW_MS)
          .lt("_creationTime", args.paidAt),
      )
      .first();
    await ctx.db.patch(row._id, {
      evidence_window: {
        run_id: args.runId,
        started_at: now,
        amount_cents: args.amountCents,
        payment_points: args.paymentPoints,
        used_before: before !== null,
      },
    });
    await ctx.scheduler.runAfter(
      evidenceDeadline(args.paidAt) - now,
      internal.newPayerEnforcement.expireEvidence,
      { id: row._id },
    );
    return true;
  },
});

export const evidenceHealthDay = (at: number) =>
  new Date(at).toISOString().slice(0, 10);

type EvidenceHealthCounts = Partial<
  Record<
    | "windows_expired"
    | "expiry_noops"
    | "settlement_pages"
    | "settlement_noop_pages"
    | "copies_deleted"
    | "copies_promoted",
    number
  >
>;

/**
 * Add one lifecycle step's counts to today's UTC row for its target, inside
 * the caller's transaction, so a failed step records nothing. Call once per
 * mutation. Without the enrollment's target, the deployment's is used; with
 * neither, nothing is recorded.
 */
export async function recordEvidenceHealth(
  ctx: MutationCtx,
  enrollmentTarget: NewPayerEnforcementTarget | undefined,
  counts: EvidenceHealthCounts,
) {
  const target = enrollmentTarget ?? configuredTarget();
  if (!target) return;
  const utcDay = evidenceHealthDay(Date.now());
  const row = await ctx.db
    .query("new_payer_evidence_health")
    .withIndex("by_day_and_target", (q) =>
      q.eq("utc_day", utcDay).eq("target", target),
    )
    .unique();
  if (!row) {
    await ctx.db.insert("new_payer_evidence_health", {
      utc_day: utcDay,
      target,
      windows_expired: 0,
      expiry_noops: 0,
      settlement_pages: 0,
      settlement_noop_pages: 0,
      copies_deleted: 0,
      copies_promoted: 0,
      ...counts,
    });
    return;
  }
  const totals: EvidenceHealthCounts = {};
  for (const [field, count] of Object.entries(counts) as Array<
    [keyof EvidenceHealthCounts, number]
  >)
    totals[field] = row[field] + count;
  await ctx.db.patch(row._id, totals);
}

export const expireEvidence = internalMutation({
  args: { id: v.id("new_payer_enforcements") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    const expired = Boolean(
      row?.evidence_window && Date.now() >= evidenceDeadline(row.paid_at),
    );
    if (expired) await ctx.db.patch(id, { evidence_window: undefined });
    await recordEvidenceHealth(
      ctx,
      row?.target,
      expired ? { windows_expired: 1 } : { expiry_noops: 1 },
    );
    return null;
  },
});

function nominated(categories: readonly string[]) {
  const unique = new Set(categories);
  return unique.size === categories.length &&
    categories.length > 0 &&
    categories.every((category) =>
      (NEW_PAYER_ENFORCEMENT_CATEGORIES as readonly string[]).includes(
        category,
      ),
    )
    ? NEW_PAYER_ENFORCEMENT_CATEGORIES.filter((category) =>
        unique.has(category),
      )
    : null;
}

const costFields = (cost: NewPayerModelCost) =>
  cost.status === "reported" && Number.isFinite(cost.usd) && cost.usd >= 0
    ? { model_cost_status: "reported" as const, model_cost_usd: cost.usd }
    : {
        model_cost_status:
          cost.status === "not_called"
            ? ("not_called" as const)
            : ("unknown" as const),
        model_cost_usd: undefined,
      };

/**
 * Reserve the single confirmation for a scheduled review's strict flag. A
 * retry of a run that already reserved gets `already_reserved` and must not
 * repeat the paid confirmation. With enforcement turned off the account is
 * held here, before any confirmation is paid for, and so is a worker that
 * does not send `policy` or a flag with no automatic category, so the
 * report shows them without a model call. The reply's `policy` tells a
 * worker this deployment checks the automatic policy; `recordsRequestDetails`
 * stays for workers that predate it.
 */
export const reserveConfirmation = mutation({
  args: {
    ...runArgs,
    categories: v.array(newPayerEnforcementCategoryValidator),
    policy: policyArg,
  },
  returns: v.object({
    outcome: v.union(
      v.literal("reserved"),
      v.literal("already_reserved"),
      v.literal("held"),
      v.literal("ineligible"),
    ),
    recordsRequestDetails: v.literal(true),
    policy: v.literal(NEW_PAYER_AUTOMATIC_POLICY),
    heldReason: v.optional(newPayerEnforcementHoldValidator),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const reply = (
      outcome: "reserved" | "already_reserved" | "held" | "ineligible",
    ) => ({
      outcome,
      recordsRequestDetails: true as const,
      policy: NEW_PAYER_AUTOMATIC_POLICY,
    });
    const categories = nominated(args.categories);
    const row = await enrollmentFor(ctx, args);
    if (!row || !categories) return reply("ineligible");
    if (row.state === "qualified") return reply("already_reserved");
    if (row.state !== "enrolled") return reply("ineligible");
    const now = Date.now();
    const heldReason: NewPayerEnforcementHold | null = !applyEnabled()
      ? "enforcement_disabled"
      : args.policy !== NEW_PAYER_AUTOMATIC_POLICY
        ? "policy_proof_missing"
        : !categories.some(isNewPayerAutomaticCategory)
          ? "outside_automatic_policy"
          : null;
    if (heldReason) {
      await ctx.db.patch(row._id, {
        state: "held",
        nominated_categories: categories,
        qualified_at: now,
        decided_at: now,
        held_reason: heldReason,
        model_cost_status: "not_called",
      });
      return { ...reply("held"), heldReason };
    }
    await ctx.db.patch(row._id, {
      state: "qualified",
      nominated_categories: categories,
      qualified_at: now,
    });
    return reply("reserved");
  },
});

const decisionResult = v.union(
  v.object({ decision: v.literal("applied") }),
  v.object({
    decision: v.literal("held"),
    heldReason: newPayerEnforcementHoldValidator,
  }),
  v.object({ decision: v.literal("ineligible") }),
);

function receipt(row: Doc<"new_payer_enforcements">) {
  if (row.state === "applied") return { decision: "applied" as const };
  if (row.state === "held" && row.held_reason)
    return { decision: "held" as const, heldReason: row.held_reason };
  return null;
}

/**
 * Record the reserved confirmation's outcome. In one transaction this
 * re-checks the enrollment, its run and the kill switch, then either holds
 * the account or applies a support `security_abuse` restriction to exactly
 * the enrolled account and queues the existing ban notice. A repeated call
 * returns the recorded decision and changes nothing, including a decision
 * recorded before the automatic policy existed. A confirmation applies only
 * with `policy`, an automatic category, `consent: "explicit_nonconsent"`
 * and `requestDetails` that, filtered to closed keys for that category,
 * name an allowed objective and `non_consenting_victims`; anything else is
 * held. Unknown detail keys are dropped rather than rejected, and the
 * filtered details are recorded with the suspension.
 */
export const recordDecision = mutation({
  args: {
    ...runArgs,
    policy: policyArg,
    outcome: v.union(
      v.object({
        kind: v.literal("confirmed"),
        // Every enforcement category still parses, so a stale worker's
        // confirmation is recorded as held instead of failing.
        category: newPayerEnforcementCategoryValidator,
        consent: v.optional(v.literal("explicit_nonconsent")),
      }),
      v.object({
        kind: v.literal("held"),
        reason: newPayerConfirmationHoldValidator,
      }),
    ),
    modelCost: newPayerModelCostValidator,
    requestDetails: v.optional(v.array(v.string())),
  },
  returns: decisionResult,
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await enrollmentFor(ctx, args);
    if (!row) return { decision: "ineligible" as const };
    const recorded = receipt(row);
    if (recorded) return recorded;
    if (row.state !== "qualified") return { decision: "ineligible" as const };

    const now = Date.now();
    const cost = costFields(args.modelCost);
    const hold = async (reason: NewPayerEnforcementHold) => {
      await ctx.db.patch(row._id, {
        state: "held",
        decided_at: now,
        held_reason: reason,
        ...cost,
      });
      return { decision: "held" as const, heldReason: reason };
    };
    const { outcome } = args;
    if (outcome.kind === "held") return hold(outcome.reason);
    // Only a category the scheduled review flagged can be confirmed.
    if (!row.nominated_categories?.includes(outcome.category))
      return hold("not_corroborated");
    if (!isNewPayerAutomaticCategory(outcome.category))
      return hold("outside_automatic_policy");
    const requestDetails = newPayerRequestDetailsFor(
      outcome.category,
      args.requestDetails ?? [],
    );
    if (
      args.policy !== NEW_PAYER_AUTOMATIC_POLICY ||
      outcome.consent !== "explicit_nonconsent" ||
      !hasNewPayerAutomaticProof(outcome.category, requestDetails)
    )
      return hold("policy_proof_missing");
    if (!applyEnabled()) return hold("enforcement_disabled");
    if (await isUserDeletionFenced(ctx.db, row.user_id))
      return hold("account_unavailable");

    const sourceId = newPayerEnforcementSourceId(row.stripe_invoice_id);
    const previous = await ctx.db
      .query("user_suspensions")
      .withIndex("by_user_and_source", (q) =>
        q.eq("user_id", row.user_id).eq("source_id", sourceId),
      )
      .first();
    // Support's decision on this source stands.
    if (previous?.status === "resolved") return hold("previously_resolved");
    const activeSecurity = await ctx.db
      .query("user_suspensions")
      .withIndex("by_user_status_category_source_created", (q) =>
        q
          .eq("user_id", row.user_id)
          .eq("status", "active")
          .eq("category", "security_abuse"),
      )
      .first();
    // The account is already restricted. Preserve the existing notice's state.
    if (previous || activeSecurity) return hold("already_restricted");
    if (!suspensionNoticeConfigured()) return hold("notice_unavailable");

    const suspensionId = await ctx.db.insert("user_suspensions", {
      user_id: row.user_id,
      status: "active",
      category: "security_abuse",
      source: "support",
      source_id: sourceId,
      source_reason: "new_payer_review",
      created_at: now,
      updated_at: now,
      source_created_at: now,
    });
    await ctx.db.patch(row._id, {
      state: "applied",
      decided_at: now,
      category: outcome.category,
      request_label: NEW_PAYER_ENFORCEMENT_REQUEST_LABELS[outcome.category],
      request_details: requestDetails,
      suspension_id: suspensionId,
      ...cost,
    });
    await queueSuspensionNotice(ctx, suspensionId);
    return { decision: "applied" as const };
  },
});
