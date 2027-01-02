import type { MutationCtx } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { isAgentSteerPart } from "../../lib/chat/agent-steer";

export const AGENT_STEER_SCAN_LIMIT = 100;
// Settled rows stay as tombstones: a worker that was stopped can still save a
// response after the client withdrew one of its steers. A stopped run cannot
// resume, so such a save can only come from a worker still inside the Agent
// run cap (6 hours of runtime, trigger/agent-long.ts) or its 2-minute cleanup.
// Outlive both, so no save can arrive after its tombstone is gone.
export const AGENT_STEER_TOMBSTONE_TTL_MS = 7 * 60 * 60 * 1000;

export const isOpenSteer = (row: Doc<"agent_steers">) =>
  row.settled_at === undefined;

export async function settleSteer(
  ctx: MutationCtx,
  row: Doc<"agent_steers">,
  as: "saved" | "withdrawn",
) {
  const now = Date.now();
  await ctx.db.patch(row._id, {
    [as === "saved" ? "saved_at" : "withdrawn_at"]: now,
    settled_at: now,
  });
}

/**
 * Keeps what the user told a run another way, such as a reply to its question,
 * beside its steers. Settled from the start: no run claims it and it never
 * returns to the queue.
 */
export async function recordRunUserWords(
  ctx: MutationCtx,
  words: {
    id: string;
    chatId: string;
    userId: string;
    runId: string;
    text: string;
  },
) {
  const now = Date.now();
  await ctx.db.insert("agent_steers", {
    id: words.id,
    chat_id: words.chatId,
    user_id: words.userId,
    run_id: words.runId,
    text: words.text,
    created_at: now,
    saved_at: now,
    settled_at: now,
  });
}

/**
 * Chat deletion removes steers with the rest of the chat's content. True
 * when it deleted any, so the caller ends the transaction and deletes again
 * before anything else.
 */
export async function deleteAgentSteersForChat(
  ctx: MutationCtx,
  chatId: string,
): Promise<boolean> {
  const rows = await ctx.db
    .query("agent_steers")
    .withIndex("by_chat_id", (q) => q.eq("chat_id", chatId))
    .take(AGENT_STEER_SCAN_LIMIT);
  for (const row of rows) await ctx.db.delete(row._id);
  return rows.length > 0;
}

async function findSteerRow(
  ctx: MutationCtx,
  args: { chatId: string; userId: string },
  steerId: string,
) {
  const row = await ctx.db
    .query("agent_steers")
    .withIndex("by_steer_id", (q) => q.eq("id", steerId))
    .first();
  return row && row.chat_id === args.chatId && row.user_id === args.userId
    ? row
    : null;
}

/**
 * Before a response is written: a steer the client already withdrew is going
 * back to the queue, so the saved response must not also show it.
 */
export async function withoutWithdrawnSteers(
  ctx: MutationCtx,
  args: { chatId: string; userId: string; parts: unknown[] },
): Promise<unknown[]> {
  if (!args.parts.some(isAgentSteerPart)) return args.parts;
  const kept: unknown[] = [];
  for (const part of args.parts) {
    if (isAgentSteerPart(part)) {
      const row = await findSteerRow(ctx, args, part.data.id);
      if (row?.withdrawn_at !== undefined) continue;
    }
    kept.push(part);
  }
  return kept;
}

/**
 * After a response is written, in the same transaction: each steer it shows
 * is settled as saved, so the client never withdraws and resends it. An open
 * row therefore always means the steer is in no saved response.
 */
export async function retireSavedSteers(
  ctx: MutationCtx,
  args: { chatId: string; userId: string; parts: unknown[] },
) {
  for (const part of args.parts) {
    if (!isAgentSteerPart(part)) continue;
    const row = await findSteerRow(ctx, args, part.data.id);
    if (row && isOpenSteer(row)) await settleSteer(ctx, row, "saved");
  }
}
