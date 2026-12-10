import { deleteScopeBatch } from "../lib/legacyEngagementScope";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
function database() {
  let next = 0;
  const rows = new Map<string, any>();
  const insert = async (table: string, value: any) => {
    const _id = `${table}:${++next}`;
    rows.set(_id, { ...clone(value), _id, _creationTime: next, table });
    return _id;
  };
  const ctx: any = {
    db: {
      insert,
      delete: async (id: string) => {
        rows.delete(id);
      },
      query: (table: string) => ({
        withIndex: (_index: string, build: any) => {
          const equals: [string, unknown][] = [];
          const q = {
            eq: (k: string, v: unknown) => {
              equals.push([k, v]);
              return q;
            },
          };
          build(q);
          const found = () =>
            [...rows.values()]
              .filter(
                (r) =>
                  r.table === table && equals.every(([k, v]) => r[k] === v),
              )
              .map((r) => clone(r));
          return {
            unique: async () => found()[0] ?? null,
            take: async (n: number) => found().slice(0, n),
          };
        },
      }),
    },
  };
  return { ctx, rows, insert };
}

it("deletes legacy scope text in bounded batches before its chat is removed", async () => {
  const db = database();
  await db.insert("engagement_scopes", {
    chat_id: "chat",
    user_id: "owner",
    active: false,
    revision: 1,
    rules: [],
    restrictions: [],
    status: "ready",
    clarification: "",
    clarificationRequested: false,
    source_id: "source",
  });
  for (let index = 0; index < 9; index++) {
    await db.insert("engagement_scope_events", {
      chat_id: "chat",
      source_id: `message-${index}`,
      source_text: `private scope ${index}`,
      source_kind: "user_message",
      status: "applied",
      revision: index,
    });
  }

  await expect(deleteScopeBatch(db.ctx, "chat")).resolves.toBe(true);
  expect(
    [...db.rows.values()].filter(
      (row) => row.table === "engagement_scope_events",
    ),
  ).toHaveLength(1);
  await expect(deleteScopeBatch(db.ctx, "chat")).resolves.toBe(false);
  expect(
    [...db.rows.values()].filter(
      (row) =>
        row.table === "engagement_scope_events" ||
        row.table === "engagement_scopes",
    ),
  ).toEqual([]);
});
