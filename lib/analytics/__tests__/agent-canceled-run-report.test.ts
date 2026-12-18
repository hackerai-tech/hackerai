/** @jest-environment node */
import { PostHog } from "posthog-node";
import {
  reportCanceledAgentRun,
  type CanceledAgentRunSnapshot,
} from "../agent-canceled-run-report";
import {
  claimAgentRunReportFallback,
  recordAgentRunReportsSent,
} from "../agent-run-report-receipt";
import {
  agentRunEventUuid,
  createAgentRunReporting,
} from "../agent-run-reporting";
import {
  readAgentUsageCheckpoint,
  saveAgentUsageCheckpoint,
  type AgentUsageCheckpoint,
} from "../agent-usage-checkpoint";

// An in-memory stand-in for the Upstash hash commands both receipts use.
const mockHashes = new Map<string, Map<string, string>>();
let mockRedisConfigured = true;
jest.mock("@/lib/rate-limit/redis", () => {
  const hash = (key: string) => {
    if (!mockHashes.has(key)) mockHashes.set(key, new Map());
    return mockHashes.get(key)!;
  };
  const client = {
    hset: async (key: string, fields: Record<string, string>) => {
      for (const [field, value] of Object.entries(fields))
        hash(key).set(field, value);
      return Object.keys(fields).length;
    },
    hsetnx: async (key: string, field: string, value: string) => {
      if (hash(key).has(field)) return 0;
      hash(key).set(field, value);
      return 1;
    },
    hget: async (key: string, field: string) => hash(key).get(field) ?? null,
    expire: async () => 1,
    // Only the checkpoint save calls eval; keep its last-write fields.
    eval: async (_script: string, [key]: string[], args: string[]) => {
      const [settlementId, sequence, phase, payload] = args;
      hash(key).set("settlementId", settlementId);
      hash(key).set("sequence", sequence);
      hash(key).set("phase", phase);
      hash(key).set("payload", payload);
      return 1;
    },
  };
  return { createRedisClient: () => (mockRedisConfigured ? client : null) };
});

const RUN = "run_suspendedcancel1";
const capture = jest.fn();
const posthog = { capture } as unknown as PostHog;

const canceledRun = (
  overrides: Partial<CanceledAgentRunSnapshot> = {},
): CanceledAgentRunSnapshot => ({
  id: RUN,
  status: "CANCELED",
  taskIdentifier: "agent-long",
  startedAt: new Date("2026-12-18T10:00:00Z"),
  // A run canceled while suspended has no finishedAt.
  updatedAt: new Date("2026-12-18T10:20:00Z"),
  attemptCount: 1,
  costInCents: 5,
  durationMs: 4_000,
  metadata: {
    userId: "user_owner",
    chatId: "chat-1",
    subscription: "pro",
    endpoint: "/api/agent",
    model: "synthetic",
  },
  ...overrides,
});

const report = (run = canceledRun()) =>
  reportCanceledAgentRun({
    runId: RUN,
    run,
    posthog,
    readCheckpoint: readAgentUsageCheckpoint,
    claimReport: claimAgentRunReportFallback,
  });

const stepCheckpoint = (
  overrides: Partial<AgentUsageCheckpoint> = {},
): AgentUsageCheckpoint => ({
  settlementId: "settlement-1",
  sequence: 2,
  phase: "step",
  costDollars: 0.3,
  modelCostDollars: 0.26,
  nonModelCostDollars: 0.04,
  triggerRunCostDollars: 0.03,
  inputTokens: 1_000,
  outputTokens: 200,
  includedPoints: 30,
  extraPoints: 0,
  midRunCount: 1,
  ...overrides,
});

const events = () =>
  Object.fromEntries(
    capture.mock.calls.map(([event]) => [event.event, event]),
  ) as Record<
    string,
    { uuid: string; distinctId: string; properties: Record<string, unknown> }
  >;

beforeEach(() => {
  mockHashes.clear();
  mockRedisConfigured = true;
  capture.mockReset();
});

it("reports a run canceled while suspended as aborted, with only step-settled cost as a lower bound", async () => {
  await saveAgentUsageCheckpoint(RUN, stepCheckpoint());

  await expect(report()).resolves.toEqual({
    outcome: "reported",
    reports: ["terminal", "cost"],
  });

  const { "hackerai-agent_run": terminal, "hackerai-usage_cost": cost } =
    events();
  expect(capture).toHaveBeenCalledTimes(2);
  // The worker's own identities: a later worker report replaces, not adds.
  expect(terminal.uuid).toBe(agentRunEventUuid(RUN, "hackerai-agent_run"));
  expect(cost.uuid).toBe(agentRunEventUuid(RUN, "hackerai-usage_cost"));
  expect(terminal.distinctId).toBe("user_owner");
  // Stamped at the cancellation, not when the delayed task ran.
  expect(terminal).toHaveProperty(
    "timestamp",
    new Date("2026-12-18T10:20:00Z"),
  );
  expect(terminal.properties).toMatchObject({
    outcome: "aborted",
    abort_source: "request_cancel",
    failure_kind: "canceled",
    failure_stage: "unknown",
    terminal_reporting_source: "cancel_fallback",
    subscription: "pro",
    chat_id: "chat-1",
    trigger_run_id: RUN,
    usage_checkpoint_phase: "step",
    usage_final_settlement_recorded: false,
  });
  expect(terminal.properties).not.toHaveProperty("cost_dollars");
  expect(cost.properties).toMatchObject({
    cost_accounting_status: "incomplete",
    usage_settlement_status: "unknown",
    cost_dollars: null,
    model_cost_dollars: null,
    usage_checkpoint_cost_dollars: 0.3,
    usage_known_incurred_cost_dollars: 0.3,
    // 0.30 settled already includes 0.03 of Trigger compute; add only the
    // rest of the run's final 0.05.
    known_incurred_cost_lower_bound_dollars: 0.32,
    known_trigger_cost_dollars: 0.05,
  });
});

it("fills only the terminal when a final settlement already recorded the cost", async () => {
  await saveAgentUsageCheckpoint(RUN, stepCheckpoint({ phase: "canceled" }));

  await expect(report()).resolves.toEqual({
    outcome: "reported",
    reports: ["terminal"],
  });
  expect(Object.keys(events())).toEqual(["hackerai-agent_run"]);
  expect(events()["hackerai-agent_run"].properties).toMatchObject({
    usage_checkpoint_phase: "canceled",
    usage_final_settlement_recorded: true,
  });
});

it("never replaces reports the worker sent and fills only the missing one", async () => {
  await saveAgentUsageCheckpoint(RUN, stepCheckpoint());
  // onCancel delivered the terminal; settlement was still pending.
  await recordAgentRunReportsSent(RUN, ["terminal"]);

  await expect(report()).resolves.toEqual({
    outcome: "reported",
    reports: ["cost"],
  });
  expect(Object.keys(events())).toEqual(["hackerai-usage_cost"]);

  capture.mockReset();
  await recordAgentRunReportsSent(RUN, ["terminal", "cost"]);
  await expect(report()).resolves.toEqual({
    outcome: "nothing_missing",
    reports: [],
  });
  expect(capture).not.toHaveBeenCalled();
});

it("resends the same records on retry, until a late worker receipt takes over", async () => {
  await report();
  const first = capture.mock.calls.map(([event]) => event.uuid);
  capture.mockReset();

  await report();
  expect(capture.mock.calls.map(([event]) => event.uuid)).toEqual(first);

  capture.mockReset();
  await recordAgentRunReportsSent(RUN, ["terminal", "cost"]);
  await expect(report()).resolves.toMatchObject({ outcome: "nothing_missing" });
  expect(capture).not.toHaveBeenCalled();
});

it.each<[string, Partial<CanceledAgentRunSnapshot>]>([
  ["completed", { status: "COMPLETED" }],
  ["still executing", { status: "EXECUTING" }],
  ["failed", { status: "FAILED" }],
  ["canceled before it started", { startedAt: undefined, attemptCount: 0 }],
  ["another task", { taskIdentifier: "subagent" }],
  ["another run", { id: "run_other" }],
])("leaves a %s run alone", async (_label, overrides) => {
  await saveAgentUsageCheckpoint(RUN, stepCheckpoint());

  await expect(report(canceledRun(overrides))).resolves.toMatchObject({
    outcome: "not_canceled_agent_run",
  });
  expect(capture).not.toHaveBeenCalled();
  // No claim was taken, so a worker receipt stays the only writer.
  expect(mockHashes.has(`agent_run_report_receipt:v1:${RUN}`)).toBe(false);
});

it.each(["success", "error"])(
  "does not relabel an earlier %s as a cancellation",
  async (agentOutcome) => {
    await expect(
      report(
        canceledRun({
          metadata: { ...canceledRun().metadata, agentOutcome },
        }),
      ),
    ).resolves.toMatchObject({ outcome: "other_outcome" });
    expect(capture).not.toHaveBeenCalled();
  },
);

it.each([
  ["missing owner", { userId: undefined }],
  ["unknown plan", { subscription: "enterprise" }],
  ["unknown endpoint", { endpoint: "/api/other" }],
])("reports nothing without trusted identity (%s)", async (_label, change) => {
  await expect(
    report(canceledRun({ metadata: { ...canceledRun().metadata, ...change } })),
  ).resolves.toMatchObject({ outcome: "identity_unavailable" });
  expect(capture).not.toHaveBeenCalled();
});

it("reports nothing when receipts cannot be read", async () => {
  mockRedisConfigured = false;
  await expect(report()).resolves.toMatchObject({
    outcome: "receipts_unavailable",
  });
  expect(capture).not.toHaveBeenCalled();
});

it("keeps a missing cost unknown instead of zero", async () => {
  await report();
  const cost = events()["hackerai-usage_cost"].properties;
  expect(cost).toMatchObject({
    usage_checkpoint_phase: "missing",
    cost_dollars: null,
    cost_accounting_status: "incomplete",
    // Only the run's own compute is known.
    known_incurred_cost_lower_bound_dollars: 0.05,
  });
  expect(cost).not.toHaveProperty("usage_known_incurred_cost_dollars");
});

it("does not add Trigger compute to an older receipt that cannot separate it", async () => {
  await saveAgentUsageCheckpoint(
    RUN,
    stepCheckpoint({ triggerRunCostDollars: undefined }),
  );
  await report();
  expect(events()["hackerai-usage_cost"].properties).toMatchObject({
    known_incurred_cost_lower_bound_dollars: 0.3,
    known_trigger_cost_dollars: null,
  });
});

it("leaves failed PostHog batches eligible and acknowledges only delivered reports for this run", async () => {
  let offline = true;
  const client = new PostHog("test-only", {
    flushInterval: 0,
    fetchRetryCount: 0,
    fetch: async () => new Response("{}", { status: offline ? 400 : 200 }),
  });
  const metadata = { ...canceledRun().metadata };
  const reporter = createAgentRunReporting({
    setRunMetadata: (key, value) => {
      metadata[key] = value;
    },
    posthog: client,
    runId: RUN,
    userId: "owner",
    chatId: "chat",
    subscription: "pro",
    endpoint: "/api/agent",
  });
  try {
    reporter.captureTerminal(
      () =>
        client.capture({
          distinctId: "owner",
          event: "hackerai-agent_run",
          uuid: agentRunEventUuid(RUN, "hackerai-agent_run"),
          properties: { outcome: "aborted" },
        }),
      { outcome: "aborted", abortSource: "user_stop", finishReason: "stop" },
    );
    expect(metadata.agentOutcome).toBe("aborted");
    expect(reporter.deliveredReports()).toEqual([]);
    await expect(client.flush()).rejects.toThrow();
    expect(reporter.deliveredReports()).toEqual([]);
    offline = false;
    client.capture({
      distinctId: "owner",
      event: "hackerai-agent_run",
      uuid: agentRunEventUuid("another", "hackerai-agent_run"),
    });
    reporter.finalize({ canceled: true });
    await client.flush();
    expect(reporter.deliveredReports()).toEqual(["cost"]);
    await recordAgentRunReportsSent(RUN, reporter.deliveredReports());
    const run = canceledRun({ metadata });
    expect((await report(run)).reports).toEqual(["terminal"]);
    expect(events()["hackerai-agent_run"].properties).toMatchObject({
      outcome: "aborted",
      abort_source: "user_stop",
      finish_reason: "stop",
    });
    // A successful worker delivery still takes precedence over a fallback retry.
    await recordAgentRunReportsSent(RUN, ["terminal"]);
    expect((await report(run)).reports).toEqual([]);
  } finally {
    await client.shutdown();
  }
});

it("does not repeat an acknowledged abort when its Redis receipt write was lost", async () => {
  const metadata = { ...canceledRun().metadata };
  const client = new PostHog("test-only", {
    flushInterval: 0,
    fetch: async () => new Response("{}"),
  });
  const reporter = createAgentRunReporting({
    posthog: client,
    runId: RUN,
    userId: "owner",
    chatId: "chat",
    subscription: "pro",
    endpoint: "/api/agent",
    setRunMetadata: (key, value) => {
      metadata[key] = value;
    },
  });
  reporter.finalize({ canceled: true, terminalOnlyOnCancel: true });
  await client.shutdown();
  expect(reporter.deliveredReports()).toEqual(["terminal"]);
  // Redis has no worker receipt. Only the missing cost is eligible.
  expect((await report(canceledRun({ metadata }))).reports).toEqual(["cost"]);
  expect(Object.keys(events())).toEqual(["hackerai-usage_cost"]);
});
