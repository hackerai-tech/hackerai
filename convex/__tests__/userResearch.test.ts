import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { getDocumentSize, v } from "convex/values";

const mockValidateUserResearchServiceKey = jest.fn();

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config) => config),
  query: jest.fn((config) => config),
}));

jest.mock("../lib/userResearchAuth", () => ({
  validateUserResearchServiceKey: mockValidateUserResearchServiceKey,
}));

type Row = { _id: string; _creationTime?: number; [key: string]: unknown };
type FilterExpr = (row: Row) => unknown;

const compareNumbers =
  (left: FilterExpr, right: unknown, operator: "gte" | "lte"): FilterExpr =>
  (row) => {
    const value = left(row);
    if (typeof value !== "number" || typeof right !== "number") return false;
    return operator === "gte" ? value >= right : value <= right;
  };

// Minimal stand-in for Convex's FilterBuilder used by .filter(...).
const filterBuilder = {
  field:
    (name: string): FilterExpr =>
    (row) =>
      row[name],
  gte: (left: FilterExpr, right: unknown) => compareNumbers(left, right, "gte"),
  lte: (left: FilterExpr, right: unknown) => compareNumbers(left, right, "lte"),
  and:
    (...exprs: FilterExpr[]): FilterExpr =>
    (row) =>
      exprs.every((expr) => expr(row) === true),
};

const createCtx = (args: {
  messageCount: number;
  runStatus?: "queued" | "running" | "completed" | "failed";
  samplingMode?: "representative" | "pre_event";
  evidenceWindowDays?: number;
  evidenceAnchorAt?: number;
  chatUpdateTimes?: number[];
  memberUserId?: string;
}) => {
  const userId = "user-1";
  const chatId = "chat-1";
  const tables: Record<string, Row[]> = {
    research_runs: [
      {
        _id: "run-1",
        analysis_id: "analysis-1",
        status: args.runStatus ?? "running",
        ...(args.samplingMode ? { sampling_mode: args.samplingMode } : {}),
        ...(args.evidenceWindowDays
          ? { evidence_window_days: args.evidenceWindowDays }
          : {}),
      },
    ],
    research_run_members: [
      {
        _id: "member-1",
        analysis_id: "analysis-1",
        user_id: args.memberUserId ?? userId,
        pseudonym: "U01",
        ...(args.evidenceAnchorAt
          ? { evidence_anchor_at: args.evidenceAnchorAt }
          : {}),
      },
    ],
    chats: (args.chatUpdateTimes ?? [1]).map((updateTime, index) => ({
      _id: `chat-doc-${index + 1}`,
      id: index === 0 ? chatId : `chat-${index + 1}`,
      user_id: userId,
      update_time: updateTime,
    })),
    messages: Array.from({ length: args.messageCount }, (_, index) => ({
      _id: `message-${index + 1}`,
      _creationTime: index + 1,
      chat_id: chatId,
      role: index % 2 === 0 ? "user" : "assistant",
      parts: [{ type: "text", text: `message ${index + 1}` }],
    })),
  };

  const reads = {
    bytes: 0,
    messageIds: [] as string[],
    messageIndexes: [] as string[],
  };
  const recordRead = (row: Row, table: string) => {
    reads.bytes += getDocumentSize(row as never);
    if (table === "messages") reads.messageIds.push(row._id);
    if (reads.bytes > 16 * 1024 * 1024) {
      throw new Error("Too many bytes read in a single function execution");
    }
    return row;
  };
  const db = {
    query: jest.fn((table: string) => ({
      withIndex: jest.fn(
        (index: string, build: (q: Record<string, unknown>) => unknown) => {
          if (table === "messages") reads.messageIndexes.push(index);
          const filters: Array<{
            field: string;
            operator: "eq" | "gte" | "lte";
            value: unknown;
          }> = [];
          const q = {
            eq: (field: string, value: unknown) => {
              filters.push({ field, operator: "eq", value });
              return q;
            },
            gte: (field: string, value: unknown) => {
              filters.push({ field, operator: "gte", value });
              return q;
            },
            lte: (field: string, value: unknown) => {
              filters.push({ field, operator: "lte", value });
              return q;
            },
          };
          build(q);
          const rows = (tables[table] ?? []).filter((row) =>
            filters.every(({ field, operator, value }) => {
              if (operator === "eq") return row[field] === value;
              if (typeof row[field] !== "number" || typeof value !== "number") {
                return false;
              }
              return operator === "gte"
                ? row[field] >= value
                : row[field] <= value;
            }),
          );
          const ordered = (direction: "asc" | "desc") => {
            const sorted = [...rows].sort(
              (a, b) =>
                (((table === "chats" ? a.update_time : a._creationTime) as
                  number | undefined) ?? 0) -
                (((table === "chats" ? b.update_time : b._creationTime) as
                  number | undefined) ?? 0),
            );
            return direction === "desc" ? sorted.reverse() : sorted;
          };
          const makeQuery = (matches: (row: Row) => boolean) => ({
            unique: jest.fn(async () => {
              const row = rows.find(matches);
              return row ? recordRead(row, table) : null;
            }),
            take: jest.fn(async (limit: number) =>
              rows
                .filter(matches)
                .slice(0, limit)
                .map((row) => recordRead(row, table)),
            ),
            filter: jest.fn(
              (buildFilter: (q: typeof filterBuilder) => FilterExpr) => {
                const predicate = buildFilter(filterBuilder);
                return makeQuery(
                  (row) => matches(row) && predicate(row) === true,
                );
              },
            ),
            order: jest.fn((direction: "asc" | "desc") => ({
              first: jest.fn(
                async () => ordered(direction).find(matches) ?? null,
              ),
              take: jest.fn(async (limit: number) =>
                ordered(direction)
                  .filter(matches)
                  .slice(0, limit)
                  .map((row) => recordRead(row, table)),
              ),
              async *[Symbol.asyncIterator]() {
                for (const row of ordered(direction)) {
                  // Convex reads every scanned row, including ones a
                  // .filter() then discards.
                  recordRead(row, table);
                  if (matches(row)) yield row;
                }
              },
            })),
          });
          return makeQuery(() => true);
        },
      ),
    })),
  };
  return { ctx: { db }, userId, chatId, tables, reads };
};

describe("userResearch.getMessageExcerpt", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("requires an active audited run containing the user", async () => {
    const { getMessageExcerpt } = await import("../userResearch");
    const { ctx, userId, chatId } = createCtx({
      messageCount: 20,
      memberUserId: "someone-else",
    });

    await expect(
      getMessageExcerpt.handler(ctx as never, {
        serviceKey: "service-key",
        analysisId: "analysis-1",
        userId,
        chatId,
        maxMessages: 20,
      }),
    ).rejects.toThrow("User is not part of this research run");
    expect(mockValidateUserResearchServiceKey).toHaveBeenCalledWith(
      "service-key",
    );
  });

  it.each(["queued", "completed", "failed"] as const)(
    "rejects a %s research run",
    async (runStatus) => {
      const { getMessageExcerpt } = await import("../userResearch");
      const { ctx, userId, chatId } = createCtx({
        messageCount: 20,
        runStatus,
      });

      await expect(
        getMessageExcerpt.handler(ctx as never, {
          serviceKey: "service-key",
          analysisId: "analysis-1",
          userId,
          chatId,
          maxMessages: 20,
        }),
      ).rejects.toThrow("Research run is not active");
    },
  );

  it("does not mark a chat truncated at the exact message limit", async () => {
    const { getMessageExcerpt } = await import("../userResearch");
    const { ctx, userId, chatId } = createCtx({ messageCount: 20 });

    const result = await getMessageExcerpt.handler(ctx as never, {
      serviceKey: "service-key",
      analysisId: "analysis-1",
      userId,
      chatId,
      maxMessages: 20,
    });

    expect(result.messages).toHaveLength(20);
    expect(result.truncated).toBe(false);
  });

  it("marks a chat truncated when messages exist beyond both excerpts", async () => {
    const { getMessageExcerpt } = await import("../userResearch");
    const { ctx, userId, chatId } = createCtx({ messageCount: 21 });

    const result = await getMessageExcerpt.handler(ctx as never, {
      serviceKey: "service-key",
      analysisId: "analysis-1",
      userId,
      chatId,
      maxMessages: 20,
    });

    expect(result.messages).toHaveLength(20);
    expect(result.truncated).toBe(true);
  });

  it.each([
    {
      label: "a supplementary character crossing the text limit",
      parts: [{ type: "text", text: "a".repeat(7_999) + "😀tail" }],
      expected: "a".repeat(7_999),
    },
    {
      label: "a complete supplementary character at the text limit",
      parts: [{ type: "text", text: "a".repeat(7_998) + "😀tail" }],
      expected: "a".repeat(7_998) + "😀",
    },
    {
      label: "a supplementary character crossing the joined-parts limit",
      parts: [
        { type: "text", text: "a".repeat(7_998) },
        { type: "text", text: "😀tail" },
      ],
      expected: "a".repeat(7_998) + "\n",
    },
  ])(
    "returns valid Unicode for $label at both chat ends",
    async ({ parts, expected }) => {
      const { getMessageExcerpt } = await import("../userResearch");
      const { ctx, userId, chatId, tables } = createCtx({ messageCount: 21 });
      tables.messages[0].parts = parts;
      tables.messages[20].parts = parts;

      const result = await getMessageExcerpt.handler(ctx as never, {
        serviceKey: "service-key",
        analysisId: "analysis-1",
        userId,
        chatId,
        maxMessages: 20,
      });

      for (const message of [result.messages[0], result.messages.at(-1)!]) {
        // Convex's UTF-8 string contract rejects a dangling UTF-16 surrogate.
        expect(Buffer.from(message.text, "utf8").toString("utf8")).toBe(
          message.text,
        );
        expect(message.text).toBe(expected);
        expect(message.text.length).toBeLessThanOrEqual(8_000);
      }
      expect(result.truncated).toBe(true);
    },
  );

  it.each([20, 120])(
    "bounds the entire transaction for %i requested large messages",
    async (maxMessages) => {
      const { getMessageExcerpt } = await import("../userResearch");
      const { ctx, userId, chatId, tables, reads } = createCtx({
        messageCount: 140,
      });
      // Include worst-case authorization overhead, not just message reads.
      for (const table of ["research_runs", "research_run_members", "chats"]) {
        tables[table][0].padding = "x".repeat(900_000);
      }
      for (const message of tables.messages) {
        message.parts = [
          { type: "text", text: message._id },
          { type: "tool-result", output: "界".repeat(300_000) },
        ];
      }
      tables.messages[1].is_hidden = true;
      tables.messages[138].role = "system";

      const result = await getMessageExcerpt.handler(ctx as never, {
        serviceKey: "service-key",
        analysisId: "analysis-1",
        userId,
        chatId,
        maxMessages,
      });

      expect(result.truncated).toBe(true);
      expect(result.messages).toEqual([
        { role: "user", text: "message-1" },
        { role: "user", text: "message-3" },
        { role: "assistant", text: "message-4" },
        { role: "user", text: "message-137" },
        { role: "assistant", text: "message-138" },
        { role: "assistant", text: "message-140" },
      ]);
      expect(reads.bytes).toBeLessThan(11 * 1024 * 1024);
      expect(reads.messageIds).toEqual([
        "message-1",
        "message-2",
        "message-3",
        "message-4",
        "message-140",
        "message-139",
        "message-138",
        "message-137",
      ]);
    },
  );

  it("preserves the full requested sample and overlapping lookaheads for small documents", async () => {
    const { getMessageExcerpt } = await import("../userResearch");
    const { ctx, userId, chatId, reads } = createCtx({ messageCount: 120 });
    const result = await getMessageExcerpt.handler(ctx as never, {
      serviceKey: "service-key",
      analysisId: "analysis-1",
      userId,
      chatId,
      maxMessages: 120,
    });
    expect(result.messages).toHaveLength(120);
    expect(result.messages[0].text).toBe("message 1");
    expect(result.messages[119].text).toBe("message 120");
    expect(result.truncated).toBe(false);
    expect(reads.messageIds).toHaveLength(122);
  });

  it("does not refill the byte budget after filtering private-only documents", async () => {
    const { getMessageExcerpt } = await import("../userResearch");
    const { ctx, userId, chatId, tables, reads } = createCtx({
      messageCount: 140,
    });
    for (const message of tables.messages) {
      message.parts = [{ type: "reasoning", text: "x".repeat(900_000) }];
    }
    // Eligible text outside the bounded ends must not become a false
    // no_eligible_evidence skip, including on an older Trigger worker.
    tables.messages[70].parts = [{ type: "text", text: "eligible middle" }];
    await expect(
      getMessageExcerpt.handler(ctx as never, {
        serviceKey: "service-key",
        analysisId: "analysis-1",
        userId,
        chatId,
        maxMessages: 120,
      }),
    ).rejects.toThrow(
      "Research excerpt read budget exhausted before eligible text was found",
    );
    expect(reads.messageIds).toHaveLength(8);
  });

  it("uses the creation-time window and excludes messages edited after the event", async () => {
    const { getMessageExcerpt } = await import("../userResearch");
    const anchorAt = Date.UTC(2026, 7, 25);
    const day = 24 * 60 * 60 * 1_000;
    const { ctx, userId, chatId, tables, reads } = createCtx({
      messageCount: 5,
      samplingMode: "pre_event",
      evidenceWindowDays: 60,
      evidenceAnchorAt: anchorAt,
    });
    const startAt = anchorAt - 60 * day;
    // Outside creation bounds, both inclusive bounds, and a message created
    // inside the window but edited after the audited event.
    [startAt - 1, startAt, startAt + day, anchorAt, anchorAt + 1].forEach(
      (creationTime, index) => {
        tables.messages[index]._creationTime = creationTime;
        tables.messages[index].update_time = creationTime;
      },
    );
    tables.messages[2].update_time = anchorAt + 1;

    const result = await getMessageExcerpt.handler(ctx as never, {
      serviceKey: "service-key",
      analysisId: "analysis-1",
      userId,
      chatId,
      maxMessages: 20,
    });

    expect(result).toEqual({
      messages: [
        { role: "assistant", text: "message 2" },
        { role: "assistant", text: "message 4" },
      ],
      truncated: false,
    });
    expect(new Set(reads.messageIndexes)).toEqual(new Set(["by_chat_id"]));
    expect(new Set(reads.messageIds)).toEqual(
      new Set(["message-2", "message-3", "message-4"]),
    );
  });

  it("bounds reads of out-of-window pre-event messages", async () => {
    const { getMessageExcerpt } = await import("../userResearch");
    const anchorAt = Date.UTC(2026, 7, 25);
    const day = 24 * 60 * 60 * 1_000;
    const { ctx, userId, chatId, tables, reads } = createCtx({
      messageCount: 20,
      samplingMode: "pre_event",
      evidenceWindowDays: 60,
      evidenceAnchorAt: anchorAt,
    });
    for (const [index, message] of tables.messages.entries()) {
      message._creationTime = anchorAt - 30 * day + index;
      message.update_time = anchorAt - 61 * day;
      message.parts = [{ type: "reasoning", text: "x".repeat(900_000) }];
    }

    await expect(
      getMessageExcerpt.handler(ctx as never, {
        serviceKey: "service-key",
        analysisId: "analysis-1",
        userId,
        chatId,
        maxMessages: 20,
      }),
    ).rejects.toThrow(
      "Research excerpt read budget exhausted before eligible text was found",
    );
    expect(reads.messageIds).toHaveLength(8);
  });

  it.each(["foreign", "deleting"])(
    "does not read %s chat messages",
    async (state) => {
      const { getMessageExcerpt } = await import("../userResearch");
      const { ctx, userId, chatId, tables, reads } = createCtx({
        messageCount: 20,
      });
      if (state === "foreign") tables.chats[0].user_id = "someone-else";
      else tables.chats[0].deletion_started_at = 1;
      const result = await getMessageExcerpt.handler(ctx as never, {
        serviceKey: "service-key",
        analysisId: "analysis-1",
        userId,
        chatId,
        maxMessages: 20,
      });
      expect(result).toEqual({ messages: [], truncated: false });
      expect(reads.messageIds).toHaveLength(0);
    },
  );
});

describe("userResearch.listRepresentativeChats", () => {
  it("limits churn evidence to the configured pre-event window", async () => {
    const { listRepresentativeChats } = await import("../userResearch");
    const anchorAt = Date.UTC(2026, 7, 25);
    const day = 24 * 60 * 60 * 1_000;
    const { ctx, userId } = createCtx({
      messageCount: 0,
      samplingMode: "pre_event",
      evidenceWindowDays: 60,
      evidenceAnchorAt: anchorAt,
      chatUpdateTimes: [
        anchorAt - 70 * day,
        anchorAt - 40 * day,
        anchorAt - 10 * day,
        anchorAt + day,
      ],
    });

    const result = await listRepresentativeChats.handler(ctx as never, {
      serviceKey: "service-key",
      analysisId: "analysis-1",
      userId,
      maxChats: 3,
    });

    expect(result.map((chat) => chat.updatedAt)).toEqual([
      anchorAt - 40 * day,
      anchorAt - 10 * day,
    ]);
  });
});

// Direct handler calls bypass Convex argument validation. Check the actual
// model validators registered by each write during a rolling worker deploy.
it.each(["createRun", "saveUserProfile", "completeRun"] as const)(
  "%s accepts both legacy Grok and current DeepSeek research workers",
  async (name) => {
    const mutations = await import("../userResearch");
    expect(mutations[name]).toHaveProperty(
      "args.model.members",
      expect.arrayContaining([
        v.literal("x-ai/grok-4.6"),
        v.literal("deepseek/deepseek-v4.1-flash-1214"),
      ]),
    );
  },
);

describe("userResearch.createRun", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([1, 2, 3])(
    "creates an auditable run with %i users",
    async (userCount) => {
      const insert = jest.fn(async () => "document-id");
      const ctx = {
        db: {
          query: jest.fn(() => ({
            withIndex: jest.fn(() => ({
              unique: jest.fn(async () => null),
            })),
          })),
          insert,
        },
      };
      const { createRun } = await import("../userResearch");

      await createRun.handler(ctx as never, {
        serviceKey: "service-key",
        analysisId: "analysis-1",
        question: "What recurring work creates the most customer value?",
        cohortLabel: "Approved production research cohort",
        requestedBy: "pm-gateway",
        cohortSource: "posthog",
        posthogProjectId: 144137,
        cohortSelectedAt: Date.UTC(2026, 7, 25),
        selectionQueryFingerprint:
          "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        selectionLimitations: ["Historical revenue is incomplete"],
        samplingMode: "representative",
        members: Array.from({ length: userCount }, (_, i) => ({
          userId: `user-${i + 1}`,
          pseudonym: `U${String(i + 1).padStart(2, "0")}`,
        })),
        maxChatsPerUser: 12,
        model: "deepseek/deepseek-v4.1-flash-1214",
        reasoningEnabled: true,
        reasoningEffort: "low",
      });

      expect(insert).toHaveBeenCalledWith(
        "research_runs",
        expect.objectContaining({
          cohort_size: userCount,
          model: "deepseek/deepseek-v4.1-flash-1214",
          cohort_source: "posthog",
          posthog_project_id: 144137,
          reasoning_enabled: true,
          reasoning_effort: "low",
          sampling_mode: "representative",
        }),
      );
      expect(insert).toHaveBeenCalledWith(
        "research_runs",
        expect.not.objectContaining({ linear_issue_id: expect.anything() }),
      );
      expect(insert).toHaveBeenCalledTimes(userCount + 1);
    },
  );

  it("rejects pre-event runs without a per-user evidence anchor", async () => {
    const { createRun } = await import("../userResearch");

    await expect(
      createRun.handler({ db: {} } as never, {
        serviceKey: "service-key",
        analysisId: "analysis-1",
        question: "What friction appeared before these users cancelled?",
        cohortLabel: "Recent paid cancellation cohort",
        requestedBy: "pm-gateway",
        cohortSource: "posthog",
        posthogProjectId: 144137,
        cohortSelectedAt: Date.UTC(2026, 7, 25),
        selectionQueryFingerprint:
          "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        selectionLimitations: [],
        samplingMode: "pre_event",
        evidenceWindowDays: 60,
        members: [
          { userId: "user-1", pseudonym: "U01" },
          { userId: "user-2", pseudonym: "U02" },
          { userId: "user-3", pseudonym: "U03" },
        ],
        maxChatsPerUser: 12,
        model: "deepseek/deepseek-v4.1-flash-1214",
        reasoningEnabled: true,
        reasoningEffort: "low",
      }),
    ).rejects.toThrow("Every pre_event member requires");
  });

  it("persists complete comparison membership and rejects undersized groups", async () => {
    const insert = jest.fn(async () => "document-id");
    const ctx = {
      db: {
        query: jest.fn(() => ({
          withIndex: jest.fn(() => ({
            unique: jest.fn(async () => null),
          })),
        })),
        insert,
      },
    };
    const { createRun } = await import("../userResearch");
    const baseArgs = {
      serviceKey: "service-key",
      analysisId: "analysis-comparison",
      question: "How do recurring jobs and friction differ by model cohort?",
      cohortLabel: "PostHog model conversion comparison",
      requestedBy: "pm-gateway",
      cohortSource: "posthog" as const,
      posthogProjectId: 144137,
      cohortSelectedAt: Date.UTC(2026, 7, 25),
      selectionQueryFingerprint:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      selectionLimitations: [],
      samplingMode: "representative" as const,
      maxChatsPerUser: 12,
      model: "deepseek/deepseek-v4.1-flash-1214",
      reasoningEnabled: true,
      reasoningEffort: "low" as const,
    };
    const members = Array.from({ length: 6 }, (_, index) => ({
      userId: `user-${index + 1}`,
      pseudonym: `U${String(index + 1).padStart(2, "0")}`,
      comparisonGroupLabel: index < 3 ? "Model A" : "Model B",
    }));

    await createRun.handler(ctx as never, { ...baseArgs, members });

    expect(insert).toHaveBeenCalledWith(
      "research_run_members",
      expect.objectContaining({
        user_id: "user-1",
        comparison_group_label: "Model A",
      }),
    );
    await expect(
      createRun.handler({ db: {} } as never, {
        ...baseArgs,
        members: members.map((member, index) =>
          index === 2 ? { ...member, comparisonGroupLabel: "Model B" } : member,
        ),
      }),
    ).rejects.toThrow("at least three members each");
    await expect(
      createRun.handler({ db: {} } as never, {
        ...baseArgs,
        members: members.map((member) => ({
          ...member,
          comparisonGroupLabel: "   ",
        })),
      }),
    ).rejects.toThrow("must not be blank");
    await expect(
      createRun.handler({ db: {} } as never, {
        ...baseArgs,
        members: members.map((member, index) =>
          index === 0 ? { ...member, comparisonGroupLabel: "" } : member,
        ),
      }),
    ).rejects.toThrow("must not be blank");
  });
});

describe("userResearch.failRun", () => {
  it("does not overwrite a completed terminal state", async () => {
    const patch = jest.fn();
    const { ctx } = createCtx({ messageCount: 0, runStatus: "completed" });
    (ctx.db as typeof ctx.db & { patch: typeof patch }).patch = patch;
    const { failRun } = await import("../userResearch");

    await failRun.handler(ctx as never, {
      serviceKey: "service-key",
      analysisId: "analysis-1",
      error: "late worker error",
    });

    expect(patch).not.toHaveBeenCalled();
  });

  it("records failure only while a run is active", async () => {
    const patch = jest.fn();
    const { ctx } = createCtx({ messageCount: 0, runStatus: "running" });
    (ctx.db as typeof ctx.db & { patch: typeof patch }).patch = patch;
    const { failRun } = await import("../userResearch");

    await failRun.handler(ctx as never, {
      serviceKey: "service-key",
      analysisId: "analysis-1",
      error: "worker error",
    });

    expect(patch).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({
        status: "failed",
        profiles_completed: 0,
        error: "worker error",
      }),
    );
  });
});

describe("userResearch.completeRun", () => {
  it.each([0, 1, 2, 3])(
    "requires at least one profile when completing a run (%i profiles)",
    async (profileCount) => {
      const insert = jest.fn(async () => "report-1");
      const patch = jest.fn();
      const profiles = Array.from({ length: profileCount }, (_, i) => ({
        _id: `profile-${i + 1}`,
        input_tokens: 10,
        output_tokens: 5,
      }));
      const ctx = {
        db: {
          query: jest.fn((table: string) => ({
            withIndex: jest.fn(() => ({
              unique: jest.fn(async () =>
                table === "research_runs"
                  ? { _id: "run-1", status: "running" }
                  : null,
              ),
              take: jest.fn(async () => profiles),
            })),
          })),
          insert,
          patch,
        },
      };
      const { completeRun } = await import("../userResearch");
      const result = completeRun.handler(ctx as never, {
        serviceKey: "service-key",
        analysisId: "analysis-1",
        report: {
          coverage: { usersAnalyzed: profileCount, profilesFailed: 0 },
        } as never,
        model: "deepseek/deepseek-v4.1-flash-1214",
        promptVersion: "user-research-v4",
      });
      if (profileCount === 0) {
        await expect(result).rejects.toThrow("At least one user profile");
        expect(insert).not.toHaveBeenCalled();
        expect(patch).not.toHaveBeenCalled();
      } else {
        await expect(result).resolves.toBeNull();
        expect(insert).toHaveBeenCalledWith(
          "research_reports",
          expect.objectContaining({
            analysis_id: "analysis-1",
            model: "deepseek/deepseek-v4.1-flash-1214",
          }),
        );
        expect(patch).toHaveBeenCalledWith(
          "run-1",
          expect.objectContaining({
            status: "completed",
            profiles_completed: profileCount,
          }),
        );
      }
    },
  );

  it("rejects a report whose analyzed count no longer matches stored profiles", async () => {
    const insert = jest.fn();
    const patch = jest.fn();
    const ctx = {
      db: {
        query: jest.fn((table: string) => ({
          withIndex: jest.fn(() => ({
            unique: jest.fn(async () =>
              table === "research_runs"
                ? { _id: "run-1", status: "running" }
                : null,
            ),
            take: jest.fn(async () => [
              { _id: "profile-1", input_tokens: 10, output_tokens: 5 },
            ]),
          })),
        })),
        insert,
        patch,
      },
    };
    const { completeRun } = await import("../userResearch");

    await expect(
      completeRun.handler(ctx as never, {
        serviceKey: "service-key",
        analysisId: "analysis-1",
        report: {
          coverage: { usersAnalyzed: 2, profilesFailed: 0 },
        } as never,
        model: "deepseek/deepseek-v4.1-flash-1214",
        promptVersion: "user-research-v4",
      }),
    ).rejects.toThrow("Research profiles changed");
    expect(insert).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });
});
