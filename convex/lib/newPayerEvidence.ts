import { getDocumentSize } from "convex/values";
import type { DatabaseReader } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import {
  MAX_FIRST_DAY_ROWS,
  NEW_PAYER_FREE_USE_WINDOW_MS,
  NEW_PAYER_REVIEW_THRESHOLD,
  NEW_PAYER_SCORE_DELAY_MS,
  usagePoints,
} from "../../lib/abuse/new-payer-risk";
import {
  newPayerAdmissionBucket,
  parseAdmissionPercent,
  parseNewPayerEnforcementTarget,
} from "../../lib/abuse/new-payer-enforcement-policy";
import { isUserDeletionFenced } from "./userDeletionFence";
import { extractMessageText } from "./messageText";

// One extra day for a delayed worker or an unanswered review. Never sliding.
export const evidenceDeadline = (paidAt: number) =>
  paidAt + 2 * NEW_PAYER_SCORE_DELAY_MS;

export async function evidenceEnabled(userId: string) {
  const percent = parseAdmissionPercent(process.env.NEW_PAYER_EVIDENCE_PERCENT);
  if (
    !percent ||
    !parseNewPayerEnforcementTarget(process.env.NEW_PAYER_ENFORCEMENT_TARGET)
  )
    return false;
  return percent === 100 || (await newPayerAdmissionBucket(userId)) < percent;
}

export async function lastRelease(db: DatabaseReader, userId: string) {
  const release = await db
    .query("data_hold_releases")
    .withIndex("by_user_and_released_at", (q) => q.eq("user_id", userId))
    .order("desc")
    .first();
  return release?.released_at ?? 0;
}

export async function currentWindow(
  db: DatabaseReader,
  userId: string,
  now: number,
) {
  const row = await db
    .query("new_payer_enforcements")
    .withIndex("by_user", (q) => q.eq("user_id", userId))
    .first();
  const window = row?.evidence_window;
  if (
    !row ||
    !window ||
    row.target !== process.env.NEW_PAYER_ENFORCEMENT_TARGET ||
    (row.trigger_run_id !== undefined &&
      row.trigger_run_id !== window.run_id) ||
    now >= evidenceDeadline(row.paid_at) ||
    row.enrolled_at <= (await lastRelease(db, userId))
  )
    return null;
  return { paidAt: row.paid_at, window };
}

// Loss is the only time we need a provisional score. This avoids a second
// scheduled job or a write on every usage settlement. Missing usage never
// earns points. Read one bounded prefix per owner in a delete batch.
async function qualifiedWindow(db: DatabaseReader, userId: string) {
  if (!(await evidenceEnabled(userId))) return null;
  const current = await currentWindow(db, userId, Date.now());
  if (!current || (await isUserDeletionFenced(db, userId))) return null;
  const { paidAt, window } = current;
  let cost = 0;
  const chats = new Set<string>();
  const qualifies = () =>
    window.payment_points +
      usagePoints(window.amount_cents, {
        usedBeforePaying: window.used_before,
        firstDayCostDollars: cost,
        firstDayChats: chats.size,
      }) >=
    NEW_PAYER_REVIEW_THRESHOLD;
  if (qualifies()) return paidAt;
  let bytes = 0,
    rows = 0;
  for await (const row of db.query("usage_logs").withIndex("by_user", (q) =>
    q
      .eq("user_id", userId)
      .gte("_creationTime", paidAt)
      .lt("_creationTime", paidAt + NEW_PAYER_SCORE_DELAY_MS),
  )) {
    bytes += getDocumentSize(row);
    if (bytes > 2 * 1024 * 1024) break;
    if (Number.isFinite(row.cost_dollars)) cost += row.cost_dollars;
    if (row.chat_id) chats.add(row.chat_id);
    if (qualifies()) return paidAt;
    if (++rows >= MAX_FIRST_DAY_ROWS) break;
  }
  return null;
}

export function temporaryMessageLookup(db: DatabaseReader) {
  const windows = new Map<string, Promise<number | null>>();
  return async (message: Doc<"messages">) => {
    if (
      message.source_message_id !== undefined ||
      message.is_hidden ||
      message.is_browser_handoff ||
      (message.role !== "user" && message.role !== "assistant")
    )
      return null;
    const owner = message.user_id;
    let pending = windows.get(owner);
    if (!pending) {
      pending = qualifiedWindow(db, owner);
      windows.set(owner, pending);
    }
    const paidAt = await pending;
    if (
      paidAt === null ||
      message._creationTime < paidAt - NEW_PAYER_FREE_USE_WINDOW_MS ||
      message._creationTime >= paidAt + NEW_PAYER_SCORE_DELAY_MS ||
      message.update_time >= paidAt + NEW_PAYER_SCORE_DELAY_MS
    )
      return null;
    const text = extractMessageText(message.parts, 16_000);
    if (!text) return null;
    // Only the reviewable projection. No tools, file data, credentials
    // from saved logins or other chat metadata.
    const { _id, _creationTime, user_id, chat_id, id, role, update_time } =
      message;
    return {
      preserveUntil: evidenceDeadline(paidAt),
      temporary: true as const,
      doc: {
        _id,
        _creationTime,
        user_id,
        chat_id,
        id,
        role,
        update_time,
        parts: [{ type: "text", text }],
      },
    };
  };
}
