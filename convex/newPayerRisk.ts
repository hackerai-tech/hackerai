import { v } from "convex/values";
import { query } from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";
import {
  NEW_PAYER_FREE_USE_WINDOW_MS,
  NEW_PAYER_SCORE_DELAY_MS,
} from "../lib/abuse/new-payer-risk";

/**
 * Bounds one read (Convex caps bytes read per query). Heavy users log a few
 * hundred requests a day; past this the totals are lower bounds and
 * `truncated` says so.
 */
const MAX_FIRST_DAY_ROWS = 2_000;

/**
 * Usage counts for a new payer's risk score: whether the user had any usage in
 * the week before paying, and their AI cost and distinct chats in the first day
 * after. Reads usage ledger rows only, never message content.
 */
export const usageSummary = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    paidAt: v.number(),
  },
  returns: v.object({
    usedBeforePaying: v.boolean(),
    firstDayCostDollars: v.number(),
    firstDayChats: v.number(),
    truncated: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const before = await ctx.db
      .query("usage_logs")
      .withIndex("by_user", (q) =>
        q
          .eq("user_id", args.userId)
          .gte("_creationTime", args.paidAt - NEW_PAYER_FREE_USE_WINDOW_MS)
          .lt("_creationTime", args.paidAt),
      )
      .first();

    const firstDay = await ctx.db
      .query("usage_logs")
      .withIndex("by_user", (q) =>
        q
          .eq("user_id", args.userId)
          .gte("_creationTime", args.paidAt)
          .lt("_creationTime", args.paidAt + NEW_PAYER_SCORE_DELAY_MS),
      )
      .take(MAX_FIRST_DAY_ROWS + 1);

    const rows = firstDay.slice(0, MAX_FIRST_DAY_ROWS);
    const chats = new Set<string>();
    let cost = 0;
    for (const row of rows) {
      if (Number.isFinite(row.cost_dollars)) cost += row.cost_dollars;
      if (row.chat_id) chats.add(row.chat_id);
    }

    return {
      usedBeforePaying: before !== null,
      firstDayCostDollars: cost,
      firstDayChats: chats.size,
      truncated: firstDay.length > MAX_FIRST_DAY_ROWS,
    };
  },
});
