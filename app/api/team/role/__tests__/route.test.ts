import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockRequireTeamOrg = jest.fn();

jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn((body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      headers: new Headers(init?.headers),
      json: async () => body,
    })),
  },
}));

jest.mock("../../team-auth", () => ({
  requireTeamOrg: mockRequireTeamOrg,
}));

const { GET } = require("../route") as typeof import("../route");

describe("GET /api/team/role", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns isAdmin: true with private no-store caching for team admins", async () => {
    mockRequireTeamOrg.mockResolvedValue({
      ok: true,
      userId: "user_admin",
      organizationId: "org_team",
      membership: { role: { slug: "admin" } },
    } as never);

    const response = (await GET({} as never)) as unknown as {
      status: number;
      headers: Headers;
      json: () => Promise<unknown>;
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ isAdmin: true });
  });

  it("returns isAdmin: false for non-admin team members", async () => {
    mockRequireTeamOrg.mockResolvedValue({
      ok: true,
      userId: "user_member",
      organizationId: "org_team",
      membership: { role: { slug: "member" } },
    } as never);

    const response = (await GET({} as never)) as unknown as {
      status: number;
      json: () => Promise<unknown>;
    };

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ isAdmin: false });
  });

  it("returns the requireTeamOrg guard response for unauthorized callers", async () => {
    const guardResponse = {
      status: 403,
      json: async () => ({ error: "Team subscription required" }),
    };
    mockRequireTeamOrg.mockResolvedValue({
      ok: false,
      response: guardResponse,
    } as never);

    const response = await GET({} as never);
    expect(response).toBe(guardResponse);
  });

  it("returns a sanitized 500 without leaking lookup error details", async () => {
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const lookupError = new Error("WorkOS membership org_secret user_secret");
    mockRequireTeamOrg.mockRejectedValue(lookupError as never);

    try {
      const response = (await GET({} as never)) as unknown as {
        status: number;
        headers: Headers;
        json: () => Promise<unknown>;
      };

      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({
        error: "Failed to check team role",
      });
      expect(consoleError).toHaveBeenCalledWith(
        "Failed to check team role:",
        lookupError,
      );
    } finally {
      consoleError.mockRestore();
    }
  });
});
