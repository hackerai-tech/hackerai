/**
 * @jest-environment node
 */
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { stepCountIs, streamText, tool, type ModelMessage } from "ai";
import { z } from "zod";
import { withOpenRouterStreamErrorContext } from "@/lib/ai/openrouter-stream-error-context";
import {
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_1214_SLUG,
} from "@/lib/experiments/paid-deepseek-1017";
import {
  DEEPSEEK_IMAGE_OMITTED_TEXT,
  getProviderRequestSizeRecoveryDiagnostics,
  withProviderRequestSizeRecovery,
  type ProviderRequestSizeRecoveryState,
} from "../provider-request-size-recovery";

// Body shape of the observed OpenRouter rejection for DeepSeek 1017.
const MARKER = "Downloaded image content cannot exceed 30MB";
const SYSTEM = "Platform rules: keep authorization annotations intact.";
const emittedToolImageUrl = "https://files.example.test/tool/probe.png";

const json = (status: number, body: unknown, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const imageRejection = (headers = {}) =>
  json(413, { error: { code: 413, message: MARKER } }, headers);

const sse = (...events: unknown[]) =>
  new Response(
    [...events.map((event) => `data: ${JSON.stringify(event)}\n\n`)].join("") +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const toolCallTurn = () =>
  sse(
    {
      id: "gen-tool",
      model: DEEPSEEK_1017_SLUG,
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
      model: DEEPSEEK_1017_SLUG,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage,
    },
  );
const textTurn = () =>
  sse(
    {
      id: "gen-text",
      model: DEEPSEEK_1017_SLUG,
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
      model: DEEPSEEK_1017_SLUG,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage,
    },
  );

const imageUrl = (n: number) =>
  `https://files.example.test/u/img-${n}.png?signature=s${n}`;
const image = (n: number) => ({
  type: "file" as const,
  data: new URL(imageUrl(n)),
  mediaType: "image/png",
});
const conversation = (images = [1, 2, 3, 4, 5, 6]): ModelMessage[] => [
  {
    role: "user",
    content: [
      { type: "text", text: "First batch." },
      ...images.filter((n) => n <= 3).map(image),
      {
        type: "file",
        data: new URL("https://files.example.test/u/report.pdf"),
        mediaType: "application/pdf",
      },
    ],
  },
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
  {
    role: "user",
    content: [
      {
        type: "text",
        text: "<platform_authorization>owner</platform_authorization> Second batch.",
      },
      ...images.filter((n) => n > 3).map(image),
    ],
  },
];

type Reply = Response | (() => Response);
async function run({
  replies,
  messages = conversation(),
  modelId = DEEPSEEK_1017_SLUG,
  state = { attempted: false },
  controller = new AbortController(),
  includeToolImage = false,
}: {
  replies: Reply[];
  messages?: ModelMessage[];
  modelId?: string;
  state?: ProviderRequestSizeRecoveryState;
  controller?: AbortController;
  includeToolImage?: boolean;
}) {
  const fetch = jest.fn(async (_url: unknown, _init?: RequestInit) => {
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected request");
    return typeof reply === "function" ? reply() : reply;
  });
  const compact = jest.fn(async () => undefined);
  const executions: unknown[] = [];
  const errors: unknown[] = [];
  const result = streamText({
    model: withProviderRequestSizeRecovery(
      withOpenRouterStreamErrorContext(
        createOpenRouter({ apiKey: "synthetic-unused", fetch }).chat(modelId),
      ),
      { state, abortSignal: controller.signal, compact, commit: jest.fn() },
    ),
    system: SYSTEM,
    messages,
    tools: {
      probe: tool({
        description: "Inspect a target.",
        inputSchema: z.object({ target: z.string() }),
        execute: async (input) => {
          executions.push(input);
          return { observed: input.target };
        },
        ...(includeToolImage && {
          toModelOutput: ({ output }) => ({
            type: "content",
            value: [
              { type: "text", text: JSON.stringify(output) },
              { type: "image-url", url: emittedToolImageUrl },
            ],
          }),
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
  return { requests, executions, errors, text, compact, state };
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

describe("DeepSeek Flash downloaded-image recovery through the OpenRouter SDK", () => {
  it("applies the same bounded recovery to the current 1214 snapshot", async () => {
    const h = await run({
      modelId: DEEPSEEK_1214_SLUG,
      replies: [imageRejection(), textTurn()],
    });

    expect(h.errors).toEqual([]);
    expect(h.text).toBe("Reviewed images.");
    expect(h.requests).toHaveLength(2);
    expect(imageUrls(h.requests[0].body)).toEqual(
      [1, 2, 3, 4, 5, 6].map(imageUrl),
    );
    expect(imageUrls(h.requests[1].body)).toEqual([3, 4, 5, 6].map(imageUrl));
  });

  it("keeps the four newest user images after a later tool step returns an image", async () => {
    const h = await run({
      replies: [imageRejection(), toolCallTurn(), textTurn()],
      includeToolImage: true,
    });

    expect(h.errors).toEqual([]);
    expect(h.text).toBe("Reviewed images.");
    expect(h.requests.map((r) => r.url)).toEqual(
      Array(3).fill("https://openrouter.ai/api/v1/chat/completions"),
    );
    const [rejected, retry, nextStep] = h.requests.map((r) => r.body);
    expect(imageUrls(rejected)).toEqual([1, 2, 3, 4, 5, 6].map(imageUrl));
    expect(imageUrls(retry)).toEqual([3, 4, 5, 6].map(imageUrl));

    // Only the two oldest image parts change, in place; system prompt, PDF,
    // prior tool exchange, annotations, tools and model controls are intact.
    const expected = structuredClone(rejected);
    expected.messages[1].content.splice(1, 2, placeholder, placeholder);
    expect(retry).toEqual(expected);

    // The SDK rebuilds step two from the original messages; the run's
    // allocation keeps the omitted images out instead of risking a repeat 413.
    expect(h.executions).toEqual([{ target: "new" }]);
    expect(imageUrls(nextStep)).toEqual([
      ...[3, 4, 5, 6].map(imageUrl),
      emittedToolImageUrl,
    ]);
    expect(nextStep.messages.slice(0, retry.messages.length)).toEqual(
      retry.messages,
    );
    expect(nextStep.messages.slice(retry.messages.length)).toMatchObject([
      { role: "assistant", tool_calls: [{ id: "call_new" }] },
      {
        role: "tool",
        tool_call_id: "call_new",
        content: [
          { type: "text", text: '{"observed":"new"}' },
          { type: "image_url", image_url: { url: emittedToolImageUrl } },
        ],
      },
    ]);
    expect(h.compact).not.toHaveBeenCalled();
    expect(getProviderRequestSizeRecoveryDiagnostics(h.state, 413)).toEqual({
      request_size_recovery_diagnostic_version: 1,
      request_size_last_stream_boundary: "stream_returned",
      request_size_first_attempt_stage: "no_attempt",
      request_size_image_download_stage: "retry_stream_returned",
      request_size_image_download_omitted_count: 2,
    });
  });

  it("propagates a rejected retry and spends the budget for later requests in the run", async () => {
    const state: ProviderRequestSizeRecoveryState = { attempted: false };
    const first = await run({
      state,
      replies: [imageRejection(), imageRejection()],
    });
    expect(first.requests).toHaveLength(2);
    expect(first.errors).toEqual([
      expect.objectContaining({ statusCode: 413 }),
    ]);
    expect(state.imageDownload?.stage).toBe("retry_rejected");

    // A later attempt in the same run (here with two newly shared images)
    // reuses the allocation and sends once; the spent budget forbids a retry.
    const later = await run({
      state,
      messages: [
        ...conversation(),
        { role: "user", content: [image(7), image(8)] },
      ],
      replies: [imageRejection(), toolCallTurn()],
    });
    expect(later.requests).toHaveLength(1);
    expect(imageUrls(later.requests[0].body)).toEqual(
      [5, 6, 7, 8].map(imageUrl),
    );
    expect(later.errors).toHaveLength(1);
    expect(later.compact).not.toHaveBeenCalled();
  });

  it("counts repeated image URLs as separate wire parts", async () => {
    const h = await run({
      messages: [{ role: "user", content: [1, 2, 3, 1, 2, 3].map(image) }],
      replies: [imageRejection(), textTurn()],
    });
    expect(h.text).toBe("Reviewed images.");
    expect(h.requests).toHaveLength(2);
    expect(imageUrls(h.requests[1].body)).toEqual([3, 1, 2, 3].map(imageUrl));
  });

  it("leaves inline user images in place when applying a spent retry's allocation", async () => {
    const h = await run({
      state: {
        attempted: false,
        imageDownload: { stage: "retry_stream_returned", omittedCount: 2 },
      },
      messages: [
        {
          role: "user",
          content: [
            {
              type: "file",
              data: new Uint8Array([137, 80, 78, 71]),
              mediaType: "image/png",
            },
            ...[1, 2, 3, 4, 5, 6].map(image),
          ],
        },
      ],
      replies: [textTurn()],
    });
    expect(h.requests).toHaveLength(1);
    expect(imageUrls(h.requests[0].body)).toEqual([
      "data:image/png;base64,iVBORw==",
      ...[3, 4, 5, 6].map(imageUrl),
    ]);
  });

  const inline = conversation();
  (inline[3].content as unknown[]).push({
    type: "file",
    data: new Uint8Array([137, 80, 78, 71]),
    mediaType: "image/png",
  });
  const toolImage = conversation();
  (toolImage[2].content as unknown[]).splice(0, 1, {
    type: "tool-result",
    toolCallId: "call_prior",
    toolName: "probe",
    output: {
      type: "content",
      value: [{ type: "image-data", data: "iVBORw0K", mediaType: "image/png" }],
    },
  });

  it.each<[string, Parameters<typeof run>[0], string | undefined]>([
    [
      "another model with the same marker",
      { modelId: "deepseek/deepseek-v4.1-flash", replies: [imageRejection()] },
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
      "an in-band stream error",
      { replies: [sse({ error: { code: 413, message: MARKER } })] },
      undefined,
    ],
    [
      "four or fewer user images",
      {
        messages: conversation([1, 4, 5, 6]),
        replies: [imageRejection()],
      },
      "declined_not_reducible",
    ],
    [
      "an inline image alongside URLs",
      { messages: inline, replies: [imageRejection()] },
      "declined_media_shape",
    ],
    [
      "a tool-result image",
      { messages: toolImage, replies: [imageRejection()] },
      "declined_media_shape",
    ],
  ])("does not retry %s", async (_name, options, stage) => {
    const h = await run(options);
    expect(h.requests).toHaveLength(1);
    expect(h.errors).toHaveLength(1);
    expect(h.state.imageDownload?.stage).toBe(stage);
  });

  it("does not retry after the run is cancelled", async () => {
    const controller = new AbortController();
    const h = await run({
      controller,
      replies: [
        () => {
          controller.abort();
          return imageRejection();
        },
      ],
    });
    expect(h.requests).toHaveLength(1);
    expect(h.state.imageDownload).toBeUndefined();
  });
});
