/** @jest-environment node */
import { archiveDocument } from "../lib/evidenceHolds";
import { readReviewMessageExcerpt } from "../lib/reviewMessageExcerpt";
import { database } from "../../__mocks__/abuse-database";

// Synthetic identifiers and text only.
const NOW = Date.parse("2026-12-01T18:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const FROM = NOW - 7 * DAY;
const TO = NOW - DAY;
const SINCE = NOW - 2 * DAY;
const USER = "user_1";

type Fake = ReturnType<typeof database>;
let fake: Fake;

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(NOW);
  fake = database();
});
afterEach(() => jest.restoreAllMocks());

const chat = (id: string, extra: Record<string, unknown> = {}) =>
  fake.db.insert("chats", { id, user_id: USER, title: id, ...extra });

async function message(
  id: string,
  at: number,
  text: string,
  extra: Record<string, unknown> = {},
) {
  const _id = await fake.db.insert("messages", {
    id,
    chat_id: "chat_1",
    user_id: USER,
    role: "user",
    parts: [{ type: "text", text }],
    update_time: at,
    _creationTime: at,
    ...extra,
  });
  return (await fake.db.get(_id)) as { _id: string; [key: string]: unknown };
}

/** Archive a message the way the deletion guard does, then delete it. */
async function deleteHeld(
  doc: { _id: string },
  options: {
    archivedAt?: number;
    preserveUntil?: number;
    change?: "deleted" | "overwritten";
    keepLive?: boolean;
  } = {},
) {
  (Date.now as jest.Mock).mockReturnValue(options.archivedAt ?? NOW);
  await archiveDocument(fake.db as any, {
    userId: USER,
    table: "messages",
    doc,
    change: options.change ?? "deleted",
    archivedBy: "test",
    preserveUntil: options.preserveUntil ?? NOW + 365 * DAY,
  });
  (Date.now as jest.Mock).mockReturnValue(NOW);
  if (!options.keepLive) await fake.db.delete(doc._id);
}

const read = (extra: Record<string, unknown> = {}) =>
  readReviewMessageExcerpt({ db: fake.db } as any, {
    userId: USER,
    from: FROM,
    to: TO,
    keep: "oldest",
    messageChars: 1_000_000,
    totalChars: Number.POSITIVE_INFINITY,
    archiveSince: SINCE,
    ...extra,
  });

const texts = (result: { messages: { text: string }[] }) =>
  result.messages.map((message) => message.text);

describe("readReviewMessageExcerpt with archived messages", () => {
  it("ignores archived copies unless archiveSince is given", async () => {
    await chat("chat_1");
    await message("live", FROM + 2, "live text");
    await deleteHeld(await message("gone", FROM + 1, "deleted text"));

    const result = await read({ archiveSince: undefined });

    expect(result).toStrictEqual({
      messages: [{ role: "user", text: "live text" }],
      truncated: false,
    });
  });

  it("merges a deleted multipart message from a gone chat in creation order", async () => {
    await chat("chat_1");
    await message("live_1", FROM + 1, "first");
    await message("live_3", FROM + 3, "third");
    // A live row in a missing chat stays excluded; only archived copies may
    // come from a gone chat.
    await message("live_gone", FROM + 4, "live in gone chat", {
      chat_id: "gone_chat",
    });
    const large = "x".repeat(700 * 1024);
    await deleteHeld(
      await message("gone_2", FROM + 2, large, {
        chat_id: "gone_chat",
        role: "assistant",
      }),
    );
    expect(fake.tables.data_hold_archive).toHaveLength(2);

    const result = await read();

    expect(result.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    expect(texts(result)).toEqual(["first", large, "third"]);
    expect(result.truncated).toBe(true);
    expect(result.recoveredCount).toBe(1);
  });

  it("keeps the newest messages and still returns them oldest first", async () => {
    await chat("chat_1");
    await message("live_1", FROM + 1, "old live");
    await message("live_3", FROM + 3, "new live");
    await deleteHeld(await message("gone_2", FROM + 2, "middle"));

    const result = await read({ keep: "newest" });

    expect(texts(result)).toEqual(["old live", "middle", "new live"]);
    expect(result.recoveredCount).toBe(1);
  });

  it("recovers only this account's own originals from usable chats", async () => {
    await chat("chat_1");
    await chat("other_chat", { user_id: "user_2" });
    await chat("deleting_chat", { deletion_started_at: NOW - DAY });
    await deleteHeld(
      await message("other_owner", FROM + 1, "a", { chat_id: "other_chat" }),
    );
    await deleteHeld(
      await message("deleting", FROM + 2, "b", { chat_id: "deleting_chat" }),
    );
    await deleteHeld(
      await message("copy", FROM + 3, "c", { source_message_id: "src" }),
    );
    await deleteHeld(
      await message("hidden", FROM + 4, "d", { is_hidden: true }),
    );
    await deleteHeld(
      await message("handoff", FROM + 5, "e", { is_browser_handoff: true }),
    );
    await deleteHeld(
      await message("system", FROM + 6, "f", { role: "system" }),
    );
    // Archived under this account, but the original belongs to another.
    await deleteHeld(
      await message("foreign", FROM + 7, "g", { user_id: "user_2" }),
    );
    await deleteHeld(
      await message("tool_only", FROM + 8, "", {
        parts: [{ type: "tool-run", input: { command: "id" } }],
      }),
    );
    await deleteHeld(await message("kept", FROM + 9, "visible"));

    const result = await read();

    expect(texts(result)).toEqual(["visible"]);
    expect(result).toMatchObject({ truncated: true, recoveredCount: 1 });
  });

  it("uses only active deleted copies archived since the cutoff for originals in the window", async () => {
    await chat("chat_1");
    await deleteHeld(await message("early", FROM - 1, "before window"));
    await deleteHeld(await message("late", TO, "after window"));
    await deleteHeld(await message("stale", FROM + 1, "old archive"), {
      archivedAt: SINCE - 1,
    });
    await deleteHeld(await message("expired", FROM + 2, "expired"), {
      preserveUntil: NOW,
    });
    const edited = await message("edited", FROM + 3, "edited later");
    await deleteHeld(edited, { change: "overwritten", keepLive: true });
    await fake.db.delete(edited._id);
    await deleteHeld(
      await message("reedited", FROM + 4, "x", { update_time: TO }),
    );

    const result = await read();

    expect(result).toStrictEqual({ messages: [], truncated: true });
  });

  it("reports nothing recovered and leaves truncation to the live read when no copy qualifies", async () => {
    await chat("chat_1");
    await message("live", FROM + 1, "live text");

    expect(await read()).toStrictEqual({
      messages: [{ role: "user", text: "live text" }],
      truncated: false,
    });
  });

  it("reports an incomplete read when only an assistant copy was recovered or unusable", async () => {
    await chat("chat_1");
    await message("live", FROM + 1, "live text");
    await expect(read({ includeContext: true })).resolves.toMatchObject({
      truncated: false,
      context: "complete",
    });

    await deleteHeld(
      await message("gone", FROM + 2, "recovered", { role: "assistant" }),
    );
    await expect(read({ includeContext: true })).resolves.toMatchObject({
      recoveredCount: 1,
      context: "incomplete_read",
    });

    // The unreadable copy could have been the user's.
    fake.tables.data_hold_archive.at(-1).parts = 9;
    const unusable = await read({ includeContext: true });
    expect(texts(unusable)).toEqual(["live text"]);
    expect(unusable.context).toBe("incomplete_read");
  });

  it("prefers a live message and returns each original once", async () => {
    await chat("chat_1");
    const live = await message("same_id", FROM + 1, "live version");
    await deleteHeld(live, { keepLive: true });
    // A replacement row reusing the message id outside the read window.
    const replaced = await message("replaced", FROM + 2, "old text");
    await deleteHeld(replaced);
    await message("replaced", TO + 1, "new text");
    const twice = await message("twice", FROM + 3, "archived twice");
    await deleteHeld(twice, { keepLive: true });
    await deleteHeld(twice);

    const result = await read();

    expect(texts(result)).toEqual(["live version", "archived twice"]);
    expect(result.recoveredCount).toBe(1);
  });

  it("skips corrupt or incomplete copies without failing the read", async () => {
    await chat("chat_1");
    await deleteHeld(
      await message("missing_part", FROM + 1, "y".repeat(600 * 1024)),
    );
    const continuation = fake.tables.data_hold_archive.find(
      (row) => row.part === 1,
    );
    await fake.db.delete(continuation._id);
    await deleteHeld(await message("bad_json", FROM + 2, "z"));
    fake.tables.data_hold_archive.at(-1).data = new TextEncoder().encode(
      "{not json",
    ).buffer;
    await deleteHeld(await message("wrong_id", FROM + 3, "w"));
    fake.tables.data_hold_archive.at(-1).document_id = "messages-999";
    await deleteHeld(await message("too_many_parts", FROM + 4, "v"));
    fake.tables.data_hold_archive.at(-1).parts = 9;
    await deleteHeld(await message("good", FROM + 5, "intact"));

    const result = await read();

    expect(texts(result)).toEqual(["intact"]);
    expect(result).toMatchObject({ truncated: true, recoveredCount: 1 });
  });

  it("applies the message cap across live and recovered messages", async () => {
    await chat("chat_1");
    for (let index = 0; index < 119; index++)
      await message(`live_${index}`, FROM + 10 + index, `live ${index}`);
    await deleteHeld(await message("gone_a", FROM + 1, "recovered a"));
    await deleteHeld(await message("gone_b", FROM + 2, "recovered b"));

    const result = await read();

    expect(result.messages).toHaveLength(120);
    expect(texts(result).slice(0, 3)).toEqual([
      "recovered a",
      "recovered b",
      "live 0",
    ]);
    expect(result).toMatchObject({ truncated: true, recoveredCount: 2 });
  });

  it("does not recover past the point where the live read stopped", async () => {
    await chat("chat_1");
    await message("live_1", FROM + 1, "aaaa");
    await message("live_2", FROM + 2, "bbbb");
    // Exceeds the character budget, so the live read stops here.
    await message("live_3", FROM + 3, "cccccccc");
    await deleteHeld(await message("gone_late", FROM + 4, "d"));

    const result = await read({ totalChars: 10 });

    expect(result).toStrictEqual({
      messages: [
        { role: "user", text: "aaaa" },
        { role: "user", text: "bbbb" },
      ],
      truncated: true,
    });
  });

  it("stops reading the archive at its byte budget and marks the read incomplete", async () => {
    await chat("chat_1");
    for (let index = 0; index < 8; index++)
      await deleteHeld(
        await message(
          `big_${index}`,
          FROM + 1 + index,
          `${index}`.repeat(500 * 1024),
        ),
      );

    const result = await read();

    expect(result.recoveredCount).toBeGreaterThan(0);
    expect(result.recoveredCount).toBeLessThan(8);
    expect(result.truncated).toBe(true);
  });
});
