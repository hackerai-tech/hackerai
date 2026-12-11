/** @jest-environment node */
import { v } from "convex/values";
import { database } from "../../__mocks__/abuse-database";

jest.mock("../_generated/server", () => {
  const register = (definition: unknown) => definition;
  return {
    query: register,
    mutation: register,
    action: register,
    internalQuery: register,
    internalMutation: register,
    internalAction: register,
  };
});

import { internalMutation, mutation, query } from "../lib/serviceFunctions";
import { deleteLoadedDocument } from "../lib/contentDeletionGuard";

// Synthetic identifiers only.
const banRefused = { data: { code: "CHAT_ACCESS_SUSPENDED" } };
type Store = ReturnType<typeof database>;

const suspend = (
  store: Store,
  userId: string,
  category: string,
  status: "active" | "resolved" = "active",
  fields: object = {},
) =>
  store.db.insert("user_suspensions", {
    user_id: userId,
    status,
    category,
    source: "support",
    source_id: `case-${userId}`,
    created_at: 1,
    updated_at: 1,
    ...fields,
  });

const contextFor = (
  store: Store,
  type = "mutation",
  name = "fixture:delete",
) => ({
  db: store.db,
  scheduler: store.scheduler,
  meta: {
    getFunctionMetadata: async () => ({ name, type, componentPath: "" }),
  },
});
const copies = (store: Store) => store.tables.data_hold_archive ?? [];
const decode = (row: { data: ArrayBuffer }) =>
  JSON.parse(new TextDecoder().decode(row.data));

/** A registered function that deletes one row, in either Convex form. */
const deleter = (builder: unknown, id: string, table?: string) =>
  (builder as any)({
    args: {},
    returns: v.null(),
    handler: async (ctx: any) => {
      await (table ? ctx.db.delete(table, id) : ctx.db.delete(id));
      return null;
    },
  });

describe("content deletion guard", () => {
  it("refuses a banned user's own deletion of their content in either form", async () => {
    const store = database();
    await suspend(store, "banned", "security_abuse");
    const message = await store.db.insert("messages", { user_id: "banned" });
    const file = await store.db.insert("files", { user_id: "banned" });

    for (const [id, table] of [
      [message, undefined],
      [message, "messages"],
      [file, undefined],
    ] as const)
      await expect(
        deleter(mutation, id, table).handler(contextFor(store), {}),
      ).rejects.toMatchObject(banRefused);

    expect(store.tables.messages).toHaveLength(1);
    expect(store.tables.files).toHaveLength(1);
  });

  it("treats only an active chat-blocking suspension as a ban", async () => {
    const store = database();
    // A billing hold or a fraud warning is not a ban; a lifted ban ends.
    await suspend(store, "billing-hold", "dispute_billing_hold");
    await suspend(store, "warned", "early_fraud_warning");
    await suspend(store, "lifted", "support_confirmed_fraud", "resolved");
    const notes = await Promise.all(
      ["billing-hold", "warned", "lifted"].map((userId) =>
        store.db.insert("notes", { user_id: userId }),
      ),
    );

    for (const note of notes)
      await deleter(mutation, note).handler(contextFor(store), {});

    expect(store.tables.notes).toEqual([]);
  });

  it("copies a held account's row before a deletion it allows", async () => {
    const store = database();
    // A flagged account deletes its own chat; a cleanup removes a lifted
    // ban's note. Neither is refused, and both are copied first.
    await store.db.insert("new_payer_reviews", {
      user_id: "flagged",
      verdict: "suspicious",
      reviewed_at: Date.now(),
    });
    await suspend(store, "lifted", "security_abuse", "resolved", {
      resolved_at: Date.now(),
    });
    const chat = await store.db.insert("chats", {
      user_id: "flagged",
      title: "recon",
    });
    const note = await store.db.insert("notes", {
      user_id: "lifted",
      content: "evidence",
    });

    await deleter(mutation, chat, "chats").handler(
      contextFor(store, "mutation", "chats:deleteChat"),
      {},
    );
    await deleter(internalMutation, note).handler(
      contextFor(store, "mutation", "crons:purge"),
      {},
    );

    expect(store.tables.chats).toEqual([]);
    expect(store.tables.notes).toEqual([]);
    expect(copies(store)).toEqual([
      expect.objectContaining({
        user_id: "flagged",
        table: "chats",
        document_id: chat,
        change: "deleted",
        archived_by: "chats:deleteChat",
      }),
      expect.objectContaining({
        user_id: "lifted",
        table: "notes",
        archived_by: "crons:purge",
      }),
    ]);
    expect(decode(copies(store)[0])).toMatchObject({
      _id: chat,
      title: "recon",
    });
    expect(decode(copies(store)[1])).toMatchObject({ content: "evidence" });
  });

  it("never copies saved logins or rows of accounts that are not held", async () => {
    const store = database();
    await suspend(store, "lifted", "security_abuse", "resolved", {
      resolved_at: Date.now(),
    });
    const login = await store.db.insert("saved_logins", { user_id: "lifted" });
    const chat = await store.db.insert("chats", { user_id: "clean" });

    await deleter(internalMutation, login).handler(contextFor(store), {});
    await deleter(mutation, chat).handler(contextFor(store), {});

    expect(store.tables.saved_logins).toEqual([]);
    expect(store.tables.chats).toEqual([]);
    expect(copies(store)).toEqual([]);
  });

  it("deletes a row it was handed without reading it again, with the same guard", async () => {
    const store = database();
    await suspend(store, "banned", "security_abuse");
    await store.db.insert("new_payer_reviews", {
      user_id: "flagged",
      verdict: "suspicious",
      reviewed_at: Date.now(),
    });
    const held = await store.db.insert("messages", {
      user_id: "flagged",
      content: "long answer",
    });
    const banned = await store.db.insert("messages", { user_id: "banned" });
    const deleteLoaded = (id: string) =>
      (mutation as any)({
        args: {},
        returns: v.null(),
        handler: async (ctx: any) => {
          const message = await ctx.db.get(id);
          await deleteLoadedDocument(ctx.db, "messages", message);
          return null;
        },
      });
    const get = jest.spyOn(store.db, "get");

    await deleteLoaded(held).handler(contextFor(store), {});

    // Convex counts each read toward the 16 MiB limit: only the caller's.
    expect(get.mock.calls.filter(([id]) => id === held)).toHaveLength(1);
    expect(store.tables.messages.map((row) => row._id)).toEqual([banned]);
    expect(decode(copies(store)[0])).toMatchObject({
      _id: held,
      content: "long answer",
    });
    await expect(
      deleteLoaded(banned).handler(contextFor(store), {}),
    ).rejects.toMatchObject(banRefused);
    expect(store.tables.messages).toHaveLength(1);
  });

  it("copies the current version of a handed row changed earlier in the mutation", async () => {
    const store = database();
    await store.db.insert("new_payer_reviews", {
      user_id: "flagged",
      verdict: "abuse",
      reviewed_at: Date.now(),
    });
    const id = await store.db.insert("messages", {
      user_id: "flagged",
      content: "before",
    });

    await (internalMutation as any)({
      args: {},
      returns: v.null(),
      handler: async (ctx: any) => {
        // Convex returns a new object per read; the mock shares one.
        const stale = { ...(await ctx.db.get(id)) };
        await ctx.db.patch(id, { content: "after" });
        await deleteLoadedDocument(ctx.db, "messages", stale);
        return null;
      },
    }).handler(contextFor(store), {});

    expect(store.tables.messages).toEqual([]);
    expect(copies(store)).toHaveLength(1);
    expect(decode(copies(store)[0])).toMatchObject({ content: "after" });
  });

  it("leaves other owners, unprotected tables, internal jobs and queries alone", async () => {
    const store = database();
    await suspend(store, "banned", "dispute_fraudulent");
    // Containment must still be able to revoke a banned account's access.
    const token = await store.db.insert("local_sandbox_tokens", {
      user_id: "banned",
    });
    // System retention jobs keep running for banned accounts.
    const staleNote = await store.db.insert("notes", { user_id: "banned" });
    const otherChat = await store.db.insert("chats", { user_id: "clean" });

    await deleter(mutation, token).handler(contextFor(store), {});
    await deleter(internalMutation, staleNote).handler(contextFor(store), {});
    await deleter(mutation, otherChat).handler(contextFor(store), {});
    const seen = await (query as any)({
      args: {},
      handler: async (ctx: any) => ctx.db,
    }).handler(contextFor(store, "query"), {});

    expect(store.tables.local_sandbox_tokens).toEqual([]);
    expect(store.tables.notes).toEqual([]);
    expect(store.tables.chats).toEqual([]);
    expect(seen).toBe(store.db);
  });
});
