import { reacquireFreeRunLockAfterDecision } from "../free-run-approval-lock";
import type { AgentToolApprovalRequest } from "@/types";

const request: AgentToolApprovalRequest = {
  toolCallId: "call-1",
  toolName: "run_terminal_cmd",
  operation: "terminal_execute",
  target: "rm -rf ~/project",
  hostCommandGuard: "Safety check: this command involves recursive delete.",
};
const denied = {
  approved: false as const,
  approvalId: "approval-1",
  reason: "The user denied approval for this operation.",
};
const approved = {
  approved: true as const,
  approvalId: "approval-1",
  sandboxIdentity: "connection:desktop-a" as const,
};

const setup = (lockReleased: boolean, reacquire = jest.fn(async () => {})) => {
  const stopRun = jest.fn();
  return {
    stopRun,
    reacquire,
    wrap: (decision: unknown) =>
      reacquireFreeRunLockAfterDecision(
        jest.fn(async () => decision) as never,
        { lockReleased: () => lockReleased, reacquire, stopRun },
      )!,
  };
};

describe("reacquireFreeRunLockAfterDecision", () => {
  it("takes the lock back after a denial that released it", async () => {
    const { wrap, reacquire, stopRun } = setup(true);

    await expect(wrap(denied)(request)).resolves.toEqual(denied);
    expect(reacquire).toHaveBeenCalledTimes(1);
    expect(stopRun).not.toHaveBeenCalled();
  });

  it("stops the run when the lock cannot be taken back", async () => {
    const { wrap, stopRun } = setup(
      true,
      jest.fn(async () => {
        throw new Error("another free run holds the lock");
      }),
    );

    await expect(wrap(denied)(request)).resolves.toEqual({
      approved: false,
      approvalId: "approval-1",
      reason:
        "Another free Agent run started while this one waited for approval, so this run stopped.",
    });
    expect(stopRun).toHaveBeenCalledTimes(1);
  });

  it("leaves approvals to the revalidation that already reacquires", async () => {
    const { wrap, reacquire } = setup(true);

    await expect(wrap(approved)(request)).resolves.toEqual(approved);
    expect(reacquire).not.toHaveBeenCalled();
  });

  it("does nothing when the run still holds its lock", async () => {
    const { wrap, reacquire } = setup(false);

    await expect(wrap(denied)(request)).resolves.toEqual(denied);
    expect(reacquire).not.toHaveBeenCalled();
  });

  it("keeps a missing requester missing", () => {
    expect(
      reacquireFreeRunLockAfterDecision(undefined, {
        lockReleased: () => true,
        reacquire: jest.fn(),
        stopRun: jest.fn(),
      }),
    ).toBeUndefined();
  });
});
