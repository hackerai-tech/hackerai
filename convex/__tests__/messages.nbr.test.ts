import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import type { Id } from "../_generated/dataModel";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
  internalQuery: jest.fn((config: any) => config),
}));
jest.mock("convex/values", () => {
  const actualValues =
    jest.requireActual<typeof import("convex/values")>("convex/values");

  return {
    v: {
      id: jest.fn(() => "id"),
      null: jest.fn(() => "null"),
      string: jest.fn(() => "string"),
      number: jest.fn(() => "number"),
      optional: jest.fn(() => "optional"),
      object: jest.fn(() => "object"),
      union: jest.fn(() => "union"),
      array: jest.fn(() => "array"),
      boolean: jest.fn(() => "boolean"),
      literal: jest.fn(() => "literal"),
      any: jest.fn(() => "any"),
    },
    ConvexError: class ConvexError extends Error {
      data: any;
      constructor(data: any) {
        super(typeof data === "string" ? data : data.message);
        this.data = data;
        this.name = "ConvexError";
      }
    },
    getDocumentSize: actualValues.getDocumentSize,
    getConvexSize: actualValues.getConvexSize,
  };
});
jest.mock("../_generated/api", () => ({
  internal: {
    s3Cleanup: {
      deleteS3ObjectAction: "internal.s3Cleanup.deleteS3ObjectAction",
    },
  },
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
  copyChatSummary: jest.fn(),
}));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn<any>().mockResolvedValue(undefined),
  isUserBlockedFromChatHistory: jest.fn<any>().mockResolvedValue(false),
  CHAT_ACCESS_SUSPENDED_CODE: "CHAT_ACCESS_SUSPENDED",
}));
jest.mock("../fileAggregate", () => ({
  fileCountAggregate: {
    deleteIfExists: jest.fn<any>().mockResolvedValue(undefined),
  },
}));
jest.mock("../lib/chatHistoryAccess", () => ({
  assertChatHistoryOwner: jest.fn<any>().mockResolvedValue(undefined),
  createChatHistoryAccess: jest.fn<any>().mockResolvedValue(undefined),
  ensureChatHistoryAccess: jest.fn<any>().mockResolvedValue(undefined),
}));
jest.mock("convex/server", () => ({
  paginationOptsValidator: "paginationOptsValidator",
}));

const {
  getMessagesByChatId,
  getMessagesPageForBackend,
  getPreviewMessages,
  searchMessages,
} = require("../messages") as typeof import("../messages");
const { buildMessageSearchSnippet, MESSAGE_SEARCH_SNIPPET_MAX_CHARS } =
  require("../../lib/utils/message-search") as typeof import("../../lib/utils/message-search");

describe("NBR message wire-byte reductions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("strips *ProviderMetadata in client getMessagesByChatId while preserving it in getMessagesPageForBackend", async () => {
    const providerBlob = {
      anthropic: { signature: "s".repeat(2_000) },
      openrouter: {
        reasoning_details: [
          { type: "reasoning.encrypted", data: "e".repeat(2_000) },
        ],
      },
    };
    const callMetadata = { google: { thoughtSignature: "g".repeat(1_500) } };
    const resultMetadata = { openai: { itemId: "rs_" + "x".repeat(500) } };

    const persistedMessage = {
      _id: "msg-doc-1" as Id<"messages">,
      _creationTime: 1_000,
      id: "msg-1",
      chat_id: "chat-1",
      user_id: "user-1",
      role: "assistant" as const,
      parts: [
        {
          type: "reasoning",
          text: "Checking endpoint",
          providerMetadata: providerBlob,
        },
        {
          type: "tool-file",
          toolCallId: "call-1",
          state: "output-available",
          input: { action: "read", path: "/app/index.ts" },
          output: { content: "     1|export const ok = true;" },
          callProviderMetadata: callMetadata,
          resultProviderMetadata: resultMetadata,
        },
        {
          type: "text",
          text: "Done.",
          providerMetadata: { openai: { itemId: "msg_123" } },
        },
      ],
    };

    const ownedChat = {
      _id: "chat-doc-1" as Id<"chats">,
      id: "chat-1",
      user_id: "user-1",
      title: "Test chat",
      update_time: 1_000,
    };

    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-1" }),
      },
      db: {
        get: jest.fn<any>().mockResolvedValue(null),
        query: jest.fn<any>((table: string) => ({
          withIndex: jest.fn<any>(() =>
            table === "chats"
              ? { first: jest.fn<any>().mockResolvedValue(ownedChat) }
              : {
                  order: jest.fn<any>(() => ({
                    filter: jest.fn().mockReturnThis(),
                    paginate: jest.fn<any>().mockResolvedValue({
                      page: [persistedMessage],
                      isDone: true,
                      continueCursor: "",
                    }),
                  })),
                },
          ),
        })),
      },
    };

    const clientPage = await (getMessagesByChatId as any).handler(ctx, {
      chatId: "chat-1",
      paginationOpts: { cursor: null, numItems: 20 },
    });

    const backendPage = await (getMessagesPageForBackend as any).handler(ctx, {
      serviceKey: "service-key",
      chatId: "chat-1",
      userId: "user-1",
      paginationOpts: { cursor: null, numItems: 20 },
    });

    // Client parts must have all 3 *ProviderMetadata keys stripped.
    const clientParts = clientPage.page[0].parts;
    for (const part of clientParts) {
      expect(part).not.toHaveProperty("providerMetadata");
      expect(part).not.toHaveProperty("callProviderMetadata");
      expect(part).not.toHaveProperty("resultProviderMetadata");
    }

    // Backend parts must retain every *ProviderMetadata key intact for prompt continuity.
    const backendParts = backendPage.page[0].parts;
    expect(backendParts[0].providerMetadata).toEqual(providerBlob);
    expect(backendParts[1].callProviderMetadata).toEqual(callMetadata);
    expect(backendParts[1].resultProviderMetadata).toEqual(resultMetadata);
    expect(backendParts[2].providerMetadata).toEqual({
      openai: { itemId: "msg_123" },
    });

    // Measure concrete wire-byte reduction on client parts.
    const rawBytes = Buffer.byteLength(
      JSON.stringify(persistedMessage.parts),
      "utf8",
    );
    const clientBytes = Buffer.byteLength(JSON.stringify(clientParts), "utf8");
    expect(clientBytes).toBeLessThan(rawBytes * 0.1);
  });

  it("returns match-centered <=260-char snippets in searchMessages, cutting >=95% bytes on 12 KB messages", async () => {
    const prefix = "reconnaissance notes and headers ".repeat(185); // ~6 KB
    const targetPhrase = "CVE-2026-4242 confirmed SQLi on /api/invoices";
    const suffix = " trailing verification logs and output ".repeat(160); // ~6 KB
    const fullContent = `${prefix}${targetPhrase}${suffix}`;
    expect(Buffer.byteLength(fullContent, "utf8")).toBeGreaterThan(12_000);

    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-1" }),
      },
      db: {
        query: jest.fn<any>((table: string) => ({
          withSearchIndex: jest.fn<any>(() => ({
            take: jest.fn<any>().mockResolvedValue(
              table === "messages"
                ? [
                    {
                      _id: "m1",
                      _creationTime: 500,
                      id: "msg-big",
                      chat_id: "chat-1",
                      user_id: "user-1",
                      content: fullContent,
                      update_time: 600,
                    },
                  ]
                : [
                    {
                      _id: "c2",
                      _creationTime: 400,
                      id: "chat-title-only",
                      title: "CVE-2026-4242 audit",
                      user_id: "user-1",
                      update_time: 400,
                    },
                  ],
            ),
          })),
          withIndex: jest.fn<any>(() => ({
            first: jest.fn<any>().mockResolvedValue({
              id: "chat-1",
              title: "Invoice Engagement",
              update_time: 700,
            }),
          })),
        })),
      },
    };

    const result = await (searchMessages as any).handler(ctx, {
      searchQuery: "CVE-2026-4242",
      paginationOpts: { cursor: null, numItems: 20 },
    });

    expect(result.page).toHaveLength(2);
    // The title holds the whole query, so its task comes before the message.
    const [titleMatch, msgMatch] = result.page;
    expect(msgMatch.id).toBe("msg-big");
    expect(msgMatch.content.length).toBeLessThanOrEqual(
      MESSAGE_SEARCH_SNIPPET_MAX_CHARS,
    );
    expect(msgMatch.content).toContain("CVE-2026-4242");
    expect(msgMatch.content.startsWith("...")).toBe(true);
    expect(msgMatch.content.endsWith("...")).toBe(true);
    // Match must land well within MessageSearchDialog's 200-char truncateContent window.
    expect(msgMatch.content.indexOf("CVE-2026-4242")).toBeLessThan(120);

    // >= 95% wire-byte reduction vs returning full 12 KB message content.
    const fullBytes = Buffer.byteLength(fullContent, "utf8");
    const snippetBytes = Buffer.byteLength(msgMatch.content, "utf8");
    expect(1 - snippetBytes / fullBytes).toBeGreaterThanOrEqual(0.95);

    // Title-only match still returns empty content.
    expect(titleMatch).toMatchObject({
      id: "title-chat-title-only",
      content: "",
      match_type: "title",
    });

    // Surrogate-pair safety when cutting around emoji.
    const emojiContent = `${"🔐".repeat(80)} needle ${"🚀".repeat(120)}`;
    const emojiSnippet = buildMessageSearchSnippet(emojiContent, "needle", 260);
    expect(emojiSnippet).toContain("needle");
    expect(emojiSnippet).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );

    // Length-changing case-folding characters ("İ" -> "i\u0307") must still map
    // matches back to original-string offsets for both full and token queries.
    const dottedContent = `${"İ".repeat(80)} needle ${"z".repeat(1_000)}`;
    const dottedFullSnippet = buildMessageSearchSnippet(
      dottedContent,
      "needle",
      260,
    );
    expect(dottedFullSnippet).toContain("needle");
    expect(dottedFullSnippet.indexOf("needle")).toBeLessThan(120);

    const dottedTokenSnippet = buildMessageSearchSnippet(
      dottedContent,
      "unmatched needle",
      260,
    );
    expect(dottedTokenSnippet).toContain("needle");
    expect(dottedTokenSnippet.indexOf("needle")).toBeLessThan(120);
  });

  it("omits duplicated content and strips provider metadata in getPreviewMessages", async () => {
    const body = "Preview summary text ".repeat(50);
    const ctx = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-1" }),
      },
      db: {
        get: jest.fn<any>().mockResolvedValue(null),
        query: jest.fn<any>((table: string) => ({
          withIndex: jest.fn<any>(() =>
            table === "chats"
              ? {
                  first: jest.fn<any>().mockResolvedValue({
                    id: "chat-1",
                    user_id: "user-1",
                  }),
                }
              : {
                  order: jest.fn<any>(() => ({
                    take: jest.fn<any>().mockResolvedValue([
                      {
                        id: "m1",
                        role: "assistant",
                        content: body,
                        parts: [
                          {
                            type: "text",
                            text: body,
                            providerMetadata: {
                              anthropic: { signature: "sig" },
                            },
                          },
                        ],
                      },
                    ]),
                  })),
                },
          ),
        })),
      },
    };

    const preview = await (getPreviewMessages as any).handler(ctx, {
      chatId: "chat-1",
    });

    expect(preview).toEqual([
      {
        id: "m1",
        role: "assistant",
        parts: [{ type: "text", text: body }],
        fileDetails: undefined,
      },
    ]);
    expect(preview[0]).not.toHaveProperty("content");
  });
});

describe("searchMessages index failures", () => {
  const message = (is_hidden?: boolean) => ({
    _id: "m1",
    _creationTime: 500,
    id: "msg-1",
    chat_id: "chat-1",
    user_id: "user-1",
    content: "invoice notes",
    update_time: 600,
    is_hidden,
  });
  const chat = {
    _id: "c2",
    _creationTime: 400,
    id: "chat-2",
    title: "Invoice audit",
    user_id: "user-1",
    update_time: 400,
  };
  const outage = new Error("search index unavailable");

  const search = (
    indexes: Record<"messages" | "chats", unknown[] | Error>,
    searchQuery = "invoice",
  ) =>
    (searchMessages as any).handler(
      {
        auth: {
          getUserIdentity: jest
            .fn<any>()
            .mockResolvedValue({ subject: "user-1" }),
        },
        db: {
          query: (table: "messages" | "chats") => ({
            withSearchIndex: () => ({
              take: async () => {
                const rows = indexes[table];
                if (rows instanceof Error) throw rows;
                return rows;
              },
            }),
            withIndex: () => ({ first: async () => null }),
          }),
        },
      },
      {
        searchQuery,
        paginationOpts: { cursor: null, numItems: 20 },
      },
    );

  beforeEach(() => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ["both indexes fail", { messages: outage, chats: outage }],
    ["messages fail and no title matches", { messages: outage, chats: [] }],
    ["titles fail and no message matches", { messages: [], chats: outage }],
    [
      "titles fail and only a hidden message matches",
      { messages: [message(true)], chats: outage },
    ],
  ])("fails instead of reporting no matches when %s", async (_, indexes) => {
    await expect(search(indexes)).rejects.toThrow();
  });

  it("returns an empty page when both indexes were searched", async () => {
    await expect(search({ messages: [], chats: [] })).resolves.toEqual({
      page: [],
      isDone: true,
      continueCursor: "",
    });
  });

  it("puts titles holding the searched text before messages that mention it", async () => {
    const titled = (id: string, title: string, update_time: number) => ({
      ...chat,
      id,
      title,
      update_time,
    });
    const said = (id: string, chat_id: string, update_time: number) => ({
      ...message(),
      id,
      chat_id,
      content: "the acme invoice was sent",
      update_time,
    });

    const { page } = await search(
      {
        messages: [
          said("msg-new", "chat-other", 900),
          said("msg-1", "both", 5),
          said("msg-2", "partial", 7),
        ],
        chats: [
          titled("partial", "Invoice to Acme", 2_000),
          titled("loose", "Invoice for Acme", 1_000),
          titled("both", "ACME  Invoice audit", 200),
          titled("named", "Acme invoice", 100),
        ],
      },
      "acme invoice",
    );

    expect(
      page.map((row: { chat_id: string; match_type: string }) => [
        row.chat_id,
        row.match_type,
      ]),
    ).toEqual([
      ["both", "both"],
      ["named", "title"],
      ["partial", "both"],
      ["chat-other", "message"],
      ["loose", "title"],
    ]);
  });

  it("keeps the matches of the index that was searched", async () => {
    const titles = await search({ messages: outage, chats: [chat] });
    expect(titles.page).toMatchObject([{ chat_id: "chat-2" }]);
    const messages = await search({ messages: [message()], chats: outage });
    expect(messages.page).toMatchObject([{ id: "msg-1" }]);
  });
});
