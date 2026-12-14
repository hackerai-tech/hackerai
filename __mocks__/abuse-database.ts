// Indexed in-memory storage exercises the actual mutation handlers and durable
// state transitions. Live Convex acceptance separately proves transaction semantics.
export function database() {
  const tables: Record<string, any[]> = {};
  let sequence = 0;
  const db = {
    query(table: string) {
      tables[table] ??= [];
      let predicates: Array<(row: any) => boolean> = [];
      let descending = false;
      let orderField = "_creationTime";
      const results = () =>
        tables[table]
          .filter((row) => predicates.every((p) => p(row)))
          .sort((a, b) => {
            const delta =
              a[orderField] - b[orderField] ||
              a._creationTime - b._creationTime;
            return descending ? -delta : delta;
          });
      const chain = {
        async *[Symbol.asyncIterator]() {
          yield* results();
        },
        withIndex(index: string, callback: (query: any) => unknown) {
          if (table === "chats" && index === "by_user_and_updated")
            orderField = "update_time";
          if (index === "by_user_status_category_resolved_updated")
            orderField = "resolved_at";
          const query = {
            eq(field: string, value: unknown) {
              if (
                orderField === "resolved_at" &&
                field === "resolved_at" &&
                value === undefined
              )
                orderField = "updated_at";
              predicates.push((row) => row[field] === value);
              return query;
            },
            gt(field: string, value: any) {
              predicates.push((row) => row[field] > value);
              return query;
            },
            gte(field: string, value: any) {
              predicates.push((row) => row[field] >= value);
              return query;
            },
            lte(field: string, value: any) {
              predicates.push((row) => row[field] <= value);
              return query;
            },
            lt(field: string, value: any) {
              predicates.push((row) => row[field] < value);
              return query;
            },
          };
          callback(query);
          return chain;
        },
        order(value: string) {
          descending = value === "desc";
          return chain;
        },
        // Supports q.eq(q.field(name), value), the only filter in use.
        filter(build: (query: any) => (row: any) => boolean) {
          const operand = (value: any, row: any) =>
            value && typeof value === "object" && "field" in value
              ? row[value.field]
              : value;
          predicates.push(
            build({
              field: (name: string) => ({ field: name }),
              eq: (a: unknown, b: unknown) => (row: any) =>
                operand(a, row) === operand(b, row),
            }),
          );
          return chain;
        },
        async first() {
          return results()[0] ?? null;
        },
        async unique() {
          const rows = results();
          if (rows.length > 1) throw new Error("Duplicate");
          return rows[0] ?? null;
        },
        async take(n: number) {
          return results().slice(0, n);
        },
        async collect() {
          return results();
        },
        async paginate({
          cursor,
          numItems,
        }: {
          cursor: string | null;
          numItems: number;
        }) {
          const offset = Number(cursor ?? 0);
          const rows = results();
          return {
            page: rows.slice(offset, offset + numItems),
            isDone: offset + numItems >= rows.length,
            continueCursor: String(offset + numItems),
            splitCursor: null,
            pageStatus: null,
          };
        },
      };
      return chain;
    },
    async insert(table: string, row: any) {
      const id = `${table}-${++sequence}`;
      // A row may set its own creation time to exercise time-ranged reads.
      (tables[table] ??= []).push({
        ...row,
        _id: id,
        _creationTime: row._creationTime ?? sequence,
      });
      return id;
    },
    async get(id: string) {
      return (
        Object.values(tables)
          .flat()
          .find((row) => row._id === id) ?? null
      );
    },
    async patch(id: string, patch: any) {
      const row = await db.get(id);
      if (!row) throw new Error("missing");
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete row[key];
        else row[key] = value;
      }
    },
    async replace(id: string, value: Record<string, unknown>) {
      const row = await db.get(id);
      if (!row) throw new Error("missing");
      for (const key of Object.keys(row)) {
        if (key !== "_id" && key !== "_creationTime") delete row[key];
      }
      Object.assign(row, value);
    },
    normalizeId(table: string, id: string) {
      return id.startsWith(`${table}-`) ? id : null;
    },
    // Convex accepts delete(id) and delete(table, id).
    async delete(...args: [string] | [string, string]) {
      const id = args[args.length - 1];
      for (const rows of Object.values(tables)) {
        const index = rows.findIndex((row) => row._id === id);
        if (index >= 0) rows.splice(index, 1);
      }
    },
  };
  return { db, tables, scheduler: { runAfter: jest.fn() } };
}
