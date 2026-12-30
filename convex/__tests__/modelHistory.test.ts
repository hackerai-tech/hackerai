import {
  invalidateModelHistory,
  deleteModelHistory,
} from "../lib/modelHistoryHelpers";

function database(initial?: Record<string, unknown>) {
  let row = initial && { _id: "snapshot", ...initial };
  const ctx = {
    db: {
      query: () => ({
        withIndex: () => ({ unique: async () => row ?? null }),
      }),
      patch: async (_id: unknown, value: Record<string, unknown>) => {
        Object.assign(row!, value);
      },
      delete: async () => {
        row = undefined;
      },
    },
  };
  return { ctx: ctx as any, row: () => row };
}

// Nothing writes these rows any more, but leftovers still hold chat content.
describe("leftover model history rows", () => {
  it("clears saved content when the chat is edited", async () => {
    const db = database({ revision: 1, payload: "old content" });
    await invalidateModelHistory(db.ctx, "chat");
    expect(db.row()).toMatchObject({ revision: 2, payload: undefined });
  });

  it("deletes the row with the chat and reports whether one existed", async () => {
    const db = database({ revision: 1, payload: "old content" });
    expect(await deleteModelHistory(db.ctx, "chat")).toBe(true);
    expect(db.row()).toBeUndefined();
    expect(await deleteModelHistory(db.ctx, "chat")).toBe(false);
  });
});
