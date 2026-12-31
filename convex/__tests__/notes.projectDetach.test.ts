import { beforeEach, describe, expect, it, jest } from "@jest/globals";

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
jest.mock("convex/server", () => ({
  paginationOptsValidator: "paginationOptsValidator",
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));
jest.mock("../lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn<any>().mockResolvedValue(undefined),
  isUserBlockedFromChatHistory: jest.fn<any>().mockResolvedValue(false),
}));

describe("createNoteForBackend project guard", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("omits project_id when the chat's project is being deleted or missing, and keeps it for live owned projects", async () => {
    const { createNoteForBackend } = await import("../notes");

    const runWithProject = async (
      projectDoc: Record<string, unknown> | null,
    ) => {
      const insert = jest.fn<any>().mockResolvedValue("note-doc-id");
      const ctx: any = {
        db: {
          get: jest.fn<any>().mockResolvedValue(projectDoc),
          insert,
          query: jest.fn((table: string) => ({
            withIndex: jest.fn().mockReturnValue({
              unique: jest.fn<any>().mockResolvedValue(
                table === "chats"
                  ? {
                      _id: "chat-doc-1",
                      id: "chat-1",
                      user_id: "user-1",
                      project_id: "project-1",
                    }
                  : null,
              ),
              first: jest.fn<any>().mockResolvedValue(null),
              collect: jest.fn<any>().mockResolvedValue([]),
              take: jest.fn<any>().mockResolvedValue([]),
            }),
          })),
        },
      };

      const res = await (createNoteForBackend as any).handler(ctx, {
        serviceKey: "service-key",
        userId: "user-1",
        chatId: "chat-1",
        title: "Staging finding",
        content: "Observed endpoint behavior",
        category: "findings",
      });
      expect(res.success).toBe(true);
      return insert.mock.calls[0][1] as Record<string, unknown>;
    };

    const deletingDoc = await runWithProject({
      _id: "project-1",
      user_id: "user-1",
      deletion_started_at: 12345,
    });
    expect(deletingDoc.project_id).toBeUndefined();

    const missingDoc = await runWithProject(null);
    expect(missingDoc.project_id).toBeUndefined();

    const foreignDoc = await runWithProject({
      _id: "project-1",
      user_id: "other-user",
    });
    expect(foreignDoc.project_id).toBeUndefined();

    const liveDoc = await runWithProject({
      _id: "project-1",
      user_id: "user-1",
    });
    expect(liveDoc.project_id).toBe("project-1");
  });
});
