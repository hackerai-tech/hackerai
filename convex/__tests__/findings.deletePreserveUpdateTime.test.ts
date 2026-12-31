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
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn<any>().mockResolvedValue(undefined),
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));

describe("finding deletion preserves message update_time for shared chats", () => {
  it("keeps scrubbed assistant messages visible and chronologically ordered after deleteFinding and deleteOccurrencesForFinding", async () => {
    const { deleteFinding, deleteOccurrencesForFinding } =
      await import("../findings");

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
          { type: "tool-save_finding", toolCallId: "tc-primary" },
          { type: "tool-save_finding", toolCallId: "tc-kept" },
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
          { type: "tool-save_finding", toolCallId: "tc-occ" },
        ],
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

    await (deleteFinding as any).handler(ctx, { findingId: "finding-1" });
    await (deleteOccurrencesForFinding as any).handler(ctx, {
      findingId: "finding-1",
      userId: "user-1",
    });

    // Both finding cards were scrubbed without advancing message update_time.
    expect(messages[0].parts.map((p: any) => p.toolCallId ?? p.type)).toEqual([
      "text",
      "tc-kept",
    ]);
    expect(messages[0].update_time).toBe(1_000);
    expect(messages[2].parts.map((p: any) => p.toolCallId ?? p.type)).toEqual([
      "text",
    ]);
    expect(messages[2].update_time).toBe(3_000);

    // Frozen shared chat retains all 3 messages in original chronological order.
    const visible = await listVisibleSharedMessages(ctx, {
      id: "chat-1",
      share_date: shareDate,
    } as any);
    expect(visible.map((m) => m.id)).toEqual(["msg-1", "msg-2", "msg-3"]);
  });
});
