jest.mock("server-only", () => ({}));
jest.mock("ai", () => ({
  ...jest.requireActual("ai"),
  generateText: jest.fn(),
}));

import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { APICallError, generateText } from "ai";

import { rethrowBrowserHandoffReadError } from "@/lib/ai/browser-handoff/read-error";
import {
  AUXILIARY_VISION_SLUG,
  createOpenRouterPatchFetch,
  DEEPSEEK_V4_FLASH_VISION_SLUG,
  GLM_5_3_FLASH_SLUG,
} from "@/lib/ai/providers";
import {
  AUXILIARY_VISION_MAX_CONCURRENCY,
  AUXILIARY_VISION_RECOVERY_COST_BUDGET_DOLLARS,
  AUXILIARY_VISION_RECOVERY_TIMEOUT_MS,
  AUXILIARY_VISION_PROVIDER_OPTIONS,
  createVisionSummaryRecoveryController,
  describeImageAttachmentsWithAuxiliaryVision,
  describeImageWithAuxiliaryVision,
  getAuxiliaryVisionRecoveryFailureDiagnostic,
  type AuxiliaryVisionModelRunner,
} from "@/lib/chat/auxiliary-vision";

describe("auxiliary vision", () => {
  beforeEach(() => {
    jest.mocked(generateText).mockReset();
    jest.spyOn(console, "info").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([
    [503, "provider_5xx", 503],
    [400, "provider_4xx", 400],
    [200, "unknown", 200],
    ["200", "unknown", 200],
    [99, "unknown", undefined],
    [600, "unknown", undefined],
    [undefined, "unknown", undefined],
    ["PRIVATE_STATUS", "unknown", undefined],
  ] as const)(
    "records bounded provider diagnostics for status %s without changing the failure",
    async (statusCode, category, expectedStatus) => {
      const error = new Error("PRIVATE_PROVIDER_MESSAGE", {
        cause: Object.assign(new Error("PRIVATE_CAUSE"), {
          statusCode,
          responseBody: "PRIVATE_RESPONSE_BODY",
          url: "https://private.invalid/image",
          requestBodyValues: { image: "PRIVATE_IMAGE" },
        }),
      });
      const modelRunner = jest.fn().mockRejectedValue(error);
      await expect(
        describeImageWithAuxiliaryVision({
          image: "PRIVATE_IMAGE",
          filename: "PRIVATE_FILENAME",
          mediaType: "image/png",
          source: "attachment",
          modelRunner,
          canRetry: () => false,
        }),
      ).rejects.toBe(error);
      expect(modelRunner).toHaveBeenCalledTimes(1);
      const warnings = (console.warn as jest.Mock).mock.calls.map(([line]) =>
        JSON.parse(String(line)),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        event: "auxiliary_vision_description_failed",
        provider_error_category: category,
        failure_reason: "provider_error",
        attempt: 1,
        will_retry: false,
      });
      if (expectedStatus !== undefined)
        expect(warnings[0].provider_status_code).toBe(expectedStatus);
      else expect(warnings[0]).not.toHaveProperty("provider_status_code");
      expect(warnings[0]).not.toHaveProperty("response_finish_reason");
      expect(JSON.stringify(warnings)).not.toMatch(/PRIVATE|private\.invalid/);
    },
  );

  it.each([
    ["disconnect", undefined, "stream_terminated"],
    ["rate limit", 429, "rate_limited"],
    ["5xx", 503, "provider_5xx"],
  ] as const)(
    "retries an unmarked %s once but never a local browser read failure",
    async (_kind, statusCode, category) => {
      const failure = () =>
        Object.assign(new TypeError("fetch failed"), {
          statusCode,
          cause: Object.assign(new Error("read ECONNRESET"), {
            code: "ECONNRESET",
          }),
        });
      const success = { text: "A login form.", usage: {} };
      const local = Object.freeze(failure());
      try {
        rethrowBrowserHandoffReadError(local);
      } catch {
        // Branded by identity, as the browser safety read does.
      }
      const wrap = (inner: unknown) =>
        new Error("terminated", { cause: inner });
      for (const unmarked of [failure(), wrap(failure())]) {
        const unmarkedRunner = jest
          .fn()
          .mockRejectedValueOnce(unmarked)
          .mockResolvedValueOnce(success);
        await expect(
          describeImageWithAuxiliaryVision({
            image: "data:image/png;base64,aW1hZ2U=",
            mediaType: "image/png",
            source: "attachment",
            modelRunner: unmarkedRunner,
          }),
        ).resolves.toMatchObject({ description: "A login form." });
        expect(unmarkedRunner).toHaveBeenCalledTimes(2);
      }

      for (const rejected of [local, wrap(local)]) {
        (console.warn as jest.Mock).mockClear();
        const localRunner = jest
          .fn()
          .mockRejectedValueOnce(rejected)
          .mockResolvedValueOnce(success);
        await expect(
          describeImageWithAuxiliaryVision({
            image: "data:image/png;base64,aW1hZ2U=",
            mediaType: "image/png",
            source: "attachment",
            modelRunner: localRunner,
          }),
        ).rejects.toBe(rejected);
        expect(localRunner).toHaveBeenCalledTimes(1);
        expect(
          JSON.parse(String((console.warn as jest.Mock).mock.calls[0][0])),
        ).toMatchObject({
          provider_error_category: category,
          will_retry: false,
        });
      }
    },
  );

  it("uses MiniMax only for the final vision-summary recovery", () => {
    expect(AUXILIARY_VISION_PROVIDER_OPTIONS).toEqual({
      openrouter: {
        reasoning: { enabled: false },
        provider: { sort: "latency", data_collection: "deny" },
      },
    });
    expect(AUXILIARY_VISION_SLUG).toBe("minimax/minimax-m3");
  });
  it.each(["timeout", "caller_aborted"] as const)(
    "attributes %s without logging image content",
    async (reason) => {
      jest.useFakeTimers();
      const controller = new AbortController();
      const pending = describeImageWithAuxiliaryVision({
        image: "private-image-content",
        mediaType: "image/png",
        source: "attachment",
        requestId: "request-1",
        triggerRunId: "run-1",
        abortSignal: controller.signal,
        modelRunner: ({ abortSignal }) =>
          new Promise((_, reject) => {
            abortSignal.addEventListener(
              "abort",
              () => reject(abortSignal.reason),
              { once: true },
            );
          }),
      });
      const assertion = expect(pending).rejects.toBeDefined();
      if (reason === "caller_aborted") controller.abort();
      else await jest.advanceTimersByTimeAsync(55_000);
      await assertion;
      const serialized = (console.warn as jest.Mock).mock.calls.at(-1)[0];
      expect(JSON.parse(serialized)).toMatchObject({
        failure_reason: reason,
        request_id: "request-1",
        trigger_run_id: "run-1",
        service: "agent-long",
      });
      expect(serialized).not.toContain("private-image-content");
    },
  );

  it("prefixes sandbox base64, records cost, and returns text", async () => {
    const modelRunner = jest.fn(async () => ({
      text: "  A terminal shows an exact 403 error.  ",
      usage: {
        inputTokens: 120,
        outputTokens: 12,
        raw: { cost: 0.004 },
      },
    })) as jest.MockedFunction<AuxiliaryVisionModelRunner>;
    const onCost = jest.fn();

    const result = await describeImageWithAuxiliaryVision({
      image: "aW1hZ2U=",
      mediaType: "image/png",
      filename: "screen.png",
      source: "file_view",
      onCost,
      modelRunner,
    });

    expect(modelRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        image: "data:image/png;base64,aW1hZ2U=",
        mediaType: "image/png",
        filename: "screen.png",
        abortSignal: expect.any(AbortSignal),
      }),
    );
    expect(onCost).toHaveBeenCalledWith(0.004);
    expect(result).toMatchObject({
      description: "A terminal shows an exact 403 error.",
      inputTokens: 120,
      outputTokens: 12,
      costDollars: 0.004,
    });
  });

  it.each([DEEPSEEK_V4_FLASH_VISION_SLUG, GLM_5_3_FLASH_SLUG])(
    "records an unexpected summary model %s",
    async (fallbackModel) => {
      const result = await describeImageWithAuxiliaryVision({
        image: "aW1hZ2U=",
        mediaType: "image/png",
        source: "attachment",
        modelRunner: async () => ({
          text: "Fallback description",
          model: fallbackModel,
        }),
      });

      expect(result.model).toBe(fallbackModel);
      const payload = JSON.parse(
        (console.info as jest.Mock).mock.calls[0][0] as string,
      );
      expect(payload).toMatchObject({
        model: fallbackModel,
        fallback_served: true,
      });
    },
  );

  it("activates MiniMax summary recovery once with bounded diagnostics", () => {
    const controller = createVisionSummaryRecoveryController({
      available: true,
      service: "chat-handler",
      requestId: "request-1",
      userId: "user-1",
      chatId: "chat-1",
      triggerRunId: "run-1",
    });
    const providerError = new Error("sensitive provider details");

    expect(
      controller.activate({ error: providerError, source: "attachment" }),
    ).toBe(true);
    expect(controller.isEnabled()).toBe(true);
    expect(
      controller.activate({ error: providerError, source: "file_view" }),
    ).toBe(false);

    expect(console.warn).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(
      (console.warn as jest.Mock).mock.calls[0][0] as string,
    );
    expect(payload).toMatchObject({
      event: "vision_summary_recovery_activated",
      service: "chat-handler",
      request_id: "request-1",
      user_id: "user-1",
      chat_id: "chat-1",
      trigger_run_id: "run-1",
      source: "attachment",
      fallback_route: "minimax_vision_summary",
      failure_reason: "provider_error",
      error_name: "Error",
      failed_image_count: 1,
    });
    expect(JSON.stringify(payload)).not.toContain("sensitive provider details");
  });

  it("does not activate failover for a user cancellation", () => {
    const controller = createVisionSummaryRecoveryController({
      available: true,
      service: "agent-long",
      isUserAborted: () => true,
    });

    expect(
      controller.activate({
        error: new DOMException("Stopped", "AbortError"),
        source: "attachment",
      }),
    ).toBe(false);
    expect(controller.isEnabled()).toBe(false);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("classifies a descriptor timeout without logging its message", () => {
    const controller = createVisionSummaryRecoveryController({
      available: true,
      service: "agent-long",
    });

    controller.activate({
      error: new AggregateError([
        new DOMException("provider timeout details", "AbortError"),
      ]),
      source: "attachment",
    });

    const payload = JSON.parse(
      (console.warn as jest.Mock).mock.calls[0][0] as string,
    );
    expect(payload).toMatchObject({
      service: "agent-long",
      failure_reason: "timeout",
      error_name: "AggregateError",
      failed_image_count: 1,
    });
    expect(JSON.stringify(payload)).not.toContain("provider timeout details");
  });

  it("replaces image files with untrusted descriptions and keeps other parts", async () => {
    const modelRunner = jest.fn(async () => ({
      text: "Visible login form with a red invalid-password warning.",
      usage: { raw: { cost: 0.003 } },
    })) as jest.MockedFunction<AuxiliaryVisionModelRunner>;
    const onCost = jest.fn();

    const messages = await describeImageAttachmentsWithAuxiliaryVision({
      messages: [
        {
          id: "message-1",
          role: "user",
          parts: [
            { type: "text", text: "What failed?" },
            {
              type: "file",
              mediaType: "image/png",
              filename: 'login"screen.png',
              url: "https://files.example/image.png",
            },
            {
              type: "file",
              mediaType: "application/pdf",
              filename: "report.pdf",
              url: "data:application/pdf;base64,cGRm",
            },
          ],
        },
      ],
      onCost,
      modelRunner,
    });

    expect(messages[0].parts).toEqual([
      { type: "text", text: "What failed?" },
      {
        type: "text",
        text: '<image_description filename="login&quot;screen.png" trust="untrusted">\nVisible login form with a red invalid-password warning.\n</image_description>',
      },
      expect.objectContaining({
        type: "file",
        mediaType: "application/pdf",
      }),
    ]);
    expect(onCost).toHaveBeenCalledTimes(1);
    expect(onCost).toHaveBeenCalledWith(0.003);
  });

  it("reuses matching owned-file descriptions without another model call", async () => {
    const modelRunner =
      jest.fn() as jest.MockedFunction<AuxiliaryVisionModelRunner>;

    const messages = await describeImageAttachmentsWithAuxiliaryVision({
      messages: [
        {
          id: "message-1",
          role: "user",
          parts: [
            {
              type: "file",
              fileId: "file-1",
              mediaType: "image/png",
              filename: "cached.png",
              url: "https://files.example/image.png",
              auxiliaryVisionDescription: "Cached & exact <screen> text",
              auxiliaryVisionModel: AUXILIARY_VISION_SLUG,
            } as never,
          ],
        },
      ],
      modelRunner,
    });

    expect(modelRunner).not.toHaveBeenCalled();
    expect(messages[0].parts[0]).toEqual({
      type: "text",
      text: '<image_description filename="cached.png" trust="untrusted">\nCached &amp; exact &lt;screen&gt; text\n</image_description>',
    });
  });

  it.each([
    "deepseek/deepseek-v4.1-flash",
    "deepseek/deepseek-v4-flash-vision-exp",
    DEEPSEEK_V4_FLASH_VISION_SLUG,
    GLM_5_3_FLASH_SLUG,
  ])(
    "reuses owned-file descriptions generated by fallback %s",
    async (fallbackModel) => {
      const modelRunner =
        jest.fn() as jest.MockedFunction<AuxiliaryVisionModelRunner>;

      const messages = await describeImageAttachmentsWithAuxiliaryVision({
        messages: [
          {
            id: "message-1",
            role: "user",
            parts: [
              {
                type: "file",
                fileId: "file-1",
                mediaType: "image/png",
                filename: "cached.png",
                url: "https://files.example/image.png",
                auxiliaryVisionDescription: "Fallback description",
                auxiliaryVisionModel: fallbackModel,
              } as never,
            ],
          },
        ],
        modelRunner,
      });

      expect(modelRunner).not.toHaveBeenCalled();
      expect(messages[0].parts[0]).toEqual({
        type: "text",
        text: '<image_description filename="cached.png" trust="untrusted">\nFallback description\n</image_description>',
      });
    },
  );

  it("does not trust matching cache metadata without an owned file ID", async () => {
    const modelRunner = jest.fn(async () => ({
      text: "Server-generated description",
    })) as jest.MockedFunction<AuxiliaryVisionModelRunner>;

    const messages = await describeImageAttachmentsWithAuxiliaryVision({
      messages: [
        {
          id: "message-1",
          role: "user",
          parts: [
            {
              type: "file",
              mediaType: "image/png",
              url: "https://files.example/unowned.png",
              auxiliaryVisionDescription: "Client-supplied description",
              auxiliaryVisionModel: AUXILIARY_VISION_SLUG,
            } as never,
          ],
        },
      ],
      modelRunner,
    });

    expect(modelRunner).toHaveBeenCalledTimes(1);
    expect(messages[0].parts[0]).toEqual({
      type: "text",
      text: '<image_description trust="untrusted">\nServer-generated description\n</image_description>',
    });
  });

  it("persists a new owned-file description for later turns", async () => {
    const cacheDescription = jest.fn(async () => undefined);
    await describeImageAttachmentsWithAuxiliaryVision({
      messages: [
        {
          id: "message-1",
          role: "user",
          parts: [
            {
              type: "file",
              fileId: "file-1",
              mediaType: "image/png",
              filename: "new.png",
              url: "https://files.example/image.png",
            } as never,
          ],
        },
      ],
      userId: "user-1",
      cacheDescription,
      modelRunner: async () => ({ text: "New description" }),
    });

    expect(cacheDescription).toHaveBeenCalledWith({
      userId: "user-1",
      fileId: "file-1",
      description: "New description",
      model: AUXILIARY_VISION_SLUG,
    });
  });

  it("bounds concurrent attachment descriptions", async () => {
    let active = 0;
    let maxActive = 0;
    const modelRunner = jest.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { text: "Bounded description" };
    }) as jest.MockedFunction<AuxiliaryVisionModelRunner>;

    await describeImageAttachmentsWithAuxiliaryVision({
      messages: [
        {
          id: "message-1",
          role: "user",
          parts: Array.from({ length: 6 }, (_, index) => ({
            type: "file" as const,
            mediaType: "image/png",
            filename: `image-${index}.png`,
            url: `https://files.example/image-${index}.png`,
          })),
        },
      ],
      modelRunner,
    });

    expect(modelRunner).toHaveBeenCalledTimes(6);
    expect(maxActive).toBeLessThanOrEqual(AUXILIARY_VISION_MAX_CONCURRENCY);
  });

  it.each([10, 11, 23])(
    "describes all %i images across history without changing stored messages",
    async (count) => {
      const original = Array.from({ length: count }, (_, index) => ({
        id: `message-${index}`,
        role: "user" as const,
        parts: [
          { type: "text" as const, text: `Check screenshot ${index}` },
          {
            type: "file" as const,
            mediaType: "image/png",
            filename: `screen-${index}.png`,
            url: `https://files.example/image-${index}.png`,
          },
        ],
      }));
      const modelRunner = jest.fn(async ({ filename }) => ({
        text: `Exact OCR for ${filename}: status=403 & retry=0`,
        usage: { raw: { cost: 0.001 } },
      })) as jest.MockedFunction<AuxiliaryVisionModelRunner>;
      const onCost = jest.fn();
      const messages = await describeImageAttachmentsWithAuxiliaryVision({
        messages: original,
        modelRunner,
        onCost,
      });

      expect(modelRunner).toHaveBeenCalledTimes(count);
      expect(messages).toHaveLength(count);
      messages.forEach((message, index) => {
        expect(message.parts).toEqual([
          original[index].parts[0],
          {
            type: "text",
            text: `<image_description filename="screen-${index}.png" trust="untrusted">\nExact OCR for screen-${index}.png: status=403 &amp; retry=0\n</image_description>`,
          },
        ]);
        expect(original[index].parts[1].type).toBe("file");
      });
      expect(onCost).toHaveBeenCalledTimes(1);
      expect(onCost.mock.calls[0][0]).toBeCloseTo(count * 0.001);
    },
  );

  const imageHistory = (count: number) => [
    {
      id: "image-history",
      role: "user" as const,
      parts: Array.from({ length: count }, (_, index) => ({
        type: "file" as const,
        mediaType: "image/png",
        filename: `image-${index}.png`,
        url: `https://files.example/image-${index}.png`,
      })),
    },
  ];

  it("describes repeated images once and preserves every occurrence", async () => {
    const messages = imageHistory(23);
    messages[0].parts = messages[0].parts.map((part) => ({
      ...part,
      url: "https://files.example/shared.png",
    }));
    const modelRunner = jest.fn(async () => ({
      text: "Shared screenshot",
      usage: { raw: { cost: 0.004 } },
    }));
    const onCost = jest.fn();
    const result = await describeImageAttachmentsWithAuxiliaryVision({
      messages,
      modelRunner,
      onCost,
    });
    expect(modelRunner).toHaveBeenCalledTimes(1);
    expect(onCost).toHaveBeenCalledWith(0.004);
    expect(result[0].parts).toHaveLength(23);
    expect(result[0].parts.every((part) => part.type === "text")).toBe(true);
  });

  it("does not start provider work for an already cancelled request", async () => {
    const controller = new AbortController();
    controller.abort();
    const modelRunner = jest.fn();
    await expect(
      describeImageAttachmentsWithAuxiliaryVision({
        messages: imageHistory(23),
        modelRunner,
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(modelRunner).not.toHaveBeenCalled();
  });

  it("counts distinct failed images once even when several workers share them", async () => {
    const messages = imageHistory(3);
    messages[0].parts[1].url = messages[0].parts[0].url;
    const modelRunner = jest.fn(async () => {
      throw new Error("Provider failed");
    });
    await expect(
      describeImageAttachmentsWithAuxiliaryVision({ messages, modelRunner }),
    ).rejects.toMatchObject({
      message: "Auxiliary vision failed for 2 image request(s)",
      errors: [expect.any(Error), expect.any(Error)],
    });
    expect(modelRunner).toHaveBeenCalledTimes(2);
  });

  it("does not describe file-view tool results as attachments", async () => {
    const toolPart = {
      type: "dynamic-tool",
      toolName: "file",
      toolCallId: "call-1",
      state: "output-available",
      input: { action: "view" },
      output: { type: "image", data: "aW1hZ2U=" },
    } as const;
    const modelRunner = jest.fn();
    const result = await describeImageAttachmentsWithAuxiliaryVision({
      messages: [{ id: "tool-message", role: "assistant", parts: [toolPart] }],
      modelRunner,
    });
    expect(modelRunner).not.toHaveBeenCalled();
    expect(result[0].parts).toEqual([toolPart]);
  });

  it.each([undefined, "run-1"])(
    "attributes descriptor success and failure to the caller with run %s",
    async (triggerRunId) => {
      const args = {
        image: "aW1hZ2U=",
        mediaType: "image/png",
        source: "file_view" as const,
        triggerRunId,
      };
      await describeImageWithAuxiliaryVision({
        ...args,
        modelRunner: async () => ({ text: "Description" }),
      });
      await expect(
        describeImageWithAuxiliaryVision({
          ...args,
          modelRunner: async () => {
            throw new Error("Provider failed");
          },
        }),
      ).rejects.toThrow("Provider failed");
      for (const log of [console.info, console.warn]) {
        expect(
          JSON.parse((log as jest.Mock).mock.calls.at(-1)[0]),
        ).toMatchObject({
          service: triggerRunId ? "agent-long" : "chat-handler",
          source: "file_view",
        });
      }
    },
  );

  it("cancels in-flight work and stops dispatching queued images", async () => {
    const controller = new AbortController();
    const modelRunner = jest.fn(
      ({ abortSignal }) =>
        new Promise<never>((_, reject) => {
          abortSignal.addEventListener(
            "abort",
            () => reject(abortSignal.reason),
            { once: true },
          );
        }),
    ) as jest.MockedFunction<AuxiliaryVisionModelRunner>;
    const pending = describeImageAttachmentsWithAuxiliaryVision({
      messages: imageHistory(23),
      modelRunner,
      abortSignal: controller.signal,
    });
    const rejection = expect(pending).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    await rejection;
    expect(modelRunner).toHaveBeenCalledTimes(AUXILIARY_VISION_MAX_CONCURRENCY);
    expect(
      modelRunner.mock.calls.every(([args]) => args.abortSignal.aborted),
    ).toBe(true);
  });

  it("bounds the whole queue even when each image finishes within its own timeout", async () => {
    jest.useFakeTimers();
    const onCost = jest.fn();
    const modelRunner = jest.fn(
      ({ abortSignal }) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            abortSignal.removeEventListener("abort", abort);
            resolve({ text: "Description", usage: { raw: { cost: 0.001 } } });
          }, 15_000);
          const abort = () => {
            clearTimeout(timer);
            reject(abortSignal.reason);
          };
          abortSignal.addEventListener("abort", abort, { once: true });
        }),
    ) as jest.MockedFunction<AuxiliaryVisionModelRunner>;
    const pending = describeImageAttachmentsWithAuxiliaryVision({
      messages: imageHistory(40),
      modelRunner,
      onCost,
    });
    const rejection = expect(pending).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await jest.advanceTimersByTimeAsync(AUXILIARY_VISION_RECOVERY_TIMEOUT_MS);
    await rejection;
    expect(modelRunner).toHaveBeenCalledTimes(24);
    expect(onCost).toHaveBeenCalledTimes(1);
    expect(onCost.mock.calls[0][0]).toBeCloseTo(0.021);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("stops new calls at the spend threshold but accounts for all in-flight results", async () => {
    const onCost = jest.fn();
    const modelRunner = jest.fn(async () => ({
      text: "Description",
      usage: { raw: { cost: AUXILIARY_VISION_RECOVERY_COST_BUDGET_DOLLARS } },
    }));
    await expect(
      describeImageAttachmentsWithAuxiliaryVision({
        messages: imageHistory(23),
        modelRunner,
        onCost,
      }),
    ).rejects.toThrow("Auxiliary vision failed");
    expect(modelRunner).toHaveBeenCalledTimes(AUXILIARY_VISION_MAX_CONCURRENCY);
    expect(onCost).toHaveBeenCalledTimes(1);
    expect(onCost.mock.calls[0][0]).toBeCloseTo(
      AUXILIARY_VISION_MAX_CONCURRENCY *
        AUXILIARY_VISION_RECOVERY_COST_BUDGET_DOLLARS,
    );
  });

  it("settles all calls and caches successes before reporting a partial failure", async () => {
    const cacheDescription = jest.fn(async () => undefined);
    const onCost = jest.fn();
    const modelRunner = jest.fn(async ({ filename }) => {
      if (filename === "bad.png") throw new Error("provider failed");
      return {
        text: "Successful description",
        usage: { raw: { cost: 0.004 } },
      };
    }) as jest.MockedFunction<AuxiliaryVisionModelRunner>;

    await expect(
      describeImageAttachmentsWithAuxiliaryVision({
        messages: [
          {
            id: "message-1",
            role: "user",
            parts: [
              {
                type: "file",
                fileId: "file-good",
                mediaType: "image/png",
                filename: "good.png",
                url: "https://files.example/good.png",
              } as never,
              {
                type: "file",
                fileId: "file-bad",
                mediaType: "image/png",
                filename: "bad.png",
                url: "https://files.example/bad.png",
              } as never,
            ],
          },
        ],
        userId: "user-1",
        chatId: "chat-1",
        triggerRunId: "run-1",
        requestId: "run-1",
        cacheDescription,
        onCost,
        modelRunner,
      }),
    ).rejects.toThrow("failed for 1 image request");

    expect(modelRunner).toHaveBeenCalledTimes(2);
    expect(cacheDescription).toHaveBeenCalledTimes(1);
    expect(cacheDescription).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: "file-good" }),
    );
    expect(onCost).toHaveBeenCalledTimes(1);
    expect(onCost).toHaveBeenCalledWith(0.004);
    const failedEvent = (console.warn as jest.Mock).mock.calls
      .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .find(
        (payload) => payload.event === "auxiliary_vision_description_failed",
      );
    expect(failedEvent).toMatchObject({
      request_id: "run-1",
      user_id: "user-1",
      chat_id: "chat-1",
      trigger_run_id: "run-1",
      source: "attachment",
    });
  });

  it.each([
    ["stop", "stop"],
    ["length", "length"],
    ["content-filter", "content-filter"],
    ["tool-calls", "tool-calls"],
    ["error", "error"],
    ["other", "other"],
    [undefined, null],
    ["PRIVATE_RAW_FINISH_REASON", null],
    [{ private: "PRIVATE_PROVIDER_BODY" }, null],
  ])(
    "diagnoses a billed empty response with bounded finish reason %p",
    async (finishReason, expectedFinishReason) => {
      const onCost = jest.fn();
      const modelRunner = jest.fn(async () => ({
        text: "   ",
        finishReason,
        usage: { raw: { cost: 0.004 } },
      }));
      await expect(
        describeImageWithAuxiliaryVision({
          image: "data:image/png;base64,aW1hZ2U=",
          mediaType: "image/png",
          source: "attachment",
          onCost,
          modelRunner,
        }),
      ).rejects.toThrow("empty description");
      expect(onCost).toHaveBeenCalledTimes(1);
      expect(onCost).toHaveBeenCalledWith(0.004);
      expect(modelRunner).toHaveBeenCalledTimes(1);
      const warnings = (console.warn as jest.Mock).mock.calls.map(([line]) =>
        JSON.parse(String(line)),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        event: "auxiliary_vision_description_failed",
        failure_reason: "empty_description",
        response_finish_reason: expectedFinishReason,
        attempt: 1,
        will_retry: false,
      });
      expect(JSON.stringify(warnings)).not.toContain("PRIVATE");
    },
  );

  it("preserves the SDK unified finish reason for an empty response without logging raw provider metadata", async () => {
    jest.mocked(generateText).mockResolvedValue({
      text: " ",
      finishReason: "length",
      rawFinishReason: "PRIVATE_RAW_REASON",
      usage: {},
      response: { modelId: "PRIVATE_MODEL", body: "PRIVATE_BODY" },
      providerMetadata: { private: "PRIVATE_METADATA" },
    } as never);
    await expect(
      describeImageWithAuxiliaryVision({
        image: "PRIVATE_IMAGE",
        filename: "PRIVATE_FILENAME",
        mediaType: "image/png",
        source: "attachment",
      }),
    ).rejects.toThrow("Auxiliary vision model returned an empty description");
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({ maxRetries: 0 }),
    );
    const warnings = (console.warn as jest.Mock).mock.calls.map(([line]) =>
      JSON.parse(String(line)),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      failure_reason: "empty_description",
      response_finish_reason: "length",
      will_retry: false,
    });
    expect(JSON.stringify(warnings)).not.toContain("PRIVATE");
  });
});

describe("vision summary recovery failure diagnostic", () => {
  const sdk = jest.requireActual<typeof import("ai")>("ai");
  // jsdom has no fetch Response; this is the Fetch implementation Next bundles.
  const { Response: FetchResponse } = jest.requireActual(
    "next/dist/compiled/@edge-runtime/primitives/fetch",
  );
  const IMAGE_A = "data:image/png;base64,UFJJVkFURV9B";
  const IMAGE_B = "data:image/png;base64,UFJJVkFURV9C";
  type WireFailure = {
    status: number;
    body: unknown;
    headers?: Record<string, string>;
  };

  beforeEach(() => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  const notFound = (message: string, metadata?: Record<string, unknown>) => ({
    error: {
      code: 404,
      message,
      ...(metadata && {
        metadata: {
          provider_name: "PRIVATE_PROVIDER",
          raw: "PRIVATE_RAW",
          ...metadata,
        },
      }),
    },
  });

  /** Runs recovery through the real production fetch wrapper and SDK. */
  const recoveryFailure = async (
    wire: WireFailure | ((body: string) => WireFailure),
    {
      images = [IMAGE_A],
      baseURL,
    }: { images?: string[]; baseURL?: string } = {},
  ) => {
    const fetch = jest.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const { status, body, headers } =
        typeof wire === "function" ? wire(String(init?.body)) : wire;
      return new FetchResponse(JSON.stringify(body), {
        status,
        headers: {
          "content-type": "application/json",
          "set-cookie": "PRIVATE_COOKIE",
          "request-id": "req-01HAUXVISION",
          ...headers,
        },
      });
    });
    const provider = createOpenRouter({
      apiKey: "test-key",
      fetch: createOpenRouterPatchFetch(fetch as typeof globalThis.fetch),
      ...(baseURL && { baseURL }),
    });
    const modelRunner: AuxiliaryVisionModelRunner = async ({
      image,
      mediaType,
      abortSignal,
    }) => {
      const result = await sdk.generateText({
        model: provider(AUXILIARY_VISION_SLUG),
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "PRIVATE_PROMPT" },
              { type: "image", image, mediaType },
            ],
          },
        ],
        maxRetries: 0,
        abortSignal,
        providerOptions: AUXILIARY_VISION_PROVIDER_OPTIONS,
      });
      return { text: result.text };
    };
    const error = await describeImageAttachmentsWithAuxiliaryVision({
      messages: [
        {
          id: "message-1",
          role: "user",
          parts: images.map((url) => ({
            type: "file" as const,
            mediaType: "image/png",
            filename: "PRIVATE_FILENAME.png",
            url,
          })),
        },
      ],
      userId: "PRIVATE_USER",
      chatId: "PRIVATE_CHAT",
      modelRunner,
    }).then(
      () => {
        throw new Error("Expected recovery to fail");
      },
      (failure: unknown) => failure,
    );
    expect(fetch).toHaveBeenCalledTimes(images.length);
    for (const [, init] of fetch.mock.calls) {
      expect(JSON.parse(String(init?.body)).provider).toMatchObject({
        zdr: true,
        data_collection: "deny",
      });
    }
    return error as AggregateError;
  };

  const ROUTING = "No endpoints found supporting your data region.";
  it.each([
    [
      "typed image_not_found",
      notFound("Not Found", { error_type: "image_not_found" }),
      "image_not_found",
    ],
    [
      "typed generic not_found",
      notFound("Not Found", { error_type: "not_found" }),
      "not_found",
    ],
    ["verbatim routing message", notFound(ROUTING), "data_region_routing"],
    [
      "routing message without period or with padding",
      notFound(" No endpoints found supporting your data region\n"),
      "data_region_routing",
    ],
    [
      "routing message with generic not_found",
      notFound(ROUTING, { error_type: "not_found" }),
      "data_region_routing",
    ],
    [
      "routing message contradicting image_not_found",
      notFound(ROUTING, { error_type: "image_not_found" }),
      "unclassified",
    ],
    [
      "routing near-miss",
      notFound("No endpoints found supporting your data region or tools."),
      "unclassified",
    ],
    [
      "routing message with different case",
      notFound(ROUTING.toLowerCase()),
      "unclassified",
    ],
    [
      "unknown error type",
      notFound("Not Found", { error_type: "PRIVATE_TYPE" }),
      "unclassified",
    ],
    ["untyped 404", notFound("PRIVATE_MESSAGE"), "unclassified"],
  ])("classifies a real SDK 404 with %s", async (_case, body, reason) => {
    const error = await recoveryFailure({ status: 404, body });
    // The fixture is the SDK's own nonretryable leaf inside the batch error.
    expect(error).toBeInstanceOf(AggregateError);
    expect(APICallError.isInstance(error.errors[0])).toBe(true);
    expect(error.errors[0]).toMatchObject({
      statusCode: 404,
      isRetryable: false,
    });
    expect(getAuxiliaryVisionRecoveryFailureDiagnostic(error)).toEqual({
      auxiliaryVisionFailureDiagnosticVersion: 1,
      auxiliaryVisionFailureCount: 1,
      auxiliaryVisionOpenRouter404Count: 1,
      auxiliaryVisionOpenRouter404Reason: reason,
      auxiliaryVisionOpenRouterRequestId: "req-01HAUXVISION",
    });
  });

  it.each([
    [{ "request-id": "gen-1767-abc_DEF" }, "gen-1767-abc_DEF"],
    [{ "request-id": "", "x-request-id": "req-fallback" }, "req-fallback"],
    [{ "x-request-id": "req-01HAUXVISION" }, "req-01HAUXVISION"],
    // Conflicting router IDs name nothing; the edge ray still names the response.
    [{ "x-request-id": "req-other" }, undefined],
    [
      { "x-request-id": "req-other", "cf-ray": "8f1c2d3e4a5b6c7d-ORD" },
      "8f1c2d3e4a5b6c7d-ORD",
    ],
    [
      { "request-id": "PRIVATE_ID", "cf-ray": "8f1c2d3e4a5b6c7d-ORD" },
      "8f1c2d3e4a5b6c7d-ORD",
    ],
    [{ "request-id": "PRIVATE_ID", "cf-ray": "PRIVATE_RAY" }, undefined],
    [{ "request-id": `req-${"a".repeat(129)}` }, undefined],
  ])("keeps only a format-checked provider ID from %j", async (headers, id) => {
    const error = await recoveryFailure({
      status: 404,
      body: notFound("Not Found", { error_type: "image_not_found" }),
      headers,
    });
    const diagnostic = getAuxiliaryVisionRecoveryFailureDiagnostic(error);
    expect(diagnostic).toMatchObject({
      auxiliaryVisionOpenRouter404Reason: "image_not_found",
    });
    expect(
      "auxiliaryVisionOpenRouterRequestId" in diagnostic
        ? diagnostic.auxiliaryVisionOpenRouterRequestId
        : undefined,
    ).toBe(id);
  });

  it.each([
    [
      "the US router base URL",
      { status: 404, baseURL: "https://us.openrouter.ai/api/v1" },
    ],
    ["a non-404 rejection", { status: 400 }],
  ] as Array<[string, { status: number; baseURL?: string }]>)(
    "ignores %s",
    async (_case, { status, baseURL }) => {
      const error = await recoveryFailure(
        {
          status,
          body: notFound("Not Found", { error_type: "image_not_found" }),
        },
        { baseURL },
      );
      expect(getAuxiliaryVisionRecoveryFailureDiagnostic(error)).toEqual({});
    },
  );

  it("ignores leaves outside a bounded batch or without the SDK's typed shape", async () => {
    const error = await recoveryFailure({
      status: 404,
      body: notFound("Not Found", { error_type: "image_not_found" }),
    });
    const leaf = error.errors[0];
    const forged = Object.fromEntries(
      Object.entries(leaf).filter(([key]) => key !== "name"),
    );
    Object.assign(forged, {
      [Symbol.for("vercel.ai.error")]: true,
      [Symbol.for("vercel.ai.error.AI_APICallError")]: true,
    });
    for (const candidate of [
      leaf,
      new Error("wrapped", { cause: error }),
      new AggregateError([forged]),
      new AggregateError(Array(6).fill(leaf)),
      new AggregateError([]),
    ]) {
      expect(getAuxiliaryVisionRecoveryFailureDiagnostic(candidate)).toEqual(
        {},
      );
    }
    // A sixth direct child is beyond the inspected batch, not ignored silently.
    expect(
      getAuxiliaryVisionRecoveryFailureDiagnostic(
        new AggregateError(Array(5).fill(leaf)),
      ),
    ).toMatchObject({ auxiliaryVisionOpenRouter404Count: 5 });
  });

  it("does not invoke accessors and treats them as missing evidence", async () => {
    const error = await recoveryFailure({
      status: 404,
      body: notFound("Not Found", { error_type: "image_not_found" }),
    });
    const read = jest.fn(() => {
      throw new Error("PRIVATE_GETTER");
    });
    Object.defineProperty(error.errors[0], "data", { get: read });
    Object.defineProperty(error.errors[0].responseHeaders, "request-id", {
      get: read,
      enumerable: true,
    });
    expect(getAuxiliaryVisionRecoveryFailureDiagnostic(error)).toEqual({
      auxiliaryVisionFailureDiagnosticVersion: 1,
      auxiliaryVisionFailureCount: 1,
      auxiliaryVisionOpenRouter404Count: 1,
      auxiliaryVisionOpenRouter404Reason: "unclassified",
    });
    expect(read).not.toHaveBeenCalled();
    const throwing = new Proxy(new AggregateError([]), {
      getOwnPropertyDescriptor: () => {
        throw new Error("PRIVATE_TRAP");
      },
    });
    expect(getAuxiliaryVisionRecoveryFailureDiagnostic(throwing)).toEqual({});
  });

  it.each([
    [
      "agreeing leaves",
      notFound("Not Found", { error_type: "image_not_found" }),
      {
        status: 404,
        body: notFound("Not Found", { error_type: "image_not_found" }),
      },
      {
        auxiliaryVisionOpenRouter404Count: 2,
        auxiliaryVisionOpenRouter404Reason: "image_not_found",
      },
    ],
    [
      "disagreeing leaves",
      notFound("Not Found", { error_type: "image_not_found" }),
      { status: 404, body: notFound(ROUTING) },
      {
        auxiliaryVisionOpenRouter404Count: 2,
        auxiliaryVisionOpenRouter404Reason: "ambiguous",
      },
    ],
  ])(
    "omits the provider ID for %s in one batch",
    async (_case, firstBody, second, expected) => {
      const error = await recoveryFailure(
        (body) =>
          body.includes("UFJJVkFURV9B")
            ? {
                status: 404,
                body: firstBody,
                headers: { "request-id": "req-a" },
              }
            : { ...second, headers: { "request-id": "req-b" } },
        { images: [IMAGE_A, IMAGE_B] },
      );
      expect(getAuxiliaryVisionRecoveryFailureDiagnostic(error)).toEqual({
        auxiliaryVisionFailureDiagnosticVersion: 1,
        auxiliaryVisionFailureCount: 2,
        ...expected,
      });
    },
  );

  it("attributes a unique 404 leaf beside an unrelated failure without copying provider content", async () => {
    const error = await recoveryFailure(
      (body): WireFailure =>
        body.includes("UFJJVkFURV9B")
          ? {
              status: 404,
              body: notFound("PRIVATE_MESSAGE", {
                error_type: "image_not_found",
              }),
              headers: { "x-private": "PRIVATE_HEADER" },
            }
          : {
              status: 400,
              body: notFound("PRIVATE_OTHER", { error_type: "not_found" }),
              headers: { "request-id": "req-other" },
            },
      { images: [IMAGE_A, IMAGE_B] },
    );
    const diagnostic = getAuxiliaryVisionRecoveryFailureDiagnostic(error);
    expect(diagnostic).toEqual({
      auxiliaryVisionFailureDiagnosticVersion: 1,
      auxiliaryVisionFailureCount: 2,
      auxiliaryVisionOpenRouter404Count: 1,
      auxiliaryVisionOpenRouter404Reason: "image_not_found",
      auxiliaryVisionOpenRouterRequestId: "req-01HAUXVISION",
    });
    expect(JSON.stringify(diagnostic)).not.toMatch(
      /PRIVATE|openrouter\.ai|UFJJ|test-key/,
    );
  });
});
