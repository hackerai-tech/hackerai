import { ConvexError, v } from "convex/values";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./lib/serviceFunctions";
import { getOwnedChat, requireUserId } from "./lib/ownedChat";
import {
  queuedMessageSettingsValidator,
  saveQueuedMessageSettings,
} from "./lib/queuedMessageSettings";
import {
  assertQueueMutable,
  findQueuedMessage,
  insertQueuedMessage,
  isDispatchClaimed,
} from "./lib/queuedMessages";
import { QUEUED_MESSAGE_MAX_TEXT_LENGTH } from "../lib/chat/queued-message";
import { validateServiceKey } from "./lib/utils";
import type { Doc } from "./_generated/dataModel";
import {
  AGENT_STEER_SCAN_LIMIT,
  AGENT_STEER_TOMBSTONE_TTL_MS,
  isOpenSteer,
  settleSteer,
} from "./lib/agentSteers";
import {
  AGENT_STEER_MAX_PENDING,
  AGENT_STEER_MAX_TEXT_LENGTH,
  isValidAgentSteerId,
} from "../lib/chat/agent-steer";

/**
 * Target the chat's active Trigger run. Without one there is nothing to steer;
 * the client queues the message instead.
 */
export const create = mutation({
  args: {
    chatId: v.string(),
    id: v.string(),
    text: v.string(),
    /** Browser time, comparable with queued messages for restore order. */
    sentAt: v.number(),
    /** A queued message being steered; it leaves the queue with this write. */
    queuedId: v.optional(v.string()),
    /** An acknowledged row must still exist when Send now reaches Convex. */
    requireQueued: v.optional(v.boolean()),
    /** The sender's Agent settings, used if the steer returns to the queue. */
    settings: v.optional(queuedMessageSettingsValidator),
  },
  returns: v.union(v.literal("pending"), v.literal("no_active_run")),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const text = args.text.trim();
    if (
      !isValidAgentSteerId(args.id) ||
      !text ||
      text.length > AGENT_STEER_MAX_TEXT_LENGTH
    ) {
      throw new ConvexError({
        code: "INVALID_STEER",
        message: "This message cannot steer the current run.",
      });
    }
    const chat = await getOwnedChat(ctx, args.chatId, userId);
    if (!chat) {
      throw new ConvexError({
        code: "ACCESS_DENIED",
        message: "Unauthorized: Chat not found",
      });
    }
    const runId = chat.active_trigger_run_id;
    if (!runId) return "no_active_run" as const;
    const existing = await ctx.db
      .query("agent_steers")
      .withIndex("by_steer_id", (q) => q.eq("id", args.id))
      .first();
    if (existing) {
      throw new ConvexError({
        code: "INVALID_STEER",
        message: "This message was already sent.",
      });
    }
    const now = Date.now();
    // A queued message only in this browser has no row and steers as before.
    const found = args.queuedId
      ? await findQueuedMessage(ctx, args.queuedId)
      : null;
    const queued =
      found && found.user_id === userId && found.chat_id === args.chatId
        ? found
        : null;
    // Being sent or edited: steering it too would send it twice.
    if (queued) assertQueueMutable(queued, now);
    if (
      (args.requireQueued && !queued) ||
      (queued && queued.text.trim() !== text)
    ) {
      throw new ConvexError({
        code: "QUEUED_MESSAGE_CHANGED",
        message: "The queued message changed. Review it before sending.",
      });
    }
    // Tombstone cleanup reads only expired settled rows.
    const expired = await ctx.db
      .query("agent_steers")
      .withIndex("by_chat_and_settled", (q) =>
        q
          .eq("chat_id", args.chatId)
          .gte("settled_at", 0)
          .lt("settled_at", now - AGENT_STEER_TOMBSTONE_TTL_MS),
      )
      .take(AGENT_STEER_SCAN_LIMIT);
    // A run can wait for its user longer than that, and its helpers still read
    // what the user told it (`listRunUserWordsForBackend`).
    for (const row of expired)
      if (row.run_id !== runId) await ctx.db.delete(row._id);
    if (
      (await openSteersForChat(ctx, args.chatId)).length >=
      AGENT_STEER_MAX_PENDING
    ) {
      throw new ConvexError({
        code: "STEER_LIMIT",
        message: "Wait for the Agent to read your earlier messages.",
      });
    }
    await ctx.db.insert("agent_steers", {
      id: args.id,
      chat_id: args.chatId,
      user_id: userId,
      run_id: runId,
      text,
      created_at: now,
      sent_at: args.sentAt,
    });
    if (args.settings)
      await saveQueuedMessageSettings(ctx, userId, args.settings);
    if (queued) await ctx.db.delete(queued._id);
    return "pending" as const;
  },
});

type SteerRow = Doc<"agent_steers">;

/** Open steers come straight from the index, never behind tombstones. */
const openSteersForChat = (ctx: QueryCtx | MutationCtx, chatId: string) =>
  ctx.db
    .query("agent_steers")
    .withIndex("by_chat_and_settled", (q) =>
      q.eq("chat_id", chatId).eq("settled_at", undefined),
    )
    .take(AGENT_STEER_MAX_PENDING);

const findSteer = (ctx: QueryCtx | MutationCtx, id: string) =>
  ctx.db
    .query("agent_steers")
    .withIndex("by_steer_id", (q) => q.eq("id", id))
    .first();

/**
 * No running Agent holds this steer: the run has not claimed it, or claimed
 * it in a run that is no longer active and never acknowledged it. A steer a
 * user edit holds is listed too, however its run ended, until the edit ends.
 */
const isUnheldByRun = (row: SteerRow, activeRunId: string | undefined) =>
  isOpenSteer(row) &&
  (row.claimed_at === undefined || row.run_id !== activeRunId);

/** Steers no running Agent holds, oldest first. */
export const listPending = query({
  args: { chatId: v.string() },
  returns: v.array(
    v.object({
      id: v.string(),
      text: v.string(),
      runId: v.string(),
      sentAt: v.number(),
      /** While a user edit holds it (`changePending`). */
      editId: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    // Before the chat: reading it re-runs this query on every chat write.
    const rows = await openSteersForChat(ctx, args.chatId);
    if (!rows.length) return [];
    const chat = await getOwnedChat(ctx, args.chatId, identity.subject);
    if (!chat) return [];
    return rows
      .filter(
        (row) =>
          row.user_id === identity.subject &&
          isUnheldByRun(row, chat.active_trigger_run_id),
      )
      .sort((a, b) => a.created_at - b.created_at)
      .map((row) => ({
        id: row.id,
        text: row.text,
        runId: row.run_id,
        sentAt: row.sent_at ?? row.created_at,
        ...(row.edit_id !== undefined ? { editId: row.edit_id } : {}),
      }));
  },
});

/**
 * Return a steer no running Agent holds to the chat's queue, for example
 * after its run ended. This races the run's claim inside one transaction. An
 * open row was never saved in a response, so its text is safe to queue
 * again; a save that arrives later drops it (`withoutWithdrawnSteers`). The
 * queued copy keeps the steer's ID, so saving it as a user message later
 * retires the queued row. A steer a user edit holds stays until it ends.
 */
export const withdraw = mutation({
  args: { chatId: v.string(), id: v.string() },
  returns: v.union(
    v.object({ outcome: v.literal("withdrawn"), text: v.string() }),
    v.object({ outcome: v.literal("not_found") }),
  ),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const row = await findSteer(ctx, args.id);
    if (!row || row.user_id !== userId || row.chat_id !== args.chatId)
      return { outcome: "not_found" as const };
    const chat = await getOwnedChat(ctx, args.chatId, userId);
    if (
      row.edit_id !== undefined ||
      !isUnheldByRun(row, chat?.active_trigger_run_id)
    )
      return { outcome: "not_found" as const };
    // A tombstone: a late save from a stopped worker must drop this steer.
    await settleSteer(ctx, row, "withdrawn");
    await insertQueuedMessage(ctx, {
      id: row.id,
      chatId: row.chat_id,
      userId,
      text: row.text,
      sentAt: row.sent_at ?? row.created_at,
      fromSteer: true,
    });
    return { outcome: "withdrawn" as const, text: row.text };
  },
});

const invalidEdit = (message: string) =>
  new ConvexError({ code: "INVALID_PENDING_EDIT", message });

/**
 * Edits or removes an unread steer or a stored queued message, atomically
 * against the run's claim and the server's send. `begin` holds the row under
 * a new client `editId` if the row still shows the `text` the user started
 * from and its hold is still `previousEditId` (none at first; a reloaded
 * editor resumes by replacing its own). While held, no run reads it and
 * nothing withdraws, steers or sends it. `save` and `cancel` release it with
 * the new or original text. `remove` (held or not) withdraws a steer without
 * queuing it, or deletes a queued message. ID, run, send time and
 * attachments never change. `unavailable`: the row is gone, read, being sent,
 * someone else's, or another edit holds it.
 */
export const changePending = mutation({
  args: {
    chatId: v.string(),
    id: v.string(),
    kind: v.union(v.literal("steer"), v.literal("queue")),
    action: v.union(
      v.literal("begin"),
      v.literal("save"),
      v.literal("cancel"),
      v.literal("remove"),
    ),
    editId: v.optional(v.string()),
    previousEditId: v.optional(v.string()),
    text: v.optional(v.string()),
  },
  returns: v.union(v.literal("ok"), v.literal("unavailable")),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const { action, editId, text } = args;
    if (
      (editId === undefined
        ? action !== "remove"
        : !isValidAgentSteerId(editId)) ||
      ((action === "begin" || action === "save") && text === undefined)
    )
      throw invalidEdit("This edit cannot be saved.");
    const steer = args.kind === "steer" ? await findSteer(ctx, args.id) : null;
    const queued =
      args.kind === "queue" ? await findQueuedMessage(ctx, args.id) : null;
    const row = steer ?? queued;
    const editable = steer
      ? isOpenSteer(steer) && steer.claimed_at === undefined
      : queued !== null && !isDispatchClaimed(queued, Date.now());
    if (
      !row ||
      row.user_id !== userId ||
      row.chat_id !== args.chatId ||
      !editable ||
      !(await getOwnedChat(ctx, args.chatId, userId))
    )
      return "unavailable" as const;
    const write = async (value: { text?: string; edit_id?: string }) => {
      if (steer)
        await ctx.db.patch(steer._id, {
          ...value,
          ...(value.text !== undefined && { edited_at: Date.now() }),
        });
      else if (queued) await ctx.db.patch(queued._id, value);
    };

    if (action === "begin") {
      // A retried begin that already took the hold succeeds again.
      if (
        (row.edit_id !== args.previousEditId && row.edit_id !== editId) ||
        row.text !== text
      )
        return "unavailable" as const;
      await write({ edit_id: editId });
      return "ok" as const;
    }
    if (row.edit_id !== editId) return "unavailable" as const;
    if (action === "cancel") {
      await write({ edit_id: undefined });
    } else if (action === "save") {
      const saved = steer ? (text ?? "").trim() : (text ?? "");
      if (
        saved.length >
          (steer
            ? AGENT_STEER_MAX_TEXT_LENGTH
            : QUEUED_MESSAGE_MAX_TEXT_LENGTH) ||
        // A queued message may keep only its attachments.
        (!saved.trim() && !queued?.files?.length)
      )
        throw invalidEdit(
          saved.trim()
            ? "This message is too long."
            : "Write a message before saving.",
        );
      await write({ text: saved, edit_id: undefined });
    } else if (steer) {
      // A tombstone like any withdrawal, but the user chose not to queue it.
      await settleSteer(ctx, steer, "withdrawn");
    } else if (queued) {
      await ctx.db.delete(queued._id);
    }
    return "ok" as const;
  },
});

const runSteerItemValidator = v.object({
  id: v.string(),
  text: v.string(),
  createdAt: v.optional(v.number()),
});

async function readPendingRunSteers(
  ctx: QueryCtx | MutationCtx,
  args: { userId: string; chatId: string; runId: string },
) {
  // Check the sparse per-run steer index before reading the much larger chats
  // document so the common 0-steer step incurs 0 chats reads and no chats OCC dep.
  const rows = (
    await ctx.db
      .query("agent_steers")
      .withIndex("by_run_and_settled", (q) =>
        q.eq("run_id", args.runId).eq("settled_at", undefined),
      )
      .take(AGENT_STEER_MAX_PENDING)
  ).filter(
    (row) =>
      row.chat_id === args.chatId &&
      row.user_id === args.userId &&
      row.edit_id === undefined,
  );
  if (rows.length === 0) return [];
  const chat = await getOwnedChat(ctx, args.chatId, args.userId);
  if (!chat || chat.active_trigger_run_id !== args.runId) return [];
  return rows.sort((a, b) => a.created_at - b.created_at);
}

/**
 * Read-only pre-step check for pending steers. Keeps the common 0-steer (and
 * already-claimed replay) steps off the Convex mutation queue and avoids
 * reading the chats document when no pending steers exist.
 */
export const peekPendingForBackend = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    runId: v.string(),
  },
  returns: v.object({
    steers: v.array(runSteerItemValidator),
    needsClaim: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const rows = await readPendingRunSteers(ctx, args);
    return {
      steers: rows.map((row) => ({
        id: row.id,
        text: row.text,
        createdAt: row.created_at,
      })),
      needsClaim: rows.some((row) => row.claimed_at === undefined),
    };
  },
});

/**
 * What the user has told the chat's active run, in the order they last wrote
 * it: steers it has or has not read, replies to its questions and browser
 * takeover notes. Words the user took back are marked, because a helper may
 * have been created with them. Like the reads above, it reads the chat only
 * when there is something to return. Not `complete` when some of it is
 * missing or still being edited.
 */
export const listRunUserWordsForBackend = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    runId: v.string(),
  },
  returns: v.object({
    words: v.array(
      v.object({
        text: v.string(),
        createdAt: v.number(),
        editedAt: v.optional(v.number()),
        withdrawn: v.optional(v.boolean()),
      }),
    ),
    complete: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const rows = await ctx.db
      .query("agent_steers")
      .withIndex("by_run_and_settled", (q) => q.eq("run_id", args.runId))
      .take(AGENT_STEER_SCAN_LIMIT + 1);
    if (rows.length === 0) return { words: [], complete: true };
    const chat = await getOwnedChat(ctx, args.chatId, args.userId);
    if (!chat || chat.active_trigger_run_id !== args.runId)
      return { words: [], complete: false };
    const writtenAt = (row: SteerRow) => row.edited_at ?? row.created_at;
    const words = rows
      .filter(
        (row) => row.chat_id === args.chatId && row.user_id === args.userId,
      )
      .sort((a, b) => writtenAt(a) - writtenAt(b));
    return {
      words: words.map((row) => ({
        text: row.text,
        createdAt: row.created_at,
        ...(row.edited_at !== undefined && { editedAt: row.edited_at }),
        ...(row.withdrawn_at !== undefined && { withdrawn: true }),
      })),
      complete:
        rows.length <= AGENT_STEER_SCAN_LIMIT &&
        words.every(
          (row) =>
            row.withdrawn_at !== undefined ||
            // An older web server accepts a reply without recording its text.
            (row.edit_id === undefined && row.text !== ""),
        ),
    };
  },
});

/**
 * The owning run reads steers before a model step. The run never deletes a
 * row: a claim whose response was lost returns the same steer on the next
 * step. Saving the response that shows a steer retires its row
 * (`retireSavedSteers`), and after the run the client returns any that
 * remain to the queue (`withdraw`). A steer a user edit holds is skipped
 * until the edit ends; it was never claimed, so no replay depends on it.
 */
export const claimForBackend = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    runId: v.string(),
  },
  returns: v.array(runSteerItemValidator),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const rows = await readPendingRunSteers(ctx, args);
    if (rows.length === 0) return [];
    const now = Date.now();
    for (const row of rows)
      if (row.claimed_at === undefined)
        await ctx.db.patch(row._id, { claimed_at: now });
    return rows.map((row) => ({
      id: row.id,
      text: row.text,
      createdAt: row.created_at,
    }));
  },
});
