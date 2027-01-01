import {
  reportPreparedCompactionStart,
  exposePreparedPrompt,
  isPreparedCompactionEnabled,
  getPreparedPromptVariant,
  reportPreparedCompaction,
} from "../prepared-compaction";
import {
  getPostHogBooleanFlagDecisionForUser,
  getPostHogFeatureFlagVariantForUser,
  phLogger,
} from "@/lib/posthog/server";

jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
  getPostHogFeatureFlagVariantForUser: jest.fn(),
  phLogger: { event: jest.fn() },
}));

const assignment = jest.mocked(getPostHogFeatureFlagVariantForUser);
const capture = jest.mocked(phLogger.event);
const opportunity = {
  userId: "sample",
  runId: "run",
  blockingMs: 0,
  required: false,
} as const;

beforeEach(() => jest.clearAllMocks());

const enabled = jest.mocked(getPostHogBooleanFlagDecisionForUser);

it("rejects anonymous and unpaid runs before checking the switch", async () => {
  enabled.mockResolvedValue(true);
  expect(await isPreparedCompactionEnabled("", "pro")).toBe(false);
  expect(await isPreparedCompactionEnabled("sample", "free")).toBe(false);
  expect(enabled).not.toHaveBeenCalled();
});

it.each(["pro", "pro-plus", "ultra", "team"])(
  "admits %s without assigning a preparation variant",
  async (plan) => {
    enabled.mockResolvedValue(true);
    expect(await isPreparedCompactionEnabled("sample", plan)).toBe(true);
    expect(enabled).toHaveBeenCalledWith(
      "agent-prepared-compaction-enabled",
      "sample",
      { subscription: plan, subscription_tier: plan },
      { sendFeatureFlagEvents: false },
    );
    expect(assignment).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  },
);

it.each([false, null])(
  "keeps on-demand when the switch returns %s",
  async (decision) => {
    enabled.mockResolvedValue(decision);
    expect(await isPreparedCompactionEnabled("sample", "pro")).toBe(false);
    expect(capture).not.toHaveBeenCalled();
  },
);

it("keeps on-demand if switch initialization rejects", async () => {
  enabled.mockRejectedValueOnce(new Error("unavailable"));
  expect(await isPreparedCompactionEnabled("sample", "pro")).toBe(false);
});

it("separates discarded spend from adopted charges and unreported cancellations", () => {
  const usage = {
    inputTokens: 450000,
    inputTokensReported: true,
    outputTokens: 8000,
    cacheReadTokens: 427500,
    cost: 0.014,
    generationId: "private-id",
  };
  reportPreparedCompaction({ ...opportunity, outcome: "unused", usage });
  reportPreparedCompaction({
    ...opportunity,
    outcome: "adopted",
    required: true,
    usage,
  });
  reportPreparedCompaction({ ...opportunity, outcome: "cancelled" });
  const receipts = capture.mock.calls.map(([, properties]) => properties);
  expect(receipts.map((item) => item?.discarded_cost_dollars)).toEqual([
    0.014,
    0,
    null,
  ]);
  expect(JSON.stringify(receipts)).not.toContain("private-id");
});

it("assigns the checkpoint instruction silently and attributes it only when the caller says it started", async () => {
  assignment.mockResolvedValueOnce("concise").mockResolvedValueOnce("other");
  expect(await getPreparedPromptVariant("sample", "pro")).toBe("concise");
  expect(await getPreparedPromptVariant("sample", "pro")).toBeUndefined();
  expect(assignment).toHaveBeenCalledWith(
    "agent-prepared-brief-v1",
    "sample",
    expect.objectContaining({ sendFeatureFlagEvents: false }),
  );
  expect(capture).not.toHaveBeenCalled();

  reportPreparedCompactionStart("sample", "run", "concise");
  exposePreparedPrompt("sample", "concise", "run");
  reportPreparedCompaction({
    ...opportunity,
    promptVariant: "concise",
    outcome: "adopted",
  });
  expect(capture.mock.calls.map(([event]) => event)).toEqual([
    "agent_prepared_compaction_started",
    "$experiment_exposure",
    "agent_prepared_compaction_outcome",
  ]);
  const [start, exposure, receipt] = capture.mock.calls;
  for (const event of [start, receipt]) {
    expect(event[1]).toMatchObject({
      compaction_run_id: "run",
      prepared_prompt_variant: "concise",
    });
  }
  expect(exposure[1]).toMatchObject({
    $feature_flag: "agent-prepared-brief-v1",
    $feature_flag_response: "concise",
    compaction_run_id: "run",
  });
  expect(receipt[1]).toHaveProperty(
    ["$feature/agent-prepared-brief-v1"],
    "concise",
  );
});

it("reports unassigned work without labeling it as prompt control", () => {
  reportPreparedCompactionStart("sample", "run");
  reportPreparedCompaction({ ...opportunity, outcome: "unused" });
  expect(capture).toHaveBeenCalledTimes(2);
  for (const [, props] of capture.mock.calls) {
    expect(props).not.toHaveProperty("prepared_prompt_variant");
    expect(props).not.toHaveProperty("$feature/agent-prepared-brief-v1");
  }
});

it("flushes each start batch once and every outcome promptly", () => {
  // Assigned: the exposure sends the start queued immediately before it.
  reportPreparedCompactionStart("sample", "run", "concise");
  exposePreparedPrompt("sample", "concise", "run");
  // Unassigned: there is no exposure, so the start flushes itself.
  reportPreparedCompactionStart("sample", "run");
  reportPreparedCompaction({ ...opportunity, outcome: "unused" });
  expect(
    capture.mock.calls.map(([event, , options]) => [event, options?.flush]),
  ).toEqual([
    ["agent_prepared_compaction_started", false],
    ["$experiment_exposure", true],
    ["agent_prepared_compaction_started", true],
    ["agent_prepared_compaction_outcome", true],
  ]);
});

it.each(["concise", undefined] as const)(
  "joins a start to its Trigger run beside the compaction ID (variant %s)",
  (variant) => {
    const triggerRunId = "run_cm4x7k2p90001v8l3q5w9z6bt";
    reportPreparedCompactionStart("sample", "run", variant, triggerRunId);
    expect(capture.mock.calls).toEqual([
      [
        "agent_prepared_compaction_started",
        {
          userId: "sample",
          compaction_run_id: "run",
          trigger_run_id: triggerRunId,
          ...(variant && { prepared_prompt_variant: variant }),
          $process_person_profile: false,
        },
        { flush: !variant },
      ],
    ]);
  },
);

it.each([
  undefined,
  "",
  "PRIVATE_RUN_CANARY",
  { toString: () => "run_cm4x7k2p90001v8l3q5w9z6bt" } as unknown as string,
  "run_tooshort",
  `run_${"a".repeat(33)}`,
  "run_cm4x7k2p90001v8l3q5w9z6bt private",
])("starts without a Trigger run ID when it is %p", (triggerRunId) => {
  reportPreparedCompactionStart("sample", "run", undefined, triggerRunId);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(capture.mock.calls[0][1]).toMatchObject({ compaction_run_id: "run" });
  expect(capture.mock.calls[0][1]).not.toHaveProperty("trigger_run_id");
});

it("reports a provider timeout source only on a confirmed deadline", () => {
  reportPreparedCompaction({
    ...opportunity,
    outcome: "failed",
    required: true,
    timeoutSource: "provider",
  });
  reportPreparedCompaction({ ...opportunity, outcome: "failed" });
  const [timedOut, failed] = capture.mock.calls.map(([, props]) => props);
  expect(timedOut).toMatchObject({
    outcome: "failed",
    timeout_source: "provider",
  });
  expect(failed).not.toHaveProperty("timeout_source");
});

it("reports a failed preparation's closed reason and heading count only where they apply", () => {
  reportPreparedCompaction({
    ...opportunity,
    outcome: "failed",
    failureReason: "missing_sections",
    missingHeadingCount: 2,
  });
  reportPreparedCompaction({
    ...opportunity,
    outcome: "failed",
    failureReason: "stream_error",
    missingHeadingCount: 2,
  });
  reportPreparedCompaction({
    ...opportunity,
    outcome: "stale",
    failureReason: "missing_sections",
    missingHeadingCount: 2,
  });
  reportPreparedCompaction({ ...opportunity, outcome: "unused" });
  const [missing, stream, stale, unused] = capture.mock.calls.map(
    ([, props]) => props,
  );
  expect(missing).toMatchObject({
    outcome: "failed",
    failure_reason: "missing_sections",
    missing_heading_count: 2,
  });
  expect(stream).toMatchObject({ failure_reason: "stream_error" });
  expect(stream).not.toHaveProperty("missing_heading_count");
  for (const props of [stale, unused]) {
    expect(props).not.toHaveProperty("failure_reason");
    expect(props).not.toHaveProperty("missing_heading_count");
  }
});
