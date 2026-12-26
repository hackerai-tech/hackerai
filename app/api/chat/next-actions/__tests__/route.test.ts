import { after, type NextRequest } from "next/server";
import { getFunctionName } from "convex/server";
import { POST, DELETE } from "../route";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getConvexClient } from "@/lib/db/convex-client";
import { generateNextActions } from "@/lib/chat/next-actions/generate";
import { getPostHogFlagWithoutExposure } from "@/lib/posthog/flag-assignment";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import { ChatSDKError } from "@/lib/errors";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { enforceRegionalSubscriptionFirst } from "@/lib/experiments/regional-subscription-first.server";
import PostHogClient from "@/app/posthog";
const capture = jest.fn();
const shutdown = jest.fn();
jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: jest.fn(() => ({ capture, shutdown })),
}));
jest.mock("@/lib/auth/get-user-id", () => ({ getUserIDAndPro: jest.fn() }));
jest.mock("@/lib/db/convex-client", () => ({ getConvexClient: jest.fn() }));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(),
}));
jest.mock("@/lib/rate-limit/redis", () => ({ createRedisClient: jest.fn() }));
jest.mock("@/lib/posthog/flag-assignment", () => ({
  getPostHogFlagWithoutExposure: jest.fn(),
}));
jest.mock("@/lib/chat/next-actions/generate", () => ({
  generateNextActions: jest.fn(),
}));
jest.mock("@/lib/experiments/regional-subscription-first.server", () => ({
  enforceRegionalSubscriptionFirst: jest.fn(),
  subscriptionFirstCountryFromRequest: () => undefined,
}));
const query = jest.fn();
const mutation = jest.fn();
let saved: unknown = null;
let predictionsEnabled = true;
let achievedElapsedMs: number | undefined;
const reserve = jest.fn();
const chatId = "11111111-1111-4111-8111-111111111111";
let chat: Record<string, unknown>;
jest.mock("next/server", () => ({
  after: jest.fn(),
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      headers: new Headers(init?.headers),
      json: async () => body,
    }),
  },
}));
const request = (body = { chatId, messageId: "answer" }) =>
  ({
    signal: new AbortController().signal,
    headers: new Headers({
      "x-vercel-id": "iad1::qa123-1794060000000-abcdef123456",
    }),
    text: async () => JSON.stringify(body),
  }) as NextRequest;

// The route remembers an enabled flag for a minute, across tests too. Start each
// test an hour after the last one so that it asks again.
let testStart = Date.now();
beforeEach(() => {
  jest.useFakeTimers({ now: (testStart += 3_600_000) });
  jest.clearAllMocks();
  shutdown.mockResolvedValue(undefined);
  saved = null;
  predictionsEnabled = true;
  achievedElapsedMs = undefined;
  mutation.mockImplementation(async (_name, args) => args.batch ?? true);
  chat = {
    id: chatId,
    user_id: "owner",
    finish_reason: "stop",
    last_run_finished_at: Date.now(),
    default_model_slug: "ask",
  };
  jest.mocked(getUserIDAndPro).mockResolvedValue({
    userId: "owner",
    subscription: "pro",
    emailVerified: true,
    analyticsAccountCohort: "non_internal",
  });
  jest.mocked(getPostHogFlagWithoutExposure).mockResolvedValue(true);
  jest.mocked(getConvexClient).mockReturnValue({ query, mutation } as never);
  query.mockImplementation(async (_name, args) => {
    const fn = getFunctionName(_name);
    if (fn === "messages:getNextActionsContextForBackend") {
      if (!predictionsEnabled) {
        return {
          preferenceEnabled: false,
          chat: null,
          latestMessage: null,
          hasLatestSourceContext: false,
          saved: null,
          sources: [],
        };
      }
      if (
        !chat ||
        chat.user_id !== args.userId ||
        chat.deletion_started_at !== undefined
      ) {
        return {
          preferenceEnabled: true,
          chat: null,
          latestMessage: null,
          hasLatestSourceContext: false,
          saved: null,
          sources: [],
        };
      }
      const chatSummary = {
        ...(chat.finish_reason !== undefined
          ? { finish_reason: chat.finish_reason }
          : {}),
        ...(chat.last_run_finished_at !== undefined
          ? { last_run_finished_at: chat.last_run_finished_at }
          : {}),
        ...(chat.active_stream_id !== undefined
          ? { active_stream_id: chat.active_stream_id }
          : {}),
        ...(chat.active_trigger_run_id !== undefined
          ? { active_trigger_run_id: chat.active_trigger_run_id }
          : {}),
        ...(chat.active_agent_approval_pending !== undefined
          ? {
              active_agent_approval_pending: chat.active_agent_approval_pending,
            }
          : {}),
        has_active_agent_user_wait: chat.active_agent_user_wait !== undefined,
        ...(chat.canceled_at !== undefined
          ? { canceled_at: chat.canceled_at }
          : {}),
        ...(chat.default_model_slug !== undefined
          ? { default_model_slug: chat.default_model_slug }
          : {}),
      };
      const goalAchieved =
        args.messageId === "answer" && typeof achievedElapsedMs === "number";
      const includeSources =
        args.includeSources !== false && !args.restoreOnly && !saved;
      return {
        preferenceEnabled: true,
        chat: chatSummary,
        latestMessage: {
          id: "answer",
          role: "assistant",
          goalAchieved,
        },
        hasLatestSourceContext: true,
        saved: args.includeSaved ? saved : null,
        sources: includeSources
          ? [
              {
                id: "user",
                role: "user",
                text: "Explain this synthetic finding.",
              },
              {
                id: "answer",
                role: "assistant",
                text: "Synthetic finding lacks impact evidence.",
              },
            ]
          : [],
      };
    }
    if (fn === "messages:isLatestAssistantGoalAchievedForBackend") {
      const chatMatches =
        !!chat &&
        chat.user_id === args.userId &&
        chat.deletion_started_at === undefined &&
        chat.canceled_at === undefined &&
        !chat.active_stream_id &&
        !chat.active_trigger_run_id &&
        chat.finish_reason === "stop" &&
        chat.last_run_finished_at === args.expectedLastRunFinishedAt;
      return {
        chatMatches,
        latestMessageId: chatMatches ? "answer" : null,
        latestMessageRole: chatMatches ? "assistant" : null,
        goalAchieved:
          chatMatches &&
          args.messageId === "answer" &&
          typeof achievedElapsedMs === "number",
      };
    }
    if (fn === "nextActions:getForBackend") {
      return saved;
    }
    throw new Error(`Unexpected Convex query in test: ${fn}`);
  });
  jest.mocked(createRedisClient).mockReturnValue({ eval: reserve } as never);
  reserve.mockResolvedValue(1);
  jest.mocked(generateNextActions).mockResolvedValue({
    suggestions: ["Explain the missing impact evidence."],
    inputTokens: 100,
    outputTokens: 30,
    modelId: "deepseek/deepseek-v4.1-flash-1017",
    reasoningTokens: 0,
    cost: 0.0001,
    knownCost: 0.0001,
    providerCalls: 2,
    pricedProviderCalls: 2,
    unknownProviderCalls: 0,
    modelIds: ["deepseek/deepseek-v4.1-flash-1017"],
    unavailable: false,
    reason: "generated",
  });
});

afterEach(() => jest.useRealTimers());

test("generates from owned bounded persisted context and emits no content in analytics", async () => {
  const result = await POST(request());
  expect((await result.json()).suggestions).toEqual([
    "Explain the missing impact evidence.",
  ]);
  expect(query.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual([
    "messages:getNextActionsContextForBackend",
    "nextActions:getForBackend",
    "messages:isLatestAssistantGoalAchievedForBackend",
  ]);
  expect(query.mock.calls[0][1]).toMatchObject({
    restoreOnly: false,
    includeSaved: true,
    includeSources: true,
  });
  expect(generateNextActions).toHaveBeenCalledWith(
    expect.arrayContaining([expect.objectContaining({ id: "answer" })]),
    expect.any(AbortSignal),
  );
  expect(JSON.stringify(capture.mock.calls)).not.toMatch(
    /Synthetic finding|missing impact evidence/,
  );
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(enforceRegionalSubscriptionFirst).toHaveBeenCalledWith(
    expect.objectContaining({ surface: "ask", captureExposure: false }),
  );
});

test.each([
  "wrong owner",
  "active",
  "waiting for reply",
  "canceled",
  "error",
  "old",
  "flag off",
  "duplicate",
  "gate error",
  "stale message",
])("does not generate for %s", async (condition) => {
  if (condition === "wrong owner") chat.user_id = "someone-else";
  if (condition === "active") chat.active_trigger_run_id = "run";
  if (condition === "waiting for reply")
    chat.active_agent_user_wait = { runId: "run", toolCallId: "wait" };
  if (condition === "canceled") chat.canceled_at = Date.now();
  if (condition === "error") chat.finish_reason = "error";
  if (condition === "old") chat.last_run_finished_at = Date.now() - 3600_000;
  if (condition === "flag off")
    jest.mocked(getPostHogFlagWithoutExposure).mockResolvedValue(false);
  if (condition === "duplicate") reserve.mockResolvedValue(0);
  if (condition === "gate error")
    jest
      .mocked(assertUserCanMakeCostIncurringRequest)
      .mockRejectedValueOnce(new Error("blocked"));
  const result = await POST(
    request({
      chatId,
      messageId: condition === "stale message" ? "old-answer" : "answer",
    }),
  );
  const expectedStatus: Record<string, number> = {
    "wrong owner": 404,
    active: 409,
    "waiting for reply": 409,
    canceled: 409,
    error: 409,
    "stale message": 409,
  };
  if (expectedStatus[condition])
    expect(result.status).toBe(expectedStatus[condition]);
  const reasons: Record<string, string> = {
    "wrong owner": "chat_unavailable",
    active: "source_active",
    "waiting for reply": "source_waiting",
    canceled: "source_canceled",
    error: "source_not_successful",
    old: "source_expired",
    "flag off": "not_offered",
    duplicate: "generation_reserved_or_budgeted",
    "gate error": "server_error",
    "stale message": "source_stale",
  };
  expect(result.headers.get("X-HackerAI-Next-Actions-Reason")).toBe(
    reasons[condition],
  );
  expect((await result.json()).suggestions).toEqual([]);
  expect(generateNextActions).not.toHaveBeenCalled();
});

test("provider failure and a new run during generation suppress predictions", async () => {
  jest
    .mocked(generateNextActions)
    .mockRejectedValueOnce(new Error("private provider payload"));
  expect((await (await POST(request())).json()).suggestions).toEqual([]);
  jest.mocked(generateNextActions).mockImplementationOnce(async () => {
    chat = { ...chat, active_trigger_run_id: "new-run" };
    return {
      suggestions: ["Explain the evidence."],
      inputTokens: 1,
      outputTokens: 1,
      modelId: "deepseek/deepseek-v4.1-flash-1017",
      reasoningTokens: 0,
      cost: 0,
      knownCost: 0,
      providerCalls: 0,
      pricedProviderCalls: 0,
      unknownProviderCalls: 0,
      modelIds: [],
      unavailable: false,
      reason: "generated",
    };
  });
  expect((await (await POST(request())).json()).suggestions).toEqual([]);
  expect(JSON.stringify(capture.mock.calls)).not.toContain(
    "private provider payload",
  );
});

test("unavailable reservation infrastructure is distinct from normal dedupe or budget gating", async () => {
  jest.mocked(createRedisClient).mockReturnValueOnce(null as never);
  const result = await POST(request());
  expect(result.status).toBe(200);
  expect(result.headers.get("X-HackerAI-Next-Actions-Reason")).toBe(
    "reservation_unavailable",
  );
  expect(generateNextActions).not.toHaveBeenCalled();
});

test.each(["unauthorized:auth", "forbidden:chat", "rate_limit:chat"] as const)(
  "typed %s denial is not attributed to a server defect",
  async (code) => {
    const error = new ChatSDKError(
      code,
      "private account or authorization details",
    );
    if (code === "unauthorized:auth")
      jest.mocked(getUserIDAndPro).mockRejectedValueOnce(error);
    else
      jest
        .mocked(assertUserCanMakeCostIncurringRequest)
        .mockRejectedValueOnce(error);
    const result = await POST(request());
    expect(result.status).toBe(200);
    expect(result.headers.get("X-HackerAI-Next-Actions-Reason")).toBe(
      code === "unauthorized:auth" ? "auth_required" : "access_denied",
    );
    expect(JSON.stringify(await result.json())).toBe('{"suggestions":[]}');
    expect(JSON.stringify(capture.mock.calls)).not.toContain("private account");
    expect(generateNextActions).not.toHaveBeenCalled();
  },
);

test("malformed JSON keeps the existing empty 200 behavior with a bounded reason", async () => {
  const req = {
    ...request(),
    text: async () => '{"private malformed payload',
  } as NextRequest;
  const result = await POST(req);
  expect(result.status).toBe(200);
  expect(result.headers.get("X-HackerAI-Next-Actions-Reason")).toBe(
    "invalid_request",
  );
  expect(JSON.stringify(capture.mock.calls)).not.toContain("private malformed");
});

test.each([
  { latestMessageId: null, latestMessageRole: null },
  { latestMessageId: "new-answer", latestMessageRole: "assistant" },
  { latestMessageId: "new-question", latestMessageRole: "user" },
])(
  "discards a prediction when the source message changes during generation: %j",
  async ({ latestMessageId, latestMessageRole }) => {
    jest.mocked(generateNextActions).mockImplementationOnce(async () => {
      query.mockImplementationOnce(async () => ({
        chatMatches: true,
        latestMessageId,
        latestMessageRole,
        goalAchieved: false,
      }));
      return {
        suggestions: ["Explain the evidence."],
        inputTokens: 1,
        outputTokens: 1,
        modelId: "deepseek/deepseek-v4.1-flash-1017",
        reasoningTokens: 0,
        cost: 0,
        knownCost: 0,
        providerCalls: 0,
        pricedProviderCalls: 0,
        unknownProviderCalls: 0,
        modelIds: [],
        unavailable: false,
        reason: "generated",
      };
    });
    expect((await (await POST(request())).json()).suggestions).toEqual([]);
  },
);

test("returns the draft before analytics shutdown and flushes after the response", async () => {
  let finishFlush!: () => void;
  shutdown.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishFlush = resolve;
    }),
  );
  const result = await POST(request());
  expect((await result.json()).suggestions).toHaveLength(1);
  expect(shutdown).not.toHaveBeenCalled();
  expect(after).toHaveBeenCalledTimes(1);
  const flush = jest.mocked(after).mock.calls[0][0] as () => Promise<void>;
  const flushing = flush();
  expect(shutdown).toHaveBeenCalledTimes(1);
  finishFlush();
  await flushing;
  expect(capture.mock.calls.map(([event]) => event.event)).toContain(
    "contextual_next_actions_generated",
  );
});

test("analytics flush failure after the response does not reject or lose the draft", async () => {
  shutdown.mockRejectedValueOnce(new Error("analytics unavailable"));
  const result = await POST(request());
  const flush = jest.mocked(after).mock.calls[0][0] as () => Promise<void>;
  await expect(flush()).resolves.toBeUndefined();
  expect((await result.json()).suggestions).toHaveLength(1);
});

test.each(["control", "test"])(
  "attributes the %s arm without a separate eligibility event or visible exposure",
  async (variant) => {
    jest.mocked(getPostHogFlagWithoutExposure).mockResolvedValue(variant);
    await POST(request());
    expect(assertUserCanMakeCostIncurringRequest).toHaveBeenCalledTimes(1);
    expect(enforceRegionalSubscriptionFirst).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls.map(([entry]) => entry.event)).toEqual(
      variant === "test" ? ["contextual_next_actions_generated"] : [],
    );
    if (variant === "test")
      expect(capture.mock.calls[0][0].properties).toMatchObject({
        assignment: variant,
        "$feature/contextual-next-actions": variant,
        experiment_version: "next-actions-v1",
        account_metadata_version: 1,
        account_cohort: "non_internal",
      });
    expect(generateNextActions).toHaveBeenCalledTimes(
      variant === "test" ? 1 : 0,
    );
  },
);

test("disabled flag does not enroll users as controls", async () => {
  jest.mocked(getPostHogFlagWithoutExposure).mockResolvedValue(false);
  await POST(request());
  expect(capture).not.toHaveBeenCalled();
});

test("ineligible control users are not enrolled", async () => {
  jest.mocked(getPostHogFlagWithoutExposure).mockResolvedValue("control");
  jest
    .mocked(assertUserCanMakeCostIncurringRequest)
    .mockRejectedValueOnce(new Error("gate error"));
  await POST(request());
  expect(capture).not.toHaveBeenCalled();
  expect(generateNextActions).not.toHaveBeenCalled();
});

describe("remembering an enabled flag", () => {
  const flag = jest.mocked(getPostHogFlagWithoutExposure);
  const signIn = (userId: string) => {
    jest.mocked(getUserIDAndPro).mockResolvedValue({
      userId,
      subscription: "free",
      emailVerified: true,
      analyticsAccountCohort: "non_internal",
    });
    chat.user_id = userId;
  };
  const ask = async () => {
    const response = await POST(request());
    return {
      offered: (await response.json()).suggestions.length > 0,
      reason: response.headers.get("X-HackerAI-Next-Actions-Reason"),
    };
  };
  const offered = { offered: true, reason: null };
  const notOffered = { offered: false, reason: "not_offered" };

  test("one user within a minute shares one lookup, while users stay isolated", async () => {
    signIn("user-1");
    expect(await ask()).toEqual(offered);
    expect(await ask()).toEqual(offered);
    expect(flag).toHaveBeenCalledTimes(1);

    signIn("user-2");
    expect(await ask()).toEqual(offered);
    expect(flag).toHaveBeenCalledTimes(2);
  });

  test("does not reuse one user's enabled flag for another user", async () => {
    signIn("enabled-user");
    flag.mockResolvedValueOnce(true);
    expect(await ask()).toEqual(offered);

    signIn("control-user");
    flag.mockResolvedValueOnce(false);
    expect(await ask()).toEqual(notOffered);
  });

  test("turning the flag off stops suggestions within a minute", async () => {
    // The minute starts when PostHog is asked, not when it answers.
    flag.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(700);
      return "test";
    });
    expect(await ask()).toEqual(offered);
    flag.mockResolvedValue(false);
    jest.advanceTimersByTime(59_299);
    expect(await ask()).toEqual(offered);
    jest.advanceTimersByTime(1);
    expect(await ask()).toEqual(notOffered);
    expect(generateNextActions).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["off", async () => false, "not_offered"],
    ["the control arm", async () => "control", "not_offered"],
    ["a missing answer or timeout", async () => undefined, "not_offered"],
    [
      "a failed lookup",
      async () => {
        throw new Error("PostHog unavailable");
      },
      "server_error",
    ],
  ])(
    "%s is never remembered or replaced by an expired yes",
    async (_name, answer, reason) => {
      expect(await ask()).toEqual(offered);
      jest.advanceTimersByTime(60_000);
      flag.mockImplementationOnce(answer).mockImplementationOnce(answer);
      expect(await ask()).toEqual({ offered: false, reason });
      expect(await ask()).toEqual({ offered: false, reason });
      expect(await ask()).toEqual(offered);
      expect(flag).toHaveBeenCalledTimes(4);
    },
  );

  test.each<[string, () => void, string]>([
    [
      "a missing PostHog client",
      () => jest.mocked(PostHogClient).mockReturnValueOnce(null),
      "analytics_unavailable",
    ],
    [
      "a signed-out request",
      () =>
        jest
          .mocked(getUserIDAndPro)
          .mockRejectedValueOnce(new ChatSDKError("unauthorized:auth")),
      "auth_required",
    ],
    [
      "another user's chat",
      () => {
        chat.user_id = "first";
      },
      "chat_unavailable",
    ],
    [
      "a user who opted out",
      () => {
        predictionsEnabled = false;
      },
      "preference_disabled",
    ],
    [
      "a suspended user",
      () =>
        jest
          .mocked(assertUserCanMakeCostIncurringRequest)
          .mockRejectedValueOnce(new ChatSDKError("forbidden:chat")),
      "access_denied",
    ],
    [
      "a user in a subscription-first region",
      () =>
        jest
          .mocked(enforceRegionalSubscriptionFirst)
          .mockRejectedValueOnce(new ChatSDKError("forbidden:chat")),
      "access_denied",
    ],
    [
      "a user over the hourly budget",
      () => reserve.mockResolvedValueOnce(0),
      "generation_reserved_or_budgeted",
    ],
  ])(
    "another user's remembered yes does not admit %s",
    async (_name, deny, reason) => {
      signIn("first");
      expect(await ask()).toEqual(offered);
      signIn("second");
      deny();
      expect(await ask()).toEqual({ offered: false, reason });
      expect(generateNextActions).toHaveBeenCalledTimes(1);
      expect(flag).toHaveBeenCalledTimes(
        _name === "a missing PostHog client" || _name === "a signed-out request"
          ? 1
          : 2,
      );
    },
  );

  test("a remembered yes skips only the lookup and sends the same event", async () => {
    const steps = {
      signIn: getUserIDAndPro,
      flag,
      convex: query,
      suspension: assertUserCanMakeCostIncurringRequest,
      region: enforceRegionalSubscriptionFirst,
      budget: reserve,
      generate: generateNextActions,
      event: capture,
      save: mutation,
    } as unknown as Record<string, jest.Mock>;
    const run = async () => {
      jest.clearAllMocks();
      expect(await ask()).toEqual(offered);
      const { batch_id, ...properties } = capture.mock.calls[0][0].properties;
      expect(batch_id).toEqual(expect.any(String));
      return {
        properties,
        order: Object.entries(steps)
          .flatMap(([name, { mock }]) =>
            mock.invocationCallOrder.map((at) => ({ name, at })),
          )
          .sort((a, b) => a.at - b.at)
          .map(({ name }) => name),
      };
    };
    const first = await run();
    const remembered = await run();
    expect(first.order).toContain("flag");
    expect(remembered.order).toEqual(
      first.order.filter((name) => name !== "flag"),
    );
    expect(remembered.properties).toEqual(first.properties);
  });
});

test("restores an older saved batch without model work or a second enrollment event", async () => {
  chat.last_run_finished_at = Date.now() - 86_400_000;
  const batch = {
    batchId: "saved",
    validationVersion: 7,
    messageId: "answer",
    mode: "ask",
    suggestions: ["Explain the missing impact evidence."],
  };
  saved = { consumed: false, batch };
  const result = await POST(
    request({ chatId, messageId: "answer", restoreOnly: true } as never),
  );
  expect(await result.json()).toEqual(batch);
  expect(query.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual([
    "messages:getNextActionsContextForBackend",
    "nextActions:getForBackend",
  ]);
  expect(query.mock.calls[0][1]).toMatchObject({
    restoreOnly: true,
    includeSaved: true,
    includeSources: false,
  });
  expect(generateNextActions).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
  expect(capture).not.toHaveBeenCalled();
});

test("does not resurrect a saved batch consumed during eligibility checks", async () => {
  const batch = {
    batchId: "saved-race",
    validationVersion: 7,
    messageId: "answer",
    mode: "ask",
    suggestions: ["Explain the missing impact evidence."],
  };
  saved = { consumed: false, batch };
  jest
    .mocked(assertUserCanMakeCostIncurringRequest)
    .mockImplementationOnce(async () => {
      // Another tab dismisses/consumes the batch while eligibility is awaited.
      saved = { consumed: true };
    });
  const result = await POST(
    request({ chatId, messageId: "answer", restoreOnly: true } as never),
  );
  expect(await result.json()).toEqual({ suggestions: [] });
  expect(result.headers.get("X-HackerAI-Next-Actions-Reason")).toBe(
    "saved_consumed",
  );
  expect(query.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual([
    "messages:getNextActionsContextForBackend",
    "nextActions:getForBackend",
  ]);
  expect(generateNextActions).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
});

test("skips generation when another tab consumes the turn during eligibility checks", async () => {
  saved = null;
  jest
    .mocked(assertUserCanMakeCostIncurringRequest)
    .mockImplementationOnce(async () => {
      // Another tab dismisses/consumes the turn while eligibility is awaited.
      saved = { consumed: true };
    });
  const result = await POST(request());
  expect(await result.json()).toEqual({ suggestions: [] });
  expect(result.headers.get("X-HackerAI-Next-Actions-Reason")).toBe(
    "saved_consumed",
  );
  expect(query.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual([
    "messages:getNextActionsContextForBackend",
    "nextActions:getForBackend",
  ]);
  expect(reserve).not.toHaveBeenCalled();
  expect(generateNextActions).not.toHaveBeenCalled();
});

test.each([
  { stored: ["null"], delivered: [] },
  { stored: [" NULL "], delivered: [] },
  {
    stored: ["Null", "Why is the token null?"],
    delivered: ["Why is the token null?"],
  },
])(
  "restoring a saved literal null abstention never delivers it: $stored",
  async ({ stored, delivered }) => {
    chat.last_run_finished_at = Date.now() - 86_400_000;
    saved = {
      consumed: false,
      batch: {
        batchId: "saved-null",
        validationVersion: 7,
        messageId: "answer",
        mode: "ask",
        suggestions: stored,
      },
    };
    const result = await POST(
      request({ chatId, messageId: "answer", restoreOnly: true } as never),
    );
    const body = await result.json();
    expect(body.suggestions).toEqual(delivered);
    if (!delivered.length)
      expect(result.headers.get("X-HackerAI-Next-Actions-Reason")).toBe(
        "prediction_empty",
      );
    else expect(body).toMatchObject({ batchId: "saved-null", mode: "ask" });
    expect(generateNextActions).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(mutation).not.toHaveBeenCalled();
  },
);

// 6 predates delivered wait replies counting as the latest stop or resume.
test.each([undefined, 3, 4, 6])(
  "does not restore legacy prediction version %s or make a model call",
  async (validationVersion) => {
    saved = {
      consumed: false,
      batch: {
        batchId: "legacy",
        validationVersion,
        messageId: "answer",
        mode: "ask",
        suggestions: ["Explain the evidence."],
      },
    };
    const result = await POST(
      request({ chatId, messageId: "answer", restoreOnly: true } as never),
    );
    expect(await result.json()).toEqual({ suggestions: [] });
    expect(generateNextActions).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(mutation).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  },
);

test("does not expose an legacy batch returned by a concurrent save", async () => {
  mutation.mockResolvedValueOnce({
    batchId: "legacy-concurrent",
    messageId: "answer",
    mode: "ask",
    suggestions: ["Explain the evidence."],
  });
  expect(await (await POST(request())).json()).toEqual({ suggestions: [] });
});

test("saves the prediction version alongside new drafts", async () => {
  await POST(request());
  expect(mutation).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      batch: expect.objectContaining({ validationVersion: 7 }),
    }),
  );
});

test("emits partial known spend and unknown-call coverage on unavailable generation", async () => {
  jest.mocked(generateNextActions).mockResolvedValueOnce({
    suggestions: [],
    unavailable: true,
    inputTokens: undefined,
    outputTokens: undefined,
    reasoningTokens: undefined,
    modelId: "deepseek/deepseek-v4.1-flash-1017",
    modelIds: ["deepseek/deepseek-v4.1-flash-1017"],
    providerCalls: 2,
    pricedProviderCalls: 1,
    unknownProviderCalls: 1,
    knownCost: 0.0001,
    cost: undefined,
    reason: "provider_api_error",
    httpStatus: 503,
  });
  expect(await (await POST(request())).json()).toEqual({ suggestions: [] });
  expect(capture).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "contextual_next_actions_generated",
      properties: expect.objectContaining({
        outcome: "unavailable",
        prompt_version: "ordered-tool-single-reply-v6",
        cost_usd: undefined,
        known_cost_usd: 0.0001,
        provider_calls: 2,
        priced_provider_calls: 1,
        unknown_provider_calls: 1,
        generation_diagnostic_version: 1,
        generation_reason: "provider_api_error",
        provider_http_status: 503,
      }),
    }),
  );
  expect(mutation).not.toHaveBeenCalled();
});

test("adds closed generation diagnostics to the existing generated event only", async () => {
  jest.mocked(generateNextActions).mockResolvedValueOnce({
    suggestions: [],
    unavailable: false,
    reason: "model_abstained",
    finishReason: "stop",
    inputTokens: 100,
    outputTokens: 5,
    reasoningTokens: 0,
    modelId: "deepseek/deepseek-v4.1-flash-1017",
    modelIds: ["deepseek/deepseek-v4.1-flash-1017"],
    providerCalls: 1,
    pricedProviderCalls: 1,
    unknownProviderCalls: 0,
    knownCost: 0.0001,
    cost: 0.0001,
  });
  const result = await POST(request());
  expect(result.headers.get("X-HackerAI-Next-Actions-Reason")).toBe(
    "prediction_empty",
  );
  expect(capture.mock.calls.map(([entry]) => entry.event)).toEqual([
    "contextual_next_actions_generated",
  ]);
  const generated = capture.mock.calls[0][0].properties;
  expect(generated).toMatchObject({
    outcome: "empty",
    generation_diagnostic_version: 1,
    generation_reason: "model_abstained",
    provider_finish_reason: "stop",
  });
  expect(generated).not.toHaveProperty("provider_http_status");
});

test("an unexpected generation throw has a closed internal category without its message", async () => {
  jest
    .mocked(generateNextActions)
    .mockRejectedValueOnce(new Error("PRIVATE_INTERNAL_DETAIL"));
  const result = await POST(request());
  expect(result.headers.get("X-HackerAI-Next-Actions-Reason")).toBe(
    "provider_unavailable",
  );
  expect(capture).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "contextual_next_actions_generated",
      properties: expect.objectContaining({
        outcome: "unavailable",
        generation_diagnostic_version: 1,
        generation_reason: "internal_error",
      }),
    }),
  );
  expect(JSON.stringify(capture.mock.calls)).not.toContain("PRIVATE");
});

test.each(["consumed", "absent", "control", "disabled"])(
  "restoration stays empty for %s without generating",
  async (condition) => {
    saved =
      condition === "consumed"
        ? { consumed: true }
        : condition === "absent"
          ? null
          : { consumed: false, batch: { suggestions: ["Private suggestion"] } };
    if (condition === "control")
      jest.mocked(getPostHogFlagWithoutExposure).mockResolvedValue("control");
    if (condition === "disabled")
      jest.mocked(getPostHogFlagWithoutExposure).mockResolvedValue(false);
    const result = await POST(
      request({ chatId, messageId: "answer", restoreOnly: true } as never),
    );
    expect(await result.json()).toEqual({ suggestions: [] });
    expect(generateNextActions).not.toHaveBeenCalled();
  },
);

test("only returns a new batch after the database commits it", async () => {
  mutation.mockResolvedValueOnce(null);
  const result = await POST(request());
  expect(await result.json()).toEqual({ suggestions: [] });
  expect(mutation).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      userId: "owner",
      chatId,
      messageId: "answer",
      finishedAt: chat.last_run_finished_at,
    }),
  );
});

test("consumption is bound to the authenticated user rather than caller identity", async () => {
  await DELETE(request());
  expect(mutation).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ userId: "owner", chatId, messageId: "answer" }),
  );
  expect(generateNextActions).not.toHaveBeenCalled();
});

test.each([false, true])(
  "opt-out blocks generation and restoration (restoreOnly=%s) before spend or content",
  async (restoreOnly) => {
    predictionsEnabled = false;
    saved = {
      consumed: false,
      batch: { suggestions: ["Never restore while disabled"] },
    };
    const result = await POST(
      request({ chatId, messageId: "answer", restoreOnly } as never),
    );
    expect(await result.json()).toEqual({ suggestions: [] });
    expect(generateNextActions).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(mutation).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  },
);

test.each([0, 50000])(
  "completed Goal turns hide both new and saved suggestions (%i ms)",
  async (elapsed) => {
    achievedElapsedMs = elapsed;
    saved = {
      batch: {
        batchId: "old",
        messageId: "answer",
        mode: "agent",
        validationVersion: 7,
        suggestions: ["alpha"],
      },
    };
    expect((await (await POST(request())).json()).suggestions).toEqual([]);
    expect(generateNextActions).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  },
);

test("discards a draft if Goal achievement is persisted during prediction", async () => {
  jest.mocked(generateNextActions).mockImplementationOnce(async () => {
    achievedElapsedMs = 50000;
    return { suggestions: ["alpha"], unavailable: false } as Awaited<
      ReturnType<typeof generateNextActions>
    >;
  });
  expect((await (await POST(request())).json()).suggestions).toEqual([]);
  expect(mutation).not.toHaveBeenCalled();
});

const requestId = "iad1::qa123-1794060000000-abcdef123456";
const postDiagnostics = () => {
  jest.useFakeTimers();
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  const error = jest.spyOn(console, "error").mockImplementation(() => {});
  return {
    warn,
    error,
    restore: () => {
      warn.mockRestore();
      error.mockRestore();
      jest.useRealTimers();
    },
  };
};

test("records one pending POST stage before maxDuration, then keeps the provider fallback", async () => {
  const { warn, error, restore } = postDiagnostics();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  jest.mocked(generateNextActions).mockImplementationOnce(async () => {
    await gate;
    throw new Error("PRIVATE provider detail");
  });
  const pending = POST(request());
  try {
    await jest.advanceTimersByTimeAsync(16_999);
    expect(warn).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0][0])).toEqual({
      event: "next_actions_post_slow_request",
      diagnostic_version: 1,
      stage: "generate",
      elapsed_ms: 17_000,
      request_aborted: false,
      request_id: requestId,
    });
    release();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.get("X-HackerAI-Next-Actions-Reason")).toBe(
      "provider_unavailable",
    );
    await jest.advanceTimersByTimeAsync(30_000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(
      /PRIVATE|owner|answer|Synthetic/,
    );
  } finally {
    release();
    await pending;
    restore();
  }
});

test("a fast provider fallback clears the pending timer and logs nothing", async () => {
  const { warn, error, restore } = postDiagnostics();
  try {
    jest
      .mocked(generateNextActions)
      .mockRejectedValueOnce(new Error("PRIVATE provider detail"));
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("X-HackerAI-Next-Actions-Reason")).toBe(
      "provider_unavailable",
    );
    await jest.advanceTimersByTimeAsync(30_000);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

test.each(["setup", "register_after"] as const)(
  "an escaping %s failure is rethrown unchanged with one stage-only receipt",
  async (stage) => {
    const { warn, error, restore } = postDiagnostics();
    const failure = new TypeError("PRIVATE_ESCAPE owner answer");
    const thrower = () => {
      throw failure;
    };
    const req = request();
    if (stage === "setup") {
      // A malformed platform header is omitted rather than echoed.
      req.headers.set("x-vercel-id", "PRIVATE_HEADER owner");
      jest.mocked(PostHogClient).mockImplementationOnce(thrower);
    } else jest.mocked(after).mockImplementationOnce(thrower);
    try {
      await expect(POST(req)).rejects.toBe(failure);
      expect(error).toHaveBeenCalledTimes(1);
      expect(JSON.parse(error.mock.calls[0][0])).toEqual({
        event: "next_actions_post_unhandled_error",
        diagnostic_version: 1,
        stage,
        elapsed_ms: 0,
        request_aborted: false,
        ...(stage === "register_after" && { request_id: requestId }),
      });
      expect(JSON.stringify(error.mock.calls)).not.toMatch(
        /PRIVATE|owner|answer|TypeError/,
      );
      await jest.advanceTimersByTimeAsync(30_000);
      expect(warn).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  },
);

test.each(["authenticate", "read_request", "consume"] as const)(
  "records one pending DELETE %s stage before the platform deadline, then clears the timer",
  async (stage) => {
    jest.useFakeTimers();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const req = request();
    if (stage === "authenticate")
      jest.mocked(getUserIDAndPro).mockImplementationOnce(async () => {
        await gate;
        return {
          userId: "owner",
          subscription: "pro",
          emailVerified: true,
          analyticsAccountCohort: "non_internal",
        };
      });
    if (stage === "read_request")
      req.text = async () => {
        await gate;
        return JSON.stringify({ chatId, messageId: "answer" });
      };
    if (stage === "consume")
      mutation.mockImplementationOnce(async () => {
        await gate;
        return true;
      });
    const pending = DELETE(req);
    try {
      await jest.advanceTimersByTimeAsync(9_999);
      expect(warn).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(warn.mock.calls[0][0])).toEqual({
        event: "next_actions_delete_slow_request",
        diagnostic_version: 1,
        stage,
        elapsed_ms: 10_000,
        warning_threshold_ms: 10_000,
        request_aborted: false,
        request_id: "iad1::qa123-1794060000000-abcdef123456",
      });
      release();
      const response = await pending;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ suggestions: [] });
      await jest.advanceTimersByTimeAsync(30_000);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(
        /owner|answer|serviceKey|suggestions/,
      );
    } finally {
      release();
      await pending;
      warn.mockRestore();
      jest.useRealTimers();
    }
  },
);

test("clears DELETE diagnostics on caught failures and excludes hostile request headers", async () => {
  jest.useFakeTimers();
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const req = request();
    req.headers.set("x-vercel-id", "PRIVATE_TOKEN");
    jest
      .mocked(getUserIDAndPro)
      .mockRejectedValueOnce(new Error("PRIVATE auth"));
    expect((await DELETE(req)).status).toBe(200);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(warn).not.toHaveBeenCalled();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    req.text = async () => {
      await gate;
      throw new Error("PRIVATE body");
    };
    const pending = DELETE(req);
    await jest.advanceTimersByTimeAsync(10_000);
    release();
    expect((await pending).status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE");
  } finally {
    warn.mockRestore();
    jest.useRealTimers();
  }
});

test("a throwing slow-warning sink cannot fail the pending DELETE", async () => {
  jest.useFakeTimers();
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {
    throw new Error("PRIVATE sink");
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const req = request();
  req.text = async () => {
    await gate;
    return JSON.stringify({ chatId, messageId: "answer" });
  };
  const pending = DELETE(req);
  try {
    await expect(
      jest.advanceTimersByTimeAsync(10_000),
    ).resolves.toBeUndefined();
    release();
    expect((await pending).status).toBe(200);
  } finally {
    release();
    await pending;
    warn.mockRestore();
    jest.useRealTimers();
  }
});
