import { v } from "convex/values";
import { mutation, query } from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";

export const getLatestForUser = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
  },
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const latest = await ctx.db
      .query("terms_acceptances")
      .withIndex("by_user_id_and_accepted_at", (q) =>
        q.eq("user_id", args.userId),
      )
      .order("desc")
      .first();
    return latest
      ? { termsVersion: latest.terms_version, acceptedAt: latest.accepted_at }
      : null;
  },
});

/** Idempotent per version: a repeated click keeps the first acceptance time. */
export const recordForUser = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    termsVersion: v.string(),
    kind: v.union(v.literal("new_account"), v.literal("updated_terms")),
    authorizedTestingConfirmed: v.boolean(),
    surface: v.union(v.literal("web"), v.literal("desktop")),
  },
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const latest = await ctx.db
      .query("terms_acceptances")
      .withIndex("by_user_id_and_accepted_at", (q) =>
        q.eq("user_id", args.userId),
      )
      .order("desc")
      .first();
    if (latest?.terms_version === args.termsVersion) {
      return { acceptedAt: latest.accepted_at, created: false };
    }
    const acceptedAt = Date.now();
    await ctx.db.insert("terms_acceptances", {
      user_id: args.userId,
      terms_version: args.termsVersion,
      kind: args.kind,
      authorized_testing_confirmed: args.authorizedTestingConfirmed,
      surface: args.surface,
      accepted_at: acceptedAt,
    });
    return { acceptedAt, created: true };
  },
});
