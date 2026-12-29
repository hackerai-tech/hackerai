import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { act, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import type { SubscriptionTier } from "@/types";

type Status = {
  monthlyStatusConfirmed: boolean;
  monthly: {
    remaining: number;
    limit: number;
    used: number;
    usagePercentage: number;
    resetTime: string | null;
  };
  monthlyBudgetUsd: number;
};

const mockGetStatus =
  jest.fn<(args: { subscription: SubscriptionTier }) => Promise<Status>>();
let mockDailyUsage: { date: string; costDollars: number }[] | undefined;
jest.mock("convex/react", () => ({
  useAction: () => mockGetStatus,
  useQuery: (_query: unknown, args: unknown) =>
    args === "skip" ? undefined : mockDailyUsage,
}));
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "test-user" }, loading: false }),
}));

const { IncludedUsageCard } = require("../IncludedUsageCard");

// Points are 1/10,000 of a dollar, so 400_000 renders as "$40.00".
const status = (remaining: number, limit = 500_000): Status => ({
  monthlyStatusConfirmed: true,
  monthly: {
    remaining,
    limit,
    used: limit - remaining,
    usagePercentage: ((limit - remaining) / limit) * 100,
    resetTime: null,
  },
  monthlyBudgetUsd: limit / 10_000,
});

const deferred = () => {
  let resolve!: (value: Status) => void;
  const promise = new Promise<Status>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const renderCard = (subscription: SubscriptionTier) => {
  const cache = new Map();
  const ui = (tier: SubscriptionTier) => (
    <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>
      <IncludedUsageCard subscription={tier} />
    </SWRConfig>
  );
  const view = render(ui(subscription));
  return {
    rerender: (tier: SubscriptionTier) => view.rerender(ui(tier)),
    unmount: view.unmount,
  };
};

describe("IncludedUsageCard", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDailyUsage = [{ date: "2026-11-30", costDollars: 1 }];
  });

  it("refreshes the balance when recorded usage changes the daily aggregate", async () => {
    mockGetStatus.mockResolvedValueOnce(status(400_000));
    const { rerender } = renderCard("pro");
    expect(await screen.findByText("$40.00")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "About included usage allowance" }),
    ).toBeInTheDocument();

    // A re-render with an unchanged aggregate must not trigger another fetch.
    mockDailyUsage = [{ date: "2026-11-30", costDollars: 1 }];
    await act(async () => rerender("pro"));
    expect(mockGetStatus).toHaveBeenCalledTimes(1);

    mockGetStatus.mockResolvedValueOnce(status(350_000));
    mockDailyUsage = [{ date: "2026-11-30", costDollars: 6 }];
    rerender("pro");

    expect(await screen.findByText("$35.00")).toBeInTheDocument();
    expect(screen.queryByText("$40.00")).not.toBeInTheDocument();
    expect(mockGetStatus).toHaveBeenCalledTimes(2);
  });

  it("keeps the new plan's balance when the previous plan's request finishes late", async () => {
    const proRequest = deferred();
    const ultraRequest = deferred();
    mockGetStatus
      .mockReturnValueOnce(proRequest.promise)
      .mockReturnValueOnce(ultraRequest.promise);

    const { rerender } = renderCard("pro");
    rerender("ultra");
    expect(mockGetStatus).toHaveBeenNthCalledWith(1, { subscription: "pro" });
    expect(mockGetStatus).toHaveBeenNthCalledWith(2, { subscription: "ultra" });

    await act(async () => ultraRequest.resolve(status(1_000_000, 2_000_000)));
    expect(await screen.findByText("$100.00")).toBeInTheDocument();

    await act(async () => proRequest.resolve(status(400_000)));
    expect(screen.getByText("$100.00")).toBeInTheDocument();
    expect(screen.queryByText("$40.00")).not.toBeInTheDocument();
  });

  it("resumes polling after three failed requests without an aggregate change", async () => {
    jest.useFakeTimers();
    const retryJitter = jest.spyOn(Math, "random").mockReturnValue(0.5);
    const logError = jest.spyOn(console, "error").mockImplementation(() => {});
    const refreshError = new Error("Temporary balance service error");
    mockGetStatus
      .mockResolvedValueOnce(status(400_000))
      .mockRejectedValueOnce(refreshError)
      .mockRejectedValueOnce(refreshError)
      .mockRejectedValueOnce(refreshError)
      .mockResolvedValueOnce(status(350_000))
      .mockResolvedValueOnce(status(300_000));
    const { unmount } = renderCard("pro");

    try {
      await act(() => jest.advanceTimersByTimeAsync(0));
      expect(screen.getByText("$40.00")).toBeInTheDocument();

      await act(() => jest.advanceTimersByTimeAsync(60_000));
      expect(logError).toHaveBeenCalledWith(
        "Failed to fetch token usage:",
        refreshError,
      );
      expect(screen.getByText("$40.00")).toBeInTheDocument();

      // The next two attempts fail after backoffs of 10 and 20 seconds.
      await act(() => jest.advanceTimersByTimeAsync(30_000));
      expect(logError).toHaveBeenCalledTimes(3);
      expect(screen.getByText("$40.00")).toBeInTheDocument();

      await act(() => jest.advanceTimersByTimeAsync(40_000));
      expect(screen.getByText("$35.00")).toBeInTheDocument();

      await act(() => jest.advanceTimersByTimeAsync(50_000));
      expect(screen.getByText("$30.00")).toBeInTheDocument();
      expect(mockGetStatus).toHaveBeenCalledTimes(6);
    } finally {
      unmount();
      logError.mockRestore();
      retryJitter.mockRestore();
      jest.useRealTimers();
    }
  });

  it("refreshes the last balance when the connection returns", async () => {
    mockGetStatus.mockResolvedValueOnce(status(400_000));
    renderCard("pro");
    expect(await screen.findByText("$40.00")).toBeInTheDocument();

    mockGetStatus.mockResolvedValueOnce(status(350_000));
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
      window.dispatchEvent(new Event("online"));
    });

    expect(await screen.findByText("$35.00")).toBeInTheDocument();
    expect(mockGetStatus).toHaveBeenCalledTimes(2);
  });

  it("preserves the last confirmed balance when a refresh returns an unconfirmed fallback", async () => {
    jest.useFakeTimers();
    const logError = jest.spyOn(console, "error").mockImplementation(() => {});
    mockGetStatus
      .mockResolvedValueOnce(status(400_000))
      .mockResolvedValueOnce({
        ...status(500_000),
        monthlyStatusConfirmed: false,
      })
      .mockResolvedValueOnce(status(350_000));
    const { unmount } = renderCard("pro");

    try {
      await act(() => jest.advanceTimersByTimeAsync(0));
      expect(screen.getByText("$40.00")).toBeInTheDocument();

      await act(() => jest.advanceTimersByTimeAsync(60_000));
      expect(mockGetStatus).toHaveBeenCalledTimes(2);
      expect(screen.getByText("$40.00")).toBeInTheDocument();

      await act(() => jest.advanceTimersByTimeAsync(30_000));
      expect(mockGetStatus).toHaveBeenCalledTimes(3);
      expect(screen.getByText("$35.00")).toBeInTheDocument();
    } finally {
      unmount();
      logError.mockRestore();
      jest.useRealTimers();
    }
  });

  it("keeps the load error visible while a retry is pending", async () => {
    jest.useFakeTimers();
    const retryJitter = jest.spyOn(Math, "random").mockReturnValue(0.5);
    const logError = jest.spyOn(console, "error").mockImplementation(() => {});
    const retry = deferred();
    mockGetStatus
      .mockRejectedValueOnce(new Error("Temporary balance service error"))
      .mockReturnValueOnce(retry.promise);
    const { unmount } = renderCard("pro");

    try {
      expect(screen.getByText("Loading...")).toBeInTheDocument();
      await act(() => jest.advanceTimersByTimeAsync(0));
      expect(screen.getByText("Unable to load usage.")).toBeInTheDocument();

      await act(() => jest.advanceTimersByTimeAsync(60_000));
      expect(mockGetStatus).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Unable to load usage.")).toBeInTheDocument();
      expect(screen.queryByText("Loading...")).not.toBeInTheDocument();

      await act(async () => retry.resolve(status(350_000)));
      expect(screen.getByText("$35.00")).toBeInTheDocument();
      expect(
        screen.queryByText("Unable to load usage."),
      ).not.toBeInTheDocument();
    } finally {
      unmount();
      retryJitter.mockRestore();
      logError.mockRestore();
      jest.useRealTimers();
    }
  });

  it("does not request a paid balance for Free", () => {
    renderCard("free");

    expect(screen.getByText("Unable to load usage.")).toBeInTheDocument();
    expect(mockGetStatus).not.toHaveBeenCalled();
  });
});
