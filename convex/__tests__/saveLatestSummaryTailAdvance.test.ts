import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import type { UIMessage } from "ai";
import type { Id } from "../_generated/dataModel";
import {
  projectRetainedTailFromMessages,
  selectRetainedTailForSummarization,
} from "../../lib/chat/summarization/retained-tail";

jest.mock("../lib/evidenceHolds", () => ({
  evidenceHoldLookup: () => async () => null,
  preserveBeforeOverwrite: jest.fn(async () => undefined),
}));
jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
  internalQuery: jest.fn((config: any) => config),
}));
jest.mock("convex/values", () => ({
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
}));
jest.mock("../_generated/api", () => ({
  internal: {
    chats: {
      cleanupChatSummaryTelemetryBatch:
        "internal.chats.cleanupChatSummaryTelemetryBatch",
    },
    s3Cleanup: {
      deleteS3ObjectAction: "internal.s3Cleanup.deleteS3ObjectAction",
    },
  },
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
process.env.CONVEX_SERVICE_ROLE_KEY = SERVICE_KEY;

const CHAT_ID = "chat-tail-advance";
const USER_ID = "user-123";
const CHAT_DOC_ID = "chat-doc-id" as Id<"chats">;
const SUMMARY_DOC_ID = "summary-doc-id" as Id<"chat_summaries">;

function makeRetainedTail(
  overrides: Record<string, any> = {},
): Record<string, any> {
  return {
    start_message_id: "msg-5",
    start_part_index: 4,
    budget_tokens: 8000,
    retained_tokens: 1200,
    retained_message_count: 1,
    retained_part_count: 4,
    projected_part_count: 0,
    strategy: "token_budgeted_tail_v1",
    ...overrides,
  };
}

function makeChatDoc(overrides: Record<string, any> = {}) {
  return {
    _id: CHAT_DOC_ID,
    id: CHAT_ID,
    user_id: USER_ID,
    title: "Test Chat",
    update_time: 1000,
    latest_summary_id: SUMMARY_DOC_ID,
    ...overrides,
  };
}

function makeSummaryDoc(overrides: Record<string, any> = {}) {
  return {
    _id: SUMMARY_DOC_ID,
    chat_id: CHAT_ID,
    summary_text: "old summary",
    summary_up_to_message_id: "msg-5",
    summary_up_to_message_creation_time: 5_000,
    previous_summaries: [],
    ...overrides,
  };
}

describe("saveLatestSummary same-message retained_tail advancement", () => {
  let mockCtx: any;

  function setupMockDb(
    messagesById: Record<
      string,
      { _creationTime: number; chat_id?: string; [field: string]: unknown }
    >,
    oldSummary: Record<string, any>,
  ) {
    mockCtx.db.get.mockResolvedValue(oldSummary);
    mockCtx.db.query.mockImplementation((table: string) => {
      if (table === "chats") {
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(makeChatDoc()),
          }),
        };
      }
      if (table === "messages") {
        return {
          withIndex: jest.fn((_indexName: string, cb: (q: any) => any) => {
            let requestedId: string | undefined;
            const bounds = { after: -Infinity, before: Infinity };
            const q = {
              eq: (_field: string, value: string) => {
                requestedId = value;
                return q;
              },
              gt: (_field: string, value: number) => {
                bounds.after = value;
                return q;
              },
              lt: (_field: string, value: number) => {
                bounds.before = value;
                return q;
              },
            };
            cb(q);
            return {
              // Only the chat index is filtered.
              filter: (where: (q: any) => (row: any) => unknown) => {
                const matches = where({
                  field: (name: string) => (row: any) => row[name],
                  eq: (read: any, value: unknown) => (row: any) =>
                    read(row) === value,
                  neq: (read: any, value: unknown) => (row: any) =>
                    read(row) !== value,
                  and:
                    (...all: ((row: any) => unknown)[]) =>
                    (row: any) =>
                      all.every((one) => one(row)),
                });
                return {
                  first: async () =>
                    Object.values(messagesById).find(
                      (row) =>
                        row.chat_id === requestedId &&
                        row._creationTime > bounds.after &&
                        row._creationTime < bounds.before &&
                        matches(row),
                    ) ?? null,
                };
              },
              first: jest
                .fn<any>()
                .mockResolvedValue(
                  requestedId ? (messagesById[requestedId] ?? null) : null,
                ),
            };
          }),
        };
      }
      return {
        withIndex: jest.fn().mockReturnValue({
          first: jest.fn<any>().mockResolvedValue(null),
        }),
      };
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockCtx = {
      db: {
        query: jest.fn(),
        get: jest.fn<any>(),
        insert: jest.fn<any>().mockResolvedValue("new-summary-id"),
        patch: jest.fn<any>().mockResolvedValue(undefined),
        delete: jest.fn<any>().mockResolvedValue(undefined),
      },
    };
  });

  it("accepts a same-cutoff save when start_part_index strictly advances within the cutoff message", async () => {
    setupMockDb(
      { "msg-5": { _creationTime: 5_000, chat_id: CHAT_ID } },
      makeSummaryDoc({
        retained_tail: makeRetainedTail({
          start_message_id: "msg-5",
          start_part_index: 4,
        }),
      }),
    );

    const { saveLatestSummary } = await import("../chats");
    const advancedTail = makeRetainedTail({
      start_message_id: "msg-5",
      start_part_index: 12,
    });

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "deeper summary of msg-5",
      summaryUpToMessageId: "msg-5",
      metadata: { retainedTail: advancedTail as any },
    });

    expect(mockCtx.db.insert).toHaveBeenCalledWith(
      "chat_summaries",
      expect.objectContaining({
        summary_up_to_message_id: "msg-5",
        retained_tail: advancedTail,
      }),
    );
    expect(mockCtx.db.patch).toHaveBeenCalledWith(CHAT_DOC_ID, {
      latest_summary_id: "new-summary-id",
    });
    expect(mockCtx.db.delete).toHaveBeenCalledWith(SUMMARY_DOC_ID);
  });

  it("accepts a same-cutoff save when the cutoff message transitions from partial tail to full coverage", async () => {
    setupMockDb(
      { "msg-5": { _creationTime: 5_000, chat_id: CHAT_ID } },
      makeSummaryDoc({
        retained_tail: makeRetainedTail({
          start_message_id: "msg-5",
          start_part_index: 4,
        }),
      }),
    );

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "full summary of msg-5",
      summaryUpToMessageId: "msg-5",
    });

    expect(mockCtx.db.insert).toHaveBeenCalledTimes(1);
    expect(mockCtx.db.patch).toHaveBeenCalledWith(CHAT_DOC_ID, {
      latest_summary_id: "new-summary-id",
    });
  });

  it("accepts a same-cutoff save when retained_tail advances from the cutoff message to a newer message in the same chat", async () => {
    setupMockDb(
      {
        "msg-5": { _creationTime: 5_000, chat_id: CHAT_ID },
        "msg-6": { _creationTime: 6_000, chat_id: CHAT_ID },
      },
      makeSummaryDoc({
        retained_tail: makeRetainedTail({
          start_message_id: "msg-5",
          start_part_index: 4,
        }),
      }),
    );

    const { saveLatestSummary } = await import("../chats");
    const nextMessageTail = makeRetainedTail({
      start_message_id: "msg-6",
      start_part_index: 0,
    });

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "summary through msg-5 with tail at msg-6",
      summaryUpToMessageId: "msg-5",
      metadata: { retainedTail: nextMessageTail as any },
    });

    expect(mockCtx.db.insert).toHaveBeenCalledTimes(1);
    expect(mockCtx.db.patch).toHaveBeenCalledWith(CHAT_DOC_ID, {
      latest_summary_id: "new-summary-id",
    });
  });

  it("rejects duplicate or regressed start_part_index on the same cutoff message", async () => {
    const existingTail = makeRetainedTail({
      start_message_id: "msg-5",
      start_part_index: 12,
    });
    setupMockDb(
      { "msg-5": { _creationTime: 5_000, chat_id: CHAT_ID } },
      makeSummaryDoc({ retained_tail: existingTail }),
    );

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "duplicate tail",
      summaryUpToMessageId: "msg-5",
      metadata: { retainedTail: existingTail as any },
    });
    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "regressed tail",
      summaryUpToMessageId: "msg-5",
      metadata: {
        retainedTail: makeRetainedTail({
          start_message_id: "msg-5",
          start_part_index: 4,
        }) as any,
      },
    });

    expect(mockCtx.db.insert).not.toHaveBeenCalled();
    expect(mockCtx.db.patch).not.toHaveBeenCalled();
  });

  it("rejects same-cutoff overwrites when the existing summary already covered the entire cutoff message", async () => {
    setupMockDb(
      { "msg-5": { _creationTime: 5_000, chat_id: CHAT_ID } },
      makeSummaryDoc({ retained_tail: undefined }),
    );

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "duplicate full summary",
      summaryUpToMessageId: "msg-5",
    });
    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "regressed partial summary",
      summaryUpToMessageId: "msg-5",
      metadata: {
        retainedTail: makeRetainedTail({
          start_message_id: "msg-5",
          start_part_index: 4,
        }) as any,
      },
    });

    expect(mockCtx.db.insert).not.toHaveBeenCalled();
    expect(mockCtx.db.patch).not.toHaveBeenCalled();
  });

  it("rejects same-cutoff retained_tail pointing to an older or cross-chat message", async () => {
    setupMockDb(
      {
        "msg-4": { _creationTime: 4_000, chat_id: CHAT_ID },
        "msg-5": { _creationTime: 5_000, chat_id: CHAT_ID },
        "msg-other-chat": { _creationTime: 9_000, chat_id: "other-chat" },
      },
      makeSummaryDoc({
        retained_tail: makeRetainedTail({
          start_message_id: "msg-5",
          start_part_index: 4,
        }),
      }),
    );

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "older tail target",
      summaryUpToMessageId: "msg-5",
      metadata: {
        retainedTail: makeRetainedTail({
          start_message_id: "msg-4",
          start_part_index: 0,
        }) as any,
      },
    });
    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "cross-chat tail target",
      summaryUpToMessageId: "msg-5",
      metadata: {
        retainedTail: makeRetainedTail({
          start_message_id: "msg-other-chat",
          start_part_index: 0,
        }) as any,
      },
    });

    expect(mockCtx.db.insert).not.toHaveBeenCalled();
    expect(mockCtx.db.patch).not.toHaveBeenCalled();
  });

  it("reloads a partial tail through projectRetainedTailFromMessages, compacts again, and stores original-message coordinates", async () => {
    const rawParts: UIMessage["parts"] = [];
    for (let i = 0; i < 40; i++) {
      if (i % 5 === 0) {
        rawParts.push({
          type: "reasoning",
          text: `internal thought ${i}`,
        } as any);
      } else if (i % 5 === 1) {
        rawParts.push({ type: "step-start" } as any);
      } else {
        rawParts.push({
          type: "tool-run_terminal_cmd",
          toolCallId: `call-${i}`,
          state: "output-available",
          input: { command: `cmd-${i}` },
          output: `marker-${i} ` + "payload-word ".repeat(35),
        } as any);
      }
    }
    const rawMessage: UIMessage = {
      id: "msg-5",
      role: "assistant",
      parts: rawParts,
    };

    // First compaction splits deep into the 40-part message (start_part_index >= 30).
    const firstCompaction = selectRetainedTailForSummarization([rawMessage], {
      budgetTokens: 450,
      preserveStepStarts: true,
    });
    expect(firstCompaction.cutoffMessageId).toBe("msg-5");
    expect(firstCompaction.retainedTail?.start_message_id).toBe("msg-5");
    const firstStart = firstCompaction.retainedTail!.start_part_index;
    expect(firstStart).toBeGreaterThanOrEqual(25);

    // Reload from the raw stored Convex message through projectRetainedTailFromMessages.
    const reloadedTail = projectRetainedTailFromMessages(
      [rawMessage],
      firstCompaction.retainedTail!,
      { preserveStepStarts: true },
    );
    expect(reloadedTail).toHaveLength(1);
    expect(reloadedTail[0].parts.length).toBeLessThan(firstStart);

    // Second compaction on the reloaded shorter slice must still report an
    // original-message coordinate strictly greater than firstStart.
    const secondCompaction = selectRetainedTailForSummarization(reloadedTail, {
      budgetTokens: 180,
      preserveStepStarts: true,
    });
    expect(secondCompaction.cutoffMessageId).toBe("msg-5");
    expect(secondCompaction.retainedTail?.start_message_id).toBe("msg-5");
    const secondStart = secondCompaction.retainedTail!.start_part_index;
    expect(secondStart).toBeGreaterThan(firstStart);
    expect(secondStart).toBeLessThan(rawParts.length);

    // Persisting the second compaction over the first succeeds in saveLatestSummary.
    setupMockDb(
      { "msg-5": { _creationTime: 5_000, chat_id: CHAT_ID } },
      makeSummaryDoc({
        retained_tail: firstCompaction.retainedTail,
      }),
    );
    const { saveLatestSummary } = await import("../chats");
    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "second deeper summary",
      summaryUpToMessageId: "msg-5",
      metadata: { retainedTail: secondCompaction.retainedTail as any },
    });
    expect(mockCtx.db.insert).toHaveBeenCalledWith(
      "chat_summaries",
      expect.objectContaining({
        summary_up_to_message_id: "msg-5",
        retained_tail: expect.objectContaining({
          start_message_id: "msg-5",
          start_part_index: secondStart,
        }),
      }),
    );

    // Reloading again from the raw Convex message yields the exact tail from
    // secondStart onward without replaying parts summarized by compaction 2.
    const secondReload = projectRetainedTailFromMessages(
      [rawMessage],
      secondCompaction.retainedTail!,
      { preserveStepStarts: true },
    );
    const secondReloadJson = JSON.stringify(secondReload);
    expect(secondReloadJson).toContain(`marker-${secondStart}`);
    expect(secondReloadJson).not.toContain(`marker-${firstStart}`);
  });

  // The answer ran from 4_000 to 5_000. Reload starts at the cutoff, so a
  // message stored before it is only remembered if the summary covers it.
  const ownTail = makeRetainedTail({ start_message_id: "msg-5" });
  it.each([
    ["sent while the answer ran", 4_500, {}, ownTail, false],
    ["sent then, with no step after the checkpoint", 4_500, {}, null, false],
    ["the answer replies to", 3_500, {}, ownTail, true],
    ["hidden from the chat", 4_500, { is_hidden: true }, ownTail, true],
    [
      "covered by a summary made when a later turn starts",
      4_500,
      {},
      makeRetainedTail({ start_message_id: "msg-6" }),
      true,
    ],
  ])(
    "never lets an answer's checkpoint hide a user message (%s)",
    async (_case, sentAt, fields, retainedTail, saved) => {
      setupMockDb(
        {
          "msg-user": {
            _creationTime: sentAt,
            chat_id: CHAT_ID,
            role: "user",
            ...fields,
          },
          "msg-5": {
            id: "msg-5",
            _creationTime: 5_000,
            chat_id: CHAT_ID,
            role: "assistant",
            generation_started_at: 4_000,
          },
        },
        makeSummaryDoc({
          summary_up_to_message_id: "msg-1",
          summary_up_to_message_creation_time: 1_000,
        }),
      );

      const { saveLatestSummary } = await import("../chats");
      await saveLatestSummary.handler(mockCtx, {
        serviceKey: SERVICE_KEY,
        chatId: CHAT_ID,
        summaryText: "checkpoint",
        summaryUpToMessageId: "msg-5",
        metadata: retainedTail ? { retainedTail: retainedTail as any } : {},
      });

      // Without the save, the earlier summary stays and hides nothing newer.
      expect(mockCtx.db.insert).toHaveBeenCalledTimes(saved ? 1 : 0);
      expect(mockCtx.db.patch).toHaveBeenCalledTimes(saved ? 1 : 0);
      expect(mockCtx.db.delete).toHaveBeenCalledTimes(saved ? 1 : 0);
    },
  );

  it("rejects late transcript attachment from an earlier same-cutoff summary version", async () => {
    const newerSummary = makeSummaryDoc({
      summary_text: "Summary B covering parts 0..35",
      retained_tail: makeRetainedTail({
        start_message_id: "msg-5",
        start_part_index: 36,
      }),
    });
    setupMockDb(
      { "msg-5": { _creationTime: 5_000, chat_id: CHAT_ID } },
      newerSummary,
    );

    const { attachLatestSummaryTranscript } = await import("../chats");

    // Late transcript from Summary A (same cutoff msg-5, older summary text)
    // must be rejected so it cannot overwrite Summary B's text.
    const staleAttach = await attachLatestSummaryTranscript.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryUpToMessageId: "msg-5",
      summaryText:
        "Summary A covering parts 0..29\n\nFull transcript saved to: /tmp/a.json",
      transcriptPath: "/tmp/a.json",
    });
    expect(staleAttach).toBe(false);
    expect(mockCtx.db.patch).not.toHaveBeenCalled();

    // Matching Summary B transcript succeeds once.
    const validAttach = await attachLatestSummaryTranscript.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryUpToMessageId: "msg-5",
      summaryText:
        "Summary B covering parts 0..35\n\nFull transcript saved to: /tmp/b.json",
      transcriptPath: "/tmp/b.json",
    });
    expect(validAttach).toBe(true);
    expect(mockCtx.db.patch).toHaveBeenCalledWith(SUMMARY_DOC_ID, {
      summary_text:
        "Summary B covering parts 0..35\n\nFull transcript saved to: /tmp/b.json",
      transcript_path: "/tmp/b.json",
    });

    // Once transcript_path is already set, another attachment is rejected.
    mockCtx.db.patch.mockClear();
    mockCtx.db.get.mockResolvedValue({
      ...newerSummary,
      summary_text:
        "Summary B covering parts 0..35\n\nFull transcript saved to: /tmp/b.json",
      transcript_path: "/tmp/b.json",
    });
    const duplicateAttach = await attachLatestSummaryTranscript.handler(
      mockCtx,
      {
        serviceKey: SERVICE_KEY,
        chatId: CHAT_ID,
        summaryUpToMessageId: "msg-5",
        summaryText:
          "Summary B covering parts 0..35\n\nFull transcript saved to: /tmp/b.json",
        transcriptPath: "/tmp/other.json",
      },
    );
    expect(duplicateAttach).toBe(false);
    expect(mockCtx.db.patch).not.toHaveBeenCalled();
  });
});
