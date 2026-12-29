import { v } from "convex/values";
import type { GenericDatabaseReader } from "convex/server";
import type { DataModel } from "./_generated/dataModel";
import { mutation, query } from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";
import {
  TERMS_RELEASE,
  termsReleaseRequiresEveryAccount,
} from "../lib/legal/terms-acceptance";

const findReceipt = (
  db: GenericDatabaseReader<DataModel>,
  userId: string,
  termsVersion: string,
) =>
  db
    .query("terms_acceptances")
    .withIndex("by_user_id_and_terms_version", (q) =>
      q.eq("user_id", userId).eq("terms_version", termsVersion),
    )
    .first();

/**
 * Whether unattended work may start for this account under the deployed
 * Terms release. Schedule and queue claims use this check so older Trigger
 * workers follow the current Convex policy.
 */
export async function hasRequiredTermsReceipt(
  db: GenericDatabaseReader<DataModel>,
  userId: string,
): Promise<boolean> {
  if (!termsReleaseRequiresEveryAccount(TERMS_RELEASE)) return true;
  return (await findReceipt(db, userId, TERMS_RELEASE.version)) !== null;
}

/** Kept for already-deployed app versions; new code reads `getStatusForUser`. */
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

/**
 * The receipt for exactly `termsVersion`, whatever was accepted later, and
 * whether the account holds a receipt for any version.
 */
export const getStatusForUser = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    termsVersion: v.string(),
  },
  returns: v.object({
    acceptedAt: v.union(v.number(), v.null()),
    hasAnyReceipt: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const receipt = await findReceipt(ctx.db, args.userId, args.termsVersion);
    if (receipt)
      return { acceptedAt: receipt.accepted_at, hasAnyReceipt: true };
    const any = await ctx.db
      .query("terms_acceptances")
      .withIndex("by_user_id_and_accepted_at", (q) =>
        q.eq("user_id", args.userId),
      )
      .first();
    return { acceptedAt: null, hasAnyReceipt: any !== null };
  },
});

/** Idempotent per version: a repeated acceptance keeps the first receipt. */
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
    const existing = await findReceipt(ctx.db, args.userId, args.termsVersion);
    if (existing) return { acceptedAt: existing.accepted_at, created: false };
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
