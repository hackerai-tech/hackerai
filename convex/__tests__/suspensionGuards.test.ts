import { describe, it, expect, jest } from "@jest/globals";

jest.mock("convex/values", () => ({
  ConvexError: class ConvexError extends Error {
    data: any;
    constructor(data: any) {
      super(typeof data === "string" ? data : data.message);
      this.data = data;
      this.name = "ConvexError";
    }
  },
}));

type SuspensionRow = {
  _id: string;
  user_id: string;
  status: "active" | "resolved";
  category:
    | "early_fraud_warning"
    | "dispute_fraudulent"
    | "dispute_billing_hold"
    | "support_confirmed_fraud"
    | "security_abuse";
  source: "stripe" | "support";
  source_id: string;
  stripe_customer_id: string;
  created_at: number;
  updated_at: number;
  source_created_at?: number;
};

const makeSuspension = (
  overrides: Partial<SuspensionRow> = {},
): SuspensionRow => ({
  _id: "suspension-1",
  user_id: "user_123",
  status: "active",
  category: "dispute_fraudulent",
  source: "stripe",
  source_id: "dp_123",
  stripe_customer_id: "cus_123",
  created_at: 1_000,
  updated_at: 1_000,
  source_created_at: 1_000,
  ...overrides,
});

function makeMockCtx(rows: SuspensionRow[]) {
  const withIndex = jest.fn((_indexName: string, predicate: any) => {
    const filters: Record<string, unknown> = {};
    const q = {
      eq: jest.fn((field: string, value: unknown) => {
        filters[field] = value;
        return q;
      }),
    };
    predicate(q);

    const filteredRows = () =>
      rows.filter((row) =>
        Object.entries(filters).every(
          ([field, value]) => row[field as keyof SuspensionRow] === value,
        ),
      );

    return {
      order: jest.fn((direction: "asc" | "desc") => ({
        first: async () => {
          const sorted = [...filteredRows()].sort(
            (a, b) => (a.source_created_at ?? 0) - (b.source_created_at ?? 0),
          );
          if (direction === "desc") sorted.reverse();
          return sorted[0] ?? null;
        },
      })),
    };
  });

  return {
    ctx: {
      __withIndex: withIndex,
      db: {
        query: jest.fn(() => ({ withIndex })),
      },
    } as any,
    withIndex,
  };
}

describe("suspensionGuards", () => {
  it("allows chat history when the user has no active chat-access block", async () => {
    const { assertUserCanAccessChatHistory } =
      await import("../lib/suspensionGuards");
    const { ctx, withIndex } = makeMockCtx([
      makeSuspension({
        status: "active",
        category: "dispute_billing_hold",
        source_id: "dp_billing",
      }),
      makeSuspension({
        status: "resolved",
        category: "dispute_fraudulent",
        source_id: "dp_resolved",
      }),
    ]);

    await expect(
      assertUserCanAccessChatHistory(ctx, "user_123"),
    ).resolves.toBeUndefined();
    expect(withIndex).toHaveBeenCalledWith(
      "by_user_status_category_source_created",
      expect.any(Function),
    );
  });

  it("blocks chat history for any active fraudulent dispute", async () => {
    const { assertUserCanAccessChatHistory } =
      await import("../lib/suspensionGuards");
    const { ctx } = makeMockCtx([
      makeSuspension({
        _id: "suspension-newer",
        category: "dispute_billing_hold",
        source_id: "dp_billing_newer",
        source_created_at: 2_000,
      }),
      makeSuspension({
        _id: "suspension-fraud",
        category: "dispute_fraudulent",
        source_id: "dp_fraud",
        source_created_at: 1_000,
      }),
    ]);

    await expect(
      assertUserCanAccessChatHistory(ctx, "user_123"),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        code: "CHAT_ACCESS_SUSPENDED",
        message: expect.stringContaining("fraudulent payment dispute"),
        suspensionCategory: "dispute_fraudulent",
        suspensionSource: "stripe",
      }),
    });
  });

  it("blocks chat history for support-confirmed fraud", async () => {
    const { assertUserCanAccessChatHistory } =
      await import("../lib/suspensionGuards");
    const { ctx } = makeMockCtx([
      makeSuspension({
        category: "support_confirmed_fraud",
        source: "support",
        source_id: "support_case:intercom_456",
      }),
    ]);

    await expect(
      assertUserCanAccessChatHistory(ctx, "user_123"),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        code: "CHAT_ACCESS_SUSPENDED",
        message: expect.stringContaining("confirmed fraudulent payment"),
        suspensionCategory: "support_confirmed_fraud",
        suspensionSource: "support",
      }),
    });
  });

  it("blocks a security-banned user's history and shared chats with a clear reason", async () => {
    const { assertUserCanAccessChatHistory, isUserBlockedFromChatHistory } =
      await import("../lib/suspensionGuards");
    const { ctx } = makeMockCtx([
      makeSuspension({
        category: "security_abuse",
        source: "support",
        source_id: "abuse_case_123",
      }),
    ]);
    await expect(
      assertUserCanAccessChatHistory(ctx, "user_123"),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        code: "CHAT_ACCESS_SUSPENDED",
        message: expect.stringContaining("security misuse"),
        suspensionCategory: "security_abuse",
      }),
    });
    await expect(isUserBlockedFromChatHistory(ctx, "user_123")).resolves.toBe(
      true,
    );
    await expect(isUserBlockedFromChatHistory(ctx, "other_user")).resolves.toBe(
      false,
    );
  });

  it("reports whether public shared chat reads should be blocked", async () => {
    const { isUserBlockedFromChatHistory } =
      await import("../lib/suspensionGuards");
    const blocked = makeMockCtx([makeSuspension()]);
    const supportBlocked = makeMockCtx([
      makeSuspension({
        category: "support_confirmed_fraud",
        source: "support",
      }),
    ]);
    const allowed = makeMockCtx([
      makeSuspension({ category: "early_fraud_warning" }),
    ]);

    await expect(
      isUserBlockedFromChatHistory(blocked.ctx, "user_123"),
    ).resolves.toBe(true);
    await expect(
      isUserBlockedFromChatHistory(supportBlocked.ctx, "user_123"),
    ).resolves.toBe(true);
    await expect(
      isUserBlockedFromChatHistory(allowed.ctx, "user_123"),
    ).resolves.toBe(false);
  });

  it("uses a single index prefix probe when the user has no active suspensions", async () => {
    const { getActiveChatAccessBlockingSuspension } =
      await import("../lib/chatAccessSuspensions");
    const empty = makeMockCtx([]);
    await expect(
      getActiveChatAccessBlockingSuspension(empty.ctx, "user_123"),
    ).resolves.toBeNull();
    expect(empty.withIndex).toHaveBeenCalledTimes(1);

    const resolvedOnly = makeMockCtx([
      makeSuspension({ status: "resolved", category: "dispute_fraudulent" }),
    ]);
    await expect(
      getActiveChatAccessBlockingSuspension(resolvedOnly.ctx, "user_123"),
    ).resolves.toBeNull();
    expect(resolvedOnly.withIndex).toHaveBeenCalledTimes(1);
  });

  it("queries the three blocking categories concurrently and returns the newest blocking suspension", async () => {
    const { getActiveChatAccessBlockingSuspension } =
      await import("../lib/chatAccessSuspensions");
    const rows = [
      makeSuspension({
        _id: "s-billing",
        category: "dispute_billing_hold",
        source_created_at: 9_000,
      }),
      makeSuspension({
        _id: "s-fraud",
        category: "dispute_fraudulent",
        source_created_at: 2_000,
      }),
      makeSuspension({
        _id: "s-abuse",
        category: "security_abuse",
        source: "support",
        source_created_at: 5_000,
      }),
    ];

    let inFlight = 0;
    let maxInFlight = 0;
    let callCount = 0;
    const withIndex = jest.fn((_indexName: string, predicate: any) => {
      const filters: Record<string, unknown> = {};
      const q = {
        eq: jest.fn((field: string, value: unknown) => {
          filters[field] = value;
          return q;
        }),
      };
      predicate(q);
      const isPrefixProbe = callCount++ === 0;
      return {
        order: jest.fn((direction: "asc" | "desc") => ({
          first: async () => {
            if (!isPrefixProbe) {
              inFlight++;
              maxInFlight = Math.max(maxInFlight, inFlight);
              await new Promise((resolve) => setTimeout(resolve, 5));
              inFlight--;
            }
            const matching = rows
              .filter((row) =>
                Object.entries(filters).every(
                  ([field, value]) =>
                    row[field as keyof SuspensionRow] === value,
                ),
              )
              .sort(
                (a, b) =>
                  (a.source_created_at ?? 0) - (b.source_created_at ?? 0),
              );
            if (direction === "desc") matching.reverse();
            return matching[0] ?? null;
          },
        })),
      };
    });

    const ctx = { db: { query: jest.fn(() => ({ withIndex })) } } as any;
    const result = await getActiveChatAccessBlockingSuspension(ctx, "user_123");
    expect(result?._id).toBe("s-abuse");
    expect(withIndex).toHaveBeenCalledTimes(4);
    expect(maxInFlight).toBe(3);
  });
});
