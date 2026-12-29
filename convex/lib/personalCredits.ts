import type { MutationCtx } from "../_generated/server";
import {
  extraUsageDollarsToPoints,
  extraUsagePointsToDollars,
} from "./extraUsagePricing";

/**
 * Gives a user Extra Usage that nobody paid for, so no revenue is recorded.
 * `activateForPaidUse` also turns Extra Usage on. If it was off, auto-reload
 * is turned off, so a gift never starts card charges.
 */
export async function addPersonalCredits(
  ctx: MutationCtx,
  userId: string,
  amountDollars: number,
  now: number,
  options?: { activateForPaidUse?: boolean },
) {
  const amountPoints = extraUsageDollarsToPoints(amountDollars);
  const customization = options?.activateForPaidUse
    ? await ctx.db
        .query("user_customization")
        .withIndex("by_user_id", (q) => q.eq("user_id", userId))
        .first()
    : null;
  const row = await ctx.db
    .query("extra_usage")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .first();

  const newBalancePoints = (row?.balance_points ?? 0) + amountPoints;
  if (row) {
    await ctx.db.patch(row._id, {
      balance_points: newBalancePoints,
      ...(options?.activateForPaidUse &&
      customization?.extra_usage_enabled !== true
        ? { auto_reload_enabled: false }
        : {}),
      updated_at: now,
    });
  } else {
    await ctx.db.insert("extra_usage", {
      user_id: userId,
      balance_points: newBalancePoints,
      updated_at: now,
    });
  }

  if (options?.activateForPaidUse) {
    if (customization) {
      await ctx.db.patch(customization._id, {
        extra_usage_enabled: true,
        updated_at: now,
      });
    } else {
      await ctx.db.insert("user_customization", {
        user_id: userId,
        extra_usage_enabled: true,
        updated_at: now,
      });
    }
  }

  return extraUsagePointsToDollars(newBalancePoints);
}
