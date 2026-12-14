import { after } from "next/server";
import { phLogger } from "@/lib/posthog/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { terminateCloudSandboxesForUser } from "@/lib/ai/tools/utils/cloud-sandbox";
import { getActiveTriggerRunsForUser } from "@/lib/db/actions";
import { cancelSubagentsForUserDeletion } from "@/lib/db/subagents";
import { closeAndCancelAgentResources } from "@/lib/api/agent-deletion-cleanup";
import {
  assertNoCloudResumeFailureHold,
  CloudWorkspaceUnavailableError,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";
import {
  claimEvidenceDeletion,
  getEvidenceHoldRefusal,
} from "@/lib/evidence-holds";
import { ChatSDKError } from "@/lib/errors";
import { ConvexError } from "convex/values";
import { POST } from "../route";

jest.mock("next/server", () => ({ after: jest.fn() }));
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: jest.fn(),
}));
jest.mock("@/lib/ai/tools/utils/cloud-sandbox", () => ({
  terminateCloudSandboxesForUser: jest.fn(),
}));
jest.mock("@/lib/ai/tools/utils/cloud-workspace-guard", () => ({
  ...jest.requireActual("@/lib/ai/tools/utils/cloud-workspace-guard"),
  assertNoCloudResumeFailureHold: jest.fn(),
}));
jest.mock("@/lib/db/actions", () => ({
  getActiveTriggerRunsForUser: jest.fn(),
}));
jest.mock("@/lib/db/subagents", () => ({
  cancelSubagentsForUserDeletion: jest.fn(),
}));
jest.mock("@/lib/api/agent-deletion-cleanup", () => ({
  closeAndCancelAgentResources: jest.fn(),
}));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanAccessChatHistory: jest.fn(),
}));
const mockReleaseDeletionClaim = jest.fn();
const heldResponse = { status: 403 } as Response;
jest.mock("@/lib/evidence-holds", () => ({
  getEvidenceHoldRefusal: jest.fn().mockResolvedValue(null),
  claimEvidenceDeletion: jest.fn(),
  evidenceHoldResponse: jest.fn(() => heldResponse),
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: { flush: jest.fn().mockResolvedValue(undefined) },
}));

const mockGetUserIDAndPro = getUserIDAndPro as jest.MockedFunction<
  typeof getUserIDAndPro
>;
const mockTerminateCloudSandboxesForUser =
  terminateCloudSandboxesForUser as jest.MockedFunction<
    typeof terminateCloudSandboxesForUser
  >;
const mockGetActiveTriggerRunsForUser =
  getActiveTriggerRunsForUser as jest.MockedFunction<
    typeof getActiveTriggerRunsForUser
  >;
const mockCancelSubagentsForUserDeletion =
  cancelSubagentsForUserDeletion as jest.MockedFunction<
    typeof cancelSubagentsForUserDeletion
  >;
const mockAssertNoCloudResumeFailureHold = jest.mocked(
  assertNoCloudResumeFailureHold,
);
const recoveryHoldBody = {
  code: "workspace_recovery_hold",
  error:
    "To protect files in a Cloud workspace that may need recovery, sandbox deletion is blocked. Please contact HackerAI Support for help.",
};
const mockCloseAndCancelAgentResources =
  closeAndCancelAgentResources as jest.MockedFunction<
    typeof closeAndCancelAgentResources
  >;

describe("POST /api/delete-sandboxes", () => {
  let debugSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let infoSpy: jest.SpyInstance;

  beforeAll(() => {
    global.Response = class TestResponse {
      status: number;
      private body: string | null;

      constructor(body: string | null, init?: ResponseInit) {
        this.body = body;
        this.status = init?.status ?? 200;
      }

      async json() {
        return JSON.parse(this.body ?? "");
      }

      async text() {
        return this.body ?? "";
      }
    } as unknown as typeof Response;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    debugSpy = jest.spyOn(console, "debug").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    mockGetUserIDAndPro.mockResolvedValue({
      userId: "user_123",
      subscription: "pro",
    } as never);
    mockGetActiveTriggerRunsForUser.mockResolvedValue({
      runs: [
        {
          chatId: "chat_123",
          triggerRunId: "run_parent",
          approvalSessionId: "approval_123",
        },
      ],
      hasMore: false,
    });
    mockCancelSubagentsForUserDeletion.mockResolvedValue({
      triggerRunIds: ["run_child"],
      hasMore: false,
    });
    mockCloseAndCancelAgentResources.mockResolvedValue({
      canceledTriggerRuns: 2,
      closedApprovalSessions: 1,
    });
    mockReleaseDeletionClaim.mockResolvedValue(undefined);
    jest
      .mocked(claimEvidenceDeletion)
      .mockResolvedValue({ release: mockReleaseDeletionClaim });
  });

  afterEach(() => {
    debugSpy.mockRestore();
    errorSpy.mockRestore();
    infoSpy.mockRestore();
  });

  it.each([false, true])(
    "flushes buffered diagnostics after the response when cleanup fails=%s",
    async (fails) => {
      if (fails)
        mockTerminateCloudSandboxesForUser.mockRejectedValueOnce(
          new Error("cleanup failed"),
        );
      const response = await POST({} as any);
      expect(response.status).toBe(fails ? 500 : 204);
      expect(after).toHaveBeenCalledTimes(1);
      expect(phLogger.flush).not.toHaveBeenCalled();
      const task = jest.mocked(after).mock.calls[0][0] as () => Promise<void>;
      let finishFlush!: () => void;
      const flush = new Promise<void>((resolve) => {
        finishFlush = resolve;
      });
      jest.mocked(phLogger.flush).mockReturnValueOnce(flush);
      expect(task()).toBe(flush);
      expect(phLogger.flush).toHaveBeenCalledTimes(1);
      finishFlush();
      await flush;
    },
  );

  it("refuses a banned account before stopping any run", async () => {
    const banned = new ChatSDKError("forbidden:chat", "Account suspended");
    const refusal = { status: 403 } as Response;
    jest.spyOn(banned, "toResponse").mockReturnValue(refusal);
    jest.mocked(assertUserCanAccessChatHistory).mockRejectedValueOnce(banned);

    await expect(POST({} as any)).resolves.toBe(refusal);
    expect(assertUserCanAccessChatHistory).toHaveBeenCalledWith("user_123");
    expect(mockGetActiveTriggerRunsForUser).not.toHaveBeenCalled();
    expect(mockCancelSubagentsForUserDeletion).not.toHaveBeenCalled();
    expect(mockTerminateCloudSandboxesForUser).not.toHaveBeenCalled();
  });

  it("refuses a held account before stopping any run", async () => {
    const refusal = { status: 403 } as Response;
    jest.mocked(getEvidenceHoldRefusal).mockResolvedValueOnce(refusal);

    await expect(POST({} as any)).resolves.toBe(refusal);
    expect(getEvidenceHoldRefusal).toHaveBeenCalledWith("user_123");
    expect(mockGetActiveTriggerRunsForUser).not.toHaveBeenCalled();
    expect(mockCancelSubagentsForUserDeletion).not.toHaveBeenCalled();
    expect(mockTerminateCloudSandboxesForUser).not.toHaveBeenCalled();
  });

  it("refuses a hold placed after the early check before destroying the workspace", async () => {
    jest
      .mocked(claimEvidenceDeletion)
      .mockRejectedValueOnce(
        new ConvexError({ code: "EVIDENCE_HOLD", message: "held" }),
      );

    await expect(POST({} as any)).resolves.toBe(heldResponse);
    expect(claimEvidenceDeletion).toHaveBeenCalledWith("user_123");
    expect(mockTerminateCloudSandboxesForUser).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "claims the account only while the workspace is destroyed (fails=%s)",
    async (fails) => {
      const started = Promise.withResolvers<void>();
      const deletion =
        Promise.withResolvers<
          Awaited<ReturnType<typeof terminateCloudSandboxesForUser>>
        >();
      mockTerminateCloudSandboxesForUser.mockImplementationOnce(() => {
        started.resolve();
        return deletion.promise;
      });
      const pending = POST({} as any);
      await started.promise;
      expect(mockReleaseDeletionClaim).not.toHaveBeenCalled();
      if (fails) deletion.reject(new Error("cleanup failed"));
      else deletion.resolve({ total: 1, killed: 1, alreadyGone: 0 });
      const response = await pending;

      expect(response.status).toBe(fails ? 500 : 204);
      const claimed = jest.mocked(claimEvidenceDeletion).mock
        .invocationCallOrder[0];
      const terminated =
        mockTerminateCloudSandboxesForUser.mock.invocationCallOrder[0];
      expect(claimed).toBeLessThan(terminated);
      expect(mockReleaseDeletionClaim).toHaveBeenCalledTimes(1);
    },
  );

  it("returns no operational details after successful deletion", async () => {
    mockTerminateCloudSandboxesForUser.mockResolvedValue({
      total: 2,
      killed: 1,
      alreadyGone: 1,
    });

    const response = await POST({} as any);
    expect(response.status).toBe(204);
    await expect(response.text()).resolves.toBe("");
    expect(mockGetActiveTriggerRunsForUser).toHaveBeenCalledWith({
      userId: "user_123",
    });
    expect(mockCancelSubagentsForUserDeletion).toHaveBeenCalledWith(
      "user_123",
      "terminal-sandbox-deleted",
    );
    expect(mockCloseAndCancelAgentResources).toHaveBeenCalledWith(
      [
        {
          chatId: "chat_123",
          triggerRunId: "run_parent",
          approvalSessionId: "approval_123",
        },
        { chatId: "subagent", triggerRunId: "run_child" },
      ],
      "terminal-sandbox-deleted",
    );
    expect(mockTerminateCloudSandboxesForUser).toHaveBeenCalledWith("user_123");
    expect(mockAssertNoCloudResumeFailureHold).toHaveBeenCalledWith("user_123");
    expect(
      mockAssertNoCloudResumeFailureHold.mock.invocationCallOrder[0],
    ).toBeLessThan(mockGetActiveTriggerRunsForUser.mock.invocationCallOrder[0]);
    expect(
      mockCloseAndCancelAgentResources.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mockTerminateCloudSandboxesForUser.mock.invocationCallOrder[0],
    );
  });

  it("returns a recovery-hold 409 before stopping Agent or validation runs", async () => {
    mockAssertNoCloudResumeFailureHold.mockRejectedValueOnce(
      new CloudWorkspaceUnavailableError("resume_failure_hold"),
    );

    const response = await POST({} as any);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(recoveryHoldBody);
    expect(mockGetActiveTriggerRunsForUser).not.toHaveBeenCalled();
    expect(mockCancelSubagentsForUserDeletion).not.toHaveBeenCalled();
    expect(mockCloseAndCancelAgentResources).not.toHaveBeenCalled();
    expect(mockTerminateCloudSandboxesForUser).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it.each(["resume_failure_hold", "recovery_pending"] as const)(
    "returns the recovery 409 when the cleanup claim refuses deletion (%s)",
    async (reason) => {
      mockTerminateCloudSandboxesForUser.mockRejectedValueOnce(
        new CloudWorkspaceUnavailableError(reason),
      );

      const response = await POST({} as any);

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual(recoveryHoldBody);
      expect(errorSpy).not.toHaveBeenCalled();
    },
  );

  it.each(["store_error", "claim_conflict"] as const)(
    "keeps other unavailable-workspace reasons (%s) as generic failures",
    async (reason) => {
      mockTerminateCloudSandboxesForUser.mockRejectedValueOnce(
        new CloudWorkspaceUnavailableError(reason),
      );

      const response = await POST({} as any);

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({
        error: "Failed to delete sandboxes",
      });
    },
  );

  it("does not stop runs when the recovery-hold preflight cannot read the store", async () => {
    mockAssertNoCloudResumeFailureHold.mockRejectedValueOnce(
      new CloudWorkspaceUnavailableError("store_error"),
    );

    const response = await POST({} as any);

    expect(response.status).toBe(500);
    expect(mockGetActiveTriggerRunsForUser).not.toHaveBeenCalled();
    expect(mockTerminateCloudSandboxesForUser).not.toHaveBeenCalled();
  });

  it("stops before termination when active Agent cleanup is not bounded", async () => {
    mockGetActiveTriggerRunsForUser.mockResolvedValueOnce({
      runs: [],
      hasMore: true,
    });

    const response = await POST({} as any);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error:
        "Too many active Agent runs to stop safely. Please retry deletion.",
    });
    expect(mockCancelSubagentsForUserDeletion).not.toHaveBeenCalled();
    expect(mockTerminateCloudSandboxesForUser).not.toHaveBeenCalled();
  });

  it("stops before termination when validation cleanup is not bounded", async () => {
    mockCancelSubagentsForUserDeletion.mockResolvedValueOnce({
      triggerRunIds: [],
      hasMore: true,
    });

    const response = await POST({} as any);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error:
        "Too many active validation runs to stop safely. Please retry deletion.",
    });
    expect(mockCloseAndCancelAgentResources).not.toHaveBeenCalled();
    expect(mockTerminateCloudSandboxesForUser).not.toHaveBeenCalled();
  });

  describe("reset conflict diagnostics", () => {
    const agentCapBody = {
      error:
        "Too many active Agent runs to stop safely. Please retry deletion.",
    };
    const validationCapBody = {
      error:
        "Too many active validation runs to stop safely. Please retry deletion.",
    };
    // Each existing 409 source branch, with the fixed reason it should report.
    const conflictCases = [
      {
        branch: "Agent run cap",
        reason: "active_agent_runs_cap",
        body: agentCapBody,
        arrange: () =>
          mockGetActiveTriggerRunsForUser.mockResolvedValueOnce({
            runs: [],
            hasMore: true,
          }),
      },
      {
        branch: "validation run cap",
        reason: "active_subagent_runs_cap",
        body: validationCapBody,
        arrange: () =>
          mockCancelSubagentsForUserDeletion.mockResolvedValueOnce({
            triggerRunIds: ["run_child_secret"],
            hasMore: true,
          }),
      },
      {
        branch: "preflight recovery hold",
        reason: "resume_failure_hold",
        body: recoveryHoldBody,
        arrange: () =>
          mockAssertNoCloudResumeFailureHold.mockRejectedValueOnce(
            new CloudWorkspaceUnavailableError("resume_failure_hold"),
          ),
      },
      {
        branch: "cleanup claim recovery hold",
        reason: "resume_failure_hold",
        body: recoveryHoldBody,
        arrange: () =>
          mockTerminateCloudSandboxesForUser.mockRejectedValueOnce(
            new CloudWorkspaceUnavailableError("resume_failure_hold"),
          ),
      },
      {
        branch: "cleanup claim recovery pending",
        reason: "recovery_pending",
        body: recoveryHoldBody,
        arrange: () =>
          mockTerminateCloudSandboxesForUser.mockRejectedValueOnce(
            new CloudWorkspaceUnavailableError("recovery_pending"),
          ),
      },
    ] as const;

    it.each(conflictCases)(
      "logs one fixed-field event for the $branch 409",
      async ({ reason, body, arrange }) => {
        arrange();

        const response = await POST({} as any);

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toEqual(body);
        expect(infoSpy).toHaveBeenCalledTimes(1);
        // A single serialized argument with exactly these keys cannot carry the
        // user ID, run IDs, provider errors, or request data.
        expect(infoSpy.mock.calls[0]).toHaveLength(1);
        expect(JSON.parse(infoSpy.mock.calls[0][0])).toEqual({
          event: "cloud_workspace_reset_conflict",
          version: 1,
          reason,
        });
        expect(infoSpy.mock.calls[0][0]).not.toMatch(
          /user_|run_|chat_|approval_/,
        );
      },
    );

    it.each(conflictCases)(
      "returns the unchanged $branch 409 when logging throws",
      async ({ body, arrange }) => {
        arrange();
        infoSpy.mockImplementation(() => {
          throw new Error("log sink unavailable");
        });

        const response = await POST({} as any);

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toEqual(body);
        expect(infoSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).not.toHaveBeenCalled();
      },
    );

    it.each([
      { outcome: "successful deletion", status: 204, arrange: () => {} },
      {
        outcome: "unauthenticated request",
        status: 401,
        arrange: () =>
          mockGetUserIDAndPro.mockResolvedValueOnce({
            userId: null,
            subscription: "free",
          } as never),
      },
      {
        outcome: "free user",
        status: 403,
        arrange: () =>
          mockGetUserIDAndPro.mockResolvedValueOnce({
            userId: "user_free",
            subscription: "free",
          } as never),
      },
      {
        outcome: "claim conflict",
        status: 500,
        arrange: () =>
          mockTerminateCloudSandboxesForUser.mockRejectedValueOnce(
            new CloudWorkspaceUnavailableError("claim_conflict"),
          ),
      },
      {
        outcome: "preflight store error",
        status: 500,
        arrange: () =>
          mockAssertNoCloudResumeFailureHold.mockRejectedValueOnce(
            new CloudWorkspaceUnavailableError("store_error"),
          ),
      },
    ])(
      "does not log a reset conflict for $outcome ($status)",
      async ({ status, arrange }) => {
        arrange();

        const response = await POST({} as any);

        expect(response.status).toBe(status);
        expect(infoSpy).not.toHaveBeenCalled();
      },
    );
  });

  it("does not query or terminate sandboxes for free users", async () => {
    mockGetUserIDAndPro.mockResolvedValueOnce({
      userId: "user_free",
      subscription: "free",
    } as never);

    const response = await POST({} as any);

    expect(response.status).toBe(403);
    expect(mockGetActiveTriggerRunsForUser).not.toHaveBeenCalled();
    expect(mockTerminateCloudSandboxesForUser).not.toHaveBeenCalled();
  });

  it("still fails on unexpected kill errors", async () => {
    mockTerminateCloudSandboxesForUser.mockRejectedValueOnce(
      new Error("permission denied"),
    );

    const response = await POST({} as any);
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body).toEqual({ error: "Failed to delete sandboxes" });
    expect(errorSpy).toHaveBeenCalledWith(
      "Error deleting sandboxes:",
      expect.any(Error),
    );
  });

  it("does not count transport-closure failures as deleted sandboxes", async () => {
    mockTerminateCloudSandboxesForUser.mockRejectedValueOnce(
      new Error("kill transport channel already closed"),
    );

    const response = await POST({} as any);
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body).toEqual({ error: "Failed to delete sandboxes" });
    expect(errorSpy).toHaveBeenCalledWith(
      "Error deleting sandboxes:",
      expect.any(Error),
    );
  });
});
