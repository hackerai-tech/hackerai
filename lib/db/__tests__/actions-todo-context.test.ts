import { MAX_TOKENS_PAID } from "@/lib/token-limits";
const mockQuery = jest.fn();
jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("../convex-client", () => ({
  getConvexClient: () => ({ query: mockQuery }),
  setConvexUrl: jest.fn(),
}));
jest.mock("@/lib/chat/chat-processor", () => ({
  fixIncompleteMessageParts: (x: unknown) => x,
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
  },
}));

import { getMessagesByChatId } from "../actions";

it.each(["agent", "ask"] as const)(
  "reattaches current stored todos when resuming a saved summary in %s",
  async (mode) => {
    mockQuery.mockReset();
    const todos = [
      {
        id: "opaque-42",
        content: "Verify webhook replay defense",
        status: "pending",
        sourceMessageId: "old-assistant",
      },
    ];
    mockQuery
      .mockResolvedValueOnce({
        id: "chat-test",
        todos,
        latest_summary_id: "summary-test",
      })
      .mockResolvedValueOnce({
        summary_text: "The assessment is ongoing.",
        summary_up_to_message_id: "old-assistant",
      })
      .mockResolvedValueOnce({
        page: [
          {
            id: "old-assistant",
            role: "assistant",
            parts: [{ type: "text", text: "Working on it." }],
          },
        ],
        isDone: true,
        continueCursor: null,
      });
    const result = await getMessagesByChatId({
      chatId: "chat-test",
      userId: "user-test",
      subscription: "pro",
      mode,
      newMessages: [
        {
          id: "new-user",
          role: "user",
          parts: [{ type: "text", text: "Continue." }],
        },
      ],
    });
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(mockQuery.mock.calls[2][1]).toMatchObject({
      chatId: "chat-test",
      stopAtMessageId: "old-assistant",
    });
    expect(result.chat?.todos).toEqual(todos);
    const context = JSON.stringify(result.truncatedMessages);
    expect(context).toContain("<context_summary>");
    expect(context).toContain("<current_todos>");
    expect(context).toContain("opaque-42");
    expect(context).toContain("Verify webhook replay defense");
  },
);

it.each([
  ["agent", true, true],
  ["agent", false, false],
  ["ask", true, false],
] as const)(
  "retains long resumed history only for enabled Agent (%s, %s)",
  async (mode, enabled, retained) => {
    mockQuery.mockReset();
    const older = {
      id: "older-evidence",
      role: "user",
      parts: [{ type: "text", text: "Candidate A was rejected." }],
    };
    const recent = {
      id: "recent",
      role: "assistant",
      parts: [
        { type: "text", text: " ordinary".repeat(MAX_TOKENS_PAID + 10_000) },
      ],
    };
    mockQuery.mockResolvedValueOnce({ id: "chat-test" }).mockResolvedValueOnce({
      page: [recent, older],
      isDone: true,
      continueCursor: null,
    });
    const result = await getMessagesByChatId({
      chatId: "chat-test",
      userId: "user-test",
      subscription: "pro",
      mode,
      agentModelContextEnabled: enabled,
      newMessages: [],
    });
    expect(
      result.truncatedMessages.some(
        (message) => message.id === "older-evidence",
      ),
    ).toBe(retained);
  },
);

it("prepares the edited question with only retained stored files and no stale answer", async () => {
  const file = {
    type: "file",
    fileId: "kept",
    mediaType: "text/plain",
    url: "stored",
  };
  const original = {
    id: "q",
    role: "user",
    parts: [
      { type: "text", text: "Old question" },
      file,
      { ...file, fileId: "removed" },
    ],
  };
  mockQuery
    .mockReset()
    .mockResolvedValueOnce({ id: "chat-test", user_id: "user-test" })
    .mockResolvedValueOnce({
      page: [
        {
          id: "old-answer",
          role: "assistant",
          parts: [{ type: "text", text: "Original reply" }],
        },
        original,
      ],
      fileTokens: [
        { fileId: "kept", tokenSize: 4 },
        { fileId: "removed", tokenSize: 4 },
      ],
      isDone: true,
      continueCursor: null,
    });
  const history = await getMessagesByChatId({
    chatId: "chat-test",
    userId: "user-test",
    mode: "ask",
    subscription: "free",
    regenerate: true,
    newMessages: [],
    deferredAskEdit: {
      messageId: "q",
      newContent: "Revised question",
      fileIds: ["kept"],
      expectedAssistantIds: ["old-answer"],
    },
  });
  expect(history.truncatedMessages).toEqual([
    {
      id: "q",
      role: "user",
      parts: [{ type: "text", text: "Revised question" }, file],
    },
  ]);
  expect(original.parts[0]).toEqual({ type: "text", text: "Old question" });
});
