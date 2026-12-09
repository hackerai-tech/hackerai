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
  requireEnvironment: (name: string) => {
    if (!process.env[name]) throw new Error("Missing config");
    return process.env[name];
  },
}));

const original = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers().setSystemTime(new Date("2026-11-12T18:00:00Z"));
  jest.mocked(isAuthorizedCronRequest).mockReturnValue(true);
  process.env.POSTHOG_BILLING_READ_TOKEN = "test-reader";
  process.env.POSTHOG_BILLING_ORGANIZATION_ID =
    "00000000-0000-0000-0000-000000000001";
  process.env.POSTHOG_BILLING_PROJECT_IDS = "12,34";
  process.env.POSTHOG_BILLING_CUSTOMER_ID = "12345";
});
afterEach(() => {
  process.env = { ...original };
  jest.useRealTimers();
});

test("unauthorized and unconfigured jobs cannot replace operating costs", async () => {
  jest.mocked(isAuthorizedCronRequest).mockReturnValueOnce(false);
  expect((await GET(new Request("https://example.test"))).status).toBe(401);
  delete process.env.POSTHOG_BILLING_READ_TOKEN;
  expect((await GET(new Request("https://example.test"))).status).toBe(503);
  expect(fetchWithRetry).not.toHaveBeenCalled();
  expect(replaceCostWindow).not.toHaveBeenCalled();
});

test("partial provider response leaves persisted costs intact", async () => {
  jest
    .mocked(fetchWithRetry)
    .mockImplementationOnce(async (_url, _init, consume) =>
      consume(
        Response.json({
          status: "ok",
          customer_id: 12345,
          results: [{ data: [1], dates: ["2026-11-05"] }],
        }),
      ),
    );
  expect((await GET(new Request("https://example.test"))).status).toBe(500);
  expect(replaceCostWindow).not.toHaveBeenCalled();
  expect(logCostSync).toHaveBeenCalledWith(
    "error",
    "platform_cost_sync_failed",
    {
      vendor: "posthog",
      phase: "cost_read",
    },
  );
});

test("reports persistence failures without exposing the underlying error", async () => {
  jest.mocked(fetchWithRetry).mockResolvedValueOnce([]);
  jest
    .mocked(replaceCostWindow)
    .mockRejectedValueOnce(new Error("private persistence details"));

  const response = await GET(new Request("https://example.test"));

  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "Cost sync failed" });
  expect(logCostSync).toHaveBeenCalledTimes(1);
  expect(logCostSync).toHaveBeenCalledWith(
    "error",
    "platform_cost_sync_failed",
    {
      vendor: "posthog",
      phase: "persist",
    },
  );
});

test("uses a 5-day incremental UTC window on Mon-Sat under the explicit scope", async () => {
  jest
    .mocked(fetchWithRetry)
    .mockImplementationOnce(async (_url, _init, consume) =>
      consume(
        Response.json({
          status: "ok",
          customer_id: 12345,
          results: [
            {
              dates: Array.from({ length: 5 }, (_, i) =>
                new Date(Date.UTC(2026, 10, 7 + i)).toISOString().slice(0, 10),
              ),
              data: Array.from({ length: 5 }, (_, i) => i),
            },
          ],
        }),
      ),
    );
  jest.mocked(replaceCostWindow).mockResolvedValueOnce({
    inserted: 5,
    updated: 0,
    deleted: 0,
    unchanged: 0,
  });
  expect((await GET(new Request("https://example.test"))).status).toBe(200);
  const url = new URL(jest.mocked(fetchWithRetry).mock.calls[0][0]);
  expect(url.pathname).toBe("/api/billing/spend/");
  expect(url.searchParams.get("team_ids")).toBe("[12,34]");
  expect(url.searchParams.get("organization_id")).toBe(
    "00000000-0000-0000-0000-000000000001",
  );
  expect(url.searchParams.get("start_date")).toBe("2026-11-07");
  expect(url.searchParams.get("end_date")).toBe("2026-11-11");
  expect(replaceCostWindow).toHaveBeenCalledWith(
    expect.objectContaining({
      vendor: "posthog",
      startDay: "2026-11-07",
      endDay: "2026-11-11",
      rows: expect.arrayContaining([
        expect.objectContaining({
          costStatus: "estimated",
          effectiveCostDollars: 0,
        }),
      ]),
    }),
  );
});

test("reconciles the full 35-day window on Sunday UTC or with ?backfill=true", async () => {
  const mockSeries = (days: number, endUtcMs: number) =>
    jest
      .mocked(fetchWithRetry)
      .mockImplementationOnce(async (_url, _init, consume) =>
        consume(
          Response.json({
            status: "ok",
            customer_id: 12345,
            results: [
              {
                dates: Array.from({ length: days }, (_, i) =>
                  new Date(endUtcMs - (days - 1 - i) * 86_400_000)
                    .toISOString()
                    .slice(0, 10),
                ),
                data: Array.from({ length: days }, (_, i) => i),
              },
            ],
          }),
        ),
      );
  jest.mocked(replaceCostWindow).mockResolvedValue({
    inserted: 35,
    updated: 0,
    deleted: 0,
    unchanged: 0,
  });

  // Sunday 2026-11-15 UTC -> 35 days ending 2026-11-14.
  jest.setSystemTime(new Date("2026-11-15T12:47:00Z"));
  mockSeries(35, Date.UTC(2026, 10, 14));
  expect((await GET(new Request("https://example.test"))).status).toBe(200);
  expect(replaceCostWindow).toHaveBeenLastCalledWith(
    expect.objectContaining({
      vendor: "posthog",
      startDay: "2026-10-11",
      endDay: "2026-11-14",
    }),
  );

  // Thursday with ?backfill=true -> 35 days ending 2026-11-11.
  jest.setSystemTime(new Date("2026-11-12T18:00:00Z"));
  mockSeries(35, Date.UTC(2026, 10, 11));
  expect(
    (await GET(new Request("https://example.test/?backfill=true"))).status,
  ).toBe(200);
  expect(replaceCostWindow).toHaveBeenLastCalledWith(
    expect.objectContaining({
      vendor: "posthog",
      startDay: "2026-10-08",
      endDay: "2026-11-11",
    }),
  );
});

test("rejects invalid days query parameters before fetching", async () => {
  expect((await GET(new Request("https://example.test/?days=40"))).status).toBe(
    400,
  );
  expect(fetchWithRetry).not.toHaveBeenCalled();
  expect(replaceCostWindow).not.toHaveBeenCalled();
});

test("a different billing customer cannot replace the configured account's costs", async () => {
  jest
    .mocked(fetchWithRetry)
    .mockImplementationOnce(async (_url, _init, consume) =>
      consume(Response.json({ status: "ok", customer_id: 99999, results: [] })),
    );
  expect((await GET(new Request("https://example.test"))).status).toBe(500);
  expect(replaceCostWindow).not.toHaveBeenCalled();
});

test.each(["12,12", "0,34", "9007199254740992"])(
  "rejects invalid project scope %s before fetching",
  async (ids) => {
    process.env.POSTHOG_BILLING_PROJECT_IDS = ids;
    expect((await GET(new Request("https://example.test"))).status).toBe(500);
    expect(fetchWithRetry).not.toHaveBeenCalled();
    expect(replaceCostWindow).not.toHaveBeenCalled();
    expect(logCostSync).toHaveBeenCalledWith(
      "error",
      "platform_cost_sync_failed",
      {
        vendor: "posthog",
        phase: "configuration",
      },
    );
  },
);
