import type { MutationCtx } from "./serviceFunctions";

/** Drops the sidebar step of a run that ended or whose chat is going away. */
export async function deleteActiveRunStep(
  ctx: MutationCtx,
  chatId: string,
): Promise<boolean> {
  const row = await ctx.db
    .query("active_run_steps")
    .withIndex("by_chat_id", (q) => q.eq("chat_id", chatId))
    .unique();
  if (!row) return false;
  await ctx.db.delete(row._id);
  return true;
}
