import { convertToModelMessagesWithSteers } from "@/lib/chat/agent-steer-model-messages";
import {
  noteStoppedRequests,
  STOPPED_REQUEST_NOTE,
  type SavedHistoryMessage,
} from "@/lib/chat/stopped-request-note";

const user = (
  id: string,
  text: string,
  user_stopped?: boolean,
): SavedHistoryMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }],
  ...(user_stopped ? { user_stopped } : {}),
});
const reply = (
  id: string,
  parts: SavedHistoryMessage["parts"],
  user_stopped?: boolean,
): SavedHistoryMessage => ({
  id,
  role: "assistant",
  parts,
  ...(user_stopped ? { user_stopped } : {}),
});
const thinking = { type: "reasoning" as const, text: "Let me start." };
const note = { type: "text" as const, text: STOPPED_REQUEST_NOTE };

describe("noteStoppedRequests", () => {
  it("marks a request stopped before any reply, and not the message after it", () => {
    const next = user("u2", "Run the second command");

    expect(
      noteStoppedRequests(
        [user("u1", "Run the first command", true), next],
        false,
      ),
    ).toEqual([
      {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Run the first command" }, note],
      },
      next,
    ]);
  });

  it("marks the request when the stopped reply only held thinking the model never sees", () => {
    const next = user("u2", "Run the second command");

    expect(
      noteStoppedRequests(
        [
          user("u1", "Run the first command"),
          reply("a1", [thinking], true),
          next,
        ],
        false,
      ),
    ).toEqual([
      {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "Run the first command" }, note],
      },
      reply("a1", [thinking]),
      next,
    ]);
  });

  it("puts the note after partial work, as the user's words", async () => {
    const work = { type: "text" as const, text: "First half done." };
    const history = noteStoppedRequests(
      [
        user("u1", "Do both halves"),
        reply("a1", [work], true),
        user("u2", "Something else"),
      ],
      false,
    );

    expect(await convertToModelMessagesWithSteers(history)).toEqual([
      { role: "user", content: [{ type: "text", text: "Do both halves" }] },
      { role: "assistant", content: [work] },
      { role: "user", content: [note] },
      { role: "user", content: [{ type: "text", text: "Something else" }] },
    ]);
  });

  it.each([
    {
      label: "is being regenerated",
      history: [user("u1", "Run it", true)],
    },
    {
      label: "is being regenerated after a thinking-only reply",
      history: [user("u1", "Run it"), reply("a1", [thinking], true)],
    },
    {
      label: "was answered by a later regeneration",
      history: [
        user("u1", "Run it", true),
        reply("a1", [{ type: "text", text: "Done." }]),
        user("u2", "Thanks"),
      ],
    },
  ])("leaves a request open when it $label", ({ history }) => {
    expect(JSON.stringify(noteStoppedRequests(history, false))).not.toContain(
      STOPPED_REQUEST_NOTE,
    );
  });
});
