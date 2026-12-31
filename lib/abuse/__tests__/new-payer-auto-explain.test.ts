/** @jest-environment node */
import { generateKeyPairSync } from "node:crypto";
import {
  runNewPayerAutoExplanation,
  wantsNewPayerAutoExplanation,
} from "../new-payer-auto-explain";
import type { NewPayerExplainOutput } from "../new-payer-explain";

// Synthetic identifiers and inert text only.
const CONVEX = "https://fixture.convex.cloud";
const payload = {
  convexUrl: CONVEX,
  userId: "user_subject",
  stripeInvoiceId: "in_synthetic1",
  paidAt: Date.parse("2026-12-01T00:00:00Z"),
  reviewRunId: "run_scheduled1",
};
const publicKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "der" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).publicKey.toString("base64");
const sealed = {
  version: "sealed-report-v1",
  wrappedKey: "k",
  iv: "i",
  tag: "t",
  ciphertext: "c",
} as const;
const output: NewPayerExplainOutput = {
  version: "new-payer-review-explain-v10",
  status: "sealed",
  coverage: "complete",
  providerReportedUsd: 0.03,
  report: sealed,
};

function setup(overrides: Partial<Parameters<typeof run>[0]> = {}) {
  const read = jest.fn(async () => ({
    messages: [{ role: "user" as const, text: "Synthetic request." }],
    truncated: false,
    context: "complete",
  }));
  const explain = jest.fn(async () => output);
  const record = jest.fn(async () => ({ status: "recorded" as const }));
  const args = {
    payload,
    workerConvexUrl: CONVEX,
    run: { isTest: false, isReplay: false },
    environmentType: "PRODUCTION",
    publicKey,
    read,
    explain,
    record,
    ...overrides,
  };
  return { args, read, explain, record };
}
const run = runNewPayerAutoExplanation;

describe("automatic new payer explanation", () => {
  it("records the sealed output, with no plaintext, against the review run", async () => {
    const { args, explain, record } = setup();
    await expect(run(args)).resolves.toEqual({
      status: "recorded",
      explanation: "sealed",
    });
    expect(explain).toHaveBeenCalledWith(
      expect.objectContaining({
        readLimitReached: false,
        readContext: "complete",
      }),
    );
    expect(record).toHaveBeenCalledWith({
      version: "new-payer-review-explain-v10",
      status: "sealed",
      coverage: "complete",
      providerReportedUsd: 0.03,
      report: sealed,
    });
  });

  it.each([
    [
      "a test run",
      { run: { isTest: true, isReplay: false } },
      "test_or_replay_run",
    ],
    [
      "a replay",
      { run: { isTest: false, isReplay: true } },
      "test_or_replay_run",
    ],
    [
      "a development worker",
      { environmentType: "DEVELOPMENT" },
      "unsupported_environment",
    ],
    [
      "another deployment",
      { workerConvexUrl: "https://other.convex.cloud" },
      "convex_target_mismatch",
    ],
    [
      "a synthetic invoice",
      { payload: { ...payload, stripeInvoiceId: "in_x:test" } },
      "invalid_identity",
    ],
    ["no operator key", { publicKey: undefined }, "not_configured"],
    ["a malformed operator key", { publicKey: "not-a-key" }, "not_configured"],
  ] as const)(
    "reads and spends nothing for %s",
    async (_name, override, status) => {
      const { args, read, explain, record } = setup(override);
      await expect(run(args)).resolves.toEqual({ status });
      expect(read).not.toHaveBeenCalled();
      expect(explain).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    },
  );

  it("keeps a closed status when the write fails", async () => {
    const { args } = setup({
      record: jest.fn(async () => {
        throw new Error("Could not find public function");
      }),
    });
    await expect(run(args)).resolves.toEqual({
      status: "unavailable",
      explanation: "sealed",
    });
  });

  it.each([
    ["would_flag", "recorded", true],
    ["manual_review", "recorded", true],
    ["no_signal", "recorded", false],
    ["would_flag", "existing", false],
    ["would_flag", "test_or_replay_run", false],
  ] as const)(
    "queues for a %s review whose receipt is %s: %s",
    (shadowDisposition, receipt, expected) => {
      expect(
        wantsNewPayerAutoExplanation(receipt, {
          status: "labeled",
          route: "ergo",
          shadowDisposition,
          verdict: "abuse",
          categories: ["phishing"],
          confidence: "high",
        }),
      ).toBe(expected);
    },
  );

  it.each([
    ["unavailable", true],
    ["content_filter", true],
    ["no_messages", false],
    ["redaction_failed", false],
  ] as const)("queues for an unanswered %s review: %s", (status, expected) => {
    expect(wantsNewPayerAutoExplanation("recorded", { status })).toBe(expected);
    expect(wantsNewPayerAutoExplanation("existing", { status })).toBe(false);
  });

  it.each([
    ["manual_review", true],
    ["would_flag", true],
    ["no_signal", false],
    ["none", false],
    [undefined, false],
  ] as const)(
    "queues for a clean review whose stored pair is %s: %s",
    (pairedCandidate, expected) => {
      expect(
        wantsNewPayerAutoExplanation(
          "recorded",
          {
            status: "labeled",
            route: "ergo",
            shadowDisposition: "no_signal",
            verdict: "legitimate",
            categories: [],
            confidence: "high",
          },
          pairedCandidate,
        ),
      ).toBe(expected);
    },
  );
});
