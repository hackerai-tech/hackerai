/**
 * @jest-environment node
 */
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import {
  stepCountIs,
  streamText,
  tool,
  wrapLanguageModel,
  type ModelMessage,
} from "ai";
import { z } from "zod";
import { withOpenRouterStreamErrorContext } from "@/lib/ai/openrouter-stream-error-context";
import { DEEPSEEK_1017_SLUG } from "@/lib/experiments/paid-deepseek-1017";
import {
  DEEPSEEK_IMAGE_OMITTED_TEXT,
  GLM_FLASH_IMAGE_DOWNLOAD_MODEL,
  GLM_FLASH_IMAGE_DOWNLOAD_SLUG,
  getProviderRequestSizeRecoveryDiagnostics,
  withProviderRequestSizeRecovery,
  type ProviderRequestSizeRecoveryState,
} from "../provider-request-size-recovery";

// Fixed text of the observed Agent step-1 OpenRouter rejection for GLM Flash.
const MARKER = "Downloaded image content cannot exceed 30 MB";
const SYSTEM = "Platform rules: keep authorization annotations intact.";
const COMPLETIONS = "https://openrouter.ai/api/v1/chat/completions";
const toolImageUrl = "https://files.example.test/tool/probe.png";

const json = (status: number, body: unknown, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const imageRejection = (headers = {}) =>
  json(413, { error: { code: 413, message: MARKER } }, headers);
const sse = (...events: unknown[]) =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const toolCallTurn = () =>
  sse(
    {
      id: "gen-tool",
      model: GLM_FLASH_IMAGE_DOWNLOAD_SLUG,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_new",
                type: "function",
                function: { name: "probe", arguments: '{"target":"new"}' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: "gen-tool",
      model: GLM_FLASH_IMAGE_DOWNLOAD_SLUG,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage,
    },
  );
const textTurn = () =>
  sse(
    {
      id: "gen-text",
      model: GLM_FLASH_IMAGE_DOWNLOAD_SLUG,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "Reviewed images." },
          finish_reason: null,
        },
      ],
    },
    {
      id: "gen-text",
      model: GLM_FLASH_IMAGE_DOWNLOAD_SLUG,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage,
    },
  );

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
const imageUrl = (n: number) =>
  `https://files.example.test/u/img-${n}.png?signature=s${n}`;
const image = (n: number) => ({
  type: "file" as const,
  data: new URL(imageUrl(n)),
  mediaType: "image/png",
});
// Evidence shape: 14 user URL images, text only otherwise, no inline/tool/PDF media.
const conversation = (images = range(1, 14)): ModelMessage[] => [
  {
    role: "user",
    content: [
      { type: "text", text: "First batch." },
      ...images.filter((n) => n <= 6).map(image),
    ],
  },
  { role: "assistant", content: [{ type: "text", text: "Noted." }] },
  {
    role: "user",
    content: [
      {
        type: "text",
        text: "<platform_authorization>owner</platform_authorization> Second batch.",
      },
      ...images.filter((n) => n > 6).map(image),
    ],
  },
];

type Reply = Response | (() => Response);
async function run(args: {
  replies: Reply[];
  messages?: ModelMessage[];
  /** Defaults to Agent GLM Flash; an explicit undefined models a caller without one. */
  configuredModelName?: string;
  modelId?: string;
  baseURL?: string;
  providerId?: string;
  state?: ProviderRequestSizeRecoveryState;
  controller?: AbortController;
  callController?: AbortController;
}) {
  const {
    replies,
    messages = conversation(),
    modelId = GLM_FLASH_IMAGE_DOWNLOAD_SLUG,
    baseURL,
    providerId,
    state = { attempted: false },
    controller = new AbortController(),
    callController = new AbortController(),
  } = args;
  const configuredModelName =
    "configuredModelName" in args
      ? args.configuredModelName
      : GLM_FLASH_IMAGE_DOWNLOAD_MODEL;
  const fetch = jest.fn(async (_url: unknown, _init?: RequestInit) => {
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected request");
    return typeof reply === "function" ? reply() : reply;
  });
  const compact = jest.fn(async () => undefined);
  const commit = jest.fn();
  const executions: unknown[] = [];
  const errors: unknown[] = [];
  const chat = createOpenRouter({
    apiKey: "synthetic-unused",
    fetch,
    baseURL,
  }).chat(modelId);
  const model = withOpenRouterStreamErrorContext(
    providerId
      ? wrapLanguageModel({
          model: chat,
          middleware: { specificationVersion: "v3" },
          providerId,
        })
      : chat,
  );
  const result = streamText({
    model: withProviderRequestSizeRecovery(model, {
      state,
      abortSignal: controller.signal,
      configuredModelName,
      compact,
      commit,
    }),
    system: SYSTEM,
    messages,
    abortSignal: callController.signal,
    tools: {
      probe: tool({
        description: "Inspect a target.",
        inputSchema: z.object({ target: z.string() }),
        execute: async (input) => {
          executions.push(input);
          return { observed: input.target };
        },
        toModelOutput: ({ output }) => ({
          type: "content",
          value: [
            { type: "text", text: JSON.stringify(output) },
            { type: "image-url", url: toolImageUrl },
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
  for await (const part of result.fullStream) {
    if (part.type === "text-delta") text += part.text;
  }
  const requests = fetch.mock.calls.map(([url, init]) => ({
    url: String(url),
    body: JSON.parse(String(init?.body)),
  }));
  return { requests, executions, errors, text, compact, commit, state };
}

type Body = { messages: Array<{ content: unknown }> };
const imageUrls = (body: Body) =>
  body.messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content
          .filter((part) => part.type === "image_url")
          .map((part) => part.image_url.url)
      : [],
  );
const placeholder = { type: "text", text: DEEPSEEK_IMAGE_OMITTED_TEXT };
const allImages = range(1, 14).map(imageUrl);
const glmSpent = (): ProviderRequestSizeRecoveryState => ({
  attempted: false,
  imageDownload: {
    stage: "retry_stream_returned",
    omittedCount: 10,
    model: GLM_FLASH_IMAGE_DOWNLOAD_MODEL,
  },
});

describe("Agent GLM Flash pre-stream downloaded-image recovery through the OpenRouter SDK", () => {
  it("retries the rejected call once with the four newest user images, then keeps that cap", async () => {
    const h = await run({
      replies: [imageRejection(), toolCallTurn(), textTurn()],
    });

    expect(h.errors).toEqual([]);
    expect(h.text).toBe("Reviewed images.");
    expect(h.requests.map((r) => r.url)).toEqual(Array(3).fill(COMPLETIONS));
    const [rejected, retry, nextStep] = h.requests.map((r) => r.body);
    expect(rejected.model).toBe(GLM_FLASH_IMAGE_DOWNLOAD_SLUG);
    expect(imageUrls(rejected)).toEqual(allImages);

    // Exactly the ten oldest image parts become placeholders, in place; the
    // system prompt, text, authorization annotation, tools and model
    // controls are byte-for-byte the rejected request.
    const expected = structuredClone(rejected);
    expected.messages[1].content.splice(1, 6, ...Array(6).fill(placeholder));
    expected.messages[3].content.splice(1, 4, ...Array(4).fill(placeholder));
    expect(retry).toEqual(expected);
    expect(imageUrls(retry)).toEqual(range(11, 14).map(imageUrl));

    // The tool ran once, from the retry's stream only. The SDK rebuilds the
    // next step from the original messages; the cap keeps omitted images out.
    expect(h.executions).toEqual([{ target: "new" }]);
    expect(imageUrls(nextStep)).toEqual([
      ...range(11, 14).map(imageUrl),
      toolImageUrl,
    ]);
    expect(nextStep.messages.slice(0, retry.messages.length)).toEqual(
      retry.messages,
    );
    expect(
      nextStep.messages
        .slice(retry.messages.length)
        .map((m: { role: string }) => m.role),
    ).toEqual(["assistant", "tool"]);

    expect(h.compact).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
    expect(getProviderRequestSizeRecoveryDiagnostics(h.state, 413)).toEqual({
      request_size_recovery_diagnostic_version: 1,
      request_size_last_stream_boundary: "stream_returned",
      request_size_first_attempt_stage: "no_attempt",
      request_size_image_download_stage: "retry_stream_returned",
      request_size_image_download_omitted_count: 10,
      request_size_image_download_model: GLM_FLASH_IMAGE_DOWNLOAD_MODEL,
    });
  });

  it("leaves a PDF and a prior tool exchange untouched while omitting images", async () => {
    const messages = conversation(range(1, 6));
    (messages[0].content as unknown[]).push({
      type: "file",
      data: new URL("https://files.example.test/u/report.pdf"),
      mediaType: "application/pdf",
    });
    messages.splice(
      1,
      1,
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call_prior",
            toolName: "probe",
            input: { target: "prior" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_prior",
            toolName: "probe",
            output: { type: "json", value: { observed: "prior" } },
          },
        ],
      },
    );
    const h = await run({ messages, replies: [imageRejection(), textTurn()] });
    const [rejected, retry] = h.requests.map((r) => r.body);
    const expected = structuredClone(rejected);
    expected.messages[1].content.splice(1, 2, placeholder, placeholder);
    expect(retry).toEqual(expected);
    expect(h.executions).toEqual([]);
  });

  it("propagates a rejected retry and spends the run budget for later calls", async () => {
    const state: ProviderRequestSizeRecoveryState = { attempted: false };
    const first = await run({
      state,
      replies: [imageRejection(), imageRejection()],
    });
    expect(first.requests).toHaveLength(2);
    expect(first.errors).toEqual([
      expect.objectContaining({ statusCode: 413 }),
    ]);
    expect(state.imageDownload).toEqual({
      stage: "retry_rejected",
      omittedCount: 10,
      model: GLM_FLASH_IMAGE_DOWNLOAD_MODEL,
    });

    // A later GLM call keeps the allocation and is never re-admitted.
    const later = await run({
      state,
      messages: [
        ...conversation(),
        { role: "user", content: [image(15), image(16)] },
      ],
      replies: [imageRejection()],
    });
    expect(later.requests).toHaveLength(1);
    expect(imageUrls(later.requests[0].body)).toEqual(
      range(13, 16).map(imageUrl),
    );
    expect(later.errors).toHaveLength(1);
    expect(later.compact).not.toHaveBeenCalled();
  });

  it("does not carry omissions across models or admit a second retry after a switch", async () => {
    // GLM spent the budget; DeepSeek 1017 sends every image and is not retried.
    const deepSeek = await run({
      state: glmSpent(),
      configuredModelName: "model-deepseek-v4.1-flash-1017-pro",
      modelId: DEEPSEEK_1017_SLUG,
      replies: [imageRejection()],
    });
    expect(deepSeek.requests).toHaveLength(1);
    expect(imageUrls(deepSeek.requests[0].body)).toEqual(allImages);
    expect(deepSeek.state.imageDownload).toEqual(glmSpent().imageDownload);

    // GLM Pro shares the slug but is not opted in: no cap, no retry.
    const pro = await run({
      state: glmSpent(),
      configuredModelName: "model-glm-5.3-flash-pro",
      replies: [imageRejection()],
    });
    expect(pro.requests).toHaveLength(1);
    expect(imageUrls(pro.requests[0].body)).toEqual(allImages);

    // DeepSeek spent the budget (older state shape): GLM sends every image
    // and is not retried.
    const afterDeepSeek: ProviderRequestSizeRecoveryState = {
      attempted: false,
      imageDownload: { stage: "retry_stream_returned", omittedCount: 2 },
    };
    const glm = await run({
      state: afterDeepSeek,
      replies: [imageRejection()],
    });
    expect(glm.requests).toHaveLength(1);
    expect(imageUrls(glm.requests[0].body)).toEqual(allImages);
    expect(glm.errors).toHaveLength(1);
    expect(afterDeepSeek.imageDownload).toEqual({
      stage: "retry_stream_returned",
      omittedCount: 2,
    });
  });

  const inline = conversation();
  (inline[2].content as unknown[]).push({
    type: "file",
    data: new Uint8Array([137, 80, 78, 71]),
    mediaType: "image/png",
  });
  const plainHttp = conversation();
  (plainHttp[2].content as unknown[]).push({
    type: "file",
    data: new URL("http://files.example.test/u/insecure.png"),
    mediaType: "image/png",
  });
  const toolImage = conversation();
  toolImage.splice(
    1,
    1,
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call_prior",
          toolName: "probe",
          input: { target: "prior" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_prior",
          toolName: "probe",
          output: {
            type: "content",
            value: [{ type: "image-url", url: toolImageUrl }],
          },
        },
      ],
    },
  );

  // Non-media 413s still reach the existing generic compaction (declined here).
  const nonMedia = new Set(["a generic 413", "the local request-size guard"]);
  it.each<[string, Parameters<typeof run>[0], string | undefined]>([
    [
      "GLM Pro, which shares the slug",
      {
        configuredModelName: "model-glm-5.3-flash-pro",
        replies: [imageRejection()],
      },
      undefined,
    ],
    [
      "the Agent auto-review GLM key",
      {
        configuredModelName: "model-glm-5.3-flash-agent",
        replies: [imageRejection()],
      },
      undefined,
    ],
    [
      "a caller without a configured model (Ask or other shared wrappers)",
      { configuredModelName: undefined, replies: [imageRejection()] },
      undefined,
    ],
    [
      "the configured key served by another slug",
      { modelId: "z-ai/glm-5.3", replies: [imageRejection()] },
      undefined,
    ],
    [
      "a non-OpenRouter provider id",
      { providerId: "z-ai", replies: [imageRejection()] },
      undefined,
    ],
    [
      "another OpenRouter endpoint",
      {
        baseURL: "https://us.openrouter.ai/api/v1",
        replies: [imageRejection()],
      },
      undefined,
    ],
    [
      "a generic 413",
      {
        replies: [
          json(413, { error: { code: 413, message: "Payload too large" } }),
        ],
      },
      undefined,
    ],
    [
      "the marker on a non-413 status",
      { replies: [json(400, { error: { code: 400, message: MARKER } })] },
      undefined,
    ],
    [
      "the local request-size guard",
      {
        replies: [
          imageRejection({
            "x-hackerai-openrouter-request-size-guard": "rejected",
          }),
        ],
      },
      undefined,
    ],
    [
      "an in-band stream error after the stream returned",
      { replies: [sse({ error: { code: 413, message: MARKER } })] },
      undefined,
    ],
    [
      "four or fewer user images",
      { messages: conversation([1, 12, 13, 14]), replies: [imageRejection()] },
      "declined_not_reducible",
    ],
    [
      "an inline image alongside URLs",
      { messages: inline, replies: [imageRejection()] },
      "declined_media_shape",
    ],
    [
      "a non-HTTPS image URL",
      { messages: plainHttp, replies: [imageRejection()] },
      "declined_media_shape",
    ],
    [
      "a tool-result image",
      { messages: toolImage, replies: [imageRejection()] },
      "declined_media_shape",
    ],
  ])("does not retry %s", async (name, options, stage) => {
    const h = await run(options);
    expect(h.requests).toHaveLength(1);
    expect(h.errors).toHaveLength(1);
    expect(h.compact).toHaveBeenCalledTimes(nonMedia.has(name) ? 1 : 0);
    expect(h.state.imageDownload).toEqual(
      stage && { stage, model: GLM_FLASH_IMAGE_DOWNLOAD_MODEL },
    );
  });

  it.each(["run", "call"] as const)(
    "does not retry after the %s signal is aborted",
    async (signal) => {
      const controller = new AbortController();
      const callController = new AbortController();
      const h = await run({
        controller,
        callController,
        replies: [
          () => {
            (signal === "run" ? controller : callController).abort();
            return imageRejection();
          },
        ],
      });
      expect(h.requests).toHaveLength(1);
      expect(h.state.imageDownload).toBeUndefined();
      expect(h.compact).not.toHaveBeenCalled();
    },
  );
});
