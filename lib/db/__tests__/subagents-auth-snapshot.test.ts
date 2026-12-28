import { describe, expect, it } from "@jest/globals";

jest.mock("server-only", () => ({}));

const mockQuery = jest.fn<any>();
jest.mock("../convex-client", () => ({
  getConvexClient: () => ({
    query: (...args: unknown[]) => mockQuery(...args),
  }),
}));

const { getSubagentAuthSnapshot } =
  require("../subagents") as typeof import("../subagents");

describe("getSubagentAuthSnapshot", () => {
  it("queries getAuthSnapshotForBackend directly and falls back to getForBackend on deploy skew", async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({
      status: "running",
      parent_trigger_run_id: "parent-1",
      trigger_run_id: "child-1",
    });

    const direct = await getSubagentAuthSnapshot("sa_1");
    expect(direct).toEqual({
      status: "running",
      parent_trigger_run_id: "parent-1",
      trigger_run_id: "child-1",
    });
    expect(mockQuery).toHaveBeenCalledTimes(1);

    // Simulate deploy skew where Convex does not yet expose getAuthSnapshotForBackend.
    mockQuery.mockReset();
    mockQuery
      .mockRejectedValueOnce(
        new Error(
          "Could not find public function for 'subagents:getAuthSnapshotForBackend'",
        ),
      )
      .mockResolvedValueOnce({
        subagent_id: "sa_1",
        status: "running",
        parent_trigger_run_id: "parent-1",
        trigger_run_id: "child-1",
        auto_review_conversation_context: "huge payload",
      });

    const fallback = await getSubagentAuthSnapshot("sa_1");
    expect(fallback).toEqual({
      status: "running",
      parent_trigger_run_id: "parent-1",
      trigger_run_id: "child-1",
    });
    expect(mockQuery).toHaveBeenCalledTimes(2);

    // Non-deploy-skew errors must rethrow rather than masking failures.
    mockQuery.mockReset();
    mockQuery.mockRejectedValueOnce(new Error("Convex transient error"));
    await expect(getSubagentAuthSnapshot("sa_1")).rejects.toThrow(
      "Convex transient error",
    );
  });
});
