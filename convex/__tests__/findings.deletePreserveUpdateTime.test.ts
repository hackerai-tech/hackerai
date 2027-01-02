import { describe, expect, it, jest } from "@jest/globals";
import { listVisibleSharedMessages } from "../lib/sharedChatSnapshot";

jest.mock("../_generated/api", () => ({
  internal: {
    findingRetests: { deleteForFinding: "deleteFindingRetests" },
    findingAgentRetests: { deleteForFinding: "deleteFindingAgentRetests" },
    findingHunts: { deleteForFinding: "deleteFindingHunts" },
    findingIndependentChecks: { deleteForFinding: "deleteFindingChecks" },
    findingBountyReports: { deleteForFinding: "deleteFindingBountyReports" },
    findings: {
      backfillFindingProjects: "backfillFindingProjects",
      backfillFindingSeverityRank: "backfillFindingSeverityRank",
      syncChatFindingProject: "syncChatFindingProject",
      deleteOccurrencesForFinding: "deleteOccurrencesForFinding",
      reattachFindingChildChats: "reattachFindingChildChats",
      scrubFindingCardsFromMessage: "scrubFindingCardsFromMessage",
    },
  },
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
// Hold lookups need tables this mock DB doesn't model; evidenceHolds.test.ts covers them.
jest.mock("../lib/evidenceHolds", () => ({
  preserveHeldVersion: jest.fn(async () => false),
}));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn<any>().mockResolvedValue(undefined),
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));

describe("finding deletion preserves message update_time for shared chats", () => {
  it("removes created and updated cards while messages stay visible and ordered in a frozen shared chat", async () => {
    const {
      deleteFinding,
      deleteOccurrencesForFinding,
      scrubFindingCardsFromMessage,
    } = await import("../findings");
    const updateCard = (toolCallId: string, findingId: string) => ({
      type: "tool-update_vulnerability_report",
      toolCallId,
      state: "output-available",
      input: { finding_id: findingId, expected_updated_at: 1 },
      output: { success: true, finding_id: findingId, title: "IDOR" },
    });

    const messages = [
      {
        _id: "msg-doc-1",
        _creationTime: 1_000,
        id: "msg-1",
        chat_id: "chat-1",
        user_id: "user-1",
        role: "assistant" as const,
        update_time: 1_000,
        parts: [
          { type: "text", text: "Initial analysis before later turns." },
          {
            type: "tool-create_vulnerability_report",
            toolCallId: "tc-primary",
          },
          updateCard("tc-same-turn-update", "finding-1"),
          { type: "tool-create_vulnerability_report", toolCallId: "tc-kept" },
        ],
      },
      {
        _id: "msg-doc-2",
        _creationTime: 2_000,
        id: "msg-2",
        chat_id: "chat-1",
        user_id: "user-1",
        role: "user" as const,
        update_time: 2_000,
        parts: [{ type: "text", text: "Follow-up turn." }],
      },
      {
        _id: "msg-doc-3",
        _creationTime: 3_000,
        id: "msg-3",
        chat_id: "chat-1",
        user_id: "user-1",
        role: "assistant" as const,
        update_time: 3_000,
        parts: [
          { type: "text", text: "Retest turn." },
          { type: "tool-create_vulnerability_report", toolCallId: "tc-occ" },
        ],
      },
      {
        _id: "msg-doc-4",
        _creationTime: 3_200,
        id: "msg-4",
        chat_id: "chat-1",
        user_id: "user-1",
        role: "assistant" as const,
        update_time: 3_200,
        parts: [
          { type: "text", text: "First correction." },
          updateCard("tc-update-1", "finding-1"),
          updateCard("tc-other-update", "finding-2"),
        ],
      },
      {
        _id: "msg-doc-5",
        _creationTime: 3_400,
        id: "msg-5",
        chat_id: "chat-1",
        user_id: "user-1",
        role: "assistant" as const,
        update_time: 3_400,
        parts: [
          { type: "text", text: "Second correction." },
          updateCard("tc-update-2", "finding-1"),
        ],
      },
      {
        _id: "msg-doc-foreign",
        _creationTime: 3_500,
        id: "msg-foreign",
        chat_id: "chat-2",
        user_id: "user-2",
        role: "assistant" as const,
        update_time: 3_500,
        parts: [updateCard("tc-foreign", "finding-1")],
      },
    ];
    const findings = [
      {
        _id: "finding-doc-1",
        finding_id: "finding-1",
        user_id: "user-1",
        chat_id: "chat-1",
        message_id: "msg-1",
        tool_call_id: "tc-primary",
        correction_history: ["msg-1", "msg-4", "msg-5", "msg-foreign"].map(
          (message_id) => ({ message_id }),
        ),
        last_update: { message_id: "msg-5", tool_call_id: "tc-update-2" },
      },
    ];
    const occurrences = [
      {
        _id: "occ-doc-1",
        finding_id: "finding-1",
        user_id: "user-1",
        chat_id: "chat-1",
        message_id: "msg-3",
        tool_call_id: "tc-occ",
      },
    ];

    const byId = new Map<string, any>([
      ...messages.map((m) => [m._id, m] as const),
      ...findings.map((f) => [f._id, f] as const),
      ...occurrences.map((o) => [o._id, o] as const),
    ]);

    const buildQuery = (table: string) => {
      const source =
        table === "messages"
          ? messages
          : table === "findings"
            ? findings
            : table === "finding_occurrences"
              ? occurrences
              : [];
      let rows = [...source];
      const builder: any = {
        withIndex: (_name: string, apply?: (q: any) => any) => {
          const eq: Record<string, unknown> = {};
          const q: any = {
            eq: (field: string, value: unknown) => {
              eq[field] = value;
              return q;
            },
          };
          apply?.(q);
          rows = source.filter((r: any) =>
            Object.entries(eq).every(([k, v]) => r[k] === v),
          );
          return builder;
        },
        first: jest.fn(async () => rows[0] ?? null),
        unique: jest.fn(async () => rows[0] ?? null),
        order: jest.fn(() => builder),
        collect: jest.fn(async () => [...rows]),
        take: jest.fn(async (limit: number) => rows.slice(0, limit)),
      };
      return builder;
    };

    const ctx: any = {
      auth: {
        getUserIdentity: jest
          .fn<any>()
          .mockResolvedValue({ subject: "user-1" }),
      },
      db: {
        query: jest.fn(buildQuery),
        patch: jest.fn(async (id: string, patch: Record<string, unknown>) => {
          const doc = byId.get(id);
          if (doc) Object.assign(doc, patch);
        }),
        delete: jest.fn(async (id: string) => {
          byId.delete(id);
        }),
      },
      scheduler: {
        runAfter: jest.fn<any>().mockResolvedValue(undefined),
      },
    };

    const shareDate = 4_000;
    const scheduled: Record<string, any> = {
      deleteOccurrencesForFinding,
      scrubFindingCardsFromMessage,
    };

    await (deleteFinding as any).handler(ctx, { findingId: "finding-1" });
    for (const [, name, args] of ctx.scheduler.runAfter.mock.calls) {
      await scheduled[name]?.handler(ctx, args);
    }

    // Only the deleted finding's cards are gone, and no update_time moved.
    expect(
      messages.map((m) => [
        m.id,
        m.update_time,
        m.parts.map((p: any) => p.toolCallId ?? p.type),
      ]),
    ).toEqual([
      ["msg-1", 1_000, ["text", "tc-kept"]],
      ["msg-2", 2_000, ["text"]],
      ["msg-3", 3_000, ["text"]],
      ["msg-4", 3_200, ["text", "tc-other-update"]],
      ["msg-5", 3_400, ["text"]],
      ["msg-foreign", 3_500, ["tc-foreign"]],
    ]);

    // The frozen shared chat keeps every message in its original order.
    const visible = await listVisibleSharedMessages(ctx, {
      id: "chat-1",
      share_date: shareDate,
    } as any);
    expect(visible.map((m) => m.id)).toEqual([
      "msg-1",
      "msg-2",
      "msg-3",
      "msg-4",
      "msg-5",
    ]);
  });
});
