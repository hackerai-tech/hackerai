import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import type { Id } from "../_generated/dataModel";

// Hold lookups need tables this mock DB doesn't model; evidenceHolds.test.ts covers them.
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
jest.mock("../chats", () => ({
  ...(jest.requireActual("../chats") as Record<string, any>),
  validateServiceKey: jest.fn(),
}));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn<any>().mockResolvedValue(undefined),
  isUserBlockedFromChatHistory: jest.fn<any>().mockResolvedValue(false),
  CHAT_ACCESS_SUSPENDED_CODE: "CHAT_ACCESS_SUSPENDED",
}));

const SERVICE_KEY = "test-service-key";
process.env.CONVEX_SERVICE_ROLE_KEY = SERVICE_KEY;
jest.mock("../fileAggregate", () => ({
  fileCountAggregate: {
    deleteIfExists: jest.fn<any>().mockResolvedValue(undefined),
  },
}));
jest.mock("convex/server", () => ({
  paginationOptsValidator: "paginationOptsValidator",
}));

const CHAT_ID = "chat-001";
const USER_ID = "user-123";
const CHAT_DOC_ID = "chat-doc-id" as Id<"chats">;
const SUMMARY_DOC_ID = "summary-doc-id" as Id<"chat_summaries">;
const SUMMARY_TELEMETRY_FIELDS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "cost",
  "estimated_compacted_input_tokens",
] as const;

function expectNoSummaryTelemetry(doc: Record<string, any>): void {
  for (const field of SUMMARY_TELEMETRY_FIELDS) {
    expect(doc[field]).toBeUndefined();
  }
}

function makeRetainedTail(
  overrides: Record<string, any> = {},
): Record<string, any> {
  return {
    start_message_id: "msg-tail-start",
    start_part_index: 0,
    budget_tokens: 8000,
    retained_tokens: 1200,
    retained_message_count: 2,
    retained_part_count: 4,
    projected_part_count: 0,
    strategy: "token_budgeted_tail_v1",
    ...overrides,
  };
}

function makeSummaryDoc(
  overrides: Record<string, any> = {},
): Record<string, any> {
  return {
    _id: SUMMARY_DOC_ID,
    chat_id: CHAT_ID,
    summary_text: "current summary",
    summary_up_to_message_id: "msg-cutoff",
    previous_summaries: [],
    ...overrides,
  };
}

function makeChatDoc(overrides: Record<string, any> = {}): Record<string, any> {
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

describe("copyChatSummary", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  it("remaps cutoff IDs without copying source cutoff creation time", async () => {
    const { copyChatSummary } = await import("../lib/utils");
    const mockDb = {
      get: jest.fn<any>().mockResolvedValue(
        makeSummaryDoc({
          summary_up_to_message_id: "source-msg",
          summary_up_to_message_creation_time: 12345,
          reason: "token_threshold",
          prompt_version: "test-prompt-v1",
        }),
      ),
      insert: jest.fn<any>().mockResolvedValue("new-summary-id"),
      patch: jest.fn<any>().mockResolvedValue(undefined),
    };

    await copyChatSummary(mockDb as any, {
      sourceSummaryId: SUMMARY_DOC_ID,
      targetChatDocId: "target-chat-doc-id" as Id<"chats">,
      targetChatId: "target-chat-id",
      messageIdMap: new Map([["source-msg", "target-msg"]]),
    });

    expect(mockDb.insert).toHaveBeenCalledWith(
      "chat_summaries",
      expect.not.objectContaining({
        summary_up_to_message_creation_time: 12345,
      }),
    );
    expect(mockDb.insert).toHaveBeenCalledWith(
      "chat_summaries",
      expect.objectContaining({
        summary_up_to_message_id: "target-msg",
        reason: "token_threshold",
        prompt_version: "test-prompt-v1",
      }),
    );
  });

  it("remaps retained tail metadata for copied summary messages", async () => {
    const { copyChatSummary } = await import("../lib/utils");
    const mockDb = {
      get: jest.fn<any>().mockResolvedValue(
        makeSummaryDoc({
          summary_up_to_message_id: "source-cutoff",
          retained_tail: makeRetainedTail({
            start_message_id: "source-tail",
            start_part_index: 3,
          }),
          previous_summaries: [
            {
              summary_text: "previous",
              summary_up_to_message_id: "source-prev-cutoff",
              retained_tail: makeRetainedTail({
                start_message_id: "source-prev-tail",
                start_part_index: 1,
              }),
            },
          ],
        }),
      ),
      insert: jest.fn<any>().mockResolvedValue("new-summary-id"),
      patch: jest.fn<any>().mockResolvedValue(undefined),
    };

    await copyChatSummary(mockDb as any, {
      sourceSummaryId: SUMMARY_DOC_ID,
      targetChatDocId: "target-chat-doc-id" as Id<"chats">,
      targetChatId: "target-chat-id",
      messageIdMap: new Map([
        ["source-cutoff", "target-cutoff"],
        ["source-tail", "target-tail"],
        ["source-prev-cutoff", "target-prev-cutoff"],
        ["source-prev-tail", "target-prev-tail"],
      ]),
    });

    expect(mockDb.insert).toHaveBeenCalledWith(
      "chat_summaries",
      expect.objectContaining({
        summary_up_to_message_id: "target-cutoff",
        retained_tail: expect.objectContaining({
          start_message_id: "target-tail",
          start_part_index: 3,
        }),
        previous_summaries: [
          expect.objectContaining({
            summary_up_to_message_id: "target-prev-cutoff",
            retained_tail: expect.objectContaining({
              start_message_id: "target-prev-tail",
              start_part_index: 1,
            }),
          }),
        ],
      }),
    );
  });

  it("drops only retained tail metadata when copied tail start cannot be remapped", async () => {
    const { copyChatSummary } = await import("../lib/utils");
    const mockDb = {
      get: jest.fn<any>().mockResolvedValue(
        makeSummaryDoc({
          summary_up_to_message_id: "source-cutoff",
          retained_tail: makeRetainedTail({
            start_message_id: "source-tail-not-copied",
          }),
        }),
      ),
      insert: jest.fn<any>().mockResolvedValue("new-summary-id"),
      patch: jest.fn<any>().mockResolvedValue(undefined),
    };

    await copyChatSummary(mockDb as any, {
      sourceSummaryId: SUMMARY_DOC_ID,
      targetChatDocId: "target-chat-doc-id" as Id<"chats">,
      targetChatId: "target-chat-id",
      messageIdMap: new Map([["source-cutoff", "target-cutoff"]]),
    });

    const insertedDoc = mockDb.insert.mock.calls[0][1];
    expect(insertedDoc.summary_text).toBe("current summary");
    expect(insertedDoc.summary_up_to_message_id).toBe("target-cutoff");
    expect(insertedDoc.retained_tail).toBeUndefined();
  });
});

describe("saveLatestSummary — previous_summaries chain", () => {
  let mockCtx: any;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});

    mockCtx = {
      db: {
        query: jest.fn(),
        get: jest.fn<any>().mockResolvedValue(null),
        insert: jest
          .fn<any>()
          .mockResolvedValue("new-summary-id" as Id<"chat_summaries">),
        patch: jest.fn<any>().mockResolvedValue(undefined),
        delete: jest.fn<any>().mockResolvedValue(undefined),
      },
      scheduler: {
        runAfter: jest.fn<any>().mockResolvedValue(undefined),
      },
    };

    const withIndexMock = jest.fn().mockReturnValue({
      first: jest.fn<any>().mockResolvedValue(null),
    });
    mockCtx.db.query.mockReturnValue({ withIndex: withIndexMock });
  });

  function setupSaveSummaryQueries(
    chat: Record<string, any> | null,
    opts: {
      incomingCutoffCreationTime?: number | null;
      previousCutoffCreationTime?: number | null;
    } = {},
  ): void {
    const {
      incomingCutoffCreationTime = 10_000,
      previousCutoffCreationTime = 5_000,
    } = opts;
    let messageQueryCount = 0;

    mockCtx.db.query.mockImplementation((table: string) => {
      if (table === "model_history") {
        return {
          withIndex: jest.fn().mockReturnValue({
            unique: jest.fn<any>().mockResolvedValue(null),
          }),
        };
      }
      if (table === "chats") {
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(chat),
          }),
        };
      }

      if (table === "messages") {
        const creationTime =
          messageQueryCount++ === 0
            ? incomingCutoffCreationTime
            : previousCutoffCreationTime;
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest
              .fn<any>()
              .mockResolvedValue(
                creationTime === null ? null : { _creationTime: creationTime },
              ),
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

  it("should set previous_summaries to [] when no existing summary", async () => {
    const chat = makeChatDoc({ latest_summary_id: undefined });
    setupSaveSummaryQueries(chat);

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "new summary",
      summaryUpToMessageId: "msg-10",
      metadata: {
        reason: "token_threshold",
        promptVersion: "test-prompt-v1",
        model: "test-model",
        status: "completed",
        transcriptPath: "/tmp/agent-transcripts/test.json",
      },
    });

    expect(mockCtx.db.insert).toHaveBeenCalledWith(
      "chat_summaries",
      expect.objectContaining({
        previous_summaries: [],
        summary_up_to_message_creation_time: 10_000,
        reason: "token_threshold",
        prompt_version: "test-prompt-v1",
        model: "test-model",
        status: "completed",
        transcript_path: "/tmp/agent-transcripts/test.json",
      }),
    );
    const insertedDoc = mockCtx.db.insert.mock.calls[0][1];
    expectNoSummaryTelemetry(insertedDoc);
  });

  it("should accept legacy summary telemetry metadata without writing it", async () => {
    const chat = makeChatDoc({ latest_summary_id: undefined });
    setupSaveSummaryQueries(chat);

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "new summary",
      summaryUpToMessageId: "msg-10",
      metadata: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
        cost: 0.01,
        estimatedCompactedInputTokens: 90,
      },
    });

    const insertedDoc = mockCtx.db.insert.mock.calls[0][1];
    expectNoSummaryTelemetry(insertedDoc);
  });

  it("attaches a completed transcript to the matching latest summary", async () => {
    const chat = makeChatDoc();
    const summary = makeSummaryDoc();
    mockCtx.db.query.mockReturnValue({
      withIndex: jest.fn().mockReturnValue({
        first: jest.fn<any>().mockResolvedValue(chat),
      }),
    });
    mockCtx.db.get.mockResolvedValue(summary);
    const { attachLatestSummaryTranscript } = await import("../chats");

    const attached = await attachLatestSummaryTranscript.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryUpToMessageId: "msg-cutoff",
      summaryText:
        "current summary\n\nTranscript location: /tmp/transcript.json",
      transcriptPath: "/tmp/transcript.json",
    });

    expect(attached).toBe(true);
    expect(mockCtx.db.patch).toHaveBeenCalledWith(SUMMARY_DOC_ID, {
      summary_text:
        "current summary\n\nTranscript location: /tmp/transcript.json",
      transcript_path: "/tmp/transcript.json",
    });
  });

  it("does not attach a late transcript after a newer summary wins", async () => {
    const chat = makeChatDoc();
    const summary = makeSummaryDoc({
      summary_up_to_message_id: "msg-newer-cutoff",
    });
    mockCtx.db.query.mockReturnValue({
      withIndex: jest.fn().mockReturnValue({
        first: jest.fn<any>().mockResolvedValue(chat),
      }),
    });
    mockCtx.db.get.mockResolvedValue(summary);
    const { attachLatestSummaryTranscript } = await import("../chats");

    const attached = await attachLatestSummaryTranscript.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryUpToMessageId: "msg-old-cutoff",
      summaryText: "stale summary with transcript",
      transcriptPath: "/tmp/stale-transcript.json",
    });

    expect(attached).toBe(false);
    expect(mockCtx.db.patch).not.toHaveBeenCalled();
  });

  it("should remove legacy summary telemetry fields in cleanup batches", async () => {
    const paginate = jest.fn<any>().mockResolvedValue({
      page: [
        makeSummaryDoc({
          _id: "summary-with-telemetry" as Id<"chat_summaries">,
          input_tokens: 100,
          output_tokens: 20,
          cache_read_tokens: 10,
          cache_write_tokens: 5,
          cost: 0.01,
          estimated_compacted_input_tokens: 90,
        }),
        makeSummaryDoc({
          _id: "summary-without-telemetry" as Id<"chat_summaries">,
        }),
      ],
      isDone: false,
      continueCursor: "next-cursor",
    });
    const order = jest.fn().mockReturnValue({ paginate });
    mockCtx.db.query.mockReturnValue({ order });

    const { cleanupChatSummaryTelemetry } = await import("../chats");
    const result = await cleanupChatSummaryTelemetry.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      paginationOpts: { numItems: 2, cursor: null },
    });

    expect(mockCtx.db.query).toHaveBeenCalledWith("chat_summaries");
    expect(order).toHaveBeenCalledWith("asc");
    expect(paginate).toHaveBeenCalledWith({ numItems: 2, cursor: null });
    expect(mockCtx.db.patch).toHaveBeenCalledWith("summary-with-telemetry", {
      input_tokens: undefined,
      output_tokens: undefined,
      cache_read_tokens: undefined,
      cache_write_tokens: undefined,
      cost: undefined,
      estimated_compacted_input_tokens: undefined,
    });
    expect(mockCtx.db.patch).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      scanned: 2,
      matched: 1,
      patched: 1,
      isDone: false,
      continueCursor: "next-cursor",
    });
  });

  it("should support dry-run telemetry cleanup without patching rows", async () => {
    const paginate = jest.fn<any>().mockResolvedValue({
      page: [
        makeSummaryDoc({
          _id: "summary-with-telemetry" as Id<"chat_summaries">,
          input_tokens: 100,
        }),
      ],
      isDone: true,
      continueCursor: "",
    });
    mockCtx.db.query.mockReturnValue({
      order: jest.fn().mockReturnValue({ paginate }),
    });

    const { cleanupChatSummaryTelemetry } = await import("../chats");
    const result = await cleanupChatSummaryTelemetry.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      paginationOpts: { numItems: 1, cursor: null },
      dryRun: true,
    });

    expect(mockCtx.db.patch).not.toHaveBeenCalled();
    expect(result).toEqual({
      scanned: 1,
      matched: 1,
      patched: 0,
      isDone: true,
      continueCursor: "",
    });
  });

  it("should schedule async summary telemetry cleanup for large datasets", async () => {
    const { startChatSummaryTelemetryCleanup } = await import("../chats");

    const result = await startChatSummaryTelemetryCleanup.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      batchSize: 2_000,
    });

    expect(result).toEqual({
      scheduled: true,
      batchSize: 1000,
      dryRun: false,
    });
    expect(mockCtx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "internal.chats.cleanupChatSummaryTelemetryBatch",
      expect.objectContaining({
        cursor: null,
        batchSize: 1000,
        dryRun: false,
        scannedSoFar: 0,
        matchedSoFar: 0,
        patchedSoFar: 0,
        batchCount: 0,
      }),
    );
  });

  it("should process and reschedule async telemetry cleanup batches", async () => {
    const paginate = jest.fn<any>().mockResolvedValue({
      page: [
        makeSummaryDoc({
          _id: "summary-with-telemetry" as Id<"chat_summaries">,
          input_tokens: 100,
        }),
        makeSummaryDoc({
          _id: "summary-without-telemetry" as Id<"chat_summaries">,
        }),
      ],
      isDone: false,
      continueCursor: "next-cursor",
    });
    mockCtx.db.query.mockReturnValue({
      order: jest.fn().mockReturnValue({ paginate }),
    });

    const { cleanupChatSummaryTelemetryBatch } = await import("../chats");
    const result = await cleanupChatSummaryTelemetryBatch.handler(mockCtx, {
      cursor: "current-cursor",
      batchSize: 500,
      scannedSoFar: 10,
      matchedSoFar: 4,
      patchedSoFar: 4,
      batchCount: 1,
      startedAt: Date.now(),
    });

    expect(paginate).toHaveBeenCalledWith({
      numItems: 500,
      cursor: "current-cursor",
    });
    expect(mockCtx.db.patch).toHaveBeenCalledWith(
      "summary-with-telemetry",
      expect.objectContaining({
        input_tokens: undefined,
        estimated_compacted_input_tokens: undefined,
      }),
    );
    expect(mockCtx.scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "internal.chats.cleanupChatSummaryTelemetryBatch",
      expect.objectContaining({
        cursor: "next-cursor",
        batchSize: 500,
        scannedSoFar: 12,
        matchedSoFar: 5,
        patchedSoFar: 5,
        batchCount: 2,
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        scanned: 2,
        matched: 1,
        patched: 1,
        totalScanned: 12,
        totalMatched: 5,
        totalPatched: 5,
        isDone: false,
        continueCursor: "next-cursor",
      }),
    );
  });

  it("should finish async telemetry cleanup without rescheduling", async () => {
    const paginate = jest.fn<any>().mockResolvedValue({
      page: [
        makeSummaryDoc({
          _id: "summary-with-telemetry" as Id<"chat_summaries">,
          input_tokens: 100,
        }),
      ],
      isDone: true,
      continueCursor: "",
    });
    mockCtx.db.query.mockReturnValue({
      order: jest.fn().mockReturnValue({ paginate }),
    });

    const { cleanupChatSummaryTelemetryBatch } = await import("../chats");
    const result = await cleanupChatSummaryTelemetryBatch.handler(mockCtx, {
      cursor: null,
      batchSize: 500,
      dryRun: true,
    });

    expect(mockCtx.db.patch).not.toHaveBeenCalled();
    expect(mockCtx.scheduler.runAfter).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        scanned: 1,
        matched: 1,
        patched: 0,
        totalScanned: 1,
        totalMatched: 1,
        totalPatched: 0,
        isDone: true,
      }),
    );
  });

  it("should persist retained tail metadata on the latest summary", async () => {
    const chat = makeChatDoc({ latest_summary_id: undefined });
    setupSaveSummaryQueries(chat);
    const retainedTail = makeRetainedTail({
      start_message_id: "msg-9",
      start_part_index: 2,
      projected_part_count: 1,
    });

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "new summary",
      summaryUpToMessageId: "msg-8",
      metadata: {
        retainedTail,
      },
    });

    expect(mockCtx.db.insert).toHaveBeenCalledWith(
      "chat_summaries",
      expect.objectContaining({
        summary_up_to_message_id: "msg-8",
        retained_tail: retainedTail,
      }),
    );
  });

  it("should push old summary into previous_summaries[0] on second save", async () => {
    const chat = makeChatDoc();
    setupSaveSummaryQueries(chat);

    const oldSummary = makeSummaryDoc({
      summary_text: "old text",
      summary_up_to_message_id: "msg-5",
      summary_up_to_message_creation_time: 5_000,
      previous_summaries: [],
    });
    mockCtx.db.get.mockResolvedValue(oldSummary);

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "new summary",
      summaryUpToMessageId: "msg-10",
    });

    expect(mockCtx.db.insert).toHaveBeenCalledWith(
      "chat_summaries",
      expect.objectContaining({
        previous_summaries: [
          {
            summary_text: "old text",
            summary_up_to_message_id: "msg-5",
            summary_up_to_message_creation_time: 5_000,
          },
        ],
      }),
    );
    expect(mockCtx.db.delete).toHaveBeenCalledWith(SUMMARY_DOC_ID);
  });

  it("should still save the new summary if old summary cleanup fails", async () => {
    const chat = makeChatDoc();
    setupSaveSummaryQueries(chat);

    const oldSummary = makeSummaryDoc({
      summary_text: "old text",
      summary_up_to_message_id: "msg-5",
      summary_up_to_message_creation_time: 5_000,
      previous_summaries: [],
    });
    mockCtx.db.get.mockResolvedValue(oldSummary);
    mockCtx.db.delete.mockRejectedValueOnce(new Error("cleanup failed"));

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "new summary",
      summaryUpToMessageId: "msg-10",
    });

    expect(mockCtx.db.insert).toHaveBeenCalledWith(
      "chat_summaries",
      expect.objectContaining({
        previous_summaries: [
          {
            summary_text: "old text",
            summary_up_to_message_id: "msg-5",
            summary_up_to_message_creation_time: 5_000,
          },
        ],
      }),
    );
    expect(mockCtx.db.patch).toHaveBeenCalledWith(CHAT_DOC_ID, {
      latest_summary_id: "new-summary-id",
    });
    expect(mockCtx.db.delete).toHaveBeenCalledWith(SUMMARY_DOC_ID);
  });

  it("should preserve old retained tail metadata in previous_summaries", async () => {
    const chat = makeChatDoc();
    setupSaveSummaryQueries(chat);
    const oldRetainedTail = makeRetainedTail({
      start_message_id: "msg-6",
      start_part_index: 4,
    });

    const oldSummary = makeSummaryDoc({
      summary_text: "old text",
      summary_up_to_message_id: "msg-5",
      summary_up_to_message_creation_time: 5_000,
      retained_tail: oldRetainedTail,
      previous_summaries: [],
    });
    mockCtx.db.get.mockResolvedValue(oldSummary);

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "new summary",
      summaryUpToMessageId: "msg-10",
    });

    const insertedDoc = mockCtx.db.insert.mock.calls[0][1];
    expect(insertedDoc.previous_summaries[0]).toEqual(
      expect.objectContaining({
        summary_text: "old text",
        summary_up_to_message_id: "msg-5",
        retained_tail: oldRetainedTail,
      }),
    );
  });

  it("should preserve the chain: [old, ...old_previous_summaries]", async () => {
    const chat = makeChatDoc();
    setupSaveSummaryQueries(chat);

    const existingChain = [
      { summary_text: "even-older", summary_up_to_message_id: "msg-1" },
    ];
    const oldSummary = makeSummaryDoc({
      summary_text: "old text",
      summary_up_to_message_id: "msg-5",
      summary_up_to_message_creation_time: 5_000,
      previous_summaries: existingChain,
    });
    mockCtx.db.get.mockResolvedValue(oldSummary);

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "newest",
      summaryUpToMessageId: "msg-10",
    });

    expect(mockCtx.db.insert).toHaveBeenCalledWith(
      "chat_summaries",
      expect.objectContaining({
        previous_summaries: [
          {
            summary_text: "old text",
            summary_up_to_message_id: "msg-5",
            summary_up_to_message_creation_time: 5_000,
          },
          { summary_text: "even-older", summary_up_to_message_id: "msg-1" },
        ],
      }),
    );
  });

  it("should truncate previous_summaries at MAX_PREVIOUS_SUMMARIES (10)", async () => {
    const chat = makeChatDoc();
    setupSaveSummaryQueries(chat);

    const existingChain = Array.from({ length: 11 }, (_, i) => ({
      summary_text: `prev-${i}`,
      summary_up_to_message_id: `msg-prev-${i}`,
    }));
    const oldSummary = makeSummaryDoc({
      summary_text: "old text",
      summary_up_to_message_id: "msg-5",
      summary_up_to_message_creation_time: 5_000,
      previous_summaries: existingChain,
    });
    mockCtx.db.get.mockResolvedValue(oldSummary);

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "newest",
      summaryUpToMessageId: "msg-10",
    });

    const insertCall = mockCtx.db.insert.mock.calls[0];
    const insertedDoc = insertCall[1];
    expect(insertedDoc.previous_summaries).toHaveLength(10);
    expect(insertedDoc.previous_summaries[0]).toEqual({
      summary_text: "old text",
      summary_up_to_message_id: "msg-5",
      summary_up_to_message_creation_time: 5_000,
    });
  });

  it("should skip stale saves when an existing summary has a newer cutoff", async () => {
    const chat = makeChatDoc();
    setupSaveSummaryQueries(chat, { incomingCutoffCreationTime: 5_000 });

    const oldSummary = makeSummaryDoc({
      summary_text: "newer summary",
      summary_up_to_message_id: "msg-10",
      summary_up_to_message_creation_time: 10_000,
    });
    mockCtx.db.get.mockResolvedValue(oldSummary);

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "stale summary",
      summaryUpToMessageId: "msg-5",
    });

    expect(mockCtx.db.insert).not.toHaveBeenCalled();
    expect(mockCtx.db.patch).not.toHaveBeenCalled();
    expect(mockCtx.db.delete).not.toHaveBeenCalled();
  });

  it("should save a different cutoff message with the same creation time", async () => {
    const chat = makeChatDoc();
    setupSaveSummaryQueries(chat, { incomingCutoffCreationTime: 10_000 });

    const oldSummary = makeSummaryDoc({
      summary_text: "same-ms summary",
      summary_up_to_message_id: "msg-10",
      summary_up_to_message_creation_time: 10_000,
    });
    mockCtx.db.get.mockResolvedValue(oldSummary);

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "new same-ms summary",
      summaryUpToMessageId: "msg-11",
    });

    expect(mockCtx.db.insert).toHaveBeenCalledWith(
      "chat_summaries",
      expect.objectContaining({
        summary_up_to_message_id: "msg-11",
        summary_up_to_message_creation_time: 10_000,
      }),
    );
    expect(mockCtx.db.patch).toHaveBeenCalledWith(CHAT_DOC_ID, {
      latest_summary_id: "new-summary-id",
    });
    expect(mockCtx.db.delete).toHaveBeenCalledWith(SUMMARY_DOC_ID);
  });

  it("should skip saves when the incoming cutoff message was deleted", async () => {
    const chat = makeChatDoc({ latest_summary_id: undefined });
    setupSaveSummaryQueries(chat, { incomingCutoffCreationTime: null });

    const { saveLatestSummary } = await import("../chats");

    await saveLatestSummary.handler(mockCtx, {
      serviceKey: SERVICE_KEY,
      chatId: CHAT_ID,
      summaryText: "orphaned summary",
      summaryUpToMessageId: "deleted-msg",
    });

    expect(mockCtx.db.insert).not.toHaveBeenCalled();
    expect(mockCtx.db.patch).not.toHaveBeenCalled();
  });
});

describe("checkAndInvalidateSummary via deleteLastAssistantMessage", () => {
  let mockCtx: any;

  const ASSISTANT_MSG_ID = "asst-msg-1" as Id<"messages">;
  const CUTOFF_MSG_ID = "msg-cutoff";

  function makeAssistantMessage(
    overrides: Record<string, any> = {},
  ): Record<string, any> {
    return {
      _id: ASSISTANT_MSG_ID,
      id: "asst-msg-1",
      chat_id: CHAT_ID,
      user_id: USER_ID,
      role: "assistant",
      parts: [{ type: "text", text: "hello" }],
      _creationTime: 5000,
      file_ids: undefined,
      feedback_id: undefined,
      ...overrides,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});

    mockCtx = {
      auth: {
        getUserIdentity: jest.fn<any>().mockResolvedValue({ subject: USER_ID }),
      },
      db: {
        query: jest.fn(),
        get: jest.fn<any>().mockResolvedValue(null),
        patch: jest.fn<any>().mockResolvedValue(undefined),
        delete: jest.fn<any>().mockResolvedValue(undefined),
        insert: jest.fn<any>().mockResolvedValue("new-id"),
      },
      runQuery: jest.fn<any>().mockResolvedValue(true),
      scheduler: {
        runAfter: jest.fn<any>().mockResolvedValue(undefined),
      },
      storage: {
        delete: jest.fn<any>().mockResolvedValue(undefined),
      },
    };
  });

  /**
   * Sets up the chained mock for ctx.db.query so that different tables/indexes
   * return different results. Call order within deleteLastAssistantMessage:
   *   1. messages.by_chat_id (descending iterator) -> trailing response chain
   *   2. chats.by_chat_id (first) -> chat doc              [inside checkAndInvalidateSummary]
   *   3. messages.by_message_id (first) -> cutoff message   [inside checkAndInvalidateSummary]
   *   4. possibly more messages.by_message_id calls         [inside tryFallbackSummary]
   *   5. chats.by_chat_id (first) -> chat doc               [for todos update, optional]
   */
  function setupDbQueryChain(config: {
    assistantMessage: Record<string, any> | null;
    chatDoc: Record<string, any> | null;
    cutoffMessage: Record<string, any> | null;
    fallbackCutoffMessages?: (Record<string, any> | null)[];
    trailingMessages?: AsyncIterable<Record<string, any>>;
  }): void {
    let sawTrailingScan = false;
    let messageLookupCount = 0;
    const {
      assistantMessage,
      chatDoc,
      cutoffMessage,
      fallbackCutoffMessages = [],
    } = config;

    mockCtx.db.query.mockImplementation((table: string) => {
      if (table === "model_history") {
        return {
          withIndex: jest.fn().mockReturnValue({
            unique: jest.fn<any>().mockResolvedValue(null),
          }),
        };
      }

      if (!sawTrailingScan && table === "messages") {
        sawTrailingScan = true;
        // Regeneration reads only the trailing response chain via an iterator.
        const allMessages = assistantMessage ? [assistantMessage] : [];
        return {
          withIndex: jest.fn().mockReturnValue({
            order: jest.fn().mockReturnValue({
              async *[Symbol.asyncIterator]() {
                yield* config.trailingMessages ?? allMessages;
              },
            }),
          }),
        };
      }

      if (table === "chats") {
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(chatDoc),
          }),
        };
      }

      if (table === "messages") {
        const lookup = messageLookupCount++;
        const fallbackIdx = lookup - 1;
        if (fallbackIdx >= 0 && fallbackIdx < fallbackCutoffMessages.length) {
          return {
            withIndex: jest.fn().mockReturnValue({
              first: jest
                .fn<any>()
                .mockResolvedValue(fallbackCutoffMessages[fallbackIdx]),
            }),
          };
        }
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(cutoffMessage),
          }),
        };
      }

      return {
        withIndex: jest.fn().mockReturnValue({
          first: jest.fn<any>().mockResolvedValue(null),
          filter: jest.fn().mockReturnValue({
            order: jest.fn().mockReturnValue({
              first: jest.fn<any>().mockResolvedValue(null),
            }),
          }),
        }),
      };
    });
  }

  it("stops reading a 10,000-message history at the visible request while deleting hidden continuations", async () => {
    let reads = 0;
    setupDbQueryChain({
      assistantMessage: null,
      chatDoc: makeChatDoc({ latest_summary_id: undefined }),
      cutoffMessage: null,
      trailingMessages: {
        async *[Symbol.asyncIterator]() {
          for (let i = 0; i < 10_000; i++) {
            reads++;
            yield makeAssistantMessage({
              _id: `doc-${i}`,
              id: `msg-${i}`,
              role: i === 1 || i >= 3 ? "user" : "assistant",
              is_hidden: i === 1,
            });
          }
        },
      },
    });
    const { deleteLastAssistantMessage } = await import("../messages");
    await deleteLastAssistantMessage.handler(mockCtx, { chatId: CHAT_ID });
    expect(reads).toBe(4);
    expect(mockCtx.db.delete.mock.calls).toEqual([
      ["doc-0"],
      ["doc-1"],
      ["doc-2"],
    ]);
  });

  it("should NOT invalidate when deleted message is newer than cutoff", async () => {
    const assistantMsg = makeAssistantMessage({ _creationTime: 5000 });
    const chatDoc = makeChatDoc();
    const cutoffMsg = {
      _id: "cutoff-doc",
      id: CUTOFF_MSG_ID,
      _creationTime: 3000,
    };
    const summaryDoc = makeSummaryDoc({ previous_summaries: [] });

    setupDbQueryChain({
      assistantMessage: assistantMsg,
      chatDoc,
      cutoffMessage: cutoffMsg,
    });
    mockCtx.db.get.mockResolvedValue(summaryDoc);

    const { deleteLastAssistantMessage } = await import("../messages");

    await deleteLastAssistantMessage.handler(mockCtx, { chatId: CHAT_ID });

    const summaryPatchCalls = mockCtx.db.patch.mock.calls.filter(
      (call: any[]) => call[0] === SUMMARY_DOC_ID,
    );
    expect(summaryPatchCalls).toHaveLength(0);

    const chatPatchCalls = mockCtx.db.patch.mock.calls.filter(
      (call: any[]) =>
        call[0] === CHAT_DOC_ID && call[1].latest_summary_id === undefined,
    );
    expect(chatPatchCalls).toHaveLength(0);
  });

  it("should delete feedback before deleting regenerated assistant messages", async () => {
    const assistantMsg = makeAssistantMessage({
      _creationTime: 5000,
      feedback_id: "feedback-1" as Id<"feedback">,
    });
    const chatDoc = makeChatDoc({ latest_summary_id: undefined });

    setupDbQueryChain({
      assistantMessage: assistantMsg,
      chatDoc,
      cutoffMessage: null,
    });

    const { deleteLastAssistantMessage } = await import("../messages");

    await deleteLastAssistantMessage.handler(mockCtx, { chatId: CHAT_ID });

    const deleteArgs = mockCtx.db.delete.mock.calls.map(
      (call: any[]) => call[0],
    );
    expect(deleteArgs).toContain("feedback-1");
    expect(deleteArgs).toContain(ASSISTANT_MSG_ID);
    expect(deleteArgs.indexOf("feedback-1")).toBeLessThan(
      deleteArgs.indexOf(ASSISTANT_MSG_ID),
    );
  });

  it("should clear summaries when deleting for regenerate", async () => {
    const assistantMsg = makeAssistantMessage({ _creationTime: 5000 });
    const chatDoc = makeChatDoc();
    const oldSummary = makeSummaryDoc({
      _id: "old-summary-doc-id" as Id<"chat_summaries">,
    });
    const latestSummary = makeSummaryDoc();

    mockCtx.db.query.mockImplementation((table: string) => {
      if (table === "model_history") {
        return {
          withIndex: jest.fn().mockReturnValue({
            unique: jest.fn<any>().mockResolvedValue(null),
          }),
        };
      }
      if (table === "messages") {
        return {
          withIndex: jest.fn().mockReturnValue({
            order: jest.fn().mockReturnValue({
              async *[Symbol.asyncIterator]() {
                yield assistantMsg;
              },
            }),
          }),
        };
      }

      if (table === "chats") {
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(chatDoc),
          }),
        };
      }

      if (table === "chat_summaries") {
        return {
          withIndex: jest.fn().mockReturnValue({
            collect: jest
              .fn<any>()
              .mockResolvedValue([latestSummary, oldSummary]),
          }),
        };
      }

      throw new Error(`Unexpected table ${table}`);
    });

    const { deleteLastAssistantMessage } = await import("../messages");

    await deleteLastAssistantMessage.handler(mockCtx, {
      chatId: CHAT_ID,
      resetSummary: true,
    });

    expect(mockCtx.db.patch).toHaveBeenCalledWith(CHAT_DOC_ID, {
      latest_summary_id: undefined,
    });

    const deleteArgs = mockCtx.db.delete.mock.calls.map(
      (call: any[]) => call[0],
    );
    expect(deleteArgs).toContain(SUMMARY_DOC_ID);
    expect(deleteArgs).toContain("old-summary-doc-id");
    expect(deleteArgs).toContain(ASSISTANT_MSG_ID);
  });

  it("should fall back to first valid previous summary when current is invalid", async () => {
    const assistantMsg = makeAssistantMessage({ _creationTime: 2000 });
    const chatDoc = makeChatDoc();
    const summaryDoc = makeSummaryDoc({
      summary_up_to_message_id: "msg-cutoff",
      previous_summaries: [
        {
          summary_text: "fallback-text",
          summary_up_to_message_id: "msg-prev-1",
        },
      ],
    });

    const cutoffMsg = {
      _id: "cutoff-doc",
      id: "msg-cutoff",
      _creationTime: 3000,
    };
    const prevCutoffMsg = {
      _id: "prev-cutoff-doc",
      id: "msg-prev-1",
      _creationTime: 1000,
    };

    setupDbQueryChain({
      assistantMessage: assistantMsg,
      chatDoc,
      cutoffMessage: cutoffMsg,
      fallbackCutoffMessages: [prevCutoffMsg],
    });
    mockCtx.db.get.mockResolvedValue(summaryDoc);

    const { deleteLastAssistantMessage } = await import("../messages");

    await deleteLastAssistantMessage.handler(mockCtx, { chatId: CHAT_ID });

    expect(mockCtx.db.patch).toHaveBeenCalledWith(SUMMARY_DOC_ID, {
      summary_text: "fallback-text",
      summary_up_to_message_id: "msg-prev-1",
      summary_up_to_message_creation_time: 1000,
      previous_summaries: [],
    });
  });

  it("skips a previous_summaries fallback whose retained_tail.start_message_id is being deleted", async () => {
    const assistantMsg = makeAssistantMessage({
      id: "msg-deleted-tail",
      _creationTime: 2000,
    });
    const chatDoc = makeChatDoc();
    const summaryDoc = makeSummaryDoc({
      summary_up_to_message_id: "msg-deleted-tail",
      previous_summaries: [
        {
          summary_text: "tainted-fallback",
          summary_up_to_message_id: "msg-prev-1",
          retained_tail: makeRetainedTail({
            start_message_id: "msg-deleted-tail",
            start_part_index: 1,
          }),
        },
        {
          summary_text: "clean-fallback",
          summary_up_to_message_id: "msg-prev-0",
        },
      ],
    });

    const msgById: Record<string, any> = {
      "msg-deleted-tail": assistantMsg,
      "msg-prev-1": {
        _id: "prev-1-doc",
        id: "msg-prev-1",
        _creationTime: 1500,
      },
      "msg-prev-0": {
        _id: "prev-0-doc",
        id: "msg-prev-0",
        _creationTime: 1000,
      },
    };

    mockCtx.db.query.mockImplementation((table: string) => {
      if (table === "model_history") {
        return {
          withIndex: jest.fn().mockReturnValue({
            unique: jest.fn<any>().mockResolvedValue(null),
          }),
        };
      }
      if (table === "messages") {
        return {
          withIndex: jest.fn((indexName: string, predicate?: any) => {
            if (indexName === "by_chat_id") {
              return {
                order: jest.fn().mockImplementation(() => ({
                  async *[Symbol.asyncIterator]() {
                    yield assistantMsg;
                  },
                })),
              };
            }
            if (indexName === "by_message_id") {
              let queriedId = "";
              predicate?.({
                eq: (_field: string, val: string) => {
                  queriedId = val;
                },
              });
              return {
                first: jest
                  .fn<any>()
                  .mockResolvedValue(msgById[queriedId] ?? null),
              };
            }
            throw new Error(`Unexpected messages index ${indexName}`);
          }),
        };
      }
      if (table === "chats") {
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(chatDoc),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });
    mockCtx.db.get.mockResolvedValue(summaryDoc);

    const { deleteLastAssistantMessage } = await import("../messages");

    await deleteLastAssistantMessage.handler(mockCtx, { chatId: CHAT_ID });

    expect(mockCtx.db.patch).toHaveBeenCalledWith(SUMMARY_DOC_ID, {
      summary_text: "clean-fallback",
      summary_up_to_message_id: "msg-prev-0",
      summary_up_to_message_creation_time: 1000,
      retained_tail: undefined,
      previous_summaries: [],
    });
  });

  it("should preserve retained tail metadata when promoting a previous summary", async () => {
    const assistantMsg = makeAssistantMessage({ _creationTime: 2000 });
    const chatDoc = makeChatDoc();
    const retainedTail = makeRetainedTail({
      start_message_id: "msg-prev-1",
      start_part_index: 2,
    });
    const summaryDoc = makeSummaryDoc({
      summary_up_to_message_id: "msg-cutoff",
      previous_summaries: [
        {
          summary_text: "fallback-text",
          summary_up_to_message_id: "msg-prev-1",
          retained_tail: retainedTail,
        },
      ],
    });

    const cutoffMsg = {
      _id: "cutoff-doc",
      id: "msg-cutoff",
      _creationTime: 3000,
    };
    const prevCutoffMsg = {
      _id: "prev-cutoff-doc",
      id: "msg-prev-1",
      _creationTime: 1000,
    };

    setupDbQueryChain({
      assistantMessage: assistantMsg,
      chatDoc,
      cutoffMessage: cutoffMsg,
      fallbackCutoffMessages: [prevCutoffMsg],
    });
    mockCtx.db.get.mockResolvedValue(summaryDoc);

    const { deleteLastAssistantMessage } = await import("../messages");

    await deleteLastAssistantMessage.handler(mockCtx, { chatId: CHAT_ID });

    expect(mockCtx.db.patch).toHaveBeenCalledWith(SUMMARY_DOC_ID, {
      summary_text: "fallback-text",
      summary_up_to_message_id: "msg-prev-1",
      summary_up_to_message_creation_time: 1000,
      retained_tail: retainedTail,
      previous_summaries: [],
    });
  });

  it("should skip invalid previous entries and promote a deeper valid one", async () => {
    const assistantMsg = makeAssistantMessage({ _creationTime: 2000 });
    const chatDoc = makeChatDoc();
    const summaryDoc = makeSummaryDoc({
      summary_up_to_message_id: "msg-cutoff",
      previous_summaries: [
        { summary_text: "prev-0-text", summary_up_to_message_id: "msg-prev-0" },
        { summary_text: "prev-1-text", summary_up_to_message_id: "msg-prev-1" },
      ],
    });

    const cutoffMsg = {
      _id: "cutoff-doc",
      id: "msg-cutoff",
      _creationTime: 3000,
    };
    const prev0CutoffMsg = {
      _id: "p0-doc",
      id: "msg-prev-0",
      _creationTime: 2500,
    };
    const prev1CutoffMsg = {
      _id: "p1-doc",
      id: "msg-prev-1",
      _creationTime: 500,
    };

    setupDbQueryChain({
      assistantMessage: assistantMsg,
      chatDoc,
      cutoffMessage: cutoffMsg,
      fallbackCutoffMessages: [prev0CutoffMsg, prev1CutoffMsg],
    });
    mockCtx.db.get.mockResolvedValue(summaryDoc);

    const { deleteLastAssistantMessage } = await import("../messages");

    await deleteLastAssistantMessage.handler(mockCtx, { chatId: CHAT_ID });

    expect(mockCtx.db.patch).toHaveBeenCalledWith(SUMMARY_DOC_ID, {
      summary_text: "prev-1-text",
      summary_up_to_message_id: "msg-prev-1",
      summary_up_to_message_creation_time: 500,
      previous_summaries: [],
    });
  });

  it("should invalidate only the latest summary when message falls between previous and current cutoff", async () => {
    const assistantMsg = makeAssistantMessage({ _creationTime: 3000 });
    const chatDoc = makeChatDoc();
    const summaryDoc = makeSummaryDoc({
      summary_text: "second summary",
      summary_up_to_message_id: "msg-10",
      previous_summaries: [
        {
          summary_text: "first summary",
          summary_up_to_message_id: "msg-5",
        },
      ],
    });

    const cutoffMsg = {
      _id: "cutoff-doc-10",
      id: "msg-10",
      _creationTime: 5000,
    };
    const prevCutoffMsg = {
      _id: "cutoff-doc-5",
      id: "msg-5",
      _creationTime: 2000,
    };

    setupDbQueryChain({
      assistantMessage: assistantMsg,
      chatDoc,
      cutoffMessage: cutoffMsg,
      fallbackCutoffMessages: [prevCutoffMsg],
    });
    mockCtx.db.get.mockResolvedValue(summaryDoc);

    const { deleteLastAssistantMessage } = await import("../messages");

    await deleteLastAssistantMessage.handler(mockCtx, { chatId: CHAT_ID });

    expect(mockCtx.db.patch).toHaveBeenCalledWith(SUMMARY_DOC_ID, {
      summary_text: "first summary",
      summary_up_to_message_id: "msg-5",
      summary_up_to_message_creation_time: 2000,
      previous_summaries: [],
    });

    const deleteCalls = mockCtx.db.delete.mock.calls.filter(
      (call: any[]) => call[0] === SUMMARY_DOC_ID,
    );
    expect(deleteCalls).toHaveLength(0);

    const clearSummaryCalls = mockCtx.db.patch.mock.calls.filter(
      (call: any[]) =>
        call[0] === CHAT_DOC_ID && call[1].latest_summary_id === undefined,
    );
    expect(clearSummaryCalls).toHaveLength(0);
  });

  it("should fully delete summary when no valid fallback exists", async () => {
    const assistantMsg = makeAssistantMessage({ _creationTime: 2000 });
    const chatDoc = makeChatDoc();
    const summaryDoc = makeSummaryDoc({
      summary_up_to_message_id: "msg-cutoff",
      previous_summaries: [
        { summary_text: "prev-0-text", summary_up_to_message_id: "msg-prev-0" },
      ],
    });

    const cutoffMsg = {
      _id: "cutoff-doc",
      id: "msg-cutoff",
      _creationTime: 3000,
    };
    const prev0CutoffMsg = {
      _id: "p0-doc",
      id: "msg-prev-0",
      _creationTime: 2500,
    };

    setupDbQueryChain({
      assistantMessage: assistantMsg,
      chatDoc,
      cutoffMessage: cutoffMsg,
      fallbackCutoffMessages: [prev0CutoffMsg],
    });
    mockCtx.db.get.mockResolvedValue(summaryDoc);

    const { deleteLastAssistantMessage } = await import("../messages");

    await deleteLastAssistantMessage.handler(mockCtx, { chatId: CHAT_ID });

    expect(mockCtx.db.patch).toHaveBeenCalledWith(
      CHAT_DOC_ID,
      expect.objectContaining({ latest_summary_id: undefined }),
    );

    expect(mockCtx.db.delete).toHaveBeenCalledWith(SUMMARY_DOC_ID);
  });

  it("should invalidate a partial-message summary when deleting its tail-start message", async () => {
    const assistantMsg = makeAssistantMessage({
      id: CUTOFF_MSG_ID,
      _creationTime: 5000,
    });
    const chatDoc = makeChatDoc();
    const summaryDoc = makeSummaryDoc({
      summary_up_to_message_id: CUTOFF_MSG_ID,
      retained_tail: makeRetainedTail({
        start_message_id: CUTOFF_MSG_ID,
        start_part_index: 2,
      }),
      previous_summaries: [],
    });
    const cutoffMsg = {
      _id: "cutoff-doc",
      id: CUTOFF_MSG_ID,
      _creationTime: 5000,
    };

    setupDbQueryChain({
      assistantMessage: assistantMsg,
      chatDoc,
      cutoffMessage: cutoffMsg,
      fallbackCutoffMessages: [],
    });
    mockCtx.db.get.mockResolvedValue(summaryDoc);

    const { deleteLastAssistantMessage } = await import("../messages");

    await deleteLastAssistantMessage.handler(mockCtx, { chatId: CHAT_ID });

    expect(mockCtx.db.patch).toHaveBeenCalledWith(
      CHAT_DOC_ID,
      expect.objectContaining({ latest_summary_id: undefined }),
    );
    expect(mockCtx.db.delete).toHaveBeenCalledWith(SUMMARY_DOC_ID);
  });

  it("should delete summary when previous_summaries is undefined (legacy docs)", async () => {
    const assistantMsg = makeAssistantMessage({ _creationTime: 2000 });
    const chatDoc = makeChatDoc();
    const summaryDoc = makeSummaryDoc({
      summary_up_to_message_id: "msg-cutoff",
      previous_summaries: undefined,
    });

    const cutoffMsg = {
      _id: "cutoff-doc",
      id: "msg-cutoff",
      _creationTime: 3000,
    };

    setupDbQueryChain({
      assistantMessage: assistantMsg,
      chatDoc,
      cutoffMessage: cutoffMsg,
      fallbackCutoffMessages: [],
    });
    mockCtx.db.get.mockResolvedValue(summaryDoc);

    const { deleteLastAssistantMessage } = await import("../messages");

    await deleteLastAssistantMessage.handler(mockCtx, { chatId: CHAT_ID });

    expect(mockCtx.db.patch).toHaveBeenCalledWith(
      CHAT_DOC_ID,
      expect.objectContaining({ latest_summary_id: undefined }),
    );

    expect(mockCtx.db.delete).toHaveBeenCalledWith(SUMMARY_DOC_ID);
  });
});

describe("regenerateWithNewContent feedback cleanup", () => {
  let mockCtx: any;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});

    mockCtx = {
      auth: {
        getUserIdentity: jest.fn<any>().mockResolvedValue({ subject: USER_ID }),
      },
      db: {
        query: jest.fn(),
        get: jest.fn<any>().mockResolvedValue(null),
        patch: jest.fn<any>().mockResolvedValue(undefined),
        delete: jest.fn<any>().mockResolvedValue(undefined),
      },
      runQuery: jest.fn<any>().mockResolvedValue(true),
      scheduler: {
        runAfter: jest.fn<any>().mockResolvedValue(undefined),
      },
      storage: {
        delete: jest.fn<any>().mockResolvedValue(undefined),
      },
    };
  });

  it("should delete feedback and replace todos for later messages removed by edit-regenerate", async () => {
    const editedUserMessage = {
      _id: "user-doc-1" as Id<"messages">,
      id: "user-msg-1",
      chat_id: CHAT_ID,
      user_id: USER_ID,
      role: "user",
      parts: [{ type: "text", text: "old prompt" }],
      content: "old prompt",
      _creationTime: 1000,
      file_ids: undefined,
    };
    const laterAssistantMessage = {
      _id: "asst-doc-1" as Id<"messages">,
      id: "asst-msg-1",
      chat_id: CHAT_ID,
      user_id: USER_ID,
      role: "assistant",
      parts: [{ type: "text", text: "old response" }],
      _creationTime: 2000,
      file_ids: undefined,
      feedback_id: "feedback-2" as Id<"feedback">,
    };
    const chatDoc = makeChatDoc({ latest_summary_id: undefined });

    let tailScanCount = 0;
    let yieldedTailRows = 0;
    const tailOrderDirections: string[] = [];
    const tailBounds: Array<[string, string, unknown]> = [];
    mockCtx.db.query.mockImplementation((table: string) => {
      if (table === "model_history") {
        return {
          withIndex: jest.fn().mockReturnValue({
            unique: jest.fn<any>().mockResolvedValue(null),
          }),
        };
      }
      if (table === "messages") {
        return {
          withIndex: jest.fn((indexName: string, builder?: (q: any) => any) => {
            if (indexName === "by_message_id") {
              return {
                first: jest.fn<any>().mockResolvedValue(editedUserMessage),
              };
            }
            if (indexName === "by_chat_id") {
              tailScanCount += 1;
              const q: any = {
                eq: (field: string, value: unknown) => {
                  tailBounds.push(["eq", field, value]);
                  return q;
                },
                gt: (field: string, value: unknown) => {
                  tailBounds.push(["gt", field, value]);
                  return q;
                },
              };
              builder?.(q);
              return {
                order: jest.fn().mockImplementation((direction: any) => {
                  tailOrderDirections.push(String(direction));
                  return {
                    async *[Symbol.asyncIterator]() {
                      yieldedTailRows += 1;
                      yield laterAssistantMessage;
                    },
                  };
                }),
              };
            }
            throw new Error(`Unexpected messages index ${indexName}`);
          }),
        };
      }

      if (table === "chats") {
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(chatDoc),
          }),
        };
      }

      throw new Error(`Unexpected table ${table}`);
    });

    const { regenerateWithNewContent } = await import("../messages");

    await regenerateWithNewContent.handler(mockCtx, {
      messageId: editedUserMessage.id,
      newContent: "new prompt",
      todos: [],
    });

    const deleteArgs = mockCtx.db.delete.mock.calls.map(
      (call: any[]) => call[0],
    );
    expect(tailScanCount).toBe(1);
    expect(tailOrderDirections).toEqual(["desc"]);
    expect(tailBounds).toEqual([
      ["eq", "chat_id", CHAT_ID],
      ["gt", "_creationTime", editedUserMessage._creationTime],
    ]);
    expect(yieldedTailRows).toBe(1);
    expect(deleteArgs).toContain("feedback-2");
    expect(deleteArgs).toContain(laterAssistantMessage._id);
    expect(deleteArgs.indexOf("feedback-2")).toBeLessThan(
      deleteArgs.indexOf(laterAssistantMessage._id),
    );
    expect(mockCtx.db.patch).toHaveBeenCalledWith(
      CHAT_DOC_ID,
      expect.objectContaining({ todos: [], update_time: expect.any(Number) }),
    );

    // The previous prompt is handed over to be kept before it is replaced.
    const { preserveBeforeOverwrite } = await import("../lib/evidenceHolds");
    expect(preserveBeforeOverwrite).toHaveBeenCalledWith(
      mockCtx.db,
      "messages",
      editedUserMessage,
      "messages:regenerateWithNewContent",
    );
    const patchOrder = mockCtx.db.patch.mock.calls.findIndex(
      (call: any[]) => call[0] === editedUserMessage._id,
    );
    expect(
      jest.mocked(preserveBeforeOverwrite).mock.invocationCallOrder[0],
    ).toBeLessThan(mockCtx.db.patch.mock.invocationCallOrder[patchOrder]);
  });

  it.each([
    "default",
    "explicit",
    "stale",
    "cleared",
    "running",
    "missing-generation",
  ])(
    "keeps goal message edits and their new attempt consistent (%s)",
    async (scenario) => {
      const { defaultGoalCriterion } =
        await import("../../lib/goals/contracts");
      const userMessage = {
        _id: "goal-message",
        id: "user-msg-1",
        chat_id: CHAT_ID,
        user_id: USER_ID,
        role: "user",
        goal: { sent: true },
        parts: [{ type: "text", text: "Old objective" }],
        _creationTime: 1000,
      };
      const oldResponse = {
        _id: "old-receipt",
        id: "answer",
        role: "assistant",
        goal: { achievedElapsedMs: 5000 },
        _creationTime: 2000,
      };
      let goal: any = {
        _id: "goal",
        chatId: CHAT_ID,
        userId: USER_ID,
        objective: "Old objective",
        criteria: [defaultGoalCriterion("Old objective")],
        state: "achieved",
        generation: 4,
        elapsedMs: 5000,
        achievedAt: 123,
        checkpoint: { outcome: "achieved" },
        judgment: { verdict: "done" },
        progress: "old progress",
        evidence: [{ toolCallId: "old-proof" }],
        sandboxPreference: "e2b",
        permissionMode: "ask_approval",
        selectedModel: "auto",
        ...(scenario === "explicit"
          ? {
              criteria: ["Retain exact output"],
              verificationCommand: "cat result",
              constraints: "Keep files",
            }
          : {}),
        ...(scenario === "cleared" ? { deletedAt: 123 } : {}),
        ...(scenario === "running" ? { activeRunId: "old-run" } : {}),
      };
      const chat = makeChatDoc({ latest_summary_id: undefined });
      mockCtx.db.replace = jest
        .fn<any>()
        .mockImplementation(async (_id: string, data: any) => {
          goal = data;
        });
      mockCtx.db.query.mockImplementation((table: string) => ({
        withIndex: (index: string) => ({
          unique: async () => (table === "agent_goals" ? goal : null),
          first: async () =>
            table === "messages" && index === "by_message_id"
              ? userMessage
              : chat,
          order: () => ({
            async *[Symbol.asyncIterator]() {
              yield oldResponse;
            },
          }),
        }),
      }));
      const { regenerateWithNewContent } = await import("../messages");
      const action = regenerateWithNewContent.handler(mockCtx, {
        messageId: "user-msg-1",
        newContent: "New objective",
        ...(scenario === "missing-generation"
          ? {}
          : { goalGeneration: scenario === "stale" ? 3 : 4 }),
      });
      if (
        ["stale", "cleared", "running", "missing-generation"].includes(scenario)
      ) {
        await expect(action).rejects.toThrow();
        expect(mockCtx.db.replace).not.toHaveBeenCalled();
        expect(mockCtx.db.patch).not.toHaveBeenCalled();
        expect(mockCtx.db.delete).not.toHaveBeenCalled();
        return;
      }
      await expect(action).resolves.toEqual({ goalGeneration: 5 });
      expect(goal).toMatchObject({
        objective: "New objective",
        state: "paused",
        generation: 5,
        elapsedMs: 0,
        runs: 0,
        progress: "",
        evidence: [],
        permissionMode: "ask_approval",
      });
      expect(goal.achievedAt).toBeUndefined();
      expect(goal.checkpoint).toBeUndefined();
      expect(goal.judgment).toBeUndefined();
      expect(goal.criteria).toEqual([
        scenario === "explicit"
          ? "Retain exact output"
          : defaultGoalCriterion("New objective"),
      ]);
      if (scenario === "explicit")
        expect(goal).toMatchObject({
          verificationCommand: "cat result",
          constraints: "Keep files",
        });
      expect(mockCtx.db.patch).toHaveBeenCalledWith(
        "goal-message",
        expect.objectContaining({ content: "New objective" }),
      );
      expect(mockCtx.db.delete).toHaveBeenCalledWith("old-receipt");
    },
  );

  it("should reject editing a user message when a newer visible user message exists", async () => {
    const editedUserMessage = {
      _id: "user-doc-1" as Id<"messages">,
      id: "user-msg-1",
      chat_id: CHAT_ID,
      user_id: USER_ID,
      role: "user",
      parts: [{ type: "text", text: "old prompt" }],
      content: "old prompt",
      _creationTime: 1000,
      file_ids: undefined,
    };
    const laterUserMessage = {
      _id: "user-doc-2" as Id<"messages">,
      id: "user-msg-2",
      chat_id: CHAT_ID,
      user_id: USER_ID,
      role: "user",
      parts: [{ type: "text", text: "newer prompt" }],
      content: "newer prompt",
      _creationTime: 3000,
      file_ids: undefined,
      is_hidden: undefined,
    };

    const intermediateAssistantMessage = {
      _id: "asst-doc-mid" as Id<"messages">,
      id: "asst-msg-mid",
      chat_id: CHAT_ID,
      user_id: USER_ID,
      role: "assistant",
      parts: [{ type: "text", text: "large intermediate response" }],
      _creationTime: 2000,
    };

    let yieldedTailRows = 0;
    const tailOrderDirections: string[] = [];
    const tailBounds: Array<[string, string, unknown]> = [];
    const collectTail = jest.fn<any>().mockResolvedValue([laterUserMessage]);
    mockCtx.db.query.mockImplementation((table: string) => {
      if (table === "model_history") {
        return {
          withIndex: jest.fn().mockReturnValue({
            unique: jest.fn<any>().mockResolvedValue(null),
          }),
        };
      }
      if (table === "chats") {
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(makeChatDoc()),
          }),
        };
      }
      if (table !== "messages") {
        throw new Error(`Unexpected table ${table}`);
      }

      return {
        withIndex: jest.fn((indexName: string, builder?: (q: any) => any) => {
          if (indexName === "by_message_id") {
            return {
              first: jest.fn<any>().mockResolvedValue(editedUserMessage),
            };
          }
          if (indexName === "by_chat_id") {
            const q: any = {
              eq: (field: string, value: unknown) => {
                tailBounds.push(["eq", field, value]);
                return q;
              },
              gt: (field: string, value: unknown) => {
                tailBounds.push(["gt", field, value]);
                return q;
              },
            };
            builder?.(q);
            return {
              order: jest.fn().mockImplementation((direction: any) => {
                tailOrderDirections.push(String(direction));
                const rows =
                  direction === "desc"
                    ? [laterUserMessage, intermediateAssistantMessage]
                    : [intermediateAssistantMessage, laterUserMessage];
                return {
                  async *[Symbol.asyncIterator]() {
                    for (const row of rows) {
                      yieldedTailRows += 1;
                      yield row;
                    }
                  },
                };
              }),
              collect: collectTail,
            };
          }
          throw new Error(`Unexpected messages index ${indexName}`);
        }),
      };
    });

    const { regenerateWithNewContent } = await import("../messages");

    await expect(
      regenerateWithNewContent.handler(mockCtx, {
        messageId: editedUserMessage.id,
        newContent: "edited prompt",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        code: "MESSAGE_NOT_EDITABLE",
      }),
    });
    expect(tailOrderDirections).toEqual(["desc"]);
    expect(tailBounds).toEqual([
      ["eq", "chat_id", CHAT_ID],
      ["gt", "_creationTime", editedUserMessage._creationTime],
    ]);
    expect(yieldedTailRows).toBe(1);
    expect(collectTail).not.toHaveBeenCalled();
    expect(mockCtx.runQuery).not.toHaveBeenCalled();
    expect(mockCtx.db.patch).not.toHaveBeenCalled();
    expect(mockCtx.db.delete).not.toHaveBeenCalled();
  });

  it("should reject editing a hidden auto-continue user message", async () => {
    const hiddenUserMessage = {
      _id: "hidden-user-doc" as Id<"messages">,
      id: "hidden-user-msg",
      chat_id: CHAT_ID,
      user_id: USER_ID,
      role: "user",
      parts: [{ type: "text", text: "Continue from where you left off." }],
      content: "Continue from where you left off.",
      _creationTime: 3000,
      file_ids: undefined,
      is_hidden: true,
    };

    const collectTail = jest.fn<any>().mockResolvedValue([]);
    mockCtx.db.query.mockImplementation((table: string) => {
      if (table === "model_history") {
        return {
          withIndex: jest.fn().mockReturnValue({
            unique: jest.fn<any>().mockResolvedValue(null),
          }),
        };
      }
      if (table === "chats") {
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(makeChatDoc()),
          }),
        };
      }
      if (table !== "messages") {
        throw new Error(`Unexpected table ${table}`);
      }

      return {
        withIndex: jest.fn((indexName: string) => {
          if (indexName === "by_message_id") {
            return {
              first: jest.fn<any>().mockResolvedValue(hiddenUserMessage),
            };
          }
          if (indexName === "by_chat_id") {
            return {
              collect: collectTail,
            };
          }
          throw new Error(`Unexpected messages index ${indexName}`);
        }),
      };
    });

    const { regenerateWithNewContent } = await import("../messages");

    await expect(
      regenerateWithNewContent.handler(mockCtx, {
        messageId: hiddenUserMessage.id,
        newContent: "edited hidden prompt",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        code: "MESSAGE_NOT_EDITABLE",
      }),
    });
    expect(collectTail).not.toHaveBeenCalled();
    expect(mockCtx.db.patch).not.toHaveBeenCalled();
    expect(mockCtx.db.delete).not.toHaveBeenCalled();
  });

  it("should clear stale summaries when the edited message is covered by the latest summary", async () => {
    const editedUserMessage = {
      _id: "user-doc-1" as Id<"messages">,
      id: "user-msg-1",
      chat_id: CHAT_ID,
      user_id: USER_ID,
      role: "user",
      parts: [{ type: "text", text: "old prompt" }],
      content: "old prompt",
      _creationTime: 1000,
      file_ids: undefined,
    };
    const laterAssistantMessage = {
      _id: "asst-doc-1" as Id<"messages">,
      id: "asst-msg-1",
      chat_id: CHAT_ID,
      user_id: USER_ID,
      role: "assistant",
      parts: [{ type: "text", text: "old response" }],
      _creationTime: 2000,
      file_ids: undefined,
      feedback_id: undefined,
    };
    const chatDoc = makeChatDoc();
    const summaryDoc = makeSummaryDoc({
      summary_up_to_message_id: editedUserMessage.id,
      previous_summaries: [],
    });

    mockCtx.db.query.mockImplementation((table: string) => {
      if (table === "model_history") {
        return {
          withIndex: jest.fn().mockReturnValue({
            unique: jest.fn<any>().mockResolvedValue(null),
          }),
        };
      }
      if (table === "messages") {
        return {
          withIndex: jest.fn((indexName: string) => {
            if (indexName === "by_message_id") {
              return {
                first: jest.fn<any>().mockResolvedValue(editedUserMessage),
              };
            }
            if (indexName === "by_chat_id") {
              return {
                order: jest.fn().mockImplementation(() => ({
                  async *[Symbol.asyncIterator]() {
                    yield laterAssistantMessage;
                  },
                })),
              };
            }
            throw new Error(`Unexpected messages index ${indexName}`);
          }),
        };
      }

      if (table === "chats") {
        return {
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(chatDoc),
          }),
        };
      }

      throw new Error(`Unexpected table ${table}`);
    });
    mockCtx.db.get.mockResolvedValue(summaryDoc);

    const { regenerateWithNewContent } = await import("../messages");

    await regenerateWithNewContent.handler(mockCtx, {
      messageId: editedUserMessage.id,
      newContent: "new prompt",
    });

    expect(mockCtx.db.patch).toHaveBeenCalledWith(
      CHAT_DOC_ID,
      expect.objectContaining({ latest_summary_id: undefined }),
    );
    expect(mockCtx.db.delete).toHaveBeenCalledWith(SUMMARY_DOC_ID);
    expect(mockCtx.db.delete).toHaveBeenCalledWith(laterAssistantMessage._id);
  });
});
