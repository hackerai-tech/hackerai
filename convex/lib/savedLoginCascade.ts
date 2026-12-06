import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "./serviceFunctions";

export const SAVED_LOGIN_DELETE_BATCH_SIZE = 50;

/**
 * Deletes one batch of a project's saved logins during project deletion.
 * Returns true while rows remain, so the caller reschedules before deleting
 * the project row. Safe to repeat.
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
    await ctx.db.delete(row._id);
  }
  return rows.length > SAVED_LOGIN_DELETE_BATCH_SIZE;
}
