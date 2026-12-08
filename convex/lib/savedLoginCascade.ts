import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "./serviceFunctions";

export const SAVED_LOGIN_DELETE_BATCH_SIZE = 50;

/**
 * Deletes one saved login and its envelope, and takes it off every chat that
 * selected it, so a chat's selection only names live logins. A replacement
 * (same user, scope and project) takes its place instead. Every delete path
 * uses this.
 */
export async function deleteSavedLogin(
  ctx: MutationCtx,
  row: Pick<Doc<"saved_logins">, "_id" | "user_id">,
  replacementId?: Id<"saved_logins">,
) {
  // One envelope per login; take(2) also removes a stray duplicate.
  const envelopes = await ctx.db
    .query("saved_login_envelopes")
    .withIndex("by_user_and_saved_login", (q) =>
      q.eq("user_id", row.user_id).eq("saved_login_id", row._id),
    )
    .take(2);
  for (const envelope of envelopes) await ctx.db.delete(envelope._id);
  await ctx.db.delete(row._id);
  // Every array sorts after undefined, so this range is exactly the user's
  // chats with a selection (at most 2 ids each).
  const chats = await ctx.db
    .query("chats")
    .withIndex("by_user_and_saved_logins", (q) =>
      q.eq("user_id", row.user_id).gte("saved_login_ids", []),
    )
    .collect();
  for (const chat of chats) {
    const ids = chat.saved_login_ids ?? [];
    if (!ids.includes(row._id)) continue;
    const next = replacementId
      ? ids.map((id) => (id === row._id ? replacementId : id))
      : ids.filter((id) => id !== row._id);
    await ctx.db.patch(chat._id, {
      saved_login_ids: next.length ? next : undefined,
    });
  }
}

/**
 * Deletes one batch of a project's saved logins during project deletion.
 * Creation caps a project at 5, so one batch normally finishes; returns true
 * while rows remain, so the caller reschedules before deleting the project
 * row. Safe to repeat.
 */
export async function deleteProjectSavedLoginsBatch(
  ctx: MutationCtx,
  userId: string,
  projectId: Id<"projects">,
): Promise<boolean> {
  const rows = await ctx.db
    .query("saved_logins")
    .withIndex("by_user_and_project", (q) =>
      q.eq("user_id", userId).eq("project_id", projectId),
    )
    .take(SAVED_LOGIN_DELETE_BATCH_SIZE + 1);
  for (const row of rows.slice(0, SAVED_LOGIN_DELETE_BATCH_SIZE)) {
    await deleteSavedLogin(ctx, row);
  }
  return rows.length > SAVED_LOGIN_DELETE_BATCH_SIZE;
}
