import { beforeEach, describe, expect, it, jest } from "@jest/globals";

// Hold lookups need tables this mock DB doesn't model; evidenceHolds.test.ts
// covers them. Edits record what they hand over to be kept.
const mockPreserved: Array<Record<string, unknown>> = [];
jest.mock("../lib/evidenceHolds", () => ({
  evidenceHoldLookup: () => async () => null,
  preserveBeforeOverwrite: async (
    _db: unknown,
    table: string,
    doc: object,
    by: string,
  ) => {
    mockPreserved.push({ table, by, ...doc });
  },
}));
jest.mock("../lib/serviceFunctions", () => ({
  query: (config: unknown) => config,
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
}));
jest.mock("../_generated/api", () => ({
  internal: {
    notes: {
      deleteAllUserNotesBatch: "notes:deleteAllUserNotesBatch",
    },
  },
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));
// These accounts are not banned; ban refusals are covered in
// contentDeletionGuard.test.ts.
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn(async () => {}),
}));

// Recall's server lookup is routed to the real Convex handler below, so the
// Alpha/Beta journey exercises the query, project scoping and selection together.
const dbActions = { getNoteRecallCandidates: jest.fn<any>() };
jest.mock("@/lib/db/actions", () => dbActions);
const mockEvent = jest.fn();
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
  phLogger: { event: (...args: unknown[]) => mockEvent(...args) },
}));

const notes = require("../notes") as typeof import("../notes");
const { buildRelevantNotesSection } =
  require("@/lib/notes/recall") as typeof import("@/lib/notes/recall");

type Doc = Record<string, any> & { _id: string; _creationTime: number };

const INDEXES: Record<string, string[]> = {
  by_note_id: ["note_id"],
  by_user_and_category: ["user_id", "category"],
  by_user_and_updated: ["user_id", "updated_at"],
  by_user_and_category_and_updated: ["user_id", "category", "updated_at"],
  by_user_and_target_and_updated: ["user_id", "target", "updated_at"],
  by_user_and_project_and_target_and_updated: [
    "user_id",
    "project_id",
    "target",
    "updated_at",
  ],
  by_user_and_project_and_target_and_category_and_updated: [
    "user_id",
    "project_id",
    "target",
    "category",
    "updated_at",
  ],
  by_chat_id: ["id"],
};

/** Minimal Convex-like DB: index equality/ranges, ordering, take and paginate. */
function createDb() {
  const tables: Record<string, Doc[]> = { notes: [], chats: [], projects: [] };
  let seq = 0;
  let reads = 0;
  const compare = (a: unknown, b: unknown) =>
    a === b ? 0 : a === undefined ? -1 : b === undefined ? 1 : a! < b! ? -1 : 1;

  const results = (rows: Doc[]) => {
    let ordered = rows;
    const api = {
      order(direction: "asc" | "desc") {
        if (direction === "desc") ordered = [...ordered].reverse();
        return api;
      },
      async take(n: number) {
        const page = ordered.slice(0, n);
        reads += page.length;
        return page;
      },
      async first() {
        reads += ordered.length ? 1 : 0;
        return ordered[0] ?? null;
      },
      async unique() {
        return ordered[0] ?? null;
      },
      async collect() {
        reads += ordered.length;
        return ordered;
      },
      async paginate({
        numItems,
        cursor,
      }: {
        numItems: number;
        cursor: string | null;
      }) {
        if (cursor !== null && !/^\d+$/.test(cursor))
          throw new Error("InvalidCursor");
        const start = cursor ? Number(cursor) : 0;
        const page = ordered.slice(start, start + numItems);
        reads += page.length;
        const end = start + page.length;
        return {
          page,
          isDone: end >= ordered.length,
          continueCursor: String(end),
        };
      },
      async *[Symbol.asyncIterator]() {
        for (const row of ordered) {
          reads++;
          yield row;
        }
      },
    };
    return api;
  };

  const db = {
    query(table: string) {
      return {
        withIndex(name: string, build: (q: any) => unknown) {
          const fields = INDEXES[name];
          const eq: [string, unknown][] = [];
          const ranges: [string, (value: unknown) => boolean][] = [];
          const q: any = {
            eq: (field: string, value: unknown) => (eq.push([field, value]), q),
            gte: (field: string, value: unknown) => (
              ranges.push([
                field,
                (v) => v !== undefined && compare(v, value) >= 0,
              ]),
              q
            ),
            lt: (field: string, value: unknown) => (
              ranges.push([
                field,
                (v) => v !== undefined && compare(v, value) < 0,
              ]),
              q
            ),
            lte: (field: string, value: unknown) => (
              ranges.push([
                field,
                (v) => v !== undefined && compare(v, value) <= 0,
              ]),
              q
            ),
          };
          build(q);
          const rows = tables[table]
            .filter((doc) => eq.every(([f, v]) => doc[f] === v))
            .filter((doc) => ranges.every(([f, test]) => test(doc[f])))
            .sort(
              (a, b) =>
                fields.reduce((c, f) => c || compare(a[f], b[f]), 0) ||
                a._creationTime - b._creationTime,
            );
          return results(rows);
        },
        withSearchIndex(_name: string, build: (q: any) => unknown) {
          let terms: string[] = [];
          let searchField = "";
          const eq: [string, unknown][] = [];
          const q: any = {
            search: (field: string, text: string) => (
              (searchField = field),
              (terms = text.toLowerCase().split(/\s+/).filter(Boolean)),
              q
            ),
            eq: (field: string, value: unknown) => (eq.push([field, value]), q),
          };
          build(q);
          // Like Convex, a document without the search field is not indexed.
          return results(
            tables[table].filter(
              (doc) =>
                typeof doc[searchField] === "string" &&
                eq.every(([f, v]) => doc[f] === v) &&
                terms.some((term) =>
                  doc[searchField].toLowerCase().includes(term),
                ),
            ),
          );
        },
      };
    },
    async get(id: string) {
      return (
        Object.values(tables)
          .flat()
          .find((doc) => doc._id === id) ?? null
      );
    },
    normalizeId(table: string, id: string) {
      return tables[table].some((doc) => doc._id === id) ? id : null;
    },
    async insert(table: string, doc: Record<string, unknown>) {
      const _id = `${table}:${++seq}`;
      tables[table].push({ ...doc, _id, _creationTime: seq });
      return _id;
    },
    async patch(id: string, fields: Record<string, unknown>) {
      const doc = Object.values(tables)
        .flat()
        .find((row) => row._id === id)!;
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) delete doc[key];
        else doc[key] = value;
      }
    },
  };
  return {
    ctx: { db } as any,
    tables,
    reads: () => reads,
    resetReads: () => (reads = 0),
  };
}

const run = (fn: unknown, ctx: unknown, args: Record<string, unknown>) =>
  (fn as { handler: (ctx: unknown, args: unknown) => Promise<any> }).handler(
    ctx,
    {
      serviceKey: "test",
      ...args,
    },
  );

describe("notes recall backend", () => {
  let db: ReturnType<typeof createDb>;
  let projectAlpha: string;
  let projectOther: string;

  const create = (args: Record<string, unknown>) =>
    run(notes.createNoteForBackend, db.ctx, {
      userId: "user-1",
      category: "general",
      ...args,
    });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPreserved.length = 0;
    db = createDb();
    projectAlpha = await db.ctx.db.insert("projects", { user_id: "user-1" });
    projectOther = await db.ctx.db.insert("projects", { user_id: "user-2" });
    await db.ctx.db.insert("chats", {
      id: "chat-alpha",
      user_id: "user-1",
      project_id: projectAlpha,
    });
    await db.ctx.db.insert("chats", {
      id: "chat-foreign",
      user_id: "user-2",
      project_id: projectOther,
    });
    dbActions.getNoteRecallCandidates.mockImplementation(
      (args: Record<string, unknown>) =>
        run(notes.getNoteRecallCandidatesForBackend, db.ctx, args),
    );
  });

  it("derives the project only from the caller's own chat", async () => {
    await create({ title: "Own", content: "x", chatId: "chat-alpha" });
    await create({
      title: "Foreign chat",
      content: "x",
      chatId: "chat-foreign",
    });
    const [own, foreign] = db.tables.notes;
    expect(own.project_id).toBe(projectAlpha);
    expect(foreign.project_id).toBeUndefined();
  });

  it("normalizes targets and rejects broadening or credential-bearing ones", async () => {
    await create({
      title: "A",
      content: "x",
      target: "HTTPS://Alpha.Example/",
    });
    expect(db.tables.notes[0].target).toBe("https://alpha.example");
    for (const target of [
      "*.alpha.example",
      "https://alpha.example/api",
      "https://u:p@alpha.example",
    ]) {
      const result = await create({ title: "B", content: "x", target });
      expect(result.success).toBe(false);
    }
    expect(db.tables.notes).toHaveLength(1);
  });

  it("keeps observed_at on edits and changes it only for a new observation", async () => {
    const { note_id } = await create({
      title: "IDOR",
      content: "old",
      category: "findings",
      target: "alpha.example",
      observedAt: Date.UTC(2026, 10, 3),
    });
    await run(notes.updateNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
      content: "edited",
    });
    expect(db.tables.notes[0]).toMatchObject({
      content: "edited",
      observed_at: Date.UTC(2026, 10, 3),
    });
    await run(notes.updateNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
      observedAt: Date.UTC(2026, 10, 10),
      target: null,
    });
    expect(db.tables.notes[0].observed_at).toBe(Date.UTC(2026, 10, 10));
    expect(db.tables.notes[0]).not.toHaveProperty("target");
  });

  it("reads full notes only for their owner, in safe continuation pages", async () => {
    const content = `${"😀".repeat(5)}tail`;
    const { note_id } = await create({ title: "Long", content });
    const other = await run(notes.getNoteForBackend, db.ctx, {
      userId: "user-2",
      noteId: note_id,
    });
    expect(other).toEqual({
      success: false,
      error: `Note '${note_id}' not found`,
    });

    // An offset inside a surrogate pair snaps back instead of emitting half a character.
    const page = await run(notes.getNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
      offset: 3,
      maxChars: 3,
    });
    expect(page.note).toMatchObject({
      content_offset: 2,
      content: "😀",
      content_length: content.length,
    });
  });

  it("keeps a searchable prefix when the next character crosses the limit", async () => {
    const prefix = "a".repeat(199);
    const { note_id } = await create({ title: "Match", content: prefix });
    await create({ title: "Other", content: "unrelated" });
    const page = await run(notes.listNoteSummariesForBackend, db.ctx, {
      userId: "user-1",
      search: prefix + "😀tail",
    });
    expect(page.notes).toEqual([expect.objectContaining({ note_id })]);
  });

  it("paginates compact summaries without losing or repeating notes", async () => {
    for (let i = 0; i < 7; i++) {
      await create({ title: `n${i}`, content: "x".repeat(400) });
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await run(notes.listNoteSummariesForBackend, db.ctx, {
        userId: "user-1",
        limit: 3,
        cursor,
      });
      expect(page.success).toBe(true);
      for (const note of page.notes) {
        expect(note.preview.length).toBeLessThanOrEqual(281);
        expect(note.preview_truncated).toBe(true);
        expect(note).not.toHaveProperty("content");
        seen.push(note.note_id);
      }
      cursor = page.next_cursor;
      expect(page.has_more).toBe(cursor !== undefined);
    } while (cursor);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  it("recalls only the asked target plus applicable general context, within budget", async () => {
    await create({
      title: "Prefer read-only probes",
      content: "GET and HEAD first.",
    });
    await create({
      title: "Alpha invoice IDOR",
      content: "Invoice export returns other tenants' PDFs.",
      category: "findings",
      target: "alpha.example",
      observedAt: Date.UTC(2026, 10, 3),
    });
    await create({
      title: "Beta admin panel",
      content: "Exposed admin.",
      category: "findings",
      target: "beta.example",
    });
    // A targeted note is excluded for other targets even in the general category.
    await create({
      title: "Beta scope rules",
      content: "Weekend only.",
      target: "beta.example",
    });
    // Untargeted non-general notes need keyword relevance to the task.
    await create({
      title: "GraphQL batching trick",
      content: "Alias batching.",
      category: "methodology",
    });
    await create({
      title: "Other user's Alpha note",
      content: "x",
      target: "alpha.example",
      userId: "user-2",
    });
    await create({
      title: "Other project Alpha note",
      content: "x",
      target: "alpha.example",
      chatId: "chat-alpha",
    });

    const result = await buildRelevantNotesSection({
      userId: "user-1",
      scope: {
        taskText:
          "What do we know about https://alpha.example before I retest invoice export?",
      },
    });

    expect(result.section).toContain("Alpha invoice IDOR");
    expect(result.section).toContain(
      "target: alpha.example; observed 2026-11-03",
    );
    expect(result.section).toContain("Prefer read-only probes");
    expect(result.section).not.toMatch(/Beta|GraphQL|Other user|Other project/);
    expect(result).toMatchObject({ noteCount: 2, targetedCount: 1 });
    expect(result.tokenCount).toBeLessThanOrEqual(1_500);

    // Inside the owning project, its notes become eligible.
    const inProject = await buildRelevantNotesSection({
      userId: "user-1",
      scope: { taskText: "alpha.example status", projectId: projectAlpha },
    });
    expect(inProject.section).toContain("Other project Alpha note");
  });

  it("only honors a live project owned by the caller", async () => {
    await create({
      title: "Alpha project note",
      content: "x",
      target: "alpha.example",
      chatId: "chat-alpha",
    });
    const recall = (userId: string) =>
      run(notes.getNoteRecallCandidatesForBackend, db.ctx, {
        userId,
        projectId: projectAlpha,
        targets: ["alpha.example"],
      });
    expect(await recall("user-1")).toHaveLength(1);
    await db.ctx.db.patch(projectAlpha, { deletion_started_at: 1 });
    expect(await recall("user-1")).toEqual([]);
  });

  it("bounds candidate reads regardless of note volume", async () => {
    for (let i = 0; i < 300; i++) {
      await create({
        title: `g${i}`,
        content: "alpha invoice",
        target: i % 2 ? "alpha.example" : undefined,
      });
    }
    db.resetReads();
    await run(notes.getNoteRecallCandidatesForBackend, db.ctx, {
      userId: "user-1",
      targets: ["alpha.example", "https://alpha.example"],
      searchText: "alpha invoice",
    });
    // Per target key, metadata search, untargeted general, content search.
    expect(db.reads()).toBeLessThanOrEqual(6 * 2 + 15 + 25 + 10);
  });

  it("keeps older unscoped preferences in the legacy dump behind many scoped notes", async () => {
    await create({ title: "Old preference", content: "x" });
    for (let i = 0; i < 210; i++) {
      await create({
        title: `Scoped ${i}`,
        content: "x",
        target: i % 2 ? "alpha.example" : undefined,
        chatId: i % 2 ? undefined : "chat-alpha",
      });
    }
    const legacy = await run(notes.getNotesForBackend, db.ctx, {
      userId: "user-1",
      subscription: "pro",
    });
    expect(legacy.map((note: { title: string }) => note.title)).toEqual([
      "Old preference",
    ]);
  });

  it("recalls a named engagement label behind many alphabetically earlier labels", async () => {
    for (let i = 0; i < 15; i++) {
      await create({
        title: `Acme ${i}`,
        content: "x",
        category: "findings",
        target: "label:acme",
      });
    }
    await create({
      title: "Scope rules",
      content: "Weekdays only.",
      category: "findings",
      target: "label:zulu bank",
    });
    const result = await buildRelevantNotesSection({
      userId: "user-1",
      scope: { taskText: "Continue the zulu bank engagement" },
    });
    expect(result.section).toContain("Scope rules");
    expect(result.section).not.toContain("Acme");
  });

  it("recalls untargeted notes whose title or tags match the task", async () => {
    await create({
      title: "GraphQL batching",
      content: "Combine aliases to reduce requests.",
      category: "methodology",
    });
    await create({
      title: "Rate limits",
      content: "Rotate tokens.",
      category: "methodology",
      tags: ["ratelimit"],
    });
    const result = await buildRelevantNotesSection({
      userId: "user-1",
      scope: { taskText: "GraphQL" },
    });
    expect(result.section).toContain("GraphQL batching");
    const byTag = await buildRelevantNotesSection({
      userId: "user-1",
      scope: { taskText: "check the ratelimit behaviour" },
    });
    expect(byTag.section).toContain("Rate limits");
  });

  it.each([
    ["a typical short request", "label:q4", "Retest q4 login"],
    ["a stopword-only label", "label:this and that", "Continue this and that"],
  ])("retrieves %s named by the task (%s)", async (_, target, taskText) => {
    for (let i = 0; i < 15; i++) {
      await create({
        title: `Acme ${i}`,
        content: "x",
        category: "findings",
        target: "label:acme",
      });
    }
    await create({
      title: "Scope rules",
      content: "Weekdays only.",
      category: "findings",
      target,
    });
    const result = await buildRelevantNotesSection({
      userId: "user-1",
      scope: { taskText },
    });
    expect(result.section).toContain("Scope rules");
    expect(result.section).not.toContain("Acme");
  });

  it("keeps a keyword match that lies beyond the leading excerpt", async () => {
    await create({
      title: "Long methodology",
      // Stopwords in the task also occur early; they must not pin the excerpt.
      content: `${"the filler ".repeat(200)}graphql introspection is enabled.`,
      category: "methodology",
    });
    const result = await buildRelevantNotesSection({
      userId: "user-1",
      scope: { taskText: "show the graphql notes" },
    });
    expect(result.section).toContain("Long methodology");
    expect(result.section).toContain("graphql introspection");
  });

  it("maintains search metadata on every write path", async () => {
    const { note_id } = await create({
      title: "IDOR",
      content: "x",
      tags: ["auth"],
      target: "label:Acme Q4",
    });
    expect(db.tables.notes[0].search_metadata).toBe("acme q4 IDOR auth");
    await run(notes.updateNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
      title: "Invoice IDOR",
      target: null,
    });
    expect(db.tables.notes[0].search_metadata).toBe("Invoice IDOR auth");
  });

  it("hands the pre-edit note to be kept only for text edits", async () => {
    const { note_id } = await create({ title: "IDOR", content: "v1" });
    await run(notes.updateNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
      content: "v2",
    });
    // Metadata and unchanged text are not copied.
    await run(notes.updateNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
      title: "IDOR",
      content: "v2",
      tags: ["auth"],
      observedAt: 1,
      recheckAfter: 2,
    });

    expect(mockPreserved).toEqual([
      expect.objectContaining({
        table: "notes",
        by: "notes:updateNoteForBackend",
        content: "v1",
      }),
    ]);
  });

  it("refuses a banned account's note edits before changing anything", async () => {
    const { note_id } = await create({ title: "IDOR", content: "evidence" });
    const before = { ...db.tables.notes[0] };
    const { assertUserCanAccessChatHistory } = jest.requireMock(
      "../lib/suspensionGuards",
    ) as { assertUserCanAccessChatHistory: jest.Mock<any> };
    const banned = new Error("Account suspended");
    assertUserCanAccessChatHistory.mockRejectedValue(banned);
    try {
      await expect(
        run(notes.updateNoteForBackend, db.ctx, {
          userId: "user-1",
          noteId: note_id,
          content: "replaced",
        }),
      ).rejects.toBe(banned);
    } finally {
      assertUserCanAccessChatHistory.mockImplementation(async () => {});
    }
    expect(db.tables.notes[0]).toEqual(before);
  });

  it("rejects a continuation after the note changes, even at the same length", async () => {
    const { note_id } = await create({ title: "Long", content: "abcdefgh" });
    const first = await run(notes.getNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
      maxChars: 4,
    });
    expect(first.note.content).toBe("abcd");
    await run(notes.updateNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
      content: "ABCDEFGH",
    });
    const next = await run(notes.getNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
      offset: 4,
      revision: first.note.content_revision,
    });
    expect(next).toEqual({
      success: false,
      error: expect.stringContaining("Restart get_note without a cursor"),
    });
  });

  it("does not let newer notes from another project crowd out the current project", async () => {
    const projectBeta = await db.ctx.db.insert("projects", {
      user_id: "user-1",
    });
    await db.ctx.db.insert("chats", {
      id: "chat-beta",
      user_id: "user-1",
      project_id: projectBeta,
    });
    await create({
      title: "Current project Alpha note",
      content: "x",
      target: "alpha.example",
      chatId: "chat-alpha",
    });
    await create({ title: "Unprojected preference", content: "x" });
    for (let i = 0; i < 8; i++) {
      await create({
        title: `Other project Alpha ${i}`,
        content: "x",
        target: "alpha.example",
        chatId: "chat-beta",
      });
    }
    for (let i = 0; i < 30; i++) {
      await create({
        title: `Other project preference ${i}`,
        content: "x",
        chatId: "chat-beta",
      });
    }

    const candidates = await run(
      notes.getNoteRecallCandidatesForBackend,
      db.ctx,
      {
        userId: "user-1",
        projectId: projectAlpha,
        targets: ["alpha.example"],
      },
    );
    const titles = candidates.map((note: { title: string }) => note.title);
    expect(titles).toEqual(
      expect.arrayContaining([
        "Current project Alpha note",
        "Unprojected preference",
      ]),
    );
    expect(
      titles.some((title: string) => title.startsWith("Other project")),
    ).toBe(false);
  });

  it("bounds legacy metadata returned to tools", async () => {
    const { note_id } = await create({ title: "x", content: "body" });
    Object.assign(db.tables.notes[0], {
      title: "題".repeat(5_000),
      tags: Array.from({ length: 500 }, (_, i) => `${i}-${"t".repeat(500)}`),
    });
    const { note } = await run(notes.getNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
    });
    expect(note.title.length).toBeLessThanOrEqual(201);
    expect(note.tags).toHaveLength(12);
    expect(note.tags.every((tag: string) => tag.length <= 65)).toBe(true);
  });

  it("omits original and caller-supplied content from updateNote responses to avoid 2x-3x duplication", async () => {
    const initialBody = "Initial note body ".repeat(200);
    const updatedBody = "Updated note body ".repeat(200);
    const { note_id } = await create({
      title: "Findings",
      content: initialBody,
      category: "findings",
      tags: ["idor"],
    });

    const contentUpdate = await run(notes.updateNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
      title: "Updated Findings",
      content: updatedBody,
    });
    expect(contentUpdate).toEqual({
      success: true,
      modified: {
        title: "Updated Findings",
        category: "findings",
        tags: ["idor"],
      },
    });
    expect(contentUpdate).not.toHaveProperty("original");
    expect(contentUpdate.modified).not.toHaveProperty("content");

    const metadataOnlyUpdate = await run(notes.updateNoteForBackend, db.ctx, {
      userId: "user-1",
      noteId: note_id,
      tags: ["idor", "verified"],
    });
    expect(metadataOnlyUpdate).not.toHaveProperty("original");
    expect(metadataOnlyUpdate.modified.content.length).toBeLessThanOrEqual(281);
    expect(metadataOnlyUpdate.modified.content.endsWith("…")).toBe(true);
  });

  it("dispatches note recall queries concurrently in a single parallel wave", async () => {
    await create({
      title: "Alpha target",
      content: "alpha endpoint finding",
      category: "findings",
      target: "alpha.example",
    });
    await create({
      title: "Beta target",
      content: "beta endpoint finding",
      category: "findings",
      target: "beta.example",
    });
    await create({
      title: "General note",
      content: "alpha methodology checklist",
      category: "general",
    });

    let inFlight = 0;
    let maxInFlight = 0;
    let totalQueries = 0;
    const origQuery = db.ctx.db.query.bind(db.ctx.db);
    const wrappedDb = {
      ...db.ctx.db,
      query(table: string) {
        const builder = origQuery(table);
        const wrapTake = (inner: any) => ({
          ...inner,
          order(direction: "asc" | "desc") {
            return wrapTake(inner.order(direction));
          },
          async take(n: number) {
            totalQueries++;
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 10));
            const rows = await inner.take(n);
            inFlight--;
            return rows;
          },
        });
        return {
          withIndex: (name: string, build: (q: any) => unknown) =>
            wrapTake(builder.withIndex(name, build)),
          withSearchIndex: (name: string, build: (q: any) => unknown) =>
            wrapTake(builder.withSearchIndex(name, build)),
        };
      },
    };

    const recalled = await run(
      notes.getNoteRecallCandidatesForBackend,
      { ...db.ctx, db: wrappedDb },
      {
        userId: "user-1",
        targets: ["alpha.example", "beta.example"],
        searchText: "alpha methodology",
      },
    );

    expect(totalQueries).toBe(5);
    expect(maxInFlight).toBe(5);
    expect(recalled).toHaveLength(3);
  });

  it("deletes user notes in bounded batches and schedules continuation batches", async () => {
    for (let i = 0; i < 25; i++) {
      await create({
        title: `Note ${i}`,
        content: `Body ${i}`,
      });
    }
    expect(db.tables.notes).toHaveLength(25);

    const scheduled: Array<{ fn: unknown; args: unknown }> = [];
    const ctxWithScheduler = {
      ...db.ctx,
      db: {
        ...db.ctx.db,
        delete: async (id: string) => {
          db.tables.notes = db.tables.notes.filter((row) => row._id !== id);
        },
      },
      auth: {
        getUserIdentity: async () => ({ subject: "user-1" }),
      },
      scheduler: {
        runAfter: jest.fn(
          async (_delay: number, fn: unknown, args: unknown) => {
            scheduled.push({ fn, args });
          },
        ),
      },
    };

    await (notes.deleteAllUserNotes as any).handler(ctxWithScheduler, {});
    expect(db.tables.notes).toHaveLength(21);
    expect(scheduled).toHaveLength(1);
    const continuationArgs = scheduled[0]!.args as {
      userId: string;
      maxCreationTime: number;
    };
    expect(scheduled[0]!.fn).toBe("notes:deleteAllUserNotesBatch");
    expect(continuationArgs.userId).toBe("user-1");
    expect(typeof continuationArgs.maxCreationTime).toBe("number");

    // Editing a remaining pre-request note between batches (advancing
    // updated_at and moving its category) must not exempt it from deletion.
    const remainingToEdit = db.tables.notes[db.tables.notes.length - 1]!;
    const cutoffUpdatedAt = remainingToEdit.updated_at;
    remainingToEdit.updated_at = cutoffUpdatedAt + 10_000;
    remainingToEdit.category = "plan";

    // Both a post-request note sharing the exact cutoff updated_at millisecond
    // (higher _creationTime) and one saved later must survive all continuations.
    db.tables.notes.push(
      {
        _id: "notes:post-same-ms",
        _creationTime: continuationArgs.maxCreationTime + 0.001,
        user_id: "user-1",
        note_id: "postSameMs",
        title: "Saved in same millisecond after delete-all",
        content: "Must remain available",
        category: "findings",
        tags: [],
        updated_at: cutoffUpdatedAt,
        tokens: 10,
      },
      {
        _id: "notes:post-later-ms",
        _creationTime: continuationArgs.maxCreationTime + 50,
        user_id: "user-1",
        note_id: "postLaterMs",
        title: "Saved after delete-all",
        content: "Must remain available",
        category: "findings",
        tags: [],
        updated_at: cutoffUpdatedAt + 50,
        tokens: 10,
      },
    );

    let nextArgs: unknown = continuationArgs;
    while (nextArgs) {
      scheduled.length = 0;
      await (notes.deleteAllUserNotesBatch as any).handler(
        ctxWithScheduler,
        nextArgs,
      );
      nextArgs = scheduled[0]?.args;
    }
    expect(db.tables.notes.map((n) => n.note_id)).toEqual([
      "postSameMs",
      "postLaterMs",
    ]);
    expect(scheduled).toEqual([]);
  });

  it("respects the 4 MiB byte cap per batch when deleting large notes", async () => {
    const bigBody = "a".repeat(1_500_000);
    for (let i = 0; i < 5; i++) {
      db.tables.notes.push({
        _id: `notes:big-${i}`,
        _creationTime: i + 1,
        user_id: "user-1",
        note_id: `big${i}`,
        title: `Big ${i}`,
        content: bigBody,
        category: "general",
        tags: [],
        updated_at: i + 1,
        tokens: 1,
      });
    }

    const scheduled: Array<{ fn: unknown; args: unknown }> = [];
    const ctxWithScheduler = {
      ...db.ctx,
      db: {
        ...db.ctx.db,
        delete: async (id: string) => {
          db.tables.notes = db.tables.notes.filter((row) => row._id !== id);
        },
      },
      auth: {
        getUserIdentity: async () => ({ subject: "user-1" }),
      },
      scheduler: {
        runAfter: jest.fn(
          async (_delay: number, fn: unknown, args: unknown) => {
            scheduled.push({ fn, args });
          },
        ),
      },
    };

    await (notes.deleteAllUserNotes as any).handler(ctxWithScheduler, {});
    // Each note is ~1.5 MiB, so only 2 fit within the 4 MiB batch byte cap.
    expect(db.tables.notes).toHaveLength(3);
    expect(scheduled).toHaveLength(1);
    const batch1Args = scheduled[0]!.args;

    scheduled.length = 0;
    await (notes.deleteAllUserNotesBatch as any).handler(
      ctxWithScheduler,
      batch1Args,
    );
    expect(db.tables.notes).toHaveLength(1);
    expect(scheduled).toHaveLength(1);
    const batch2Args = scheduled[0]!.args;

    scheduled.length = 0;
    await (notes.deleteAllUserNotesBatch as any).handler(
      ctxWithScheduler,
      batch2Args,
    );
    expect(db.tables.notes).toHaveLength(0);
    expect(scheduled).toEqual([]);
  });

  it("deletes 17 ~1 MiB notes across continuations while staying under the 16 MiB transaction read cap", async () => {
    const oneMiB = "x".repeat(1024 * 1024);
    const categories = [
      "general",
      "findings",
      "methodology",
      "questions",
      "plan",
    ];
    for (let i = 0; i < 17; i++) {
      db.tables.notes.push({
        _id: `notes:huge-${i}`,
        _creationTime: i + 1,
        user_id: "user-1",
        note_id: `huge${i}`,
        title: `Huge ${i}`,
        content: oneMiB,
        category: categories[i % categories.length],
        tags: [],
        updated_at: i + 1,
        tokens: 1,
      });
    }

    const CONVEX_READ_LIMIT = 16 * 1024 * 1024;
    let currentTxReadBytes = 0;
    let maxTxReadBytes = 0;
    const scheduled: Array<{ fn: unknown; args: unknown }> = [];

    const recordRows = (rows: Array<Record<string, unknown>>) => {
      for (const row of rows) {
        currentTxReadBytes += Buffer.byteLength(JSON.stringify(row), "utf8");
      }
      if (currentTxReadBytes > maxTxReadBytes) {
        maxTxReadBytes = currentTxReadBytes;
      }
      if (currentTxReadBytes >= CONVEX_READ_LIMIT) {
        throw new Error(
          `Simulated Convex 16 MiB read limit exceeded: ${currentTxReadBytes}`,
        );
      }
    };

    const boundedDb = {
      ...db.ctx.db,
      query(table: string) {
        const builder = db.ctx.db.query(table);
        const wrapResults = (res: any): any => ({
          ...res,
          order(direction: "asc" | "desc") {
            return wrapResults(res.order(direction));
          },
          async first() {
            const row = await res.first();
            if (row) recordRows([row]);
            return row;
          },
          async take(n: number) {
            const rows = await res.take(n);
            recordRows(rows);
            return rows;
          },
        });
        return {
          withIndex: (name: string, build: (q: any) => unknown) =>
            wrapResults(builder.withIndex(name, build)),
          withSearchIndex: (name: string, build: (q: any) => unknown) =>
            wrapResults(builder.withSearchIndex(name, build)),
        };
      },
      delete: async (id: string) => {
        const existing = db.tables.notes.find((row) => row._id === id);
        if (existing) {
          recordRows([existing]);
        }
        db.tables.notes = db.tables.notes.filter((row) => row._id !== id);
      },
    };

    const ctxWithScheduler = {
      ...db.ctx,
      db: boundedDb,
      auth: {
        getUserIdentity: async () => ({ subject: "user-1" }),
      },
      scheduler: {
        runAfter: jest.fn(
          async (_delay: number, fn: unknown, args: unknown) => {
            scheduled.push({ fn, args });
          },
        ),
      },
    };

    currentTxReadBytes = 0;
    await (notes.deleteAllUserNotes as any).handler(ctxWithScheduler, {});

    let continuations = 0;
    while (scheduled.length > 0) {
      const next = scheduled.shift()!;
      continuations++;
      currentTxReadBytes = 0;
      await (notes.deleteAllUserNotesBatch as any).handler(
        ctxWithScheduler,
        next.args,
      );
    }

    expect(db.tables.notes).toHaveLength(0);
    expect(continuations).toBeGreaterThanOrEqual(4);
    expect(maxTxReadBytes).toBeLessThan(CONVEX_READ_LIMIT);
  });
});
