import { getDocumentSize, v } from "convex/values";
import { query } from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";
import { extractMessageText } from "./lib/messageText";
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
 * Usage counts for a new payer's risk score: whether the user sent or received
 * any message in the week before paying, and their AI cost and distinct chats
 * in the first day after. Returns counts only, never message content.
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

    // Free requests never write usage_logs, so use before paying is any
    // stored message in the window.
    const before = await ctx.db
      .query("messages")
      .withIndex("by_user_id", (q) =>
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

/** Text messages returned for one review. */
const MAX_REVIEW_MESSAGES = 120;
const MAX_REVIEW_MESSAGE_CHARS = 4_000;
/**
 * Stops the scan well inside Convex's per-query read limit. Agent messages can
 * carry large tool output, so the budget counts whole stored documents.
 */
const REVIEW_READ_BYTES = 6 * 1024 * 1024;
/**
 * Distinct chats checked for deletion. Each check is one index read, so this
 * keeps the query far below Convex's per-query index range limit.
 */
const MAX_REVIEW_CHAT_LOOKUPS = 500;

/**
 * Visible text of a new payer's messages from the week before their first
 * payment through the day after, oldest first, for the shadow AI review of
 * accounts the risk score selects. Hidden messages, tool, reasoning and file
 * parts, and chats being deleted are left out. The caller redacts the text
 * before any model sees it and stores only the review's labels.
 */
export const reviewMessages = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    paidAt: v.number(),
  },
  returns: v.object({
    messages: v.array(
      v.object({
        role: v.union(v.literal("user"), v.literal("assistant")),
        text: v.string(),
      }),
    ),
    truncated: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const messages: { role: "user" | "assistant"; text: string }[] = [];
    const chatDeleting = new Map<string, boolean>();
    let bytesRead = 0;
    let truncated = false;
    for await (const message of ctx.db
      .query("messages")
      .withIndex("by_user_id", (q) =>
        q
          .eq("user_id", args.userId)
          .gte("_creationTime", args.paidAt - NEW_PAYER_FREE_USE_WINDOW_MS)
          .lt("_creationTime", args.paidAt + NEW_PAYER_SCORE_DELAY_MS),
      )
      .order("asc")) {
      if (
        messages.length >= MAX_REVIEW_MESSAGES ||
        bytesRead >= REVIEW_READ_BYTES
      ) {
        truncated = true;
        break;
      }
      bytesRead += getDocumentSize(message);
      if (
        message.is_hidden === true ||
        (message.role !== "user" && message.role !== "assistant")
      ) {
        continue;
      }
      let deleting = chatDeleting.get(message.chat_id);
      if (deleting === undefined) {
        if (chatDeleting.size >= MAX_REVIEW_CHAT_LOOKUPS) {
          truncated = true;
          break;
        }
        const chat = await ctx.db
          .query("chats")
          .withIndex("by_chat_id", (q) => q.eq("id", message.chat_id))
          .unique();
        deleting =
          !chat || chat.user_id !== args.userId || !!chat.deletion_started_at;
        chatDeleting.set(message.chat_id, deleting);
      }
      if (deleting) continue;
      const text = extractMessageText(message.parts, MAX_REVIEW_MESSAGE_CHARS);
      if (text) messages.push({ role: message.role, text });
    }
    return { messages, truncated };
  },
});
