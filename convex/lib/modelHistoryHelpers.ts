import type { MutationCtx } from "./serviceFunctions";

/** Clears leftover pilot content (see `model_history` in the schema) after an edit. */
export async function invalidateModelHistory(ctx: MutationCtx, chatId: string) {
  const row = await ctx.db
    .query("model_history")
    .withIndex("by_chat_id", (q) => q.eq("chat_id", chatId))
    .unique();
  if (row)
    await ctx.db.patch(row._id, {
      revision: row.revision + 1,
      payload: undefined,
    });
}

/** True when it deleted the chat's row. */
export async function deleteModelHistory(
  ctx: MutationCtx,
  chatId: string,
): Promise<boolean> {
  const row = await ctx.db
    .query("model_history")
    .withIndex("by_chat_id", (q) => q.eq("chat_id", chatId))
    .unique();
  if (row) await ctx.db.delete(row._id);
  return row !== null;
}
