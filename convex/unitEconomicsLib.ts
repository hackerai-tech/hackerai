import type { MutationCtx } from "./lib/serviceFunctions";
import { NORMAL_USAGE_MULTIPLIER } from "../lib/rate-limit/usage-pricing";

export type UnitEconomicsEntityType = "user" | "organization";

export type UnitEconomicsRevenueSource =
  "subscription" | "extra_usage" | "team_extra_usage" | "manual_adjustment";

export type UnitEconomicsAttributionStrategy =
  "direct" | "split_evenly" | "organization_pool";

export type PaidStartTier = "pro" | "pro-plus" | "ultra" | "team";

export type PaidStartBillingInterval = "day" | "week" | "month" | "year";

export type PaidStartMixBillingInterval = PaidStartBillingInterval | "unknown";

export type PaidStartConversionType =
  "free_to_paid" | "paid_subscription_start";

export const LEGACY_USAGE_COST_MULTIPLIER = 1.3;

export function utcDay(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

function finite(value: number | undefined, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Revenue receipts started mid-day on 2026-05-31 (UTC), so earlier days cannot
// be recomputed from the ledger and must stay unknown rather than zero.
export const TEAM_EXTRA_USAGE_REVENUE_FIRST_COMPLETE_DAY = "2026-06-01";

// Bounds one day's recompute read. A day above it stays unknown instead of
// publishing a partial total.
export const TEAM_EXTRA_USAGE_REVENUE_MAX_RECEIPTS_PER_DAY = 250;

export type TeamExtraUsageRevenueDayResult =
  | {
      day: string;
      status: "written" | "unchanged";
      netRevenueDollars: number;
      revenueEventCount: number;
    }
  | {
      day: string;
      status: "unknown";
      reason: "too_many_receipts" | "non_usd_receipt" | "invalid_amount";
    };

export function utcDayStartMs(day: string): number {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(day)
    ? Date.parse(`${day}T00:00:00.000Z`)
    : NaN;
  if (!Number.isFinite(start) || utcDay(start) !== day) {
    throw new Error(`Invalid UTC day: ${day}`);
  }
  return start;
}

/**
 * Recompute one UTC day of Team Extra Usage revenue from every canonical
 * organization-grain receipt and store the exact total. The read covers the
 * whole day's index range, so a concurrent receipt insert conflicts with this
 * transaction and Convex retries it; the stored row never misses or repeats a
 * receipt. A day that cannot be computed exactly is removed so it reads as
 * unknown.
 */
export async function recomputeTeamExtraUsageRevenueDay(
  ctx: MutationCtx,
  day: string,
): Promise<TeamExtraUsageRevenueDayResult> {
  const dayStart = utcDayStartMs(day);
  const receipts = await ctx.db
    .query("revenue_events")
    .withIndex("by_source_and_occurred_at", (q) =>
      q
        .eq("source", "team_extra_usage")
        .gte("occurred_at", dayStart)
        .lt("occurred_at", dayStart + DAY_MS),
    )
    .take(TEAM_EXTRA_USAGE_REVENUE_MAX_RECEIPTS_PER_DAY + 1);

  const existing = await ctx.db
    .query("team_extra_usage_revenue_daily")
    .withIndex("by_day", (q) => q.eq("day", day))
    .unique();

  const markUnknown = async (
    reason: "too_many_receipts" | "non_usd_receipt" | "invalid_amount",
  ): Promise<TeamExtraUsageRevenueDayResult> => {
    if (existing) await ctx.db.delete(existing._id);
    return { day, status: "unknown", reason };
  };

  if (receipts.length > TEAM_EXTRA_USAGE_REVENUE_MAX_RECEIPTS_PER_DAY) {
    return await markUnknown("too_many_receipts");
  }

  const seenKeys = new Set<string>();
  let netRevenueDollars = 0;
  let revenueEventCount = 0;
  for (const receipt of receipts) {
    // User-grain rows already flow through user-grain unit_economics_daily.
    if (receipt.entity_type !== "organization") continue;
    if (seenKeys.has(receipt.idempotency_key)) continue;
    seenKeys.add(receipt.idempotency_key);
    if (receipt.currency.toLowerCase() !== "usd") {
      return await markUnknown("non_usd_receipt");
    }
    if (!Number.isFinite(receipt.net_revenue_dollars)) {
      return await markUnknown("invalid_amount");
    }
    netRevenueDollars += receipt.net_revenue_dollars;
    revenueEventCount += 1;
  }

  if (
    existing &&
    existing.net_revenue_dollars === netRevenueDollars &&
    existing.revenue_event_count === revenueEventCount
  ) {
    return { day, status: "unchanged", netRevenueDollars, revenueEventCount };
  }

  const next = {
    day,
    net_revenue_dollars: netRevenueDollars,
    revenue_event_count: revenueEventCount,
    updated_at: Date.now(),
  };
  if (existing) {
    await ctx.db.patch(existing._id, next);
  } else {
    await ctx.db.insert("team_extra_usage_revenue_daily", next);
  }
  return { day, status: "written", netRevenueDollars, revenueEventCount };
}

export async function applyUnitEconomicsDelta(
  ctx: MutationCtx,
  args: {
    entityType: UnitEconomicsEntityType;
    entityId: string;
    userId?: string;
    organizationId?: string;
    day: string;
    grossRevenueDollars?: number;
    netRevenueDollars?: number;
    mrrDollars?: number;
    modelCostDollars?: number;
    nonModelCostDollars?: number;
    includedUsageCostDollars?: number;
    includedUsageValueDollars?: number;
    extraUsageCostDollars?: number;
    usageRequestCount?: number;
    revenueEventCount?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    totalTokens?: number;
  },
) {
  const existing = await ctx.db
    .query("unit_economics_daily")
    .withIndex("by_entity_day", (q) =>
      q
        .eq("entity_type", args.entityType)
        .eq("entity_id", args.entityId)
        .eq("day", args.day),
    )
    .unique();

  const grossRevenueDollars =
    finite(existing?.gross_revenue_dollars) + finite(args.grossRevenueDollars);
  const netRevenueDollars =
    finite(existing?.net_revenue_dollars) + finite(args.netRevenueDollars);
  const mrrDollars = finite(existing?.mrr_dollars) + finite(args.mrrDollars);
  const modelCostDollars =
    finite(existing?.model_cost_dollars) + finite(args.modelCostDollars);
  const nonModelCostDollars =
    finite(existing?.non_model_cost_dollars) + finite(args.nonModelCostDollars);
  const totalCostDollars = modelCostDollars + nonModelCostDollars;

  const includedUsageValueDollars =
    args.includedUsageValueDollars !== undefined
      ? (existing?.included_usage_value_dollars !== undefined
          ? finite(existing.included_usage_value_dollars)
          : finite(existing?.included_usage_cost_dollars) *
            NORMAL_USAGE_MULTIPLIER) + finite(args.includedUsageValueDollars)
      : existing?.included_usage_value_dollars !== undefined
        ? finite(existing.included_usage_value_dollars)
        : undefined;

  const next = {
    entity_type: args.entityType,
    entity_id: args.entityId,
    user_id: args.userId ?? existing?.user_id,
    organization_id: args.organizationId ?? existing?.organization_id,
    day: args.day,
    gross_revenue_dollars: grossRevenueDollars,
    net_revenue_dollars: netRevenueDollars,
    mrr_dollars: mrrDollars,
    model_cost_dollars: modelCostDollars,
    non_model_cost_dollars: nonModelCostDollars,
    total_cost_dollars: totalCostDollars,
    gross_profit_dollars: netRevenueDollars - totalCostDollars,
    included_usage_cost_dollars:
      finite(existing?.included_usage_cost_dollars) +
      finite(args.includedUsageCostDollars),
    ...(includedUsageValueDollars !== undefined && {
      included_usage_value_dollars: includedUsageValueDollars,
    }),
    extra_usage_cost_dollars:
      finite(existing?.extra_usage_cost_dollars) +
      finite(args.extraUsageCostDollars),
    usage_request_count:
      finite(existing?.usage_request_count) + finite(args.usageRequestCount),
    revenue_event_count:
      finite(existing?.revenue_event_count) + finite(args.revenueEventCount),
    input_tokens: finite(existing?.input_tokens) + finite(args.inputTokens),
    output_tokens: finite(existing?.output_tokens) + finite(args.outputTokens),
    cache_read_tokens:
      finite(existing?.cache_read_tokens) + finite(args.cacheReadTokens),
    cache_write_tokens:
      finite(existing?.cache_write_tokens) + finite(args.cacheWriteTokens),
    total_tokens: finite(existing?.total_tokens) + finite(args.totalTokens),
    updated_at: Date.now(),
  };

  if (existing) {
    await ctx.db.patch(existing._id, next);
    return existing._id;
  }

  return await ctx.db.insert("unit_economics_daily", next);
}

export async function applyPaidStartMixDelta(
  ctx: MutationCtx,
  args: {
    day: string;
    tier: PaidStartTier;
    plan: string;
    billingInterval: PaidStartMixBillingInterval;
    paidAccountStartCount?: number;
    paidUserStartCount?: number;
    paidSeatCount?: number;
  },
) {
  const existing = await ctx.db
    .query("paid_start_mix_daily")
    .withIndex("by_segment", (q) =>
      q
        .eq("day", args.day)
        .eq("tier", args.tier)
        .eq("billing_interval", args.billingInterval)
        .eq("plan", args.plan),
    )
    .unique();

  const next = {
    day: args.day,
    tier: args.tier,
    plan: args.plan,
    billing_interval: args.billingInterval,
    paid_account_start_count:
      finite(existing?.paid_account_start_count) +
      finite(args.paidAccountStartCount),
    paid_user_start_count:
      finite(existing?.paid_user_start_count) + finite(args.paidUserStartCount),
    paid_seat_count:
      finite(existing?.paid_seat_count) + finite(args.paidSeatCount),
    updated_at: Date.now(),
  };

  if (existing) {
    await ctx.db.patch(existing._id, next);
    return existing._id;
  }

  return await ctx.db.insert("paid_start_mix_daily", next);
}

export async function recordPaidStartEventInternal(
  ctx: MutationCtx,
  args: {
    entityType: UnitEconomicsEntityType;
    entityId: string;
    userId?: string;
    organizationId?: string;
    sourceEventId: string;
    idempotencyKey?: string;
    occurredAt?: number;
    conversionType: PaidStartConversionType;
    tier: PaidStartTier;
    plan?: string;
    paidAccountStartCount?: number;
    paidUserStartCount?: number;
    paidSeatCount?: number;
    billingInterval?: PaidStartBillingInterval;
    billingIntervalCount?: number;
    billingPeriodEnd?: number;
    quantity?: number;
    userCount?: number;
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    stripeInvoiceId?: string;
    stripePriceId?: string;
  },
): Promise<{ alreadyRecorded: boolean }> {
  const idempotencyKey =
    args.idempotencyKey ??
    `paid_start:${args.sourceEventId}:${args.entityType}:${args.entityId}`;
  const existing = await ctx.db
    .query("paid_start_events")
    .withIndex("by_idempotency_key", (q) =>
      q.eq("idempotency_key", idempotencyKey),
    )
    .unique();

  if (existing) {
    return { alreadyRecorded: true };
  }

  const occurredAt = args.occurredAt ?? Date.now();
  const day = utcDay(occurredAt);
  const plan = args.plan ?? args.tier;
  const billingInterval = args.billingInterval ?? "unknown";
  const paidAccountStartCount = finite(args.paidAccountStartCount, 1);
  const paidUserStartCount = finite(args.paidUserStartCount, 1);
  const paidSeatCount = finite(args.paidSeatCount, paidUserStartCount);

  await ctx.db.insert("paid_start_events", {
    entity_type: args.entityType,
    entity_id: args.entityId,
    user_id: args.userId,
    organization_id: args.organizationId,
    source_event_id: args.sourceEventId,
    idempotency_key: idempotencyKey,
    occurred_at: occurredAt,
    day,
    conversion_type: args.conversionType,
    tier: args.tier,
    plan,
    paid_account_start_count: paidAccountStartCount,
    paid_user_start_count: paidUserStartCount,
    paid_seat_count: paidSeatCount,
    billing_interval: args.billingInterval,
    billing_interval_count: args.billingIntervalCount,
    billing_period_end: args.billingPeriodEnd,
    quantity: args.quantity,
    user_count: args.userCount,
    stripe_customer_id: args.stripeCustomerId,
    stripe_subscription_id: args.stripeSubscriptionId,
    stripe_invoice_id: args.stripeInvoiceId,
    stripe_price_id: args.stripePriceId,
    created_at: Date.now(),
  });

  await applyPaidStartMixDelta(ctx, {
    day,
    tier: args.tier,
    plan,
    billingInterval,
    paidAccountStartCount,
    paidUserStartCount,
    paidSeatCount,
  });

  return { alreadyRecorded: false };
}

export async function recordRevenueEventInternal(
  ctx: MutationCtx,
  args: {
    entityType: UnitEconomicsEntityType;
    entityId: string;
    userId?: string;
    organizationId?: string;
    source: UnitEconomicsRevenueSource;
    sourceEventId: string;
    idempotencyKey?: string;
    grossRevenueDollars: number;
    netRevenueDollars?: number;
    mrrDollars?: number;
    currency?: string;
    occurredAt?: number;
    attributionStrategy: UnitEconomicsAttributionStrategy;
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    stripeInvoiceId?: string;
    stripeCheckoutSessionId?: string;
    stripePaymentIntentId?: string;
    stripePriceId?: string;
    plan?: string;
    quantity?: number;
    userCount?: number;
    description?: string;
  },
): Promise<{ alreadyRecorded: boolean }> {
  const grossRevenueDollars = finite(args.grossRevenueDollars);
  if (grossRevenueDollars === 0) {
    return { alreadyRecorded: false };
  }

  const idempotencyKey =
    args.idempotencyKey ??
    `${args.source}:${args.sourceEventId}:${args.entityType}:${args.entityId}`;
  const existing = await ctx.db
    .query("revenue_events")
    .withIndex("by_idempotency_key", (q) =>
      q.eq("idempotency_key", idempotencyKey),
    )
    .unique();

  if (existing) {
    return { alreadyRecorded: true };
  }

  const occurredAt = args.occurredAt ?? Date.now();
  const netRevenueDollars = finite(args.netRevenueDollars, grossRevenueDollars);
  const mrrDollars =
    args.mrrDollars === undefined ? undefined : finite(args.mrrDollars);

  await ctx.db.insert("revenue_events", {
    entity_type: args.entityType,
    entity_id: args.entityId,
    user_id: args.userId,
    organization_id: args.organizationId,
    source: args.source,
    source_event_id: args.sourceEventId,
    idempotency_key: idempotencyKey,
    gross_revenue_dollars: grossRevenueDollars,
    net_revenue_dollars: netRevenueDollars,
    mrr_dollars: mrrDollars,
    currency: args.currency ?? "usd",
    occurred_at: occurredAt,
    attribution_strategy: args.attributionStrategy,
    stripe_customer_id: args.stripeCustomerId,
    stripe_subscription_id: args.stripeSubscriptionId,
    stripe_invoice_id: args.stripeInvoiceId,
    stripe_checkout_session_id: args.stripeCheckoutSessionId,
    stripe_payment_intent_id: args.stripePaymentIntentId,
    stripe_price_id: args.stripePriceId,
    plan: args.plan,
    quantity: args.quantity,
    user_count: args.userCount,
    description: args.description,
    created_at: Date.now(),
  });

  const day = utcDay(occurredAt);
  await applyUnitEconomicsDelta(ctx, {
    entityType: args.entityType,
    entityId: args.entityId,
    userId: args.userId,
    organizationId: args.organizationId,
    day,
    grossRevenueDollars,
    netRevenueDollars,
    mrrDollars,
    revenueEventCount: 1,
  });

  if (
    args.source === "team_extra_usage" &&
    args.entityType === "organization" &&
    day >= TEAM_EXTRA_USAGE_REVENUE_FIRST_COMPLETE_DAY
  ) {
    await recomputeTeamExtraUsageRevenueDay(ctx, day);
  }

  return { alreadyRecorded: false };
}
