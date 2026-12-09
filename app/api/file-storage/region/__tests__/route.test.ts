/** @jest-environment node */
import { describe, expect, it, jest } from "@jest/globals";
import type { NextRequest } from "next/server";

const mockGetExecutionRegion = jest.fn(() => "eu-central-1");

jest.mock("@/lib/api/trigger-region", () => ({
  getExecutionRegionForVercelRequest: mockGetExecutionRegion,
}));

jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn((body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      headers: new Headers(init?.headers),
      json: async () => body,
    })),
  },
}));

describe("GET /api/file-storage/region", () => {
  it("returns the execution region with private 5-minute caching and Vary: Cookie", async () => {
    const { GET } = await import("../route");
    const response = await GET({} as NextRequest);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=300");
    expect(response.headers.get("Vary")).toBe("Cookie");
    await expect(response.json()).resolves.toEqual({ region: "eu-central-1" });
  });
});
