import { getDocumentSize } from "convex/values";
import type { QueryCtx } from "./serviceFunctions";
import { extractMessageTextWithCoverage } from "./messageText";

/** Text messages returned for one review. */
const MAX_REVIEW_MESSAGES = 120;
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

export type ReviewExcerptMessage = {
  role: "user" | "assistant";
  text: string;
};

/**
 * Visible text of one account's messages created in [from, to), returned
 * oldest first. `newest` keeps the messages closest to `to` when the read
 * stops early; otherwise the oldest are kept. Copied and hidden messages,
 * tool, reasoning and file parts, and chats being deleted or owned by
 * another account are left out. Callers redact the text before any model
 * sees it and store only closed labels.
 */
export async function readReviewMessageExcerpt(
  ctx: QueryCtx,
  args: {
    userId: string;
    from: number;
    to: number;
    keep: "oldest" | "newest";
    asOfCutoff?: boolean;
    messageChars: number;
    totalChars: number;
  },
): Promise<{ messages: ReviewExcerptMessage[]; truncated: boolean }> {
  const messages: ReviewExcerptMessage[] = [];
  const chatDeleting = new Map<string, boolean>();
  let bytesRead = 0;
  let charsReturned = 0;
  let truncated = false;
  for await (const message of ctx.db
    .query("messages")
    .withIndex("by_user_id", (q) =>
      q
        .eq("user_id", args.userId)
        .gte("_creationTime", args.from)
        .lt("_creationTime", args.to),
    )
    .order(args.keep === "newest" ? "desc" : "asc")) {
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
      (args.asOfCutoff && message.is_browser_handoff === true) ||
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
    if (args.asOfCutoff && message.update_time >= args.to) {
      // The original text at payment time is unavailable after an edit.
      truncated = true;
      continue;
    }
    const { text, truncated: messageTruncated } =
      extractMessageTextWithCoverage(message.parts, args.messageChars);
    truncated ||= messageTruncated;
    if (!text) continue;
    if (charsReturned + text.length > args.totalChars) {
      truncated = true;
      break;
    }
    charsReturned += text.length;
    messages.push({ role: message.role, text });
  }
  if (args.keep === "newest") messages.reverse();
  return { messages, truncated };
}
