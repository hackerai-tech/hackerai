import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { internalAction } from "./lib/serviceFunctions";
import { v } from "convex/values";
import { NEW_PAYER_REVIEW_RETENTION_MS } from "./newPayerReviews";
import {
  PAYMENT_RISK_SHADOW_PAYMENT_RETENTION_MS,
  PAYMENT_RISK_SHADOW_REVIEW_RETENTION_MS,
} from "./paymentRiskShadow";
import {
  SAVED_LOGIN_PURGE_BATCH_SIZE,
  SAVED_LOGIN_STALE_TTL_MS,
} from "./savedLogins";

const FEEDBACK_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const MAX_PURGE_BATCHES_PER_RUN = 10;
const DEFAULT_PURGE_BATCH_LIMIT = 100;

async function runResumablePurgeBatches<Cursor extends string | number>(
  retentionMs: number,
  initialAfter: Cursor | undefined,
  runBatch: (
    cutoffTimeMs: number,
    limit: number,
    after: Cursor | undefined,
  ) => Promise<{ resumeAfter: Cursor | null }>,
  limit = DEFAULT_PURGE_BATCH_LIMIT,
): Promise<Cursor | null> {
  const cutoffTimeMs = Date.now() - retentionMs;
  let after = initialAfter;
  for (let i = 0; i < MAX_PURGE_BATCHES_PER_RUN; i++) {
    const { resumeAfter } = await runBatch(cutoffTimeMs, limit, after);
    if (resumeAfter === null) return null;
    after = resumeAfter;
  }
  return after ?? null;
}

async function runCountedPurgeBatches(
  retentionMs: number,
  runBatch: (
    cutoffTimeMs: number,
    limit: number,
  ) => Promise<{ deletedCount: number }>,
  limit = DEFAULT_PURGE_BATCH_LIMIT,
): Promise<boolean> {
  const cutoffTimeMs = Date.now() - retentionMs;
  for (let i = 0; i < MAX_PURGE_BATCHES_PER_RUN; i++) {
    const { deletedCount } = await runBatch(cutoffTimeMs, limit);
    if (deletedCount < limit) return false;
  }
  return true;
}

/**
 * Delete unattached files older than a day, up to 10 batches per run.
 * Held files move to the evidence archive. Continue after the last row
 * processed when the batch hits its row or archive budget.
 */
export const runPurge = internalAction({
  args: { after: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const after = await runResumablePurgeBatches(
      24 * 60 * 60 * 1000,
      args.after,
      (cutoffTimeMs, limit, cursor) =>
        ctx.runMutation(internal.fileStorage.purgeExpiredUnattachedFiles, {
          cutoffTimeMs,
          limit,
          after: cursor,
        }),
    );
    if (after !== null) {
      await ctx.scheduler.runAfter(0, internal.crons.runPurge, { after });
    }
    return null;
  },
});

/**
 * Delete processed_webhooks rows older than 7 days. Stripe retries fall within
 * a ~72h window, so anything older is just idempotency dead weight.
 *
 * Processes up to 10 batches per run. If the last batch fills `limit`, more
 * work remains — schedule a follow-up so backlog can't outpace the daily cron.
 */
export const runProcessedWebhooksPurge = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    if (
      await runCountedPurgeBatches(
        7 * 24 * 60 * 60 * 1000,
        (cutoffTimeMs, limit) =>
          ctx.runMutation(internal.extraUsage.purgeOldProcessedWebhooks, {
            cutoffTimeMs,
            limit,
          }),
      )
    ) {
      await ctx.scheduler.runAfter(
        0,
        internal.crons.runProcessedWebhooksPurge,
        {},
      );
    }
    return null;
  },
});

/**
 * Delete disconnected local_sandbox_connections older than 30 days. Keeps
 * recent disconnects around long enough for any UX/support lookups.
 *
 * Processes up to 10 batches per run. If the last batch fills `limit`, more
 * work remains — schedule a follow-up so backlog can't outpace the daily cron.
 */
export const runStaleConnectionsPurge = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    if (
      await runCountedPurgeBatches(
        30 * 24 * 60 * 60 * 1000,
        (cutoffTimeMs, limit) =>
          ctx.runMutation(
            internal.localSandbox.purgeStaleDisconnectedConnections,
            { cutoffTimeMs, limit },
          ),
      )
    ) {
      await ctx.scheduler.runAfter(
        0,
        internal.crons.runStaleConnectionsPurge,
        {},
      );
    }
    return null;
  },
});

/**
 * Delete feedback older than 180 days. Feedback may include user-written detail
 * text, so retain it for product-quality analysis without storing it forever.
 *
 * Processes up to 10 batches per run. If the last batch fills `limit`, more
 * work remains — schedule a follow-up so backlog can't outpace the daily cron.
 */
export const runOldFeedbackPurge = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    if (
      await runCountedPurgeBatches(
        FEEDBACK_RETENTION_MS,
        (cutoffTimeMs, limit) =>
          ctx.runMutation(internal.feedback.purgeOldFeedback, {
            cutoffTimeMs,
            limit,
          }),
      )
    ) {
      await ctx.scheduler.runAfter(0, internal.crons.runOldFeedbackPurge, {});
    }
    return null;
  },
});

/**
 * Delete new-payer review receipts past their retention. Batches resume past
 * receipts kept by an evidence hold, as in runPurge.
 */
export const runNewPayerReviewPurge = internalAction({
  args: { after: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const after = await runResumablePurgeBatches(
      NEW_PAYER_REVIEW_RETENTION_MS,
      args.after,
      (cutoffTimeMs, limit, cursor) =>
        ctx.runMutation(internal.newPayerReviews.purgeExpired, {
          cutoffTimeMs,
          limit,
          after: cursor,
        }),
    );
    if (after !== null) {
      await ctx.scheduler.runAfter(0, internal.crons.runNewPayerReviewPurge, {
        after,
      });
    }
    return null;
  },
});

/**
 * Delete shadow payment-risk rows past their retention: payment rows after
 * 30 days, and review rows after 90 days unless an evidence hold keeps them
 * (batches resume past held rows, as in runPurge).
 */
export const runPaymentRiskShadowPurge = internalAction({
  args: { after: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const paymentsRemain = await runCountedPurgeBatches(
      PAYMENT_RISK_SHADOW_PAYMENT_RETENTION_MS,
      (cutoffTimeMs, limit) =>
        ctx.runMutation(internal.paymentRiskShadow.purgeExpiredPayments, {
          cutoffTimeMs,
          limit,
        }),
    );
    const after = await runResumablePurgeBatches(
      PAYMENT_RISK_SHADOW_REVIEW_RETENTION_MS,
      args.after,
      (cutoffTimeMs, limit, cursor) =>
        ctx.runMutation(internal.paymentRiskShadow.purgeExpiredReviews, {
          cutoffTimeMs,
          limit,
          after: cursor,
        }),
    );
    if (paymentsRemain || after !== null) {
      await ctx.scheduler.runAfter(
        0,
        internal.crons.runPaymentRiskShadowPurge,
        after !== null ? { after } : {},
      );
    }
    return null;
  },
});

/**
 * Delete saved logins unused for SAVED_LOGIN_STALE_TTL_MS, with the same
 * follow-up scheduling as the purges above.
 */
export const runStaleSavedLoginsPurge = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    if (
      await runCountedPurgeBatches(
        SAVED_LOGIN_STALE_TTL_MS,
        (cutoffTimeMs, limit) =>
          ctx.runMutation(internal.savedLogins.purgeStale, {
            cutoffTimeMs,
            limit,
          }),
        SAVED_LOGIN_PURGE_BATCH_SIZE,
      )
    ) {
      await ctx.scheduler.runAfter(
        0,
        internal.crons.runStaleSavedLoginsPurge,
        {},
      );
    }
    return null;
  },
});

/**
 * End evidence holds: delete kept copies and schedule deletion of kept files
 * once their account is no longer held. Bounded per run; the next daily run
 * continues. A failure in one does not stop the other.
 */
export const runEvidenceHoldMaintenance = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const purgeCopies = async () => {
      for (let i = 0; i < 100; i++) {
        const { deleted, extended } = await ctx.runMutation(
          internal.evidenceHolds.purgeExpiredArchive,
          { limit: 16 },
        );
        if (deleted + extended < 16) break;
      }
    };
    const releaseFiles = async () => {
      for (let i = 0; i < 10; i++) {
        const { released, extended } = await ctx.runMutation(
          internal.evidenceHolds.releaseHeldFileDeletions,
          { limit: 100 },
        );
        if (released + extended < 100) break;
      }
    };
    const results = await Promise.allSettled([
      ctx.runMutation(internal.evidenceHolds.indexResolvedHolds, {}),
      purgeCopies(),
      releaseFiles(),
    ]);
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
    return null;
  },
});

const crons = cronJobs();
crons.interval(
  "maintain temporary abuse email queue",
  { minutes: 5 },
  internal.abuseNotifications.resumePaused,
  {},
);

crons.interval(
  "purge orphan files older than 24h",
  { hours: 1 },
  internal.crons.runPurge,
  {},
);

crons.interval(
  "purge processed webhook idempotency rows older than 7d",
  { hours: 24 },
  internal.crons.runProcessedWebhooksPurge,
  {},
);

crons.interval(
  "purge stale disconnected sandbox connections older than 30d",
  { hours: 24 },
  internal.crons.runStaleConnectionsPurge,
  {},
);

crons.interval(
  "purge feedback older than 180d",
  { hours: 24 },
  internal.crons.runOldFeedbackPurge,
  {},
);

crons.interval(
  "purge new payer review receipts older than 90d",
  { hours: 24 },
  internal.crons.runNewPayerReviewPurge,
  {},
);

crons.interval(
  "purge shadow payment-risk rows past retention",
  { hours: 24 },
  internal.crons.runPaymentRiskShadowPurge,
  {},
);

crons.interval(
  "purge saved logins unused for 90d",
  { hours: 24 },
  internal.crons.runStaleSavedLoginsPurge,
  {},
);

crons.interval(
  "end expired evidence holds",
  { hours: 24 },
  internal.crons.runEvidenceHoldMaintenance,
  {},
);

export default crons;
