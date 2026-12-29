import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { act, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import type { SubscriptionTier } from "@/types";
import type { TeamExtraUsageStatusResponse } from "@/app/api/team/extra-usage/status/route";

const mockUseQuery = jest.fn<any>();
const mockOpenSettingsDialog = jest.fn();

jest.mock("convex/react", () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
}));

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "user_1" }, loading: false }),
}));

jest.mock("@/lib/utils/settings-dialog", () => ({
  openSettingsDialog: (...args: unknown[]) => mockOpenSettingsDialog(...args),
}));

const { OnDemandUsageCard } = require("../OnDemandUsageCard");

const renderCard = (subscription: SubscriptionTier) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <OnDemandUsageCard subscription={subscription} />
    </SWRConfig>,
  );

describe("OnDemandUsageCard", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn() as any;
  });

  it("queries team status endpoint and skips personal Convex queries for team accounts", async () => {
    const teamPayload: TeamExtraUsageStatusResponse = {
      enabled: true,
      balanceDollars: 85.5,
      autoReloadEnabled: true,
      monthlyCapDollars: 300,
      monthlySpentDollars: 120,
      memberDisabled: false,
      memberMonthlyLimitDollars: 50,
      memberMonthlySpentDollars: 14.25,
      isAdmin: false,
    };
    (global.fetch as jest.Mock<any>).mockResolvedValue({
      ok: true,
      json: async () => teamPayload,
    });

    renderCard("team");

    expect(await screen.findByText("$14.25")).toBeInTheDocument();
    expect(screen.getByText("/ $50.00")).toBeInTheDocument();
    expect(screen.getByText(/Team pool: \$85\.50 balance/)).toBeInTheDocument();
    expect(screen.getByText(/Auto-reload on/)).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledWith("/api/team/extra-usage/status", {
      cache: "no-store",
    });
    for (const call of mockUseQuery.mock.calls) {
      expect(call[1]).toBe("skip");
    }
  });

  it("shows paused status when a team admin has paused the member", async () => {
    const teamPayload: TeamExtraUsageStatusResponse = {
      enabled: true,
      balanceDollars: 40,
      autoReloadEnabled: false,
      monthlyCapDollars: null,
      monthlySpentDollars: 0,
      memberDisabled: true,
      memberMonthlyLimitDollars: null,
      memberMonthlySpentDollars: 0,
      isAdmin: false,
    };
    (global.fetch as jest.Mock<any>).mockResolvedValue({
      ok: true,
      json: async () => teamPayload,
    });

    renderCard("team");

    expect(await screen.findByText("Paused")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Your team admin has paused your access to team extra usage.",
      ),
    ).toBeInTheDocument();
  });

  it("hides Set Limit for non-admin team members when team extra usage is off", async () => {
    const teamPayload: TeamExtraUsageStatusResponse = {
      enabled: false,
      balanceDollars: 0,
      autoReloadEnabled: false,
      monthlyCapDollars: null,
      monthlySpentDollars: 0,
      memberDisabled: false,
      memberMonthlyLimitDollars: null,
      memberMonthlySpentDollars: 0,
      isAdmin: false,
    };
    (global.fetch as jest.Mock<any>).mockResolvedValue({
      ok: true,
      json: async () => teamPayload,
    });

    renderCard("team");

    expect(
      await screen.findByText("Managed by your team admin."),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Set up team extra usage/i }),
    ).not.toBeInTheDocument();
  });

  it("keeps the team load error visible while a retry is pending", async () => {
    jest.useFakeTimers();
    const retryJitter = jest.spyOn(Math, "random").mockReturnValue(0.5);
    const logError = jest.spyOn(console, "error").mockImplementation(() => {});
    (global.fetch as jest.Mock<any>)
      .mockResolvedValueOnce({ ok: false })
      .mockReturnValueOnce(new Promise(() => {}));
    const { unmount } = renderCard("team");

    try {
      expect(screen.getByText("Loading...")).toBeInTheDocument();
      await act(() => jest.advanceTimersByTimeAsync(0));
      expect(
        screen.getByText("Unable to load team extra usage."),
      ).toBeInTheDocument();

      await act(() => jest.advanceTimersByTimeAsync(60_000));
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(
        screen.getByText("Unable to load team extra usage."),
      ).toBeInTheDocument();
      expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
    } finally {
      unmount();
      retryJitter.mockRestore();
      logError.mockRestore();
      jest.useRealTimers();
    }
  });

  it("renders personal Convex extra usage without calling the team status route on Pro", () => {
    mockUseQuery
      .mockReturnValueOnce({
        monthlyCapDollars: 25,
        monthlySpentDollars: 7.5,
        balanceDollars: 18,
        autoReloadEnabled: false,
      })
      .mockReturnValueOnce({
        extra_usage_enabled: true,
      });

    renderCard("pro");

    expect(screen.getByText("$7.50")).toBeInTheDocument();
    expect(screen.getByText("/ $25.00")).toBeInTheDocument();
    expect(screen.getByText("$18.00 balance")).toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
