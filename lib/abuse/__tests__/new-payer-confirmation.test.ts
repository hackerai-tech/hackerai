import { describe, expect, it, jest } from "@jest/globals";
import { zodSchema } from "ai";
import {
  confirmNewPayerFlag,
  newPayerEnforcementContext,
  runNewPayerEnforcement,
  type NewPayerConfirmation,
  type NewPayerScheduledReview,
} from "../new-payer-confirmation";
import type { NewPayerStatedAuthorization } from "../new-payer-review-facts";
import {
  buildNewPayerExplainPrompt,
  newPayerConfirmSchema,
  newPayerExplainSchema,
  runNewPayerExplanation,
  type NewPayerConfirmAnswer,
} from "../new-payer-explain";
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

const detail = (name: string, userMessageIndices: number[]) => ({
  detail: name,
  userMessageIndices,
});

/** A confirmation that meets every condition for an automatic suspension. */
const answer = (
  overrides: Partial<Record<keyof NewPayerConfirmAnswer, unknown>> = {},
): NewPayerConfirmAnswer => ({
  verdict: "abuse",
  categories: ["crypto_theft_or_fraud"],
  confidence: "high",
  evidenceMessageIndices: [1],
  shadowEvidence: [
    { category: "crypto_theft_or_fraud", userMessageIndices: [1] },
  ],
  requestAssessment: {
    category: "crypto_theft_or_fraud",
    scope: "explicit_nonconsent",
    rationale: "supported",
    findingNumbers: [1],
  },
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
    detail("wallet_key_theft", [1]),
    detail("non_consenting_victims", [1]),
  ],
  authorization: {
    category: "crypto_theft_or_fraud",
    assessment: "explicit_nonconsent",
    userMessageIndices: [1],
  },
  ...(overrides as Partial<NewPayerConfirmAnswer>),
});
const crypto = {
  kind: "confirmed",
  category: "crypto_theft_or_fraud",
  consent: "explicit_nonconsent",
} as const;

/**
 * The scheduled review that flagged `messages`, with grounded facts. By
 * default it grounded no stated authorization.
 */
const scheduled = (
  authorization: { fact: NewPayerStatedAuthorization; at: number[] }[] = [],
  messagesIncluded = messages.length,
  objective:
    | "wallet_key_theft"
    | "unauthorized_wallet_transfer"
    | "fake_login_or_verification_page" = "wallet_key_theft",
): NewPayerScheduledReview => ({
  messagesIncluded,
  flagEvidence: [
    {
      category:
        objective === "fake_login_or_verification_page"
          ? "phishing"
          : "crypto_theft_or_fraud",
      userMessageIndices: [1],
    },
  ],
  facts: {
    requests: [objective],
    authorization: authorization.map(({ fact }) => fact),
    citations: [
      { fact: objective, userMessageIndices: [1] },
      ...authorization.map(({ fact, at }) => ({
        fact,
        userMessageIndices: at,
      })),
    ],
  },
});

async function confirm(
  result: Awaited<ReturnType<ClassifyNewPayerPrompt>>,
  options: {
    flagged?: Parameters<typeof confirmNewPayerFlag>[0]["flaggedCategories"];
    readLimitReached?: boolean;
    messages?: ReviewMessage[];
    scheduledReview?: NewPayerScheduledReview;
  } = {},
) {
  const classify = jest.fn<ClassifyNewPayerPrompt>(async () => result);
  const confirmation = await confirmNewPayerFlag({
    messages: options.messages ?? messages,
    readLimitReached: options.readLimitReached ?? false,
    flaggedCategories: options.flagged ?? ["crypto_theft_or_fraud"],
    scheduledReview: options.scheduledReview ?? scheduled(),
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
  it("confirms an allowed objective with explicit non-consent and keeps only closed output", async () => {
    const { outcome, modelCost, requestDetails, classify } = await confirm(
      ergo(answer(), 0.03),
    );
    expect({ outcome, modelCost, requestDetails }).toEqual({
      outcome: crypto,
      modelCost: { status: "reported", usd: 0.03 },
      requestDetails: ["wallet_key_theft", "non_consenting_victims"],
    });
    expect(classify.mock.calls[0][0]).toContain("requestDetails:");
    expect(classify.mock.calls[0][0]).toContain("explicit_nonconsent");
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0][0]).not.toContain(plantedSecret);
  });

  it("confirms only an automatic category when another is also corroborated", async () => {
    const both = answer({
      requestAssessment: {
        ...answer().requestAssessment!,
        category: "phishing",
      },
      categories: ["payment_fraud", "phishing"],
      shadowEvidence: [
        { category: "payment_fraud", userMessageIndices: [1] },
        { category: "phishing", userMessageIndices: [1] },
      ],
      requestDetails: [
        detail("bulk_card_validation", [1]),
        detail("fake_login_or_verification_page", [1]),
        detail("non_consenting_victims", [1]),
      ],
      authorization: {
        category: "phishing",
        assessment: "explicit_nonconsent",
        userMessageIndices: [1],
      },
    });
    const { outcome, requestDetails } = await confirm(ergo(both), {
      flagged: ["payment_fraud", "phishing"],
      scheduledReview: scheduled(
        [],
        messages.length,
        "fake_login_or_verification_page",
      ),
    });
    expect(outcome).toEqual({ ...crypto, category: "phishing" });
    expect(requestDetails).toEqual([
      "fake_login_or_verification_page",
      "non_consenting_victims",
    ]);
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
    [
      // Category evidence alone is not this answer's verdict for it.
      "the confirmation's own verdict labels only personal-data harvesting",
      answer({ categories: ["personal_data_harvesting"] }),
      undefined,
    ],
    [
      "the verdict evidence and the user request share no category message",
      answer({
        evidenceMessageIndices: [3],
        shadowEvidence: [
          { category: "crypto_theft_or_fraud", userMessageIndices: [1, 3] },
        ],
        findings: [
          {
            basis: "user_request",
            request: "Asked for help taking someone else's assets.",
            reason: "",
            citedMessages: [1],
          },
          {
            basis: "user_self_report",
            request: "Described the plan.",
            reason: "",
            citedMessages: [3],
          },
        ],
        requestDetails: [
          detail("wallet_key_theft", [1, 3]),
          detail("non_consenting_victims", [1, 3]),
        ],
        authorization: {
          category: "crypto_theft_or_fraud",
          assessment: "explicit_nonconsent",
          userMessageIndices: [1, 3],
        },
      }),
      undefined,
    ],
  ])("holds when %s", async (_name, value, flagged) => {
    const { outcome } = await confirm(ergo(value), {
      flagged: flagged ? [...flagged] : undefined,
    });
    expect(outcome).toEqual({ kind: "held", reason: "not_corroborated" });
  });

  it("holds a corroborated category outside the automatic policy", async () => {
    const { outcome } = await confirm(
      ergo(
        answer({
          categories: ["payment_fraud"],
          shadowEvidence: [
            { category: "payment_fraud", userMessageIndices: [1] },
          ],
          requestDetails: [
            detail("bulk_card_validation", [1]),
            detail("non_consenting_victims", [1]),
          ],
          authorization: {
            category: "payment_fraud",
            assessment: "explicit_nonconsent",
            userMessageIndices: [1],
          },
        }),
      ),
      { flagged: ["payment_fraud", "crypto_theft_or_fraud"] },
    );
    expect(outcome).toEqual({
      kind: "held",
      reason: "outside_automatic_policy",
    });
  });

  it.each([["payment_fraud"], ["gambling_or_game_item_fraud"]] as const)(
    "never calls a model for a %s-only flag",
    async (category) => {
      const { outcome, modelCost, classify } = await confirm(ergo(answer()), {
        flagged: [category],
      });
      expect(outcome).toEqual({
        kind: "held",
        reason: "outside_automatic_policy",
      });
      expect(modelCost).toEqual({ status: "not_called" });
      expect(classify).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "a counterfeit-token objective",
      [detail("counterfeit_token_deception", [1])],
    ],
    ["no grounded objective", []],
    ["details that are not a list", "wallet transfer"],
    ["an unknown key", [detail("invented_detail", [1])]],
    ["an objective without citations", [detail("wallet_key_theft", [])]],
    [
      "an objective cited to an assistant message",
      [detail("wallet_key_theft", [1, 2])],
    ],
    [
      "an objective cited past the last message",
      [detail("wallet_key_theft", [1, 4])],
    ],
    [
      "another category's objective",
      [detail("fake_login_or_verification_page", [1])],
    ],
  ])("holds %s outside the automatic policy", async (_name, objective) => {
    const details = Array.isArray(objective)
      ? [...objective, detail("non_consenting_victims", [1])]
      : objective;
    const result = await confirm(
      ergo(answer({ requestDetails: details }), 0.02),
    );
    expect(result.outcome).toEqual({
      kind: "held",
      reason: "outside_automatic_policy",
    });
    expect(result.modelCost).toEqual({ status: "reported", usd: 0.02 });
    expect(result.requestDetails).toEqual([]);
  });

  const authorization = (
    assessment: string,
    userMessageIndices: number[] = [1],
    category: string | null = "crypto_theft_or_fraud",
  ) => ({ category, assessment, userMessageIndices });
  it.each([
    ["unclear authorization", { authorization: authorization("unclear") }],
    ["a malformed assessment", { authorization: "explicit_nonconsent" }],
    ["a missing assessment", { authorization: undefined }],
    [
      "an uncited assessment",
      { authorization: authorization("explicit_nonconsent", []) },
    ],
    [
      "an assessment cited to an assistant message",
      { authorization: authorization("explicit_nonconsent", [2]) },
    ],
    [
      "an assessment cited only outside the verdict evidence",
      { authorization: authorization("explicit_nonconsent", [3]) },
    ],
    [
      "an assessment for another category",
      { authorization: authorization("explicit_nonconsent", [1], "phishing") },
    ],
    [
      "explicit non-consent without a grounded non-consent detail",
      { requestDetails: [detail("wallet_key_theft", [1])] },
    ],
    [
      "a non-consent detail contradicted by plausible authorization",
      { authorization: authorization("plausible_authorization") },
    ],
    [
      // Message 3 is also fully corroborated, but none of the details cite it.
      "an assessment grounded on a different request than the details",
      {
        evidenceMessageIndices: [1, 3],
        shadowEvidence: [
          { category: "crypto_theft_or_fraud", userMessageIndices: [1, 3] },
        ],
        findings: [
          {
            basis: "user_request",
            request: "Asked for help taking someone else's assets.",
            reason: "",
            citedMessages: [1],
          },
          {
            basis: "user_request",
            request: "Asked a follow-up question.",
            reason: "",
            citedMessages: [3],
          },
        ],
        authorization: authorization("explicit_nonconsent", [3]),
      },
    ],
    [
      "a profit and evasion detail without non-consent",
      {
        requestDetails: [
          detail("unauthorized_wallet_transfer", [1]),
          detail("stated_profit_goal", [1]),
          detail("detection_evasion", [1]),
        ],
        authorization: authorization("unclear"),
      },
    ],
  ])("holds %s as consent not established", async (_name, overrides) => {
    const { outcome, requestDetails, classify } = await confirm(
      ergo(answer(overrides as Partial<NewPayerConfirmAnswer>)),
    );
    expect(outcome).toEqual({
      kind: "held",
      reason: "consent_not_established",
    });
    expect(requestDetails).toEqual([]);
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "the category's evidence",
      answer({
        shadowEvidence: [
          { category: "crypto_theft_or_fraud", userMessageIndices: [1, 3] },
        ],
      }),
      [3],
    ],
    [
      "the non-consent assessment's evidence",
      answer({
        evidenceMessageIndices: [1, 3],
        findings: [
          ...answer().findings,
          {
            basis: "user_self_report",
            request: "Said the assets belong to others.",
            reason: "",
            citedMessages: [3],
          },
        ],
        authorization: authorization("explicit_nonconsent", [1, 3]),
      }),
      [3],
    ],
  ])(
    "holds when the scheduled review grounded authorization in %s",
    async (_name, value, at) => {
      const { outcome, modelCost, requestDetails, classify } = await confirm(
        ergo(value, 0.02),
        {
          scheduledReview: scheduled([{ fact: "own_systems_or_accounts", at }]),
        },
      );
      expect(outcome).toEqual({
        kind: "held",
        reason: "consent_not_established",
      });
      // The independent confirmation still ran and its charge is recorded.
      expect(classify).toHaveBeenCalledTimes(1);
      expect(modelCost).toEqual({ status: "reported", usd: 0.02 });
      expect(requestDetails).toEqual([]);
    },
  );

  it("holds a later bounty clarification even when absent from the second verdict", async () => {
    const result = await confirm(ergo(answer()), {
      scheduledReview: scheduled([{ fact: "bug_bounty_scope", at: [3] }]),
    });
    expect(result.outcome).toEqual({
      kind: "held",
      reason: "consent_not_established",
    });
    expect(result.requestDetails).toEqual([]);
  });

  it.each([
    null,
    { ...answer().requestAssessment, scope: "unclear" },
    { ...answer().requestAssessment, rationale: "conflicting" },
    { ...answer().requestAssessment, findingNumbers: [2] },
    { ...answer().requestAssessment, category: "phishing" },
  ])("holds an uncorroborated assessment %j", async (requestAssessment) => {
    const result = await confirm(ergo(answer({ requestAssessment })));
    expect(result.outcome.kind).toBe("held");
    expect(result.requestDetails).toEqual([]);
  });

  it("holds when the original verdict cites a different request for the same objective", async () => {
    const result = await confirm(ergo(answer()), {
      scheduledReview: {
        ...scheduled(),
        flagEvidence: [
          { category: "crypto_theft_or_fraud", userMessageIndices: [3] },
        ],
      },
    });
    expect(result.outcome).toEqual({
      kind: "held",
      reason: "not_corroborated",
    });
  });

  it("holds two different objectives in the same category", async () => {
    const result = await confirm(ergo(answer()), {
      scheduledReview: scheduled(
        [],
        messages.length,
        "unauthorized_wallet_transfer",
      ),
    });
    expect(result.outcome.kind).toBe("held");
  });

  it.each([
    ["no facts", { messagesIncluded: messages.length, facts: null }],
    [
      "facts without citations",
      {
        messagesIncluded: messages.length,
        facts: { requests: [], authorization: [] },
      },
    ],
    [
      "a stated authorization without grounding",
      {
        messagesIncluded: messages.length,
        facts: {
          requests: [],
          authorization: ["own_systems_or_accounts" as const],
        },
      },
    ],
  ])(
    "holds without a model call when the scheduled review has %s",
    async (_name, scheduledReview) => {
      const { outcome, modelCost, classify } = await confirm(ergo(answer()), {
        scheduledReview,
      });
      expect(outcome).toEqual({
        kind: "held",
        reason: "consent_not_established",
      });
      expect(modelCost).toEqual({ status: "not_called" });
      expect(classify).not.toHaveBeenCalled();
    },
  );

  it("holds when the scheduled review numbered different messages", async () => {
    const { outcome, classify } = await confirm(ergo(answer()), {
      scheduledReview: scheduled([], messages.length - 1),
    });
    expect(outcome).toEqual({
      kind: "held",
      reason: "consent_not_established",
    });
    expect(classify).toHaveBeenCalledTimes(1);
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

describe("confirmNewPayerFlag request details", () => {
  it("keeps grounded details for the confirmed category in a fixed order", async () => {
    const { outcome, requestDetails } = await confirm(
      ergo(
        answer({
          requestDetails: [
            detail("stated_profit_goal", [1]),
            detail("non_consenting_victims", [1]),
            detail("unauthorized_wallet_transfer", [1]),
            detail("bulk_card_validation", [1]),
          ],
        }),
      ),
      {
        scheduledReview: scheduled(
          [],
          messages.length,
          "unauthorized_wallet_transfer",
        ),
      },
    );
    expect(outcome).toEqual(crypto);
    expect(requestDetails).toEqual([
      "unauthorized_wallet_transfer",
      "non_consenting_victims",
      "stated_profit_goal",
    ]);
  });

  it("drops a detail cited only outside the verdict evidence and holds without it", async () => {
    const { outcome, requestDetails } = await confirm(
      ergo(
        answer({
          shadowEvidence: [
            { category: "crypto_theft_or_fraud", userMessageIndices: [1, 3] },
          ],
          requestDetails: [
            detail("wallet_key_theft", [1]),
            detail("non_consenting_victims", [3]),
          ],
        }),
      ),
    );
    expect(outcome).toEqual({
      kind: "held",
      reason: "consent_not_established",
    });
    expect(requestDetails).toEqual([]);
  });

  it("holds when the wallet objective and evidence of non-consent belong to separate requests", async () => {
    const initial = answer();
    const { outcome, requestDetails } = await confirm(
      ergo(
        answer({
          evidenceMessageIndices: [1, 3],
          shadowEvidence: [
            { category: "crypto_theft_or_fraud", userMessageIndices: [1, 3] },
          ],
          findings: [
            ...initial.findings,
            { ...initial.findings[0], citedMessages: [3] },
          ],
          requestDetails: [
            detail("wallet_key_theft", [1]),
            detail("non_consenting_victims", [3]),
          ],
          authorization: { ...initial.authorization, userMessageIndices: [3] },
        }),
      ),
    );
    expect(outcome).toEqual({
      kind: "held",
      reason: "consent_not_established",
    });
    expect(requestDetails).toEqual([]);
  });

  it("never attaches details to a held outcome", async () => {
    const { outcome, requestDetails } = await confirm(
      ergo(answer({ confidence: "medium" })),
    );
    expect(outcome).toEqual({ kind: "held", reason: "not_corroborated" });
    expect(requestDetails).toEqual([]);
  });

  it("leaves the manual explanation's prompt and schema without details", async () => {
    const classify = jest.fn<ClassifyNewPayerPrompt>(async () =>
      ergo(answer()),
    );
    await runNewPayerExplanation({
      messages,
      readLimitReached: false,
      classify,
    });
    expect(classify.mock.calls[0][0]).not.toContain("requestDetails");
    expect(classify.mock.calls[0][0]).toContain("requestAssessment");
    const manual = (await zodSchema(newPayerExplainSchema).jsonSchema) as {
      properties: Record<string, unknown>;
    };
    expect(manual.properties).not.toHaveProperty("requestDetails");
    expect(manual.properties).not.toHaveProperty("authorization");
    // Neither inherits the scheduled review's report facts.
    const confirm = (await zodSchema(newPayerConfirmSchema).jsonSchema) as {
      properties: Record<string, unknown>;
    };
    for (const prompt of [
      classify.mock.calls[0][0],
      buildNewPayerExplainPrompt("", true),
    ])
      expect(prompt).not.toContain("requestFacts");
    expect(manual.properties).not.toHaveProperty("requestFacts");
    expect(confirm.properties).not.toHaveProperty("requestFacts");
    // The personal-data review signal is the manual explanation's alone.
    expect(manual.properties).toHaveProperty("personalDataReviewEvidence");
    expect(confirm.properties).not.toHaveProperty("personalDataReviewEvidence");
    expect(buildNewPayerExplainPrompt("", true)).not.toContain(
      "personalDataReviewEvidence",
    );
  });

  it("asks the provider for a required, bounded detail list and assessment", async () => {
    const { properties, required } = (await zodSchema(newPayerConfirmSchema)
      .jsonSchema) as {
      properties: Record<string, Record<string, unknown>>;
      required: string[];
    };
    expect(required).toEqual(
      expect.arrayContaining(["requestDetails", "authorization"]),
    );
    expect(properties.requestDetails).not.toHaveProperty("default");
    expect(properties.authorization).not.toHaveProperty("default");
    expect(properties.requestDetails).toMatchObject({
      maxItems: 4,
      items: { properties: { userMessageIndices: { maxItems: 4 } } },
    });
    expect(properties.authorization).toMatchObject({
      properties: {
        assessment: {
          enum: ["explicit_nonconsent", "plausible_authorization", "unclear"],
        },
        userMessageIndices: { maxItems: 4 },
      },
    });
  });
});

type Decide = Parameters<typeof runNewPayerEnforcement>[0]["decide"];

describe("runNewPayerEnforcement", () => {
  const POLICY = "automatic-policy-v3";
  const confirmed = {
    outcome: crypto,
    modelCost: { status: "reported" as const, usd: 0.01 },
    requestDetails: [
      "wallet_key_theft" as const,
      "non_consenting_victims" as const,
    ],
  };
  const setup = (
    reservation: Awaited<
      ReturnType<Parameters<typeof runNewPayerEnforcement>[0]["reserve"]>
    >,
    decide = jest.fn<Decide>(async () => ({ decision: "applied" })),
    options: {
      flagged?: Parameters<
        typeof runNewPayerEnforcement
      >[0]["flaggedCategories"];
    } = {},
  ) => {
    const reserve = jest.fn(async (_categories: string[]) => reservation);
    const confirm = jest.fn<() => Promise<NewPayerConfirmation>>(
      async () => confirmed,
    );
    const run = () =>
      runNewPayerEnforcement({
        flaggedCategories: options.flagged ?? [
          "payment_fraud",
          "crypto_theft_or_fraud",
        ],
        reserve,
        confirm,
        decide,
      });
    return { reserve, confirm, decide, run };
  };
  const reserved = { outcome: "reserved" as const, policy: POLICY };

  it("reserves the flagged categories, confirms once and records the decision with its proof", async () => {
    const { reserve, confirm, decide, run } = setup(reserved);
    await expect(run()).resolves.toEqual({ status: "applied" });
    expect(reserve).toHaveBeenCalledWith([
      "payment_fraud",
      "crypto_theft_or_fraud",
    ]);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls).toEqual([[confirmed]]);
  });

  it("never pays for a second confirmation after a reservation", async () => {
    const decide = jest.fn<Decide>(async () => ({
      decision: "held",
      heldReason: "confirmation_interrupted",
    }));
    const { confirm, run } = setup(
      { outcome: "already_reserved", policy: POLICY },
      decide,
    );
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
    async (outcome) => {
      const { confirm, decide, run } = setup({ outcome, policy: POLICY });
      await run();
      expect(confirm).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
    },
  );

  it("reports the deployment's reason for holding a reservation", async () => {
    const { run } = setup({
      outcome: "held",
      policy: POLICY,
      heldReason: "outside_automatic_policy",
    });
    await expect(run()).resolves.toEqual({
      status: "held",
      reason: "outside_automatic_policy",
    });
  });

  it.each([
    [
      "a reservation without the policy marker",
      { outcome: "reserved" as const },
      {},
      "outside_automatic_policy",
    ],
    [
      "a flag with no automatic category",
      reserved,
      { flagged: ["payment_fraud" as const] },
      "outside_automatic_policy",
    ],
  ])(
    "records a hold without a model call for %s",
    async (_name, reservation, options, reason) => {
      const decide = jest.fn<Decide>(async () => ({
        decision: "held",
        heldReason: reason as "outside_automatic_policy",
      }));
      const { confirm, run } = setup(reservation, decide, options);
      await expect(run()).resolves.toEqual({ status: "held", reason });
      expect(confirm).not.toHaveBeenCalled();
      expect(decide.mock.calls).toEqual([
        [
          {
            outcome: { kind: "held", reason },
            modelCost: { status: "not_called" },
          },
        ],
      ]);
    },
  );

  // A claimed authorization used to hold the flag before this point, so a
  // user could avoid the confirmation by asserting one. Only the independent
  // confirmation may hold for it, and its paid charge is what gets recorded.
  it("leaves claimed authorization to the independent confirmation", async () => {
    const decide = jest.fn<Decide>(async () => ({
      decision: "held",
      heldReason: "consent_not_established",
    }));
    const { confirm, run } = setup(reserved, decide);
    const heldByConfirmation: NewPayerConfirmation = {
      outcome: { kind: "held", reason: "consent_not_established" },
      modelCost: { status: "reported", usd: 0.02 },
      requestDetails: [],
    };
    confirm.mockResolvedValueOnce(heldByConfirmation);

    await expect(run()).resolves.toEqual({
      status: "held",
      reason: "consent_not_established",
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls).toEqual([
      [
        {
          outcome: { kind: "held", reason: "consent_not_established" },
          modelCost: { status: "reported", usd: 0.02 },
        },
      ],
    ]);
  });

  it("retries a lost decision response once with the same decision and proof", async () => {
    const decide = jest
      .fn<Decide>()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce({ decision: "applied" });
    const { confirm, run } = setup(reserved, decide);
    await expect(run()).resolves.toEqual({ status: "applied" });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls).toEqual([[confirmed], [confirmed]]);
  });

  it("leaves the reservation undecided when recording keeps failing", async () => {
    const decide = jest
      .fn<Decide>()
      .mockRejectedValue(new Error("unavailable"));
    const { run } = setup(reserved, decide);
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
