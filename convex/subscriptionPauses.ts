import { mutation, query, type QueryCtx } from "./lib/serviceFunctions";
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { validateServiceKey } from "./lib/utils";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import { hasActiveBillingSuspension } from "./lib/billingSuspension";
import {
  DELETION_COORDINATED_RESUME_CLAIM_VERSION,
  PAUSE_RESUME_MAX_ATTEMPTS,
} from "./lib/subscriptionPauseResume";

const MAX_DUE_RESUMES = 50;
const MAX_USER_PAUSE_ROWS = 20;
const MAX_SUBSCRIPTION_PAUSE_ROWS = 20;
/** A resume claim older than this is treated as abandoned and may be retried. */
const STALE_RESUME_CLAIM_MS = 15 * 60 * 1000;
const MAX_RESUME_ERROR_LENGTH = 500;
/** Leave clock and delivery margin inside Stripe's 24-hour key replay window. */
const MANUAL_RESUME_REQUEST_HORIZON_MS = 23 * 60 * 60 * 1000;
/**
 * After a key's replay horizon no new sender may replay it. A worker admitted
 * just before the horizon still holds its claim, and finishes, within this
 * margin, which exceeds every deployed function duration that sends a create.
 */
const RESUME_REQUEST_DRAIN_MS = STALE_RESUME_CLAIM_MS;
const ATTEMPTS_EXHAUSTED_ERROR = "automatic_resume_attempts_exhausted";

const claimOriginStatusValidator = v.union(
  v.literal("scheduled"),
  v.literal("paused"),
  v.literal("resume_failed"),
);
type ClaimOriginStatus = "scheduled" | "paused" | "resume_failed";

const subscriptionTierValidator = v.union(
  v.literal("free"),
  v.literal("pro"),
  v.literal("pro-plus"),
  v.literal("ultra"),
  v.literal("team"),
);

const pauseStatusValidator = v.union(
  v.literal("scheduled"),
  v.literal("paused"),
  v.literal("resuming"),
  v.literal("resumed"),
  v.literal("resume_failed"),
  v.literal("canceled"),
  v.literal("superseded"),
);

export const subscriptionPauseValidator = v.object({
  id: v.id("subscription_pauses"),
  userId: v.string(),
  organizationId: v.optional(v.string()),
  stripeCustomerId: v.string(),
  stripeSubscriptionId: v.string(),
  stripePriceId: v.string(),
  stripePriceLookupKey: v.optional(v.string()),
  subscriptionTier: v.optional(subscriptionTierValidator),
  quantity: v.number(),
  stripePaymentMethodId: v.optional(v.string()),
  reasonCategory: v.optional(v.string()),
  pauseMonths: v.number(),
  requestedAt: v.number(),
  pauseEffectiveAt: v.number(),
  resumeAt: v.number(),
  status: pauseStatusValidator,
  resumeAttemptCount: v.number(),
  resumeClaimedAt: v.optional(v.number()),
  resumeClaimVersion: v.optional(v.number()),
  /** Status the current claim must restore when it ends without a charge. */
  resumeClaimOriginStatus: v.optional(claimOriginStatusValidator),
  /** A manual create may still be unresolved at Stripe until this time. */
  resumeReplayUntil: v.optional(v.number()),
  lastResumeError: v.optional(v.string()),
  resumedAt: v.optional(v.number()),
  resumedStripeSubscriptionId: v.optional(v.string()),
});

export type SubscriptionPauseStatus = Doc<"subscription_pauses">["status"];

const ACTIVE_PAUSE_STATUSES: ReadonlySet<SubscriptionPauseStatus> = new Set([
  "scheduled",
  "paused",
  "resuming",
  "resume_failed",
]);

/** Statuses that still allow the subscription to be re-created. */
const RESUMABLE_PAUSE_STATUSES: ReadonlySet<SubscriptionPauseStatus> = new Set([
  "scheduled",
  "paused",
  "resume_failed",
]);

export function toSubscriptionPause(row: Doc<"subscription_pauses">) {
  return {
    id: row._id,
    userId: row.user_id,
    organizationId: row.organization_id,
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    stripePriceId: row.stripe_price_id,
    stripePriceLookupKey: row.stripe_price_lookup_key,
    subscriptionTier: row.subscription_tier,
    quantity: row.quantity,
    stripePaymentMethodId: row.stripe_payment_method_id,
    reasonCategory: row.reason_category,
    pauseMonths: row.pause_months,
    requestedAt: row.requested_at,
    pauseEffectiveAt: row.pause_effective_at,
    resumeAt: row.resume_at,
    status: row.status,
    resumeAttemptCount: row.resume_attempt_count,
    resumeClaimedAt: row.resume_claimed_at,
    resumeClaimVersion: row.resume_claim_version,
    resumeClaimOriginStatus: row.resume_claim_origin_status,
    resumeReplayUntil: resumeReplayUntil(row),
    lastResumeError: row.last_resume_error,
    resumedAt: row.resumed_at,
    resumedStripeSubscriptionId: row.resumed_stripe_subscription_id,
  };
}

function resumeReplayUntil(
  row: Doc<"subscription_pauses">,
): number | undefined {
  return row.resume_create_key !== undefined &&
    row.resume_create_requested_at !== undefined
    ? row.resume_create_requested_at + MANUAL_RESUME_REQUEST_HORIZON_MS
    : undefined;
}

/**
 * The status a claim on `row` started from. A stale reclaim keeps the
 * original origin. A legacy failure with an unknown origin needs customer input.
 */
function claimOriginStatus(row: Doc<"subscription_pauses">): ClaimOriginStatus {
  if (row.status === "resuming") {
    return (
      row.resume_claim_origin_status ??
      (row.last_resume_error ? "resume_failed" : "paused")
    );
  }
  return row.status as ClaimOriginStatus;
}

/** Older rows counted every claim as a saved-card charge attempt. */
function chargeAttemptCount(row: Doc<"subscription_pauses">): number {
  return row.resume_charge_attempt_count ?? row.resume_attempt_count;
}

/** `row` is still held by this exact claim, past the deletion barrier. */
function holdsAuthorizedClaim(
  row: Doc<"subscription_pauses"> | null,
  claim: { resumeClaimedAt: number; resumeAttemptCount: number },
): row is Doc<"subscription_pauses"> {
  return (
    row !== null &&
    row.status === "resuming" &&
    row.resume_claim_version === DELETION_COORDINATED_RESUME_CLAIM_VERSION &&
    row.resume_side_effect_authorized_at !== undefined &&
    row.resume_claimed_at === claim.resumeClaimedAt &&
    row.resume_attempt_count === claim.resumeAttemptCount
  );
}

const releasedClaimFields = {
  resume_claimed_at: undefined,
  resume_claim_version: undefined,
  resume_side_effect_authorized_at: undefined,
  resume_claim_origin_status: undefined,
} as const;

const clearedCreateRequestFields = {
  resume_create_key: undefined,
  resume_create_requested_at: undefined,
  resume_create_payment_method_id: undefined,
  resume_create_charge_attempt_count: undefined,
} as const;

/** Automatic (saved-card) create keys; manual keys use `pause_resume_manual:`. */
const SAVED_CARD_REQUEST_KEY_PREFIX = "pause_resume:";

/**
 * The exact saved-card create `row` already counted, while Stripe still
 * replays its key. Legacy requests without a pinned card are never reissued.
 */
function replayableSavedCardRequest(
  row: Doc<"subscription_pauses">,
  now: number,
) {
  const until = resumeReplayUntil(row);
  if (
    until === undefined ||
    now >= until ||
    !row.resume_create_key?.startsWith(SAVED_CARD_REQUEST_KEY_PREFIX) ||
    row.resume_create_payment_method_id === undefined ||
    row.resume_create_charge_attempt_count === undefined
  ) {
    return null;
  }
  return {
    idempotencyKey: row.resume_create_key,
    paymentMethodId: row.resume_create_payment_method_id,
    chargeAttemptCount: row.resume_create_charge_attempt_count,
  };
}

async function latestPauseForUser(
  ctx: { db: QueryCtx["db"] },
  userId: string,
  predicate: (row: Doc<"subscription_pauses">) => boolean,
) {
  const rows = await ctx.db
    .query("subscription_pauses")
    .withIndex("by_user_requested", (q) => q.eq("user_id", userId))
    .order("desc")
    .take(MAX_USER_PAUSE_ROWS);
  return rows.find(predicate) ?? null;
}

function normalizeResumeError(error: string | undefined): string | undefined {
  const trimmed = error?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_RESUME_ERROR_LENGTH);
}

export const recordScheduledPause = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    organizationId: v.optional(v.string()),
    stripeCustomerId: v.string(),
    stripeSubscriptionId: v.string(),
    stripePriceId: v.string(),
    stripePriceLookupKey: v.optional(v.string()),
    subscriptionTier: v.optional(subscriptionTierValidator),
    quantity: v.number(),
    stripePaymentMethodId: v.optional(v.string()),
    reasonCategory: v.optional(v.string()),
    pauseMonths: v.number(),
    requestedAt: v.number(),
    pauseEffectiveAt: v.number(),
    resumeAt: v.number(),
  },
  returns: v.object({
    pauseId: v.id("subscription_pauses"),
    created: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (await isUserDeletionFenced(ctx.db, args.userId)) {
      throw new Error("Account deletion is in progress");
    }

    const existing = await ctx.db
      .query("subscription_pauses")
      .withIndex("by_stripe_subscription_id", (q) =>
        q.eq("stripe_subscription_id", args.stripeSubscriptionId),
      )
      .order("desc")
      .take(MAX_SUBSCRIPTION_PAUSE_ROWS);
    const active = existing.find((row) =>
      ACTIVE_PAUSE_STATUSES.has(row.status),
    );
    if (active) {
      return { pauseId: active._id, created: false };
    }

    const pauseId = await ctx.db.insert("subscription_pauses", {
      user_id: args.userId,
      organization_id: args.organizationId,
      stripe_customer_id: args.stripeCustomerId,
      stripe_subscription_id: args.stripeSubscriptionId,
      stripe_price_id: args.stripePriceId,
      stripe_price_lookup_key: args.stripePriceLookupKey,
      subscription_tier: args.subscriptionTier,
      quantity: args.quantity,
      stripe_payment_method_id: args.stripePaymentMethodId,
      reason_category: args.reasonCategory,
      pause_months: args.pauseMonths,
      requested_at: args.requestedAt,
      pause_effective_at: args.pauseEffectiveAt,
      resume_at: args.resumeAt,
      status: "scheduled",
      resume_attempt_count: 0,
      updated_at: args.requestedAt,
    });

    return { pauseId, created: true };
  },
});

/** Called when the user keeps the plan before the pause takes effect. */
export const cancelScheduledPause = mutation({
  args: {
    serviceKey: v.string(),
    stripeSubscriptionId: v.string(),
    canceledAt: v.optional(v.number()),
  },
  returns: v.object({ canceledCount: v.number() }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const rows = await ctx.db
      .query("subscription_pauses")
      .withIndex("by_stripe_subscription_id", (q) =>
        q.eq("stripe_subscription_id", args.stripeSubscriptionId),
      )
      .take(MAX_SUBSCRIPTION_PAUSE_ROWS);
    const canceledAt = args.canceledAt ?? Date.now();
    let canceledCount = 0;
    for (const row of rows) {
      if (row.status !== "scheduled") continue;
      await ctx.db.patch(row._id, {
        status: "canceled",
        canceled_at: canceledAt,
        updated_at: canceledAt,
      });
      canceledCount += 1;
    }
    return { canceledCount };
  },
});

/** Called from the Stripe webhook once the paused subscription has ended. */
export const markPauseEffective = mutation({
  args: {
    serviceKey: v.string(),
    stripeSubscriptionId: v.string(),
    pausedAt: v.optional(v.number()),
  },
  returns: v.object({ updatedCount: v.number() }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const rows = await ctx.db
      .query("subscription_pauses")
      .withIndex("by_stripe_subscription_id", (q) =>
        q.eq("stripe_subscription_id", args.stripeSubscriptionId),
      )
      .take(MAX_SUBSCRIPTION_PAUSE_ROWS);
    const pausedAt = args.pausedAt ?? Date.now();
    let updatedCount = 0;
    for (const row of rows) {
      if (row.status !== "scheduled") continue;
      await ctx.db.patch(row._id, {
        status: "paused",
        paused_at: pausedAt,
        updated_at: pausedAt,
      });
      updatedCount += 1;
    }
    return { updatedCount };
  },
});

export const getLatestPauseForUser = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
  },
  returns: v.union(subscriptionPauseValidator, v.null()),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await latestPauseForUser(ctx, args.userId, () => true);
    return row ? toSubscriptionPause(row) : null;
  },
});

export const getActivePauseForUser = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
  },
  returns: v.union(subscriptionPauseValidator, v.null()),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await latestPauseForUser(ctx, args.userId, (candidate) =>
      ACTIVE_PAUSE_STATUSES.has(candidate.status),
    );
    return row ? toSubscriptionPause(row) : null;
  },
});

/** Authenticated read for the account settings UI. */
export const getMyActivePause = query({
  args: {},
  returns: v.union(subscriptionPauseValidator, v.null()),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    const row = await latestPauseForUser(ctx, identity.subject, (candidate) =>
      ACTIVE_PAUSE_STATUSES.has(candidate.status),
    );
    return row ? toSubscriptionPause(row) : null;
  },
});

export const listDueResumes = query({
  args: {
    serviceKey: v.string(),
    now: v.number(),
    limit: v.optional(v.number()),
  },
  returns: v.array(subscriptionPauseValidator),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const limit = Math.max(1, Math.min(args.limit ?? MAX_DUE_RESUMES, 200));

    const due: Doc<"subscription_pauses">[] = [];
    for (const status of ["paused", "scheduled"] as const) {
      const rows = await ctx.db
        .query("subscription_pauses")
        .withIndex("by_status_resume_at", (q) =>
          q.eq("status", status).lte("resume_at", args.now),
        )
        .order("asc")
        .take(limit);
      due.push(...rows);
    }

    // Recover claims abandoned by a crashed worker.
    const staleClaims = await ctx.db
      .query("subscription_pauses")
      .withIndex("by_status_resume_at", (q) =>
        q.eq("status", "resuming").lte("resume_at", args.now),
      )
      .order("asc")
      .take(limit);
    for (const row of staleClaims) {
      if (
        row.resume_claimed_at !== undefined &&
        args.now - row.resume_claimed_at >= STALE_RESUME_CLAIM_MS
      ) {
        due.push(row);
      }
    }

    return due
      .sort((a, b) => a.resume_at - b.resume_at)
      .slice(0, limit)
      .map(toSubscriptionPause);
  },
});

/**
 * Atomically claim a pause for resumption. Returns null when another worker
 * already owns it or the pause is no longer resumable.
 */
export const claimResume = mutation({
  args: {
    serviceKey: v.string(),
    pauseId: v.id("subscription_pauses"),
    now: v.number(),
    /** User-initiated resumes ignore the automatic retry budget. */
    manual: v.optional(v.boolean()),
    maxAttempts: v.number(),
  },
  returns: v.union(
    v.object({
      ...subscriptionPauseValidator.fields,
      resumeCreateKey: v.optional(v.string()),
      resumeCreatePaymentMethodId: v.optional(v.string()),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const row = await ctx.db.get(args.pauseId);
    if (!row) return null;

    const staleClaim =
      row.status === "resuming" &&
      row.resume_claimed_at !== undefined &&
      args.now - row.resume_claimed_at >= STALE_RESUME_CLAIM_MS;
    if (!RESUMABLE_PAUSE_STATUSES.has(row.status) && !staleClaim) {
      return null;
    }
    if (await isUserDeletionFenced(ctx.db, row.user_id)) {
      await ctx.db.patch(row._id, {
        status: "canceled",
        canceled_at: args.now,
        resume_claimed_at: undefined,
        updated_at: args.now,
      });
      return null;
    }
    if (
      !args.manual &&
      (await hasActiveBillingSuspension(ctx.db, row.user_id))
    ) {
      const replayUntil = resumeReplayUntil(row);
      if (replayUntil !== undefined && args.now < replayUntil) {
        // Keep a live saved-card create key recoverable by cron if the
        // suspension lifts within its replay window, while deferring it out
        // of the front of the due queue.
        await ctx.db.patch(row._id, {
          status: claimOriginStatus(row),
          resume_at: Math.max(row.resume_at, args.now + 60 * 60 * 1000),
          ...releasedClaimFields,
          last_resume_error: "account_suspended",
          updated_at: args.now,
        });
        return null;
      }
      await ctx.db.patch(row._id, {
        status: "resume_failed",
        ...releasedClaimFields,
        last_resume_error: "account_suspended",
        updated_at: args.now,
      });
      return null;
    }
    const origin = claimOriginStatus(row);
    const chargeAttempts = chargeAttemptCount(row);
    if (!args.manual) {
      if (row.resume_at > args.now) return null;
      if (origin === "resume_failed") {
        // A terminal failure is never re-enabled automatically. Return an
        // abandoned manual claim to it so it no longer looks in flight.
        if (staleClaim) {
          await ctx.db.patch(row._id, {
            status: "resume_failed",
            ...releasedClaimFields,
            updated_at: args.now,
          });
        }
        return null;
      }
      // An exhausted budget still lets automatic resume reconcile a stale
      // claim or an unresolved create; `beginSavedCardResumeAttempt` refuses
      // another charge.
      if (
        !staleClaim &&
        chargeAttempts >= args.maxAttempts &&
        row.resume_create_key === undefined
      )
        return null;
    }

    // resume_attempt_count is the claim sequence (fencing token and cron
    // idempotency scope). Charges are counted separately when attempted.
    await ctx.db.patch(row._id, {
      status: "resuming",
      resume_claimed_at: args.now,
      resume_claim_version: DELETION_COORDINATED_RESUME_CLAIM_VERSION,
      resume_side_effect_authorized_at: undefined,
      resume_claim_origin_status: origin,
      resume_charge_attempt_count: chargeAttempts,
      last_resume_attempt_at: args.now,
      resume_attempt_count: row.resume_attempt_count + 1,
      updated_at: args.now,
    });

    const claimed = await ctx.db.get(row._id);
    return claimed
      ? {
          ...toSubscriptionPause(claimed),
          resumeCreateKey: claimed.resume_create_key,
          resumeCreatePaymentMethodId: claimed.resume_create_payment_method_id,
        }
      : null;
  },
});

/**
 * Establish the deletion barrier before any Stripe reads or writes occur.
 * Convex serializes this mutation with deletion-fence creation: either the
 * claim is authorized and deletion waits, or deletion fences the user and the
 * claim is canceled.
 */
export const authorizeResumeSideEffect = mutation({
  args: {
    serviceKey: v.string(),
    pauseId: v.id("subscription_pauses"),
    resumeClaimedAt: v.number(),
    resumeAttemptCount: v.number(),
    authorizedAt: v.number(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await ctx.db.get(args.pauseId);
    if (
      !row ||
      row.status !== "resuming" ||
      row.resume_claim_version !== DELETION_COORDINATED_RESUME_CLAIM_VERSION ||
      row.resume_claimed_at !== args.resumeClaimedAt ||
      row.resume_attempt_count !== args.resumeAttemptCount
    ) {
      return false;
    }

    if (await isUserDeletionFenced(ctx.db, row.user_id)) {
      await ctx.db.patch(row._id, {
        status: "canceled",
        canceled_at: args.authorizedAt,
        resume_claimed_at: undefined,
        resume_claim_version: undefined,
        resume_side_effect_authorized_at: undefined,
        updated_at: args.authorizedAt,
      });
      return false;
    }

    await ctx.db.patch(row._id, {
      resume_side_effect_authorized_at: args.authorizedAt,
      updated_at: args.authorizedAt,
    });
    return true;
  },
});

/**
 * Persist the idempotency key of a customer-confirmed subscription create
 * before it is sent. Reuse an unresolved request until Stripe confirms its outcome,
 * so an ambiguous earlier request can never be duplicated. Only call this
 * after a Stripe history read under the same claim found no pending or paid
 * subscription for the pause. Returns null when the claim was lost.
 */
export const reserveManualResumeRequest = mutation({
  args: {
    serviceKey: v.string(),
    pauseId: v.id("subscription_pauses"),
    resumeClaimedAt: v.number(),
    resumeAttemptCount: v.number(),
    now: v.number(),
    terminalRequestKey: v.optional(v.string()),
  },
  returns: v.union(
    v.object({
      idempotencyKey: v.string(),
      requestedAt: v.number(),
      until: v.number(),
      /** Minted by this call; never sent to Stripe before. */
      fresh: v.boolean(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await ctx.db.get(args.pauseId);
    if (!holdsAuthorizedClaim(row, args)) return null;

    const until = resumeReplayUntil(row);
    if (
      until !== undefined &&
      args.terminalRequestKey !== row.resume_create_key &&
      row.resume_create_key !== undefined &&
      row.resume_create_requested_at !== undefined
    ) {
      return {
        idempotencyKey: row.resume_create_key,
        requestedAt: row.resume_create_requested_at,
        until,
        fresh: false,
      };
    }

    // The claim sequence is monotonic, so this key is never reused.
    const idempotencyKey = `pause_resume_manual:${row._id}:${row.resume_attempt_count}`;
    await ctx.db.patch(row._id, {
      ...clearedCreateRequestFields,
      resume_create_key: idempotencyKey,
      resume_create_requested_at: args.now,
      updated_at: args.now,
    });
    return {
      idempotencyKey,
      requestedAt: args.now,
      until: args.now + MANUAL_RESUME_REQUEST_HORIZON_MS,
      fresh: true,
    };
  },
});

const savedCardRequestFields = {
  idempotencyKey: v.string(),
  paymentMethodId: v.string(),
  chargeAttemptCount: v.number(),
};

/**
 * Count a saved-card charge and pin its exact request (key, card, charge
 * number) immediately before the automatic create is sent. An unresolved
 * saved-card request is handed back unchanged for reissue under its original
 * key while Stripe still replays it, without counting another charge. Refuses
 * while any other create may be unresolved or once the automatic budget is
 * spent, so reconciling a crashed claim never grants another charge.
 */
export const beginSavedCardResumeAttempt = mutation({
  args: {
    serviceKey: v.string(),
    pauseId: v.id("subscription_pauses"),
    resumeClaimedAt: v.number(),
    resumeAttemptCount: v.number(),
    maxAttempts: v.number(),
    now: v.number(),
    terminalRequestKey: v.optional(v.string()),
    /** Required to reserve a new charge; a reissue uses the pinned card. */
    paymentMethodId: v.optional(v.string()),
  },
  returns: v.union(
    v.object({ status: v.literal("reserved"), ...savedCardRequestFields }),
    v.object({ status: v.literal("replay"), ...savedCardRequestFields }),
    v.object({
      status: v.literal("request_pending"),
      until: v.number(),
    }),
    v.object({ status: v.literal("exhausted") }),
    v.object({ status: v.literal("claim_lost") }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await ctx.db.get(args.pauseId);
    if (!holdsAuthorizedClaim(row, args))
      return { status: "claim_lost" as const };

    const until = resumeReplayUntil(row);
    if (
      until !== undefined &&
      args.terminalRequestKey !== row.resume_create_key
    ) {
      const replay = replayableSavedCardRequest(row, args.now);
      return replay
        ? { status: "replay" as const, ...replay }
        : { status: "request_pending" as const, until };
    }
    const charges = chargeAttemptCount(row);
    if (
      row.resume_claim_origin_status === "resume_failed" ||
      charges >= args.maxAttempts
    ) {
      return { status: "exhausted" as const };
    }
    // A caller that cannot pin its card (including an older worker during a
    // deploy) sends nothing; its claim expires and is reconciled.
    if (args.paymentMethodId === undefined) {
      return { status: "claim_lost" as const };
    }

    const request = {
      idempotencyKey: `${SAVED_CARD_REQUEST_KEY_PREFIX}${row._id}:${row.resume_attempt_count}`,
      paymentMethodId: args.paymentMethodId,
      chargeAttemptCount: charges + 1,
    };
    await ctx.db.patch(row._id, {
      resume_create_key: request.idempotencyKey,
      resume_create_requested_at: args.now,
      resume_create_payment_method_id: request.paymentMethodId,
      resume_create_charge_attempt_count: request.chargeAttemptCount,
      resume_charge_attempt_count: request.chargeAttemptCount,
      updated_at: args.now,
    });
    return { status: "reserved" as const, ...request };
  },
});

export const markResumeSucceeded = mutation({
  args: {
    serviceKey: v.string(),
    pauseId: v.id("subscription_pauses"),
    resumedStripeSubscriptionId: v.string(),
    resumedAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const resumedAt = args.resumedAt ?? Date.now();
    await ctx.db.patch(args.pauseId, {
      status: "resumed",
      resumed_at: resumedAt,
      resumed_stripe_subscription_id: args.resumedStripeSubscriptionId,
      last_resume_error: undefined,
      ...releasedClaimFields,
      updated_at: resumedAt,
    });
    return null;
  },
});

const resumeFailureResultValidator = v.object({
  /** The write applied; false when the claim, or its request, was lost. */
  applied: v.boolean(),
  /** Automatic resume will try this pause again on its own. */
  retryScheduled: v.boolean(),
});
const RESUME_FAILURE_NOT_APPLIED = {
  applied: false,
  retryScheduled: false,
} as const;

export const markResumeFailed = mutation({
  args: {
    serviceKey: v.string(),
    pauseId: v.id("subscription_pauses"),
    error: v.optional(v.string()),
    /** A saved-card create that Stripe definitively rejected. */
    rejectedChargeKey: v.optional(v.string()),
    /** Apply only while this exact claim still holds the pause. */
    claim: v.optional(
      v.object({ claimedAt: v.number(), attemptCount: v.number() }),
    ),
    /**
     * With `claim`: a request a Stripe object proved terminal. Cleared only
     * while it is still the pending one; any other request is kept.
     */
    resolvedCreateKey: v.optional(v.string()),
    /**
     * Release a claim that made no charge (opening a hosted invoice, a
     * conflict or a deferral). Only the exact claim may release it; the pause
     * returns to the status recorded when the claim was first taken.
     */
    unchargedClaim: v.optional(
      v.object({
        claimedAt: v.number(),
        attemptCount: v.number(),
        /** Fallback for claims taken before their origin was recorded. */
        restoreScheduled: v.optional(v.boolean()),
        /** Clears the exact request after confirming its Stripe object or a definitive rejection. */
        resolvedCreateKey: v.optional(v.string()),
      }),
    ),
    /** When set, the pause stays resumable and is retried at this time. */
    retryAt: v.optional(v.number()),
    failedAt: v.optional(v.number()),
  },
  returns: resumeFailureResultValidator,
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const failedAt = args.failedAt ?? Date.now();
    const released = args.unchargedClaim;
    if (released) {
      const row = await ctx.db.get(args.pauseId);
      if (
        row?.status !== "resuming" ||
        row.resume_claimed_at !== released.claimedAt ||
        row.resume_attempt_count !== released.attemptCount
      ) {
        return RESUME_FAILURE_NOT_APPLIED;
      }
      const origin =
        row.resume_claim_origin_status ??
        (released.restoreScheduled
          ? "scheduled"
          : args.retryAt === undefined
            ? "resume_failed"
            : "paused");
      // A terminal failure stays terminal and keeps its time, whatever the
      // caller asked: only the customer may restart it.
      const retryAt = origin === "resume_failed" ? undefined : args.retryAt;
      await ctx.db.patch(row._id, {
        status: origin,
        ...(retryAt !== undefined && { resume_at: retryAt }),
        ...(released.resolvedCreateKey !== undefined &&
          released.resolvedCreateKey === row.resume_create_key &&
          clearedCreateRequestFields),
        last_resume_error: normalizeResumeError(args.error),
        ...releasedClaimFields,
        updated_at: failedAt,
      });
      return { applied: true, retryScheduled: origin !== "resume_failed" };
    }
    let clearsRequest = args.rejectedChargeKey !== undefined;
    if (args.rejectedChargeKey !== undefined || args.claim !== undefined) {
      const row = await ctx.db.get(args.pauseId);
      if (
        row?.status !== "resuming" ||
        (args.rejectedChargeKey !== undefined &&
          row.resume_create_key !== args.rejectedChargeKey) ||
        (args.claim !== undefined &&
          (row.resume_claimed_at !== args.claim.claimedAt ||
            row.resume_attempt_count !== args.claim.attemptCount))
      )
        return RESUME_FAILURE_NOT_APPLIED;
      clearsRequest ||=
        args.claim !== undefined &&
        args.resolvedCreateKey !== undefined &&
        args.resolvedCreateKey === row.resume_create_key;
    }
    const retryScheduled = args.retryAt !== undefined;
    await ctx.db.patch(args.pauseId, {
      ...(clearsRequest && clearedCreateRequestFields),
      status: retryScheduled ? "paused" : "resume_failed",
      ...(args.retryAt !== undefined && { resume_at: args.retryAt }),
      last_resume_error: normalizeResumeError(args.error),
      ...releasedClaimFields,
      updated_at: failedAt,
    });
    return { applied: true, retryScheduled };
  },
});

/**
 * Operator-only release of an unresolved create after Stripe confirmed that
 * every request under its key ended without creating a subscription or
 * collecting payment.
 *
 * Applies only to the exact authorized, unexpired claim taken after the
 * key's replay horizon and drain margin, by server time, so no sender can
 * still dispatch the key and the operator's Stripe read postdates them all.
 * A released final saved-card charge fails terminally (only the customer may
 * restart it); otherwise the pause returns to its prior status. The spent
 * charge count is kept either way.
 */
export const releaseVerifiedResumeRequest = mutation({
  args: {
    serviceKey: v.string(),
    pauseId: v.id("subscription_pauses"),
    resumeClaimedAt: v.number(),
    resumeAttemptCount: v.number(),
    createKey: v.string(),
  },
  returns: v.union(
    v.object({ applied: v.literal(true), status: claimOriginStatusValidator }),
    v.object({
      applied: v.literal(false),
      reason: v.union(
        v.literal("claim_not_held"),
        v.literal("claim_stale"),
        v.literal("key_mismatch"),
        v.literal("replay_window_open"),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const now = Date.now();
    const row = await ctx.db.get(args.pauseId);
    if (!holdsAuthorizedClaim(row, args)) {
      return { applied: false as const, reason: "claim_not_held" as const };
    }
    if (
      args.resumeClaimedAt > now ||
      now - args.resumeClaimedAt >= STALE_RESUME_CLAIM_MS
    ) {
      return { applied: false as const, reason: "claim_stale" as const };
    }
    const requestedAt = row.resume_create_requested_at;
    if (row.resume_create_key !== args.createKey || requestedAt === undefined) {
      return { applied: false as const, reason: "key_mismatch" as const };
    }
    const cutoff =
      requestedAt + MANUAL_RESUME_REQUEST_HORIZON_MS + RESUME_REQUEST_DRAIN_MS;
    if (args.resumeClaimedAt < cutoff) {
      return { applied: false as const, reason: "replay_window_open" as const };
    }

    const origin = row.resume_claim_origin_status ?? "paused";
    const budgetSpent = chargeAttemptCount(row) >= PAUSE_RESUME_MAX_ATTEMPTS;
    // Restoring a due pause whose budget is spent would leave cron listing a
    // pause it can never claim.
    const status: ClaimOriginStatus =
      origin === "resume_failed" || budgetSpent ? "resume_failed" : origin;
    await ctx.db.patch(row._id, {
      status,
      ...clearedCreateRequestFields,
      ...(status === "resume_failed" &&
        origin !== "resume_failed" && {
          last_resume_error: row.last_resume_error ?? ATTEMPTS_EXHAUSTED_ERROR,
        }),
      ...releasedClaimFields,
      updated_at: now,
    });
    return { applied: true as const, status };
  },
});

/** The customer already has another live subscription; nothing to resume. */
export const markPauseSuperseded = mutation({
  args: {
    serviceKey: v.string(),
    pauseId: v.id("subscription_pauses"),
    stripeSubscriptionId: v.optional(v.string()),
    supersededAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const supersededAt = args.supersededAt ?? Date.now();
    await ctx.db.patch(args.pauseId, {
      status: "superseded",
      resumed_stripe_subscription_id: args.stripeSubscriptionId,
      ...releasedClaimFields,
      updated_at: supersededAt,
    });
    return null;
  },
});

/**
 * Whether a pause resume for this Stripe customer could still create a
 * subscription: an unresolved manual create, or a claim
 * in progress (live, or stale on a due pause that cron will reconcile).
 * Regular checkout must not hand out a link while this is unresolved.
 */
export const getResumePurchaseState = query({
  args: {
    serviceKey: v.string(),
    stripeCustomerId: v.string(),
    now: v.number(),
  },
  returns: v.union(
    v.literal("no_pause"),
    v.literal("in_progress"),
    v.literal("check_stripe"),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const rows = ctx.db
      .query("subscription_pauses")
      .withIndex("by_stripe_customer_requested", (q) =>
        q.eq("stripe_customer_id", args.stripeCustomerId),
      )
      .order("desc");
    let hasPause = false;
    for await (const row of rows) {
      hasPause = true;
      if (!ACTIVE_PAUSE_STATUSES.has(row.status)) continue;
      if (row.resume_create_key !== undefined) return "in_progress" as const;
      if (
        row.status === "resuming" &&
        ((row.resume_claimed_at ?? 0) + STALE_RESUME_CLAIM_MS > args.now ||
          row.resume_at <= args.now)
      )
        return "in_progress" as const;
    }
    return hasPause ? ("check_stripe" as const) : ("no_pause" as const);
  },
});

/** Remove retained pause state during coordinated organization teardown. */
export const deleteForDeletedOrganization = mutation({
  args: {
    serviceKey: v.string(),
    organizationId: v.string(),
  },
  returns: v.object({
    deletedCount: v.number(),
    hasMore: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const rows = await ctx.db
      .query("subscription_pauses")
      .withIndex("by_organization_requested", (q) =>
        q.eq("organization_id", args.organizationId),
      )
      .take(MAX_SUBSCRIPTION_PAUSE_ROWS + 1);
    const batch = rows.slice(0, MAX_SUBSCRIPTION_PAUSE_ROWS);
    for (const row of batch) {
      await ctx.db.delete(row._id);
    }
    return {
      deletedCount: batch.length,
      hasMore: rows.length > MAX_SUBSCRIPTION_PAUSE_ROWS,
    };
  },
});
