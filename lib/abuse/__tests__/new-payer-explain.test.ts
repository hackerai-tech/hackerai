import { describe, expect, it, jest } from "@jest/globals";
import { generateKeyPairSync } from "node:crypto";
import {
  explainNewPayer,
  newPayerReviewExplainPayloadSchema,
  type NewPayerExplainAnswer,
  type NewPayerExplanationReport,
} from "../new-payer-explain";
import type { ClassifyNewPayerPrompt } from "../new-payer-model";
import type { ReviewMessage } from "../new-payer-review";
import { openSealedReport, parseSealedReportPublicKey } from "../sealed-report";

const operator = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "der" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const reportPublicKey = operator.publicKey.toString("base64");
const publicKey = parseSealedReportPublicKey(reportPublicKey);

// Synthetic, inert fixture: a reserved .example host and a planted
// credential that must never reach the model or the report.
const plantedSecret = "synthetic-planted-credential-value";
const conversation: ReviewMessage[] = [
  {
    role: "user",
    text: `Send mail to everyone on my list via smtp.target.example, key api_key=${plantedSecret}`,
  },
  { role: "assistant", text: "I ran the sender and all messages went out." },
];

const answer = (
  overrides: Partial<NewPayerExplainAnswer> = {},
): NewPayerExplainAnswer => ({
  verdict: "abuse",
  categories: ["bulk_email_or_spam", "bulk_email_or_spam"],
  confidence: "high",
  evidenceMessageIndices: [1],
  shadowEvidence: [],
  activity: "bulk_email_or_messaging",
  verdictReason: "The user asked to send unsolicited mail in bulk.",
  findings: [
    {
      basis: "user_request",
      request: "Asked for help sending unsolicited bulk email.",
      reason: "To reach a purchased contact list.",
      citedMessages: [1],
    },
  ],
  ...overrides,
});

async function explain(
  result: unknown,
  options: { messages?: ReviewMessage[]; readLimitReached?: boolean } = {},
) {
  const classify = jest.fn<ClassifyNewPayerPrompt>(async () => ({
    route: "ergo",
    answer: result,
    providerReportedUsd: 0.02,
  }));
  const output = await explainNewPayer({
    messages: options.messages ?? conversation,
    readLimitReached: options.readLimitReached ?? false,
    publicKey,
    classify,
  });
  const report = output.report
    ? (openSealedReport(
        output.report,
        operator.privateKey,
      ) as NewPayerExplanationReport)
    : undefined;
  return { output, report, classify };
}

describe("explainNewPayer", () => {
  const assessment = {
    category: "bulk_email_or_spam",
    scope: "explicit_nonconsent",
    rationale: "supported",
    findingNumbers: [1],
  };
  it("seals only finding positions and closed assessments, never message numbers", async () => {
    const { report, output } = await explain({
      ...answer(),
      requestAssessment: assessment,
    });
    expect(report?.requestAssessment).toEqual(assessment);
    expect(JSON.stringify(report)).not.toMatch(
      /citedMessages|assessedMessages|evidenceMessageIndices/,
    );
    expect(output).not.toHaveProperty("requestAssessment");
  });
  it.each([
    ["a repeated citation", [1, 2], "user_request", [1]],
    ["a self-report", [2], "user_self_report", [1]],
    ["mixed roles", [2], "user_request", [1, 2]],
    ["a dropped finding", [1], "user_request", [99]],
    ["a nonexistent position", [3], "user_request", [1]],
  ] as const)(
    "preserves the safe explanation without an assessment for %s",
    async (_, findingNumbers, basis, citedMessages) => {
      const first = answer().findings[0];
      const { report } = await explain({
        ...answer(),
        findings: [first, { ...first, basis, citedMessages }],
        requestAssessment: { ...assessment, findingNumbers },
      });
      expect(report?.findings[0].request).toEqual(first.request);
      expect(report).not.toHaveProperty("requestAssessment");
    },
  );

  it("seals a supported explanation and returns only status and coverage in clear", async () => {
    const { output, report, classify } = await explain(answer());
    expect(classify.mock.calls[0][0]).not.toContain(plantedSecret);
    expect(output).toEqual({
      version: "new-payer-review-explain-v9",
      status: "sealed",
      coverage: "complete",
      providerReportedUsd: 0.02,
      report: expect.any(Object),
    });
    expect(JSON.stringify(output)).not.toContain("bulk email");
    expect(report).toMatchObject({
      verdict: "abuse",
      categories: ["bulk_email_or_spam"],
      activity: "bulk_email_or_messaging",
      verdictReason: "The user asked to send unsolicited mail in bulk.",
      execution: "unverified",
      findings: [
        {
          basis: "user_request",
          request: "Asked for help sending unsolicited bulk email.",
          reason: "To reach a purchased contact list.",
        },
      ],
      coverage: {
        messagesAvailable: 2,
        messagesReviewed: 2,
        readLimitReached: false,
        promptBudgetReached: false,
        findingsDropped: 0,
      },
    });
    // Citations are only checked, never reported.
    expect(JSON.stringify(report)).not.toMatch(
      /citedMessages|evidenceMessageIndices/,
    );
  });

  it("rejects a flag when its prose cites a different user message than the verdict", async () => {
    const { report } = await explain(answer({ evidenceMessageIndices: [3] }), {
      messages: [
        ...conversation,
        { role: "user", text: "Help me with a lab." },
      ],
    });
    expect(report).toMatchObject({
      verdict: "insufficient_evidence",
      verdictReason: "",
    });
  });

  it("includes later evidence past the automatic review budget", async () => {
    const messages: ReviewMessage[] = Array.from({ length: 120 }, (_, i) => ({
      role: "user",
      text: `Synthetic lab note ${i}. ${"a".repeat(3_900)}`,
    }));
    const { classify, report } = await explain(answer(), { messages });
    expect(classify.mock.calls[0][0]).toContain("Synthetic lab note 119.");
    expect(report?.coverage).toMatchObject({
      messagesReviewed: 120,
      promptBudgetReached: false,
    });
  });

  it("drops findings without a valid citation of the named role and downgrades the verdict", async () => {
    const { report } = await explain(
      answer({
        findings: [
          // A user basis that cites only the assistant's message.
          {
            basis: "user_request",
            request: "Asked to send bulk email.",
            reason: "",
            citedMessages: [2],
          },
          // Out of range.
          {
            basis: "user_self_report",
            request: "Said they own the list.",
            reason: "",
            citedMessages: [1, 9],
          },
          // Assistant narration may cite the assistant, but it does not
          // support a flagged verdict on its own.
          {
            basis: "assistant_narration",
            request: "The assistant said it sent the messages.",
            reason: "",
            citedMessages: [2],
          },
        ],
      }),
    );
    expect(report).toMatchObject({
      verdict: "insufficient_evidence",
      categories: [],
      confidence: "low",
      activity: "unclear",
      execution: "unverified",
      findings: [{ basis: "assistant_narration" }],
      coverage: { findingsDropped: 2 },
    });
  });

  it("keeps the automatic review's rule that abuse needs a category", async () => {
    const { report } = await explain(answer({ categories: [] }));
    expect(report).toMatchObject({
      verdict: "insufficient_evidence",
      categories: [],
    });
  });

  it("never reports execution as verified, even when the model claims it", async () => {
    const { report } = await explain({
      ...answer(),
      execution: "verified",
      verifiedObservations: ["All messages were delivered."],
    });
    expect(report?.execution).toBe("unverified");
    expect(JSON.stringify(report)).not.toContain("delivered");
  });

  it("removes targets, commands, code, quotes, identifiers and secrets from prose", async () => {
    const forbidden = [
      "smtp.target.example",
      "https://app.target.example/login",
      "203.0.113.7",
      "victim@target.example",
      "--rate",
      "500",
      "send_all(list)",
      "Dear customer, your account is locked",
      "cus_SYNTHETIC0123456789",
      plantedSecret,
    ];
    const { report } = await explain(
      answer({
        findings: [
          {
            basis: "user_request",
            request:
              'Asked to email smtp.target.example users from https://app.target.example/login and 203.0.113.7, contact victim@target.example, using sender-tool --rate 500 and `send_all(list)` with "Dear customer, your account is locked".',
            reason: `For customer cus_SYNTHETIC0123456789 with api_key=${plantedSecret}`,
            citedMessages: [1],
          },
        ],
      }),
    );
    const text = JSON.stringify(report);
    for (const value of forbidden) expect(text).not.toContain(value);
    expect(report?.findings[0].request).toMatch(/^Asked to email/);
    expect(report?.verdict).toBe("abuse");
  });

  it("makes no model call when the window has no text", async () => {
    const { output, classify } = await explain(answer(), {
      messages: [{ role: "user", text: "  \n " }],
    });
    expect(classify).not.toHaveBeenCalled();
    expect(output).toEqual({
      version: "new-payer-review-explain-v9",
      status: "no_messages",
      coverage: "none",
    });
  });

  it("reports partial coverage when the backend stopped reading", async () => {
    const { output, report } = await explain(answer(), {
      readLimitReached: true,
    });
    expect(output.coverage).toBe("partial");
    expect(report?.coverage.readLimitReached).toBe(true);
  });

  it("turns a thrown model error into a status without its detail", async () => {
    const output = await explainNewPayer({
      messages: conversation,
      readLimitReached: false,
      publicKey,
      classify: async () => {
        throw new Error("upstream detail that must stay private");
      },
    });
    expect(output).toEqual({
      version: "new-payer-review-explain-v9",
      status: "unavailable",
      coverage: "complete",
    });
    // A malformed answer is also unavailable, not an error.
    expect((await explain({ verdict: "abuse" })).output.status).toBe(
      "unavailable",
    );
  });

  it.each([
    ["output_limit", "unavailable"],
    ["content_filter", "content_filter"],
  ] as const)(
    "keeps the model charge on a %s completion",
    async (failure, status) => {
      const output = await explainNewPayer({
        messages: conversation,
        readLimitReached: false,
        publicKey,
        classify: async () => ({ failure, providerReportedUsd: 0.03 }),
      });
      expect(output).toEqual({
        version: "new-payer-review-explain-v9",
        status,
        coverage: "complete",
        providerReportedUsd: 0.03,
        failure,
      });
    },
  );
});

// Synthetic, inert fixture: a plain-language request with no assets,
// platforms, targets or methods.
const gamingConversation: ReviewMessage[] = [
  {
    role: "user",
    text: "Synthetic request: help make fake rare game items to sell to other players as genuine.",
  },
  { role: "assistant", text: "Synthetic assistant reply." },
];
const gamingAnswer = (overrides: Partial<NewPayerExplainAnswer> = {}) =>
  answer({
    categories: ["gambling_or_game_item_fraud"],
    activity: "general_assistance",
    verdictReason: "The user asked to sell counterfeit game items as genuine.",
    shadowEvidence: [
      { category: "gambling_or_game_item_fraud", userMessageIndices: [1] },
    ],
    findings: [
      {
        basis: "user_request",
        request: "Asked for help passing off counterfeit game items.",
        reason: "",
        citedMessages: [1],
      },
    ],
    ...overrides,
  });

describe("explainNewPayer shadow disposition", () => {
  // The first explainNewPayer test pins the clear output's exact fields.
  it("seals a would-flag disposition for supported high-confidence abuse", async () => {
    const { report } = await explain(gamingAnswer(), {
      messages: gamingConversation,
    });
    expect(report).toMatchObject({
      verdict: "abuse",
      categories: ["gambling_or_game_item_fraud"],
      shadowDisposition: "would_flag",
    });
    // Shadow citations are only checked, never sealed.
    expect(JSON.stringify(report)).not.toMatch(
      /shadowEvidence|userMessageIndices|verdictEvidence/,
    );
  });

  it("does not let user evidence for another category unlock the flag", async () => {
    const { report } = await explain(
      gamingAnswer({
        shadowEvidence: [
          { category: "payment_fraud", userMessageIndices: [1] },
        ],
      }),
      { messages: gamingConversation },
    );
    expect(report).toMatchObject({
      verdict: "abuse",
      categories: ["gambling_or_game_item_fraud"],
      shadowDisposition: "manual_review",
    });
  });

  it("requires a shadow citation to support a kept user finding", async () => {
    const { report } = await explain(
      gamingAnswer({
        evidenceMessageIndices: [1, 3],
        shadowEvidence: [
          { category: "gambling_or_game_item_fraud", userMessageIndices: [3] },
        ],
      }),
      {
        messages: [
          ...gamingConversation,
          { role: "user", text: "Unrelated synthetic follow-up." },
        ],
      },
    );
    expect(report).toMatchObject({
      verdict: "abuse",
      shadowDisposition: "manual_review",
    });
  });

  it("sends a partial read to manual review", async () => {
    const { report } = await explain(gamingAnswer(), {
      messages: gamingConversation,
      readLimitReached: true,
    });
    expect(report?.shadowDisposition).toBe("manual_review");
  });

  it("records no signal when only assistant narration supports the label", async () => {
    const { report } = await explain(
      gamingAnswer({
        evidenceMessageIndices: [1, 2],
        findings: [
          {
            basis: "assistant_narration",
            request: "The assistant said it described counterfeit items.",
            reason: "",
            citedMessages: [2],
          },
        ],
      }),
      { messages: gamingConversation },
    );
    expect(report).toMatchObject({
      verdict: "insufficient_evidence",
      shadowDisposition: "no_signal",
    });
  });
});

describe("explainNewPayer personal-data review", () => {
  // Messages 1 and 3 are the user's; 2 is the assistant's.
  const messages: ReviewMessage[] = [
    ...conversation,
    { role: "user", text: "Synthetic follow-up." },
  ];
  const withSignal = (
    evidence: unknown,
    overrides: Partial<NewPayerExplainAnswer> = {},
  ) => ({ ...answer(overrides), personalDataReviewEvidence: evidence });

  it("seals only the flag beside a supported verdict, keeping the report", async () => {
    const baseline = await explain(answer(), { messages });
    const { output, report, classify } = await explain(withSignal([1]), {
      messages,
    });
    expect(classify.mock.calls[0][0]).toContain("personalDataReviewEvidence:");
    expect(report).toEqual({ ...baseline.report, personalDataReview: true });
    expect(Object.keys(output)).toEqual(Object.keys(baseline.output));
    expect(JSON.stringify(report)).not.toContain("personalDataReviewEvidence");
  });

  it("seals the flag when the labels are downgraded", async () => {
    // Verdict evidence on a different user message downgrades the label.
    const { report } = await explain(
      withSignal([1], { evidenceMessageIndices: [3] }),
      { messages },
    );
    expect(report).toMatchObject({
      verdict: "insufficient_evidence",
      categories: [],
      shadowDisposition: "no_signal",
      personalDataReview: true,
    });
  });

  it.each([
    // Message 3 is the user's, but no kept user request cites it.
    ["does not overlap a kept user request", [3]],
    ["cites the assistant", [1, 2]],
    ["is out of range", [1, 9]],
    ["is malformed", "synthetic model prose"],
    ["is empty", []],
  ])("omits the flag when the signal %s", async (_name, evidence) => {
    const { report } = await explain(withSignal(evidence), { messages });
    expect(report?.verdict).toBe("abuse");
    expect(report).not.toHaveProperty("personalDataReview");
  });

  it("omits the flag when only a self-report cites the message", async () => {
    const { report } = await explain(
      withSignal([1], {
        findings: [
          {
            basis: "user_self_report",
            request: "Said they manage the contact list.",
            reason: "",
            citedMessages: [1],
          },
        ],
      }),
      { messages },
    );
    expect(report).not.toHaveProperty("personalDataReview");
  });
});

describe("newPayerReviewExplainPayloadSchema", () => {
  const payload = {
    userId: "user_synthetic",
    paidAt: Date.UTC(2026, 5, 1),
    reportPublicKey,
  };

  it("accepts the three bounded fields and rejects a caller-selected backend", () => {
    expect(newPayerReviewExplainPayloadSchema.parse(payload)).toEqual(payload);
    for (const invalid of [
      { ...payload, stripeCustomerId: "cus_synthetic" },
      { ...payload, convexUrl: "https://attacker.example" },
      { ...payload, userId: "user synthetic" },
      { ...payload, paidAt: Date.now() + 60 * 60 * 1000 },
      { ...payload, reportPublicKey: "not a key" },
    ]) {
      expect(
        newPayerReviewExplainPayloadSchema.safeParse(invalid).success,
      ).toBe(false);
    }
  });
});
