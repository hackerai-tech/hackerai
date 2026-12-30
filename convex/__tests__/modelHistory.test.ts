import {
  invalidateModelHistory,
  deleteModelHistory,
} from "../lib/modelHistoryHelpers";

type Row = { _id: string; chat_id: string; revision: number; payload?: string };

function database() {
  const rows = new Map<string, Row>(
    ["chat", "other"].map((chat_id) => [
      `row-${chat_id}`,
      { _id: `row-${chat_id}`, chat_id, revision: 1, payload: "old content" },
    ]),
  );
  const ctx = {
    db: {
      query: () => ({
        withIndex: (
          _index: string,
          range: (q: { eq: (field: keyof Row, value: unknown) => unknown }) => {
            field: keyof Row;
            value: unknown;
          },
        ) => {
          const { field, value } = range({
            eq: (field, value) => ({ field, value }),
          });
          return {
            unique: async () =>
              [...rows.values()].find((row) => row[field] === value) ?? null,
          };
        },
      }),
      patch: async (id: string, value: Partial<Row>) => {
        Object.assign(rows.get(id)!, value);
      },
      delete: async (id: string) => {
        rows.delete(id);
      },
    },
  };
  return {
    ctx: ctx as any,
    row: (chatId: string) => rows.get(`row-${chatId}`),
  };
}

// Nothing writes these rows any more, but leftovers still hold chat content.
describe("leftover model history rows", () => {
  it("clears only the edited chat's saved content", async () => {
    const db = database();
    await invalidateModelHistory(db.ctx, "chat");
    expect(db.row("chat")).toMatchObject({ revision: 2, payload: undefined });
    expect(db.row("other")).toMatchObject({
      revision: 1,
      payload: "old content",
    });
  });

  it("deletes only the deleted chat's row and reports whether one existed", async () => {
    const db = database();
    expect(await deleteModelHistory(db.ctx, "chat")).toBe(true);
    expect(db.row("chat")).toBeUndefined();
    expect(db.row("other")).toBeDefined();
    expect(await deleteModelHistory(db.ctx, "chat")).toBe(false);
  });
});
