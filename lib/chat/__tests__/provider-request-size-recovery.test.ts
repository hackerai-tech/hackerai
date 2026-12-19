import {
  streamText,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { getInferenceUserImageBytesBucket } from "../agent-long-memory-telemetry";
import {
  getProviderRequestSizeRecoveryDiagnostics,
  withProviderRequestSizeRecovery,
  type ProviderRequestSizeRecoveryState,
} from "../provider-request-size-recovery";

type Params = Parameters<
  NonNullable<LanguageModelMiddleware["wrapStream"]>
>[0]["params"];
const params: Params = {
  prompt: [
    { role: "system", content: "Keep permissions and safety gates." },
    { role: "user", content: [{ type: "text", text: "history ".repeat(100) }] },
  ],
  tools: [
    { type: "function", name: "inspect", inputSchema: { type: "object" } },
  ],
  toolChoice: { type: "tool", toolName: "inspect" },
  providerOptions: { test: { marker: "preserve" } },
};
const rejection = (statusCode = 413, message = "Request body too large") =>
  Object.assign(new Error(message), { statusCode });
const setup = () => {
  const controller = new AbortController();
  const state: ProviderRequestSizeRecoveryState = { attempted: false };
  const result = {
    stream: new ReadableStream({
      start(c) {
        c.close();
      },
    }),
  };
  const doStream = jest.fn().mockResolvedValue(result);
  const model = {
    specificationVersion: "v3",
    modelId: "test-model",
    provider: "test",
    supportedUrls: {},
    doStream,
    doGenerate: jest.fn(),
  } as LanguageModel;
  const compact = jest
    .fn<Promise<string | undefined>, []>()
    .mockResolvedValue(
      "Summary: completed tool effects are recorded; continue from here.",
    );
  const commit = jest.fn();
  const wrap = (
    nextModel = model,
    observePrompt?: (prompt: Params["prompt"] | undefined) => void,
  ) =>
    withProviderRequestSizeRecovery(nextModel, {
      state,
      abortSignal: controller.signal,
      compact,
      commit,
      observePrompt,
    }) as Exclude<LanguageModel, string>;
  return { controller, state, result, doStream, model, compact, commit, wrap };
};

describe("provider request size recovery", () => {
  it.each([
    [413, "Content-Length 5247064 exceeds 5242880 byte limit"],
    [413, "Request exceeds this provider's 2 MB limit"],
    [400, "maximum context length exceeded"],
  ])(
    "compacts once after pre-stream %i rejection and preserves request controls",
    async (status, message) => {
      const h = setup();
      h.doStream.mockRejectedValueOnce(rejection(status, message));
      await expect(h.wrap().doStream(params)).resolves.toBe(h.result);
      const retry = h.doStream.mock.calls[1][0];
      expect(retry).toMatchObject({
        tools: params.tools,
        toolChoice: params.toolChoice,
        providerOptions: params.providerOptions,
      });
      expect(retry.prompt).toEqual([
        params.prompt[0],
        {
          role: "user",
          content: [
            { type: "text", text: await h.compact.mock.results[0].value },
          ],
        },
      ]);
      expect(h.commit).toHaveBeenCalledTimes(1);
      expect(h.doStream).toHaveBeenCalledTimes(2);
      expect(
        getProviderRequestSizeRecoveryDiagnostics(h.state, status),
      ).toEqual({
        request_size_recovery_diagnostic_version: 1,
        request_size_last_stream_boundary: "stream_returned",
        request_size_first_attempt_stage: "retry_stream_returned",
      });
    },
  );

  it("shares one recovery budget across wrappers and propagates a second rejection", async () => {
    const h = setup();
    const error = rejection();
    h.doStream.mockRejectedValue(error);
    await expect(h.wrap().doStream(params)).rejects.toBe(error);
    await expect(h.wrap().doStream(params)).rejects.toBe(error);
    expect(h.compact).toHaveBeenCalledTimes(1);
    expect(h.doStream).toHaveBeenCalledTimes(3);
    expect(
      getProviderRequestSizeRecoveryDiagnostics(h.state, 413),
    ).toMatchObject({
      request_size_last_stream_boundary: "do_stream_rejected",
      request_size_first_attempt_stage: "retry_rejected",
    });
  });

  it.each([
    [undefined, "no_summary"],
    ["larger ".repeat(1000), "summary_not_smaller"],
  ])(
    "reports a missing or nonshrinking summary without retry or commit",
    async (summary, stage) => {
      const h = setup();
      const error = rejection();
      h.doStream.mockRejectedValue(error);
      h.compact.mockResolvedValue(summary);
      await expect(h.wrap().doStream(params)).rejects.toBe(error);
      expect(h.doStream).toHaveBeenCalledTimes(1);
      expect(h.commit).not.toHaveBeenCalled();
      expect(
        getProviderRequestSizeRecoveryDiagnostics(h.state, 413),
      ).toMatchObject({
        request_size_last_stream_boundary: "do_stream_rejected",
        request_size_first_attempt_stage: stage,
      });
    },
  );

  describe("summary size guard on converted byte content", () => {
    // The pre-fix contract: strict UTF-8 bytes of the JSON-serialized prompt.
    const nativeBytes = (value: unknown) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength;
    const promptWith = (
      ...content: Extract<Params["prompt"][number], { role: "user" }>["content"]
    ) => [params.prompt[0], { role: "user", content }] as Params["prompt"];
    const text = (value: string) => ({ type: "text" as const, text: value });
    const image = (data: Uint8Array) => ({
      type: "file" as const,
      mediaType: "image/png",
      data,
    });
    // Indices cross 10, 100 and 1000; values cover 1, 2 and 3 digits.
    const bytes = Uint8Array.from({ length: 1001 }, (_, index) => index % 256);
    const prompts: Array<[string, Params["prompt"]]> = [
      ["text only", promptWith(text("historie déjà vu 💥 ".repeat(20)))],
      ["one image", promptWith(text("Look ✓"), image(bytes))],
      [
        "several and empty images",
        promptWith(
          image(new Uint8Array(0)),
          image(bytes.subarray(7, 130)),
          text("between"),
          image(Uint8Array.of(0, 9, 10, 99, 100, 255)),
          image(new Uint8Array(0)),
        ),
      ],
      ["a Buffer through its toJSON", promptWith(image(Buffer.from(bytes)))],
    ];
    // A summary whose retry prompt is `delta` UTF-8 bytes from the original.
    const summaryFor = (original: Params["prompt"], delta: number) => {
      const unicode = "💥é";
      const base = nativeBytes([
        original[0],
        { role: "user", content: [text(unicode)] },
      ]);
      return unicode + "x".repeat(nativeBytes(original) - base + delta);
    };

    it.each(
      prompts.flatMap(([name, prompt]) =>
        [-1, 0, 1].map((delta) => [name, delta, prompt] as const),
      ),
    )(
      "%s: retries only when the summary is smaller (%i bytes)",
      async (_name, delta, prompt) => {
        const h = setup();
        const error = rejection();
        h.doStream.mockRejectedValueOnce(error);
        h.compact.mockResolvedValue(summaryFor(prompt, delta));
        const call = h.wrap().doStream({ ...params, prompt });
        if (delta < 0) {
          await expect(call).resolves.toBe(h.result);
          expect(nativeBytes(h.doStream.mock.calls[1][0].prompt)).toBe(
            nativeBytes(prompt) - 1,
          );
          expect(h.commit).toHaveBeenCalledTimes(1);
        } else {
          await expect(call).rejects.toBe(error);
          expect(h.doStream).toHaveBeenCalledTimes(1);
          expect(h.commit).not.toHaveBeenCalled();
          expect(h.state.firstAttemptStage).toBe("summary_not_smaller");
        }
      },
    );

    it("does not serialize downloaded image bytes as indexed JSON", async () => {
      const h = setup();
      h.doStream.mockRejectedValueOnce(rejection());
      const data = new Uint8Array(256 * 1024).fill(200);
      const stringify = jest.spyOn(JSON, "stringify");
      try {
        await expect(
          h.wrap().doStream({
            ...params,
            prompt: promptWith(
              text("Compare"),
              image(data),
              image(data.subarray(32)),
            ),
          }),
        ).resolves.toBe(h.result);
        const lengths = stringify.mock.results.map(({ value }) =>
          typeof value === "string" ? value.length : 0,
        );
        expect(lengths.length).toBeGreaterThan(0);
        // Indexed JSON for either view would exceed this bound.
        expect(Math.max(...lengths)).toBeLessThan(data.byteLength);
      } finally {
        stringify.mockRestore();
      }
    });
  });

  it("preserves the compaction failure without projecting its contents or retrying", async () => {
    const h = setup();
    const error = new Error("PRIVATE compaction contents");
    h.doStream.mockRejectedValueOnce(rejection(400, "context length exceeded"));
    h.compact.mockRejectedValueOnce(error);
    await expect(h.wrap().doStream(params)).rejects.toBe(error);
    expect(h.doStream).toHaveBeenCalledTimes(1);
    expect(h.commit).not.toHaveBeenCalled();
    expect(
      getProviderRequestSizeRecoveryDiagnostics(h.state, undefined),
    ).toEqual({
      request_size_recovery_diagnostic_version: 1,
      request_size_last_stream_boundary: "do_stream_rejected",
      request_size_first_attempt_stage: "compaction_rejected",
    });
  });

  it("does not dispatch a retry if Stop arrives while pricing the replacement", async () => {
    const h = setup();
    h.doStream.mockRejectedValueOnce(rejection());
    h.commit.mockImplementationOnce(async () => {
      await Promise.resolve();
      h.controller.abort();
    });
    await expect(h.wrap().doStream(params)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(h.doStream).toHaveBeenCalledTimes(1);
    expect(h.state.firstAttemptStage).toBe("cancelled_before_retry");
  });

  it("honors cancellation during compaction before committing or retrying", async () => {
    const h = setup();
    h.doStream.mockRejectedValueOnce(rejection());
    h.compact.mockImplementation(async () => {
      h.controller.abort();
      return "short";
    });
    await expect(h.wrap().doStream(params)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(h.doStream).toHaveBeenCalledTimes(1);
    expect(h.commit).not.toHaveBeenCalled();
    expect(
      getProviderRequestSizeRecoveryDiagnostics(h.state, undefined),
    ).toMatchObject({
      request_size_first_attempt_stage: "cancelled_before_retry",
    });
  });

  it.each([
    rejection(400, "Invalid tool schema"),
    rejection(429, "rate limit"),
    rejection(413, "Downloaded image content cannot exceed 30MB"),
    Object.assign(rejection(), {
      responseBody: JSON.stringify({
        error: { code: "media_dimensions_too_large" },
      }),
    }),
  ])(
    "leaves unrelated and media failures to their existing handlers",
    async (error) => {
      const h = setup();
      h.doStream.mockRejectedValue(error);
      await expect(h.wrap().doStream(params)).rejects.toBe(error);
      expect(h.compact).not.toHaveBeenCalled();
      expect(
        getProviderRequestSizeRecoveryDiagnostics(h.state, 400),
      ).toMatchObject({
        request_size_last_stream_boundary: "do_stream_rejected",
        request_size_first_attempt_stage: "no_attempt",
      });
      expect(
        getProviderRequestSizeRecoveryDiagnostics(h.state, 429),
      ).toBeUndefined();
    },
  );

  it("never replays a size error emitted after a stream has started", async () => {
    const h = setup();
    const partial = {
      stream: new ReadableStream({
        start(c) {
          c.enqueue({ type: "text-delta", id: "t", delta: "partial" });
          c.enqueue({ type: "error", error: rejection() });
          c.close();
        },
      }),
    };
    h.doStream.mockResolvedValue(partial);
    const result = await h.wrap().doStream(params);
    const reader = result.stream.getReader();
    expect((await reader.read()).value).toMatchObject({ type: "text-delta" });
    expect((await reader.read()).value).toMatchObject({ type: "error" });
    expect(h.compact).not.toHaveBeenCalled();
    expect(h.doStream).toHaveBeenCalledTimes(1);
    expect(getProviderRequestSizeRecoveryDiagnostics(h.state, 413)).toEqual({
      request_size_recovery_diagnostic_version: 1,
      request_size_last_stream_boundary: "stream_returned",
      request_size_first_attempt_stage: "no_attempt",
    });
  });

  it("observes each sent prompt, clears after a rejection, and isolates observer failures", async () => {
    const h = setup();
    h.doStream.mockRejectedValueOnce(rejection());
    const seen: unknown[] = [];
    const observe = jest.fn((prompt: Params["prompt"] | undefined) => {
      seen.push(prompt);
      throw new Error("observer failure");
    });
    await expect(h.wrap(h.model, observe).doStream(params)).resolves.toBe(
      h.result,
    );
    expect(seen).toEqual([
      params.prompt,
      undefined,
      h.doStream.mock.calls[1][0].prompt,
    ]);
  });

  it("observes URL images the SDK downloaded into the converted request", async () => {
    const MIB = 1024 * 1024;
    const sizes: Record<string, [number, string]> = {
      "https://files.example.test/a.png": [5 * MIB, "image/png"],
      "https://files.example.test/b.jpg": [4 * MIB, "image/jpeg"],
      // Downloaded bytes, but not an image: would cross 32 MiB if counted.
      "https://files.example.test/c.pdf": [30 * MIB, "application/pdf"],
    };
    const download = jest.fn(
      async (requests: Array<{ url: URL; isUrlSupportedByModel: boolean }>) =>
        requests.map(({ url, isUrlSupportedByModel }) => {
          if (isUrlSupportedByModel) return null;
          const [bytes, mediaType] = sizes[url.href];
          return { data: new Uint8Array(bytes), mediaType };
        }),
    );
    const inner = new MockLanguageModelV3({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: 0, text: 0, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      }),
    });
    const buckets: unknown[] = [];
    const h = setup();
    const result = streamText({
      model: h.wrap(inner as never, (prompt) =>
        buckets.push(prompt && getInferenceUserImageBytesBucket(prompt)),
      ),
      experimental_download: download as never,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Compare these." },
            {
              type: "image",
              image: new URL("https://files.example.test/a.png"),
            },
            {
              type: "file",
              mediaType: "image/jpeg",
              data: new URL("https://files.example.test/b.jpg"),
            },
            {
              type: "file",
              mediaType: "application/pdf",
              data: new URL("https://files.example.test/c.pdf"),
            },
          ],
        },
      ],
    });
    await result.consumeStream();
    expect(download).toHaveBeenCalledTimes(1);
    const sent = inner.doStreamCalls[0].prompt.flatMap((message) =>
      message.role === "user" ? message.content : [],
    );
    expect(
      sent
        .filter((part) => part.type === "file")
        .map((part) => part.data instanceof Uint8Array),
    ).toEqual([true, true, true]);
    // 9 MiB of user images; the PDF's bytes are omitted.
    expect(buckets).toEqual(["8_to_32_mib"]);
  });
});
