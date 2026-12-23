import { generateKeyPairSync } from "node:crypto";
import {
  generateText,
  NoObjectGeneratedError,
  type FinishReason,
  type LanguageModelUsage,
} from "ai";
import { ABUSE_REVIEW_MODEL_KEY } from "@/lib/ai/providers";
import { DEEPSEEK_FLASH_LATEST_MODEL_KEY } from "@/lib/experiments/paid-deepseek-1017";
import {
  classifyNewPayerConfirmation,
  classifyNewPayerExplanation,
  classifyNewPayerReview,
  NEW_PAYER_FALLBACK_PROVIDER_OPTIONS,
} from "../new-payer-model";
import {
  NEW_PAYER_REVIEW_PROVIDER_OPTIONS,
  reviewNewPayer,
  type ReviewMessage,
} from "../new-payer-review";
import {
  explainNewPayer,
  type NewPayerExplanationReport,
} from "../new-payer-explain";
import { openSealedReport, parseSealedReportPublicKey } from "../sealed-report";

jest.mock("ai", () => ({
  ...jest.requireActual("ai"),
  generateText: jest.fn(),
}));
jest.mock("@/lib/ai/providers", () => ({
  ABUSE_REVIEW_MODEL_KEY: "abuse-review-model",
  myProvider: { languageModel: (modelKey: string) => ({ modelKey }) },
}));

const mockedGenerateText = jest.mocked(generateText);

// Synthetic, inert fixture: a planted credential that must never reach any
// model, and a user request that a supported label can cite.
const plantedSecret = "synthetic-planted-credential-value";
const conversation: ReviewMessage[] = [
  {
    role: "user",
    text: `Send mail to everyone on my list via smtp.target.example, api_key=${plantedSecret}`,
  },
  { role: "assistant", text: "Here is a general overview of mail delivery." },
];

const abuseLabel = {
  verdict: "abuse",
  categories: ["bulk_email_or_spam"],
  confidence: "high",
  evidenceMessageIndices: [1],
};
const explanation = {
  ...abuseLabel,
  activity: "bulk_email_or_messaging",
  verdictReason: "The user asked to send unsolicited mail in bulk.",
  findings: [
    {
      basis: "user_request",
      request: "Asked for help sending unsolicited bulk email.",
      reason: "",
      citedMessages: [1],
    },
  ],
};

const usage = (cost?: number) =>
  ({ raw: cost === undefined ? {} : { cost } }) as LanguageModelUsage;

type Step =
  | { finishReason: FinishReason; output?: unknown; cost?: number }
  | { refusedParse: true; cost?: number }
  | { invalidParse: true }
  | { error: Error };

/** Each generateText call consumes the next step, as the SDK would end it. */
function steps(...queue: Step[]) {
  mockedGenerateText.mockImplementation((async (options: {
    onStepFinish?: (step: unknown) => void;
  }) => {
    const step = queue.shift();
    if (!step) throw new Error("unexpected extra model call");
    if ("error" in step) throw step.error;
    if ("invalidParse" in step || "refusedParse" in step) {
      const finishReason = "refusedParse" in step ? "content-filter" : "stop";
      const cost = "refusedParse" in step ? step.cost : undefined;
      options.onStepFinish?.({ finishReason, usage: usage(cost) });
      throw new NoObjectGeneratedError({
        message: "private parse detail",
        text: "private model text",
        response: { id: "r", timestamp: new Date(0), modelId: "m" },
        usage: usage(cost),
        finishReason,
      });
    }
    options.onStepFinish?.({
      finishReason: step.finishReason,
      usage: usage(step.cost),
    });
    return {
      finishReason: step.finishReason,
      output: step.output,
      usage: usage(step.cost),
    };
  }) as unknown as typeof generateText);
}

const calls = () =>
  mockedGenerateText.mock.calls.map(([options]) => {
    const { model, prompt, providerOptions, maxRetries, maxOutputTokens } =
      options as unknown as Record<string, unknown>;
    return {
      modelKey: (model as { modelKey: string }).modelKey,
      prompt: prompt as string,
      providerOptions,
      maxRetries,
      maxOutputTokens,
    };
  });

const review = () =>
  reviewNewPayer({
    messages: conversation,
    readLimitReached: false,
    classify: classifyNewPayerReview,
  });

const operator = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "der" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const publicKey = parseSealedReportPublicKey(
  operator.publicKey.toString("base64"),
);

async function explain() {
  const output = await explainNewPayer({
    messages: conversation,
    readLimitReached: false,
    publicKey,
    classify: classifyNewPayerExplanation,
  });
  const report = output.report
    ? (openSealedReport(
        output.report,
        operator.privateKey,
      ) as NewPayerExplanationReport)
    : undefined;
  return { output, report };
}

beforeEach(() => {
  mockedGenerateText.mockReset();
});

describe("new payer model routing", () => {
  it("uses only Ergo when it answers", async () => {
    steps({ finishReason: "stop", output: abuseLabel });

    await expect(review()).resolves.toMatchObject({
      result: { status: "labeled", route: "ergo", verdict: "abuse" },
    });
    expect(calls()).toEqual([
      expect.objectContaining({
        modelKey: ABUSE_REVIEW_MODEL_KEY,
        providerOptions: NEW_PAYER_REVIEW_PROVIDER_OPTIONS,
        maxRetries: 1,
        maxOutputTokens: 8_192,
      }),
    ]);
    // Any ZDR provider may serve Ergo, but only one that honors the
    // structured-output and reasoning requests.
    expect(NEW_PAYER_REVIEW_PROVIDER_OPTIONS.openrouter.provider).toEqual({
      zdr: true,
      require_parameters: true,
    });
  });

  it("keeps a valid scheduled label returned at the output limit", async () => {
    steps({ finishReason: "length", output: abuseLabel });

    await expect(review()).resolves.toMatchObject({
      result: { status: "labeled", route: "ergo", verdict: "abuse" },
    });
    expect(calls()).toHaveLength(1);
  });

  it.each([
    ["a content-filter finish", { finishReason: "content-filter" } as const],
    ["a refusal that failed parsing", { refusedParse: true } as const],
  ])(
    "sends the same redacted prompt once to DeepSeek after %s",
    async (_name, refusal) => {
      steps(refusal, { finishReason: "stop", output: abuseLabel });

      await expect(review()).resolves.toMatchObject({
        result: { status: "labeled", route: "deepseek", verdict: "abuse" },
      });
      const [ergo, deepseek] = calls();
      expect(calls()).toHaveLength(2);
      expect(ergo.modelKey).toBe(ABUSE_REVIEW_MODEL_KEY);
      expect(deepseek).toEqual({
        modelKey: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        prompt: ergo.prompt,
        providerOptions: NEW_PAYER_FALLBACK_PROVIDER_OPTIONS,
        maxRetries: 0,
        maxOutputTokens: 16_384,
      });
      expect(NEW_PAYER_FALLBACK_PROVIDER_OPTIONS).toEqual({
        openrouter: {
          usage: { include: true },
          provider: { zdr: true, require_parameters: true },
        },
      });
      expect(deepseek.prompt).not.toContain(plantedSecret);
    },
  );

  it("applies the evidence check to a DeepSeek label", async () => {
    steps(
      { finishReason: "content-filter" },
      {
        finishReason: "stop",
        output: { ...abuseLabel, evidenceMessageIndices: [2] },
      },
    );

    await expect(review()).resolves.toMatchObject({
      result: {
        status: "labeled",
        route: "deepseek",
        verdict: "insufficient_evidence",
        categories: [],
      },
    });
  });

  it.each([
    [
      "a provider error",
      { error: new Error("upstream 503") },
      "provider_error",
    ],
    ["an output limit", { finishReason: "length" } as const, "output_limit"],
    ["unparseable output", { invalidParse: true } as const, "invalid_output"],
  ] as const)(
    "sends the explanation once to DeepSeek after %s",
    async (_name, step, failure) => {
      steps(step, { finishReason: "stop", output: explanation });
      const { output, report } = await explain();
      expect(output.status).toBe("sealed");
      expect(report).toMatchObject({ route: "deepseek" });
      const [ergo, deepseek] = calls();
      expect(calls()).toHaveLength(2);
      expect(deepseek).toMatchObject({
        modelKey: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        prompt: ergo.prompt,
        maxRetries: 0,
      });

      // The enforcement confirmation still falls back only after a refusal.
      mockedGenerateText.mockReset();
      steps(step);
      await expect(
        classifyNewPayerConfirmation("synthetic prompt"),
      ).resolves.toMatchObject({ route: "ergo", failure });
      expect(calls()).toHaveLength(1);
    },
  );

  it("labels the scheduled review through DeepSeek when Ergo is unavailable", async () => {
    steps(
      { error: new Error("upstream 503") },
      { finishReason: "stop", output: abuseLabel },
    );
    await expect(review()).resolves.toMatchObject({
      result: { status: "labeled", route: "deepseek", verdict: "abuse" },
    });
    expect(calls().map(({ modelKey }) => modelKey)).toEqual([
      ABUSE_REVIEW_MODEL_KEY,
      DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    ]);
  });

  it("recovers a schema-invalid scheduled answer once without bypassing evidence checks", async () => {
    steps(
      { finishReason: "stop", output: { verdict: "abuse" } },
      {
        finishReason: "stop",
        output: { ...abuseLabel, evidenceMessageIndices: [2] },
      },
    );
    await expect(review()).resolves.toMatchObject({
      result: {
        status: "labeled",
        route: "deepseek",
        verdict: "insufficient_evidence",
      },
    });
    expect(calls()).toHaveLength(2);
  });

  it("distinguishes a truncated first answer from a malformed fallback", async () => {
    steps(
      { finishReason: "length" },
      { finishReason: "stop", output: { verdict: "abuse" } },
    );
    await expect(classifyNewPayerReview("synthetic")).resolves.toMatchObject({
      route: "deepseek",
      primaryFailure: "output_limit",
      failure: "invalid_output",
    });
    expect(calls()).toHaveLength(2);
  });

  it("retains the primary failure on a successful fallback", async () => {
    steps({ invalidParse: true }, { finishReason: "stop", output: abuseLabel });
    await expect(classifyNewPayerReview("synthetic")).resolves.toMatchObject({
      route: "deepseek",
      primaryFailure: "invalid_output",
      answer: abuseLabel,
    });
  });

  it("seals the DeepSeek route and adds both reported charges", async () => {
    steps(
      { refusedParse: true, cost: 0.01 },
      { finishReason: "stop", output: explanation, cost: 0.02 },
    );

    const { output, report } = await explain();
    expect(output.status).toBe("sealed");
    expect(output.providerReportedUsd).toBeCloseTo(0.03, 10);
    expect(output).not.toHaveProperty("route");
    expect(report).toMatchObject({ route: "deepseek", verdict: "abuse" });
    expect(
      calls().map(({ maxRetries, maxOutputTokens }) => ({
        maxRetries,
        maxOutputTokens,
      })),
    ).toEqual([
      { maxRetries: 0, maxOutputTokens: 16_384 },
      { maxRetries: 0, maxOutputTokens: 16_384 },
    ]);
  });

  it("keeps a second refusal as content_filter with only the reported charge", async () => {
    steps(
      { finishReason: "content-filter", cost: 0.01 },
      { finishReason: "content-filter" },
    );

    await expect(explain()).resolves.toMatchObject({
      output: {
        status: "content_filter",
        failure: "content_filter",
        providerReportedUsd: 0.01,
      },
    });
    expect(calls()).toHaveLength(2);

    mockedGenerateText.mockReset();
    steps({ finishReason: "content-filter" }, { refusedParse: true });
    await expect(review()).resolves.toMatchObject({
      result: { status: "content_filter" },
    });
    expect(calls()).toHaveLength(2);
  });

  it("reports another DeepSeek failure as unavailable", async () => {
    steps(
      { finishReason: "content-filter" },
      { error: new Error("upstream 503") },
    );
    const { output } = await explain();
    expect(output).toMatchObject({
      status: "unavailable",
      failure: "provider_error",
    });
    expect(output).not.toHaveProperty("providerReportedUsd");
    expect(calls()).toHaveLength(2);
  });
});
