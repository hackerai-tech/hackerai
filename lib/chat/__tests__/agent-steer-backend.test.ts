import { beforeEach, describe, expect, it } from "@jest/globals";
import { api } from "@/convex/_generated/api";

const mockQuery = jest.fn<any, any>();
const mockMutation = jest.fn<any, any>();

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: jest.fn(() => ({
    query: (...args: unknown[]) => mockQuery(...args),
    mutation: (...args: unknown[]) => mockMutation(...args),
  })),
}));

const { createRunSteerInbox } =
  require("../agent-steer-backend") as typeof import("../agent-steer-backend");

describe("createRunSteerInbox", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "test-service-key";
  });

  it("uses read-only peekPendingForBackend and skips claimForBackend mutation when empty or already claimed", async () => {
    mockQuery.mockResolvedValueOnce({ steers: [], needsClaim: false });
    mockQuery.mockResolvedValueOnce({
      steers: [{ id: "steer-1", text: "focus on auth", createdAt: 100 }],
      needsClaim: false,
    });

    const inbox = createRunSteerInbox({
      userId: "user-1",
      chatId: "chat-1",
      runId: "run-1",
    });

    await expect(inbox.claim()).resolves.toEqual([]);
    await expect(inbox.claim()).resolves.toEqual([
      { id: "steer-1", text: "focus on auth", createdAt: 100 },
    ]);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(mockQuery).toHaveBeenCalledWith(
      api.agentSteers.peekPendingForBackend,
      {
        serviceKey: "test-service-key",
        userId: "user-1",
        chatId: "chat-1",
        runId: "run-1",
      },
    );
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it("invokes claimForBackend mutation only when peek reports unclaimed steers", async () => {
    mockQuery.mockResolvedValueOnce({
      steers: [{ id: "steer-1", text: "check SSRF", createdAt: 100 }],
      needsClaim: true,
    });
    mockMutation.mockResolvedValueOnce([
      { id: "steer-1", text: "check SSRF", createdAt: 100 },
    ]);

    const inbox = createRunSteerInbox({
      userId: "user-1",
      chatId: "chat-1",
      runId: "run-1",
    });

    await expect(inbox.claim()).resolves.toEqual([
      { id: "steer-1", text: "check SSRF", createdAt: 100 },
    ]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockMutation).toHaveBeenCalledTimes(1);
    expect(mockMutation).toHaveBeenCalledWith(api.agentSteers.claimForBackend, {
      serviceKey: "test-service-key",
      userId: "user-1",
      chatId: "chat-1",
      runId: "run-1",
    });

    // If a steer settles between peek and claim, return the mutation result, not peek.steers.
    mockQuery.mockResolvedValueOnce({
      steers: [{ id: "steer-2", text: "already settled", createdAt: 200 }],
      needsClaim: true,
    });
    mockMutation.mockResolvedValueOnce([]);
    await expect(inbox.claim()).resolves.toEqual([]);
    expect(mockMutation).toHaveBeenCalledTimes(2);
  });

  it("falls back to claimForBackend on Convex deploy skew and sticks to fallback for the run", async () => {
    mockQuery.mockRejectedValueOnce(
      new Error(
        "Could not find public function for 'agentSteers:peekPendingForBackend'.",
      ),
    );
    mockMutation.mockResolvedValue([]);

    const inbox = createRunSteerInbox({
      userId: "user-1",
      chatId: "chat-1",
      runId: "run-1",
    });

    await expect(inbox.claim()).resolves.toEqual([]);
    await expect(inbox.claim()).resolves.toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockMutation).toHaveBeenCalledTimes(2);
  });

  it("falls through to claimForBackend on redacted Production Server Error without losing steers", async () => {
    mockQuery.mockRejectedValueOnce(
      new Error("[Request ID: 0123456789abcdef] Server Error"),
    );
    mockMutation.mockResolvedValueOnce([
      { id: "steer-redacted", text: "still delivered", createdAt: 300 },
    ]);

    const inbox = createRunSteerInbox({
      userId: "user-1",
      chatId: "chat-1",
      runId: "run-1",
    });

    await expect(inbox.claim()).resolves.toEqual([
      { id: "steer-redacted", text: "still delivered", createdAt: 300 },
    ]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockMutation).toHaveBeenCalledTimes(1);

    // Non-unredacted errors retry peek on the next step once Convex recovers.
    mockQuery.mockResolvedValueOnce({ steers: [], needsClaim: false });
    await expect(inbox.claim()).resolves.toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(mockMutation).toHaveBeenCalledTimes(1);
  });
});
