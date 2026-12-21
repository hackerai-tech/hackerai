import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, mutation, query } from "./lib/serviceFunctions";
import { assertAbuseOperator } from "./lib/abuseResponse";
import {
  FLAG_HOLD_YEARS,
  BAN_HOLD_YEARS,
  assertNoEvidenceHold,
  evidenceHoldLookup,
  getEvidenceHold,
  resolvedHoldFields,
  yearsAfter,
} from "./lib/evidenceHolds";
import { validateServiceKey } from "./lib/utils";
import { recordEvidenceHealth } from "./newPayerEnforcement";
import { newPayerEnforcementTargetValidator } from "./lib/newPayerEnforcementValidators";

const operatorArgs = { serviceKey: v.string(), actor: v.string() };
const holdValidator = v.union(
  v.null(),
  v.object({ preserveUntil: v.number() }),
);
const MAX_REASON_LENGTH = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
// Copy parts are up to 512 KiB, so 16 rows stay well inside a mutation's
// read and write limits even when every one is rewritten.
const ARCHIVE_ROWS_PER_BATCH = 16;
const RECEIPTS_PER_BATCH = 100;
// Longer than either deletion route may run, so a live request keeps its
// claim. A request that dies without releasing it delays new operator holds
// on that account by at most this long.
export const DELETION_CLAIM_MS = 15 * 60 * 1000;
const MAX_DELETION_CLAIMS_PER_USER = 10;

// The index prefix shrinks as each batch commits. No cursor or synchronous
// deployment-time rewrite is needed, and a failed batch can safely retry.
export const indexResolvedHolds = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const limit = 50;
    const rows = await ctx.db
      .query("user_suspensions")
      .withIndex("by_status_release_user_deadline", (q) =>
        q.eq("status", "resolved").eq("hold_release_at", undefined),
      )
      .take(limit);
    for (const row of rows) {
      const fields = await resolvedHoldFields(
        ctx.db,
        row,
        row.resolved_at ?? row.updated_at,
      );
      await ctx.db.patch(row._id, fields);
    }
    if (rows.length === limit)
      await ctx.scheduler.runAfter(
        0,
        internal.evidenceHolds.indexResolvedHolds,
        {},
      );
    return null;
  },
});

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

/**
 * Claim the account for a deletion outside Convex (its Cloud workspace, or
 * the account itself), checking for a hold in the same transaction. Take the
 * claim just before the first irreversible external step and release it when
 * the request ends; `place` refuses while a claim is live, so a hold placed
 * concurrently either refuses this deletion here or waits for it to finish.
 * Throws the neutral evidence-hold error when the account is held.
 */
export const claimDeletionForBackend = mutation({
  args: { serviceKey: v.string(), userId: v.string() },
  returns: v.id("evidence_deletion_claims"),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    await assertNoEvidenceHold(ctx.db, args.userId);
    const now = Date.now();
    // Oldest first, so claims abandoned by failed requests are removed here.
    const claims = await ctx.db
      .query("evidence_deletion_claims")
      .withIndex("by_user_and_expires_at", (q) => q.eq("user_id", args.userId))
      .take(MAX_DELETION_CLAIMS_PER_USER + 1);
    let live = 0;
    for (const claim of claims)
      if (claim.expires_at <= now) await ctx.db.delete(claim._id);
      else live++;
    if (live >= MAX_DELETION_CLAIMS_PER_USER)
      throw new Error("Too many deletions are in progress for this account");
    return await ctx.db.insert("evidence_deletion_claims", {
      user_id: args.userId,
      expires_at: now + DELETION_CLAIM_MS,
    });
  },
});

/** End a claim when its request finishes, whether or not deletion succeeded. */
export const releaseDeletionClaimForBackend = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    claimId: v.id("evidence_deletion_claims"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const claim = await ctx.db.get(args.claimId);
    if (claim?.user_id === args.userId) await ctx.db.delete(claim._id);
    return null;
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
    const now = Date.now();
    const expiresAt =
      args.days === undefined
        ? yearsAfter(now, FLAG_HOLD_YEARS)
        : now + Math.round(args.days) * DAY_MS;
    if (!(expiresAt > now && expiresAt <= yearsAfter(now, BAN_HOLD_YEARS)))
      throw new Error("A hold lasts 1 day to 3 years");
    // A deletion that already passed its hold check may be destroying data
    // outside Convex. Placing the hold now would claim preservation it cannot
    // give, so the operator retries once that step has finished.
    const deleting = await ctx.db
      .query("evidence_deletion_claims")
      .withIndex("by_user_and_expires_at", (q) =>
        q.eq("user_id", args.userId).gt("expires_at", now),
      )
      .first();
    if (deleting)
      throw new Error(
        "This account's data is being deleted; place the hold again in a few minutes",
      );
    const hold = {
      user_id: args.userId,
      reference: args.reference,
      reason: boundedReason(args.reason),
      actor: args.actor,
      started_at: now,
      expires_at: expiresAt,
    };

    const existing = await ctx.db
      .query("data_holds")
      .withIndex("by_reference", (q) => q.eq("reference", args.reference))
      .unique();
    if (!existing) return await ctx.db.insert("data_holds", hold);
    if (existing.user_id !== args.userId)
      throw new Error("Reference already holds another account");
    const release = await ctx.db
      .query("data_hold_releases")
      .withIndex("by_user_and_released_at", (q) => q.eq("user_id", args.userId))
      .order("desc")
      .first();
    const stillHolding =
      existing.expires_at > now &&
      existing.started_at > (release?.released_at ?? 0);
    // Placing an ended or released hold again starts it over.
    if (!stillHolding) await ctx.db.replace(existing._id, hold);
    return existing._id;
  },
});

/**
 * End every hold that began before now, for example after a ban issued by
 * mistake. A suspension that is still active keeps holding until resolved.
 * Copies and files already kept become due by the end of what still holds.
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
    await ctx.scheduler.runAfter(
      0,
      internal.evidenceHolds.shortenAfterRelease,
      {
        userId: args.userId,
      },
    );
    return await getEvidenceHold(ctx.db, args.userId);
  },
});

/**
 * Bring forward the keep-until dates of a released account's copies and
 * files to the end of any hold that remains, or now. The daily maintenance
 * then deletes them, or keeps them if the account is held again by then.
 * Files first, then copies one page at a time.
 */
export const shortenAfterRelease = internalMutation({
  args: { userId: v.string(), archiveCursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { userId, archiveCursor }) => {
    const hold = await getEvidenceHold(ctx.db, userId);
    const keepUntil = hold?.preserveUntil ?? Date.now();
    if (archiveCursor === undefined) {
      const receipts = await ctx.db
        .query("pendingFileDeletions")
        .withIndex("by_user_and_held_until", (q) =>
          q.eq("user_id", userId).gt("held_until", keepUntil),
        )
        .take(RECEIPTS_PER_BATCH);
      for (const receipt of receipts)
        await ctx.db.patch(receipt._id, { held_until: keepUntil });
      if (receipts.length === RECEIPTS_PER_BATCH) {
        await ctx.scheduler.runAfter(
          0,
          internal.evidenceHolds.shortenAfterRelease,
          { userId },
        );
        return null;
      }
    }
    const page = await ctx.db
      .query("data_hold_archive")
      .withIndex("by_user_and_archived_at", (q) => q.eq("user_id", userId))
      .paginate({
        cursor: archiveCursor ?? null,
        numItems: ARCHIVE_ROWS_PER_BATCH,
      });
    for (const row of page.page)
      if (row.preserve_until > keepUntil)
        await ctx.db.patch(row._id, { preserve_until: keepUntil });
    if (!page.isDone)
      await ctx.scheduler.runAfter(
        0,
        internal.evidenceHolds.shortenAfterRelease,
        { userId, archiveCursor: page.continueCursor },
      );
    return null;
  },
});

// Only reconcile copies made by this pending review. Recheck current
// holds on every page so an intervening operator decision wins.
export const settleReviewCopies = internalMutation({
  args: {
    userId: v.string(),
    startedAt: v.number(),
    deadline: v.number(),
    target: newPayerEnforcementTargetValidator,
    cursor: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("data_hold_archive")
      .withIndex("by_user_and_archived_at", (q) =>
        q
          .eq("user_id", args.userId)
          .gte("archived_at", args.startedAt)
          .lt("archived_at", args.deadline),
      )
      .paginate({
        cursor: args.cursor ?? null,
        numItems: ARCHIVE_ROWS_PER_BATCH,
      });
    const copies = page.page.filter(
      (row) => row.temporary && row.preserve_until === args.deadline,
    );
    let promoted = 0;
    if (copies.length) {
      const hold = await getEvidenceHold(ctx.db, args.userId);
      for (const row of copies) {
        if (hold) {
          await ctx.db.patch(row._id, {
            temporary: undefined,
            preserve_until: hold.preserveUntil,
          });
          promoted++;
        } else await ctx.db.delete(row._id);
      }
    }
    await recordEvidenceHealth(ctx, args.target, {
      settlement_pages: 1,
      settlement_noop_pages: copies.length ? 0 : 1,
      copies_deleted: copies.length - promoted,
      copies_promoted: promoted,
    });
    if (!page.isDone)
      await ctx.scheduler.runAfter(
        0,
        internal.evidenceHolds.settleReviewCopies,
        { ...args, cursor: page.continueCursor },
      );
    return null;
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
      .take(Math.max(1, Math.min(args.limit, ARCHIVE_ROWS_PER_BATCH)));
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
      .take(Math.max(1, Math.min(args.limit, RECEIPTS_PER_BATCH)));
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
