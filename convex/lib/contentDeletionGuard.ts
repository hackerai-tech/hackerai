import type { GenericId } from "convex/values";
import type { Doc, TableNames } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";
import { temporaryMessageLookup } from "./newPayerEvidence";
import { assertUserCanAccessChatHistory } from "./suspensionGuards";
import {
  archiveDocument,
  evidenceHoldLookup,
  shareEvidenceHoldLookup,
} from "./evidenceHolds";

/**
 * Every mutation's database protects a user's content in these tables:
 *
 * - A public mutation (the user's own request) cannot delete a banned
 *   owner's row, so evidence of the misuse survives the ban. "Banned" is a
 *   chat-blocking suspension, and the refusal is that ban's own
 *   CHAT_ACCESS_SUSPENDED error, which clients already show as the ban notice.
 * - Any mutation that deletes a row of an account under an evidence hold
 *   copies it to data_hold_archive first (see evidenceHolds.ts), so a flagged
 *   account can still delete without learning it was flagged.
 *
 * Saved logins are refused to banned owners but never copied: they hold
 * credentials for other people's sites. User-started purges that continue
 * in internal batches, and deletions that only mark rows first, check the
 * ban themselves.
 */
export const PROTECTED_CONTENT_TABLES = [
  "chats",
  "messages",
  "files",
  "notes",
  "projects",
  "findings",
  "finding_sources",
  "finding_occurrences",
  "finding_dedupe_aliases",
  "finding_agent_retest_runs",
  "finding_independent_checks",
  "finding_variant_hunts",
  "finding_bounty_reports",
  "finding_retest_recipes",
  "finding_retest_runs",
  "saved_logins",
  "subagent_runs",
  "subagent_messages",
  "subagent_events",
  "subagent_work_items",
] as const satisfies readonly TableNames[];

type ProtectedContentTable = (typeof PROTECTED_CONTENT_TABLES)[number];

const PROTECTED = new Set<string>(PROTECTED_CONTENT_TABLES);
const NOT_COPIED = new Set<string>(["saved_logins"]);

type DeleteLoaded = (
  table: ProtectedContentTable,
  doc: { _id: string; user_id?: unknown },
) => Promise<void>;
const loadedDeletes = new WeakMap<object, DeleteLoaded>();

/**
 * Delete a protected row this mutation has already read, with the same
 * guard, without reading the row again. Convex counts every read of a row
 * toward the transaction's 16 MiB read limit, and delete reads the row once
 * more itself, so a long answer deleted through the plain guard costs three
 * reads of every message. A row changed earlier in this mutation is read
 * again, so a held account's copy is always the current version.
 */
export function deleteLoadedDocument<T extends ProtectedContentTable>(
  db: DatabaseWriter,
  table: T,
  doc: Doc<T>,
): Promise<void> {
  const deleteLoaded = loadedDeletes.get(db);
  return deleteLoaded ? deleteLoaded(table, doc) : db.delete(doc._id);
}

function protectedTableOf(db: DatabaseWriter, id: string) {
  return PROTECTED_CONTENT_TABLES.find(
    (table) => db.normalizeId(table, id) !== null,
  );
}

export function guardContentDeletes(
  db: DatabaseWriter,
  options: {
    /** Public mutations are the user's own requests. */
    visibility: "public" | "internal";
    functionName: () => Promise<string>;
  },
): DatabaseWriter {
  // One ban and hold lookup per owner per mutation, however many rows it
  // deletes.
  const checkedOwners = new Map<string, Promise<void>>();
  const assertOwnerNotBanned = (userId: string) => {
    let check = checkedOwners.get(userId);
    if (!check) {
      check = assertUserCanAccessChatHistory({ db }, userId);
      checkedOwners.set(userId, check);
    }
    return check;
  };
  const holdFor = evidenceHoldLookup(db);
  const pendingMessage = temporaryMessageLookup(db);

  const protect = async (
    table: TableNames,
    doc: { _id: string; user_id?: unknown },
  ) => {
    const owner = doc.user_id;
    if (typeof owner !== "string") return;
    if (options.visibility === "public") await assertOwnerNotBanned(owner);
    // Every file deletion path, including account deletion and the hourly
    // purge, must release an unconfirmed reservation in this transaction.
    if (table === "files") {
      const reservation = (doc as Doc<"files">).upload_reservation_id;
      if (reservation) await db.delete(reservation);
    }
    const hold = NOT_COPIED.has(table) ? null : await holdFor(owner);
    const copy = hold
      ? { doc, preserveUntil: hold.preserveUntil }
      : table === "messages"
        ? await pendingMessage(doc as Doc<"messages">)
        : null;
    if (copy)
      await archiveDocument(db, {
        userId: owner,
        table,
        ...copy,
        change: "deleted",
        archivedBy: await options.functionName(),
      });
  };

  // Convex accepts both delete(id) and delete(table, id).
  const guardedDelete = async (...args: unknown[]) => {
    const id = args[args.length - 1] as string;
    const table = (args.length > 1 ? args[0] : protectedTableOf(db, id)) as
      TableNames | undefined;
    if (table && PROTECTED.has(table)) {
      const doc = (await db.get(id as GenericId<TableNames>)) as {
        _id: string;
        user_id?: unknown;
      } | null;
      if (doc) await protect(table, doc);
    }
    return (db.delete as (...rest: unknown[]) => Promise<void>)(...args);
  };

  // Rows patched or replaced in this mutation, whose loaded copy is stale.
  // Convex accepts patch/replace(id, value) and (table, id, value).
  const changed = new Set<string>();
  const tracked =
    (method: "patch" | "replace") =>
    (...args: unknown[]) => {
      changed.add(args[args.length - 2] as string);
      return (db[method] as (...rest: unknown[]) => Promise<void>)(...args);
    };
  const trackedPatch = tracked("patch");
  const trackedReplace = tracked("replace");

  const deleteLoaded: DeleteLoaded = async (table, doc) => {
    if (db.normalizeId(table, doc._id) === null)
      throw new Error(`Not a ${table} document`);
    if (changed.has(doc._id)) return guardedDelete(table, doc._id);
    await protect(table, doc);
    return db.delete(doc._id as GenericId<typeof table>);
  };

  const guarded = new Proxy(db, {
    get(target, property) {
      if (property === "delete") return guardedDelete;
      if (property === "patch") return trackedPatch;
      if (property === "replace") return trackedReplace;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  shareEvidenceHoldLookup(guarded, holdFor);
  loadedDeletes.set(guarded, deleteLoaded);
  return guarded;
}
