/** @jest-environment node */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { NextRequest } from "next/server";

const mockGetUserIDAndPro = jest.fn();
const mockEvaluate = jest.fn();
const mockCountry = jest.fn();

jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: mockGetUserIDAndPro,
}));

jest.mock("@/lib/experiments/regional-subscription-first.server", () => ({
  evaluateRegionalSubscriptionFirst: mockEvaluate,
  subscriptionFirstCountryFromRequest: mockCountry,
}));

describe("GET /api/experiments/regional-subscription-first", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserIDAndPro.mockResolvedValue({
      userId: "user_123",
      subscription: "free",
    } as never);
    mockCountry.mockReturnValue("IN");
  });

  it("returns the assignment with private 5-minute caching and Vary: Cookie", async () => {
    mockEvaluate.mockResolvedValue({ variant: "test", country: "IN" } as never);
    const { GET } = await import("../route");

    const response = await GET({} as NextRequest);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=300");
    expect(response.headers.get("Vary")).toBe("Cookie");
    await expect(response.json()).resolves.toEqual({
      assignment: { variant: "test", country: "IN" },
    });
  });

  it("keeps 503 failure responses uncached", async () => {
    mockEvaluate.mockRejectedValue(
      new Error("flag store unavailable") as never,
    );
    const { GET } = await import("../route");

    const response = await GET({} as NextRequest);

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });
});
