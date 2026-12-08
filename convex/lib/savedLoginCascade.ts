import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "./serviceFunctions";

export const SAVED_LOGIN_DELETE_BATCH_SIZE = 50;

type SavedLoginRef = Pick<Doc<"saved_logins">, "_id" | "user_id">;

/** Deletes one saved login's row and envelope. Reads no chat. */
async function deleteRowAndEnvelope(ctx: MutationCtx, row: SavedLoginRef) {
  // One envelope per login; take(2) also removes a stray duplicate.
  const envelopes = await ctx.db
    .query("saved_login_envelopes")
    .withIndex("by_user_and_saved_login", (q) =>
      q.eq("user_id", row.user_id).eq("saved_login_id", row._id),
    )
    .take(2);
  for (const envelope of envelopes) await ctx.db.delete(envelope._id);
  await ctx.db.delete(row._id);
}

/**
 * Deletes one saved login and schedules its removal from the user's chats.
 * The delete reads no chat; the cleanup runs in bounded steps
 * (savedLogins.clearDeletedSavedLoginFromChats). Until it drains, readers
 * skip the stale id: the picker shows only live logins, the first message
 * keeps its valid part and the worker skips a login it cannot load.
 */
export async function deleteSavedLogin(ctx: MutationCtx, row: SavedLoginRef) {
  await deleteRowAndEnvelope(ctx, row);
  await ctx.scheduler.runAfter(
    0,
    internal.savedLogins.clearDeletedSavedLoginFromChats,
    { userId: row.user_id, savedLoginId: row._id, cursor: null },
  );
}

/**
 * Deletes one batch of a project's saved logins during project deletion.
 * Creation caps a project at 5, so one batch normally finishes; returns true
 * while rows remain, so the caller reschedules before deleting the project
 * row. Safe to repeat.
 * No chat can still name these logins, so no chat is read: a project login is
 * only selectable in a chat of its project, moving a chat out of a project
 * clears its selection, and project deletion detaches (and clears) every
 * chat of the project before it calls this.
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
    await deleteRowAndEnvelope(ctx, row);
  }
  return rows.length > SAVED_LOGIN_DELETE_BATCH_SIZE;
}
