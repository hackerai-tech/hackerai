jest.mock("@/lib/goals/analytics", () => ({
  captureGoalLifecycle: jest.fn().mockResolvedValue(undefined),
}));
import { captureGoalLifecycle } from "@/lib/goals/analytics";
jest.mock("@trigger.dev/sdk", () => ({
  task: (config: unknown) => config,
  tasks: { trigger: jest.fn() },
  sessions: { start: jest.fn() },
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ mutation: mockMutation }),
  setConvexUrl: jest.fn(),
}));
jest.mock("@/lib/goals/server", () => ({
  getGoal: (...args: unknown[]) => mockGetGoal(...args),
  goalServiceKey: () => "synthetic",
  assertGoalExecutionAllowed: (...args: unknown[]) => mockAllowed(...args),
}));
const mockIsTaskNetworkStoreConfigured = jest.fn(() => false);
const mockResolveServerRunTaskNetworkPayload = jest.fn(async () => null);
jest.mock("@/lib/cloud-network/task-store", () => ({
  isTaskNetworkStoreConfigured: () => mockIsTaskNetworkStoreConfigured(),
}));
jest.mock("@/lib/cloud-network/task-inheritance", () => ({
  resolveServerRunTaskNetworkPayload: (args: unknown) =>
    mockResolveServerRunTaskNetworkPayload(args),
}));
import { sessions, tasks } from "@trigger.dev/sdk";
import {
  agentGoalDispatch,
  scheduleGoalContinuation,
} from "../agent-goal-dispatch";
import type { AgentLongPayload } from "../agent-long";
const mockMutation = jest.fn(),
  mockGetGoal = jest.fn(),
  mockAllowed = jest.fn();
const payload = {
  chatId: "chat",
  userId: "owner",
  subscription: "pro",
  convexUrl: "https://example.convex.cloud",
  goalGeneration: 2,
  goalWorkerVersion: "version1",
  approvalProtocolVersion: 2,
  // Cloud Full access dispatches through tasks.trigger; connected machines
  // open an approval session (see the host command guard test below).
  sandboxPreference: "e2b",
  selectedModel: "auto",
  agentPermissionMode: "full_access",
  messages: [],
  triggerRegion: "us-west-1",
} as unknown as AgentLongPayload;
const run = (p = payload) =>
  (
    agentGoalDispatch as unknown as {
      run: (p: AgentLongPayload, o: unknown) => Promise<unknown>;
    }
  ).run(p, {
    ctx: { run: { id: "dispatcher" }, deployment: { version: "version2" } },
  });
describe("bounded goal continuation dispatch", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsTaskNetworkStoreConfigured.mockReturnValue(false);
    mockResolveServerRunTaskNetworkPayload.mockResolvedValue(null);
    mockMutation.mockResolvedValue(true);
    mockAllowed.mockResolvedValue(undefined);
    mockGetGoal.mockResolvedValue({
      _id: "goal",
      state: "queued",
      generation: 2,
    });
    (tasks.trigger as jest.Mock).mockResolvedValue({ id: "worker" });
    (sessions.start as jest.Mock).mockResolvedValue({ runId: "worker" });
  });
  it("does no work for a stale or duplicate dispatch", async () => {
    mockMutation.mockResolvedValue(false);
    await run();
    expect(mockAllowed).not.toHaveBeenCalled();
    expect(captureGoalLifecycle).not.toHaveBeenCalled();
    expect(tasks.trigger).not.toHaveBeenCalled();
    mockMutation.mockResolvedValue(true);
    mockGetGoal.mockResolvedValue({
      _id: "goal",
      state: "queued",
      generation: 3,
    });
    await expect(run()).resolves.toBeUndefined();
    expect(captureGoalLifecycle).not.toHaveBeenCalled();
    expect(tasks.trigger).not.toHaveBeenCalled();
    expect(mockMutation).toHaveBeenCalledTimes(2);
  });
  it("preserves sandbox, permissions, worker version, and idempotency", async () => {
    await expect(run()).resolves.toEqual({ runId: "worker" });
    expect(captureGoalLifecycle).toHaveBeenCalledTimes(1);
    expect(captureGoalLifecycle).toHaveBeenCalledWith(
      "dispatch_started",
      expect.objectContaining({
        runId: "worker",
        goalGeneration: 2,
        automatic: true,
      }),
      expect.objectContaining({ _id: "goal" }),
    );
    expect(tasks.trigger).toHaveBeenCalledWith(
      "agent-long",
      expect.objectContaining({
        sandboxPreference: "e2b",
        agentPermissionMode: "full_access",
        approvalSessionId: undefined,
        goalGeneration: 2,
        isAutomaticContinuation: true,
        isNewChat: false,
      }),
      expect.objectContaining({
        version: "version1",
        idempotencyKey: "goal:goal:2",
        metadata: expect.objectContaining({ chatId: "chat", userId: "owner" }),
      }),
    );
  });
  it("does not inherit a user resume", async () => {
    await run({
      ...payload,
      resumeFromFinishReason: "local-connection-lost",
    } as AgentLongPayload);
    const successor = (tasks.trigger as jest.Mock).mock.calls[0][1];
    expect(successor.isAutomaticContinuation).toBe(true);
    expect(successor.resumeFromFinishReason).toBeUndefined();
  });
  it.each([
    ["desktop", "sessions.start"],
    ["e2b", "tasks.trigger"],
  ])(
    "keeps a %s Goal in its run's region through %s",
    async (sandboxPreference) => {
      const regions = {
        triggerRegion: "us-east-1",
        requestRegion: "us-west-2",
      } as const;
      await run({ ...payload, sandboxPreference, ...regions });
      const config = (sessions.start as jest.Mock).mock.calls[0]?.[0]
        .triggerConfig;
      const [, taskPayload, taskOptions] =
        (tasks.trigger as jest.Mock).mock.calls[0] ?? [];
      expect(config?.basePayload ?? taskPayload).toMatchObject(regions);
      expect((config ?? taskOptions).region).toBe("us-east-1");
    },
  );
  it.each(["desktop", "remote-connection-1", "desktop-environment:computer-1"])(
    "opens an approval session for a full_access Goal on %s so the host command guard can ask",
    async (sandboxPreference) => {
      await expect(
        run({ ...payload, sandboxPreference } as AgentLongPayload),
      ).resolves.toEqual({ runId: "worker" });
      expect(tasks.trigger).not.toHaveBeenCalled();
      expect(sessions.start).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "agent-long-approval.v2",
          externalId: "goal:goal:2",
          tags: expect.arrayContaining(["permission_full_access"]),
          triggerConfig: expect.objectContaining({
            basePayload: expect.objectContaining({
              approvalSessionId: "goal:goal:2",
              agentPermissionMode: "full_access",
              sandboxPreference,
            }),
          }),
        }),
      );
    },
  );

  it.each([["e2b"], [undefined]])(
    "starts a full_access Goal with sandbox preference %s without an approval session",
    async (sandboxPreference) => {
      await run({ ...payload, sandboxPreference } as AgentLongPayload);
      expect(sessions.start).not.toHaveBeenCalled();
      expect(
        (tasks.trigger as jest.Mock).mock.calls[0][1].approvalSessionId,
      ).toBeUndefined();
    },
  );

  it("reopens the existing approval protocol instead of bypassing approvals", async () => {
    await expect(
      run({ ...payload, agentPermissionMode: "ask_approval" }),
    ).resolves.toEqual({ runId: "worker" });
    expect(tasks.trigger).not.toHaveBeenCalled();
    expect(captureGoalLifecycle).toHaveBeenCalledTimes(1);
    expect(captureGoalLifecycle).toHaveBeenCalledWith(
      "dispatch_started",
      expect.objectContaining({ runId: "worker", workerVersion: "version1" }),
      expect.objectContaining({ _id: "goal" }),
    );
    expect(sessions.start).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "agent-long-approval.v2",
        externalId: "goal:goal:2",
        triggerConfig: expect.objectContaining({
          lockToVersion: "version1",
          basePayload: expect.objectContaining({
            approvalSessionId: "goal:goal:2",
            agentPermissionMode: "ask_approval",
          }),
        }),
      }),
    );
  });
  it.each([
    [
      "claim_dispatch",
      "full_access",
      (error: Error) => mockMutation.mockRejectedValueOnce(error),
    ],
    [
      "execution_policy",
      "full_access",
      (error: Error) => mockAllowed.mockRejectedValue(error),
    ],
    [
      "goal_read",
      "full_access",
      (error: Error) => mockGetGoal.mockRejectedValue(error),
    ],
    [
      "approval_session_start",
      "ask_approval",
      (error: Error) => (sessions.start as jest.Mock).mockRejectedValue(error),
    ],
    [
      "task_trigger",
      "full_access",
      (error: Error) => (tasks.trigger as jest.Mock).mockRejectedValue(error),
    ],
  ])(
    "reports the %s failure phase and still fails the generation closed",
    async (phase, agentPermissionMode, fail) => {
      const error = new Error("Synthetic dispatch failure");
      fail(error);
      await expect(
        run({
          ...payload,
          agentPermissionMode,
        } as AgentLongPayload),
      ).rejects.toBe(error);
      const launched = [
        (tasks.trigger as jest.Mock).mock.calls.length,
        (sessions.start as jest.Mock).mock.calls.length,
      ];
      expect(launched).toEqual(
        phase === "task_trigger"
          ? [1, 0]
          : phase === "approval_session_start"
            ? [0, 1]
            : [0, 0],
      );
      expect(captureGoalLifecycle).toHaveBeenCalledTimes(1);
      expect(captureGoalLifecycle).toHaveBeenCalledWith("dispatch_failed", {
        ...payload,
        agentPermissionMode,
        runId: "dispatcher",
        workerVersion: "version2",
        automatic: true,
        dispatchPhase: phase,
      });
      expect(mockMutation).toHaveBeenLastCalledWith(expect.anything(), {
        serviceKey: "synthetic",
        chatId: "chat",
        userId: "owner",
        generation: 2,
      });
    },
  );
  it.each([
    ["replacement or manually resumed goal", undefined],
    ["another run's continuation", "newer-run"],
  ])("ignores a late success callback for a %s", async (_, sourceRunId) => {
    mockGetGoal.mockResolvedValue({
      _id: "goal",
      state: "queued",
      generation: 3,
      continuationSourceRunId: sourceRunId,
    });
    await scheduleGoalContinuation(payload, "finished-run");
    expect(tasks.trigger).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
  });
  it("fails the settled successor safely when the lookup is unavailable", async () => {
    mockGetGoal.mockRejectedValueOnce(new Error("Backend unavailable"));
    await scheduleGoalContinuation(payload, "finished-run");
    expect(tasks.trigger).not.toHaveBeenCalled();
    expect(mockMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        generation: 3,
        continuationSourceRunId: "finished-run",
      }),
    );
  });
  it("honors the persisted wake time and never schedules a paused goal", async () => {
    const waitUntil = Date.now() + 60_000;
    mockGetGoal.mockResolvedValue({
      _id: "goal",
      state: "waiting",
      generation: 3,
      waitUntil,
      continuationSourceRunId: "finished-run",
    });
    await scheduleGoalContinuation(payload, "finished-run");
    expect(tasks.trigger).toHaveBeenCalledWith(
      "agent-goal-dispatch",
      expect.objectContaining({ goalGeneration: 3 }),
      expect.objectContaining({
        delay: new Date(waitUntil),
        version: "version1",
      }),
    );
    (tasks.trigger as jest.Mock).mockClear();
    mockGetGoal.mockResolvedValue({ state: "paused" });
    await scheduleGoalContinuation(payload, "finished-run");
    expect(tasks.trigger).not.toHaveBeenCalled();
  });

  it("refreshes isolated taskNetwork activeSandboxId from Redis on goal continuation turns", async () => {
    mockIsTaskNetworkStoreConfigured.mockReturnValue(true);
    mockResolveServerRunTaskNetworkPayload.mockResolvedValue({
      taskKey: "tn_goal111111111111111111",
      policy: { mode: "offline", allow: [] },
      workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
      approvedDestinations: [],
      deniedDestinations: [],
      explicitSelection: true,
      activeSandboxId: "sbx-goal-turn1",
      activeSandboxCluster: "us",
      activeSandboxRegion: "us-east-1",
    });

    await run({
      ...payload,
      taskNetwork: {
        taskKey: "tn_goal111111111111111111",
        policy: { mode: "offline", allow: [] },
        workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
        approvedDestinations: [],
        deniedDestinations: [],
        explicitSelection: true,
      },
    } as AgentLongPayload);

    const dispatchedPayload = (tasks.trigger as jest.Mock).mock.calls[0][1];
    expect(dispatchedPayload.taskNetwork?.activeSandboxId).toBe(
      "sbx-goal-turn1",
    );
    expect(dispatchedPayload.taskNetwork?.activeSandboxCluster).toBe("us");
  });
});
