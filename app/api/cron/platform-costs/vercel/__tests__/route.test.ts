/** @jest-environment node */
import { GET } from "../route";
import {
  fetchWithRetry,
  isAuthorizedCronRequest,
  logCostSync,
  replaceCostWindow,
} from "@/lib/billing/platform-cost-sync";

jest.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  },
}));
jest.mock("@/lib/billing/platform-cost-sync", () => ({
  fetchWithRetry: jest.fn(),
  isAuthorizedCronRequest: jest.fn(),
  replaceCostWindow: jest.fn(),
  logCostSync: jest.fn(),
  safeError: () => ({ error_name: "Error", error_message: "failed" }),
  requireEnvironment: (name: string) => {
    if (!process.env[name]) throw new Error("Missing config");
    return process.env[name];
  },
}));

const original = { ...process.env };
const request = (query = "") =>
  new Request(`https://example.test/api/cron/platform-costs/vercel${query}`);

function focusStream(days: number, endUtcMs: number) {
  const lines = Array.from({ length: days }, (_, index) => {
    const startMs = endUtcMs - (days - 1 - index) * 86_400_000;
    const startIso = new Date(startMs).toISOString();
    const endIso = new Date(startMs + 86_400_000).toISOString();
    return JSON.stringify({
      BillingCurrency: "USD",
      ChargeCategory: "Usage",
      ServiceName: "Fluid compute",
      ServiceCategory: "Compute",
      BilledCost: 2,
      ChargePeriodStart: startIso,
      ChargePeriodEnd: endIso,
    });
  }).join("\n");
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(lines));
      controller.close();
    },
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers().setSystemTime(new Date("2026-11-12T12:17:00Z"));
  jest.mocked(isAuthorizedCronRequest).mockReturnValue(true);
  process.env.VERCEL_BILLING_READ_TOKEN = "test-vercel-token";
  process.env.VERCEL_BILLING_TEAM_ID = "team_test";
  jest
    .mocked(replaceCostWindow)
    .mockResolvedValue({ inserted: 5, updated: 0, deleted: 0, unchanged: 0 });
});

afterEach(() => {
  process.env = { ...original };
  jest.useRealTimers();
});

test("rejects unauthorized calls without fetching Vercel charges", async () => {
  jest.mocked(isAuthorizedCronRequest).mockReturnValueOnce(false);
  expect((await GET(request())).status).toBe(401);
  expect(fetchWithRetry).not.toHaveBeenCalled();
  expect(replaceCostWindow).not.toHaveBeenCalled();
});

test("uses a 5-day incremental sync on Mon-Sat", async () => {
  jest
    .mocked(fetchWithRetry)
    .mockImplementationOnce(async (_url, _init, consume) =>
      consume(
        new Response(focusStream(5, Date.UTC(2026, 10, 11)), { status: 200 }),
      ),
    );
  expect((await GET(request())).status).toBe(200);
  expect(replaceCostWindow).toHaveBeenCalledWith(
    expect.objectContaining({
      vendor: "vercel",
      startDay: "2026-11-07",
      endDay: "2026-11-11",
    }),
  );
  expect(jest.mocked(replaceCostWindow).mock.calls[0][0].rows).toHaveLength(5);
  expect(logCostSync).toHaveBeenCalledWith(
    "info",
    "platform_cost_sync_completed",
    expect.objectContaining({ vendor: "vercel", window_days: 5 }),
  );
});

test("runs the full 35-day reconciliation on Sunday UTC or with ?days=35", async () => {
  jest.setSystemTime(new Date("2026-11-15T12:17:00Z"));
  jest
    .mocked(fetchWithRetry)
    .mockImplementationOnce(async (_url, _init, consume) =>
      consume(
        new Response(focusStream(35, Date.UTC(2026, 10, 14)), { status: 200 }),
      ),
    );
  expect((await GET(request())).status).toBe(200);
  expect(replaceCostWindow).toHaveBeenLastCalledWith(
    expect.objectContaining({
      vendor: "vercel",
      startDay: "2026-10-11",
      endDay: "2026-11-14",
    }),
  );

  jest.setSystemTime(new Date("2026-11-12T12:17:00Z"));
  jest
    .mocked(fetchWithRetry)
    .mockImplementationOnce(async (_url, _init, consume) =>
      consume(
        new Response(focusStream(35, Date.UTC(2026, 10, 11)), { status: 200 }),
      ),
    );
  expect((await GET(request("?days=35"))).status).toBe(200);
  expect(replaceCostWindow).toHaveBeenLastCalledWith(
    expect.objectContaining({
      vendor: "vercel",
      startDay: "2026-10-08",
      endDay: "2026-11-11",
    }),
  );
});

test("rejects invalid days query parameters before fetching", async () => {
  expect((await GET(request("?days=0"))).status).toBe(400);
  expect((await GET(request("?days=36"))).status).toBe(400);
  expect(fetchWithRetry).not.toHaveBeenCalled();
  expect(replaceCostWindow).not.toHaveBeenCalled();
});
