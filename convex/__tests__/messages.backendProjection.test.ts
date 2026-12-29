import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { convertToModelMessages, type UIMessage } from "ai";
import type { Id } from "../_generated/dataModel";
import { sourceMessageDigests } from "../../lib/chat/model-history";
import { stripBackendUiOnlyParts } from "../../lib/chat/backend-message-part-sanitizer";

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
jest.mock("convex/server", () => ({
  paginationOptsValidator: "paginationOptsValidator",
}));

const SERVICE_KEY = "test-service-key";
const USER_ID = "user-123";
const CHAT_ID = "chat-compacted";

function createPaginatedHistoryCtx(
  messagesDesc: Array<Record<string, any>>,
  ownedFileSizes: Record<string, number> = {},
) {
  let gteApplied: number | undefined;
  const ctx = {
    db: {
      get: jest.fn<any>().mockImplementation(async (fileId: string) => {
        if (fileId in ownedFileSizes) {
          return {
            _id: fileId,
            user_id: USER_ID,
            file_token_size: ownedFileSizes[fileId],
          };
        }
        return null;
      }),
      query: jest.fn((table: string) => {
        if (table === "chats") {
          return {
            withIndex: jest.fn().mockReturnValue({
              first: jest.fn<any>().mockResolvedValue({
                _id: "chat-doc-1",
                id: CHAT_ID,
                user_id: USER_ID,
              }),
            }),
          };
        }
        if (table === "messages") {
          return {
            withIndex: jest.fn((indexName: string, builder?: any) => {
              if (indexName === "by_message_id") {
                let targetId: string | undefined;
                builder?.({
                  eq: (_field: string, value: string) => {
                    targetId = value;
                  },
                });
                const found =
                  messagesDesc.find((m) => m.id === targetId) ?? null;
                return { first: jest.fn<any>().mockResolvedValue(found) };
              }
              if (indexName === "by_chat_id") {
                const chain = {
                  eq: () => chain,
                  gte: (_field: string, value: number) => {
                    gteApplied = value;
                    return chain;
                  },
                };
                builder?.(chain);
                const filtered =
                  gteApplied !== undefined
                    ? messagesDesc.filter((m) => m._creationTime >= gteApplied!)
                    : messagesDesc;
                return {
                  order: jest.fn().mockReturnValue({
                    filter: jest.fn().mockReturnThis(),
                    paginate: jest
                      .fn<any>()
                      .mockImplementation(
                        async (opts: { numItems: number }) => ({
                          page: filtered.slice(0, opts.numItems),
                          isDone: filtered.length <= opts.numItems,
                          continueCursor:
                            filtered.length > opts.numItems
                              ? "next-cursor"
                              : null,
                        }),
                      ),
                  }),
                };
              }
              throw new Error(`Unexpected index: ${indexName}`);
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    },
  };
  return {
    ctx: ctx as any,
    getGteApplied: () => gteApplied,
  };
}

describe("getMessagesPageForBackend — stopAtMessageId cutoff & UI stripping", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("reports the messages a Stop ended, but not a reply that finished on its own", async () => {
    const row = (seq: number, role: "user" | "assistant", extra: object) => ({
      _id: `doc-${seq}` as Id<"messages">,
      _creationTime: seq * 1_000,
      id: `msg-${seq}`,
      chat_id: CHAT_ID,
      user_id: USER_ID,
      role,
      parts: [{ type: "text", text: `Turn ${seq}` }],
      ...extra,
    });
    const { ctx } = createPaginatedHistoryCtx([
      row(4, "user", {}),
      row(3, "user", { user_stopped: true }),
      row(2, "assistant", { user_stopped: true }),
      row(1, "assistant", { user_stopped: true, finish_reason: "stop" }),
    ]);
    const { getMessagesPageForBackend } = await import("../messages");

    const { page } = await getMessagesPageForBackend.handler(ctx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      userId: USER_ID,
      paginationOpts: { numItems: 24, cursor: null },
    });

    expect(page.filter((m) => m.user_stopped).map((m) => m.id)).toEqual([
      "msg-3",
      "msg-2",
    ]);
  });

  it("stops at stopAtMessageId, bounds the index scan, skips pre-compaction files, and cuts bytes by >85%", async () => {
    // 20 total messages (newest first): 18 old pre-compaction + 2 post-compaction
    const messagesDesc = Array.from({ length: 20 }, (_, i) => {
      const seq = 20 - i; // 20..1
      return {
        _id: `doc-${seq}` as Id<"messages">,
        _creationTime: seq * 1_000,
        id: `msg-${seq}`,
        chat_id: CHAT_ID,
        user_id: USER_ID,
        role: seq % 2 === 0 ? ("assistant" as const) : ("user" as const),
        parts: [
          { type: "text", text: `Turn ${seq} content `.repeat(200) },
          ...(seq <= 17
            ? [
                {
                  type: "file",
                  fileId: `old-file-${seq}` as Id<"files">,
                  mediaType: "text/plain",
                },
              ]
            : []),
        ],
      };
    });

    const { ctx, getGteApplied } = createPaginatedHistoryCtx(messagesDesc, {
      "old-file-10": 500,
    });
    const { getMessagesPageForBackend } = await import("../messages");

    const fullResult = await getMessagesPageForBackend.handler(
      createPaginatedHistoryCtx(messagesDesc, { "old-file-10": 500 }).ctx,
      {
        serviceKey: SERVICE_KEY,
        chatId: CHAT_ID,
        userId: USER_ID,
        paginationOpts: { numItems: 24, cursor: null },
      },
    );

    const cutoffResult = await getMessagesPageForBackend.handler(ctx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      userId: USER_ID,
      paginationOpts: { numItems: 24, cursor: null },
      stopAtMessageId: "msg-19",
    });

    expect(getGteApplied()).toBe(19_000);
    expect(cutoffResult.page.map((m) => m.id)).toEqual(["msg-20", "msg-19"]);
    expect(cutoffResult.isDone).toBe(true);
    expect(cutoffResult.continueCursor).toBeNull();
    // Pre-compaction file tokens were never queried or returned.
    expect(cutoffResult.fileTokens).toEqual([]);
    expect(ctx.db.get).not.toHaveBeenCalled();

    const fullBytes = Buffer.byteLength(JSON.stringify(fullResult), "utf8");
    const cutoffBytes = Buffer.byteLength(JSON.stringify(cutoffResult), "utf8");
    expect(1 - cutoffBytes / fullBytes).toBeGreaterThan(0.85);
  });

  it("falls back cleanly to full pagination when stopAtMessageId was deleted (regenerate/branch)", async () => {
    const messagesDesc = [
      {
        _id: "doc-3" as Id<"messages">,
        _creationTime: 3_000,
        id: "msg-3",
        chat_id: CHAT_ID,
        user_id: USER_ID,
        role: "assistant" as const,
        parts: [{ type: "text", text: "Latest" }],
      },
      {
        _id: "doc-2" as Id<"messages">,
        _creationTime: 2_000,
        id: "msg-2",
        chat_id: CHAT_ID,
        user_id: USER_ID,
        role: "user" as const,
        parts: [{ type: "text", text: "Question" }],
      },
      {
        _id: "doc-1" as Id<"messages">,
        _creationTime: 1_000,
        id: "msg-1",
        chat_id: CHAT_ID,
        user_id: USER_ID,
        role: "assistant" as const,
        parts: [{ type: "text", text: "Earlier" }],
      },
    ];

    const { ctx, getGteApplied } = createPaginatedHistoryCtx(messagesDesc);
    const { getMessagesPageForBackend } = await import("../messages");
    const result = await getMessagesPageForBackend.handler(ctx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      userId: USER_ID,
      paginationOpts: { numItems: 2, cursor: null },
      stopAtMessageId: "deleted-anchor-id",
    });

    expect(getGteApplied()).toBeUndefined();
    expect(result.page.map((m) => m.id)).toEqual(["msg-3", "msg-2"]);
    expect(result.isDone).toBe(false);
    expect(result.continueCursor).toBe("next-cursor");
  });

  it("strips UI-only fields & data-* parts while preserving *ProviderMetadata, data-agent-steer, and exact model-history digests", async () => {
    const providerMetadata = {
      anthropic: { signature: "sig_preserved_123" },
      google: { thoughtSignature: "gem_sig_456" },
    };
    const callProviderMetadata = {
      google: { thoughtSignature: "tool_sig_789" },
    };
    const rawAssistantParts = [
      {
        type: "data-context-usage",
        data: { usedTokens: 5000, compactionThresholdTokens: 200000 },
      },
      { type: "data-summarization", data: { status: "completed" } },
      { type: "data-agent-auto-review", data: { verdict: "approve" } },
      { type: "data-agent-auto-review-lifecycle", data: { state: "done" } },
      { type: "data-shared-finding", data: { title: "XSS" } },
      {
        type: "data-finding-retest-reminder",
        data: { findingId: "f1", request: "retest" },
      },
      {
        type: "reasoning",
        text: "Thinking carefully",
        state: "done",
        providerMetadata,
      },
      {
        type: "tool-file",
        toolCallId: "call-file-1",
        state: "output-available",
        input: { action: "read", path: "/app/server.ts" },
        callProviderMetadata,
        output: {
          content: "1|export const ok = true;\n",
          originalContent: "export const ok = true;\n".repeat(1_000),
          modifiedContent: "export const ok = false;\n".repeat(1_000),
        },
      },
      {
        type: "tool-update_note",
        toolCallId: "call-note-1",
        state: "output-available",
        input: { note_id: "n1" },
        output: {
          success: true,
          message: "Note updated",
          original: "old note ".repeat(500),
          modified: "new note ".repeat(500),
        },
      },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "call-term-1",
        state: "output-available",
        input: { command: "id" },
        output: {
          result: {
            output: "q~~uid=0(root)",
            agentCuts: [14, 0, 3],
            sessionSnapshot: "uid=0(root)",
            rawSnapshot: "\x1b[31muid=0(root)\x1b[0m".repeat(2_000),
            callTiming: { startedAt: "2026-01-01T00:00:00Z", elapsedMs: 42 },
            exitCode: 0,
          },
        },
      },
      {
        type: "data-agent-steer",
        id: "steer-1",
        data: { id: "steer-1", text: "Focus on auth bypass" },
      },
      {
        type: "text",
        text: "Found auth middleware.",
        providerMetadata,
      },
    ];

    const { ctx } = createPaginatedHistoryCtx([
      {
        _id: "doc-1" as Id<"messages">,
        _creationTime: 1_000,
        id: "msg-1",
        chat_id: CHAT_ID,
        user_id: USER_ID,
        role: "assistant" as const,
        parts: rawAssistantParts,
      },
    ]);

    const { getMessagesPageForBackend } = await import("../messages");
    const result = await getMessagesPageForBackend.handler(ctx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      userId: USER_ID,
      paginationOpts: { numItems: 24, cursor: null },
    });

    const parts = result.page[0].parts as any[];
    // All 6 UI-only data-* parts removed; data-agent-steer preserved!
    expect(parts.map((p) => p.type)).toEqual([
      "reasoning",
      "tool-file",
      "tool-update_note",
      "tool-run_terminal_cmd",
      "data-agent-steer",
      "text",
    ]);

    // CRITICAL PROMPT-CACHE INVARIANT: *ProviderMetadata preserved untouched!
    expect(parts[0].providerMetadata).toEqual(providerMetadata);
    expect(parts[1].callProviderMetadata).toEqual(callProviderMetadata);
    expect(parts[5].providerMetadata).toEqual(providerMetadata);

    // Bulky UI-only fields stripped from tool outputs:
    expect(parts[1].output).toEqual({ content: "1|export const ok = true;\n" });
    expect(parts[2].output).toEqual({ success: true, message: "Note updated" });
    // The approval reviewer reads this projection, so the full output stays.
    expect(parts[3].output).toEqual({
      result: {
        output: "q~~uid=0(root)",
        agentCuts: [14, 0, 3],
        exitCode: 0,
      },
    });

    // Verify 100% IDENTICAL model-history canonicalSourceJson digests between
    // raw-through-chat-processor vs pre-stripped-in-Convex!
    const terminalFormatter = {
      toModelOutput: ({ output }: { output: any }) => {
        const {
          rawSnapshot: _raw,
          sessionSnapshot: _sessionSnapshot,
          callTiming: _timing,
          ...rest
        } = output.result;
        return {
          type: "text" as const,
          value: JSON.stringify({ result: rest }),
        };
      },
    };
    const fileFormatter = {
      toModelOutput: ({ output }: { output: any }) => ({
        type: "text" as const,
        value: String(output.content),
      }),
    };
    const noteFormatter = {
      toModelOutput: ({ output }: { output: any }) => ({
        type: "text" as const,
        value: JSON.stringify({
          success: output.success,
          message: output.message,
        }),
      }),
    };
    const tools = {
      run_terminal_cmd: terminalFormatter,
      file: fileFormatter,
      update_note: noteFormatter,
    } as any;

    const rawUiMessage: UIMessage = {
      id: "msg-1",
      role: "assistant",
      parts: rawAssistantParts.filter(
        (p) => !p.type.startsWith("data-"),
      ) as any,
    };
    const strippedUiMessage: UIMessage = {
      id: "msg-1",
      role: "assistant",
      parts: stripBackendUiOnlyParts("assistant", rawAssistantParts).filter(
        (p: any) => !p.type.startsWith("data-"),
      ) as any,
    };

    const rawModelMessages = await convertToModelMessages([rawUiMessage], {
      tools,
    });
    const strippedModelMessages = await convertToModelMessages(
      [strippedUiMessage],
      { tools },
    );

    expect(sourceMessageDigests(strippedModelMessages)).toEqual(
      sourceMessageDigests(rawModelMessages),
    );
  });
});
