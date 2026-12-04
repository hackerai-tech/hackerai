import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "./serviceFunctions";
import { getActiveChatAccessBlockingSuspension } from "./chatAccessSuspensions";
import {
  isSuspensionNoticeCategory,
  suspensionNoticeConfigured,
} from "../../lib/suspension-notice-mail";

/**
 * Queue the ban email in the transaction that activated the row. A row with
 * a notice keeps it, so retries and reactivations of the same source do not
 * enqueue a second email.
 */
export async function queueSuspensionNotice(
  ctx: MutationCtx,
  suspensionId: Id<"user_suspensions">,
) {
  if (!suspensionNoticeConfigured()) return;
  const row = await ctx.db.get(suspensionId);
  if (
    !row ||
    row.status !== "active" ||
    row.notice_status ||
    !isSuspensionNoticeCategory(row.category)
  )
    return;
  await ctx.db.patch(suspensionId, {
    notice_status: "pending",
    notice_attempts: 0,
    notice_updated_at: Date.now(),
  });
  await ctx.scheduler.runAfter(0, internal.suspensionNoticeActions.deliver, {
    suspensionId,
  });
}

const told = (status: string | undefined) =>
  status === "sent" || status === "uncertain";

/**
 * Queue the "account restored" email in the transaction that lifted a ban,
 * when the account was emailed about a ban and no chat-blocking ban remains.
 * One restored email answers every ban email sent before it, so lifting
 * several bans at once, or a retry, queues it once.
 */
export async function queueRestorationNotice(
  ctx: MutationCtx,
  suspensionId: Id<"user_suspensions">,
) {
  if (!suspensionNoticeConfigured()) return;
  const row = await ctx.db.get(suspensionId);
  if (
    !row ||
    row.status !== "resolved" ||
    // A canceled or failed receipt sent nothing, so a later lift may retry.
    (row.restore_notice_status &&
      row.restore_notice_status !== "canceled" &&
      row.restore_notice_status !== "failed") ||
    !isSuspensionNoticeCategory(row.category) ||
    (await getActiveChatAccessBlockingSuspension(ctx, row.user_id))
  )
    return;
  const rows = await ctx.db
    .query("user_suspensions")
    .withIndex("by_user_id", (q) => q.eq("user_id", row.user_id))
    .collect();
  const lastBanEmail = Math.max(
    0,
    ...rows
      .filter((other) => told(other.notice_status))
      .map((other) => other.notice_updated_at ?? 0),
  );
  // Never emailed about a ban: a restored email would be the first they hear.
  if (lastBanEmail === 0) return;
  const lastRestoreEmail = Math.max(
    0,
    ...rows
      .filter(
        (other) =>
          other.restore_notice_status &&
          other.restore_notice_status !== "failed" &&
          other.restore_notice_status !== "canceled",
      )
      .map((other) => other.restore_notice_updated_at ?? 0),
  );
  if (lastRestoreEmail >= lastBanEmail) return;
  await ctx.db.patch(suspensionId, {
    restore_notice_status: "pending",
    // Keep counting: a stale lease timer must not match the new attempt.
    restore_notice_attempts: row.restore_notice_attempts ?? 0,
    restore_notice_error: undefined,
    restore_notice_updated_at: Date.now(),
  });
  await ctx.scheduler.runAfter(0, internal.suspensionNoticeActions.deliver, {
    suspensionId,
    kind: "restoration",
  });
}
