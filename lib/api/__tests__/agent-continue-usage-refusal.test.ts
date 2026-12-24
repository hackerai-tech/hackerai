/**
 * @jest-environment node
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import type { ExtraUsageConfig, SelectedModel } from "@/types";

jest.mock("server-only", () => ({}), { virtual: true });
const mockAfter = jest.fn<any>();
jest.mock("next/server", () => ({ after: mockAfter }));
// Only the store and the event transport are replaced; usage rules are real.
const mockStore = { eval: jest.fn<any>(), get: jest.fn<any>() };
jest.mock("@/lib/rate-limit/redis", () => ({
  ...jest.requireActual<any>("@/lib/rate-limit/redis"),
  createRedisClient: () => mockStore,
}));
const mockEvent = jest.fn<any>();
jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: (...args: unknown[]) => mockEvent(...args),
    warn: jest.fn(),
    flush: async () => undefined,
  },
}));

const mockReadSettings = jest.fn<any>();
jest.mock("@/lib/db/actions", () => ({
  readUserCustomization: (...args: unknown[]) => mockReadSettings(...args),
}));

const { findContinueUsageRefusal } =
  require("../agent-continue-usage-refusal") as typeof import("../agent-continue-usage-refusal");
const { PAID_BUCKET_LIMIT_SCRIPT } =
  require("@/lib/rate-limit/paid-bucket") as typeof import("@/lib/rate-limit/paid-bucket");

const RESET = Date.now() + 5 * 24 * 60 * 60 * 1000;
let planRemaining: number;
/** Today's allowance: requests started, points spent and any live lease. */
let allowance: { requests?: number; cost?: number; reservation?: string };

const find = (
  overrides: {
    extraUsageConfig?: ExtraUsageConfig;
    selectedModel?: SelectedModel;
  } = {},
) =>
  findContinueUsageRefusal({
    userId: "user-1",
    chatId: "chat-1",
    endpoint: "/api/agent",
    subscription: "pro",
    organizationId: undefined,
    selectedModel: undefined,
    extraUsageConfig: undefined,
    ...overrides,
  });
const events = () => mockEvent.mock.calls.map(([name]) => name);

beforeEach(() => {
  planRemaining = 0;
  allowance = {};
  mockAfter.mockReset();
  mockEvent.mockReset();
  mockReadSettings.mockReset().mockResolvedValue(null);
  mockStore.eval
    .mockReset()
    .mockImplementation(async (script: string) =>
      script === PAID_BUCKET_LIMIT_SCRIPT
        ? [1, planRemaining, RESET, 250_000]
        : [-1, -1, 0],
    );
  mockStore.get
    .mockReset()
    .mockImplementation(async (key: string) =>
      key.endsWith(":requests")
        ? (allowance.requests ?? null)
        : key.endsWith(":cost")
          ? (allowance.cost ?? null)
          : (allowance.reservation ?? null),
    );
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("a Continue on an empty plan", () => {
  it("is refused with the reset time, allowance offer and usage events the worker gives", async () => {
    const error = await find();

    expect(error).toMatchObject({
      type: "rate_limit",
      surface: "chat",
      cause: expect.stringMatching(/monthly usage limit.*resets/s),
      metadata: {
        capReason: "monthly_exhausted",
        resetTimestamp: RESET,
        addCreditAvailable: true,
        paidDailyFreeAllowance: { available: true, requestsUsed: 0 },
      },
    });
    expect(events()).toEqual(["limit_hit", "agent_billing_stop"]);
    expect(mockEvent.mock.calls[0][1]).toMatchObject({
      userId: "user-1",
      subscription_tier: "pro",
      cap_reason: "monthly_exhausted",
      mode: "agent",
    });
    expect(mockAfter).toHaveBeenCalledTimes(1);
  });

  it("tells a user on a chosen model that the allowance needs Auto", async () => {
    allowance = { requests: 1 };
    const error = await find({ selectedModel: "hackerai-pro" });
    expect(error?.metadata?.paidDailyFreeAllowance).toMatchObject({
      available: false,
      unavailableReason: "unsupported_model",
    });
  });

  it("is refused once today's opted-in allowance is spent, and counted as blocked", async () => {
    allowance = { requests: 2, cost: 1_000_000 };
    const error = await find();
    expect(error?.metadata?.paidDailyFreeAllowance).toMatchObject({
      available: false,
      unavailableReason: "cost_limit_reached",
    });
    expect(events()).toEqual([
      "paid_daily_free_allowance_blocked",
      "limit_hit",
      "agent_billing_stop",
    ]);
    expect(mockEvent.mock.calls[0][1]).toMatchObject({
      blocked_reason: "cost_limit_reached",
      paid_daily_free_allowance_requests_today: 2,
    });
  });

  it("is still refused when telemetry fails", async () => {
    mockEvent.mockImplementation(() => {
      throw new Error("posthog unavailable");
    });
    expect((await find())?.metadata?.capReason).toBe("monthly_exhausted");
  });
});

describe("a Continue the worker might admit", () => {
  const extra = (config: Partial<ExtraUsageConfig>): ExtraUsageConfig => ({
    enabled: true,
    hasBalance: false,
    autoReloadEnabled: false,
    ...config,
  });

  it.each<[string, () => Parameters<typeof find>[0]]>([
    [
      "any plan usage is left",
      () => {
        planRemaining = 1;
        return {};
      },
    ],
    [
      "credits are available",
      () => ({ extraUsageConfig: extra({ hasBalance: true }) }),
    ],
    [
      "auto-reload may buy credits",
      () => ({ extraUsageConfig: extra({ autoReloadEnabled: true }) }),
    ],
    [
      "the route missed that Extra Usage is on",
      () => {
        mockReadSettings.mockResolvedValue({ extra_usage_enabled: true });
        return {};
      },
    ],
    [
      "the Extra Usage setting cannot be read",
      () => {
        mockReadSettings.mockRejectedValue(new Error("down"));
        return {};
      },
    ],
    [
      // The worker explains this with the spending-limit message instead.
      "credits exist behind a reached spending limit",
      () => ({
        extraUsageConfig: extra({
          hasBalance: true,
          monthlyRemainingDollars: 0,
        }),
      }),
    ],
    [
      "today's opted-in allowance has budget left",
      () => {
        allowance = { requests: 1, cost: 1 };
        return {};
      },
    ],
    [
      "another run holds the opted-in allowance",
      () => {
        allowance = { requests: 1, cost: 1, reservation: "lease" };
        return {};
      },
    ],
    [
      "the allowance cannot be read",
      () => {
        mockStore.get.mockRejectedValue(new Error("down"));
        return {};
      },
    ],
    [
      "plan usage cannot be read",
      () => {
        mockStore.eval.mockRejectedValue(new Error("down"));
        return {};
      },
    ],
  ])("starts when %s", async (_label, arrange) => {
    expect(await find(arrange())).toBeUndefined();
    expect(mockEvent).not.toHaveBeenCalled();
  });

  it("starts after a bounded wait when the usage store hangs, and records nothing later", async () => {
    jest.useFakeTimers();
    let answer!: (value: unknown) => void;
    mockStore.eval.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const result = find();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(await result).toBeUndefined();
    answer([1, 0, RESET, 250_000]);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockEvent).not.toHaveBeenCalled();
  });
});
