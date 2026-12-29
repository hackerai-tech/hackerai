import { logUsageRecord } from "../actions";

const mockMutation = jest.fn();

jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("../convex-client", () => ({
  isConvexOutcomeUnknownError:
    jest.requireActual("../convex-client").isConvexOutcomeUnknownError,
  getConvexClient: () => ({ mutation: mockMutation }),
}));

const usage: Parameters<typeof logUsageRecord>[0] = {
  usageSettlementId: "settlement-1",
  userId: "user-1",
  model: "x-ai/grok-4.6",
  type: "included",
  inputTokens: 100,
  outputTokens: 20,
  costDollars: 0.01,
  modelSelection: { selected: "hackerai-max", initial_model: "x-ai/grok-4.6" },
};

beforeEach(() => mockMutation.mockReset());

test("preserves the usage row when a previous Convex validator rejects selection metadata", async () => {
  mockMutation
    .mockRejectedValueOnce(
      new Error(
        "ArgumentValidationError: Object contains extra field `model_selection` that is not in the validator.",
      ),
    )
    .mockResolvedValueOnce(null);

  await expect(logUsageRecord(usage)).resolves.toEqual({ status: "persisted" });
  expect(mockMutation).toHaveBeenCalledTimes(2);
  const [[, initial], [, retry]] = mockMutation.mock.calls;
  expect(initial).toEqual({ ...retry, model_selection: usage.modelSelection });
  expect(retry).toMatchObject({
    usage_settlement_id: "settlement-1",
    cost_dollars: 0.01,
  });
  expect(retry).not.toHaveProperty("model_selection");
});

test("does not replay a usage write with an unknown outcome", async () => {
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    mockMutation.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(logUsageRecord(usage)).resolves.toEqual({
      status: "failed",
      failureCategory: "write_failed",
    });
    expect(mockMutation).toHaveBeenCalledTimes(1);
  } finally {
    log.mockRestore();
  }
});

describe("Convex write rate rejection", () => {
  // The SDK rethrows a non-OK response body verbatim as a plain Error message.
  const writeRateBody = JSON.stringify({
    code: "TooManyWrites",
    message:
      "Too many writes per second. Your deployment is limited to 8 MiB bytes written per second. Reduce your write rate or upgrade to a larger deployment.",
  });
  const writeRateRejection = () => new Error(writeRateBody);
  const selectionRejection = () =>
    new Error(
      "ArgumentValidationError: Object contains extra field `model_selection` that is not in the validator.",
    );
  const writeFailed = { status: "failed", failureCategory: "write_failed" };
  const sentArgs = () => mockMutation.mock.calls.map(([, args]) => args);

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const logAndSettle = async (args = usage) => {
    const result = logUsageRecord(args);
    await jest.runAllTimersAsync();
    return result;
  };

  test("persists the same settlement after waiting out the per-second limit", async () => {
    mockMutation
      .mockRejectedValueOnce(writeRateRejection())
      .mockResolvedValueOnce(null);

    const result = logUsageRecord(usage);
    await jest.advanceTimersByTimeAsync(999);
    expect(mockMutation).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toEqual({ status: "persisted" });
    const [initial, retry] = sentArgs();
    expect(retry).toEqual(initial);
    expect(retry).toMatchObject({
      usage_settlement_id: "settlement-1",
      user_id: "user-1",
      model_selection: usage.modelSelection,
    });
    expect(console.error).not.toHaveBeenCalled();
  });

  test("reports one failure when the limit outlasts the single retry", async () => {
    mockMutation.mockImplementation(async () => {
      throw writeRateRejection();
    });

    await expect(logAndSettle()).resolves.toEqual(writeFailed);
    expect(mockMutation).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  test.each([
    {
      order: "rate limit, then validator",
      rejections: [writeRateRejection, selectionRejection],
      sentSelection: [true, true, false],
    },
    {
      order: "validator, then rate limit",
      rejections: [selectionRejection, writeRateRejection],
      sentSelection: [true, false, false],
    },
  ])(
    "keeps the legacy fallback without restoring metadata: $order",
    async ({ rejections, sentSelection }) => {
      for (const rejection of rejections)
        mockMutation.mockRejectedValueOnce(rejection());
      mockMutation.mockResolvedValueOnce(null);

      await expect(logAndSettle()).resolves.toEqual({ status: "persisted" });
      expect(sentArgs().map((args) => "model_selection" in args)).toEqual(
        sentSelection,
      );
    },
  );

  test("shares one retry budget across the legacy fallback", async () => {
    mockMutation
      .mockRejectedValueOnce(writeRateRejection())
      .mockRejectedValueOnce(selectionRejection())
      .mockRejectedValueOnce(writeRateRejection())
      .mockResolvedValueOnce(null);

    await expect(logAndSettle()).resolves.toEqual(writeFailed);
    expect(mockMutation).toHaveBeenCalledTimes(3);
  });

  test.each([undefined, "", "   "])(
    "does not replay without a stable settlement ID (%j)",
    async (usageSettlementId) => {
      mockMutation
        .mockRejectedValueOnce(writeRateRejection())
        .mockResolvedValueOnce(null);

      await expect(
        logAndSettle({ ...usage, usageSettlementId }),
      ).resolves.toEqual(writeFailed);
      expect(mockMutation).toHaveBeenCalledTimes(1);
    },
  );

  test("stops when the retry loses its response", async () => {
    mockMutation
      .mockRejectedValueOnce(writeRateRejection())
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(null);

    await expect(logAndSettle()).resolves.toEqual(writeFailed);
    expect(mockMutation).toHaveBeenCalledTimes(2);
  });

  test("reports a settlement owned by another account without replaying it", async () => {
    mockMutation
      .mockRejectedValueOnce(writeRateRejection())
      .mockRejectedValueOnce(
        new Error(
          "Usage settlement ID is already recorded for another account",
        ),
      )
      .mockResolvedValueOnce(null);

    await expect(logAndSettle()).resolves.toEqual({
      status: "failed",
      failureCategory: "settlement_scope_conflict",
    });
    expect(mockMutation).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["quoted in other text", new Error(`Server Error: ${writeRateBody}`)],
    ["message without a code", new Error("Too many writes per second.")],
    ["another code", new Error('{"code":"TooManyRequests"}')],
    ["nested code", new Error('{"error":{"code":"TooManyWrites"}}')],
    ["a null body", new Error("null")],
    [
      "aborted",
      Object.assign(new Error(writeRateBody), { name: "AbortError" }),
    ],
    [
      "lost response",
      new Error(writeRateBody, { cause: { code: "ECONNRESET" } }),
    ],
    [
      "application error data",
      Object.assign(new Error(writeRateBody), {
        data: { code: "TooManyWrites" },
      }),
    ],
  ])("does not replay an unproven rejection: %s", async (_case, error) => {
    mockMutation.mockRejectedValueOnce(error).mockResolvedValueOnce(null);

    await expect(logAndSettle()).resolves.toEqual(writeFailed);
    expect(mockMutation).toHaveBeenCalledTimes(1);
  });
});
