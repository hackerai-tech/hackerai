/**
 * @jest-environment node
 */
import type { reviewAgentToolAction as ReviewAgentToolAction } from "@/lib/chat/agent-auto-review";

const providerFetch = jest.fn<
  Promise<Response>,
  [url: unknown, init: RequestInit]
>();
const originalFetch = globalThis.fetch;
const originalApiKey = process.env.OPENROUTER_API_KEY;
let reviewAgentToolAction: typeof ReviewAgentToolAction;

beforeAll(async () => {
  process.env.OPENROUTER_API_KEY = "test-key";
  // The provider client keeps the fetch it finds when its module loads.
  globalThis.fetch = providerFetch as unknown as typeof fetch;
  ({ reviewAgentToolAction } = await import("@/lib/chat/agent-auto-review"));
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  if (originalApiKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = originalApiKey;
});

beforeEach(() => {
  providerFetch.mockReset();
});

const review = (signal?: AbortSignal) =>
  reviewAgentToolAction({
    request: {
      toolCallId: "tool-1",
      toolName: "run_terminal_cmd",
      operation: "terminal_execute",
      target: "git status --short",
      autoReviewContext: {
        type: "terminal_command",
        command: "git status --short",
      },
    },
    authorizationContext: {
      text: "Show me the uncommitted changes.",
      complete: true,
    },
    signal,
  });

const completion = (content: string, finishReason = "stop") =>
  Response.json({
    id: "gen-1",
    model: "z-ai/glm-5.3-flash",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: 900,
      completion_tokens: 60,
      total_tokens: 960,
      cost: 0.0004,
    },
  });

// Holds every field either request needs, so both can share one answer.
const verdict = JSON.stringify({
  approvalWithheld: "no",
  verdict: "approve",
  riskCategory: "routine",
  rationale: "The read-only command matches the request.",
});

const reasoningRejection = () =>
  Response.json(
    {
      error: {
        code: 400,
        message: "Private provider text: reasoning is mandatory.",
      },
    },
    { status: 400 },
  );

describe("Agent Auto review provider request", () => {
  it("gets a verdict from a provider that requires reasoning", async () => {
    providerFetch.mockImplementation(async (_url, init) => {
      const { reasoning } = JSON.parse(String(init.body));
      return reasoning?.enabled === false || reasoning?.effort === "none"
        ? reasoningRejection()
        : completion(verdict);
    });

    await expect(review()).resolves.toMatchObject({
      verdict: "approve",
      source: "model",
      modelCostDollars: 0.0008,
    });
    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  it("checks approval on another model that cannot fall back to the reviewer's", async () => {
    providerFetch.mockImplementation(async () => completion(verdict));

    await review();

    const bodies = providerFetch.mock.calls.map(([, init]) =>
      JSON.parse(String(init.body)),
    );
    const isReview = (body: { response_format: unknown }) =>
      JSON.stringify(body.response_format).includes("riskCategory");
    const check = bodies.find((body) => !isReview(body));
    expect(bodies.find(isReview).model).toBe("z-ai/glm-5.3-flash");
    // Every model named here can answer the check, so each needs its own
    // wrong-approval measurement before it is added.
    expect([check.model, ...check.models]).toEqual([
      "deepseek/deepseek-v4.1-flash-1214",
      "deepseek/deepseek-v4.1-flash-1017",
    ]);
    for (const body of bodies) {
      expect(body.provider).toEqual({ zdr: true });
    }
  });

  it("asks the user and keeps only the HTTP status of a rejection", async () => {
    providerFetch.mockResolvedValue(reasoningRejection());

    const decision = await review();

    expect(decision).toMatchObject({
      verdict: "ask_user",
      source: "failure",
      failureClass: "provider_error",
      providerStatusCode: 400,
    });
    expect(JSON.stringify(decision)).not.toContain("Private provider text");
  });

  it.each([
    ["cut off inside the verdict", verdict.slice(0, 60), "length"],
    ["cut off while reasoning", "", "length"],
    ["a whole verdict that was still cut off", verdict, "length"],
    ["a whole verdict that was filtered", verdict, "content_filter"],
    ["empty", "", "stop"],
    ["not a verdict", "Approved, go ahead.", "stop"],
  ])(
    "asks the user when either answer is %s",
    async (_name, content, finish) => {
      for (const brokenCall of [0, 1]) {
        providerFetch.mockReset();
        for (const call of [0, 1]) {
          providerFetch.mockImplementationOnce(async () =>
            call === brokenCall
              ? completion(content, finish)
              : completion(verdict),
          );
        }

        const decision = await review();

        expect(providerFetch).toHaveBeenCalledTimes(2);
        expect(decision).toMatchObject({
          verdict: "ask_user",
          source: "failure",
        });
        expect(decision.providerStatusCode).toBeUndefined();
      }
    },
  );

  it("cancels the provider request when the run stops", async () => {
    const stop = new AbortController();
    providerFetch.mockImplementation(
      (_url, init) =>
        new Promise((_, reject) => {
          init.signal!.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
          stop.abort();
        }),
    );

    await expect(review(stop.signal)).resolves.toMatchObject({
      verdict: "ask_user",
      source: "failure",
    });
    for (const [, init] of providerFetch.mock.calls) {
      expect(init.signal?.aborted).toBe(true);
    }
  });
});
