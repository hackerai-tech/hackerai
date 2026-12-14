import { mutation, query } from "./lib/serviceFunctions";
import { v } from "convex/values";
import { validateServiceKey } from "./lib/utils";
import { resolvedHoldFields } from "./lib/evidenceHolds";
import { getActiveChatAccessBlockingSuspension } from "./lib/chatAccessSuspensions";
import {
  assertNoLiveAbuseOperation,
  releaseLocalAccess,
} from "./lib/abuseResponse";
import {
  queueRestorationNotice,
  queueSuspensionNotice,
} from "./lib/suspensionNotices";

const suspensionCategoryValidator = v.union(
  v.literal("early_fraud_warning"),
  v.literal("dispute_fraudulent"),
  v.literal("dispute_billing_hold"),
  v.literal("support_confirmed_fraud"),
  v.literal("security_abuse"),
);

const suspensionSourceValidator = v.union(
  v.literal("stripe"),
  v.literal("support"),
);

export const getActiveByUser = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
  },
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    return await ctx.db
      .query("user_suspensions")
      .withIndex("by_user_status_source_created", (q) =>
        q.eq("user_id", args.userId).eq("status", "active"),
      )
      .order("desc")
      .first();
  },
});

export const getActiveFraudDisputeByUser = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
  },
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    return await ctx.db
      .query("user_suspensions")
      .withIndex("by_user_status_category_source_created", (q) =>
        q
          .eq("user_id", args.userId)
          .eq("status", "active")
          .eq("category", "dispute_fraudulent"),
      )
      .order("desc")
      .first();
  },
});

export const getActiveChatAccessBlockByUser = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
  },
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    return await getActiveChatAccessBlockingSuspension(ctx, args.userId);
  },
});

export const upsertActive = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    category: suspensionCategoryValidator,
    source: v.optional(suspensionSourceValidator),
    sourceId: v.string(),
    sourceReason: v.optional(v.string()),
    stripeCustomerId: v.optional(v.string()),
    stripeChargeId: v.optional(v.string()),
    workosOrganizationId: v.optional(v.string()),
    sourceCreatedAt: v.optional(v.number()),
    preserveResolved: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    if (args.category === "security_abuse") {
      if (args.source !== "support") {
        throw new Error("Security suspensions must be issued by support");
      }
    } else if (!args.stripeCustomerId) {
      throw new Error("Billing suspensions require a Stripe customer");
    }

    const now = Date.now();
    const existing = await ctx.db
      .query("user_suspensions")
      .withIndex("by_user_and_source", (q) =>
        q.eq("user_id", args.userId).eq("source_id", args.sourceId),
      )
      .first();

    // A retry of the same Stripe source cannot undo a support decision.
    if (args.preserveResolved && existing?.status === "resolved") return null;

    const fields = {
      status: "active" as const,
      category: args.category,
      source: args.source ?? ("stripe" as const),
      source_id: args.sourceId,
      source_reason: args.sourceReason,
      stripe_customer_id: args.stripeCustomerId,
      stripe_charge_id: args.stripeChargeId,
      workos_organization_id: args.workosOrganizationId,
      updated_at: now,
      source_created_at: args.sourceCreatedAt ?? now,
      resolved_at: undefined,
      hold_release_at: undefined,
      hold_until: undefined,
      resolved_reason: undefined,
    };

    let suspensionId;
    if (existing) {
      await ctx.db.patch(existing._id, fields);
      suspensionId = existing._id;
    } else {
      suspensionId = await ctx.db.insert("user_suspensions", {
        ...fields,
        user_id: args.userId,
        created_at: now,
      });
    }
    // Only a newly active ban is emailed; an existing active row is a retry.
    if (existing?.status !== "active")
      await queueSuspensionNotice(ctx, suspensionId);
    return suspensionId;
  },
});

export const resolveBySource = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    sourceId: v.string(),
    resolvedReason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const suspension = await ctx.db
      .query("user_suspensions")
      .withIndex("by_user_and_source", (q) =>
        q.eq("user_id", args.userId).eq("source_id", args.sourceId),
      )
      .first();

    if (!suspension) return { resolved: false };
    await assertNoLiveAbuseOperation(ctx, args.userId, args.sourceId);

    // Do not restore Stripe access while a webhook for this source can still
    // perform external cleanup. This index read conflicts with a new claim,
    // so support resolution and claim creation are ordered by Convex.
    if (suspension.source === "stripe") {
      for (const status of [
        "pending",
        "cleanup_started",
        "review_required",
      ] as const) {
        const active = await ctx.db
          .query("processed_webhooks")
          .withIndex("by_source_id_and_status", (q) =>
            q.eq("source_id", args.sourceId).eq("status", status),
          )
          .first();
        if (active)
          throw new Error(
            status === "review_required"
              ? "Fraud webhook requires reconciliation"
              : "Fraud webhook is still processing",
          );
      }

      if (suspension.stripe_customer_id) {
        for (const status of ["cleanup_started", "review_required"] as const) {
          const customerCleanup = await ctx.db
            .query("processed_webhooks")
            .withIndex("by_review_customer_id_and_status", (q) =>
              q
                .eq("review_customer_id", suspension.stripe_customer_id)
                .eq("status", status),
            )
            .first();
          if (customerCleanup)
            throw new Error("Customer-wide fraud cleanup needs reconciliation");
        }
      }

      // Pre-deployment pending claims have no source_id. A running old
      // handler can still alter this shared Stripe customer; after the
      // ten-minute claim window, a retry goes to manual review instead.
      const legacy = await ctx.db
        .query("processed_webhooks")
        .withIndex("by_source_status_event_id", (q) =>
          q
            .eq("source_id", undefined)
            .eq("status", "pending")
            .gte("event_id", "evt_")
            .lt("event_id", "evt`"),
        )
        .filter((q) =>
          q.gte(q.field("claimed_at"), Date.now() - 10 * 60 * 1000),
        )
        .first();
      if (legacy) throw new Error("A legacy webhook is still processing");
    }

    const now = Date.now();
    await ctx.db.patch(suspension._id, {
      status: "resolved",
      resolved_at: now,
      ...(await resolvedHoldFields(ctx.db, suspension, now)),
      resolved_reason: args.resolvedReason,
      updated_at: now,
    });
    // An abuse case keeps local access revoked while any security restriction
    // remains; resolving the last one lifts that block.
    if (suspension.category === "security_abuse")
      await releaseLocalAccess(ctx, args.userId);
    await queueRestorationNotice(ctx, suspension._id);

    return { resolved: true };
  },
});
