import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { streamText, type LanguageModel, type ModelMessage } from "ai";
import { TextDecoderStream, WritableStream } from "node:stream/web";
import { withProviderStreamTimeout } from "../provider-stream-timeout";
import { extractOpenRouterMetadataFromError } from "@/lib/api/openrouter-metadata";
import {
  classifyProviderOverflowError,
  extractErrorDetails,
  getProviderErrorCategory,
  getProviderStatusCode,
  isInvalidImageInputError,
} from "@/lib/utils/error-utils";
import {
  getOpenRouterStreamErrorContext,
  getSameCallDeepSeekImageDownloadPriorParts,
} from "@/lib/utils/openrouter-stream-error-context";
import { DEEPSEEK_1017_SLUG } from "@/lib/experiments/paid-deepseek-1017";
import { describeOpenRouterRequestJsonEscape } from "../openrouter-request-json-escape";
import { withOpenRouterStreamErrorContext } from "../openrouter-stream-error-context";

const edge = require("next/dist/compiled/@edge-runtime/primitives/fetch");
const replacements = {
  Request: edge.Request,
  Response: edge.Response,
  Headers: edge.Headers,
  TextDecoderStream,
  WritableStream,
};
const descriptors = Object.keys(replacements).map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
);
beforeAll(() => {
  for (const [key, value] of Object.entries(replacements))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
});
afterAll(() => {
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const ESCAPE_ERROR =
  "Failed to deserialize the JSON body into the target type: unexpected end of hex escape";
const ESCAPE_EVENT = "openrouter_request_json_escape_diagnostic";

function jsonEscapeDiagnosticCalls(warn: jest.SpyInstance) {
  return warn.mock.calls.flatMap(([value]) =>
    typeof value === "string" && value.includes(ESCAPE_EVENT)
      ? [JSON.parse(value)]
      : [],
  );
}

async function streamOpenRouterError(input: {
  modelId?: string;
  messages: ModelMessage[];
  error?: {
    code: number | string;
    message: string;
    param?: unknown;
    metadata?: unknown;
  };
  bedrock?: boolean;
}) {
  const error = input.error ?? { code: 400, message: ESCAPE_ERROR };
  const fetch = jest.fn().mockResolvedValue(
    new Response(`data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    }),
  );
  const model = withOpenRouterStreamErrorContext(
    createOpenRouter({ apiKey: "synthetic-unused", fetch }).chat(
      input.modelId ?? DEEPSEEK_1017_SLUG,
    ),
    { bedrockStreamRejectionDiagnostic: input.bedrock },
  );
  const observed: unknown[] = [];
  const stream = streamText({
    model,
    messages: input.messages,
    maxRetries: 0,
    onError: ({ error }) => {
      observed.push(error);
    },
  });
  const parts = [];
  for await (const part of stream.fullStream) parts.push(part);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(observed).toHaveLength(1);
  expect(observed[0]).toMatchObject(error);
  expect(parts.find((part) => part.type === "error")?.error).toBe(observed[0]);
  return observed[0];
}

it("projects a flat Bedrock SDK error into closed diagnostics without changing the operational error", async () => {
  const error = await streamOpenRouterError({
    modelId: "x-ai/grok-4.6",
    bedrock: true,
    messages: [{ role: "user", content: "synthetic" }],
    error: {
      code: 400,
      message: "invalid_request",
      param: "messages[19].content[1].image_url",
      metadata: {
        provider_name: "PRIVATE_PROVIDER_CANARY",
        raw: {
          error: {
            message:
              "Image in a tool result is unsupported. PRIVATE_RAW_CANARY",
          },
        },
      },
    },
  });
  const details = extractErrorDetails(error);
  expect(details).toMatchObject({
    openrouterBedrockStreamRejectionVersion: 1,
    openrouterBedrockStreamRejectionParameter: "image",
    openrouterBedrockStreamRejectionRawFormat: "object",
    openrouterBedrockStreamRejectionMarker: "media",
  });
  expect(JSON.stringify(getOpenRouterStreamErrorContext(error))).not.toMatch(
    /PRIVATE_|messages\[19\]|unsupported/,
  );
  expect(getProviderStatusCode(details)).toBe(400);
  expect(getProviderErrorCategory(details)).toBe("provider_4xx");
  expect(classifyProviderOverflowError(error)).toBeNull();
  expect(isInvalidImageInputError(error)).toBe(false);
  expect(details.providerRawError).toBeUndefined();
  expect(details.providerErrorParam).toBeUndefined();
  expect(extractOpenRouterMetadataFromError(error)).toEqual({});
});

it.each([
  { bedrock: false, code: 400 },
  { bedrock: true, code: 502 },
])(
  "does not project a Bedrock diagnostic for $bedrock / $code",
  async ({ bedrock, code }) => {
    const error = await streamOpenRouterError({
      modelId: "x-ai/grok-4.6",
      bedrock,
      messages: [{ role: "user", content: "synthetic" }],
      error: {
        code,
        message: "invalid_request",
        param: "messages[0].tool_call_id",
      },
    });
    expect(extractErrorDetails(error)).not.toHaveProperty(
      "openrouterBedrockStreamRejectionVersion",
    );
  },
);

it("distinguishes an outer bad surrogate from nested tool JSON through the SDK", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await streamOpenRouterError({
      messages: [{ role: "user", content: "PRIVATE_CANARY \ud83d" }],
    });
    await streamOpenRouterError({
      messages: [
        { role: "user", content: "Valid pair 😀 and literal \\ud83d" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "private-call",
              toolName: "private-tool",
              input: { privateInput: "\ud83d" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "private-call",
              toolName: "private-tool",
              output: { type: "json", value: { privateOutput: "\ud83d" } },
            },
          ],
        },
      ],
    });
    const common = {
      event: ESCAPE_EVENT,
      diagnostic_version: 1,
      source: "sdk_request_body",
    };
    expect(jsonEscapeDiagnosticCalls(warn)).toEqual([
      {
        ...common,
        outer: "present",
        tool_arguments_json: "absent",
        tool_content_json: "absent",
      },
      {
        ...common,
        outer: "absent",
        tool_arguments_json: "present",
        tool_content_json: "present",
      },
    ]);
  } finally {
    warn.mockRestore();
  }
});

it("requires the exact DeepSeek error and treats literal escape text as well formed", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const messages: ModelMessage[] = [
      { role: "user", content: "a regular pair 😀 and escaped text \\ud83d" },
    ];
    await streamOpenRouterError({ messages, modelId: "unrelated/model" });
    await streamOpenRouterError({
      messages,
      error: { code: 400, message: "Other provider rejection" },
    });
    expect(jsonEscapeDiagnosticCalls(warn)).toEqual([]);
    await streamOpenRouterError({ messages });
    expect(jsonEscapeDiagnosticCalls(warn)).toEqual([
      {
        event: ESCAPE_EVENT,
        diagnostic_version: 1,
        source: "sdk_request_body",
        outer: "absent",
        tool_arguments_json: "absent",
        tool_content_json: "absent",
      },
    ]);
  } finally {
    warn.mockRestore();
  }
});

it("keeps the scan bounded and declines getters without invoking them", () => {
  const unreadable = jest.fn();
  const body = Object.defineProperty({}, "messages", {
    enumerable: true,
    get: unreadable,
  });
  expect(describeOpenRouterRequestJsonEscape(body)).toEqual({
    outer: "unavailable",
    tool_arguments_json: "unavailable",
    tool_content_json: "unavailable",
  });
  expect(unreadable).not.toHaveBeenCalled();
  expect(
    describeOpenRouterRequestJsonEscape({
      messages: [{ role: "user", content: "a".repeat(2 * 1024 * 1024) }],
    }),
  ).toEqual({
    outer: "limited",
    tool_arguments_json: "limited",
    tool_content_json: "limited",
  });
});

it("does not inspect or report a healthy DeepSeek stream", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const fetch = jest
      .fn()
      .mockResolvedValue(
        new Response(
          'data: {"id":"gen-test","model":"deepseek","choices":[{"index":0,"delta":{"content":"reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        ),
      );
    const model = withOpenRouterStreamErrorContext(
      createOpenRouter({ apiKey: "synthetic-unused", fetch }).chat(
        DEEPSEEK_1017_SLUG,
      ),
    );
    const stream = streamText({
      model,
      prompt: "synthetic \ud83d",
      maxRetries: 0,
    });
    expect(await stream.text).toBe("reply");
    expect(jsonEscapeDiagnosticCalls(warn)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

it.each(["ask", "agent"])(
  "retains same-call IDs from actual SDK %s in-band errors without inventing HTTP status",
  async (mode) => {
    const fetch = jest.fn().mockResolvedValue(
      new Response(
        'data: {"error":{"message":"Internal provider error","code":502}}\n\ndata: [DONE]\n\n',
        {
          headers: {
            "content-type": "text/event-stream",
            "x-generation-id": "gen-current",
            "x-request-id": "req-current",
            "set-cookie": "PRIVATE_COOKIE_CANARY",
            authorization: "PRIVATE_AUTH_CANARY",
          },
        },
      ),
    );
    const errors: unknown[] = [];
    const result = streamText({
      model:
        mode === "agent"
          ? withProviderStreamTimeout(
              withOpenRouterStreamErrorContext(
                createOpenRouter({ apiKey: "synthetic-unused", fetch }).chat(
                  "test",
                ),
              ),
              { timeoutMs: 1000 },
            )
          : withOpenRouterStreamErrorContext(
              createOpenRouter({ apiKey: "synthetic-unused", fetch }).chat(
                "test",
              ),
            ),
      prompt: "synthetic",
      maxRetries: 0,
      onError: ({ error }) => {
        errors.push(error);
      },
    });
    const parts = [];
    for await (const part of result.fullStream) parts.push(part);
    expect(errors).toHaveLength(1);
    const error = errors[0];
    expect(parts.find((part) => part.type === "error")?.error).toBe(error);
    expect(getOpenRouterStreamErrorContext(error)).toEqual({
      version: 1,
      source: "sdk_error_part",
      headers: "present",
      association: "same_call",
      generationId: "gen-current",
      requestId: "req-current",
    });
    // Keep IDs out of operational metadata: that extractor can trigger an API lookup.
    expect(extractOpenRouterMetadataFromError(error)).toEqual({});
    expect(extractErrorDetails(error)).toMatchObject({
      errorCode: 502,
      openrouterStreamErrorContextVersion: 1,
      openrouterStreamErrorSource: "sdk_error_part",
      openrouterStreamErrorHeaders: "present",
      openrouterStreamErrorGenerationId: "gen-current",
      openrouterStreamErrorRequestId: "req-current",
    });
    expect(extractErrorDetails(error).statusCode).toBeUndefined();
    expect(getProviderStatusCode(extractErrorDetails(error))).toBe(502);
    expect(JSON.stringify(getOpenRouterStreamErrorContext(error))).not.toMatch(
      /PRIVATE_|authorization|cookie|message/i,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it("associates a frozen error without mutating its shape or replacing the emitted part", async () => {
  const error = Object.freeze({
    code: 502,
    message: "Internal provider error",
  });
  const part = Object.freeze({ type: "error" as const, error });
  const model: LanguageModel = {
    specificationVersion: "v3",
    provider: "openrouter",
    modelId: "test",
    supportedUrls: {},
    doGenerate: jest.fn(),
    doStream: jest.fn().mockResolvedValue({
      stream: new ReadableStream({
        start(c) {
          c.enqueue(part);
          c.close();
        },
      }),
      response: { headers: { "x-request-id": "req-frozen" } },
    }),
  };
  const wrapped = withOpenRouterStreamErrorContext(model);
  if (typeof wrapped === "string") throw new Error("Expected model");
  const stream = (await wrapped.doStream({ prompt: [] })).stream;
  const read = await stream.getReader().read();
  expect(read.value).toBe(part);
  expect(getOpenRouterStreamErrorContext(error)?.requestId).toBe("req-frozen");
  expect(Reflect.ownKeys(error)).toEqual(["code", "message"]);
});

/** Exercise middleware forwarding with an owned SDK-shaped result. */
const open = async (
  parts: unknown[],
  headers: unknown,
  cancel = jest.fn(),
  bedrock = false,
  modelId = "synthetic",
) => {
  const model: LanguageModel = {
    specificationVersion: "v3",
    provider: "openrouter",
    modelId,
    supportedUrls: {},
    doGenerate: jest.fn(),
    doStream: jest.fn().mockResolvedValue({
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          if (parts.length) controller.close();
        },
        cancel,
      }),
      response: { headers },
    }),
  };
  const wrapped = withOpenRouterStreamErrorContext(model, {
    bedrockStreamRejectionDiagnostic: bedrock,
  });
  if (typeof wrapped === "string") throw new Error("Expected model");
  return { result: await wrapped.doStream({ prompt: [] }), model, wrapped };
};

it("keeps overlapping and preceding requests isolated, including absent IDs", async () => {
  const first = { code: 502 };
  const second = { code: 502 };
  const third = { code: 502 };
  const [a, b] = await Promise.all([
    open([{ type: "error", error: first }], {
      "x-generation-id": "gen-first",
      "request-id": "req-first",
    }),
    open([{ type: "error", error: second }], {
      "x-generation-id": "gen-second",
      "x-request-id": "req-second",
    }),
  ]);
  await b.result.stream.getReader().read();
  await a.result.stream.getReader().read();
  const c = await open([{ type: "error", error: third }], undefined);
  await c.result.stream.getReader().read();
  expect(getOpenRouterStreamErrorContext(first)?.generationId).toBe(
    "gen-first",
  );
  expect(getOpenRouterStreamErrorContext(second)?.generationId).toBe(
    "gen-second",
  );
  expect(getOpenRouterStreamErrorContext(third)).toEqual({
    version: 1,
    source: "sdk_error_part",
    headers: "absent",
    association: "same_call",
  });
  expect(extractOpenRouterMetadataFromError(third)).toEqual({});
});

it("declines reused error identity across calls instead of assigning a preceding response", async () => {
  const error = Object.freeze({ code: 502 });
  for (const request of ["req-first", "req-second", "req-third"]) {
    const { result } = await open([{ type: "error", error }], {
      "x-request-id": request,
    });
    expect((await result.stream.getReader().read()).value?.type).toBe("error");
  }
  expect(getOpenRouterStreamErrorContext(error)).toEqual({
    version: 1,
    source: "sdk_error_part",
    headers: "unattributable",
    association: "ambiguous",
  });
  expect(extractOpenRouterMetadataFromError(error)).toEqual({});
});

it("drops only the closed diagnostics when a Bedrock error is reused or accessor-backed", async () => {
  const error = Object.freeze({
    code: "400",
    param: "messages[3].tool_call_id",
    metadata: { raw: "unmatched invalid_tool_result" },
  });
  const part = { type: "error", error };
  for (const requestId of ["req-bedrock-first", "req-bedrock-second"]) {
    const { result } = await open(
      [part],
      { "x-request-id": requestId },
      undefined,
      true,
    );
    expect((await result.stream.getReader().read()).value).toBe(part);
    if (requestId === "req-bedrock-first") {
      expect(extractErrorDetails(error)).toMatchObject({
        openrouterBedrockStreamRejectionParameter: "tool_pairing",
        openrouterBedrockStreamRejectionRawFormat: "text",
        openrouterBedrockStreamRejectionMarker: "tool_pairing",
      });
    }
  }
  expect(extractErrorDetails(error)).not.toHaveProperty(
    "openrouterBedrockStreamRejectionVersion",
  );

  const getter = jest.fn(() => {
    throw new Error("must not run");
  });
  const unreadable = { code: 400, message: "invalid_request", metadata: {} };
  Object.defineProperty(unreadable.metadata, "raw", { get: getter });
  const unreadablePart = { type: "error", error: unreadable };
  const { result } = await open([unreadablePart], undefined, undefined, true);
  expect((await result.stream.getReader().read()).value).toBe(unreadablePart);
  expect(getter).not.toHaveBeenCalled();
  expect(getOpenRouterStreamErrorContext(unreadable)?.association).toBe(
    "same_call",
  );
  expect(extractErrorDetails(unreadable)).not.toHaveProperty(
    "openrouterBedrockStreamRejectionVersion",
  );
});

const unreadableHeaderGetter = jest.fn(() => {
  throw new Error("getter must not run");
});

it.each([
  {
    headers: {
      "x-openrouter-generation-id": "gen-alias",
      "x-request-id": "req-alias",
    },
    state: "present",
    generationId: "gen-alias",
    requestId: "req-alias",
  },
  {
    headers: { "X-Generation-ID": "gen-valid", "REQUEST-ID": "req-valid" },
    state: "present",
    generationId: "gen-valid",
    requestId: "req-valid",
  },
  {
    headers: {
      "x-generation-id": `gen-${"a".repeat(129)}`,
      "x-request-id": "req-private/value",
    },
    state: "present",
  },
  {
    headers: {
      "x-generation-id": "PRIVATE_TARGET_CANARY",
      "x-request-id": "PRIVATE_KEY_CANARY",
    },
    state: "present",
  },
  {
    headers: Object.defineProperty({}, "x-request-id", {
      enumerable: true,
      get: unreadableHeaderGetter,
    }),
    state: "unreadable",
  },
  {
    headers: new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("unreadable");
        },
      },
    ),
    state: "unreadable",
  },
])(
  "bounds header context and safely handles $state input",
  async ({ headers, state, generationId, requestId }) => {
    unreadableHeaderGetter.mockClear();
    const error = { code: 502 };
    const { result } = await open([{ type: "error", error }], headers);
    await result.stream.getReader().read();
    expect(getOpenRouterStreamErrorContext(error)).toEqual({
      version: 1,
      source: "sdk_error_part",
      association: "same_call",
      headers: state,
      ...(generationId ? { generationId } : {}),
      ...(requestId ? { requestId } : {}),
    });
    expect(unreadableHeaderGetter).not.toHaveBeenCalled();
  },
);

it("does not read private header getters or add data to serialized original errors", async () => {
  const getter = jest.fn(() => "PRIVATE_TOKEN_CANARY");
  const headers = Object.defineProperty(
    { "x-request-id": "req-safe" },
    "authorization",
    { enumerable: true, get: getter },
  );
  const error = { code: 502, message: "Internal provider error" };
  const before = JSON.stringify(error);
  const { result } = await open([{ type: "error", error }], headers);
  await result.stream.getReader().read();
  expect(getter).not.toHaveBeenCalled();
  expect(JSON.stringify(error)).toBe(before);
  expect(JSON.stringify(getOpenRouterStreamErrorContext(error))).not.toContain(
    "PRIVATE_",
  );
});

it("forwards success, primitive errors, cancellation and thrown stream failures unchanged", async () => {
  const delta = { type: "text-delta", id: "text", delta: "synthetic" };
  const primitive = { type: "error", error: "synthetic-string" };
  const { result, model, wrapped } = await open([delta, primitive], {});
  const reader = result.stream.getReader();
  expect((await reader.read()).value).toBe(delta);
  expect((await reader.read()).value).toBe(primitive);
  expect(await reader.read()).toEqual({ done: true, value: undefined });
  expect(getOpenRouterStreamErrorContext(primitive.error)).toBeUndefined();
  expect(typeof wrapped === "string" ? undefined : wrapped.modelId).toBe(
    typeof model === "string" ? undefined : model.modelId,
  );
  const cancel = jest.fn();
  const waiting = await open([], {}, cancel);
  const reason = new Error("synthetic cancellation");
  await waiting.result.stream.cancel(reason);
  expect(cancel).toHaveBeenCalledWith(reason);
  const thrown = new Error("synthetic reader failure");
  const failedModel: LanguageModel = {
    specificationVersion: "v3",
    provider: "openrouter",
    modelId: "test",
    supportedUrls: {},
    doGenerate: jest.fn(),
    doStream: jest.fn().mockResolvedValue({
      stream: new ReadableStream({
        start(c) {
          c.error(thrown);
        },
      }),
    }),
  };
  const failed = withOpenRouterStreamErrorContext(failedModel);
  if (typeof failed === "string") throw new Error("Expected model");
  await expect(
    (await failed.doStream({ prompt: [] })).stream.getReader().read(),
  ).rejects.toBe(thrown);
  expect(getOpenRouterStreamErrorContext(thrown)).toBeUndefined();
});

it("preserves actual SDK text completion and non-streaming generation", async () => {
  const fetch = jest.fn().mockResolvedValue(
    new Response(
      'data: {"id":"gen-success","choices":[{"index":0,"delta":{"content":"synthetic success"},"finish_reason":null}]}\n\ndata: {"id":"gen-success","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      {
        headers: {
          "content-type": "text/event-stream",
          "x-request-id": "req-success",
        },
      },
    ),
  );
  const onError = jest.fn();
  const result = streamText({
    model: withOpenRouterStreamErrorContext(
      createOpenRouter({ apiKey: "synthetic-unused", fetch }).chat("test"),
    ),
    prompt: "synthetic",
    maxRetries: 0,
    onError,
  });
  expect(await result.text).toBe("synthetic success");
  expect(await result.finishReason).toBe("stop");
  expect(onError).not.toHaveBeenCalled();
  const generated = {
    content: [{ type: "text", text: "synthetic generation" }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {},
  };
  const doGenerate = jest.fn().mockResolvedValue(generated);
  const base: LanguageModel = {
    specificationVersion: "v3",
    provider: "openrouter",
    modelId: "test",
    supportedUrls: {},
    doGenerate,
    doStream: jest.fn(),
  };
  const model = withOpenRouterStreamErrorContext(base);
  if (typeof model === "string") throw new Error("Expected model");
  const params = { prompt: [] };
  expect(await model.doGenerate(params)).toBe(generated);
  expect(doGenerate).toHaveBeenCalledTimes(1);
  expect(doGenerate).toHaveBeenCalledWith(params);
});

it("delivers diagnostic-only context to existing Ask and Agent error sinks without inheriting a previous response", async () => {
  const { createChatLogger } = require("@/lib/api/chat-logger");
  const { phLogger } = require("@/lib/posthog/server");
  const phSpy = jest.spyOn(phLogger, "error").mockImplementation(() => {});
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  try {
    const error = { code: 502, message: "Owned INTERNAL fixture" };
    const { result } = await open([{ type: "error", error }], {
      "x-generation-id": "gen-current-sink",
      "x-request-id": "req-current-sink",
      "set-cookie": "PRIVATE_COOKIE_CANARY",
    });
    await result.stream.getReader().read();
    for (const endpoint of ["/api/chat", "/api/agent"]) {
      const logger = createChatLogger({
        chatId: "owned-sink-fixture",
        endpoint,
      });
      logger.setModelResponse("previous/model", {
        provider_name: "PreviousProvider",
        openrouter_generation_id: "gen-previous",
      });
      logger.recordProviderError(error, {
        requestedModelSlug: "x-ai/grok-4.6",
      });
      const fields = phSpy.mock.calls.at(-1)?.[1] as Record<string, unknown>;
      expect(fields).toMatchObject({
        openrouterStreamErrorContextVersion: 1,
        openrouterStreamErrorSource: "sdk_error_part",
        openrouterStreamErrorAssociation: "same_call",
        openrouterStreamErrorGenerationId: "gen-current-sink",
        openrouterStreamErrorRequestId: "req-current-sink",
        providerErrorCategory: "provider_5xx",
      });
      expect(fields.openrouter_generation_id).toBeUndefined();
      expect(fields.provider_name).toBeUndefined();
      expect(fields.statusCode).toBeUndefined();
      expect(JSON.stringify(fields)).not.toMatch(
        /PRIVATE_|gen-previous|PreviousProvider/,
      );
    }
    expect(JSON.stringify(errorSpy.mock.calls)).toContain("req-current-sink");
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("PRIVATE_");
  } finally {
    phSpy.mockRestore();
    errorSpy.mockRestore();
    logSpy.mockRestore();
  }
});

describe("DeepSeek 1017 downloaded-image prior-part diagnostic", () => {
  const MARKER = "Downloaded image content cannot exceed 30MB";
  const imageError = () => ({ code: 413, message: MARKER });
  const sse = (events: unknown[]) =>
    new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
        "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  const chunk = (delta: unknown) => ({
    id: "gen-prior",
    model: DEEPSEEK_1017_SLUG,
    choices: [{ index: 0, delta, finish_reason: null }],
  });
  const readAll = async (stream: ReadableStream<unknown>) => {
    const reader = stream.getReader();
    const parts: unknown[] = [];
    for (let next = await reader.read(); !next.done; next = await reader.read())
      parts.push(next.value);
    return parts;
  };
  const errorOf = (parts: unknown[]) =>
    (parts as Array<{ type: string; error?: unknown }>).find(
      (part) => part.type === "error",
    )?.error;

  /** Parse one returned SSE body with the real OpenRouter SDK, wrapped and unwrapped. */
  async function sdkCall(
    events: unknown[],
    { modelId = DEEPSEEK_1017_SLUG, error = imageError() as unknown } = {},
  ) {
    const body = [...events, { error }];
    const fetch = jest.fn(async () => sse(body));
    const provider = createOpenRouter({ apiKey: "synthetic-unused", fetch });
    const params = {
      prompt: [
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: "s" }],
        },
      ],
    };
    const wrapped = withOpenRouterStreamErrorContext(provider.chat(modelId));
    if (typeof wrapped === "string") throw new Error("Expected model");
    const parts = await readAll((await wrapped.doStream(params)).stream);
    const unwrapped = await readAll(
      (await provider.chat(modelId).doStream(params)).stream,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    // Forwarded parts and their order are unchanged by the observation.
    expect(parts).toEqual(unwrapped);
    const emitted = errorOf(parts);
    expect(emitted).toMatchObject(error as object);
    return emitted;
  }

  it.each([
    { name: "only the error", events: [], expected: "metadata_only" },
    {
      name: "response metadata without content",
      events: [{ id: "gen-meta", model: DEEPSEEK_1017_SLUG, choices: [] }],
      expected: "metadata_only",
    },
    {
      name: "partial text",
      events: [chunk({ content: "partial" })],
      expected: "nonmetadata",
    },
    {
      name: "a complete tool call",
      events: [
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_prior",
              type: "function",
              function: { name: "probe", arguments: "{}" },
            },
          ],
        }),
      ],
      expected: "nonmetadata",
    },
  ])(
    "classifies parts the SDK emitted before the exact 413 after $name",
    async ({ events, expected }) => {
      const error = await sdkCall(events);
      expect(getSameCallDeepSeekImageDownloadPriorParts(error)).toBe(expected);
      // Shared context and classification fields stay unchanged.
      expect(getOpenRouterStreamErrorContext(error)).toEqual({
        version: 1,
        source: "sdk_error_part",
        headers: "present",
        association: "same_call",
      });
      expect(JSON.stringify(extractErrorDetails(error))).not.toMatch(
        /metadata_only|nonmetadata|prior/i,
      );
    },
  );

  it("reaches the Agent error sink as the same emitted object", async () => {
    const fetch = jest.fn(async () => sse([{ error: imageError() }]));
    const errors: unknown[] = [];
    const result = streamText({
      model: withProviderStreamTimeout(
        withOpenRouterStreamErrorContext(
          createOpenRouter({ apiKey: "synthetic-unused", fetch }).chat(
            DEEPSEEK_1017_SLUG,
          ),
        ),
        { timeoutMs: 1000 },
      ),
      prompt: "synthetic",
      maxRetries: 0,
      onError: ({ error }) => {
        errors.push(error);
      },
    });
    const parts = [];
    for await (const part of result.fullStream) parts.push(part);
    expect(errors).toHaveLength(1);
    expect(errorOf(parts)).toBe(errors[0]);
    expect(getSameCallDeepSeekImageDownloadPriorParts(errors[0])).toBe(
      "metadata_only",
    );
  });

  it.each([
    { name: "another model", modelId: "x-ai/grok-4.6" },
    { name: "status 400", error: { code: 400, message: MARKER } },
    { name: "string status", error: { code: "413", message: MARKER } },
    {
      name: "another 413",
      error: { code: 413, message: "Request entity too large" },
    },
  ])("declines $name", async ({ modelId, error }) => {
    const emitted = await sdkCall([], { modelId, error });
    expect(getSameCallDeepSeekImageDownloadPriorParts(emitted)).toBeUndefined();
    expect(getOpenRouterStreamErrorContext(emitted)?.association).toBe(
      "same_call",
    );
  });

  const openDeepSeek = (parts: unknown[]) =>
    open(parts, undefined, undefined, false, DEEPSEEK_1017_SLUG);

  it.each([
    { name: "no parts", prior: [], expected: "metadata_only" },
    {
      name: "stream start and response metadata",
      prior: [
        { type: "stream-start", warnings: [] },
        { type: "response-metadata", id: "gen-meta" },
      ],
      expected: "metadata_only",
    },
    {
      name: "reasoning",
      prior: [{ type: "reasoning-delta", id: "r", delta: "x" }],
      expected: "nonmetadata",
    },
    {
      name: "a raw chunk",
      prior: [{ type: "raw", rawValue: {} }],
      expected: "nonmetadata",
    },
    {
      name: "an unknown part",
      prior: [{ type: "synthetic-future-part" }],
      expected: "nonmetadata",
    },
    {
      name: "an earlier error",
      prior: [{ type: "error", error: { code: 502 } }],
      expected: "nonmetadata",
    },
  ])(
    "measures $name before the error and forwards the same parts in order",
    async ({ prior, expected }) => {
      const error = imageError();
      const parts = [...prior, { type: "error", error }, { type: "finish" }];
      const { result } = await openDeepSeek(parts);
      const forwarded = await readAll(result.stream);
      expect(forwarded).toHaveLength(parts.length);
      forwarded.forEach((part, index) => expect(part).toBe(parts[index]));
      expect(getSameCallDeepSeekImageDownloadPriorParts(error)).toBe(expected);
    },
  );

  it("does not invoke error accessors", async () => {
    const getter = jest.fn(() => MARKER);
    const error = Object.defineProperty({ code: 413 }, "message", {
      enumerable: true,
      get: getter,
    });
    const part = { type: "error", error };
    const { result } = await openDeepSeek([part]);
    expect((await result.stream.getReader().read()).value).toBe(part);
    expect(getter).not.toHaveBeenCalled();
    expect(getSameCallDeepSeekImageDownloadPriorParts(error)).toBeUndefined();
    expect(getOpenRouterStreamErrorContext(error)?.association).toBe(
      "same_call",
    );
  });

  it("keeps overlapping calls isolated and declines a reused error", async () => {
    const afterText = imageError();
    const errorOnly = imageError();
    const [a, b] = await Promise.all([
      openDeepSeek([
        { type: "text-delta", id: "t", delta: "x" },
        { type: "error", error: afterText },
      ]),
      openDeepSeek([{ type: "error", error: errorOnly }]),
    ]);
    await readAll(b.result.stream);
    await readAll(a.result.stream);
    expect(getSameCallDeepSeekImageDownloadPriorParts(afterText)).toBe(
      "nonmetadata",
    );
    expect(getSameCallDeepSeekImageDownloadPriorParts(errorOnly)).toBe(
      "metadata_only",
    );

    const reused = Object.freeze(imageError());
    for (let call = 0; call < 2; call++)
      await readAll(
        (await openDeepSeek([{ type: "error", error: reused }])).result.stream,
      );
    expect(getOpenRouterStreamErrorContext(reused)?.association).toBe(
      "ambiguous",
    );
    expect(getSameCallDeepSeekImageDownloadPriorParts(reused)).toBeUndefined();
  });

  it("snapshots each repeated error against its own preceding parts", async () => {
    const first = imageError();
    const second = imageError();
    const { result } = await openDeepSeek([
      { type: "error", error: first },
      { type: "error", error: second },
    ]);
    await readAll(result.stream);
    expect(getSameCallDeepSeekImageDownloadPriorParts(first)).toBe(
      "metadata_only",
    );
    expect(getSameCallDeepSeekImageDownloadPriorParts(second)).toBe(
      "nonmetadata",
    );
  });
});
