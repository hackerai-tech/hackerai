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
  it("queries getAuthSnapshotForBackend directly and returns null when absent", async () => {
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

    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce(null);
    await expect(getSubagentAuthSnapshot("sa_missing")).resolves.toBeNull();
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it("propagates Convex query errors without falling back to getForBackend", async () => {
    mockQuery.mockReset();
    mockQuery.mockRejectedValueOnce(new Error("Server Error"));

    await expect(getSubagentAuthSnapshot("sa_1")).rejects.toThrow(
      "Server Error",
    );
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});
