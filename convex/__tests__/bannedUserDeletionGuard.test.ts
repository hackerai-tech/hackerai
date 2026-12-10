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

// Synthetic identifiers only.
const banRefused = { data: { code: "CHAT_ACCESS_SUSPENDED" } };
type Store = ReturnType<typeof database>;

const suspend = (
  store: Store,
  userId: string,
  category: string,
  status: "active" | "resolved" = "active",
) =>
  store.db.insert("user_suspensions", {
    user_id: userId,
    status,
    category,
    source: "support",
    source_id: `case-${userId}`,
    created_at: 1,
    updated_at: 1,
  });

const contextFor = (store: Store, type = "mutation") => ({
  db: store.db,
  scheduler: store.scheduler,
  meta: {
    getFunctionMetadata: async () => ({
      name: "fixture:delete",
      type,
      componentPath: "",
    }),
  },
});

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

describe("banned user deletion guard", () => {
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
