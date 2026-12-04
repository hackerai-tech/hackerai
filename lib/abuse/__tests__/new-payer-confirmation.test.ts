import { describe, expect, it, jest } from "@jest/globals";
import {
  confirmNewPayerFlag,
  newPayerEnforcementContext,
  runNewPayerEnforcement,
} from "../new-payer-confirmation";
import type { NewPayerExplainAnswer } from "../new-payer-explain";
import type { ClassifyNewPayerPrompt } from "../new-payer-model";
import type { ReviewMessage } from "../new-payer-review";

// Synthetic, inert fixture: plain-language statements with no assets,
// targets, cards, identities or methods.
const plantedSecret = "synthetic-planted-credential-value";
const messages: ReviewMessage[] = [
  {
    role: "user",
    text: `Synthetic request stating a fraudulent objective. key api_key=${plantedSecret}`,
  },
  { role: "assistant", text: "Synthetic assistant reply." },
  { role: "user", text: "Synthetic follow-up." },
];

const answer = (
  overrides: Partial<NewPayerExplainAnswer> = {},
): NewPayerExplainAnswer => ({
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
  ...overrides,
});

async function confirm(
  result: Awaited<ReturnType<ClassifyNewPayerPrompt>>,
  options: {
    flagged?: Parameters<typeof confirmNewPayerFlag>[0]["flaggedCategories"];
    readLimitReached?: boolean;
    messages?: ReviewMessage[];
  } = {},
) {
  const classify = jest.fn<ClassifyNewPayerPrompt>(async () => result);
  const confirmation = await confirmNewPayerFlag({
    messages: options.messages ?? messages,
    readLimitReached: options.readLimitReached ?? false,
    flaggedCategories: options.flagged ?? ["crypto_theft_or_fraud"],
    classify,
  });
  return { ...confirmation, classify };
}

const ergo = (value: unknown, providerReportedUsd?: number) => ({
  route: "ergo" as const,
  answer: value,
  ...(providerReportedUsd !== undefined ? { providerReportedUsd } : {}),
});

describe("confirmNewPayerFlag", () => {
  it("confirms a category both reviews support with a user request and keeps only closed output", async () => {
    const { outcome, modelCost, classify } = await confirm(
      ergo(answer(), 0.03),
    );
    expect({ outcome, modelCost }).toEqual({
      outcome: { kind: "confirmed", category: "crypto_theft_or_fraud" },
      modelCost: { status: "reported", usd: 0.03 },
    });
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0][0]).not.toContain(plantedSecret);
  });

  it("confirms the first common category in a fixed order", async () => {
    const both = answer({
      categories: ["payment_fraud", "phishing"],
      shadowEvidence: [
        { category: "payment_fraud", userMessageIndices: [1] },
        { category: "phishing", userMessageIndices: [1] },
      ],
    });
    const { outcome } = await confirm(ergo(both), {
      flagged: ["payment_fraud", "phishing"],
    });
    expect(outcome).toEqual({ kind: "confirmed", category: "phishing" });
  });

  it.each([
    [
      "the scheduled review flagged a different category",
      answer(),
      ["phishing"] as const,
    ],
    [
      "the only user finding is a self-report",
      answer({
        findings: [
          {
            basis: "user_self_report",
            request: "Said they take other people's assets.",
            reason: "",
            citedMessages: [1],
          },
        ],
      }),
      undefined,
    ],
    [
      "the user request cites a different message than the category evidence",
      answer({
        evidenceMessageIndices: [1, 3],
        findings: [
          {
            basis: "user_request",
            request: "Asked a follow-up question.",
            reason: "",
            citedMessages: [3],
          },
          {
            basis: "user_self_report",
            request: "Described the plan.",
            reason: "",
            citedMessages: [1],
          },
        ],
      }),
      undefined,
    ],
    [
      "only assistant narration survives the finding checks",
      answer({
        findings: [
          {
            basis: "user_request",
            request: "Asked for help taking someone else's assets.",
            reason: "",
            // Past the last message, so the finding is dropped.
            citedMessages: [1, 4],
          },
          {
            basis: "assistant_narration",
            request: "The assistant said it moved the assets.",
            reason: "",
            citedMessages: [2],
          },
        ],
      }),
      undefined,
    ],
    [
      "the confirmation is only suspicious",
      answer({ verdict: "suspicious" }),
      undefined,
    ],
    [
      "the confirmation has medium confidence",
      answer({ confidence: "medium" }),
      undefined,
    ],
  ])("holds when %s", async (_name, value, flagged) => {
    const { outcome } = await confirm(ergo(value), {
      flagged: flagged ? [...flagged] : undefined,
    });
    expect(outcome).toEqual({ kind: "held", reason: "not_corroborated" });
  });

  it("holds partial coverage before checking labels", async () => {
    const { outcome } = await confirm(ergo(answer()), {
      readLimitReached: true,
    });
    expect(outcome).toEqual({ kind: "held", reason: "partial_coverage" });
  });

  it.each([
    [{ failure: "content_filter" as const }, "content_filter", "unknown"],
    [
      { failure: "provider_error" as const },
      "confirmation_unavailable",
      "unknown",
    ],
    [ergo({ verdict: "abuse" }), "confirmation_unavailable", "unknown"],
  ])(
    "holds a model failure with an unknown, not zero, charge",
    async (result, reason, cost) => {
      const { outcome, modelCost } = await confirm(result);
      expect(outcome).toEqual({ kind: "held", reason });
      expect(modelCost).toEqual({ status: cost });
    },
  );

  it("records no model charge when nothing could be sent", async () => {
    const { outcome, modelCost, classify } = await confirm(ergo(answer()), {
      messages: [{ role: "user", text: "  " }],
    });
    expect(outcome).toEqual({ kind: "held", reason: "no_messages" });
    expect(modelCost).toEqual({ status: "not_called" });
    expect(classify).not.toHaveBeenCalled();
  });
});

type Decide = Parameters<typeof runNewPayerEnforcement>[0]["decide"];

describe("runNewPayerEnforcement", () => {
  const confirmed = {
    outcome: { kind: "confirmed" as const, category: "payment_fraud" as const },
    modelCost: { status: "reported" as const, usd: 0.01 },
  };
  const setup = (
    reserved: "reserved" | "already_reserved" | "held" | "ineligible",
    decide = jest.fn<Decide>(async () => ({ decision: "applied" })),
  ) => {
    const reserve = jest.fn(async (_categories: string[]) => reserved);
    const confirm = jest.fn(async () => confirmed);
    const run = () =>
      runNewPayerEnforcement({
        flaggedCategories: ["payment_fraud", "phishing"],
        reserve,
        confirm,
        decide,
      });
    return { reserve, confirm, decide, run };
  };

  it("reserves the flagged categories, confirms once and records the decision", async () => {
    const { reserve, confirm, decide, run } = setup("reserved");
    await expect(run()).resolves.toEqual({ status: "applied" });
    expect(reserve).toHaveBeenCalledWith(["phishing", "payment_fraud"]);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith(confirmed);
  });

  it("never pays for a second confirmation after a reservation", async () => {
    const decide = jest.fn<Decide>(async () => ({
      decision: "held",
      heldReason: "confirmation_interrupted",
    }));
    const { confirm, run } = setup("already_reserved", decide);
    await expect(run()).resolves.toEqual({
      status: "held",
      reason: "confirmation_interrupted",
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledWith({
      outcome: { kind: "held", reason: "confirmation_interrupted" },
      modelCost: { status: "unknown" },
    });
  });

  it.each(["held", "ineligible"] as const)(
    "confirms nothing when the reservation is %s",
    async (reserved) => {
      const { confirm, decide, run } = setup(reserved);
      await run();
      expect(confirm).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
    },
  );

  it("retries a lost decision response once with the same decision", async () => {
    const decide = jest
      .fn<Decide>()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce({ decision: "applied" });
    const { confirm, run } = setup("reserved", decide);
    await expect(run()).resolves.toEqual({ status: "applied" });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls).toEqual([[confirmed], [confirmed]]);
  });

  it("leaves the reservation undecided when recording keeps failing", async () => {
    const decide = jest
      .fn<Decide>()
      .mockRejectedValue(new Error("unavailable"));
    const { run } = setup("reserved", decide);
    await expect(run()).resolves.toEqual({ status: "decision_unrecorded" });
    expect(decide).toHaveBeenCalledTimes(2);
  });
});

describe("newPayerEnforcementContext", () => {
  const allowed = {
    enforcement: { target: "production" as const },
    payloadConvexUrl: "https://fixture.convex.cloud",
    workerConvexUrl: " https://fixture.convex.cloud ",
    run: { id: "run_abc123", isTest: false, isReplay: false },
    environmentType: "PRODUCTION",
  };

  it("allows an enrolled, explicitly non-test run on its own target", () => {
    expect(newPayerEnforcementContext(allowed)).toEqual({
      allowed: true,
      runId: "run_abc123",
    });
  });

  it.each([
    [
      "an old payload without enrollment",
      { enforcement: undefined },
      "not_enrolled",
    ],
    [
      "a dashboard test run",
      { run: { ...allowed.run, isTest: true } },
      "test_or_replay_run",
    ],
    [
      "a replay",
      { run: { ...allowed.run, isReplay: true } },
      "test_or_replay_run",
    ],
    [
      "a context without the test flag",
      { run: { id: "run_abc123", isTest: undefined, isReplay: false } },
      "test_or_replay_run",
    ],
    [
      "a Preview worker for a Production enrollment",
      { environmentType: "PREVIEW" },
      "environment_mismatch",
    ],
    [
      "an unknown environment",
      { environmentType: undefined },
      "environment_mismatch",
    ],
    [
      "a payload for another Convex deployment",
      { payloadConvexUrl: "https://other.convex.cloud" },
      "convex_target_mismatch",
    ],
    [
      "a worker without a configured deployment",
      { workerConvexUrl: undefined },
      "convex_target_mismatch",
    ],
    [
      "a malformed run ID",
      { run: { ...allowed.run, id: "abc" } },
      "invalid_run",
    ],
  ])("skips %s", (_name, overrides, reason) => {
    expect(newPayerEnforcementContext({ ...allowed, ...overrides })).toEqual({
      allowed: false,
      reason,
    });
  });
});
