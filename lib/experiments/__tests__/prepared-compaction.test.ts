import {
  exposePreparedCompaction,
  exposePreparedPrompt,
  getPreparedCompactionVariant,
  getPreparedPromptVariant,
  getPreparationPolicy,
  reportPreparedCompaction,
} from "../prepared-compaction";
import {
  getPostHogFeatureFlagVariantForUser,
  phLogger,
} from "@/lib/posthog/server";

jest.mock("@/lib/posthog/server", () => ({
  getPostHogFeatureFlagVariantForUser: jest.fn(),
  phLogger: { event: jest.fn() },
}));

const assignment = jest.mocked(getPostHogFeatureFlagVariantForUser);
const capture = jest.mocked(phLogger.event);
const opportunity = {
  userId: "sample",
  runId: "run",
  variant: "prepared",
  blockingMs: 0,
  required: false,
} as const;

beforeEach(() => jest.clearAllMocks());

it("keeps unsupported assignments and non-paying users out of the experiment", async () => {
  assignment.mockResolvedValue("prepared");
  expect(await getPreparedCompactionVariant("sample", "free")).toBeUndefined();
  expect(assignment).not.toHaveBeenCalled();
  assignment.mockResolvedValue("unexpected");
  expect(await getPreparedCompactionVariant("sample", "pro")).toBeUndefined();
  expect(capture).not.toHaveBeenCalled();
});

it.each(["control", "prepared"] as const)(
  "attributes %s only at an actual opportunity",
  async (variant) => {
    assignment.mockResolvedValue(variant);
    expect(await getPreparedCompactionVariant("sample", "pro")).toBe(variant);
    expect(assignment).toHaveBeenCalledWith(
      "agent-prepared-compaction-v2",
      "sample",
      expect.objectContaining({ sendFeatureFlagEvents: false }),
    );
    expect(capture).not.toHaveBeenCalled();
    exposePreparedCompaction("sample", variant, "run");
    expect(capture).toHaveBeenCalledWith(
      "$experiment_exposure",
      expect.objectContaining({
        $feature_flag: "agent-prepared-compaction-v2",
        $feature_flag_response: variant,
        compaction_run_id: "run",
      }),
    );
  },
);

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

it("counts a deferred opportunity once per flag and distinguishes no request from missing usage", async () => {
  assignment.mockResolvedValueOnce("predictive");
  const policy = await getPreparationPolicy("sample", "pro");
  expect(assignment).toHaveBeenCalledWith(
    "agent-prepared-compaction-v3",
    "sample",
    expect.objectContaining({ sendFeatureFlagEvents: false }),
  );
  expect(capture).not.toHaveBeenCalled();
  exposePreparedCompaction("sample", "prepared", "run", policy);
  expect(
    capture.mock.calls.map(([event, props]) => [
      event,
      props?.$feature_flag,
      props?.$feature_flag_response,
    ]),
  ).toEqual([
    ["$experiment_exposure", "agent-prepared-compaction-v2", "prepared"],
    ["$experiment_exposure", "agent-prepared-compaction-v3", "predictive"],
  ]);
  reportPreparedCompaction({ ...opportunity, policy, outcome: "skipped" });
  reportPreparedCompaction({
    ...opportunity,
    policy,
    outcome: "timeout",
    required: true,
  });
  expect(
    capture.mock.calls
      .slice(2)
      .map(([, props]) => [
        props?.preparation_policy,
        props?.preparation_started,
        props?.discarded_cost_dollars,
      ]),
  ).toEqual([
    ["predictive", false, 0],
    ["predictive", true, null],
  ]);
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

  exposePreparedPrompt("sample", "concise", "run");
  reportPreparedCompaction({
    ...opportunity,
    promptVariant: "concise",
    outcome: "adopted",
  });
  reportPreparedCompaction({ ...opportunity, outcome: "skipped" });
  const [exposure, started, skipped] = capture.mock.calls;
  expect(exposure).toEqual([
    "$experiment_exposure",
    expect.objectContaining({
      $feature_flag: "agent-prepared-brief-v1",
      $feature_flag_response: "concise",
      compaction_run_id: "run",
    }),
  ]);
  // A prompt exposure never doubles as a V2 or policy exposure.
  expect(exposure[1]).not.toHaveProperty(
    "$feature/agent-prepared-compaction-v2",
  );
  expect(started[1]).toMatchObject({
    prepared_prompt_variant: "concise",
    "$feature/agent-prepared-brief-v1": "concise",
    "$feature/agent-prepared-compaction-v2": "prepared",
  });
  expect(skipped[1]).not.toHaveProperty("prepared_prompt_variant");
  expect(skipped[1]).not.toHaveProperty("$feature/agent-prepared-brief-v1");
});

it("reports a provider timeout source for an immediate V2 preparation without a policy", () => {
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
  expect(timedOut).not.toHaveProperty("preparation_policy");
  expect(failed).not.toHaveProperty("timeout_source");
});
