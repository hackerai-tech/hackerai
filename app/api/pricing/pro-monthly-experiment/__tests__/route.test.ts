import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockGetUserIDAndPro = jest.fn();
const mockListPrices = jest.fn();

jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn((body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      headers: new Headers(init?.headers),
      json: async () => body,
    })),
  },
}));

jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: mockGetUserIDAndPro,
}));

jest.mock("@/app/api/stripe", () => ({
  stripe: { prices: { list: mockListPrices } },
}));

function price(amount: number) {
  return {
    id: "price_pro_29",
    active: true,
    lookup_key: "pro-monthly-plan",
    unit_amount: amount,
    currency: "usd",
    billing_scheme: "per_unit",
    type: "recurring",
    recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
  };
}

describe("GET /api/pricing/pro-monthly-experiment", () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    const { clearProMonthlyPriceCache } =
      await import("@/lib/pricing/pro-monthly.server");
    clearProMonthlyPriceCache();
    mockGetUserIDAndPro.mockResolvedValue({
      userId: "user_123",
      subscription: "free",
    } as never);
  });

  it("returns the verified $29 monthly Stripe Price with private 5-min caching and reuses the 10-min server cache", async () => {
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
    try {
      mockListPrices.mockResolvedValue({ data: [price(2900)] } as never);
      const { GET } = await import("../route");

      const first = await GET({} as never);
      expect(first.status).toBe(200);
      expect(first.headers.get("Cache-Control")).toBe("private, max-age=300");
      expect(first.headers.get("Vary")).toBe("Cookie");
      await expect(first.json()).resolves.toEqual({
        priceLookupKey: "pro-monthly-plan",
        displayedAmountDollars: 29,
        currency: "usd",
        billingInterval: "month",
        stripePriceId: "price_pro_29",
      });
      expect(mockListPrices).toHaveBeenCalledTimes(1);
      expect(mockListPrices).toHaveBeenCalledWith({
        active: true,
        lookup_keys: ["pro-monthly-plan"],
      });

      // Within 10 minutes, Stripe is not called again.
      now += 5 * 60 * 1000;
      const second = await GET({} as never);
      expect(second.status).toBe(200);
      expect(mockListPrices).toHaveBeenCalledTimes(1);

      // After 10 minutes, cache expires and refreshes from Stripe.
      now += 5 * 60 * 1000;
      const third = await GET({} as never);
      expect(third.status).toBe(200);
      expect(mockListPrices).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("enforces authentication before serving a cached price", async () => {
    mockListPrices.mockResolvedValue({ data: [price(2900)] } as never);
    const { GET } = await import("../route");
    await GET({} as never);

    mockGetUserIDAndPro.mockRejectedValueOnce(
      new Error("Unauthorized") as never,
    );
    await expect(GET({} as never)).rejects.toThrow("Unauthorized");
  });

  it("fails closed when the lookup key still points to $25 and does not cache the failure", async () => {
    mockListPrices
      .mockResolvedValueOnce({ data: [price(2500)] } as never)
      .mockResolvedValueOnce({ data: [price(2900)] } as never);
    const { GET } = await import("../route");
    const response = await GET({} as never);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe(
      "private, no-store, max-age=0",
    );
    await expect(response.json()).resolves.toEqual({
      error: "Pro monthly price is unavailable",
    });

    const recovered = await GET({} as never);
    expect(recovered.status).toBe(200);
    expect(mockListPrices).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the Price is unavailable", async () => {
    mockListPrices.mockResolvedValue({ data: [] } as never);
    const { GET } = await import("../route");
    const response = await GET({} as never);
    expect(response.status).toBe(503);
  });
});
