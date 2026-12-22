import {
  isTrustedBrowserHandoffReadFailure,
  rethrowBrowserHandoffReadError,
} from "@/lib/ai/browser-handoff/read-error";
import { wrapProviderTerminalError } from "@/lib/api/provider-terminal-error";
import {
  APICallError,
  createUIMessageStream,
  convertToModelMessages,
  readUIMessageStream,
  stepCountIs,
  streamText,
  tool,
  type LanguageModel,
  type UIMessage,
} from "ai";
import { WritableStream } from "node:stream/web";
import { z } from "zod";
import { isRetriableProviderStreamDisconnectError } from "@/lib/utils/error-utils";
import {
  withProviderStreamTimeout,
  isProviderResponseTimeout,
} from "@/lib/ai/provider-stream-timeout";
import {
  appendProviderEmptyResponseFailure,
  decideProviderRecovery,
  isTerminalEmptyAssistantResponse,
  prepareProviderDisconnectContinuation,
  prepareProviderRequestRejectionContinuation,
  PROVIDER_EMPTY_RESPONSE_MESSAGE,
  shouldRetryProviderStreamWithFallback,
} from "../agent-long-provider-retry";
import { getProviderToolCallDiagnostics } from "../provider-tool-call-batches";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { DEEPSEEK_FLASH_LATEST_MODEL_KEY } from "@/lib/experiments/paid-deepseek-1017";
import { MAX_ERGO_MODEL_KEY } from "@/lib/experiments/max-ergo-keys";

const descriptors = ["WritableStream", "structuredClone"].map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
);
beforeAll(() => {
  Object.defineProperty(globalThis, "WritableStream", {
    configurable: true,
    value: WritableStream,
  });
  Object.defineProperty(globalThis, "structuredClone", {
    configurable: true,
    value: (v: unknown) => JSON.parse(JSON.stringify(v)),
  });
});
afterAll(() => {
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const finish = (reason: string) => ({
  type: "finish",
  finishReason: { unified: reason, raw: reason },
  usage,
});
const model = (doStream: jest.Mock): LanguageModel =>
  ({
    specificationVersion: "v3",
    provider: "test",
    modelId: "test",
    supportedUrls: {},
    doStream,
    doGenerate: jest.fn(),
  }) as LanguageModel;
const response = (parts: unknown[]) => ({
  stream: new ReadableStream({
    start(controller) {
      parts.forEach((part) => controller.enqueue(part));
      controller.close();
    },
  }),
});

afterEach(() => jest.useRealTimers());

it("reproduces a successful empty stop through the SDK UI stream", async () => {
  const primary = jest.fn().mockResolvedValue(response([finish("stop")]));
  const result = streamText({
    model: model(primary),
    prompt: "Say hello.",
    maxRetries: 0,
  });
  let final: UIMessage | undefined;
  for await (const message of readUIMessageStream({
    stream: result.toUIMessageStream(),
  }))
    final = message;

  expect(primary).toHaveBeenCalledTimes(1);
  expect(await result.finishReason).toBe("stop");
  expect(final).toBeUndefined();
  const hasCandidate = shouldRetryProviderStreamWithFallback(
    final?.parts ?? [],
    { finishReason: "stop", hasTerminalProviderStreamError: false },
  );
  expect(hasCandidate).toBe(true);
  const eligible = {
    hasCandidate,
    modelEligible: true,
    userCancelled: false,
    unrecoverableVision: false,
    alreadyRetried: false,
    streamAborted: false,
    loopRecovery: false,
  };
  expect(decideProviderRecovery(eligible).attempt).toBe(true);
  expect(
    decideProviderRecovery({ ...eligible, userCancelled: true }).attempt,
  ).toBe(false);
  expect(
    decideProviderRecovery({ ...eligible, alreadyRetried: true }).attempt,
  ).toBe(false);
  expect(
    decideProviderRecovery({ ...eligible, modelEligible: false }).attempt,
  ).toBe(false);
});

it("streams and retains a visible failure when an empty stop cannot recover", async () => {
  const primary = streamText({
    model: model(jest.fn().mockResolvedValue(response([finish("stop")]))),
    prompt: "Say hello.",
    maxRetries: 0,
  });
  let persisted: UIMessage[] = [];
  const stream = createUIMessageStream({
    execute: ({ writer }) => {
      writer.merge(
        primary.toUIMessageStream({
          generateMessageId: () => "assistant-empty",
          onFinish: ({ messages }) => {
            expect(isTerminalEmptyAssistantResponse([], "stop")).toBe(true);
            appendProviderEmptyResponseFailure(
              messages,
              "assistant-empty",
              writer,
            );
            persisted = messages;
          },
        }),
      );
    },
  });
  let final: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream })) final = message;

  expect(final?.parts).toContainEqual({
    type: "text",
    text: PROVIDER_EMPTY_RESPONSE_MESSAGE,
    state: "done",
  });
  expect(persisted[0].parts).toContainEqual({
    type: "text",
    text: PROVIDER_EMPTY_RESPONSE_MESSAGE,
    state: "done",
  });
  expect(
    JSON.parse(JSON.stringify(persisted))[0].parts.some(
      (part: { text?: string }) =>
        part.text === PROVIDER_EMPTY_RESPONSE_MESSAGE,
    ),
  ).toBe(true);
});

it("continues a tool-only stop from the completed result without replaying its action", async () => {
  const execute = jest.fn(async () => ({ saved: true }));
  const tools = { save: tool({ inputSchema: z.object({}), execute }) };
  const primaryModel = jest
    .fn()
    .mockResolvedValueOnce(
      response([
        {
          type: "tool-call",
          toolCallId: "saved-once",
          toolName: "save",
          input: "{}",
        },
        finish("tool-calls"),
      ]),
    )
    .mockResolvedValueOnce(response([finish("stop")]));
  const primary = streamText({
    model: model(primaryModel),
    messages: [{ role: "user", content: "Save, then tell me what happened." }],
    tools,
    stopWhen: stepCountIs(3),
    maxRetries: 0,
  });
  let toolOnly: UIMessage | undefined;
  for await (const message of readUIMessageStream({
    stream: primary.toUIMessageStream(),
  }))
    toolOnly = message;

  expect(execute).toHaveBeenCalledTimes(1);
  expect(await primary.finishReason).toBe("stop");
  expect(isTerminalEmptyAssistantResponse(toolOnly!.parts, "stop")).toBe(true);
  expect(
    shouldRetryProviderStreamWithFallback(toolOnly!.parts, {
      finishReason: "stop",
      hasTerminalProviderStreamError: false,
    }),
  ).toBe(false);
  const continuation = prepareProviderDisconnectContinuation([toolOnly!]);
  expect(continuation?.preservedCompletedToolCount).toBe(1);
  const messages = await convertToModelMessages(continuation!.messages, {
    tools,
  });
  const recovered = streamText({
    model: model(
      jest
        .fn()
        .mockResolvedValue(
          response([
            { type: "text-start", id: "answer" },
            { type: "text-delta", id: "answer", delta: "Saved once." },
            { type: "text-end", id: "answer" },
            finish("stop"),
          ]),
        ),
    ),
    messages,
    tools,
    maxRetries: 0,
  });
  let final: UIMessage | undefined;
  for await (const message of readUIMessageStream({
    stream: recovered.toUIMessageStream(),
  }))
    final = message;
  expect(final?.parts).toContainEqual({
    type: "text",
    text: "Saved once.",
    state: "done",
  });
  expect(execute).toHaveBeenCalledTimes(1);
});

it("continues on the fallback model when the provider refuses the next request after a completed tool", async () => {
  // Nov 29: Bedrock refused a Max run's next request over its tool schema.
  // The completed tool made the old fallback unsafe and a 400 is no
  // disconnect, so the run failed without trying the fallback model.
  const execute = jest.fn(async () => ({ saved: true }));
  const tools = { save: tool({ inputSchema: z.object({}), execute }) };
  const rejection = new APICallError({
    message:
      "[Amazon Bedrock] tools[8].parameters: 'maxLength' must not exceed 10000.",
    url: "https://us.openrouter.ai/api/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 400,
    isRetryable: false,
  });
  let failure: unknown;
  const primary = streamText({
    model: model(
      jest
        .fn()
        .mockResolvedValueOnce(
          response([
            {
              type: "tool-call",
              toolCallId: "saved-once",
              toolName: "save",
              input: "{}",
            },
            finish("tool-calls"),
          ]),
        )
        .mockRejectedValueOnce(rejection),
    ),
    messages: [{ role: "user", content: "Save, then tell me what happened." }],
    tools,
    stopWhen: stepCountIs(3),
    maxRetries: 0,
    onError: ({ error }) => {
      failure = error;
    },
  });
  let refused: UIMessage | undefined;
  for await (const message of readUIMessageStream({
    stream: primary.toUIMessageStream(),
    onError: () => {},
  }))
    refused = message;

  expect(execute).toHaveBeenCalledTimes(1);
  expect(failure).toBe(rejection);
  expect(isRetriableProviderStreamDisconnectError(failure)).toBe(false);
  expect(
    shouldRetryProviderStreamWithFallback(refused!.parts, {
      hasTerminalProviderStreamError: true,
    }),
  ).toBe(false);
  const request = {
    error: failure,
    failedModel: GROK_4_6_BEDROCK_MODEL_KEY,
    retryModel: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    messages: [refused!],
    cancelled: false,
    alreadyRetried: false,
    competingRecovery: false,
  };
  // The same route would be refused again; Stop, a spent retry or another
  // recovery keeps its existing outcome.
  for (const declined of [
    { retryModel: GROK_4_6_BEDROCK_MODEL_KEY },
    { cancelled: true },
    { alreadyRetried: true },
    { competingRecovery: true },
  ])
    expect(
      prepareProviderRequestRejectionContinuation({ ...request, ...declined }),
    ).toBeUndefined();
  const continuation = prepareProviderRequestRejectionContinuation(request);
  expect(continuation?.preservedCompletedToolCount).toBe(1);

  const fallback = jest
    .fn()
    .mockResolvedValue(
      response([
        { type: "text-start", id: "answer" },
        { type: "text-delta", id: "answer", delta: "Saved once." },
        { type: "text-end", id: "answer" },
        finish("stop"),
      ]),
    );
  const recovered = streamText({
    model: model(fallback),
    messages: await convertToModelMessages(continuation!.messages, { tools }),
    tools,
    maxRetries: 0,
  });
  let final: UIMessage | undefined;
  for await (const message of readUIMessageStream({
    stream: recovered.toUIMessageStream(),
  }))
    final = message;
  // The fallback receives the original call and its unchanged result.
  const fallbackPrompt = fallback.mock.calls[0][0].prompt as {
    content: unknown;
  }[];
  expect(fallbackPrompt.flatMap((message) => message.content)).toContainEqual(
    expect.objectContaining({
      type: "tool-result",
      toolCallId: "saved-once",
      output: { type: "json", value: { saved: true } },
    }),
  );
  expect(final?.parts).toContainEqual({
    type: "text",
    text: "Saved once.",
    state: "done",
  });
  expect(execute).toHaveBeenCalledTimes(1);
});

it("continues a rate-limited Ergo step on Grok without repeating completed tools", async () => {
  // Dec 2: Bedrock rate-limited Ergo after 15 completed steps. A 429 is no
  // disconnect, so the Max run failed without trying its Grok fallback.
  const execute = jest.fn(async () => ({ saved: true }));
  const tools = { save: tool({ inputSchema: z.object({}), execute }) };
  const rateLimit = new APICallError({
    message:
      "[Amazon Bedrock] amazon/ergo-1.0 is temporarily rate-limited upstream.",
    url: "https://us.openrouter.ai/api/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 429,
    isRetryable: true,
  });
  let failure: unknown;
  const primary = streamText({
    model: model(
      jest
        .fn()
        .mockResolvedValueOnce(
          response([
            {
              type: "tool-call",
              toolCallId: "saved-once",
              toolName: "save",
              input: "{}",
            },
            finish("tool-calls"),
          ]),
        )
        .mockRejectedValueOnce(rateLimit),
    ),
    messages: [{ role: "user", content: "Save, then tell me what happened." }],
    tools,
    stopWhen: stepCountIs(3),
    maxRetries: 0,
    onError: ({ error }) => {
      failure = error;
    },
  });
  let limited: UIMessage | undefined;
  for await (const message of readUIMessageStream({
    stream: primary.toUIMessageStream(),
    onError: () => {},
  }))
    limited = message;

  expect(isRetriableProviderStreamDisconnectError(failure)).toBe(false);
  const request = {
    error: failure,
    failedModel: MAX_ERGO_MODEL_KEY,
    retryModel: GROK_4_6_BEDROCK_MODEL_KEY,
    messages: [limited!],
    cancelled: false,
    alreadyRetried: false,
    competingRecovery: false,
  };
  const continuation = prepareProviderRequestRejectionContinuation(request);
  expect(continuation?.preservedCompletedToolCount).toBe(1);
  // Grok keeps its existing handling: a rate limit there is not continued.
  expect(
    prepareProviderRequestRejectionContinuation({
      ...request,
      failedModel: GROK_4_6_BEDROCK_MODEL_KEY,
      retryModel: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    }),
  ).toBeUndefined();
  expect(execute).toHaveBeenCalledTimes(1);
});

it("does not continue past a refused request while a tool awaits approval", () => {
  const rejection = Object.assign(new Error("Invalid tool schema"), {
    name: "AI_APICallError",
    statusCode: 400,
  });
  const messages: UIMessage[] = [
    {
      id: "assistant",
      role: "assistant",
      parts: [
        { type: "step-start" },
        {
          type: "tool-save",
          toolCallId: "awaiting",
          state: "approval-requested",
          input: {},
          approval: { id: "approval" },
        },
      ],
    } as UIMessage,
  ];
  const request = {
    error: rejection,
    failedModel: GROK_4_6_BEDROCK_MODEL_KEY,
    retryModel: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    cancelled: false,
    alreadyRetried: false,
    competingRecovery: false,
  };
  // The same refusal before any output is accepted.
  expect(
    prepareProviderRequestRejectionContinuation({ ...request, messages: [] }),
  ).toBeDefined();
  expect(
    prepareProviderRequestRejectionContinuation({ ...request, messages }),
  ).toBeUndefined();
});

it("shows an unknown tool outcome as failed before the saved empty-answer failure", async () => {
  const messages = [
    {
      id: "assistant-unknown",
      role: "assistant",
      parts: [
        {
          type: "tool-save",
          toolCallId: "unknown",
          state: "input-available",
          input: {},
        },
      ],
    },
  ] as UIMessage[];
  const stream = createUIMessageStream({
    execute: ({ writer }) => {
      writer.write({ type: "start", messageId: "assistant-unknown" });
      writer.write({
        type: "tool-input-available",
        toolCallId: "unknown",
        toolName: "save",
        input: {},
      });
      appendProviderEmptyResponseFailure(messages, "assistant-unknown", writer);
      writer.write({ type: "finish" });
    },
  });
  let final: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream })) final = message;
  expect(final?.parts).toContainEqual(
    expect.objectContaining({
      type: "tool-save",
      toolCallId: "unknown",
      state: "output-error",
      errorText: expect.stringContaining("outcome is unknown"),
    }),
  );
  expect(messages[0].parts).toContainEqual(
    expect.objectContaining({
      toolCallId: "unknown",
      state: "output-error",
    }),
  );
});

it.each([
  [false, false, true],
  [true, false, true],
  [false, true, true],
  [true, true, true],
  [true, false, false],
  [true, true, false],
])(
  "settles an unfinished retained tool before fallback (later step: %s, completed tail: %s, completed tool: %s)",
  async (laterStep, completedTail, hasCompletedTool) => {
    const execute = jest.fn();
    const tools = { save: tool({ inputSchema: z.object({}), execute }) };
    const unfinished = {
      type: "tool-save",
      toolCallId: "outcome-unknown",
      state: "input-available",
      input: {},
    };
    const completed = {
      type: "tool-save",
      toolCallId: "saved-once",
      state: "output-available",
      input: {},
      output: { saved: true },
    };
    const partial = {
      id: "partial",
      role: "assistant",
      parts: [
        { type: "step-start" },
        unfinished,
        ...(laterStep ? [{ type: "step-start" }] : []),
        ...(hasCompletedTool ? [completed] : []),
        ...(completedTail
          ? []
          : [{ type: "text", text: "incomplete", state: "streaming" }]),
      ],
    } as UIMessage;
    const continuation = prepareProviderDisconnectContinuation([partial]);
    const messages = await convertToModelMessages(
      [
        { id: "user", role: "user", parts: [{ type: "text", text: "Save" }] },
        ...continuation!.messages,
        {
          id: "continue",
          role: "user",
          parts: [{ type: "text", text: "Report" }],
        },
      ],
      { tools },
    );
    const fallback = jest
      .fn()
      .mockResolvedValue(
        response([
          { type: "text-start", id: "done" },
          { type: "text-delta", id: "done", delta: "One result is unknown." },
          { type: "text-end", id: "done" },
          finish("stop"),
        ]),
      );
    const errors: unknown[] = [];
    const recovered = streamText({
      model: model(fallback),
      messages,
      tools,
      maxRetries: 0,
      onError: ({ error }) => errors.push(error),
    });
    let final: UIMessage | undefined;
    for await (const message of readUIMessageStream({
      stream: recovered.toUIMessageStream(),
      onError: (error) => errors.push(error),
    }))
      final = message;
    expect(errors).toEqual([]);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(final?.parts).toContainEqual({
      type: "text",
      text: "One result is unknown.",
      state: "done",
    });
    expect(getProviderToolCallDiagnostics(messages)).toMatchObject({
      unmatched_tool_call_count: 0,
      unmatched_tool_result_count: 0,
    });
    expect(continuation?.preservedCompletedToolCount).toBe(
      hasCompletedTool ? 1 : 0,
    );
    expect(continuation?.preservedUnknownToolCount).toBe(1);
    if (hasCompletedTool)
      expect(continuation?.messages[0].parts).toContainEqual(completed);
    expect(continuation?.messages[0].parts).toContainEqual({
      ...unfinished,
      state: "output-error",
      errorText: expect.stringContaining("outcome is unknown"),
    });
    expect(unfinished.state).toBe("input-available");
  },
);

it.each([
  "504",
  "read_econnreset",
  "completed_tool_econnreset",
  "idle_timeout",
  "response_timeout",
])(
  "recovers %s after tool execution through real SDK/UI streams without executing the tool twice",
  async (failureMode) => {
    const watchdogFailure =
      failureMode === "idle_timeout" || failureMode === "response_timeout";
    if (watchdogFailure) jest.useFakeTimers();
    const execute = jest.fn(async () => ({ saved: true }));
    const tools = { save: tool({ inputSchema: z.object({}), execute }) };
    const upstreamError =
      failureMode === "read_econnreset" ||
      failureMode === "completed_tool_econnreset"
        ? new TypeError("fetch failed", {
            cause: new Error("read ECONNRESET"),
          })
        : { code: 504, message: "The operation was aborted" };
    const primary = jest
      .fn()
      .mockResolvedValueOnce(
        response([
          {
            type: "tool-call",
            toolCallId: "saved-once",
            toolName: "save",
            input: "{}",
          },
          finish("tool-calls"),
        ]),
      )
      .mockImplementationOnce(() =>
        failureMode === "completed_tool_econnreset"
          ? Promise.reject(upstreamError)
          : failureMode === "response_timeout"
            ? new Promise(() => {})
            : failureMode === "idle_timeout"
              ? {
                  stream: new ReadableStream({
                    start(output) {
                      output.enqueue({ type: "text-start", id: "partial" });
                      output.enqueue({
                        type: "text-delta",
                        id: "partial",
                        delta: "incomplete",
                      });
                    },
                  }),
                }
              : response([
                  { type: "text-start", id: "partial" },
                  { type: "text-delta", id: "partial", delta: "incomplete" },
                  { type: "error", error: upstreamError },
                ]),
      );
    let failure: unknown;
    const initial = streamText({
      model: withProviderStreamTimeout(model(primary), { timeoutMs: 1000 }),
      messages: [{ role: "user", content: "save and report" }],
      tools,
      stopWhen: stepCountIs(3),
      maxRetries: 0,
      onError: ({ error }) => {
        failure = error;
      },
    });
    let partial: UIMessage | undefined;
    const readInitial = (async () => {
      for await (const message of readUIMessageStream({
        stream: initial.toUIMessageStream(),
        onError: () => {},
      }))
        partial = message;
    })();
    if (watchdogFailure) await jest.advanceTimersByTimeAsync(1100);
    await readInitial;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(isRetriableProviderStreamDisconnectError(failure)).toBe(true);
    const continuation = prepareProviderDisconnectContinuation([partial!]);
    expect(isProviderResponseTimeout(failure)).toBe(
      failureMode === "response_timeout",
    );
    expect(continuation?.preservedCompletedToolCount).toBe(1);
    if (
      failureMode === "response_timeout" ||
      failureMode === "completed_tool_econnreset"
    ) {
      expect(continuation?.removedPartCount).toBe(0);
    }
    const decision = {
      userCancelled: false,
      unrecoverableVision: false,
      alreadyRetried: false,
      streamAborted: false,
      loopRecovery: false,
      hasCandidate: Boolean(continuation),
      modelEligible: Boolean(continuation),
    };
    expect(decideProviderRecovery(decision).attempt).toBe(true);
    expect(
      decideProviderRecovery({ ...decision, userCancelled: true }).reason,
    ).toBe("user_cancelled");
    expect(
      decideProviderRecovery({ ...decision, alreadyRetried: true }).reason,
    ).toBe("retry_budget_exhausted");
    const messages = await convertToModelMessages(continuation!.messages, {
      tools,
    });
    expect(getProviderToolCallDiagnostics(messages)).toMatchObject({
      unmatched_tool_call_count: 0,
      unmatched_tool_result_count: 0,
    });
    expect(JSON.stringify(messages)).not.toContain("incomplete");
    const fallback = jest
      .fn()
      .mockResolvedValue(
        response([
          { type: "text-start", id: "done" },
          { type: "text-delta", id: "done", delta: "Saved successfully." },
          { type: "text-end", id: "done" },
          finish("stop"),
        ]),
      );
    const recovered = streamText({
      model: model(fallback),
      messages,
      tools,
      maxRetries: 0,
    });
    let final: UIMessage | undefined;
    const parseErrors: unknown[] = [];
    for await (const message of readUIMessageStream({
      stream: recovered.toUIMessageStream(),
      onError: (e) => parseErrors.push(e),
    }))
      final = message;
    expect(parseErrors).toEqual([]);
    expect(final?.parts).toContainEqual({
      type: "text",
      text: "Saved successfully.",
      state: "done",
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(
      fallback.mock.calls[0][0].prompt.some(
        (message: { role: string }) => message.role === "tool",
      ),
    ).toBe(true);
  },
);

it("recognizes HTTP rejection delivered asynchronously before any content, with cancellation and retry limits intact", async () => {
  let failure: unknown;
  const rejected = streamText({
    model: model(
      jest
        .fn()
        .mockRejectedValue(
          Object.assign(new Error("Invalid request"), { statusCode: 400 }),
        ),
    ),
    prompt: "test",
    maxRetries: 0,
    onError: ({ error }) => {
      failure = error;
    },
  });
  let last: UIMessage | undefined;
  for await (const message of readUIMessageStream({
    stream: rejected.toUIMessageStream(),
    onError: () => {},
  }))
    last = message;
  expect(failure).toBeDefined();
  const hasCandidate = shouldRetryProviderStreamWithFallback(
    last?.parts ?? [],
    { hasTerminalProviderStreamError: true },
  );
  expect(hasCandidate).toBe(true);
  const eligible = {
    hasCandidate,
    modelEligible: true,
    userCancelled: false,
    unrecoverableVision: false,
    alreadyRetried: false,
    streamAborted: false,
    loopRecovery: false,
  };
  expect(decideProviderRecovery(eligible).attempt).toBe(true);
  expect(
    decideProviderRecovery({ ...eligible, userCancelled: true }).attempt,
  ).toBe(false);
  expect(
    decideProviderRecovery({ ...eligible, alreadyRetried: true }).attempt,
  ).toBe(false);
});

it("keeps safety-read ownership through real SDK prepareStep error delivery", async () => {
  const failure = Object.freeze(
    Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), {
        code: "ECONNRESET",
      }),
    }),
  );
  const call = jest.fn();
  const observed = jest.fn();
  const prepare = jest.fn(async () => rethrowBrowserHandoffReadError(failure));
  const result = streamText({
    model: model(call),
    prompt: "fixture",
    prepareStep: prepare,
    onError: ({ error }) => {
      observed(error);
    },
  });
  await result.consumeStream();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(call).not.toHaveBeenCalled();
  expect(observed).toHaveBeenCalledWith(failure);
  const terminal = wrapProviderTerminalError(observed.mock.calls[0][0], {
    model: "previous/model",
  });
  expect(terminal).toMatchObject({
    origin: "browser_handoff_read",
    category: "stream_terminated",
    provider: "unknown",
    model: "unknown",
    cause: failure,
  });
  // The category stays stream_terminated (above), but a trusted local read is
  // never a retriable provider disconnect, directly or via its terminal wrapper.
  expect(isRetriableProviderStreamDisconnectError(failure)).toBe(false);
  expect(isRetriableProviderStreamDisconnectError(terminal)).toBe(false);
  expect(isTrustedBrowserHandoffReadFailure(observed.mock.calls[0][0])).toBe(
    true,
  );
  expect(isTrustedBrowserHandoffReadFailure(terminal)).toBe(true);
});
