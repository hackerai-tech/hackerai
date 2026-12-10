import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, mutation, query } from "./lib/serviceFunctions";
import { assertAbuseOperator } from "./lib/abuseResponse";
import {
  FLAG_HOLD_YEARS,
  BAN_HOLD_YEARS,
  evidenceHoldLookup,
  getEvidenceHold,
  yearsAfter,
} from "./lib/evidenceHolds";
import { validateServiceKey } from "./lib/utils";

const operatorArgs = { serviceKey: v.string(), actor: v.string() };
const holdValidator = v.union(
  v.null(),
  v.object({ preserveUntil: v.number() }),
);
const MAX_REASON_LENGTH = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

function boundedReason(reason: string) {
  const trimmed = reason.trim();
  if (!trimmed || trimmed.length > MAX_REASON_LENGTH)
    throw new Error("A reason of 1-500 characters is required");
  return trimmed;
}

/**
 * Whether the account or its cloud workspace may be deleted, so a server
 * route can refuse before it stops runs or touches external storage. The
 * deleting Convex mutation repeats the check in its own transaction.
 */
export const isHeldForBackend = query({
  args: { serviceKey: v.string(), userId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    return (await getEvidenceHold(ctx.db, args.userId)) !== null;
  },
});

/** The account's current hold, for an operator reviewing it. */
export const getForUser = query({
  args: { ...operatorArgs, userId: v.string() },
  returns: holdValidator,
  handler: async (ctx, args) => {
    assertAbuseOperator(args.serviceKey, args.actor);
    return await getEvidenceHold(ctx.db, args.userId);
  },
});

/**
 * Hold an account without banning it, for example on a preservation request
 * or unusual activity under review. Lasts one year unless `days` says
 * otherwise, up to three years. The account is not told.
 */
export const place = mutation({
  args: {
    ...operatorArgs,
    userId: v.string(),
    reference: v.string(),
    reason: v.string(),
    days: v.optional(v.number()),
  },
  returns: v.id("data_holds"),
  handler: async (ctx, args) => {
    assertAbuseOperator(args.serviceKey, args.actor);
    const existing = await ctx.db
      .query("data_holds")
      .withIndex("by_reference", (q) => q.eq("reference", args.reference))
      .unique();
    if (existing) {
      if (existing.user_id !== args.userId)
        throw new Error("Reference already holds another account");
      return existing._id;
    }
    const now = Date.now();
    const longest = yearsAfter(now, BAN_HOLD_YEARS);
    const expiresAt =
      args.days === undefined
        ? yearsAfter(now, FLAG_HOLD_YEARS)
        : now + Math.round(args.days) * DAY_MS;
    if (!(expiresAt > now && expiresAt <= longest))
      throw new Error("A hold lasts 1 day to 3 years");
    return await ctx.db.insert("data_holds", {
      user_id: args.userId,
      reference: args.reference,
      reason: boundedReason(args.reason),
      actor: args.actor,
      started_at: now,
      expires_at: expiresAt,
    });
  },
});

/**
 * End every hold that began before now, for example after a ban issued by
 * mistake. A suspension that is still active keeps holding until resolved.
 */
export const release = mutation({
  args: { ...operatorArgs, userId: v.string(), reason: v.string() },
  returns: holdValidator,
  handler: async (ctx, args) => {
    assertAbuseOperator(args.serviceKey, args.actor);
    await ctx.db.insert("data_hold_releases", {
      user_id: args.userId,
      released_at: Date.now(),
      actor: args.actor,
      reason: boundedReason(args.reason),
    });
    return await getEvidenceHold(ctx.db, args.userId);
  },
});

/** An account's kept copies, newest first, without their contents. */
export const listArchiveForUser = query({
  args: {
    ...operatorArgs,
    userId: v.string(),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    assertAbuseOperator(args.serviceKey, args.actor);
    const result = await ctx.db
      .query("data_hold_archive")
      .withIndex("by_user_and_archived_at", (q) => q.eq("user_id", args.userId))
      .order("desc")
      .filter((q) => q.eq(q.field("part"), 0))
      .paginate(args.paginationOpts);
    return {
      ...result,
      page: result.page.map((copy) => ({
        id: copy._id,
        table: copy.table,
        documentId: copy.document_id,
        change: copy.change,
        archivedAt: copy.archived_at,
        archivedBy: copy.archived_by,
        preserveUntil: copy.preserve_until,
        parts: copy.parts,
      })),
    };
  },
});

/** One kept copy as the JSON of convexToJson(document). */
export const readArchivedCopy = query({
  args: { ...operatorArgs, id: v.id("data_hold_archive") },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, args) => {
    assertAbuseOperator(args.serviceKey, args.actor);
    const first = await ctx.db.get(args.id);
    if (!first || first.part !== 0) return null;
    const rest = await ctx.db
      .query("data_hold_archive")
      .withIndex("by_first_part", (q) => q.eq("first_part", first._id))
      .take(first.parts);
    const parts = [first, ...rest];
    if (parts.length !== first.parts) throw new Error("Copy is incomplete");
    const bytes = new Uint8Array(
      parts.reduce((total, part) => total + part.data.byteLength, 0),
    );
    let offset = 0;
    for (const part of parts) {
      bytes.set(new Uint8Array(part.data), offset);
      offset += part.data.byteLength;
    }
    return new TextDecoder().decode(bytes);
  },
});

/**
 * Delete copies whose hold has ended. A copy whose account is held again
 * (a new ban, say) is kept until the new hold ends instead.
 */
export const purgeExpiredArchive = internalMutation({
  args: { limit: v.number() },
  returns: v.object({ deleted: v.number(), extended: v.number() }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const rows = await ctx.db
      .query("data_hold_archive")
      .withIndex("by_preserve_until", (q) => q.lt("preserve_until", now))
      .take(Math.max(1, Math.min(args.limit, 200)));
    const holdFor = evidenceHoldLookup(ctx.db);
    let deleted = 0;
    let extended = 0;
    for (const row of rows) {
      const hold = await holdFor(row.user_id);
      if (hold) {
        await ctx.db.patch(row._id, { preserve_until: hold.preserveUntil });
        extended++;
      } else {
        await ctx.db.delete(row._id);
        deleted++;
      }
    }
    return { deleted, extended };
  },
});

/**
 * Schedule storage deletion for files whose hold may have ended. A file
 * whose account is still held waits until the new hold ends, so each run
 * reads only receipts that are due.
 */
export const releaseHeldFileDeletions = internalMutation({
  args: { limit: v.number() },
  returns: v.object({ released: v.number(), extended: v.number() }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const receipts = await ctx.db
      .query("pendingFileDeletions")
      .withIndex("by_held_until", (q) =>
        q.gte("held_until", 0).lt("held_until", now),
      )
      .take(Math.max(1, Math.min(args.limit, 100)));
    const holdFor = evidenceHoldLookup(ctx.db);
    let released = 0;
    let extended = 0;
    for (const receipt of receipts) {
      const hold = await holdFor(receipt.user_id);
      if (hold) {
        await ctx.db.patch(receipt._id, { held_until: hold.preserveUntil });
        extended++;
        continue;
      }
      const scheduledFunctionId = await ctx.scheduler.runAfter(
        0,
        internal.s3Cleanup.deleteTrackedS3Object,
        { deletionId: receipt._id },
      );
      await ctx.db.patch(receipt._id, {
        held_until: undefined,
        scheduled_function_id: scheduledFunctionId,
      });
      released++;
    }
    return { released, extended };
  },
});
