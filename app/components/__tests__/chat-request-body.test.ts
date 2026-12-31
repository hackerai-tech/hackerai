import type { ChatMessage } from "@/types";
import { prepareOutgoingChatRequestBody } from "../chat";

describe("prepareOutgoingChatRequestBody", () => {
  it("strips file URLs, data-terminal chunks, and heartbeats even when regenerate/retry supplies body.messages", () => {
    const regenerateMessage = {
      id: "user-2",
      role: "user",
      parts: [
        { type: "text", text: "Re-analyze both attachments" },
        {
          type: "file",
          fileId: "file_s3_1",
          mediaType: "application/pdf",
          filename: "report.pdf",
          url: "https://s3.example.com/signed-url-that-must-not-upload?sig=secret",
        },
        {
          type: "file",
          storage: "local-desktop",
          localAttachmentId: "local-1",
          localPath: "/Users/alice/notes.txt",
          mediaType: "text/plain",
          url: "blob:https://app.invalid/temp-preview",
        },
        { type: "data-agent-heartbeat", data: { timestamp: 123 } },
      ],
    } as unknown as ChatMessage;

    const prepared = prepareOutgoingChatRequestBody({
      chatId: "chat-1",
      lastMessage: [],
      body: {
        mode: "agent",
        regenerate: true,
        useClientMessagesForRegenerate: true,
        messages: [regenerateMessage],
        todos: [{ id: "t1", content: "Unused todos", status: "pending" }],
      },
      projectId: "proj-1",
    });

    expect(prepared.chatId).toBe("chat-1");
    expect(prepared.projectId).toBe("proj-1");
    expect(prepared).not.toHaveProperty("todos");
    expect(prepared.messages).toEqual([
      {
        id: "user-2",
        role: "user",
        parts: [
          { type: "text", text: "Re-analyze both attachments" },
          {
            type: "file",
            fileId: "file_s3_1",
            mediaType: "application/pdf",
            filename: "report.pdf",
          },
          {
            type: "file",
            storage: "local-desktop",
            localAttachmentId: "local-1",
            localPath: "/Users/alice/notes.txt",
            mediaType: "text/plain",
          },
        ],
      },
    ]);
  });

  it("preserves cleaned todos for deferred regeneration and edits but not ordinary sends", () => {
    const todos = [
      { id: "t1", content: "Keep for deferred free-Ask", status: "pending" },
    ];
    const deferredBody = prepareOutgoingChatRequestBody({
      chatId: "chat-1",
      lastMessage: [],
      body: {
        mode: "ask",
        messages: [],
        regenerate: true,
        deferredRegenerateAssistantIds: ["assistant-1"],
        todos,
      },
    });
    expect(deferredBody.todos).toEqual(todos);
    expect(deferredBody.messages).toEqual([]);

    const edit = {
      messageId: "user-1",
      newContent: "Revision",
      fileIds: [],
      expectedAssistantIds: ["assistant-1"],
    };
    const editBody = prepareOutgoingChatRequestBody({
      chatId: "chat-1",
      lastMessage: [],
      body: {
        mode: "ask",
        messages: [],
        regenerate: true,
        deferredAskEdit: edit,
        todos,
      },
    });
    expect(editBody).toMatchObject({
      todos,
      messages: [],
      deferredAskEdit: edit,
    });

    expect(editBody).not.toHaveProperty("deferredRegenerateAssistantIds");

    const normalBody = prepareOutgoingChatRequestBody({
      chatId: "chat-1",
      lastMessage: [
        {
          id: "user-1",
          role: "user",
          parts: [{ type: "text", text: "Hello" }],
        } as ChatMessage,
      ],
      body: {
        mode: "ask",
        todos,
      },
    });
    expect(normalBody).not.toHaveProperty("todos");
    expect(normalBody.messages).toHaveLength(1);
  });
});
