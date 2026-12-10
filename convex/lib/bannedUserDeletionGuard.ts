import type { GenericId } from "convex/values";
import type { TableNames } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";
import { assertUserCanAccessChatHistory } from "./suspensionGuards";

/**
 * A banned account cannot delete its content, so evidence of the misuse
 * survives the ban. "Banned" is a chat-blocking suspension (see
 * chatAccessSuspensions.ts), and the refusal is that ban's own
 * CHAT_ACCESS_SUSPENDED error, which clients already show as the ban notice.
 *
 * Every public mutation's database refuses to delete a banned owner's row in
 * these tables. Internal mutations are not guarded, so system retention jobs
 * keep running; user-started purges that continue in internal batches, and
 * deletions that only mark rows first, check the ban themselves.
 */
export const BANNED_USER_PROTECTED_TABLES = [
  "chats",
  "messages",
  "files",
  "notes",
  "projects",
  "findings",
  "finding_sources",
  "finding_agent_retest_runs",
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

const PROTECTED = new Set<string>(BANNED_USER_PROTECTED_TABLES);

function protectedTableOf(db: DatabaseWriter, id: string) {
  return BANNED_USER_PROTECTED_TABLES.find(
    (table) => db.normalizeId(table, id) !== null,
  );
}

export function guardDatabaseAgainstBannedUserDeletes(
  db: DatabaseWriter,
): DatabaseWriter {
  // One ban lookup per owner per mutation, however many rows it deletes.
  const checkedOwners = new Map<string, Promise<void>>();
  const assertOwnerNotBanned = (userId: string) => {
    let check = checkedOwners.get(userId);
    if (!check) {
      check = assertUserCanAccessChatHistory({ db }, userId);
      checkedOwners.set(userId, check);
    }
    return check;
  };

  // Convex accepts both delete(id) and delete(table, id).
  const guardedDelete = async (...args: unknown[]) => {
    const id = args[args.length - 1] as string;
    const table =
      args.length > 1 ? (args[0] as string) : protectedTableOf(db, id);
    if (table && PROTECTED.has(table)) {
      const doc = (await db.get(id as GenericId<TableNames>)) as {
        user_id?: unknown;
      } | null;
      if (typeof doc?.user_id === "string")
        await assertOwnerNotBanned(doc.user_id);
    }
    return (db.delete as (...rest: unknown[]) => Promise<void>)(...args);
  };

  return new Proxy(db, {
    get(target, property) {
      if (property === "delete") return guardedDelete;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
