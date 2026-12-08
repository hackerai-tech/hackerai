import { paginationOptsValidator } from "convex/server";
import { getDocumentSize, v } from "convex/values";
import { query } from "./lib/serviceFunctions";
import { validateServiceKey } from "./lib/utils";
import { extractMessageTextWithCoverage } from "./lib/messageText";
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
 * in the first day after. `firstDayRecords` counts those server-written usage
 * records by mode (`unknown` when a record names neither) for the private
 * review report; it shows recorded platform use, not what any request did,
 * and is optional so workers tolerate deployments that predate it. Returns
 * counts only, never message content.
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
    firstDayRecords: v.optional(
      v.object({ ask: v.number(), agent: v.number(), unknown: v.number() }),
    ),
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
    const records = { ask: 0, agent: 0, unknown: 0 };
    let cost = 0;
    for (const row of rows) {
      if (Number.isFinite(row.cost_dollars)) cost += row.cost_dollars;
      if (row.chat_id) chats.add(row.chat_id);
      // `/api/chat` has served both modes, so only an explicit mode or an
      // Agent-only endpoint classifies a record.
      const mode =
        row.mode ??
        (row.endpoint === "/api/agent" || row.endpoint === "/api/agent-long"
          ? "agent"
          : "unknown");
      records[mode]++;
    }

    return {
      usedBeforePaying: before !== null,
      firstDayCostDollars: cost,
      firstDayChats: chats.size,
      truncated: firstDay.length > MAX_FIRST_DAY_ROWS,
      firstDayRecords: records,
    };
  },
});

/** Text messages returned for one review. */
const MAX_REVIEW_MESSAGES = 120;
/**
 * Per-message text limits. The scheduled review's prompt budget is small, so
 * it clips each message. The explanation of a flagged account reads each
 * message up to four times longer, so one long request does not leave its
 * coverage partial, and stops at its whole prompt budget (MAX_EXPLANATION_CHARS
 * in lib/abuse/new-payer-explain.ts).
 */
const REVIEW_READS = {
  review: { messageChars: 4_000, totalChars: Number.POSITIVE_INFINITY },
  explanation: { messageChars: 16_000, totalChars: 500_000 },
} as const;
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
 * payment through the day after, oldest first, for the AI review of
 * accounts the risk score selects. Copied and hidden messages, tool, reasoning
 * and file parts, and chats being deleted are left out. The caller redacts
 * the text before any model sees it and stores only the review's labels.
 */
export const reviewMessages = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    paidAt: v.number(),
    /** Absent for the scheduled review; see REVIEW_READS. */
    read: v.optional(v.literal("explanation")),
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
    const limits = REVIEW_READS[args.read ?? "review"];

    const messages: { role: "user" | "assistant"; text: string }[] = [];
    const chatDeleting = new Map<string, boolean>();
    let bytesRead = 0;
    let charsReturned = 0;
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
      // Forks and branches assign copies to the new chat owner while keeping
      // the original text and role. Exclude those copies from review evidence.
      if (
        message.source_message_id !== undefined ||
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
      const { text, truncated: messageTruncated } =
        extractMessageTextWithCoverage(message.parts, limits.messageChars);
      truncated ||= messageTruncated;
      if (!text) continue;
      if (charsReturned + text.length > limits.totalChars) {
        truncated = true;
        break;
      }
      charsReturned += text.length;
      messages.push({ role: message.role, text });
    }
    return { messages, truncated };
  },
});

const FRAUD_REVIEW_CATEGORIES = [
  "support_confirmed_fraud",
  "dispute_fraudulent",
  "early_fraud_warning",
] as const;

type FraudReviewCategory = (typeof FRAUD_REVIEW_CATEGORIES)[number];
const isFraudReviewCategory = (
  category: string,
): category is FraudReviewCategory =>
  FRAUD_REVIEW_CATEGORIES.some((member) => member === category);

const MAX_FRAUD_COHORT_PAGE = 200;

/**
 * One page of fraud-marked suspensions, newest first, for an operator
 * selecting accounts to study. Pages read at most `numItems` suspensions of
 * any category, so a page can hold fewer rows than requested; follow
 * `continueCursor` until `isDone`. Pass the same `before` on every page to
 * fix the snapshot. Returns account binding, category, status and the
 * Stripe and source references an operator verifies; never reasons, notes or
 * messages.
 */
export const fraudReviewCohort = query({
  args: {
    serviceKey: v.string(),
    paginationOpts: paginationOptsValidator,
    before: v.optional(v.number()),
  },
  returns: v.object({
    page: v.array(
      v.object({
        userId: v.string(),
        category: v.union(
          v.literal("support_confirmed_fraud"),
          v.literal("dispute_fraudulent"),
          v.literal("early_fraud_warning"),
        ),
        status: v.union(v.literal("active"), v.literal("resolved")),
        source: v.union(v.literal("stripe"), v.literal("support")),
        sourceId: v.string(),
        sourceCreatedAt: v.union(v.number(), v.null()),
        stripeCustomerId: v.union(v.string(), v.null()),
        stripeChargeId: v.union(v.string(), v.null()),
        createdAt: v.number(),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const { numItems, cursor } = args.paginationOpts;
    if (
      !Number.isInteger(numItems) ||
      numItems < 1 ||
      numItems > MAX_FRAUD_COHORT_PAGE
    )
      throw new Error(
        `numItems must be an integer from 1 to ${MAX_FRAUD_COHORT_PAGE}`,
      );
    const before = args.before;
    const result = await ctx.db
      .query("user_suspensions")
      .withIndex("by_creation_time", (q) =>
        before === undefined ? q : q.lt("_creationTime", before),
      )
      .order("desc")
      .paginate({ cursor, numItems });

    const page = [];
    for (const row of result.page) {
      if (!isFraudReviewCategory(row.category)) continue;
      page.push({
        userId: row.user_id,
        category: row.category,
        status: row.status,
        source: row.source,
        sourceId: row.source_id,
        sourceCreatedAt: row.source_created_at ?? null,
        stripeCustomerId: row.stripe_customer_id ?? null,
        stripeChargeId: row.stripe_charge_id ?? null,
        createdAt: row.created_at,
      });
    }
    return {
      page,
      isDone: result.isDone,
      continueCursor: result.continueCursor,
    };
  },
});
