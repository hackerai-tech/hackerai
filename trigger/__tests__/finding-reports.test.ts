/** @jest-environment node */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockQuery = jest.fn<any>();
const mockMutation = jest.fn<any>();
const mockSchedules = jest.fn<any>();
const mockReminders = jest.fn<any>();
const mockEvent = jest.fn<any>();
const mockAgentRuns = jest.fn<any>();
const mockEnqueue = jest.fn<any>();

jest.mock("@trigger.dev/sdk", () => ({
  schedules: { task: (config: unknown) => config },
  logger: { warn: jest.fn() },
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({
    query: (...args: unknown[]) => mockQuery(...args),
    mutation: (...args: unknown[]) => mockMutation(...args),
  }),
}));
jest.mock("@/lib/db/actions", () => ({
  getCurrentAgentEntitlementContext: async () => ({ subscription: "pro" }),
}));
jest.mock("@/lib/schedules/access", () => ({
  canUseSchedules: (...args: unknown[]) => mockSchedules(...args),
  canUseRetestReminders: (...args: unknown[]) => mockReminders(...args),
  canUseScheduledAgentRuns: (...args: unknown[]) => mockAgentRuns(...args),
}));
jest.mock("@/lib/schedules/agent-run-dispatch", () => ({
  enqueueScheduledAgentRun: (...args: unknown[]) => mockEnqueue(...args),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: (...args: unknown[]) => mockEvent(...args),
    flush: jest.fn(),
  },
}));

const { dispatchFindingReports } = require("../finding-reports");
const run = () => (dispatchFindingReports as any).run();

const reminder = {
  id: "reminder",
  userId: "owner",
  dueAt: 1,
  revision: 0,
  findingId: "finding-1",
};
const report = { id: "report", userId: "owner", dueAt: 1, revision: 0 };
const agentTask = {
  id: "agent",
  userId: "owner",
  dueAt: 1,
  revision: 0,
  agent: true,
};
const tickAccess = () => mockMutation.mock.calls[0][1].tick.access;
const events = (name: string) =>
  mockEvent.mock.calls.filter(([event]) => event === name);

describe("due schedule dispatch", () => {
  beforeEach(() => jest.clearAllMocks());

  it("runs every minute everywhere except Preview, with the default retries", () => {
    // A Preview clock run has no payload to name its branch's Convex deployment.
    expect(dispatchFindingReports.cron).toEqual({
      pattern: "* * * * *",
      window: "0m",
      environments: ["DEVELOPMENT", "STAGING", "PRODUCTION"],
    });
    expect(dispatchFindingReports.retry).toBeUndefined();
  });

  it("posts a due reminder for a user in the experiment and records it", async () => {
    mockQuery.mockResolvedValue([reminder]);
    mockReminders.mockResolvedValue(true);
    // A reminder is gated by its own check, not the report eligibility.
    mockSchedules.mockReturnValue(false);
    mockMutation.mockResolvedValue({ at: 50, posted: true });

    await run();

    expect(tickAccess()).toBe("eligible");
    expect(mockSchedules).not.toHaveBeenCalled();
    expect(events("finding_retest_reminder_posted")).toEqual([
      [
        "finding_retest_reminder_posted",
        {
          retest_reminder_event_version: 1,
          "$feature/finding_retest_reminders_v1": "test",
          trigger: "scheduled",
          reminder_posted_at: 50,
          userId: "owner",
        },
      ],
    ]);
    // No finding, chat or request content reaches analytics.
    expect(JSON.stringify(mockEvent.mock.calls)).not.toContain("finding-1");
  });

  it("skips due reminders once the experiment is turned off", async () => {
    mockQuery.mockResolvedValue([reminder]);
    mockReminders.mockResolvedValue(false);
    mockSchedules.mockReturnValue(true);
    mockMutation.mockResolvedValue({ at: 50, posted: false });

    await run();

    expect(tickAccess()).toBe("ineligible");
    expect(events("finding_retest_reminder_posted")).toEqual([]);
    expect(events("schedule_operation")[0][1]).toMatchObject({
      run_status: "skipped",
    });
  });

  it("records nothing for a reminder deferred behind a running task", async () => {
    mockQuery.mockResolvedValue([reminder]);
    mockReminders.mockResolvedValue(true);
    mockMutation.mockResolvedValue(null);

    await run();

    expect(mockEvent).not.toHaveBeenCalled();
  });

  it("leaves report schedules on their own eligibility check", async () => {
    mockQuery.mockResolvedValue([report]);
    mockSchedules.mockReturnValue(true);
    mockMutation.mockResolvedValue(77);

    await run();

    expect(tickAccess()).toBe("eligible");
    expect(mockSchedules).toHaveBeenCalledWith("pro");
    expect(mockReminders).not.toHaveBeenCalled();
    expect(events("finding_retest_reminder_posted")).toEqual([]);
    expect(events("schedule_operation")[0][1]).toMatchObject({
      run_status: "completed",
    });
  });

  it("hands a due Agent task's recorded run to the start task", async () => {
    mockQuery.mockResolvedValue([agentTask]);
    mockAgentRuns.mockResolvedValue(true);
    // Agent tasks are gated by the scheduled-runs flag, not report access.
    mockSchedules.mockReturnValue(false);
    mockMutation.mockResolvedValue({ at: 60, agentChatId: "chat-1" });

    await run();

    expect(tickAccess()).toBe("eligible");
    expect(mockAgentRuns).toHaveBeenCalledWith("owner", "pro");
    expect(mockEnqueue).toHaveBeenCalledWith({
      scheduleId: "agent",
      userId: "owner",
      at: 60,
      trigger: "scheduled",
    });
    expect(events("schedule_operation")[0][1]).toMatchObject({
      kind: "agent",
      run_status: "completed",
    });
  });

  it("starts nothing for a due Agent task once the flag is off", async () => {
    mockQuery.mockResolvedValue([agentTask]);
    mockAgentRuns.mockResolvedValue(false);
    mockMutation.mockResolvedValue({ at: 60, agentChatId: null });

    await run();

    expect(tickAccess()).toBe("ineligible");
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(events("schedule_operation")[0][1]).toMatchObject({
      kind: "agent",
      run_status: "skipped",
    });
  });
});
