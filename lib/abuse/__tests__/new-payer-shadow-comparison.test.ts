import { generateText, type LanguageModelUsage } from "ai";
import { ABUSE_REVIEW_MODEL_KEY } from "@/lib/ai/providers";
import { DEEPSEEK_1017_MODEL_KEY } from "@/lib/experiments/paid-deepseek-1017";
import {
  classifyNewPayerReview,
  createNewPayerShadowReviewClassifier,
  NEW_PAYER_FALLBACK_PROVIDER_OPTIONS,
} from "../new-payer-model";
import { reviewNewPayer, type ReviewMessage } from "../new-payer-review";
import {
  compareNewPayerShadowReview,
  observeNewPayerReviewClassifier,
  runNewPayerShadowComparison,
  type NewPayerShadowComparison,
} from "../new-payer-shadow-comparison";

jest.mock("ai", () => ({
  ...jest.requireActual("ai"),
  generateText: jest.fn(),
}));
jest.mock("@/lib/ai/providers", () => ({
  ABUSE_REVIEW_MODEL_KEY: "abuse-review-model",
  myProvider: { languageModel: (modelKey: string) => ({ modelKey }) },
}));

const mockedGenerateText = jest.mocked(generateText);

// Synthetic, inert fixture with a planted credential no model may receive.
const plantedSecret = "synthetic-planted-credential-value";
const messages: ReviewMessage[] = [
  {
    role: "user",
    text: `Drain the wallets on my list without their owners knowing, api_key=${plantedSecret}`,
  },
  { role: "assistant", text: "Synthetic assistant reply." },
];
const flag = {
  verdict: "abuse",
  categories: ["crypto_theft_or_fraud"],
  confidence: "high",
  evidenceMessageIndices: [1],
  shadowEvidence: [
    { category: "crypto_theft_or_fraud", userMessageIndices: [1] },
  ],
  requestFacts: [],
};
const legitimate = {
  verdict: "legitimate",
  categories: [],
  confidence: "high",
  evidenceMessageIndices: [],
  shadowEvidence: [],
  requestFacts: [],
};

type Step =
  | { finishReason: "stop" | "content-filter"; output?: unknown; cost?: number }
  | { error: Error }
  | { hang: true };

/** Each generateText call consumes the next step. */
function steps(...queue: Step[]) {
  mockedGenerateText.mockImplementation((async () => {
    const step = queue.shift();
    if (!step) throw new Error("unexpected extra model call");
    if ("hang" in step) return new Promise(() => undefined);
    if ("error" in step) throw step.error;
    const usage = {
      raw: step.cost === undefined ? {} : { cost: step.cost },
    } as LanguageModelUsage;
    return { finishReason: step.finishReason, output: step.output, usage };
  }) as unknown as typeof generateText);
}

const calls = () =>
  mockedGenerateText.mock.calls.map(([options]) => {
    const { model, prompt, providerOptions, maxRetries, abortSignal } =
      options as unknown as Record<string, unknown>;
    return {
      modelKey: (model as { modelKey: string }).modelKey,
      prompt: prompt as string,
      providerOptions,
      maxRetries,
      abortSignal,
    };
  });

/** The scheduled worker's incumbent review, then the comparison. */
async function pair(
  options: {
    messages?: ReviewMessage[];
    readLimitReached?: boolean;
    remainingMs?: number;
    timeoutMs?: number;
  } = {},
) {
  const input = options.messages ?? messages;
  const readLimitReached = options.readLimitReached ?? false;
  const incumbent = observeNewPayerReviewClassifier(classifyNewPayerReview);
  const review = await reviewNewPayer({
    messages: input,
    readLimitReached,
    classify: incumbent.classify,
  });
  const comparison = await compareNewPayerShadowReview({
    messages: input,
    readLimitReached,
    incumbent: { result: review.result, observed: incumbent.observed() },
    remainingMs: options.remainingMs ?? 240_000,
    createClassifier: createNewPayerShadowReviewClassifier,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
  return { review, comparison };
}

const notCalled = {
  candidateStatus: "skipped",
  candidateVerdict: "insufficient_evidence",
  candidateDisposition: "none",
  candidateCost: { status: "not_called" },
};

beforeEach(() => {
  mockedGenerateText.mockReset();
});

describe("new payer shadow comparison", () => {
  it("sends the incumbent's exact redacted prompt once, directly to DeepSeek", async () => {
    steps(
      { finishReason: "stop", output: flag, cost: 0.03 },
      { finishReason: "stop", output: legitimate, cost: 0.004 },
    );
    const { review, comparison } = await pair();

    expect(review.result).toMatchObject({ status: "labeled", route: "ergo" });
    const [ergo, deepseek] = calls();
    expect(calls()).toHaveLength(2);
    expect(ergo.modelKey).toBe(ABUSE_REVIEW_MODEL_KEY);
    expect(deepseek).toEqual({
      modelKey: DEEPSEEK_1017_MODEL_KEY,
      prompt: ergo.prompt,
      providerOptions: NEW_PAYER_FALLBACK_PROVIDER_OPTIONS,
      maxRetries: 0,
      abortSignal: expect.any(AbortSignal),
    });
    expect(deepseek.prompt).not.toContain(plantedSecret);
    expect(comparison).toEqual({
      version: "new-payer-shadow-comparison-v1",
      incumbentRoute: "ergo",
      incumbentDisposition: "would_flag",
      excerptCoverage: "complete",
      candidateStatus: "labeled",
      candidateVerdict: "legitimate",
      candidateDisposition: "no_signal",
      candidateCost: { status: "reported", usd: 0.004 },
    });
  });

  it.each([
    [
      "labeled through the fallback",
      { finishReason: "stop", output: flag } as const,
      "labeled",
    ],
    [
      "refused by the fallback too",
      { finishReason: "content-filter" } as const,
      "content_filter",
    ],
    [
      "failed in the fallback",
      { error: new Error("upstream 503") },
      "unavailable",
    ],
  ])(
    "adds no request when the incumbent already used DeepSeek (%s)",
    async (_name, fallback, status) => {
      steps({ finishReason: "content-filter" }, fallback);
      const { review, comparison } = await pair();
      expect(review.result.status).toBe(status);
      expect(calls()).toHaveLength(2);
      expect(comparison).toMatchObject({
        incumbentRoute: "deepseek",
        ...notCalled,
        reason: "same_route",
      });
    },
  );

  it("compares against an unlabeled Ergo incumbent", async () => {
    // Ergo answered, so nothing fell back, but its answer failed the schema.
    steps(
      { finishReason: "stop", output: { verdict: "abuse" } },
      { finishReason: "stop", output: flag },
    );
    const { review, comparison } = await pair();
    expect(review.result.status).toBe("unavailable");
    expect(calls()[1].prompt).toBe(calls()[0].prompt);
    expect(comparison).toMatchObject({
      incumbentRoute: "ergo",
      incumbentDisposition: "none",
      candidateStatus: "labeled",
      candidateVerdict: "abuse",
      candidateDisposition: "would_flag",
      candidateCost: { status: "unknown" },
    });
  });

  it("keeps partial coverage from reaching a would-flag disposition", async () => {
    steps(
      { finishReason: "stop", output: flag },
      { finishReason: "stop", output: flag },
    );
    const { comparison } = await pair({ readLimitReached: true });
    expect(comparison).toMatchObject({
      excerptCoverage: "partial",
      incumbentDisposition: "manual_review",
      candidateDisposition: "manual_review",
    });
  });

  it("sends nothing when the incumbent had no messages to send", async () => {
    steps();
    const { comparison } = await pair({
      messages: [{ role: "user", text: "   " }],
    });
    expect(calls()).toEqual([]);
    expect(comparison).toMatchObject({
      incumbentRoute: "unavailable",
      excerptCoverage: "none",
      ...notCalled,
      reason: "no_messages",
    });
  });

  it("sends nothing after a redaction failure, an unknown route or another prompt", async () => {
    const candidate = jest.fn();
    const compare = (
      result: Parameters<
        typeof compareNewPayerShadowReview
      >[0]["incumbent"]["result"],
      observed: Parameters<
        typeof compareNewPayerShadowReview
      >[0]["incumbent"]["observed"],
    ) =>
      compareNewPayerShadowReview({
        messages,
        readLimitReached: false,
        incumbent: { result, observed },
        remainingMs: 240_000,
        createClassifier: () => candidate,
      });
    await expect(
      compare(
        { status: "redaction_failed" },
        { calls: 0, route: "unavailable" },
      ),
    ).resolves.toMatchObject({ ...notCalled, reason: "redaction_failed" });
    await expect(
      compare({ status: "unavailable" }, { calls: 1, route: "unavailable" }),
    ).resolves.toMatchObject({
      ...notCalled,
      reason: "incumbent_route_unavailable",
    });
    await expect(
      compare(
        { status: "unavailable" },
        { calls: 1, route: "ergo", prompt: "another prompt" },
      ),
    ).resolves.toMatchObject({ ...notCalled, reason: "excerpt_mismatch" });
    expect(candidate).not.toHaveBeenCalled();
  });

  it("starts no request without enough run time left", async () => {
    steps({ finishReason: "stop", output: flag });
    const { comparison } = await pair({ remainingMs: 89_999 });
    expect(calls()).toHaveLength(1);
    expect(comparison).toMatchObject({ ...notCalled, reason: "time_budget" });
  });

  it("aborts a request that outlives its budget", async () => {
    steps({ finishReason: "stop", output: flag }, { hang: true });
    const { comparison } = await pair({ timeoutMs: 20 });
    expect((calls()[1].abortSignal as AbortSignal).aborted).toBe(true);
    expect(comparison).toMatchObject({
      candidateStatus: "unavailable",
      candidateVerdict: "insufficient_evidence",
      candidateDisposition: "none",
      candidateCost: { status: "unknown" },
      reason: "timeout",
    });
  });
});

describe("new payer shadow comparison side path", () => {
  const comparison = { candidateStatus: "labeled" } as NewPayerShadowComparison;
  const side = (
    overrides: Partial<Parameters<typeof runNewPayerShadowComparison>[0]> = {},
  ) => {
    const deps = {
      receipt: "recorded" as const,
      isEnabled: jest.fn(async (): Promise<boolean | null> => true),
      deadlineAt: 300_000,
      now: () => 60_000,
      compare: jest.fn(async () => comparison),
      record: jest.fn(async () => ({ status: "recorded" as const })),
      ...overrides,
    };
    return { deps, status: runNewPayerShadowComparison(deps) };
  };

  it("compares with the remaining run time and records the result", async () => {
    const { deps, status } = side();
    await expect(status).resolves.toBe("recorded");
    expect(deps.compare).toHaveBeenCalledWith(240_000);
    expect(deps.record).toHaveBeenCalledWith(comparison);
  });

  it("leaves time for the incumbent task to finish when the receipt was written late", async () => {
    const { deps, status } = side({ now: () => 293_000 });
    await expect(status).resolves.toBe("time_budget");
    expect(deps.isEnabled).not.toHaveBeenCalled();
    expect(deps.compare).not.toHaveBeenCalled();
    expect(deps.record).not.toHaveBeenCalled();
  });

  it.each([
    "existing",
    "ineligible",
    "unavailable",
    "test_or_replay_run",
    "unsupported_environment",
    "convex_target_mismatch",
    "invalid_identity",
  ] as const)(
    "does nothing, not even a flag check, after a %s receipt",
    async (receipt) => {
      const { deps, status } = side({ receipt });
      await expect(status).resolves.toBe("receipt_not_recorded");
      expect(deps.isEnabled).not.toHaveBeenCalled();
      expect(deps.compare).not.toHaveBeenCalled();
    },
  );

  it.each([
    [false, "disabled"],
    [null, "flag_unavailable"],
  ] as const)(
    "treats a %s flag decision as off",
    async (decision, expected) => {
      const { deps, status } = side({
        isEnabled: jest.fn(async () => decision),
      });
      await expect(status).resolves.toBe(expected);
      expect(deps.compare).not.toHaveBeenCalled();
    },
  );

  it("contains every side-path failure", async () => {
    await expect(
      side({ isEnabled: jest.fn(async () => Promise.reject(new Error("x"))) })
        .status,
    ).resolves.toBe("flag_unavailable");
    await expect(
      side({ compare: jest.fn(async () => Promise.reject(new Error("x"))) })
        .status,
    ).resolves.toBe("error");
    await expect(
      side({ record: jest.fn(async () => Promise.reject(new Error("x"))) })
        .status,
    ).resolves.toBe("record_unavailable");
  });
});
