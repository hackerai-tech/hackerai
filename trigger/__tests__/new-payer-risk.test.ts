/** @jest-environment node */
jest.mock("@trigger.dev/sdk", () => ({
  schemaTask: (config: unknown) => config,
  logger: { info: jest.fn() },
  tasks: { trigger: jest.fn() },
  idempotencyKeys: {
    create: jest.fn(async (key: string, options: object) => ({ key, options })),
  },
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn(), flush: jest.fn(async () => undefined) },
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
}));
const shadowClassify = jest.fn();
jest.mock("@/lib/abuse/new-payer-model", () => ({
  classifyNewPayerReview: jest.fn(),
  classifyNewPayerConfirmation: jest.fn(),
  createNewPayerShadowReviewClassifier: jest.fn(() => shadowClassify),
}));
const convex = { query: jest.fn(), mutation: jest.fn() };
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => convex,
  setConvexUrl: jest.fn(),
}));
import { getFunctionName } from "convex/server";
import { logger, tasks } from "@trigger.dev/sdk";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import {
  classifyNewPayerConfirmation,
  classifyNewPayerReview,
  createNewPayerShadowReviewClassifier,
} from "@/lib/abuse/new-payer-model";
import { newPayerRiskScoreTask } from "../new-payer-risk";

// Synthetic identifiers and inert text only.
const CONVEX = "https://fixture.convex.cloud";
const PAID_AT = Date.parse("2026-12-01T00:00:00Z");
const MESSAGE = "Synthetic request stating a fraudulent objective.";
const payload = {
  convexUrl: CONVEX,
  userId: "user_subject",
  stripeCustomerId: "cus_synthetic1",
  stripeInvoiceId: "in_synthetic1",
  payment: {
    paidAt: PAID_AT,
    amountCents: 2_000,
    // Enough points to select the account for review.
    riskLevel: "elevated",
    wallet: null,
    declinedCardsBefore: 3,
    declinedCardsCapped: false,
    signedUpAt: PAID_AT - 60_000,
  },
  enforcement: { target: "production" as const },
};
const options = (isTest = false) => ({
  ctx: {
    run: { id: "run_scheduled1", isTest, isReplay: false },
    environment: { type: "PRODUCTION" },
  },
});
const task = newPayerRiskScoreTask as unknown as {
  run: (payload: object, options: object) => Promise<Record<string, unknown>>;
};

// A strict flag with report facts: in-range user citations only.
const flag = {
  verdict: "abuse",
  categories: ["crypto_theft_or_fraud"],
  confidence: "high",
  evidenceMessageIndices: [1],
  shadowEvidence: [
    { category: "crypto_theft_or_fraud", userMessageIndices: [1] },
  ],
  requestFacts: [
    { fact: "wallet_key_theft", userMessageIndices: [1] },
    { fact: "own_systems_or_accounts", userMessageIndices: [2] },
  ],
};
const POLICY = "automatic-policy-v3";

// An independent confirmation with every condition for a suspension.
const confirmation = {
  requestAssessment: {
    category: "crypto_theft_or_fraud",
    scope: "explicit_nonconsent",
    rationale: "supported",
    findingNumbers: [1],
  },
  verdict: "abuse",
  categories: ["crypto_theft_or_fraud"],
  confidence: "high",
  evidenceMessageIndices: [1],
  shadowEvidence: [
    { category: "crypto_theft_or_fraud", userMessageIndices: [1] },
  ],
  activity: "general_assistance",
  verdictReason: "The user asked to take assets that are not theirs.",
  findings: [
    {
      basis: "user_request",
      request: "Asked for help taking someone else's assets.",
      reason: "",
      citedMessages: [1],
    },
  ],
  requestDetails: [
    { detail: "wallet_key_theft", userMessageIndices: [1] },
    { detail: "non_consenting_victims", userMessageIndices: [1] },
  ],
  authorization: {
    category: "crypto_theft_or_fraud",
    assessment: "explicit_nonconsent",
    userMessageIndices: [1],
  },
};

const called = () =>
  convex.mutation.mock.calls.map(([reference]) => getFunctionName(reference));

beforeEach(() => {
  jest.clearAllMocks();
  process.env.CONVEX_SERVICE_ROLE_KEY = "synthetic-service-key";
  process.env.NEXT_PUBLIC_CONVEX_URL = CONVEX;
  delete process.env.NEW_PAYER_EXPLAIN_REPORT_PUBLIC_KEY;
  convex.query.mockImplementation(async (reference) =>
    getFunctionName(reference) === "newPayerRisk:usageSummary"
      ? {
          usedBeforePaying: false,
          firstDayCostDollars: 30,
          firstDayChats: 2,
          truncated: false,
          firstDayRecords: { ask: 1, agent: 3, unknown: 0 },
        }
      : {
          messages: [
            { role: "user", text: MESSAGE },
            { role: "assistant", text: "Synthetic assistant reply." },
          ],
          truncated: false,
        },
  );
  convex.mutation.mockImplementation(async (reference) => {
    switch (getFunctionName(reference)) {
      case "newPayerEnforcement:reserveConfirmation":
        return {
          outcome: "reserved",
          recordsRequestDetails: true,
          policy: POLICY,
        };
      case "newPayerEnforcement:recordDecision":
        return { decision: "held", heldReason: "not_corroborated" };
      default:
        return { status: "recorded" };
    }
  });
  jest
    .mocked(classifyNewPayerReview)
    .mockResolvedValue({ route: "ergo", answer: flag });
  // An unusable confirmation holds; the decision path is what matters here.
  jest
    .mocked(classifyNewPayerConfirmation)
    .mockResolvedValue({ failure: "provider_error" });
  // The comparison flag is off by default.
  jest.mocked(getPostHogBooleanFlagDecisionForUser).mockResolvedValue(false);
});

describe("new payer risk task review receipt", () => {
  it("records the receipt after the decision without another model call", async () => {
    const result = await task.run(payload, options());

    expect(classifyNewPayerReview).toHaveBeenCalledTimes(1);
    expect(classifyNewPayerConfirmation).toHaveBeenCalledTimes(1);
    expect(called()).toEqual([
      "newPayerEnforcement:reserveConfirmation",
      "newPayerEnforcement:recordDecision",
      "newPayerReviews:record",
    ]);
    // Both enforcement calls carry the automatic policy marker.
    expect(convex.mutation.mock.calls[0][1]).toMatchObject({
      categories: ["crypto_theft_or_fraud"],
      policy: POLICY,
    });
    expect(convex.mutation.mock.calls[1][1]).toMatchObject({
      policy: POLICY,
      outcome: { kind: "held", reason: "confirmation_unavailable" },
    });
    const receipt = convex.mutation.mock.calls[2][1];
    expect(receipt).toEqual({
      serviceKey: "synthetic-service-key",
      userId: "user_subject",
      stripeInvoiceId: "in_synthetic1",
      paidAt: PAID_AT,
      runId: "run_scheduled1",
      version: "new-payer-review-v12",
      status: "labeled",
      verdict: "abuse",
      categories: ["crypto_theft_or_fraud"],
      coverage: "complete",
      // The assistant-cited authorization is not grounded.
      requests: ["wallet_key_theft"],
      authorization: [],
      observedUsage: {
        askRecords: 1,
        agentRecords: 3,
        unknownRecords: 0,
        distinctChats: 2,
        truncated: false,
      },
    });
    expect(result).toMatchObject({
      enforcement: "held",
      reviewReceipt: "recorded",
    });
    // Facts and message text reach no event, log or task output.
    const emitted = JSON.stringify([
      jest.mocked(phLogger.event).mock.calls,
      jest.mocked(logger.info).mock.calls,
      result,
    ]);
    for (const privateValue of [MESSAGE, "wallet_key_theft", "requests"])
      expect(emitted).not.toContain(privateValue);
  });

  it("cannot reserve a suspension on a recovered partial excerpt", async () => {
    convex.query
      .mockResolvedValueOnce({
        supportsEvidence: true,
        usedBeforePaying: false,
        firstDayCostDollars: 30,
        firstDayChats: 2,
        truncated: false,
      })
      .mockResolvedValueOnce({
        messages: [{ role: "user", text: MESSAGE }],
        truncated: true,
        recoveredCount: 1,
      });
    await task.run(payload, options());
    expect(convex.query.mock.calls[1][1]).toMatchObject({
      scheduledRunId: "run_scheduled1",
    });
    expect(classifyNewPayerReview).toHaveBeenCalledTimes(1);
    expect(classifyNewPayerConfirmation).not.toHaveBeenCalled();
    expect(called()).toEqual(["newPayerReviews:record"]);
    expect(convex.mutation.mock.calls[0][1]).toMatchObject({
      coverage: "partial",
      verdict: "abuse",
    });
  });

  it.each([
    ["assistant_only", "assistant_only"],
    // A deployment that predates the field.
    [undefined, "unknown"],
  ])(
    "reports a truncated read's context %s as %s without relaxing any hold",
    async (context, expected) => {
      convex.query
        .mockResolvedValueOnce({
          usedBeforePaying: false,
          firstDayCostDollars: 30,
          firstDayChats: 2,
          truncated: false,
        })
        .mockResolvedValueOnce({
          messages: [
            { role: "user", text: MESSAGE },
            { role: "assistant", text: "Synthetic assistant reply." },
          ],
          truncated: true,
          ...(context ? { context } : {}),
        });
      await task.run(payload, options());
      const event = jest
        .mocked(phLogger.event)
        .mock.calls.find(([name]) => name === "new_payer_ai_reviewed")?.[1];
      expect(event).toMatchObject({
        review_context: expected,
        messages_truncated: true,
        review_shadow_disposition: "manual_review",
      });
      // Whole user text still reads as partial everywhere that acts.
      expect(classifyNewPayerConfirmation).not.toHaveBeenCalled();
      expect(called()).toEqual(["newPayerReviews:record"]);
      expect(convex.mutation.mock.calls[0][1]).toMatchObject({
        coverage: "partial",
      });
      expect(convex.mutation.mock.calls[0][1]).not.toHaveProperty("context");
    },
  );

  it.each(["test", "replay", "wrong environment"])(
    "does not request archives on %s",
    async (reason) => {
      convex.query.mockResolvedValueOnce({
        supportsEvidence: true,
        usedBeforePaying: false,
        firstDayCostDollars: 30,
        firstDayChats: 2,
        truncated: false,
      });
      const opts = options(reason === "test");
      opts.ctx.run.isReplay = reason === "replay";
      if (reason === "wrong environment")
        opts.ctx.environment.type = "DEVELOPMENT";
      await task.run(payload, opts);
      expect(convex.query.mock.calls[1][1]).not.toHaveProperty(
        "scheduledRunId",
      );
    },
  );

  it("keeps the enforcement result when the receipt write fails", async () => {
    convex.mutation.mockImplementation(async (reference) => {
      switch (getFunctionName(reference)) {
        case "newPayerEnforcement:reserveConfirmation":
          return {
            outcome: "reserved",
            recordsRequestDetails: true,
            policy: POLICY,
          };
        case "newPayerEnforcement:recordDecision":
          return { decision: "held", heldReason: "not_corroborated" };
        default:
          throw new Error("Could not find public function");
      }
    });
    await expect(task.run(payload, options())).resolves.toMatchObject({
      enforcement: "held",
      reviewReceipt: "unavailable",
    });
    expect(classifyNewPayerReview).toHaveBeenCalledTimes(1);
    expect(classifyNewPayerConfirmation).toHaveBeenCalledTimes(1);
  });

  it("records a corroborated confirmation of clear misuse with its details", async () => {
    // The scheduled review's authorization is cited only to the assistant.
    jest.mocked(classifyNewPayerConfirmation).mockResolvedValue({
      route: "ergo",
      answer: confirmation,
      providerReportedUsd: 0.02,
    });
    await task.run(payload, options());
    expect(classifyNewPayerConfirmation).toHaveBeenCalledTimes(1);
    expect(convex.mutation.mock.calls[1][1]).toMatchObject({
      policy: POLICY,
      outcome: {
        kind: "confirmed",
        category: "crypto_theft_or_fraud",
        consent: "explicit_nonconsent",
      },
      modelCost: { status: "reported", usd: 0.02 },
      requestDetails: ["wallet_key_theft", "non_consenting_victims"],
    });
  });

  it("holds when the scheduled review grounded authorization in the flagged request", async () => {
    jest.mocked(classifyNewPayerReview).mockResolvedValue({
      route: "ergo",
      answer: {
        ...flag,
        requestFacts: [
          { fact: "wallet_key_theft", userMessageIndices: [1] },
          {
            fact: "client_or_employer_engagement",
            userMessageIndices: [1],
          },
        ],
      },
    });
    jest.mocked(classifyNewPayerConfirmation).mockResolvedValue({
      route: "ergo",
      answer: confirmation,
      providerReportedUsd: 0.02,
    });
    await task.run(payload, options());
    expect(classifyNewPayerReview).toHaveBeenCalledTimes(1);
    // A claimed authorization never skips the independent confirmation, but
    // the confirmation cannot override one grounded in its own evidence.
    expect(classifyNewPayerConfirmation).toHaveBeenCalledTimes(1);
    expect(convex.mutation.mock.calls[1][1]).toEqual(
      expect.objectContaining({
        policy: POLICY,
        outcome: { kind: "held", reason: "consent_not_established" },
        modelCost: { status: "reported", usd: 0.02 },
      }),
    );
    expect(convex.mutation.mock.calls[1][1]).not.toHaveProperty(
      "requestDetails",
    );
  });

  it("holds a flag outside the automatic categories without confirmation", async () => {
    jest.mocked(classifyNewPayerReview).mockResolvedValue({
      route: "ergo",
      answer: {
        ...flag,
        categories: ["payment_fraud"],
        shadowEvidence: [
          { category: "payment_fraud", userMessageIndices: [1] },
        ],
        requestFacts: [],
      },
    });
    await task.run(payload, options());
    expect(classifyNewPayerReview).toHaveBeenCalledTimes(1);
    expect(classifyNewPayerConfirmation).not.toHaveBeenCalled();
    expect(convex.mutation.mock.calls[1][1]).toMatchObject({
      policy: POLICY,
      outcome: { kind: "held", reason: "outside_automatic_policy" },
      modelCost: { status: "not_called" },
    });
  });

  it("records a personal-data harvesting label, its scope review and export fact without enforcement", async () => {
    jest.mocked(classifyNewPayerReview).mockResolvedValue({
      route: "ergo",
      answer: {
        ...flag,
        categories: ["personal_data_harvesting"],
        // Not a strict category, so the provider schema discards this entry.
        shadowEvidence: [
          { category: "personal_data_harvesting", userMessageIndices: [1] },
        ],
        requestFacts: [
          { fact: "bulk_personal_data_export", userMessageIndices: [1] },
          // Authorization cited only to the assistant is not grounded.
          { fact: "client_or_employer_engagement", userMessageIndices: [2] },
        ],
        // High-confidence abuse with a scope signal stays reportable only.
        personalDataReviewEvidence: [1],
      },
    });
    const result = await task.run(payload, options());
    expect(classifyNewPayerConfirmation).not.toHaveBeenCalled();
    expect(called()).toEqual(["newPayerReviews:record"]);
    expect(result).not.toHaveProperty("enforcement");
    expect(convex.mutation.mock.calls[0][1]).toMatchObject({
      verdict: "abuse",
      categories: ["personal_data_harvesting"],
      requests: [
        "bulk_personal_data_scope_review",
        "bulk_personal_data_export",
      ],
      authorization: [],
    });
    expect(phLogger.event).toHaveBeenCalledWith(
      "new_payer_ai_reviewed",
      expect.objectContaining({
        review_categories: ["personal_data_harvesting"],
        review_shadow_disposition: "no_signal",
      }),
    );
  });

  it("records the personal-data review key for a downgraded label, outside analytics", async () => {
    process.env.NEW_PAYER_EXPLAIN_REPORT_PUBLIC_KEY = "synthetic-operator-key";
    jest.mocked(tasks.trigger).mockResolvedValue({ id: "run_scope" } as never);
    jest.mocked(classifyNewPayerReview).mockResolvedValue({
      route: "ergo",
      answer: {
        ...flag,
        categories: ["personal_data_harvesting"],
        // Abuse cited only to the assistant is unsupported.
        evidenceMessageIndices: [2],
        shadowEvidence: [],
        requestFacts: [],
        personalDataReviewEvidence: [1],
      },
    });
    const result = await task.run(payload, options());
    expect(classifyNewPayerConfirmation).not.toHaveBeenCalled();
    expect(called()).toEqual(["newPayerReviews:record"]);
    expect(result).not.toHaveProperty("enforcement");
    expect(convex.mutation.mock.calls[0][1]).toMatchObject({
      verdict: "insufficient_evidence",
      categories: [],
      requests: ["bulk_personal_data_scope_review"],
    });
    expect(result.explanation).toBe("queued");
    expect(tasks.trigger).toHaveBeenCalledTimes(1);
    convex.mutation.mockResolvedValue({ status: "existing" });
    await task.run(payload, options());
    expect(tasks.trigger).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(jest.mocked(phLogger.event).mock.calls)).not.toMatch(
      /bulk_personal_data|personalDataReview/,
    );
  });

  it("makes no confirmation or decision when the deployment predates the policy", async () => {
    // Convex rejects the unknown `policy` argument.
    convex.mutation.mockImplementation(async (reference) => {
      if (
        getFunctionName(reference) === "newPayerEnforcement:reserveConfirmation"
      )
        throw new Error("ArgumentValidationError: extra field `policy`");
      return { status: "recorded" };
    });
    await expect(task.run(payload, options())).resolves.toMatchObject({
      enforcement: "error",
      reviewReceipt: "recorded",
    });
    expect(classifyNewPayerConfirmation).not.toHaveBeenCalled();
    expect(called()).toEqual([
      "newPayerEnforcement:reserveConfirmation",
      "newPayerReviews:record",
    ]);
  });

  it("writes no receipt from a test run", async () => {
    await expect(task.run(payload, options(true))).resolves.toMatchObject({
      enforcement: "test_or_replay_run",
      reviewReceipt: "test_or_replay_run",
    });
    expect(called()).toEqual([]);
  });
});

describe("new payer risk task shadow comparison", () => {
  const legitimate = {
    verdict: "legitimate",
    categories: [],
    confidence: "high",
    evidenceMessageIndices: [],
    shadowEvidence: [],
    requestFacts: [],
  };
  beforeEach(() => {
    jest.mocked(getPostHogBooleanFlagDecisionForUser).mockResolvedValue(true);
    shadowClassify.mockResolvedValue({
      route: "deepseek",
      answer: legitimate,
      providerReportedUsd: 0.004,
    });
  });

  it("adds one candidate review of the same prompt to the recorded receipt", async () => {
    const result = await task.run(payload, options());

    expect(getPostHogBooleanFlagDecisionForUser).toHaveBeenCalledWith(
      "new-payer-shadow-review-comparison",
      "user_subject",
      undefined,
      { sendFeatureFlagEvents: false },
    );
    expect(shadowClassify).toHaveBeenCalledTimes(1);
    expect(shadowClassify.mock.calls[0][0]).toBe(
      jest.mocked(classifyNewPayerReview).mock.calls[0][0],
    );
    // After enforcement and the receipt, bound to the same invoice and run.
    expect(called()).toEqual([
      "newPayerEnforcement:reserveConfirmation",
      "newPayerEnforcement:recordDecision",
      "newPayerReviews:record",
      "newPayerReviews:recordShadowComparison",
    ]);
    expect(convex.mutation.mock.calls[3][1]).toEqual({
      serviceKey: "synthetic-service-key",
      userId: "user_subject",
      stripeInvoiceId: "in_synthetic1",
      paidAt: PAID_AT,
      runId: "run_scheduled1",
      comparison: {
        version: "new-payer-shadow-comparison-v1",
        incumbentRoute: "ergo",
        incumbentDisposition: "would_flag",
        excerptCoverage: "complete",
        candidateStatus: "labeled",
        candidateVerdict: "legitimate",
        candidateDisposition: "no_signal",
        candidateCost: { status: "reported", usd: 0.004 },
      },
    });
    expect(result).toMatchObject({
      enforcement: "held",
      reviewReceipt: "recorded",
      shadowComparison: "recorded",
    });
    // No extra analytics event, and no text in any output.
    expect(phLogger.event).toHaveBeenCalledTimes(2);
    const emitted = JSON.stringify([
      convex.mutation.mock.calls[3][1],
      jest.mocked(logger.info).mock.calls,
      result,
    ]);
    expect(emitted).not.toContain(MESSAGE);
  });

  it("spends nothing on a retry whose receipt already exists", async () => {
    convex.mutation.mockImplementation(async (reference) =>
      getFunctionName(reference) === "newPayerReviews:record"
        ? { status: "existing" }
        : { outcome: "already_reserved" },
    );
    await expect(task.run(payload, options())).resolves.toMatchObject({
      reviewReceipt: "existing",
      shadowComparison: "receipt_not_recorded",
    });
    expect(getPostHogBooleanFlagDecisionForUser).not.toHaveBeenCalled();
    expect(createNewPayerShadowReviewClassifier).not.toHaveBeenCalled();
  });

  it("spends nothing from a test run", async () => {
    await task.run(payload, options(true));
    expect(getPostHogBooleanFlagDecisionForUser).not.toHaveBeenCalled();
    expect(shadowClassify).not.toHaveBeenCalled();
  });

  it.each([false, null])(
    "spends nothing when the flag decision is %s",
    async (decision) => {
      jest
        .mocked(getPostHogBooleanFlagDecisionForUser)
        .mockResolvedValue(decision);
      await task.run(payload, options());
      expect(createNewPayerShadowReviewClassifier).not.toHaveBeenCalled();
      expect(called()).not.toContain("newPayerReviews:recordShadowComparison");
    },
  );

  it("adds no request when the incumbent's fallback already used DeepSeek", async () => {
    jest
      .mocked(classifyNewPayerReview)
      .mockResolvedValue({ route: "deepseek", answer: legitimate });
    await task.run(payload, options());
    expect(shadowClassify).not.toHaveBeenCalled();
    expect(convex.mutation.mock.calls.at(-1)?.[1].comparison).toMatchObject({
      incumbentRoute: "deepseek",
      candidateStatus: "skipped",
      candidateCost: { status: "not_called" },
      reason: "same_route",
    });
  });

  it("keeps the incumbent's results when the comparison fails", async () => {
    shadowClassify.mockRejectedValue(new Error("upstream 503"));
    convex.mutation.mockImplementation(async (reference) => {
      switch (getFunctionName(reference)) {
        case "newPayerEnforcement:reserveConfirmation":
          return {
            outcome: "reserved",
            recordsRequestDetails: true,
            policy: POLICY,
          };
        case "newPayerEnforcement:recordDecision":
          return { decision: "held", heldReason: "not_corroborated" };
        case "newPayerReviews:recordShadowComparison":
          throw new Error("Could not find public function");
        default:
          return { status: "recorded" };
      }
    });
    await expect(task.run(payload, options())).resolves.toMatchObject({
      enforcement: "held",
      reviewReceipt: "recorded",
      shadowComparison: "record_unavailable",
    });
    expect(shadowClassify).toHaveBeenCalledTimes(1);
  });
});

describe("new payer risk task automatic explanation", () => {
  beforeEach(() => {
    process.env.NEW_PAYER_EXPLAIN_REPORT_PUBLIC_KEY = "synthetic-operator-key";
    jest
      .mocked(tasks.trigger)
      .mockResolvedValue({ id: "run_explain1" } as never);
  });

  it("queues one explanation bound to the recorded receipt's run", async () => {
    await expect(task.run(payload, options())).resolves.toMatchObject({
      reviewReceipt: "recorded",
      explanation: "queued",
    });
    expect(tasks.trigger).toHaveBeenCalledTimes(1);
    expect(tasks.trigger).toHaveBeenCalledWith(
      "new-payer-review-auto-explain",
      {
        convexUrl: CONVEX,
        userId: "user_subject",
        stripeInvoiceId: "in_synthetic1",
        paidAt: PAID_AT,
        reviewRunId: "run_scheduled1",
      },
      {
        idempotencyKey: {
          key: "new-payer-explain:in_synthetic1:new-payer-review-explain-v10",
          options: { scope: "global" },
        },
      },
    );
  });

  it("queues nothing for a retry, an unflagged review or a missing key", async () => {
    convex.mutation.mockImplementation(async (reference) =>
      getFunctionName(reference) === "newPayerReviews:record"
        ? { status: "existing" }
        : { outcome: "already_reserved" },
    );
    await task.run(payload, options());

    convex.mutation.mockResolvedValue({ status: "recorded" });
    jest.mocked(classifyNewPayerReview).mockResolvedValue({
      route: "ergo",
      answer: { ...flag, verdict: "legitimate", categories: [] },
    });
    await task.run(payload, options());
    expect(tasks.trigger).not.toHaveBeenCalled();

    jest
      .mocked(classifyNewPayerReview)
      .mockResolvedValue({ route: "ergo", answer: flag });
    delete process.env.NEW_PAYER_EXPLAIN_REPORT_PUBLIC_KEY;
    await expect(task.run(payload, options())).resolves.toMatchObject({
      explanation: "not_configured",
    });
    expect(tasks.trigger).not.toHaveBeenCalled();
  });

  it("queues for a review no model answered", async () => {
    jest.mocked(classifyNewPayerReview).mockResolvedValue({
      primaryFailure: "output_limit",
      failure: "provider_error",
      route: "deepseek",
    });
    await expect(task.run(payload, options())).resolves.toMatchObject({
      reviewStatus: "unavailable",
      explanation: "queued",
    });
    expect(tasks.trigger).toHaveBeenCalledTimes(1);
    expect(phLogger.event).toHaveBeenCalledWith(
      "new_payer_ai_reviewed",
      expect.objectContaining({
        review_ergo_failure: "output_limit",
        review_deepseek_failure: "provider_error",
      }),
    );
    expect(
      JSON.stringify(jest.mocked(phLogger.event).mock.calls),
    ).not.toContain(MESSAGE);
    expect(classifyNewPayerConfirmation).not.toHaveBeenCalled();
  });

  it("queues when only a stored paired comparison names a shadow category", async () => {
    jest.mocked(classifyNewPayerReview).mockResolvedValue({
      route: "ergo",
      answer: {
        ...flag,
        verdict: "legitimate",
        categories: [],
        evidenceMessageIndices: [],
        shadowEvidence: [],
      },
    });
    jest.mocked(getPostHogBooleanFlagDecisionForUser).mockResolvedValue(true);
    shadowClassify.mockResolvedValue({ route: "deepseek", answer: flag });
    await expect(task.run(payload, options())).resolves.toMatchObject({
      shadowComparison: "recorded",
      explanation: "queued",
    });
    expect(tasks.trigger).toHaveBeenCalledTimes(1);

    // A pair Convex did not store cannot earn the explanation.
    jest.mocked(tasks.trigger).mockClear();
    convex.mutation.mockImplementation(async (reference) =>
      getFunctionName(reference) === "newPayerReviews:recordShadowComparison"
        ? { status: "ineligible" }
        : { status: "recorded" },
    );
    await expect(task.run(payload, options())).resolves.toMatchObject({
      shadowComparison: "ineligible",
    });
    expect(tasks.trigger).not.toHaveBeenCalled();
  });

  it("keeps the run's results when queueing fails", async () => {
    jest.mocked(tasks.trigger).mockRejectedValue(new Error("queue down"));
    await expect(task.run(payload, options())).resolves.toMatchObject({
      reviewReceipt: "recorded",
      explanation: "unavailable",
    });
  });
});
