jest.mock("../lib/serviceFunctions", () => ({
  query: (config: unknown) => config,
  mutation: (config: unknown) => config,
}));
jest.mock("../lib/utils", () => ({ validateServiceKey: jest.fn() }));

import { getNotesForBackend } from "../notes";

function setup(tokens = 1000) {
  let reads = 0;
  const order = jest.fn(() => ({
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < 10_000; i++) {
        reads++;
        yield {
          note_id: `note-${i}`,
          title: "Note",
          content: "context",
          category: "general",
          tags: [],
          updated_at: 10_000 - i,
          tokens,
        };
      }
    },
  }));
  const range = { eq: jest.fn().mockReturnThis() };
  const withIndex = jest.fn(
    (_: string, build: (q: typeof range) => unknown) => {
      build(range);
      return { order };
    },
  );
  return {
    ctx: { db: { query: jest.fn(() => ({ withIndex })) } },
    withIndex,
    range,
    order,
    reads: () => reads,
  };
}

describe("prompt notes read budget", () => {
  it.each([
    ["free", 5],
    ["pro", 15],
  ] as const)(
    "reads only the %s prompt budget out of 10,000 notes",
    async (subscription, count) => {
      const db = setup();
      const result = await (getNotesForBackend as any).handler(db.ctx, {
        serviceKey: "test",
        userId: "user-1",
        subscription,
      });
      expect(result).toHaveLength(count);
      expect(db.reads()).toBe(count);
      // Scope is part of the index range, so scoped notes cannot consume reads.
      expect(db.withIndex).toHaveBeenCalledWith(
        "by_user_and_project_and_target_and_category_and_updated",
        expect.any(Function),
      );
      expect(db.range.eq.mock.calls).toEqual([
        ["user_id", "user-1"],
        ["project_id", undefined],
        ["target", undefined],
        ["category", "general"],
      ]);
      expect(db.order).toHaveBeenCalledWith("desc");
      expect(result[0].note_id).toBe("note-0");
    },
  );

  it.each([0, NaN, 1])(
    "bounds tiny or invalid token counts (%s)",
    async (tokens) => {
      const db = setup(tokens);
      const result = await (getNotesForBackend as any).handler(db.ctx, {
        serviceKey: "test",
        userId: "user-1",
        subscription: "pro",
      });
      expect(result).toHaveLength(100);
      expect(db.reads()).toBe(100);
    },
  );

  it("bounds reads when consecutive notes exceed the remaining budget", async () => {
    const db = setup(3000);
    expect(
      await (getNotesForBackend as any).handler(db.ctx, {
        serviceKey: "test",
        userId: "user-1",
      }),
    ).toHaveLength(1);
    // 1 accepted note + at most 20 skipped oversized notes (never all 10,000).
    expect(db.reads()).toBe(21);
  });

  it("skips an oversized newest general note instead of hiding smaller older notes", async () => {
    const rows = [
      {
        note_id: "huge-note",
        title: "Huge dump",
        content: "oversized",
        category: "general",
        tags: [],
        updated_at: 3000,
        tokens: 6000,
      },
      {
        note_id: "pref-1",
        title: "Read-only first",
        content: "Start with GET/HEAD",
        category: "general",
        tags: [],
        updated_at: 2000,
        tokens: 400,
      },
      {
        note_id: "pref-2",
        title: "Scope guardrails",
        content: "Avoid destructive payloads",
        category: "general",
        tags: [],
        updated_at: 1000,
        tokens: 500,
      },
    ];
    let reads = 0;
    const order = jest.fn(() => ({
      async *[Symbol.asyncIterator]() {
        for (const row of rows) {
          reads++;
          yield row;
        }
      },
    }));
    const range = { eq: jest.fn().mockReturnThis() };
    const withIndex = jest.fn(
      (_: string, build: (q: typeof range) => unknown) => {
        build(range);
        return { order };
      },
    );
    const ctx = { db: { query: jest.fn(() => ({ withIndex })) } };

    const result = await (getNotesForBackend as any).handler(ctx, {
      serviceKey: "test",
      userId: "user-1",
      subscription: "free",
    });

    expect(result.map((note: { note_id: string }) => note.note_id)).toEqual([
      "pref-1",
      "pref-2",
    ]);
    expect(reads).toBe(3);
  });

  it("stops scanning oversized notes at the cumulative byte budget and preserves already accepted notes", async () => {
    const oneMiB = "a".repeat(1024 * 1024);
    const rows = [
      {
        note_id: "small-accepted",
        title: "Keep me",
        content: "short preference",
        category: "general",
        tags: [],
        updated_at: 20_000,
        tokens: 200,
      },
      ...Array.from({ length: 18 }, (_, i) => ({
        note_id: `huge-${i}`,
        title: `Huge ${i}`,
        content: oneMiB,
        category: "general",
        tags: [],
        updated_at: 19_000 - i,
        tokens: 20_000,
      })),
    ];
    let reads = 0;
    let bytesRead = 0;
    const order = jest.fn(() => ({
      async *[Symbol.asyncIterator]() {
        for (const row of rows) {
          reads++;
          bytesRead += row.title.length + row.content.length;
          yield row;
        }
      },
    }));
    const range = { eq: jest.fn().mockReturnThis() };
    const withIndex = jest.fn(
      (_: string, build: (q: typeof range) => unknown) => {
        build(range);
        return { order };
      },
    );
    const ctx = { db: { query: jest.fn(() => ({ withIndex })) } };

    const result = await (getNotesForBackend as any).handler(ctx, {
      serviceKey: "test",
      userId: "user-1",
      subscription: "free",
    });

    expect(result.map((note: { note_id: string }) => note.note_id)).toEqual([
      "small-accepted",
    ]);
    expect(reads).toBeLessThanOrEqual(6);
    expect(bytesRead).toBeLessThan(6 * 1024 * 1024);
  });
});
