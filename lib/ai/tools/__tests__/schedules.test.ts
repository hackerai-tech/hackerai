/** @jest-environment node */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ConvexError } from "convex/values";

const enabled = jest.fn<any>();
const query = jest.fn<any>();
const mutation = jest.fn<any>();
const logEvent = jest.fn<any>();
const currentPlan = jest.fn<any>();
const agentRuns = jest.fn<any>();
jest.mock("@/lib/schedules/access", () => ({
  canAgentUseSchedules: (...args: unknown[]) => enabled(...args),
  canUseScheduledAgentRuns: (...args: unknown[]) => agentRuns(...args),
}));
jest.mock("@/lib/db/actions", () => ({
  getCurrentAgentEntitlementContext: (...args: unknown[]) =>
    currentPlan(...args),
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ query, mutation }),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: (...args: unknown[]) => logEvent(...args) },
}));

// Import after the mocks are registered; @jest/globals mocks are not hoisted
// above static imports.
const load = () => import("../schedules");

const context = {
  userID: "user-1",
  subscription: "pro",
  chatId: "chat-1",
} as any;
const options = { toolCallId: "t", messages: [] } as any;
const weekly = {
  type: "weekly",
  time: "09:00",
  weekdays: [1],
  timezone: "America/Chicago",
};
const row = (overrides: Record<string, unknown> = {}) => ({
  id: "schedule-1",
  name: "Monday digest",
  timing: weekly,
  nextAt: Date.parse("2026-12-07T15:00:00Z"),
  state: "active",
  runs: [],
  ...overrides,
});

async function run(
  input: Record<string, unknown>,
  organizationId?: string,
  agentRun?: Record<string, string>,
) {
  const { createManageSchedules } = await load();
  return (
    createManageSchedules(context, organizationId, agentRun) as any
  ).execute(input, options);
}

const agentTask = {
  action: "create",
  name: "Weekly recon",
  prompt: "Re-run recon on example.com and list what's new",
  cadence: "weekly",
  time: "09:00",
  weekdays: [1],
  timezone: "America/Chicago",
};

describe("manage_schedules", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Access follows the tier the tool passes, as the real check does.
    enabled.mockImplementation(
      async (plan: unknown) => (await plan) !== "free",
    );
    currentPlan.mockResolvedValue({ subscription: "pro" });
    query.mockResolvedValue([row()]);
    mutation.mockResolvedValue("schedule-1");
  });

  it("checks the current plan, not the tier the run started with", async () => {
    // The run's context still says pro after the user downgraded mid-run.
    currentPlan.mockResolvedValue({ subscription: "free" });
    await expect(
      run({ action: "resume", schedule_id: "schedule-1" }, "org-1"),
    ).resolves.toMatchObject({ success: false, error: "unavailable" });
    expect(currentPlan).toHaveBeenCalledWith({
      userId: "user-1",
      organizationId: "org-1",
    });
    expect(mutation).not.toHaveBeenCalled();
  });

  it("reports a committed save as saved when reading it back fails", async () => {
    // A failure here would invite the model to create a duplicate.
    query
      .mockResolvedValueOnce([row()])
      .mockRejectedValueOnce(new Error("network"));
    await expect(
      run({ action: "update", schedule_id: "schedule-1", name: "Renamed" }),
    ).resolves.toMatchObject({
      success: true,
      action: "update",
      schedule_id: "schedule-1",
    });
    expect(mutation).toHaveBeenCalledTimes(1);
  });

  it("propagates cancellation during the read-back", async () => {
    const { createManageSchedules } = await load();
    const controller = new AbortController();
    const cancelled = new Error("aborted");
    query.mockResolvedValueOnce([row()]).mockImplementationOnce(async () => {
      controller.abort();
      throw cancelled;
    });
    await expect(
      (createManageSchedules(context) as any).execute(
        { action: "pause", schedule_id: "schedule-1" },
        { ...options, abortSignal: controller.signal },
      ),
    ).rejects.toBe(cancelled);
  });

  it("changes nothing for an account without Schedules, but still lets it pause", async () => {
    enabled.mockResolvedValue(false);
    await expect(
      run({ action: "create", name: "Daily", cadence: "interval" }),
    ).resolves.toMatchObject({ success: false, error: "unavailable" });
    expect(query).not.toHaveBeenCalled();
    expect(mutation).not.toHaveBeenCalled();

    await expect(
      run({ action: "pause", schedule_id: "schedule-1" }),
    ).resolves.toMatchObject({ success: true, action: "pause" });
    expect(mutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: "user-1",
        id: "schedule-1",
        state: "paused",
      }),
    );
  });

  it("keeps the stored timing when an update only renames", async () => {
    // Saving with a missing timing would fail validation, and saving the
    // input's empty fields would replace the user's cadence.
    await expect(
      run({ action: "update", schedule_id: "schedule-1", name: "Renamed" }),
    ).resolves.toMatchObject({ success: true, action: "update" });
    expect(mutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: "schedule-1",
        name: "Renamed",
        timing: weekly,
      }),
    );
  });

  it("rejects a schedule id the user doesn't own without calling Convex mutations", async () => {
    await expect(
      run({ action: "resume", schedule_id: "someone-elses" }),
    ).resolves.toMatchObject({ success: false, error: "not_found" });
    expect(mutation).not.toHaveBeenCalled();
  });

  it("refuses ambiguous times instead of guessing a zone", async () => {
    await expect(
      run({
        action: "create",
        name: "Once",
        cadence: "once",
        run_at: "2026-12-03T09:00:00",
      }),
    ).resolves.toMatchObject({ success: false, error: "invalid" });
    await expect(
      run({
        action: "create",
        name: "Weekly",
        cadence: "weekly",
        time: "09:00",
        weekdays: [1],
      }),
    ).resolves.toMatchObject({ success: false, error: "invalid" });
    expect(mutation).not.toHaveBeenCalled();
  });

  it("creates under the request's organization and returns the saved schedule", async () => {
    mutation.mockResolvedValue("schedule-2");
    query.mockResolvedValue([
      row({
        id: "schedule-2",
        name: "Every 30m",
        timing: { type: "interval", minutes: 30 },
      }),
      row(),
    ]);
    const result = await run(
      {
        action: "create",
        name: "Every 30m",
        cadence: "interval",
        interval_minutes: 30,
      },
      "org-1",
    );
    expect(mutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: "Every 30m",
        timing: { type: "interval", minutes: 30 },
        organizationId: "org-1",
      }),
    );
    expect(mutation.mock.calls[0][1]).not.toHaveProperty("id");
    expect(result).toMatchObject({
      success: true,
      schedule: { schedule_id: "schedule-2", name: "Every 30m" },
    });
  });

  it("records content-free analytics attributed to the Agent", async () => {
    await run({
      action: "create",
      name: "Private target name",
      cadence: "interval",
      interval_minutes: 60,
    });
    const [, properties] = logEvent.mock.calls[0] as [string, object];
    expect(properties).toMatchObject({
      operation: "save",
      outcome: "success",
      source: "agent",
      created: true,
      cadence: "interval",
    });
    expect(properties).not.toHaveProperty("rejection_reason");
    expect(JSON.stringify(properties)).not.toContain("Private target name");
  });

  it.each(["update", "resume"])(
    "cannot %s an Agent task from a tool call",
    async (action) => {
      agentRuns.mockResolvedValue(true);
      query.mockResolvedValue([
        row({ prompt: agentTask.prompt, state: "paused" }),
      ]);
      await expect(
        run({ action, schedule_id: "schedule-1" }, undefined, {
          model: "auto",
        }),
      ).resolves.toMatchObject({
        success: false,
        error: "unavailable",
        reason: "requires_user_confirmation",
      });
      expect(mutation).not.toHaveBeenCalled();
      expect(logEvent.mock.calls[0][1]).toMatchObject({
        outcome: "rejected",
        rejection_reason: "requires_user_confirmation",
      });
    },
  );

  it("drafts a paused Agent task for the owner to review", async () => {
    agentRuns.mockResolvedValue(true);
    query.mockResolvedValue([
      row({ prompt: agentTask.prompt, state: "paused" }),
    ]);
    const template = { model: "auto", region: "us-east-1" };

    await expect(run(agentTask, undefined, template)).resolves.toMatchObject({
      success: true,
      schedule: {
        kind: "agent_task",
        prompt: agentTask.prompt,
        state: "paused",
      },
      note: expect.stringContaining("press Activate"),
    });
    expect(agentRuns).toHaveBeenCalledWith("user-1", "pro");
    expect(mutation.mock.calls[0][1]).not.toHaveProperty("userConfirmed");
    expect(mutation.mock.calls[0][1]).toMatchObject({
      prompt: agentTask.prompt,
      agentRun: template,
      chatId: "chat-1",
    });
  });

  it("tells a run needing approvals apart from a flag or plan refusal", async () => {
    const reasons = () =>
      logEvent.mock.calls.map(
        ([, properties]) => (properties as any).rejection_reason,
      );
    agentRuns.mockResolvedValue(true);
    // No template: this run asks for approvals or uses the user's computer,
    // even with Full access there.
    await expect(run(agentTask)).resolves.toMatchObject({
      success: false,
      error: "unavailable",
      reason: "requires_cloud_full_access",
    });
    agentRuns.mockResolvedValue(false);
    await expect(
      run(agentTask, undefined, { region: "us-east-1" }),
    ).resolves.toMatchObject({ reason: "agent_tasks_unavailable" });
    enabled.mockResolvedValue(false);
    await expect(
      run(agentTask, undefined, { region: "us-east-1" }),
    ).resolves.toMatchObject({ reason: "account_unavailable" });
    enabled.mockResolvedValue(null);
    await expect(
      run(agentTask, undefined, { region: "us-east-1" }),
    ).resolves.toMatchObject({
      error: "unavailable",
      reason: "plan_check_failed",
    });
    expect(mutation).not.toHaveBeenCalled();
    expect(reasons()).toEqual([
      "requires_cloud_full_access",
      "agent_tasks_unavailable",
      "account_unavailable",
      "plan_check_failed",
    ]);
    // The task's targets are user content and never reach analytics.
    expect(JSON.stringify(logEvent.mock.calls)).not.toContain("example.com");
  });

  it.each([
    [
      "You can have 3 active Agent tasks. Pause or archive one first.",
      "agent_capacity",
    ],
    ["An Agent task can repeat at most every 6 hours.", "agent_interval"],
    ["This schedule is archived.", "archived"],
    [
      "Delete an archived schedule to make room for a new one.",
      "schedule_limit",
    ],
    ["Choose a future date and time.", "invalid"],
  ])("names the server's refusal %j as %s", async (message, reason) => {
    agentRuns.mockResolvedValue(true);
    mutation.mockRejectedValue(new ConvexError(message));
    await expect(
      run(agentTask, undefined, { region: "us-east-1" }),
    ).resolves.toMatchObject({ success: false, reason, message });
    const [, properties] = logEvent.mock.calls[0] as [string, any];
    expect(properties).toMatchObject({
      outcome: "rejected",
      rejection_reason: reason,
    });
    expect(JSON.stringify(properties)).not.toContain(message);
  });

  it("reports a server failure without a rejection reason", async () => {
    mutation.mockRejectedValue(new Error("connection reset"));
    const result = await run({
      action: "update",
      schedule_id: "schedule-1",
      name: "Renamed",
    });
    expect(result).toEqual({
      success: false,
      error: "general",
      message: "Schedules could not be updated. Try again later.",
    });
    const [, properties] = logEvent.mock.calls[0] as [string, object];
    expect(properties).toMatchObject({ outcome: "failed" });
    expect(properties).not.toHaveProperty("rejection_reason");
  });

  it("won't turn a Findings report into an Agent task", async () => {
    agentRuns.mockResolvedValue(true);
    await expect(
      run(
        { action: "update", schedule_id: "schedule-1", prompt: "Scan it" },
        undefined,
        { region: "us-east-1" },
      ),
    ).resolves.toMatchObject({ success: false, error: "invalid" });
    expect(mutation).not.toHaveBeenCalled();
  });
});
