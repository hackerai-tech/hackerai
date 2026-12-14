import { describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: unknown) => config),
  query: jest.fn((config: unknown) => config),
}));
jest.mock("convex/values", () => ({
  v: {
    array: jest.fn(() => "array"),
    any: jest.fn(() => "any"),
    id: jest.fn(() => "id"),
    literal: jest.fn(() => "literal"),
    null: jest.fn(() => "null"),
    number: jest.fn(() => "number"),
    object: jest.fn(() => "object"),
    optional: jest.fn(() => "optional"),
    string: jest.fn(() => "string"),
    union: jest.fn(() => "union"),
  },
}));
jest.mock("../lib/logger", () => ({
  convexLogger: {
    warn: jest.fn(),
  },
}));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn<any>().mockResolvedValue(undefined),
  isUserBlockedFromChatHistory: jest.fn<any>().mockResolvedValue(false),
}));

const {
  forkSharedChat,
  getSharedSnapshot,
  getUserSharedChats,
  unshareAllChats,
} = require("../sharedChats") as typeof import("../sharedChats");

const agentSummary = {
  success: true,
  agents: [{ status: "running" }],
};
const legacyAgentList = {
  success: true,
  agents: [{ agent_id: "child", name: "private task", status: "running" }],
  work_ledger: [
    {
      agent_id: "child",
      objective_checkpoint: { observations: ["private child output"] },
    },
  ],
};

describe("getSharedSnapshot", () => {
  it("returns frozen, anonymous chat data with one shared-chat lookup", async () => {
    const sharedChat = {
      _id: "source-doc",
      _creationTime: 1,
      id: "source-1",
      title: "Shared title",
      user_id: "source-owner",
      share_id: "11111111-1111-4111-8111-111111111111",
      share_date: 200,
      update_time: 200,
    };
    const chatFirst = jest.fn<any>().mockResolvedValue(sharedChat);
    const messagesCollect = jest.fn<any>().mockResolvedValue([
      {
        _id: "message-2",
        _creationTime: 20,
        id: "visible-file",
        chat_id: sharedChat.id,
        user_id: sharedChat.user_id,
        role: "assistant",
        content: "download",
        parts: [
          {
            type: "file",
            name: "private.txt",
            mediaType: "text/plain",
            url: "https://secret.example/private.txt",
          },
        ],
        update_time: 150,
      },
      {
        _id: "message-1",
        _creationTime: 10,
        id: "visible-text",
        chat_id: sharedChat.id,
        user_id: sharedChat.user_id,
        role: "user",
        content: "hello",
        parts: [{ type: "text", text: "hello" }],
        update_time: 100,
      },
      {
        _id: "message-terminal",
        _creationTime: 25,
        id: "visible-terminal",
        chat_id: sharedChat.id,
        user_id: sharedChat.user_id,
        role: "assistant",
        parts: [
          {
            type: "tool-list_agents",
            state: "output-available",
            output: legacyAgentList,
          },
          {
            type: "tool-run_terminal_cmd",
            input: { command: "pwd" },
            state: "output-available",
            output: {
              result: {
                output: "project ready",
                exitCode: 0,
                workingDirectory: "/Users/owner/SecretProject",
                recordPath: "/Users/owner/SecretProject/.run.json",
              },
            },
          },
        ],
        update_time: 175,
      },
      {
        _id: "message-3",
        _creationTime: 30,
        id: "hidden",
        chat_id: sharedChat.id,
        user_id: sharedChat.user_id,
        role: "assistant",
        parts: [{ type: "text", text: "hidden" }],
        is_hidden: true,
        update_time: 175,
      },
      {
        _id: "message-4",
        _creationTime: 40,
        id: "after-share",
        chat_id: sharedChat.id,
        user_id: sharedChat.user_id,
        role: "assistant",
        parts: [{ type: "text", text: "new" }],
        update_time: 250,
      },
    ]);
    const query = jest.fn<any>((table: string) => ({
      withIndex: jest.fn<any>().mockReturnValue(
        table === "chats"
          ? { first: chatFirst }
          : {
              order: jest.fn<any>().mockReturnValue({
                collect: messagesCollect,
              }),
            },
      ),
    }));

    await expect(
      getSharedSnapshot.handler({ db: { query } } as any, {
        shareId: sharedChat.share_id,
      }),
    ).resolves.toEqual({
      chat: {
        _id: sharedChat._id,
        id: sharedChat.id,
        title: sharedChat.title,
        share_id: sharedChat.share_id,
        share_date: sharedChat.share_date,
        update_time: sharedChat.update_time,
      },
      messages: [
        {
          id: "visible-text",
          role: "user",
          parts: [{ type: "text", text: "hello" }],
          update_time: 100,
        },
        {
          id: "visible-file",
          role: "assistant",
          content: "download",
          parts: [{ type: "file", placeholder: true }],
          update_time: 150,
        },
        {
          id: "visible-terminal",
          role: "assistant",
          parts: [
            {
              type: "tool-list_agents",
              state: "output-available",
              output: agentSummary,
            },
            {
              type: "tool-run_terminal_cmd",
              input: { command: "pwd" },
              state: "output-available",
              output: { result: { output: "project ready", exitCode: 0 } },
            },
          ],
          update_time: 175,
        },
      ],
    });

    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenNthCalledWith(1, "chats");
    expect(query).toHaveBeenNthCalledWith(2, "messages");
    expect(chatFirst).toHaveBeenCalledTimes(1);
  });

  it("returns null without reading messages when the share is unavailable", async () => {
    const query = jest.fn<any>(() => ({
      withIndex: jest.fn<any>().mockReturnValue({
        first: jest.fn<any>().mockResolvedValue(null),
      }),
    }));

    await expect(
      getSharedSnapshot.handler({ db: { query } } as any, {
        shareId: "11111111-1111-4111-8111-111111111111",
      }),
    ).resolves.toBeNull();

    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith("chats");
  });

  it("returns null without reading messages when the chat owner is blocked", async () => {
    const { isUserBlockedFromChatHistory } = jest.requireMock(
      "../lib/suspensionGuards",
    ) as { isUserBlockedFromChatHistory: jest.Mock };
    isUserBlockedFromChatHistory.mockResolvedValueOnce(true);

    const sharedChat = {
      _id: "source-doc",
      _creationTime: 1,
      id: "source-1",
      title: "Shared title",
      user_id: "blocked-owner",
      share_id: "11111111-1111-4111-8111-111111111111",
      share_date: 200,
      update_time: 200,
    };
    const query = jest.fn<any>(() => ({
      withIndex: jest.fn<any>().mockReturnValue({
        first: jest.fn<any>().mockResolvedValue(sharedChat),
      }),
    }));
    const ctx = { db: { query } };

    await expect(
      getSharedSnapshot.handler(ctx as any, {
        shareId: sharedChat.share_id,
      }),
    ).resolves.toBeNull();

    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith("chats");
    expect(isUserBlockedFromChatHistory).toHaveBeenCalledWith(
      ctx,
      sharedChat.user_id,
    );
  });

  it("preserves chat metadata when the message read fails", async () => {
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const sharedChat = {
      _id: "source-doc",
      _creationTime: 1,
      id: "source-1",
      title: "Shared title",
      user_id: "source-owner",
      share_id: "11111111-1111-4111-8111-111111111111",
      share_date: 200,
      update_time: 200,
    };
    const query = jest.fn<any>((table: string) => ({
      withIndex: jest.fn<any>().mockReturnValue(
        table === "chats"
          ? { first: jest.fn<any>().mockResolvedValue(sharedChat) }
          : {
              order: jest.fn<any>().mockReturnValue({
                collect: jest
                  .fn<any>()
                  .mockRejectedValue(new Error("messages unavailable")),
              }),
            },
      ),
    }));

    await expect(
      getSharedSnapshot.handler({ db: { query } } as any, {
        shareId: sharedChat.share_id,
      }),
    ).resolves.toEqual({
      chat: {
        _id: sharedChat._id,
        id: sharedChat.id,
        title: sharedChat.title,
        share_id: sharedChat.share_id,
        share_date: sharedChat.share_date,
        update_time: sharedChat.update_time,
      },
      messages: [],
    });

    expect(consoleError).toHaveBeenCalledWith(
      "Failed to get shared messages:",
      expect.any(Error),
    );
    consoleError.mockRestore();
  });

  it("strips client-unused provider metadata and duplicated content from shared messages", async () => {
    const sharedChat = {
      _id: "source-doc",
      _creationTime: 1,
      id: "source-1",
      title: "Shared title",
      user_id: "source-owner",
      share_id: "11111111-1111-4111-8111-111111111111",
      share_date: 200,
      update_time: 200,
    };
    const repeatedText = "Detailed pentest report body. ".repeat(100);
    const messagesCollect = jest.fn<any>().mockResolvedValue([
      {
        _id: "message-1",
        _creationTime: 10,
        id: "msg-1",
        chat_id: sharedChat.id,
        user_id: sharedChat.user_id,
        role: "assistant",
        content: repeatedText,
        parts: [
          {
            type: "text",
            text: repeatedText,
            providerMetadata: { anthropic: { signature: "sig-1".repeat(50) } },
            callProviderMetadata: { openai: { itemId: "item-1" } },
            resultProviderMetadata: { google: { thoughtSignature: "gsig" } },
          },
        ],
        update_time: 100,
      },
    ]);
    const query = jest.fn<any>((table: string) => ({
      withIndex: jest.fn<any>().mockReturnValue(
        table === "chats"
          ? { first: jest.fn<any>().mockResolvedValue(sharedChat) }
          : {
              order: jest.fn<any>().mockReturnValue({
                collect: messagesCollect,
              }),
            },
      ),
    }));

    const snapshot = await getSharedSnapshot.handler({ db: { query } } as any, {
      shareId: sharedChat.share_id,
    });

    expect(snapshot?.messages).toEqual([
      {
        id: "msg-1",
        role: "assistant",
        parts: [{ type: "text", text: repeatedText }],
        update_time: 100,
      },
    ]);
    expect(snapshot?.messages[0]).not.toHaveProperty("content");
  });
});

describe("getUserSharedChats", () => {
  it("queries positive and legacy negative shared chats via by_user_and_share_date while excluding zero and missing dates", async () => {
    const positiveRows = [
      {
        _id: "chat-doc-2",
        id: "chat-2",
        title: "Newer shared",
        user_id: "user-1",
        share_id: "22222222-2222-4222-8222-222222222222",
        share_date: 2000,
        update_time: 2100,
      },
      {
        _id: "chat-doc-1",
        id: "chat-1",
        title: "Older shared",
        user_id: "user-1",
        share_id: "11111111-1111-4111-8111-111111111111",
        share_date: 1000,
        update_time: 1100,
      },
    ];
    const negativeRows = [
      {
        _id: "chat-doc-legacy",
        id: "chat-legacy",
        title: "Legacy negative share date",
        user_id: "user-1",
        share_id: "33333333-3333-4333-8333-333333333333",
        share_date: -100,
        update_time: 500,
      },
    ];
    const indexCalls: Array<{
      indexName: string;
      ops: Array<[string, ...unknown[]]>;
    }> = [];
    const order = jest.fn<any>();
    const withIndex = jest.fn<any>((indexName: string, applyIndex: any) => {
      const ops: Array<[string, ...unknown[]]> = [];
      const builder = {
        eq: (...args: unknown[]) => {
          ops.push(["eq", ...args]);
          return builder;
        },
        gt: (...args: unknown[]) => {
          ops.push(["gt", ...args]);
          return builder;
        },
        gte: (...args: unknown[]) => {
          ops.push(["gte", ...args]);
          return builder;
        },
        lt: (...args: unknown[]) => {
          ops.push(["lt", ...args]);
          return builder;
        },
      };
      applyIndex(builder);
      indexCalls.push({ indexName, ops });
      const rows = ops.some(([op]) => op === "lt")
        ? negativeRows
        : positiveRows;
      const collect = jest.fn<any>().mockResolvedValue(rows);
      order.mockReturnValueOnce({ collect });
      return { order };
    });
    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-1" }),
      },
      db: {
        query: jest.fn<any>(() => ({ withIndex })),
      },
    };

    const result = await getUserSharedChats.handler(ctx as any, {});

    expect(indexCalls).toEqual([
      {
        indexName: "by_user_and_share_date",
        ops: [
          ["eq", "user_id", "user-1"],
          ["gt", "share_date", 0],
        ],
      },
      {
        indexName: "by_user_and_share_date",
        ops: [
          ["eq", "user_id", "user-1"],
          ["gte", "share_date", Number.NEGATIVE_INFINITY],
          ["lt", "share_date", 0],
        ],
      },
    ]);
    expect(order).toHaveBeenCalledTimes(2);
    expect(order).toHaveBeenNthCalledWith(1, "desc");
    expect(order).toHaveBeenNthCalledWith(2, "desc");
    expect(result).toEqual([
      {
        _id: "chat-doc-2",
        id: "chat-2",
        title: "Newer shared",
        share_id: "22222222-2222-4222-8222-222222222222",
        share_date: 2000,
        update_time: 2100,
      },
      {
        _id: "chat-doc-1",
        id: "chat-1",
        title: "Older shared",
        share_id: "11111111-1111-4111-8111-111111111111",
        share_date: 1000,
        update_time: 1100,
      },
      {
        _id: "chat-doc-legacy",
        id: "chat-legacy",
        title: "Legacy negative share date",
        share_id: "33333333-3333-4333-8333-333333333333",
        share_date: -100,
        update_time: 500,
      },
    ]);
  });
});

describe("unshareAllChats", () => {
  it("clears positive, negative, zero, and missing share_date rows that carry share_id", async () => {
    const rows = [
      { _id: "c-pos", user_id: "user-1", share_id: "s-pos", share_date: 2000 },
      { _id: "c-neg", user_id: "user-1", share_id: "s-neg", share_date: -100 },
      { _id: "c-zero", user_id: "user-1", share_id: "s-zero", share_date: 0 },
      { _id: "c-missing-date", user_id: "user-1", share_id: "s-nodate" },
      { _id: "c-unshared", user_id: "user-1" },
    ];
    const gt = jest.fn<any>();
    const eq = jest.fn<any>().mockReturnValue({ gt });
    const collect = jest.fn<any>().mockResolvedValue(rows);
    const withIndex = jest.fn<any>((_indexName: string, applyIndex: any) => {
      applyIndex({ eq });
      return { collect };
    });
    const patch = jest.fn<any>().mockResolvedValue(undefined);
    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-1" }),
      },
      db: {
        query: jest.fn<any>(() => ({ withIndex })),
        patch,
      },
    };

    await expect(unshareAllChats.handler(ctx as any, {})).resolves.toBeNull();

    expect(withIndex).toHaveBeenCalledWith(
      "by_user_and_share_date",
      expect.any(Function),
    );
    expect(eq).toHaveBeenCalledWith("user_id", "user-1");
    // Must NOT filter gt("share_date", 0) so legacy negative/zero/missing dates are cleared.
    expect(gt).not.toHaveBeenCalled();
    expect(patch).toHaveBeenCalledTimes(4);
    for (const id of ["c-pos", "c-neg", "c-zero", "c-missing-date"]) {
      expect(patch).toHaveBeenCalledWith(
        id,
        expect.objectContaining({
          share_id: undefined,
          share_date: undefined,
        }),
      );
    }
  });
});

describe("forkSharedChat", () => {
  it("stores the source title snapshot on the new owned fork", async () => {
    const sourceChat = {
      _id: "source-doc",
      id: "source-1",
      title: "Shared title",
      user_id: "source-owner",
      share_id: "11111111-1111-4111-8111-111111111111",
      share_date: 100,
      update_time: 100,
    };
    const sourceFirst = jest.fn<any>().mockResolvedValue(sourceChat);
    const messagesCollect = jest.fn<any>().mockResolvedValue([
      {
        _id: "source-message",
        _creationTime: 1,
        id: "terminal-message",
        chat_id: sourceChat.id,
        user_id: sourceChat.user_id,
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "list_agents",
            state: "output-available",
            output: { result: legacyAgentList },
          },
          {
            type: "tool-interact_terminal_session",
            input: { action: "wait" },
            output: {
              result: {
                output: "finished",
                workingDirectory: "/Users/owner/SecretProject",
                outputPath: "/Users/owner/SecretProject/output.txt",
                artifactPaths: ["/Users/owner/SecretProject/output.txt"],
                sandboxInstance: "connection:private-host",
              },
            },
          },
        ],
        update_time: 50,
      },
    ]);
    const insert = jest.fn<any>().mockResolvedValue("fork-doc");
    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "fork-owner" }),
      },
      db: {
        query: jest.fn<any>((table: string) => ({
          withIndex: jest.fn<any>().mockReturnValue(
            table === "chats"
              ? { first: sourceFirst }
              : {
                  order: jest.fn<any>().mockReturnValue({
                    collect: messagesCollect,
                  }),
                },
          ),
        })),
        insert,
      },
    };

    await expect(
      forkSharedChat.handler(ctx as any, {
        shareId: sourceChat.share_id,
      }),
    ).resolves.toEqual(expect.any(String));

    expect(insert).toHaveBeenCalledWith(
      "chats",
      expect.objectContaining({
        title: "Shared title",
        user_id: "fork-owner",
        branched_from_chat_id: "source-1",
        branched_from_title: "Shared title",
      }),
    );
    expect(insert).toHaveBeenCalledWith(
      "messages",
      expect.objectContaining({
        parts: [
          {
            type: "dynamic-tool",
            toolName: "list_agents",
            state: "output-available",
            output: { result: agentSummary },
          },
          {
            type: "tool-interact_terminal_session",
            input: { action: "wait" },
            output: { result: { output: "finished" } },
          },
        ],
      }),
    );
  });
});
