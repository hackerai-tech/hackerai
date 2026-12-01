/**
 * @jest-environment node
 */
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { streamText, tool, type ModelMessage } from "ai";
import { z } from "zod";
import {
  createOpenRouterPatchFetch,
  OPENROUTER_REQUEST_MAX_BYTES,
} from "../providers";
import {
  AMAZON_BEDROCK_ONLY_ROUTING,
  OPENROUTER_US_BASE_URL,
} from "../grok-bedrock";
import {
  claimGrokBedrockWireAttempt,
  createGrokBedrockWireCall,
} from "../grok-bedrock-prompt-cap-diagnostic";
import { withOpenRouterStreamErrorContext } from "../openrouter-stream-error-context";
import {
  getOpenRouterStreamErrorContext,
  getSameCallGrokBedrockPromptContextLimit,
  getSameCallGrokBedrockWireObservation,
} from "@/lib/utils/openrouter-stream-error-context";

const EVENT = "openrouter_grok_bedrock_prompt_cap_diagnostic";
const US_CHAT = `${OPENROUTER_US_BASE_URL}/chat/completions`;
const CANARY = "CANARY-é😀-secret";
const BEDROCK = { openrouter: { provider: AMAZON_BEDROCK_ONLY_ROUTING } };
const rejection = (promptTokens: number, max = 524_288) => ({
  code: 400,
  message: `prompt tokens (${promptTokens}) exceed model maximum (${max}) for xai.grok-4.6`,
});
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const sse = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "x-generation-id": "gen-canary-id",
    },
  });
const rejectionStream = (...errors: unknown[]) =>
  sse(errors.map((error) => frame({ error })).join("") + "data: [DONE]\n\n");
const success = () =>
  sse(
    frame({
      choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
    }) + "data: [DONE]\n\n",
  );

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());
const reports = () =>
  warn.mock.calls
    .map(([line]) => (typeof line === "string" ? line : ""))
    .filter((line) => line.includes(EVENT));
const parsedReports = () => reports().map((line) => JSON.parse(line));
const utf8 = (value: string) => new TextEncoder().encode(value).byteLength;

/** Records each actual outbound body; responds through `respond`. */
const fakeFetch = (
  respond: (body: string, index: number) => Response | Promise<Response>,
) => {
  const sent: string[] = [];
  const fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
    sent.push(String(init?.body));
    return respond(String(init?.body), sent.length - 1);
  });
  return { sent, fetch };
};

const userMessages = (count: number): ModelMessage[] =>
  Array.from({ length: count }, (_, index) => ({
    role: "user" as const,
    content:
      index === 0
        ? [
            { type: "text" as const, text: `${CANARY} look` },
            {
              type: "image" as const,
              image: "data:image/png;base64,iVBORw0KGgo=",
              mediaType: "image/png",
            },
            {
              type: "file" as const,
              data: "JVBERi0=",
              mediaType: "application/pdf",
              filename: "canary-file.pdf",
            },
          ]
        : `${CANARY} ${index}`,
  }));

const run = async ({
  fetch,
  baseURL = OPENROUTER_US_BASE_URL,
  modelId = "x-ai/grok-4.6",
  providerOptions = BEDROCK as Record<string, any>,
  messages = userMessages(1),
  abortSignal,
  wrapper,
}: {
  fetch: jest.Mock;
  baseURL?: string;
  modelId?: string;
  providerOptions?: Record<string, any>;
  messages?: ModelMessage[];
  abortSignal?: AbortSignal;
  /** Production wrapper options; omitted runs the bare SDK model. */
  wrapper?: Parameters<typeof withOpenRouterStreamErrorContext>[1];
}) => {
  const errors: unknown[] = [];
  const model = createOpenRouter({
    apiKey: "synthetic-unused",
    baseURL,
    fetch: createOpenRouterPatchFetch(
      fetch as unknown as typeof globalThis.fetch,
    ),
  }).chat(modelId);
  const result = streamText({
    model: wrapper ? withOpenRouterStreamErrorContext(model, wrapper) : model,
    messages,
    tools: {
      canary_tool: tool({
        inputSchema: z.object({}),
        execute: async () => ({}),
      }),
    },
    providerOptions,
    abortSignal,
    maxRetries: 0,
    onError: ({ error }) => {
      errors.push(error);
    },
  });
  let text = "";
  try {
    for await (const part of result.fullStream)
      if (part.type === "text-delta") text += part.text;
  } catch {
    // Aborted streams reject; the assertions inspect reports instead.
  }
  return { errors, text };
};

it("reports the exact outbound UTF-8 bytes and numeric shape of the rejected request only", async () => {
  const { sent, fetch } = fakeFetch(() =>
    rejectionStream(rejection(3_280_000)),
  );
  const { errors } = await run({ fetch, messages: userMessages(3) });

  // The provider error and recovery input are unchanged.
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({ message: rejection(3_280_000).message });
  expect(fetch).toHaveBeenCalledTimes(1);
  // The transport rewrote the SDK body (ZDR); bytes are of that final body.
  expect(JSON.parse(sent[0]).provider).toEqual({
    ...AMAZON_BEDROCK_ONLY_ROUTING,
    zdr: true,
  });
  expect(utf8(sent[0])).not.toBe(sent[0].length);

  expect(reports()).toHaveLength(1);
  const [report] = parsedReports();
  expect(report).toEqual({
    event: EVENT,
    diagnostic_version: 1,
    source: "wire_error_terminal",
    prompt_tokens: 3_280_000,
    max_tokens: 524_288,
    evidence: "complete",
    request_bytes: utf8(sent[0]),
    message_count: 3,
    tool_declaration_count: 1,
    string_content_count: 2,
    string_content_chars: expect.any(Number),
    text_part_count: 1,
    text_part_chars: `${CANARY} look`.length,
    image_part_count: 1,
    image_part_chars: "data:image/png;base64,iVBORw0KGgo=".length,
    file_part_count: 1,
    file_part_chars: "data:application/pdf;base64,JVBERi0=".length,
    other_part_count: 0,
    tool_call_count: 0,
    tool_call_argument_chars: 0,
  });
  for (const forbidden of [
    "CANARY",
    "canary",
    "gen-",
    "openrouter.ai",
    "amazon-bedrock",
    "x-ai",
    "xai.",
    "user_",
  ])
    expect(reports()[0]).not.toContain(forbidden);
});

it("pairs each overlapping call with its own request and skips a success", async () => {
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  let arrived!: () => void;
  const allArrived = new Promise<void>((resolve) => (arrived = resolve));
  const { sent, fetch } = fakeFetch(() => {
    const body = new ReadableStream<Uint8Array>({
      start: (c) => void controllers.push(c),
    });
    if (controllers.length === 3) arrived();
    return sse(body);
  });
  const calls = [
    run({ fetch, messages: userMessages(1) }),
    run({ fetch, messages: userMessages(4) }),
    run({ fetch, messages: userMessages(2) }),
  ];
  await allArrived;
  const indexOf = (count: number) =>
    sent.findIndex((body) => JSON.parse(body).messages.length === count);
  const encode = (value: string) => new TextEncoder().encode(value);
  // Finish in a different order than the requests were sent.
  controllers[indexOf(4)].enqueue(
    encode(frame({ error: rejection(3_350_000) })),
  );
  controllers[indexOf(4)].close();
  controllers[indexOf(2)].enqueue(
    encode(
      frame({
        choices: [
          { index: 0, delta: { content: "ok" }, finish_reason: "stop" },
        ],
      }) + "data: [DONE]\n\n",
    ),
  );
  controllers[indexOf(2)].close();
  controllers[indexOf(1)].enqueue(
    encode(frame({ error: rejection(3_280_000) })),
  );
  controllers[indexOf(1)].close();
  const [first, second, third] = await Promise.all(calls);

  expect(first.errors).toHaveLength(1);
  expect(second.errors).toHaveLength(1);
  expect(third).toEqual({ errors: [], text: "ok" });
  const byTokens = Object.fromEntries(
    parsedReports().map((r) => [r.prompt_tokens, r]),
  );
  expect(reports()).toHaveLength(2);
  expect(byTokens[3_350_000]).toMatchObject({
    message_count: 4,
    request_bytes: utf8(sent[indexOf(4)]),
  });
  expect(byTokens[3_280_000]).toMatchObject({
    message_count: 1,
    request_bytes: utf8(sent[indexOf(1)]),
  });
});

it("reports once per response for duplicate frames and once for each repeated call", async () => {
  const { fetch } = fakeFetch(() =>
    rejectionStream(
      rejection(3_280_000),
      rejection(3_280_000),
      rejection(3_300_000),
    ),
  );
  await run({ fetch });
  expect(parsedReports().map((r) => r.prompt_tokens)).toEqual([3_280_000]);
  await run({ fetch });
  expect(parsedReports().map((r) => r.prompt_tokens)).toEqual([
    3_280_000, 3_280_000,
  ]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each<
  [
    string,
    Parameters<typeof run>[0] extends infer T
      ? Omit<T & object, "fetch">
      : never,
  ]
>([
  ["the global endpoint", { baseURL: "https://openrouter.ai/api/v1" }],
  ["another model", { modelId: "x-ai/grok-4.5" }],
  ["a request without the Bedrock pin", { providerOptions: {} }],
  [
    "fallbacks allowed",
    {
      providerOptions: {
        openrouter: {
          provider: { only: ["amazon-bedrock"], allow_fallbacks: true },
        },
      },
    },
  ],
  [
    "another provider in the pin",
    {
      providerOptions: {
        openrouter: {
          provider: { only: ["amazon-bedrock", "xai"], allow_fallbacks: false },
        },
      },
    },
  ],
  [
    "model fallbacks",
    {
      providerOptions: {
        openrouter: {
          ...BEDROCK.openrouter,
          models: ["x-ai/grok-4.6", "z-ai/glm-5.3"],
        },
      },
    },
  ],
])(
  "does not report the same rejection template on %s",
  async (_name, options) => {
    const { fetch } = fakeFetch(() => rejectionStream(rejection(3_280_000)));
    const { errors } = await run({ fetch, ...options });
    expect(errors).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(reports()).toEqual([]);
  },
);

it.each([
  ["another status", { ...rejection(3_280_000), code: 413 }],
  [
    "extra text",
    { code: 400, message: `[Amazon Bedrock] ${rejection(3_280_000).message}` },
  ],
  [
    "another model",
    { code: 400, message: rejection(3_280_000).message.replace("4.6", "4.5") },
  ],
  ["a count within the maximum", rejection(524_288)],
  ["a nested error", { ...rejection(3_280_000), error: { message: "x" } }],
  [
    "a generic context error",
    { code: 400, message: "context_length_exceeded" },
  ],
])("does not report %s on the qualifying route", async (_name, error) => {
  const { fetch } = fakeFetch(() => rejectionStream(error));
  await run({ fetch });
  expect(reports()).toEqual([]);
});

const directBody = (overrides: Record<string, unknown> = {}) => ({
  model: "x-ai/grok-4.6",
  stream: true,
  provider: { ...AMAZON_BEDROCK_ONLY_ROUTING, zdr: true },
  messages: [{ role: "user", content: `${CANARY}` }],
  ...overrides,
});
const drain = async (response: Response) => {
  await response.text();
  return response;
};

it.each([
  ["no stop", 1],
  ["Stop", 0],
  ["cancellation", 0],
] as const)(
  "reports a rejection that arrives after %s %i times",
  async (stop, expected) => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const { fetch } = fakeFetch(() =>
      sse(new ReadableStream({ start: (c) => void (upstream = c) })),
    );
    const abort = new AbortController();
    const response = await createOpenRouterPatchFetch(fetch as never)(US_CHAT, {
      body: JSON.stringify(directBody()),
      signal: abort.signal,
    });
    const reader = response.body!.getReader();
    const pending = reader.read();
    if (stop === "Stop") abort.abort();
    if (stop === "cancellation") await reader.cancel("user-stop");
    else {
      // The frame still reaches the observer; only a Stop suppresses the report.
      upstream.enqueue(
        new TextEncoder().encode(frame({ error: rejection(3_280_000) })),
      );
      upstream.close();
      await pending;
      await reader.read().catch(() => undefined);
    }
    expect(reports()).toHaveLength(expected);
  },
);

it("does not report a local size-guard rejection that never reached the provider", async () => {
  const { fetch } = fakeFetch(() => rejectionStream(rejection(3_280_000)));
  const response = await createOpenRouterPatchFetch(fetch as never)(US_CHAT, {
    body: JSON.stringify(
      directBody({
        messages: [
          { role: "user", content: "x".repeat(OPENROUTER_REQUEST_MAX_BYTES) },
        ],
      }),
    ),
  });
  expect(response.status).toBe(413);
  await drain(response);
  expect(fetch).not.toHaveBeenCalled();
  expect(reports()).toEqual([]);
});

it("keeps exact request bytes and marks partial counts when traversal reaches its cap", async () => {
  const { sent, fetch } = fakeFetch(() =>
    rejectionStream(rejection(3_280_000)),
  );
  const messageCount = 16_385;
  await drain(
    await createOpenRouterPatchFetch(fetch as never)(US_CHAT, {
      body: JSON.stringify(
        directBody({
          messages: Array.from({ length: messageCount }, () => ({
            role: "user",
            content: "x",
          })),
        }),
      ),
    }),
  );
  expect(parsedReports()).toEqual([
    expect.objectContaining({
      evidence: "limited",
      request_bytes: utf8(sent[0]),
      message_count: messageCount,
      string_content_count: 16_384,
      string_content_chars: 16_384,
    }),
  ]);
});

it("keeps a matching HTTP rejection outside the wire-stream diagnostic", async () => {
  const error = rejection(3_280_000);
  const { fetch } = fakeFetch(() => Response.json({ error }, { status: 400 }));
  const response = await createOpenRouterPatchFetch(fetch as never)(US_CHAT, {
    body: JSON.stringify(directBody()),
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error });
  expect(reports()).toEqual([]);
});

it("describes the rewritten body when the size guard removes tool media", async () => {
  const { sent, fetch } = fakeFetch(() =>
    rejectionStream(rejection(3_280_000)),
  );
  const original = JSON.stringify(
    directBody({
      messages: [
        { role: "user", content: CANARY },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_canary",
              type: "function",
              function: { name: "canary_tool", arguments: "{}" },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_canary",
          content: [
            {
              type: "image_url",
              image_url: {
                url: `data:image/png;base64,${"A".repeat(OPENROUTER_REQUEST_MAX_BYTES)}`,
              },
            },
          ],
        },
      ],
    }),
  );
  await drain(
    await createOpenRouterPatchFetch(fetch as never)(US_CHAT, {
      body: original,
    }),
  );
  expect(utf8(sent[0])).toBeLessThan(utf8(original));
  expect(parsedReports()).toEqual([
    expect.objectContaining({
      request_bytes: utf8(sent[0]),
      image_part_count: 0,
      text_part_count: 1,
      tool_call_count: 1,
      tool_call_argument_chars: 2,
    }),
  ]);
});

const pdfBody = (engine?: string) =>
  directBody({
    ...(engine && { plugins: [{ id: "file-parser", pdf: { engine } }] }),
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: '<attachment filename="report.pdf" local_path="/home/user/upload/report.pdf" />\nReview.',
          },
          {
            type: "file",
            file: {
              filename: "report.pdf",
              file_data: "data:application/pdf;base64,JVBERi0=",
            },
          },
        ],
      },
    ],
  });
const parserFailure = (message: string) =>
  new Response(
    JSON.stringify({ error: { message: `Failed to parse : ${message}` } }),
    {
      status: 400,
      headers: { "content-type": "application/json" },
    },
  );

it("pairs a PDF sandbox retry rejection with the retry body", async () => {
  const { sent, fetch } = fakeFetch((_body, index) =>
    index === 0 ? parserFailure("bad") : rejectionStream(rejection(3_280_000)),
  );
  const wire = createGrokBedrockWireCall();
  await drain(
    await wire.run(() =>
      createOpenRouterPatchFetch(fetch as never)(US_CHAT, {
        body: JSON.stringify(pdfBody()),
      }),
    ),
  );
  expect(sent).toHaveLength(2);
  expect(parsedReports()).toEqual([
    expect.objectContaining({
      request_bytes: utf8(sent[1]),
      file_part_count: 0,
      text_part_count: 2,
    }),
  ]);
  expect(wire.snapshot()).toMatchObject({
    association: "same_call",
    request_bytes: utf8(sent[1]),
    file_part_count: 0,
  });
});

it("pairs a Cloudflare parser retry rejection with the retry body", async () => {
  const { sent, fetch } = fakeFetch((_body, index) =>
    index === 0
      ? parserFailure(
          "The document parsing engine is currently rate limited. Please retry shortly.",
        )
      : rejectionStream(rejection(3_280_000)),
  );
  await drain(
    await createOpenRouterPatchFetch(fetch as never)(US_CHAT, {
      body: JSON.stringify(pdfBody("mistral-ocr")),
    }),
  );
  expect(sent).toHaveLength(2);
  expect(utf8(sent[1])).not.toBe(utf8(sent[0]));
  expect(parsedReports()).toEqual([
    expect.objectContaining({
      request_bytes: utf8(sent[1]),
      file_part_count: 1,
    }),
  ]);
});

// The Bedrock route's production wrapper options (lib/ai/providers.ts).
const BEDROCK_WRAPPER = {
  bedrockToolPairingDiagnostic: true,
  bedrockStreamRejectionDiagnostic: true,
};

it("binds the selected fetch's request shape to the same SDK call's rejection", async () => {
  const { sent, fetch } = fakeFetch(() =>
    rejectionStream(rejection(3_280_000)),
  );
  const { errors } = await run({
    fetch,
    messages: userMessages(3),
    wrapper: BEDROCK_WRAPPER,
  });

  expect(errors).toHaveLength(1);
  // The v1 wire event is unchanged; the observation carries the same counts.
  expect(reports()).toHaveLength(1);
  const {
    event: _event,
    diagnostic_version: _version,
    source: _source,
    prompt_tokens: _promptTokens,
    max_tokens: _maxTokens,
    ...shape
  } = parsedReports()[0];
  expect(shape.request_bytes).toBe(utf8(sent[0]));
  const observation = getSameCallGrokBedrockWireObservation(errors[0]);
  expect(observation).toEqual({
    version: 1,
    association: "same_call",
    request: "described",
    observer: "attached",
    terminal: "error_reported",
    ...shape,
  });
  // Stored beside the error context, so serialized error details are unchanged.
  expect(getOpenRouterStreamErrorContext(errors[0])).not.toHaveProperty("wire");
  for (const forbidden of [
    "CANARY",
    "canary",
    "gen-",
    "openrouter.ai",
    "amazon-bedrock",
    "x-ai",
    "xai.",
  ])
    expect(JSON.stringify(observation)).not.toContain(forbidden);
});

it("records a finish frame that kept a later same-response rejection from the wire event", async () => {
  const { fetch } = fakeFetch(() =>
    sse(
      frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        frame({ error: rejection(3_280_000) }) +
        "data: [DONE]\n\n",
    ),
  );
  const { errors } = await run({ fetch, wrapper: BEDROCK_WRAPPER });

  // The SDK still forwards the exact rejection after the finish frame.
  expect(errors).toHaveLength(1);
  expect(getSameCallGrokBedrockPromptContextLimit(errors[0])).toEqual({
    promptTokens: 3_280_000,
    maxTokens: 524_288,
  });
  expect(reports()).toEqual([]);
  expect(getSameCallGrokBedrockWireObservation(errors[0])).toMatchObject({
    association: "same_call",
    request: "described",
    observer: "attached",
    terminal: "finish",
    message_count: 1,
  });
});

it.each([
  ["the global endpoint", { baseURL: "https://openrouter.ai/api/v1" }],
  [
    "model fallbacks",
    {
      providerOptions: {
        openrouter: {
          ...BEDROCK.openrouter,
          models: ["x-ai/grok-4.6", "z-ai/glm-5.3"],
        },
      },
    },
  ],
])("records that %s had no request shape", async (_name, options) => {
  const { fetch } = fakeFetch(() => rejectionStream(rejection(3_280_000)));
  const { errors } = await run({ fetch, ...options, wrapper: BEDROCK_WRAPPER });
  expect(reports()).toEqual([]);
  expect(getSameCallGrokBedrockWireObservation(errors[0])).toEqual({
    version: 1,
    association: "same_call",
    request: "not_matched",
    observer: "attached",
    terminal: "error_not_reported",
  });
});

it("keeps each overlapping wrapped call's observation with its own request", async () => {
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  let arrived!: () => void;
  const allArrived = new Promise<void>((resolve) => (arrived = resolve));
  const { sent, fetch } = fakeFetch(() => {
    const body = new ReadableStream<Uint8Array>({
      start: (c) => void controllers.push(c),
    });
    if (controllers.length === 3) arrived();
    return sse(body);
  });
  const calls = [1, 4, 2].map((count) =>
    run({ fetch, messages: userMessages(count), wrapper: BEDROCK_WRAPPER }),
  );
  await allArrived;
  const indexOf = (count: number) =>
    sent.findIndex((body) => JSON.parse(body).messages.length === count);
  const encode = (value: string) => new TextEncoder().encode(value);
  // Finish in a different order than the requests were sent.
  for (const [count, value] of [
    [4, frame({ error: rejection(3_350_000) })],
    [
      2,
      frame({
        choices: [
          { index: 0, delta: { content: "ok" }, finish_reason: "stop" },
        ],
      }) + "data: [DONE]\n\n",
    ],
    [1, frame({ error: rejection(3_280_000) })],
  ] as const) {
    controllers[indexOf(count)].enqueue(encode(value));
    controllers[indexOf(count)].close();
  }
  const [one, four, two] = await Promise.all(calls);

  expect(two).toEqual({ errors: [], text: "ok" });
  for (const [result, count] of [
    [one, 1],
    [four, 4],
  ] as const) {
    expect(result.errors).toHaveLength(1);
    expect(
      getSameCallGrokBedrockWireObservation(result.errors[0]),
    ).toMatchObject({
      association: "same_call",
      terminal: "error_reported",
      message_count: count,
      request_bytes: utf8(sent[indexOf(count)]),
    });
  }
});

it("records a Stop-suppressed rejection without emitting the wire event", async () => {
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const { fetch } = fakeFetch(() =>
    sse(new ReadableStream({ start: (c) => void (upstream = c) })),
  );
  const abort = new AbortController();
  const wire = createGrokBedrockWireCall();
  const response = await wire.run(() =>
    createOpenRouterPatchFetch(fetch as never)(US_CHAT, {
      body: JSON.stringify(directBody()),
      signal: abort.signal,
    }),
  );
  const reader = response.body!.getReader();
  const pending = reader.read();
  abort.abort();
  upstream.enqueue(
    new TextEncoder().encode(frame({ error: rejection(3_280_000) })),
  );
  upstream.close();
  await pending;
  await reader.read().catch(() => undefined);
  expect(reports()).toEqual([]);
  expect(wire.snapshot()).toMatchObject({
    association: "same_call",
    request: "described",
    observer: "attached",
    terminal: "error_suppressed",
  });
});

it("binds no fetch outside an opted-in call and declines a call that made two", async () => {
  const { fetch } = fakeFetch(() => rejectionStream(rejection(3_280_000)));
  const patched = createOpenRouterPatchFetch(fetch as never);
  expect(claimGrokBedrockWireAttempt()).toBeUndefined();
  const wire = createGrokBedrockWireCall();
  await wire.run(async () => {
    for (let attempt = 0; attempt < 2; attempt++)
      await drain(
        await patched(US_CHAT, { body: JSON.stringify(directBody()) }),
      );
  });
  expect(wire.snapshot()).toEqual({ version: 1, association: "ambiguous" });
  // The scope never changes the v1 wire event.
  expect(reports()).toHaveLength(2);

  // A wrapper without the Bedrock opt-in records nothing.
  const { errors } = await run({ fetch, wrapper: {} });
  expect(errors).toHaveLength(1);
  expect(getSameCallGrokBedrockWireObservation(errors[0])).toBeUndefined();
});
