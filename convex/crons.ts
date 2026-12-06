import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { internalAction } from "./lib/serviceFunctions";
import { v } from "convex/values";
import { NEW_PAYER_REVIEW_RETENTION_MS } from "./newPayerReviews";
import {
  SAVED_LOGIN_PURGE_BATCH_SIZE,
  SAVED_LOGIN_STALE_TTL_MS,
} from "./savedLogins";

const FEEDBACK_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

export const runPurge = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (let i = 0; i < 10; i++) {
      const { deletedCount } = await ctx.runMutation(
        internal.fileStorage.purgeExpiredUnattachedFiles,
        { cutoffTimeMs: cutoff, limit: 100 },
      );
      if (deletedCount === 0) break;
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
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const limit = 100;
    let lastDeletedCount = 0;
    for (let i = 0; i < 10; i++) {
      const { deletedCount } = await ctx.runMutation(
        internal.extraUsage.purgeOldProcessedWebhooks,
        { cutoffTimeMs: cutoff, limit },
      );
      lastDeletedCount = deletedCount;
      if (deletedCount < limit) break;
    }
    if (lastDeletedCount === limit) {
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
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const limit = 100;
    let lastDeletedCount = 0;
    for (let i = 0; i < 10; i++) {
      const { deletedCount } = await ctx.runMutation(
        internal.localSandbox.purgeStaleDisconnectedConnections,
        { cutoffTimeMs: cutoff, limit },
      );
      lastDeletedCount = deletedCount;
      if (deletedCount < limit) break;
    }
    if (lastDeletedCount === limit) {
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
    const cutoff = Date.now() - FEEDBACK_RETENTION_MS;
    const limit = 100;
    let lastDeletedCount = 0;
    for (let i = 0; i < 10; i++) {
      const { deletedCount } = await ctx.runMutation(
        internal.feedback.purgeOldFeedback,
        { cutoffTimeMs: cutoff, limit },
      );
      lastDeletedCount = deletedCount;
      if (deletedCount < limit) break;
    }
    if (lastDeletedCount === limit) {
      await ctx.scheduler.runAfter(0, internal.crons.runOldFeedbackPurge, {});
    }
    return null;
  },
});

/**
 * Delete new-payer review receipts past their retention. Same batching and
 * follow-up scheduling as the purges above.
 */
export const runNewPayerReviewPurge = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const cutoff = Date.now() - NEW_PAYER_REVIEW_RETENTION_MS;
    const limit = 100;
    let lastDeletedCount = 0;
    for (let i = 0; i < 10; i++) {
      const { deletedCount } = await ctx.runMutation(
        internal.newPayerReviews.purgeExpired,
        { cutoffTimeMs: cutoff, limit },
      );
      lastDeletedCount = deletedCount;
      if (deletedCount < limit) break;
    }
    if (lastDeletedCount === limit) {
      await ctx.scheduler.runAfter(
        0,
        internal.crons.runNewPayerReviewPurge,
        {},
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
    const cutoff = Date.now() - SAVED_LOGIN_STALE_TTL_MS;
    const limit = SAVED_LOGIN_PURGE_BATCH_SIZE;
    let lastDeletedCount = 0;
    for (let i = 0; i < 10; i++) {
      const { deletedCount } = await ctx.runMutation(
        internal.savedLogins.purgeStale,
        { cutoffTimeMs: cutoff, limit },
      );
      lastDeletedCount = deletedCount;
      if (deletedCount < limit) break;
    }
    if (lastDeletedCount === limit) {
      await ctx.scheduler.runAfter(
        0,
        internal.crons.runStaleSavedLoginsPurge,
        {},
      );
    }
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
  "purge saved logins unused for 90d",
  { hours: 24 },
  internal.crons.runStaleSavedLoginsPurge,
  {},
);

export default crons;
