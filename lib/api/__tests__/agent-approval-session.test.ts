import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

const mockWaitUntil = jest.fn<(work: Promise<void>) => void>();
jest.mock("@vercel/functions", () => ({ waitUntil: mockWaitUntil }));
const mockRunsCancel = jest.fn();
const mockSessionsClose = jest.fn();
const mockTasksTrigger = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockIdempotencyKeyCreate = jest.fn(
  async (parts: string[], options: { scope: string }) =>
    `${options.scope}:${parts.join(":")}`,
);

class MockApiError extends Error {
  status?: number;

  constructor(status?: number) {
    super(`Trigger API error ${status ?? "unknown"}`);
    this.status = status;
  }
}

jest.mock("@trigger.dev/sdk", () => ({
  ApiError: MockApiError,
  runs: { cancel: mockRunsCancel },
  sessions: { close: mockSessionsClose },
  tasks: { trigger: mockTasksTrigger },
  idempotencyKeys: { create: mockIdempotencyKeyCreate },
}));

describe("agent approval session lifecycle", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    mockTasksTrigger.mockResolvedValue({ id: "run_report" });
    delete process.env.AGENT_APPROVAL_TOKEN_EXPIRATION;
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it("uses a 15m production default and accepts a 1m E2E override", async () => {
    const defaultSessionModule = await import("../agent-approval-session");
    expect(defaultSessionModule.AGENT_APPROVAL_TOKEN_EXPIRATION).toBe("15m");

    jest.resetModules();
    process.env.AGENT_APPROVAL_TOKEN_EXPIRATION = "1m";
    const overrideSessionModule = await import("../agent-approval-session");
    expect(overrideSessionModule.AGENT_APPROVAL_TOKEN_EXPIRATION).toBe("1m");
  });

  it("treats already-terminal cleanup as success but rethrows outages", async () => {
    const { cancelAgentTriggerRun, closeAgentApprovalSession } =
      await import("../agent-approval-session");

    mockRunsCancel.mockRejectedValueOnce(new MockApiError(404));
    mockSessionsClose.mockRejectedValueOnce(new MockApiError(409));
    await expect(cancelAgentTriggerRun("run-terminal")).resolves.toBe(true);
    await expect(
      closeAgentApprovalSession("session-terminal", "terminal"),
    ).resolves.toBe(true);

    mockRunsCancel.mockRejectedValueOnce(new MockApiError(503));
    mockSessionsClose.mockRejectedValueOnce(new MockApiError(503));
    await expect(cancelAgentTriggerRun("run-outage")).rejects.toThrow();
    await expect(
      closeAgentApprovalSession("session-outage", "outage"),
    ).rejects.toThrow();
  });

  it("reports a cancel response only when the SDK call itself fulfilled", async () => {
    const { cancelAgentTriggerRun } = await import("../agent-approval-session");
    const onCancelResponse = jest.fn();

    mockRunsCancel.mockResolvedValueOnce({ id: "run-accepted" });
    await expect(
      cancelAgentTriggerRun("run-accepted", onCancelResponse),
    ).resolves.toBe(true);
    expect(onCancelResponse).toHaveBeenCalledTimes(1);

    for (const status of [400, 404, 409, 410, 422]) {
      mockRunsCancel.mockRejectedValueOnce(new MockApiError(status));
      await expect(
        cancelAgentTriggerRun("run-tolerated", onCancelResponse),
      ).resolves.toBe(true);
    }
    mockRunsCancel.mockRejectedValueOnce(new MockApiError(503));
    await expect(
      cancelAgentTriggerRun("run-outage", onCancelResponse),
    ).rejects.toThrow();
    await expect(
      cancelAgentTriggerRun(undefined, onCancelResponse),
    ).resolves.toBe(false);

    expect(onCancelResponse).toHaveBeenCalledTimes(1);
    expect(mockRunsCancel.mock.calls.map(([id]) => id)).toEqual([
      "run-accepted",
      ...Array(5).fill("run-tolerated"),
      "run-outage",
    ]);
  });

  it("keeps the cancel result when the response callback throws", async () => {
    const { cancelAgentTriggerRun } = await import("../agent-approval-session");
    mockRunsCancel.mockResolvedValueOnce({ id: "run-accepted" });

    await expect(
      cancelAgentTriggerRun("run-accepted", () => {
        throw new Error("diagnostic failure");
      }),
    ).resolves.toBe(true);
    expect(mockRunsCancel).toHaveBeenCalledTimes(1);
  });

  it("schedules one delayed report only for a cancellation Trigger accepted", async () => {
    const { cancelAgentTriggerRun } = await import("../agent-approval-session");

    mockRunsCancel.mockResolvedValueOnce({ id: "run_accepted" });
    await expect(cancelAgentTriggerRun("run_accepted")).resolves.toBe(true);
    for (const status of [404, 409]) {
      mockRunsCancel.mockRejectedValueOnce(new MockApiError(status));
      await cancelAgentTriggerRun("run_already_ended");
    }
    mockRunsCancel.mockRejectedValueOnce(new MockApiError(503));
    await expect(cancelAgentTriggerRun("run_outage")).rejects.toThrow();

    expect(mockTasksTrigger.mock.calls).toEqual([
      [
        "agent-canceled-run-report",
        { runId: "run_accepted" },
        expect.objectContaining({
          delay: "2m",
          // Global, so cancels from the web and from inside a task dedupe.
          idempotencyKey: "global:agent-canceled-run-report:run_accepted",
        }),
      ],
    ]);
  });

  it("returns Stop on Vercel while the accepted cancellation report is still scheduling", async () => {
    jest.useFakeTimers();
    process.env.VERCEL = "1";
    const { cancelAgentTriggerRun } = await import("../agent-approval-session");
    let finish!: () => void;
    mockRunsCancel.mockResolvedValueOnce({ id: "run_accepted" });
    mockTasksTrigger.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const released = jest.fn();
    mockWaitUntil.mockImplementationOnce((work) => {
      void work.then(released);
    });
    const stopped = jest.fn();
    const response = cancelAgentTriggerRun("run_accepted").then(stopped);
    // Drain only this turn's microtasks. Neither the enqueue nor its deadline
    // has completed when the response must be available.
    await jest.advanceTimersByTimeAsync(0);
    try {
      expect(mockTasksTrigger).toHaveBeenCalledTimes(1);
      expect(stopped).toHaveBeenCalledWith(true);
      expect(mockWaitUntil).toHaveBeenCalledTimes(1);
      expect(released).not.toHaveBeenCalled();
    } finally {
      finish();
      await response;
    }
    await jest.advanceTimersByTimeAsync(0);
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("keeps an accepted cancellation when the report cannot be scheduled", async () => {
    jest.useFakeTimers();
    jest.spyOn(console, "warn").mockImplementation(() => {});
    const { cancelAgentTriggerRun } = await import("../agent-approval-session");

    mockRunsCancel.mockResolvedValue({ id: "run_accepted" });
    mockTasksTrigger.mockRejectedValueOnce(new Error("Trigger unavailable"));
    await expect(cancelAgentTriggerRun("run_accepted")).resolves.toBe(true);

    mockTasksTrigger.mockImplementationOnce(() => new Promise(() => {}));
    const stuck = cancelAgentTriggerRun("run_accepted");
    await jest.advanceTimersByTimeAsync(2_000);
    await expect(stuck).resolves.toBe(true);
  });
});
