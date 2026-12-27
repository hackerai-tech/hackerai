import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockCapture = jest.fn();
const mockCaptureException = jest.fn();
const mockGetFlag = jest.fn();
const mockGetFeatureFlagResult = jest.fn();
const mockEvaluateFlags = jest.fn();
const mockFlush = jest.fn<() => Promise<void>>();
const mockPostHogClient = jest.fn(() => ({
  capture: mockCapture,
  captureException: mockCaptureException,
  getFeatureFlagResult: mockGetFeatureFlagResult,
  evaluateFlags: mockEvaluateFlags,
  flush: mockFlush,
}));
const mockEmitPostHogLog = jest.fn(() => true);

jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: mockPostHogClient,
}));

jest.mock("@/lib/posthog/logs", () => ({
  emitPostHogLog: mockEmitPostHogLog,
  flushPostHogLogs: jest.fn(),
}));

const {
  getPostHogBooleanFlagDecisionForUser,
  getPostHogFeatureFlagRawValueForUser,
  getPostHogFeatureFlagVariantForUser,
  phLogger,
} = require("../server") as typeof import("../server");

describe("phLogger", () => {
  it.each([
    ["a symbol", Symbol("diagnostic")],
    ["a function", () => "private function body"],
    ["an object with undefined JSON", { toJSON: () => undefined }],
    [
      "an object with throwing serializers",
      {
        toJSON: () => {
          throw new Error("serializer failed");
        },
        toString: () => {
          throw new Error("stringifier failed");
        },
      },
    ],
  ])("does not throw while sanitizing %s", (_label, error) => {
    phLogger.error("provider_failed", { error });
    expect(mockEmitPostHogLog).toHaveBeenCalledWith(
      expect.objectContaining({
        attributes: expect.objectContaining({
          error_message: "[unserializable value]",
        }),
      }),
    );
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "provider_failed" }),
      expect.anything(),
      expect.anything(),
    );
  });

  it.each([
    "access_token=FAKE_CREDENTIAL",
    "client_secret=FAKE_CREDENTIAL",
    "refreshToken=FAKE_CREDENTIAL",
    "Authorization: Bearer FAKE_CREDENTIAL",
    "Provider rejected Bearer prefix=FAKE_CREDENTIAL",
    'token="prefix\\"FAKE_CREDENTIAL"',
    JSON.stringify({ message: 'client_secret="prefix FAKE_CREDENTIAL"' }),
    "access_token:\nFAKE_CREDENTIAL",
  ])("removes %s from error log and exception sinks", (diagnostic) => {
    const error = Object.assign(new Error(`HTTP 401 ${diagnostic}`), {
      cause: new Error(diagnostic),
    });
    phLogger.error(`provider_failed ${diagnostic}`, {
      error,
      requestId: "req_fixture",
    });
    const captured = mockCaptureException.mock.calls[0]?.[0] as Error;
    const serialized = JSON.stringify({
      message: captured.message,
      stack: captured.stack,
      properties: mockCaptureException.mock.calls[0]?.[2],
      logs: mockEmitPostHogLog.mock.calls,
    });
    expect(serialized).not.toContain("FAKE_CREDENTIAL");
    expect(serialized).toContain("HTTP 401");
    expect(serialized).toContain("req_fixture");
    expect(captured.cause).toBeUndefined();
  });

  it("redacts credential diagnostics when exception capture falls back to console", () => {
    const spy = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    mockCaptureException.mockImplementationOnce(() => {
      throw new Error("Authorization: Bearer FAKE_TELEMETRY");
    });
    try {
      phLogger.error("client_secret=FAKE_MESSAGE", {
        error: new Error("refreshToken=FAKE_ERROR"),
        detail: "access_token=FAKE_DETAIL",
        requestId: "req_fixture",
      });
      const fields = spy.mock.calls[0][1] as {
        error: Error;
        telemetryError: Error;
      };
      const serialized = JSON.stringify({
        calls: spy.mock.calls,
        error: fields.error.message,
        stack: fields.error.stack,
        telemetry: fields.telemetryError.message,
      });
      expect(serialized).not.toContain("FAKE_");
      expect(serialized).toContain("req_fixture");
    } finally {
      spy.mockRestore();
    }
  });

  beforeEach(() => {
    mockCapture.mockClear();
    mockCaptureException.mockClear();
    mockGetFlag.mockReset();
    mockGetFeatureFlagResult.mockReset();
    mockEvaluateFlags.mockReset();
    mockPostHogClient.mockClear();
    mockEmitPostHogLog.mockClear();
  });

  it("distinguishes a disabled boolean flag from an unavailable evaluation", async () => {
    mockGetFlag.mockReturnValueOnce(false);
    mockEvaluateFlags.mockResolvedValueOnce({ getFlag: mockGetFlag });
    await expect(
      getPostHogBooleanFlagDecisionForUser("history", "user"),
    ).resolves.toBe(false);
    mockEvaluateFlags.mockRejectedValueOnce(new Error("private service error"));
    await expect(
      getPostHogBooleanFlagDecisionForUser("history", "user"),
    ).resolves.toBeNull();
  });

  it("evaluates multivariate flags and ignores non-variant values", async () => {
    mockGetFeatureFlagResult.mockResolvedValueOnce({
      enabled: true,
      variant: "test",
    });
    await expect(
      getPostHogFeatureFlagVariantForUser(
        "hac46-pro-monthly-29-pricing",
        "user_123",
        {
          sendFeatureFlagEvents: false,
          personProperties: { subscription_tier: "pro" },
        },
      ),
    ).resolves.toBe("test");
    expect(mockGetFeatureFlagResult).toHaveBeenLastCalledWith(
      "hac46-pro-monthly-29-pricing",
      "user_123",
      {
        sendFeatureFlagEvents: false,
        personProperties: { subscription_tier: "pro" },
      },
    );

    mockGetFlag.mockReturnValueOnce(true);
    mockEvaluateFlags.mockResolvedValueOnce({ getFlag: mockGetFlag });
    await expect(
      getPostHogFeatureFlagVariantForUser(
        "hac46-pro-monthly-29-pricing",
        "user_123",
      ),
    ).resolves.toBeUndefined();

    mockEvaluateFlags.mockRejectedValueOnce(new Error("unavailable"));
    await expect(
      getPostHogFeatureFlagVariantForUser(
        "hac46-pro-monthly-29-pricing",
        "user_123",
      ),
    ).resolves.toBeUndefined();
  });
  it.each([true, false, undefined])(
    "evaluates deferred boolean assignment %s without emitting flag access",
    async (enabled) => {
      mockGetFeatureFlagResult.mockResolvedValueOnce(
        enabled === undefined ? undefined : { enabled },
      );
      await expect(
        getPostHogBooleanFlagDecisionForUser(
          "deferred-boolean-test",
          "user",
          { subscription_tier: "free" },
          { sendFeatureFlagEvents: false },
        ),
      ).resolves.toBe(enabled ?? null);
      expect(mockGetFeatureFlagResult).toHaveBeenCalledWith(
        "deferred-boolean-test",
        "user",
        {
          personProperties: { subscription_tier: "free" },
          sendFeatureFlagEvents: false,
        },
      );
      expect(mockEvaluateFlags).not.toHaveBeenCalled();
      expect(mockCapture).not.toHaveBeenCalled();
    },
  );

  it.each(["test", true, false, undefined, 42])(
    "preserves raw flag value %s and unavailable results",
    async (value) => {
      mockGetFlag.mockReturnValueOnce(value);
      mockEvaluateFlags.mockResolvedValueOnce({ getFlag: mockGetFlag });
      await expect(
        getPostHogFeatureFlagRawValueForUser("retention", "user"),
      ).resolves.toBe(
        typeof value === "boolean" || typeof value === "string" ? value : null,
      );
      expect(mockEvaluateFlags).toHaveBeenCalledWith("user", {
        flagKeys: ["retention"],
      });
    },
  );

  it("preserves variant lookups with automatic exposure and suppressed lookup failures", async () => {
    mockGetFlag.mockReturnValueOnce("control");
    mockEvaluateFlags.mockResolvedValueOnce({ getFlag: mockGetFlag });
    await expect(
      getPostHogFeatureFlagVariantForUser("experiment", "user", {
        personProperties: { subscription_tier: "pro" },
      }),
    ).resolves.toBe("control");
    expect(mockEvaluateFlags).toHaveBeenLastCalledWith("user", {
      flagKeys: ["experiment"],
      personProperties: { subscription_tier: "pro" },
    });
    expect(mockGetFeatureFlagResult).not.toHaveBeenCalled();

    mockGetFeatureFlagResult.mockRejectedValueOnce(new Error("unavailable"));
    await expect(
      getPostHogFeatureFlagVariantForUser("experiment", "user", {
        sendFeatureFlagEvents: false,
      }),
    ).resolves.toBeUndefined();
  });

  it("keeps info and warning records in Logs without duplicating product events", () => {
    phLogger.info("request_finished", { requestId: "req_123" });
    phLogger.warn("retry_scheduled", { requestId: "req_123" });

    expect(mockEmitPostHogLog).toHaveBeenCalledTimes(2);
    expect(mockPostHogClient).not.toHaveBeenCalled();
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it("falls back to the console when a structured warning cannot be emitted", () => {
    const consoleWarn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    mockEmitPostHogLog.mockReturnValueOnce(false);

    phLogger.warn("retry_scheduled", { requestId: "req_123" });

    expect(consoleWarn).toHaveBeenCalledWith("retry_scheduled", {
      requestId: "req_123",
    });
    expect(mockPostHogClient).not.toHaveBeenCalled();
    expect(mockCapture).not.toHaveBeenCalled();

    consoleWarn.mockRestore();
  });

  it("continues sending errors to exception tracking", () => {
    phLogger.error("provider_failed", {
      userId: "user_123",
      error: new Error("provider failed"),
      requestId: "req_123",
    });

    expect(mockEmitPostHogLog).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it("redacts signed URLs and raw causes before exception capture", () => {
    const signedUrl =
      "https://bucket.s3.amazonaws.com/user-files/user_123/private-image.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=access-key&X-Amz-Signature=signature-secret";
    const error = Object.assign(
      new Error(`Provider could not fetch ${signedUrl}`),
      {
        cause: new Error(`Upstream rejected ${signedUrl}`),
      },
    );

    phLogger.error(`provider_failed ${signedUrl}`, {
      userId: "user_123",
      error,
      requestId: "req_123",
      message: signedUrl,
    });

    const capturedError = mockCaptureException.mock.calls[0]?.[0] as Error;
    const capturedProperties = mockCaptureException.mock.calls[0]?.[2];
    const emittedLog = mockEmitPostHogLog.mock.calls[0]?.[0];
    const serialized = JSON.stringify({
      message: capturedError.message,
      stack: capturedError.stack,
      properties: capturedProperties,
      log: emittedLog,
    });

    expect(capturedError).toBeInstanceOf(Error);
    expect(serialized).toContain("[Redacted signed URL]");
    expect(serialized).not.toContain("user-files");
    expect(serialized).not.toContain("access-key");
    expect(serialized).not.toContain("signature-secret");
    expect("cause" in capturedError).toBe(false);
    expect(emittedLog?.body).toBe("provider_failed [Redacted signed URL]");
    expect(capturedProperties?.message).toBe(
      "provider_failed [Redacted signed URL]",
    );
  });

  it("redacts signed URLs from error console fallbacks", () => {
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const signedUrl =
      "https://bucket.s3.amazonaws.com/user-files/user_123/private-image.png?X-Amz-Credential=access-key&X-Amz-Signature=signature-secret";
    mockCaptureException.mockImplementationOnce(() => {
      throw new Error(`Telemetry failed for ${signedUrl}`);
    });

    try {
      phLogger.error(`provider_failed ${signedUrl}`, {
        error: new Error(`Provider failed for ${signedUrl}`),
        message: signedUrl,
      });

      const serialized = JSON.stringify(consoleError.mock.calls);

      expect(serialized).toContain("[Redacted signed URL]");
      expect(serialized).not.toContain("user-files");
      expect(serialized).not.toContain("access-key");
      expect(serialized).not.toContain("signature-secret");
    } finally {
      consoleError.mockRestore();
    }
  });

  it("omits enumerable provider payloads from error console fallbacks", () => {
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const privateAttachmentText = "PRIVATE_ATTACHMENT_TEXT";
    const inlineImage = "data:image/png;base64,PRIVATE_INLINE_IMAGE";
    const error = Object.assign(new Error("Provider request failed"), {
      responseBody: JSON.stringify({
        file_annotations: [{ parsed_content: privateAttachmentText }],
      }),
      data: { preview: inlineImage },
    });
    mockCaptureException.mockImplementationOnce(() => {
      throw new Error("telemetry unavailable");
    });

    try {
      phLogger.error("provider_failed", { error });

      const safeFields = consoleError.mock.calls[0]?.[1] as
        { error?: Error } | undefined;
      const serialized = JSON.stringify(consoleError.mock.calls);
      expect(safeFields?.error).toBeInstanceOf(Error);
      expect(safeFields?.error?.message).toBe("Provider request failed");
      expect("responseBody" in (safeFields?.error ?? {})).toBe(false);
      expect(serialized).not.toContain(privateAttachmentText);
      expect(serialized).not.toContain(inlineImage);
      expect(serialized).not.toContain("responseBody");
    } finally {
      consoleError.mockRestore();
    }
  });

  it("passes stable event UUIDs to PostHog without leaking them into properties", () => {
    phLogger.event("checkout_started", {
      userId: "user_123",
      eventUuid: "b01882bb-b996-52d2-aaca-b2f4edc0fa3d",
      checkout_attempt_id: "ca_12345678",
    });

    expect(mockCapture).toHaveBeenCalledWith({
      distinctId: "user_123",
      event: "checkout_started",
      uuid: "b01882bb-b996-52d2-aaca-b2f4edc0fa3d",
      properties: {
        checkout_attempt_id: "ca_12345678",
      },
    });
  });

  it("sends a valid event time as the capture timestamp, not a property", () => {
    mockCapture.mockClear();
    const paidAt = new Date("2026-06-21T00:00:00.000Z");

    phLogger.event("subscription_started", {
      userId: "user_123",
      eventUuid: "b01882bb-b996-52d2-aaca-b2f4edc0fa3d",
      eventTimestamp: paidAt,
      stripe_invoice_id: "in_1",
      $set: { subscription_tier: "pro" },
    });

    expect(mockCapture).toHaveBeenCalledWith({
      distinctId: "user_123",
      event: "subscription_started",
      uuid: "b01882bb-b996-52d2-aaca-b2f4edc0fa3d",
      timestamp: paidAt,
      properties: {
        stripe_invoice_id: "in_1",
        $set: { subscription_tier: "pro" },
      },
    });
  });

  it.each([
    ["an invalid Date", new Date(Number.NaN)],
    ["a non-Date value", "2026-06-21T00:00:00.000Z"],
  ])("still captures the event, at ingestion time, given %s", (_, value) => {
    mockCapture.mockClear();

    phLogger.event("subscription_started", {
      userId: "user_123",
      eventTimestamp: value as unknown as Date,
      stripe_invoice_id: "in_1",
    });

    expect(mockCapture).toHaveBeenCalledTimes(1);
    const captured = mockCapture.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(captured).not.toHaveProperty("timestamp");
    expect(captured.properties).toEqual({ stripe_invoice_id: "in_1" });
  });

  it("keeps existing callers without a timestamp unchanged", () => {
    mockCapture.mockClear();

    phLogger.event("invoice_paid", { userId: "user_123", amount: 20 });

    expect(mockCapture).toHaveBeenCalledWith({
      distinctId: "user_123",
      event: "invoice_paid",
      properties: { amount: 20 },
    });
  });

  describe("prompt event flush", () => {
    beforeEach(() => {
      mockFlush.mockReset();
    });

    it("leaves ordinary events to the normal batch", () => {
      phLogger.event("invoice_paid", { userId: "user_123" });
      phLogger.event("invoice_paid", { userId: "user_123" }, { flush: false });
      expect(mockCapture).toHaveBeenCalledTimes(2);
      expect(mockFlush).not.toHaveBeenCalled();
    });

    it("sends the queued batch after capture without waiting for delivery", () => {
      const order: string[] = [];
      mockCapture.mockImplementationOnce(() => order.push("capture"));
      mockFlush.mockImplementationOnce(() => {
        order.push("flush");
        return new Promise(() => undefined);
      });
      expect(
        phLogger.event("checkpoint_finished", { userId: "u" }, { flush: true }),
      ).toBeUndefined();
      expect(order).toEqual(["capture", "flush"]);
    });

    it.each<[string, () => void]>([
      [
        "rejects",
        () => mockFlush.mockRejectedValueOnce(new Error("network down")),
      ],
      [
        "throws",
        () =>
          mockFlush.mockImplementationOnce(() => {
            throw new Error("closed");
          }),
      ],
    ])(
      "contains a flush that %s without an unhandled rejection",
      async (_, arrange) => {
        arrange();
        const unhandled = jest.fn();
        process.on("unhandledRejection", unhandled);
        try {
          expect(() =>
            phLogger.event("checkpoint_finished", {}, { flush: true }),
          ).not.toThrow();
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(mockFlush).toHaveBeenCalledTimes(1);
          expect(unhandled).not.toHaveBeenCalled();
        } finally {
          process.off("unhandledRejection", unhandled);
        }
      },
    );
  });
});
