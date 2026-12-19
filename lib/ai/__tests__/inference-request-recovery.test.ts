/**
 * @jest-environment node
 */
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, generateText, type LanguageModelMiddleware } from "ai";
import {
  classifyInferenceRejection,
  getSafeProviderErrorCode,
  parseRetryAfterMs,
  withInferenceRequestRecovery,
  type InferenceAttemptDiagnostic,
} from "../inference-request-recovery";
import {
  INFERENCE_CYBER_FALLBACK_MODEL_ID,
  INFERENCE_CYBER_MODEL_ID,
  INFERENCE_CYBER_MODEL_KEY,
  isInferenceCyberModel,
} from "../inference";
import { myProvider } from "../providers";

type Model = Parameters<
  NonNullable<LanguageModelMiddleware["wrapStream"]>
>[0]["model"];
type Part =
  Awaited<ReturnType<Model["doStream"]>>["stream"] extends ReadableStream<
    infer P
  >
    ? P
    : never;

const PROMPT = "Synthetic benign prompt: summarize this changelog.";
const PROVIDER_TEXT = "Synthetic provider detail that must stay out of logs";
const REQUEST_ID = "req_synthetic_0001";
const PRIMARY = "primary-revision";
const FALLBACK = "fallback-revision";
const prompt = [
  { role: "user" as const, content: [{ type: "text" as const, text: PROMPT }] },
];

const rejection = (
  status: number,
  code: string,
  headers: Record<string, string> = {},
) =>
  new Response(
    JSON.stringify({
      error: { message: PROVIDER_TEXT, type: "invalid_request_error", code },
    }),
    {
      status,
      headers: {
        "content-type": "application/json",
        "x-request-id": REQUEST_ID,
        ...headers,
      },
    },
  );
const capacity = (headers?: Record<string, string>) =>
  rejection(429, "capacity_exceeded", headers);
const sse = (...chunks: object[]) =>
  new Response(
    [
      ...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`),
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
const streamed = (text: string, model = FALLBACK) =>
  sse(
    {
      id: "r",
      model,
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    },
    {
      id: "r",
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
  );
const completion = (text: string, model = FALLBACK) =>
  new Response(
    JSON.stringify({
      id: "r",
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: "stop",
        },
      ],
    }),
    { headers: { "content-type": "application/json" } },
  );
const networkFailure = () => {
  throw Object.assign(new TypeError("fetch failed"), {
    cause: new Error("connect ECONNREFUSED"),
  });
};

function setup(
  respond: (call: number, init?: RequestInit) => Response | Promise<Response>,
  observe?: (diagnostic: InferenceAttemptDiagnostic) => void,
) {
  const diagnostics: InferenceAttemptDiagnostic[] = [];
  const fetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
    respond(fetch.mock.calls.length, init),
  );
  const provider = createOpenAICompatible({
    name: "inference",
    baseURL: "https://inference.test/v1",
    apiKey: "synthetic-test-key",
    fetch,
  });
  const model = withInferenceRequestRecovery(
    provider(PRIMARY),
    provider(FALLBACK),
    {
      random: () => 0.5,
      observe: observe ?? ((diagnostic) => diagnostics.push(diagnostic)),
    },
  );
  /** The model each provider request asked for, in order. */
  const requested = () =>
    fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).model);
  return { fetch, diagnostics, model, requested };
}

const responseModel = (parts: Part[]) =>
  parts.flatMap((part) =>
    part.type === "response-metadata" ? [part.modelId] : [],
  )[0];

const rejected = (pending: PromiseLike<unknown>) =>
  Promise.resolve(pending).then(
    () => {
      throw new Error("Expected the provider call to reject");
    },
    (error: unknown) => error,
  );

async function readText(stream: ReadableStream<Part>) {
  const parts: Part[] = [];
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return {
    parts,
    text: parts
      .map((part) => (part.type === "text-delta" ? part.delta : ""))
      .join(""),
  };
}

const base = {
  event: "inference_request_attempt",
  diagnostic_version: 1,
} as const;

beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
    now: new Date("2026-11-19T00:00:00Z"),
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it("serves a healthy request from the requested revision only", async () => {
  const s = setup(() => streamed("Primary", PRIMARY));
  const { parts, text } = await readText(
    (await s.model.doStream({ prompt })).stream,
  );
  expect(text).toBe("Primary");
  expect(responseModel(parts)).toBe(PRIMARY);
  expect(s.requested()).toEqual([PRIMARY]);
  expect(s.diagnostics).toEqual([]);
});

it("recovers one capacity rejection on the fallback revision after jitter", async () => {
  const s = setup((call) => (call === 1 ? capacity() : streamed("Recovered")));
  const pending = s.model.doStream({ prompt });
  await jest.advanceTimersByTimeAsync(1499);
  expect(s.fetch).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  const { parts, text } = await readText((await pending).stream);
  expect(text).toBe("Recovered");
  // The model that actually served the request is reported, not the wrapper's.
  expect(responseModel(parts)).toBe(FALLBACK);
  expect(s.requested()).toEqual([PRIMARY, FALLBACK]);
  expect(s.diagnostics).toEqual([
    {
      ...base,
      operation: "stream",
      attempt: 1,
      outcome: "rejected",
      retry: "scheduled",
      retry_delay_ms: 1500,
      status_code: 429,
      error_code: "capacity_exceeded",
      provider_request_id: REQUEST_ID,
    },
    {
      ...base,
      operation: "stream",
      attempt: 2,
      outcome: "accepted",
      retry_delay_ms: 1500,
    },
  ]);
  const logged = JSON.stringify(s.diagnostics);
  for (const secret of [PROMPT, PROVIDER_TEXT, "synthetic-test-key"])
    expect(logged).not.toContain(secret);
});

it("stops after the fallback revision and keeps SDK retries from repeating exhausted capacity", async () => {
  const s = setup(() => capacity());
  // Summary generation's doGenerate path, with the SDK's default maxRetries.
  const outcome = rejected(generateText({ model: s.model, prompt: PROMPT }));
  await jest.advanceTimersByTimeAsync(60_000);
  const error = await outcome;
  expect(APICallError.isInstance(error)).toBe(true);
  expect(error).toMatchObject({
    statusCode: 429,
    isRetryable: false,
    message: "capacity_exceeded",
  });
  // Compaction telemetry still classifies the rewrapped error exactly.
  expect(getSafeProviderErrorCode(error)).toBe("capacity_exceeded");
  expect(JSON.stringify(error)).not.toContain(PROVIDER_TEXT);
  expect(s.requested()).toEqual([PRIMARY, FALLBACK]);
  expect(
    s.diagnostics.map((d) => [d.operation, d.attempt, d.outcome, d.retry]),
  ).toEqual([
    ["generate", 1, "rejected", "scheduled"],
    ["generate", 2, "rejected", "exhausted"],
  ]);
});

it.each([
  ["HTTP 500", () => rejection(500, "internal_error")],
  ["HTTP 503", () => rejection(503, "service_unavailable")],
  ["an unknown model", () => rejection(404, "model_not_found")],
  ["a network failure", networkFailure],
])(
  "recovers generation from %s on the fallback revision",
  async (_label, fail) => {
    const s = setup((call) => (call === 1 ? fail() : completion("Recovered")));
    const outcome = generateText({ model: s.model, prompt: PROMPT });
    await jest.advanceTimersByTimeAsync(1500);
    const result = await outcome;
    expect(result.text).toBe("Recovered");
    expect(result.response.modelId).toBe(FALLBACK);
    expect(s.requested()).toEqual([PRIMARY, FALLBACK]);
    expect(s.diagnostics.map((d) => [d.attempt, d.outcome])).toEqual([
      [1, "rejected"],
      [2, "accepted"],
    ]);
  },
);

it.each([
  [
    "a 5xx",
    () => rejection(503, "service_unavailable"),
    { statusCode: 503, message: "provider_unavailable", isRetryable: false },
  ],
  [
    "a network failure",
    networkFailure,
    { message: "provider_unavailable", isRetryable: false },
  ],
  [
    "a rate-limited fallback",
    () => rejection(429, "rate_limit_exceeded"),
    { statusCode: 429, isRetryable: false },
  ],
  // Non-retryable validation errors pass through unchanged.
  [
    "an unrelated rejection",
    () => rejection(400, "invalid_request_error"),
    { statusCode: 400, message: PROVIDER_TEXT, isRetryable: false },
  ],
])(
  "hands exhaustion by %s to the caller without nested SDK retries",
  async (_label, failFallback, expected) => {
    const s = setup((call) =>
      call === 1 ? rejection(502, "bad_gateway") : failFallback(),
    );
    const outcome = rejected(generateText({ model: s.model, prompt: PROMPT }));
    await jest.advanceTimersByTimeAsync(60_000);
    const error = await outcome;
    expect(APICallError.isInstance(error)).toBe(true);
    expect(error).toMatchObject(expected);
    expect(s.requested()).toEqual([PRIMARY, FALLBACK]);
    expect(s.diagnostics.at(-1)).toMatchObject({
      attempt: 2,
      retry: "exhausted",
    });
  },
);

it.each([
  ["2", 2000],
  ["Thu, 19 Nov 2026 00:00:02 GMT", 2000],
  // Retry-After is a minimum; jitter still spreads immediate retries.
  ["0", 1500],
])("honors Retry-After %s within the ceiling", async (retryAfter, delay) => {
  const s = setup((call) =>
    call === 1 ? capacity({ "retry-after": retryAfter }) : streamed("ok"),
  );
  const pending = s.model.doStream({ prompt });
  await jest.advanceTimersByTimeAsync(delay - 1);
  expect(s.fetch).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  await pending;
  expect(s.fetch).toHaveBeenCalledTimes(2);
  expect(s.diagnostics[0]).toMatchObject({ retry_delay_ms: delay });
});

it.each(["3", "Thu, 19 Nov 2026 00:00:10 GMT"])(
  "proceeds to the caller's fallback without waiting when Retry-After %s exceeds 2s",
  async (retryAfter) => {
    const s = setup(() => capacity({ "retry-after": retryAfter }));
    const error = await rejected(s.model.doStream({ prompt }));
    expect(error).toMatchObject({ statusCode: 429, isRetryable: false });
    expect(s.fetch).toHaveBeenCalledTimes(1);
    expect(s.diagnostics).toEqual([
      expect.objectContaining({
        attempt: 1,
        retry: "retry_after_exceeds_ceiling",
      }),
    ]);
    expect(jest.getTimerCount()).toBe(0);
  },
);

it("stops waiting without a retry when the upstream request is canceled", async () => {
  const controller = new AbortController();
  const s = setup(() => capacity());
  const outcome = rejected(
    s.model.doStream({ prompt, abortSignal: controller.signal }),
  );
  await jest.advanceTimersByTimeAsync(500);
  controller.abort();
  expect(await outcome).toMatchObject({ name: "AbortError" });
  await jest.advanceTimersByTimeAsync(5000);
  expect(s.requested()).toEqual([PRIMARY]);
  expect(s.diagnostics.at(-1)).toMatchObject({
    attempt: 2,
    outcome: "cancelled",
  });
});

it("propagates cancellation of the fallback request without converting it", async () => {
  const controller = new AbortController();
  const s = setup((call, init) =>
    call === 1
      ? rejection(503, "service_unavailable")
      : new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(init?.signal?.reason),
          ),
        ),
  );
  const outcome = rejected(
    generateText({
      model: s.model,
      prompt: PROMPT,
      abortSignal: controller.signal,
    }),
  );
  await jest.advanceTimersByTimeAsync(1500);
  expect(s.requested()).toEqual([PRIMARY, FALLBACK]);
  controller.abort();
  expect(await outcome).toMatchObject({ name: "AbortError" });
  await jest.advanceTimersByTimeAsync(60_000);
  expect(s.fetch).toHaveBeenCalledTimes(2);
  expect(s.diagnostics.map((d) => [d.attempt, d.outcome])).toEqual([
    [1, "rejected"],
  ]);
});

it.each([
  [429, "rate_limit_exceeded", true],
  [400, "invalid_request_error", false],
])(
  "keeps existing policy for unrelated HTTP %i %s",
  async (status, code, isRetryable) => {
    const s = setup(() => rejection(status, code));
    const error = await rejected(s.model.doStream({ prompt }));
    expect(s.requested()).toEqual([PRIMARY]);
    // The SDK's own error, so its default retry policy is unchanged.
    expect(error).toMatchObject({
      statusCode: status,
      isRetryable,
      message: PROVIDER_TEXT,
    });
    expect(s.diagnostics).toEqual([
      expect.objectContaining({ retry: "not_retryable", status_code: status }),
    ]);
  },
);

it("reports sent request bytes, never content, for an exact context-length rejection", async () => {
  const inferenceId = "6e06c563-b393-4395-a40c-6b4b73ddb576";
  const s = setup(() =>
    rejection(400, "context_length_exceeded", {
      "x-inference-id": inferenceId,
    }),
  );
  const error = await rejected(s.model.doStream({ prompt }));
  expect(s.fetch).toHaveBeenCalledTimes(1);
  expect(classifyInferenceRejection(error)).toBe("context_length_exceeded");
  const sentBytes = new TextEncoder().encode(
    String(s.fetch.mock.calls[0][1]?.body),
  ).byteLength;
  expect(s.diagnostics).toEqual([
    {
      ...base,
      operation: "stream",
      attempt: 1,
      outcome: "rejected",
      retry: "not_retryable",
      status_code: 400,
      error_code: "context_length_exceeded",
      provider_request_id: inferenceId,
      request_body_bytes: sentBytes,
    },
  ]);
  expect(JSON.stringify(s.diagnostics)).not.toContain(PROMPT);
  const terminalError = JSON.stringify(error);
  expect(terminalError).not.toContain(PROVIDER_TEXT);
  expect(terminalError).not.toContain(PROMPT);
});

it("never retries a capacity error delivered inside a started stream", async () => {
  const s = setup(() =>
    sse({ error: { message: PROVIDER_TEXT, code: "capacity_exceeded" } }),
  );
  const { parts } = await readText((await s.model.doStream({ prompt })).stream);
  expect(parts).toContainEqual(expect.objectContaining({ type: "error" }));
  expect(s.fetch).toHaveBeenCalledTimes(1);
  expect(s.diagnostics).toEqual([]);
});

it("keeps recovering when the diagnostics sink fails", async () => {
  const s = setup(
    (call) => (call === 1 ? capacity() : streamed("ok")),
    () => {
      throw new Error("sink unavailable");
    },
  );
  const pending = s.model.doStream({ prompt });
  await jest.advanceTimersByTimeAsync(1500);
  expect((await readText((await pending).stream)).text).toBe("ok");
});

it.each([
  ["1.5", 1500],
  ["soon", undefined],
  ["-1", undefined],
])("parses Retry-After %s", (value, expected) => {
  expect(parseRetryAfterMs(value, Date.now())).toBe(expected);
});

it("recognizes both Cyber revisions under the logical key", () => {
  expect(INFERENCE_CYBER_MODEL_ID).toBe("deepseek-v4.1-flash-1214-cyber");
  expect(INFERENCE_CYBER_FALLBACK_MODEL_ID).toBe(
    "deepseek-v4.1-flash-1017-cyber",
  );
  for (const id of [
    INFERENCE_CYBER_MODEL_KEY,
    INFERENCE_CYBER_MODEL_ID,
    INFERENCE_CYBER_FALLBACK_MODEL_ID,
  ])
    expect(isInferenceCyberModel(id)).toBe(true);
  expect(isInferenceCyberModel("deepseek-v4.1-flash-cyber")).toBe(false);
});

it("installs 1214-first recovery on 1017 for the registered model with content-free logs", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
  const fetch = jest
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      fetch.mock.calls.length === 1
        ? capacity()
        : streamed("Registered", INFERENCE_CYBER_FALLBACK_MODEL_ID),
    );
  const model = myProvider.languageModel(INFERENCE_CYBER_MODEL_KEY) as Model;
  expect(model.modelId).toBe("deepseek-v4.1-flash-1214-cyber");
  const pending = model.doStream({ prompt });
  await jest.advanceTimersByTimeAsync(2000);
  const { parts, text } = await readText((await pending).stream);
  expect(text).toBe("Registered");
  expect(responseModel(parts)).toBe("deepseek-v4.1-flash-1017-cyber");
  expect(
    fetch.mock.calls.map(([url, init]) => [
      String(url),
      JSON.parse(String(init?.body)).model,
    ]),
  ).toEqual([
    [
      "https://api.inference.net/v1/chat/completions",
      "deepseek-v4.1-flash-1214-cyber",
    ],
    [
      "https://api.inference.net/v1/chat/completions",
      "deepseek-v4.1-flash-1017-cyber",
    ],
  ]);
  const [line] = warn.mock.calls[0] as [string];
  expect(JSON.parse(line)).toMatchObject({
    event: "inference_request_attempt",
    error_code: "capacity_exceeded",
  });
  expect(line).not.toContain(PROVIDER_TEXT);
});
