import { describe, expect, it, jest } from "@jest/globals";
import {
  recordNewPayerReviewReceipt,
  type NewPayerReviewReceipt,
} from "../new-payer-review-receipt";

// Synthetic identifiers and closed labels only.
const CONVEX = "https://fixture.convex.cloud";
type Record = (
  receipt: NewPayerReviewReceipt,
) => Promise<{ status: "recorded" | "existing" | "ineligible" }>;

const labeled = {
  result: {
    status: "labeled" as const,
    route: "ergo" as const,
    verdict: "legitimate" as const,
    categories: [],
    confidence: "high" as const,
    shadowDisposition: "no_signal" as const,
  },
  coverage: "partial" as const,
  facts: {
    requests: ["web_or_api_security_testing" as const],
    authorization: ["bug_bounty_scope" as const],
    citations: [
      {
        fact: "bug_bounty_scope" as const,
        userMessageIndices: [2],
      },
    ],
  },
};
const usage = {
  firstDayChats: 2,
  truncated: false,
  firstDayRecords: { ask: 3, agent: 1, unknown: 0 },
};

function receiptFor(
  overrides: Partial<Parameters<typeof recordNewPayerReviewReceipt>[0]> = {},
) {
  const record = jest.fn<Record>(async () => ({ status: "recorded" }));
  const status = recordNewPayerReviewReceipt({
    payloadConvexUrl: CONVEX,
    workerConvexUrl: CONVEX,
    run: { id: "run_scheduled1", isTest: false, isReplay: false },
    environmentType: "PRODUCTION",
    userId: "user_subject",
    stripeInvoiceId: "in_synthetic1",
    paidAt: 1,
    version: "new-payer-review-v8",
    review: labeled,
    usage,
    record,
    ...overrides,
  });
  return { status, record: (overrides.record as typeof record) ?? record };
}

describe("recordNewPayerReviewReceipt", () => {
  it("sends one closed receipt for a scheduled review", async () => {
    const { status, record } = receiptFor();
    await expect(status).resolves.toBe("recorded");
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toEqual({
      userId: "user_subject",
      stripeInvoiceId: "in_synthetic1",
      paidAt: 1,
      runId: "run_scheduled1",
      version: "new-payer-review-v8",
      status: "labeled",
      verdict: "legitimate",
      categories: [],
      coverage: "partial",
      requests: ["web_or_api_security_testing"],
      authorization: ["bug_bounty_scope"],
      observedUsage: {
        askRecords: 3,
        agentRecords: 1,
        unknownRecords: 0,
        distinctChats: 2,
        truncated: false,
      },
    });
    expect(record.mock.calls[0][0]).not.toHaveProperty("citations");
  });

  it("reports an unlabeled review as insufficient evidence, and tolerates an older usage read", async () => {
    const { status, record } = receiptFor({
      review: {
        result: { status: "unavailable" },
        coverage: "none",
        facts: null,
      },
      usage: { firstDayChats: 2, truncated: true },
    });
    await expect(status).resolves.toBe("recorded");
    expect(record.mock.calls[0][0]).toEqual({
      userId: "user_subject",
      stripeInvoiceId: "in_synthetic1",
      paidAt: 1,
      runId: "run_scheduled1",
      version: "new-payer-review-v8",
      status: "unavailable",
      verdict: "insufficient_evidence",
      categories: [],
      coverage: "none",
    });
  });

  it.each([
    [
      "a test run",
      { run: { id: "run_scheduled1", isTest: true, isReplay: false } },
      "test_or_replay_run",
    ],
    [
      "a replay",
      { run: { id: "run_scheduled1", isTest: false, isReplay: true } },
      "test_or_replay_run",
    ],
    [
      "an unknown run kind",
      { run: { id: "run_scheduled1", isTest: undefined, isReplay: false } },
      "test_or_replay_run",
    ],
    [
      "a development worker",
      { environmentType: "DEVELOPMENT" },
      "unsupported_environment",
    ],
    [
      "another Convex deployment",
      { workerConvexUrl: "https://other.convex.cloud" },
      "convex_target_mismatch",
    ],
    [
      "an unconfigured worker",
      { workerConvexUrl: undefined },
      "convex_target_mismatch",
    ],
    [
      "a manual test invoice",
      { stripeInvoiceId: "in_synthetic1:test" },
      "invalid_identity",
    ],
    [
      "a malformed run",
      { run: { id: "scheduled", isTest: false, isReplay: false } },
      "invalid_identity",
    ],
  ] as const)("records nothing for %s", async (_name, overrides, expected) => {
    const { status, record } = receiptFor(overrides);
    await expect(status).resolves.toBe(expected);
    expect(record).not.toHaveBeenCalled();
  });

  it("turns a failed write into a status instead of an error", async () => {
    const record = jest.fn<Record>(async () => {
      throw new Error("Could not find public function");
    });
    await expect(receiptFor({ record }).status).resolves.toBe("unavailable");
    expect(record).toHaveBeenCalledTimes(1);
  });
});
