/** @jest-environment node */

import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest, NextResponse } from "next/server";

const mockRequireTeamOrg = jest.fn<any>();
const mockConvexQuery = jest.fn<any>();

jest.mock("../../../team-auth", () => ({
  requireTeamOrg: (...args: unknown[]) => mockRequireTeamOrg(...args),
}));

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({
    query: (...args: unknown[]) => mockConvexQuery(...args),
  }),
}));

const { GET } = require("../route");

describe("GET /api/team/extra-usage/status", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "test-service-key";
  });

  it("passes through team auth guard failures", async () => {
    mockRequireTeamOrg.mockResolvedValue({
      ok: false,
      response: NextResponse.json(
        { error: "Team subscription required" },
        { status: 403 },
      ),
    });

    const response = await GET(
      new NextRequest("http://localhost/api/team/extra-usage/status"),
    );

    expect(response.status).toBe(403);
    expect(mockConvexQuery).not.toHaveBeenCalled();
  });

  it("returns team pool status and caller-scoped member limits for non-admin members", async () => {
    mockRequireTeamOrg.mockResolvedValue({
      ok: true,
      organizationId: "org_1",
      userId: "user_member",
      membership: { role: { slug: "member" } },
    });
    mockConvexQuery.mockResolvedValue({
      enabled: true,
      balanceDollars: 42.5,
      balancePoints: 283_333,
      autoReloadEnabled: true,
      autoReloadOperationPending: false,
      memberDisabled: false,
      monthlyCapDollars: 200,
      monthlySpentDollars: 65,
      memberMonthlyLimitDollars: 50,
      memberMonthlySpentDollars: 12.25,
      monthlyRemainingDollars: 37.75,
    });

    const response = await GET(
      new NextRequest("http://localhost/api/team/extra-usage/status"),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toEqual({
      enabled: true,
      balanceDollars: 42.5,
      autoReloadEnabled: true,
      monthlyCapDollars: 200,
      monthlySpentDollars: 65,
      memberDisabled: false,
      memberMonthlyLimitDollars: 50,
      memberMonthlySpentDollars: 12.25,
      monthlyRemainingDollars: 37.75,
      isAdmin: false,
    });
    expect(body).not.toHaveProperty("members");
  });

  it("marks team admins with isAdmin: true and nulls optional unset caps", async () => {
    mockRequireTeamOrg.mockResolvedValue({
      ok: true,
      organizationId: "org_1",
      userId: "user_admin",
      membership: { role: { slug: "admin" } },
    });
    mockConvexQuery.mockResolvedValue({
      enabled: false,
      balanceDollars: 0,
      balancePoints: 0,
      autoReloadEnabled: false,
      autoReloadOperationPending: false,
      memberDisabled: false,
      monthlyCapDollars: undefined,
      monthlySpentDollars: 0,
      memberMonthlyLimitDollars: undefined,
      memberMonthlySpentDollars: 0,
      monthlyRemainingDollars: undefined,
    });

    const response = await GET(
      new NextRequest("http://localhost/api/team/extra-usage/status"),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      enabled: false,
      monthlyCapDollars: null,
      memberMonthlyLimitDollars: null,
      monthlyRemainingDollars: null,
      isAdmin: true,
    });
  });
});
