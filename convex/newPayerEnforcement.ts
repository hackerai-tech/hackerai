import { v } from "convex/values";
import { mutation, type MutationCtx } from "./lib/serviceFunctions";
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
  NEW_PAYER_ENFORCEMENT_CATEGORIES,
  NEW_PAYER_ENFORCEMENT_REQUEST_LABELS,
  isFreshPaidStart,
  isNewPayerIdentifier,
  newPayerAdmissionBucket,
  newPayerEnforcementSourceId,
  parseAdmissionPercent,
  parseNewPayerEnforcementTarget,
  targetLivemode,
  type NewPayerEnforcementHold,
  type NewPayerModelCost,
} from "../lib/abuse/new-payer-enforcement-policy";

// Automatic suspension of a new payer whose scheduled review and a second,
// independent confirmation agree on explicit commercial fraud. The Stripe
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
 * held here, before any confirmation is paid for.
 */
export const reserveConfirmation = mutation({
  args: {
    ...runArgs,
    categories: v.array(newPayerEnforcementCategoryValidator),
  },
  returns: v.object({
    outcome: v.union(
      v.literal("reserved"),
      v.literal("already_reserved"),
      v.literal("held"),
      v.literal("ineligible"),
    ),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const categories = nominated(args.categories);
    const row = await enrollmentFor(ctx, args);
    if (!row || !categories) return { outcome: "ineligible" as const };
    if (row.state === "qualified")
      return { outcome: "already_reserved" as const };
    if (row.state !== "enrolled") return { outcome: "ineligible" as const };
    const now = Date.now();
    if (!applyEnabled()) {
      await ctx.db.patch(row._id, {
        state: "held",
        nominated_categories: categories,
        qualified_at: now,
        decided_at: now,
        held_reason: "enforcement_disabled",
        model_cost_status: "not_called",
      });
      return { outcome: "held" as const };
    }
    await ctx.db.patch(row._id, {
      state: "qualified",
      nominated_categories: categories,
      qualified_at: now,
    });
    return { outcome: "reserved" as const };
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
 * returns the recorded decision and changes nothing.
 */
export const recordDecision = mutation({
  args: {
    ...runArgs,
    outcome: v.union(
      v.object({
        kind: v.literal("confirmed"),
        category: newPayerEnforcementCategoryValidator,
      }),
      v.object({
        kind: v.literal("held"),
        reason: newPayerConfirmationHoldValidator,
      }),
    ),
    modelCost: newPayerModelCostValidator,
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
      suspension_id: suspensionId,
      ...cost,
    });
    await queueSuspensionNotice(ctx, suspensionId);
    return { decision: "applied" as const };
  },
});
