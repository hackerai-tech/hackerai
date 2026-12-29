import { v, type Infer } from "convex/values";
import type { QueryCtx } from "../_generated/server";

/** Account checks shared by the queues that send lifecycle email. */

type Db = Pick<QueryCtx, "db">;

export const lifecycleEmailBlockerValidator = v.union(
  v.literal("unsubscribed"),
  v.literal("consent_declined"),
  v.literal("account_suspended"),
  v.literal("account_deleted"),
);
type LifecycleEmailBlocker = Infer<typeof lifecycleEmailBlockerValidator>;

/**
 * A decline outlives the reminder cooldown. A later checkout with opt_in
 * or no recorded preference does not reset it.
 */
export async function lifecycleEmailOptOut(
  ctx: Db,
  userId: string,
): Promise<"unsubscribed" | "consent_declined" | undefined> {
  const unsubscribed = await ctx.db
    .query("email_opt_outs")
    .withIndex("by_user_and_kind", (q) =>
      q.eq("user_id", userId).eq("kind", "lifecycle"),
    )
    .first();
  if (unsubscribed) return "unsubscribed";
  const declined = await ctx.db
    .query("checkout_recovery_emails")
    .withIndex("by_user_and_promotions_consent", (q) =>
      q.eq("user_id", userId).eq("promotions_consent", "opt_out"),
    )
    .first();
  return declined ? "consent_declined" : undefined;
}

export async function isAccountBeingDeleted(ctx: Db, userId: string) {
  return (
    (await ctx.db
      .query("user_deletion_fences")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .first()) !== null
  );
}

/** An active suspension, including a billing hold, or a pending deletion. */
export async function accountBlocker(
  ctx: Db,
  userId: string,
): Promise<"account_suspended" | "account_deleted" | null> {
  const suspended = await ctx.db
    .query("user_suspensions")
    .withIndex("by_user_and_status", (q) =>
      q.eq("user_id", userId).eq("status", "active"),
    )
    .first();
  if (suspended) return "account_suspended";
  return (await isAccountBeingDeleted(ctx, userId)) ? "account_deleted" : null;
}

/** Why this account must not get a lifecycle email right now, if so. */
export async function lifecycleEmailBlocker(
  ctx: Db,
  userId: string,
): Promise<LifecycleEmailBlocker | null> {
  return (
    (await lifecycleEmailOptOut(ctx, userId)) ??
    (await accountBlocker(ctx, userId))
  );
}

export function randomUnsubscribeToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}
