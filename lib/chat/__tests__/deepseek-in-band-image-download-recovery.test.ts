/**
 * @jest-environment node
 */
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import {
  stepCountIs,
  streamText,
  tool,
  type LanguageModel,
  type ModelMessage,
} from "ai";
import { z } from "zod";
import { withOpenRouterStreamErrorContext } from "@/lib/ai/openrouter-stream-error-context";
import {
  withProviderModelHistory,
  type ProviderModelHistoryEntry,
} from "@/lib/ai/provider-model-history";
import { withProviderStreamTimeout } from "@/lib/ai/provider-stream-timeout";
import { DEEPSEEK_1017_SLUG } from "@/lib/experiments/paid-deepseek-1017";
import {
  DEEPSEEK_IMAGE_OMITTED_TEXT,
  getProviderRequestSizeRecoveryDiagnostics,
  withProviderRequestSizeRecovery,
  type ProviderRequestSizeRecoveryState,
} from "../provider-request-size-recovery";

// The observed in-band body: the SDK returns a stream whose error part carries it.
const MARKER = "Downloaded image content cannot exceed 30MB";
const SYSTEM = "Platform rules: keep authorization annotations intact.";
const TOOL_IMAGE = "https://files.example.test/tool/screenshot.png";
const COMPLETIONS = "https://openrouter.ai/api/v1/chat/completions";

const sse = (...events: unknown[]) =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const chunk = (id: string, delta: unknown, finish: string | null = null) => ({
  id,
  model: DEEPSEEK_1017_SLUG,
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...(finish && { usage }),
});
const toolCallTurn = (id: string, callId: string) =>
  sse(
    chunk(id, {
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: callId,
          type: "function",
          function: { name: "view", arguments: `{"call":"${callId}"}` },
        },
      ],
    }),
    chunk(id, {}, "tool_calls"),
  );
const textTurn = (id: string, text: string) =>
  sse(chunk(id, { role: "assistant", content: text }), chunk(id, {}, "stop"));
// Response metadata only, then the exact 413, as the SDK reported in production.
const inBandRejection = (message = MARKER) =>
  sse(
    { id: "gen-rejected", model: DEEPSEEK_1017_SLUG, choices: [] },
    { error: { code: 413, message } },
  );
const httpRejection = () =>
  new Response(JSON.stringify({ error: { code: 413, message: MARKER } }), {
    status: 413,
    headers: { "content-type": "application/json" },
  });

const imageUrl = (n: number) =>
  `https://files.example.test/u/img-${n}.png?signature=s${n}`;
const image = (n: number) => ({
  type: "file" as const,
  data: new URL(imageUrl(n)),
  mediaType: "image/png",
});
const pdf = (name: string) => ({
  type: "file" as const,
  data: new URL(`https://files.example.test/u/${name}.pdf`),
  mediaType: "application/pdf",
});
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** Earlier turn, its answer, then the current turn; both carry a PDF. */
const conversation = (earlier: number[], current: number[]): ModelMessage[] => [
  {
    role: "user",
    content: [
      { type: "text", text: "Earlier evidence." },
      ...earlier.map(image),
      pdf("earlier"),
    ],
  },
  { role: "assistant", content: [{ type: "text", text: "Noted." }] },
  {
    role: "user",
    content: [
      {
        type: "text",
        text: "<platform_authorization>owner</platform_authorization> Current request.",
      },
      ...current.map(image),
      pdf("current"),
    ],
  },
];

type Reply = Response | (() => Response);
async function run({
  replies,
  messages = conversation(range(1, 16), range(17, 19)),
  modelId = DEEPSEEK_1017_SLUG,
  state = { attempted: false },
  controller = new AbortController(),
  sdkAbort = true,
}: {
  replies: Reply[];
  messages?: ModelMessage[];
  modelId?: string;
  state?: ProviderRequestSizeRecoveryState;
  controller?: AbortController;
  /** False: only the run-level recovery signal sees the stop. */
  sdkAbort?: boolean;
}) {
  const fetch = jest.fn(async (_url: unknown, _init?: RequestInit) => {
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected request");
    return typeof reply === "function" ? reply() : reply;
  });
  const history: ProviderModelHistoryEntry[] = [];
  const executions: unknown[] = [];
  const errors: unknown[] = [];
  // The Agent composition beneath the size-recovery wrapper.
  const attempt = withProviderStreamTimeout(
    withProviderModelHistory(
      withOpenRouterStreamErrorContext(
        createOpenRouter({ apiKey: "synthetic-unused", fetch }).chat(modelId),
      ),
      {
        configured: "model-deepseek-1017",
        generationStep: 1,
        onStart: (entry) => history.push(entry),
      },
    ),
    { timeoutMs: 60_000 },
  );
  const result = streamText({
    model: withProviderRequestSizeRecovery(attempt, {
      state,
      abortSignal: controller.signal,
      compact: jest.fn(async () => undefined),
      commit: jest.fn(),
    }),
    system: SYSTEM,
    messages,
    abortSignal: sdkAbort ? controller.signal : undefined,
    tools: {
      view: tool({
        description: "View a screenshot.",
        inputSchema: z.object({ call: z.string() }),
        execute: async (input) => {
          executions.push(input);
          return { viewed: input.call };
        },
        toModelOutput: ({ output }) => ({
          type: "content",
          value: [
            { type: "text", text: JSON.stringify(output) },
            { type: "image-url", url: TOOL_IMAGE },
          ],
        }),
      }),
    },
    stopWhen: stepCountIs(3),
    maxRetries: 0,
    onError: ({ error }) => {
      errors.push(error);
    },
  });
  let text = "";
  const partTypes: string[] = [];
  try {
    for await (const part of result.fullStream) {
      partTypes.push(part.type);
      if (part.type === "text-delta") text += part.text;
    }
  } catch (error) {
    errors.push(error);
  }
  const requests = fetch.mock.calls.map(([url, init]) => ({
    url: String(url),
    body: JSON.parse(String(init?.body)),
  }));
  const steps = await result.steps.catch(() => []);
  return {
    requests,
    executions,
    errors,
    text,
    state,
    history,
    partTypes,
    steps,
  };
}

type Body = { messages: Array<{ role: string; content: unknown }> };
const imageUrls = (body: Body) =>
  body.messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content
          .filter((part) => part.type === "image_url")
          .map((part) => part.image_url.url)
      : [],
  );
const placeholder = { type: "text", text: DEEPSEEK_IMAGE_OMITTED_TEXT };

describe("DeepSeek 1017 in-band downloaded-image recovery through the Agent wrappers", () => {
  it("replaces only the rejected step-two call, omitting earlier user images", async () => {
    const h = await run({
      replies: [
        toolCallTurn("gen-step-1", "call_1"),
        inBandRejection(),
        toolCallTurn("gen-retry", "call_2"),
        textTurn("gen-step-3", "Reviewed."),
      ],
    });

    expect(h.errors).toEqual([]);
    expect(h.text).toBe("Reviewed.");
    expect(h.requests.map((r) => r.url)).toEqual(Array(4).fill(COMPLETIONS));
    const [first, rejected, retry, third] = h.requests.map((r) => r.body);
    // Step two is the first request carrying the completed tool's image.
    expect(imageUrls(first)).toEqual(range(1, 19).map(imageUrl));
    expect(imageUrls(rejected)).toEqual([
      ...range(1, 19).map(imageUrl),
      TOOL_IMAGE,
    ]);
    // Fifteen oldest earlier images are left out in place; the remaining
    // earlier image, the whole current turn, both PDFs, the system prompt,
    // authorization text, the tool exchange and its image are byte-identical.
    const expected = structuredClone(rejected);
    expected.messages[1].content.splice(1, 15, ...Array(15).fill(placeholder));
    expect(retry).toEqual(expected);
    expect(imageUrls(retry)).toEqual([
      ...[16, 17, 18, 19].map(imageUrl),
      TOOL_IMAGE,
    ]);

    // The tool ran once per real call; nothing was replayed.
    expect(h.executions).toEqual([{ call: "call_1" }, { call: "call_2" }]);
    // The next step keeps the same omission and both completed tool images.
    expect(imageUrls(third)).toEqual([
      ...[16, 17, 18, 19].map(imageUrl),
      TOOL_IMAGE,
      TOOL_IMAGE,
    ]);
    expect(third.messages.slice(0, retry.messages.length)).toEqual(
      retry.messages,
    );

    // Metadata exactly once per step: the rejected call's parts never reach the SDK.
    expect(h.partTypes.filter((t) => t === "start-step")).toHaveLength(3);
    expect(h.partTypes).not.toContain("error");
    expect(h.steps.map((step) => step.response.id)).toEqual([
      "gen-step-1",
      "gen-retry",
      "gen-step-3",
    ]);
    expect(h.history.map((entry) => entry.outcome)).toEqual([
      "completed",
      "error",
      "completed",
      "completed",
    ]);
    expect(
      getProviderRequestSizeRecoveryDiagnostics(h.state, undefined),
    ).toEqual({
      request_size_recovery_diagnostic_version: 1,
      request_size_last_stream_boundary: "stream_returned",
      request_size_first_attempt_stage: "no_attempt",
      request_size_image_download_stage: "retry_stream_returned",
      request_size_image_download_omitted_count: 15,
      request_size_image_download_source: "stream_error_part",
    });
  });

  it("never omits the current turn's images, even beyond the retained four", async () => {
    const h = await run({
      messages: conversation(range(1, 13), range(14, 19)),
      replies: [inBandRejection(), textTurn("gen-retry", "Reviewed.")],
    });
    expect(h.errors).toEqual([]);
    expect(h.requests).toHaveLength(2);
    expect(imageUrls(h.requests[1].body)).toEqual(range(14, 19).map(imageUrl));
    expect(h.state.imageDownload?.omittedCount).toBe(13);
  });

  it("keeps adjacent user image batches together even with a trailing note", async () => {
    const h = await run({
      messages: [
        ...conversation(range(1, 13), [14, 15, 16]),
        { role: "user", content: [17, 18, 19].map(image) },
        { role: "user", content: "Continue." },
      ],
      replies: [inBandRejection(), textTurn("gen-retry", "Reviewed.")],
    });
    expect(h.errors).toEqual([]);
    expect(h.requests).toHaveLength(2);
    expect(imageUrls(h.requests[1].body)).toEqual(range(14, 19).map(imageUrl));
  });

  it("propagates a second rejection and spends the shared budget for HTTP rejections", async () => {
    const state: ProviderRequestSizeRecoveryState = { attempted: false };
    const first = await run({
      state,
      replies: [inBandRejection(), inBandRejection()],
    });
    expect(first.requests).toHaveLength(2);
    expect(first.errors).toEqual([
      expect.objectContaining({ code: 413, message: MARKER }),
    ]);
    expect(state.imageDownload?.stage).toBe("retry_stream_returned");

    // A later HTTP 413 in the same run sends once with the allocation applied.
    const later = await run({ state, replies: [httpRejection()] });
    expect(later.requests).toHaveLength(1);
    expect(imageUrls(later.requests[0].body)).toEqual(
      [16, 17, 18, 19].map(imageUrl),
    );
    expect(later.errors).toHaveLength(1);
  });

  it("leaves an HTTP-spent allocation and its later-step omission unchanged", async () => {
    const h = await run({
      state: {
        attempted: false,
        imageDownload: { stage: "retry_stream_returned", omittedCount: 2 },
      },
      messages: conversation(range(1, 13), range(14, 19)),
      replies: [inBandRejection()],
    });
    // Existing HTTP policy: four newest user images, no second retry.
    expect(h.requests).toHaveLength(1);
    expect(imageUrls(h.requests[0].body)).toEqual(range(16, 19).map(imageUrl));
    expect(h.errors).toHaveLength(1);
  });

  it.each<[string, Partial<Parameters<typeof run>[0]>]>([
    [
      "partial output before the error",
      {
        replies: [
          sse(chunk("gen-partial", { role: "assistant", content: "Part" }), {
            error: { code: 413, message: MARKER },
          }),
        ],
      },
    ],
    [
      "another model with the same error",
      { modelId: "deepseek/deepseek-v4.1-flash", replies: [inBandRejection()] },
    ],
    [
      "a generic in-band 413",
      { replies: [inBandRejection("Payload too large")] },
    ],
    [
      "two user batches without an intervening assistant answer",
      {
        messages: conversation(range(1, 16), range(17, 19)).filter(
          (m) => m.role === "user",
        ),
        replies: [inBandRejection()],
      },
    ],
    [
      "images only in the current turn",
      {
        messages: conversation([], range(1, 19)),
        replies: [inBandRejection()],
      },
    ],
    [
      "four or fewer user images",
      { messages: conversation([1], [2, 3, 4]), replies: [inBandRejection()] },
    ],
    [
      "an inline user image",
      {
        messages: [
          ...conversation(range(1, 16), range(17, 19)),
          {
            role: "user",
            content: [
              {
                type: "file",
                data: new Uint8Array([137, 80, 78, 71]),
                mediaType: "image/png",
              },
            ],
          },
        ],
        replies: [inBandRejection()],
      },
    ],
  ])("does not replace the call after %s", async (_name, options) => {
    const h = await run({ replies: [], ...options });
    expect(h.requests).toHaveLength(1);
    expect(h.errors).toHaveLength(1);
    expect(h.state.imageDownload).toBeUndefined();
  });

  it("does not replace the call after the run is cancelled", async () => {
    const controller = new AbortController();
    const h = await run({
      controller,
      replies: [
        () => {
          controller.abort();
          return inBandRejection();
        },
      ],
    });
    expect(h.requests).toHaveLength(1);
    expect(h.state.imageDownload).toBeUndefined();
  });

  it("does not replace the call when only the run signal stopped before the error part", async () => {
    const controller = new AbortController();
    const h = await run({
      controller,
      sdkAbort: false,
      replies: [
        () => {
          controller.abort();
          return inBandRejection();
        },
      ],
    });
    expect(h.requests).toHaveLength(1);
    expect(h.errors).toHaveLength(1);
    expect(h.state.imageDownload).toBeUndefined();
  });

  it("settles without a retry when the run is cancelled during the peek", async () => {
    const controller = new AbortController();
    const h = await run({
      controller,
      replies: [
        () => {
          // Headers arrive; the body stalls until the user stops the run.
          setTimeout(() => controller.abort(), 0);
          return new Response(new ReadableStream({ pull: () => undefined }), {
            headers: { "content-type": "text/event-stream" },
          });
        },
      ],
    });
    expect(h.requests).toHaveLength(1);
    expect(h.state.imageDownload).toBeUndefined();
  });

  const inBandSpent = (
    omittedCount: number,
  ): ProviderRequestSizeRecoveryState => ({
    attempted: false,
    imageDownload: {
      stage: "retry_stream_returned",
      omittedCount,
      source: "stream_error_part",
    },
  });

  it("keeps protecting the current turn on later calls after an in-band retry", async () => {
    const h = await run({
      state: inBandSpent(13),
      messages: conversation(range(1, 13), range(14, 19)),
      replies: [textTurn("gen-later", "Reviewed.")],
    });
    expect(h.errors).toEqual([]);
    expect(imageUrls(h.requests[0].body)).toEqual(range(14, 19).map(imageUrl));
  });

  it("does not apply an in-band allocation to another model in the run", async () => {
    const h = await run({
      state: inBandSpent(15),
      modelId: "x-ai/grok-4.6",
      replies: [textTurn("gen-fallback", "Reviewed.")],
    });
    expect(imageUrls(h.requests[0].body)).toEqual(range(1, 19).map(imageUrl));
  });
});

describe("in-band peek bounds", () => {
  type Part = { type: string; [key: string]: unknown };
  /** A v3 model whose stream counts pulls and records cancellation. */
  const providerStream = (parts: Part[], forever = false) => {
    let pulls = 0;
    let cancelled: unknown;
    const stream = new ReadableStream<Part>(
      {
        pull(controller) {
          pulls++;
          if (pulls <= parts.length) controller.enqueue(parts[pulls - 1]);
          else if (!forever) controller.close();
          else controller.enqueue({ type: "text-delta", id: "t", delta: "." });
        },
        cancel(reason) {
          cancelled = reason ?? "cancelled";
        },
      },
      { highWaterMark: 0 },
    );
    return { stream, pulls: () => pulls, cancelled: () => cancelled };
  };
  const wrap = (
    stream: ReadableStream<Part>,
    abortSignal = new AbortController().signal,
  ) => {
    const doStream = jest.fn(async () => ({ stream: stream as never }));
    const base = {
      specificationVersion: "v3" as const,
      provider: "openrouter",
      modelId: DEEPSEEK_1017_SLUG,
      supportedUrls: {},
      doGenerate: jest.fn(),
      doStream,
    };
    const model = withProviderRequestSizeRecovery(
      withOpenRouterStreamErrorContext(base as unknown as LanguageModel),
      {
        state: { attempted: false },
        abortSignal,
        compact: jest.fn(async () => undefined),
        commit: jest.fn(),
      },
    );
    if (typeof model === "string") throw new Error("Expected model");
    return { model, doStream };
  };
  // Same shape as the provider prompt: content arrays, URL file data.
  const params = {
    prompt: conversation(range(1, 16), range(17, 19)),
  } as never;

  it.each(["run", "request"])(
    "cancels a silent stream on %s abort before handing it to the SDK",
    async (which) => {
      const run = new AbortController();
      const request = new AbortController();
      const cancel = jest.fn();
      let started!: () => void;
      const reading = new Promise<void>((resolve) => {
        started = resolve;
      });
      const source = new ReadableStream<Part>(
        {
          pull() {
            started();
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
      const { model, doStream } = wrap(source, run.signal);
      const result = model.doStream({
        prompt: conversation(range(1, 16), range(17, 19)),
        abortSignal: request.signal,
      } as never);
      await reading;
      const reason = new Error("stopped");
      (which === "run" ? run : request).abort(reason);
      await expect(result).rejects.toBe(reason);
      await new Promise((resolve) => setImmediate(resolve));
      expect(cancel).toHaveBeenCalledWith(reason);
      expect(doStream).toHaveBeenCalledTimes(1);
    },
  );

  it("passes through a 413 object already attributed to another call", async () => {
    const error = { code: 413, message: MARKER };
    const part = { type: "error", error };
    const first = wrap(providerStream([part]).stream);
    const initial = await first.model.doStream({
      prompt: conversation([], [1]),
    } as never);
    expect((await initial.stream.getReader().read()).value).toBe(part);
    const { model, doStream } = wrap(providerStream([part]).stream);
    const result = await model.doStream(params);
    expect((await result.stream.getReader().read()).value).toBe(part);
    expect(doStream).toHaveBeenCalledTimes(1);
  });

  it("preserves buffered metadata and the original read failure in order", async () => {
    const metadata = { type: "response-metadata", id: "gen-original" };
    const failure = new Error("read failed");
    let sent = false;
    const source = new ReadableStream<Part>(
      {
        pull(controller) {
          if (sent) return controller.error(failure);
          sent = true;
          controller.enqueue(metadata);
        },
      },
      { highWaterMark: 0 },
    );
    const { model, doStream } = wrap(source);
    const reader = (await model.doStream(params)).stream.getReader();
    expect((await reader.read()).value).toBe(metadata);
    await expect(reader.read()).rejects.toBe(failure);
    expect(doStream).toHaveBeenCalledTimes(1);
  });

  const metadataParts = (length: number) =>
    Array.from({ length }, (_, i) => ({
      type: "response-metadata",
      id: `gen-${i}`,
    }));

  it("replaces the rejected call after exactly eight metadata parts", async () => {
    const replacement = { type: "response-metadata", id: "gen-retry" };
    const { model, doStream } = wrap(providerStream([replacement]).stream);
    const rejected = providerStream([
      ...metadataParts(8),
      { type: "error", error: { code: 413, message: MARKER } },
    ]);
    doStream.mockResolvedValueOnce({ stream: rejected.stream as never });
    const reader = (await model.doStream(params)).stream.getReader();
    expect(doStream).toHaveBeenCalledTimes(2);
    expect((await reader.read()).value).toEqual(replacement);
    expect((await reader.read()).done).toBe(true);
  });

  it("forwards the original error after exactly nine metadata parts", async () => {
    const error = { code: 413, message: MARKER };
    const parts: Part[] = [...metadataParts(9), { type: "error", error }];
    const source = providerStream(parts);
    const { model, doStream } = wrap(source.stream);
    const result = await model.doStream(params);
    const reader = result.stream.getReader();
    const forwarded: unknown[] = [];
    for (let next = await reader.read(); !next.done; next = await reader.read())
      forwarded.push(next.value);
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(forwarded).toEqual(parts);
    expect((forwarded.at(-1) as Part).error).toBe(error);
  });

  it("reads only to the first output part and propagates cancellation", async () => {
    const source = providerStream(
      [
        { type: "stream-start", warnings: [] },
        { type: "text-delta", id: "t", delta: "a" },
      ],
      true,
    );
    const { model } = wrap(source.stream);
    const result = await model.doStream(params);
    // The peek stops at the first output part; the rest waits for the consumer.
    const pullsAfterPeek = source.pulls();
    expect(pullsAfterPeek).toBeLessThanOrEqual(3);
    const reader = result.stream.getReader();
    expect((await reader.read()).value).toEqual({
      type: "stream-start",
      warnings: [],
    });
    expect((await reader.read()).value).toEqual({
      type: "text-delta",
      id: "t",
      delta: "a",
    });
    await reader.cancel("stop");
    expect(source.cancelled()).toBe("stop");
  });
});
