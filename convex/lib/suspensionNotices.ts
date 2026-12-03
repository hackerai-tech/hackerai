import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "./serviceFunctions";
import {
  isSuspensionNoticeCategory,
  suspensionNoticeConfigured,
} from "../../lib/suspension-notice-mail";

/**
 * Queue the ban email for a suspension that just became active. A row that
 * already has a notice keeps it, so webhook retries and reactivations of the
 * same source never send a second email.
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
