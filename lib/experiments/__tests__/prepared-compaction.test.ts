import {
  exposePreparedCompaction,
  getPreparedCompactionVariant,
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
