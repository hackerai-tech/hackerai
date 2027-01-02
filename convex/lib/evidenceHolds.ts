import { ConvexError, convexToJson, type Value } from "convex/values";
import type { Doc, TableNames } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { NEW_PAYER_SCORE_DELAY_MS } from "../../lib/abuse/new-payer-risk";
import { isUserDeletionFenced } from "./userDeletionFence";
import {
  currentWindow,
  lastRelease,
  evidenceEnabled,
  temporaryMessageLookup,
} from "./newPayerEvidence";
import { CHAT_ACCESS_BLOCKING_SUSPENSION_CATEGORIES } from "./chatAccessSuspensions";

/**
 * Evidence holds keep a banned or flagged account's records for a claim,
 * dispute or investigation about misuse. An account is held by:
 *
 * - a ban (chat-blocking suspension), while active and for three years after
 *   it is lifted. Claims and investigations can arrive years later.
 * - an early fraud warning, while active and for one year after it is
 *   resolved. A chargeback that is not for fraud (dispute_billing_hold) is a
 *   billing matter, not misuse, and holds nothing.
 * - a new-payer review that flagged it (abuse or suspicious), for one year.
 *   Most flagged accounts are legitimate, and a later ban starts its own hold.
 * - an operator hold (data_holds), until it expires.
 *
 * A release (data_hold_releases) ends holds that began before it, for example
 * a ban issued by mistake; a suspension that is still active keeps holding.
 *
 * While an account is held, cleanups preserve its evidence. Every content
 * row it loses is copied to data_hold_archive first (contentDeletionGuard.ts),
 * and its stored files are kept (fileDeletion.ts). Deleting the account or its
 * cloud workspace cannot be copied, so it is refused with a neutral message
 * that does not say why. Banned accounts also cannot delete content at all.
 */
export const BAN_HOLD_YEARS = 3;
export const FLAG_HOLD_YEARS = 1;
export const EVIDENCE_HOLD_CODE = "EVIDENCE_HOLD";
// The newest records of each kind decide; a longer history is unusual.
const MAX_HOLD_SOURCES = 20;
// An active suspension has no end date. Copies and kept files taken during
// one are rechecked this often, so a lifted suspension's data is released.
const ACTIVE_RECHECK_MS = 30 * 24 * 60 * 60 * 1000;
// Below Convex's 1 MiB document limit, with room for the copy's other fields.
export const ARCHIVE_PART_BYTES = 512 * 1024;
const BAN_CATEGORIES = new Set<string>(
  CHAT_ACCESS_BLOCKING_SUSPENSION_CATEGORIES,
);
type SuspensionCategory = Doc<"user_suspensions">["category"];
// Every category except dispute_billing_hold. Keyed by the category type so
// a new category fails type checking until it is classified here.
const HELD_SUSPENSION_CATEGORIES = Object.keys({
  early_fraud_warning: true,
  dispute_fraudulent: true,
  support_confirmed_fraud: true,
  security_abuse: true,
} satisfies Record<
  Exclude<SuspensionCategory, "dispute_billing_hold">,
  true
>) as Exclude<SuspensionCategory, "dispute_billing_hold">[];

export type EvidenceHold = {
  /** Copies and files kept now are kept at least until this time. */
  preserveUntil: number;
};

/** `years` calendar years after `from`, in UTC. */
export function yearsAfter(from: number, years: number): number {
  const end = new Date(from);
  end.setUTCFullYear(end.getUTCFullYear() + years);
  return end.getTime();
}

// A March 1 resolution may expire before a February 29 resolution in
// the same year. Index the actual calendar deadline. A newer operator
// release invalidates the entire previous group without rewriting its rows.
export async function resolvedHoldFields(
  db: DatabaseReader,
  row: Doc<"user_suspensions">,
  resolvedAt: number,
) {
  const releasedAt = await lastRelease(db, row.user_id);
  const eligible =
    row.category !== "dispute_billing_hold" &&
    (releasedAt === 0 ||
      (row.source_created_at ?? row.created_at) > releasedAt);
  return {
    hold_release_at: releasedAt,
    hold_until: eligible
      ? yearsAfter(
          resolvedAt,
          BAN_CATEGORIES.has(row.category) ? BAN_HOLD_YEARS : FLAG_HOLD_YEARS,
        )
      : 0,
  };
}

// Leave room in the 100-document cleanup budget for the release, active
// and indexed suspensions, reviews, operator holds and held file receipts.
const LEGACY_RESOLUTION_LIMIT = 24;

/** `countReads` receives the number of documents each lookup read. */
export async function getEvidenceHold(
  db: DatabaseReader,
  userId: string,
  now = Date.now(),
  countReads: (documents: number) => void = () => {},
): Promise<EvidenceHold | null> {
  const release = await db
    .query("data_hold_releases")
    .withIndex("by_user_and_released_at", (q) => q.eq("user_id", userId))
    .order("desc")
    .first();
  countReads(release ? 1 : 0);
  const releasedAt = release?.released_at ?? Number.NEGATIVE_INFINITY;
  const latest = await db
    .query("user_suspensions")
    .withIndex("by_status_release_user_deadline", (q) =>
      q
        .eq("status", "resolved")
        .eq("hold_release_at", release?.released_at ?? 0)
        .eq("user_id", userId)
        .gt("hold_until", now),
    )
    .order("desc")
    .first();
  countReads(latest ? 1 : 0);
  let until = latest?.hold_until ?? Number.NEGATIVE_INFINITY;
  let remaining = LEGACY_RESOLUTION_LIMIT;

  for (const category of HELD_SUSPENSION_CATEGORIES) {
    const years = BAN_CATEGORIES.has(category)
      ? BAN_HOLD_YEARS
      : FLAG_HOLD_YEARS;
    const active = await db
      .query("user_suspensions")
      .withIndex("by_user_status_category_source_created", (q) =>
        q.eq("user_id", userId).eq("status", "active").eq("category", category),
      )
      .order("desc")
      .first();
    if (active) {
      countReads(1);
      until = Math.max(
        until,
        yearsAfter(active.source_created_at ?? active.created_at, years),
        now + ACTIVE_RECHECK_MS,
      );
    }

    if (remaining < 0) continue;
    // Until maintenance has indexed older rows, exclude released incidents
    // in the index itself, including rows from before source_created_at.
    for (const useCreatedAt of release ? [false, true] : [false]) {
      const rows = await db
        .query("user_suspensions")
        .withIndex("by_status_release_user_deadline", (q) => {
          const range = q
            .eq("status", "resolved")
            .eq("hold_release_at", undefined)
            .eq("user_id", userId)
            .eq("hold_until", undefined)
            .eq("category", category);
          if (!release) return range;
          return useCreatedAt
            ? range
                .eq("source_created_at", undefined)
                .gt("created_at", releasedAt)
            : range.gt("source_created_at", releasedAt);
        })
        .take(remaining + 1);
      countReads(rows.length);
      // Never infer that an account is clear from a partial history. The
      // maintenance job moves these rows out of the legacy range in batches.
      remaining -= rows.length;
      for (const row of rows)
        until = Math.max(
          until,
          yearsAfter(row.resolved_at ?? row.updated_at, years),
        );
      if (remaining < 0) {
        until = Math.max(until, now + 24 * 60 * 60 * 1000);
        break;
      }
    }
  }

  const reviews = await db
    .query("new_payer_reviews")
    .withIndex("by_user", (q) => q.eq("user_id", userId))
    .order("desc")
    .take(MAX_HOLD_SOURCES);
  countReads(reviews.length);
  for (const review of reviews)
    if (
      (review.verdict === "abuse" || review.verdict === "suspicious") &&
      review.reviewed_at > releasedAt
    )
      until = Math.max(until, yearsAfter(review.reviewed_at, FLAG_HOLD_YEARS));

  const holds = await db
    .query("data_holds")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .order("desc")
    .take(MAX_HOLD_SOURCES);
  countReads(holds.length);
  for (const hold of holds)
    if (hold.started_at > releasedAt) until = Math.max(until, hold.expires_at);

  return until > now ? { preserveUntil: until } : null;
}

type HoldLookup = (
  userId: string,
  countReads?: (documents: number) => void,
) => Promise<EvidenceHold | null>;
const sharedLookups = new WeakMap<object, HoldLookup>();

/**
 * Looks up each account's hold once. A mutation's guarded database shares
 * one lookup between the guard and the handler (shareEvidenceHoldLookup), so
 * a batch that deletes many rows reads each owner's hold records once. A hold
 * created later in the same mutation is not seen.
 */
export function evidenceHoldLookup(db: DatabaseReader): HoldLookup {
  const shared = sharedLookups.get(db);
  if (shared) return shared;
  const now = Date.now();
  const holds = new Map<string, Promise<EvidenceHold | null>>();
  return (userId, countReads) => {
    let hold = holds.get(userId);
    if (!hold) {
      hold = getEvidenceHold(db, userId, now, countReads);
      holds.set(userId, hold);
    }
    return hold;
  };
}

export function shareEvidenceHoldLookup(db: object, lookup: HoldLookup) {
  sharedLookups.set(db, lookup);
}

/** The same neutral message for every hold, so it reveals nothing. */
export function evidenceHoldError() {
  return new ConvexError({
    code: EVIDENCE_HOLD_CODE,
    message:
      "This can't be deleted right now. Contact support at https://help.hackerai.co/ for help.",
  });
}

export function isEvidenceHoldError(error: unknown): boolean {
  return (
    error instanceof ConvexError &&
    typeof error.data === "object" &&
    error.data !== null &&
    (error.data as { code?: unknown }).code === EVIDENCE_HOLD_CODE
  );
}

/**
 * Deleting the account or its cloud workspace cannot be copied, so any hold
 * refuses it. Call before the first write.
 */
export async function assertNoEvidenceHold(
  db: DatabaseReader,
  userId: string,
  countReads?: (documents: number) => void,
): Promise<void> {
  if (await evidenceHoldLookup(db)(userId, countReads))
    throw evidenceHoldError();
}

/**
 * Copy a document into data_hold_archive, split into parts when it is large.
 * Later parts point at the first part, which carries the copy's identity.
 */
export async function archiveDocument(
  db: DatabaseWriter,
  args: {
    userId: string;
    table: TableNames;
    doc: { _id: string };
    change: "deleted" | "overwritten";
    archivedBy: string;
    preserveUntil: number;
    temporary?: true;
  },
) {
  const bytes = new TextEncoder().encode(
    JSON.stringify(convexToJson(args.doc as unknown as Value)),
  );
  const parts = Math.max(1, Math.ceil(bytes.byteLength / ARCHIVE_PART_BYTES));
  const row = (part: number) => ({
    user_id: args.userId,
    table: args.table,
    document_id: args.doc._id,
    change: args.change,
    archived_at: Date.now(),
    archived_by: args.archivedBy,
    preserve_until: args.preserveUntil,
    ...(args.temporary ? { temporary: true as const } : {}),
    part,
    parts,
    data: bytes.slice(
      part * ARCHIVE_PART_BYTES,
      (part + 1) * ARCHIVE_PART_BYTES,
    ).buffer as ArrayBuffer,
  });
  const first = await db.insert("data_hold_archive", row(0));
  for (let part = 1; part < parts; part++)
    await db.insert("data_hold_archive", { ...row(part), first_part: first });
}

type EditedDocument =
  | [table: "notes", doc: Doc<"notes">, archivedBy: string]
  | [table: "messages", doc: Doc<"messages">, archivedBy: string];

/**
 * Copies a held account's current version before it changes. Enough on its own
 * when an edit keeps a message's text, such as removing a tool card.
 */
export async function preserveHeldVersion(
  db: DatabaseWriter,
  ...[table, doc, archivedBy]: EditedDocument
): Promise<boolean> {
  const hold = await evidenceHoldLookup(db)(doc.user_id);
  if (!hold) return false;
  await archiveDocument(db, {
    userId: doc.user_id,
    table,
    doc,
    preserveUntil: hold.preserveUntil,
    change: "overwritten",
    archivedBy,
  });
  return true;
}

/**
 * Call before a user's edit replaces protected content, such as a note or a
 * sent message. A held account's previous version is copied first; banned
 * accounts are refused such edits by their own ban check.
 */
export async function preserveBeforeOverwrite(
  db: DatabaseWriter,
  ...edited: EditedDocument
) {
  if (await preserveHeldVersion(db, ...edited)) return;
  const [table, doc, archivedBy] = edited;
  if (table !== "messages") return;
  const copy = await temporaryMessageLookup(db)(doc);
  if (!copy) return;
  await archiveDocument(db, {
    userId: doc.user_id,
    table,
    ...copy,
    change: "overwritten",
    archivedBy,
  });
}

// Bind access to a real payment window. An unrelated active ban or an
// arbitrary caller-supplied timestamp cannot unlock archived conversations.
export async function reviewArchiveSince(
  db: DatabaseReader,
  args: {
    userId: string;
    paidAt: number;
    read?: "explanation";
    scheduledRunId?: string;
  },
) {
  const { userId, paidAt } = args;
  const now = Date.now();
  if (
    !Number.isSafeInteger(paidAt) ||
    now < paidAt + NEW_PAYER_SCORE_DELAY_MS ||
    !(await evidenceEnabled(userId)) ||
    (await isUserDeletionFenced(db, userId))
  )
    return undefined;
  const current = await currentWindow(db, userId, now);
  if (args.read !== "explanation") {
    return current?.paidAt === paidAt &&
      current.window.run_id === args.scheduledRunId
      ? current.window.started_at
      : undefined;
  }
  const reviews = await db
    .query("new_payer_reviews")
    .withIndex("by_user", (q) => q.eq("user_id", userId))
    .order("desc")
    .take(MAX_HOLD_SOURCES);
  if (
    current?.paidAt === paidAt &&
    reviews.some(
      (row) =>
        row.paid_at === paidAt &&
        row.trigger_run_id === current.window.run_id &&
        row.verdict === "insufficient_evidence",
    )
  )
    return current.window.started_at;
  const review = reviews.find(
    (row) =>
      row.paid_at === paidAt &&
      row.status === "labeled" &&
      (row.verdict === "abuse" || row.verdict === "suspicious"),
  );
  if (!review) return undefined;
  const release = await lastRelease(db, userId);
  if (
    review.reviewed_at <= release ||
    now >= yearsAfter(review.reviewed_at, FLAG_HOLD_YEARS)
  )
    return undefined;
  return Math.max(paidAt, release + 1);
}
