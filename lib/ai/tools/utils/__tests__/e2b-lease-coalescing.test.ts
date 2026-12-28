import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { Sandbox } from "@e2b/code-interpreter";

const mockRefreshWorkspaceLease = jest.fn(async () => undefined);
jest.mock("../cloud-workspace-guard", () => ({
  refreshE2BWorkspaceLease: (...args: unknown[]) =>
    mockRefreshWorkspaceLease(...args),
}));

const {
  refreshE2BSandboxLeaseBestEffort,
  releaseE2BSandboxIdleLeaseBestEffort,
} = require("../e2b-lease") as typeof import("../e2b-lease");

describe("e2b-lease cache refresh coalescing and fence deduplication", () => {
  beforeEach(() => {
    mockRefreshWorkspaceLease.mockClear();
  });

  it("coalesces concurrent cache-source lease refreshes into a single setTimeout RPC", async () => {
    let resolveTimeout!: () => void;
    const setTimeoutMock = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveTimeout = resolve;
        }),
    );
    const sandbox = {
      sandboxId: "sbx-coalesce-1",
      setTimeout: setTimeoutMock,
    } as unknown as Sandbox;

    const p1 = refreshE2BSandboxLeaseBestEffort(sandbox, {
      source: "default_manager_cache",
      skipWorkspaceFenceCheck: true,
    });
    const p2 = refreshE2BSandboxLeaseBestEffort(sandbox, {
      source: "default_manager_cache",
      skipWorkspaceFenceCheck: true,
    });
    const p3 = refreshE2BSandboxLeaseBestEffort(sandbox, {
      source: "hybrid_manager_cache",
      skipWorkspaceFenceCheck: true,
    });

    await Promise.resolve();
    expect(setTimeoutMock).toHaveBeenCalledTimes(1);
    expect(mockRefreshWorkspaceLease).not.toHaveBeenCalled();

    resolveTimeout();
    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([
      true,
      true,
      true,
    ]);

    // Subsequent call within the heartbeat interval hits the fresh cache without an RPC.
    await expect(
      refreshE2BSandboxLeaseBestEffort(sandbox, {
        source: "default_manager_cache",
        skipWorkspaceFenceCheck: true,
      }),
    ).resolves.toBe(true);
    expect(setTimeoutMock).toHaveBeenCalledTimes(1);

    // Releasing the idle lease clears freshness so the next cache call refreshes again.
    setTimeoutMock.mockResolvedValueOnce(undefined);
    await releaseE2BSandboxIdleLeaseBestEffort(sandbox);
    setTimeoutMock.mockResolvedValueOnce(undefined);
    await expect(
      refreshE2BSandboxLeaseBestEffort(sandbox, {
        source: "default_manager_cache",
      }),
    ).resolves.toBe(true);
    expect(mockRefreshWorkspaceLease).toHaveBeenCalledTimes(1);
    expect(setTimeoutMock).toHaveBeenCalledTimes(3);
  });
});
