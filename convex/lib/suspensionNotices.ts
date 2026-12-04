import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "./serviceFunctions";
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
