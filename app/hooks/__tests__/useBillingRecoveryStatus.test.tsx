import React from "react";
import { act, renderHook } from "@testing-library/react";
import { SWRConfig } from "swr";
import {
  ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS,
  HEALTHY_BILLING_FOCUS_THROTTLE_MS,
  useBillingRecoveryStatus,
  useChatBillingRecoveryStatus,
} from "../useBillingRecoveryStatus";
import { getSubscriptionCancellationStatus } from "@/lib/billing/client";
import type { SubscriptionCancellationStatus } from "@/lib/billing/api-types";

let mockAuth = {
  user: { id: "user_1" } as { id: string } | null,
  organizationId: "org_1" as string | undefined,
  loading: false,
};

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => mockAuth,
}));

jest.mock("@/lib/billing/client", () => ({
  ...jest.requireActual("@/lib/billing/client"),
  getSubscriptionCancellationStatus: jest.fn(),
}));

const statusMock = jest.mocked(getSubscriptionCancellationStatus);

const healthyStatus: SubscriptionCancellationStatus = {
  hasActiveSubscription: true,
  cancelAtPeriodEnd: false,
  subscriptionStatus: "active",
};

const activeIssueStatus: SubscriptionCancellationStatus = {
  hasActiveSubscription: true,
  cancelAtPeriodEnd: false,
  subscriptionStatus: "past_due",
  renewalPaymentRequired: true,
  latestInvoiceId: "in_due",
};

const createWrapper = () => {
  const provider = () => new Map();
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <SWRConfig value={{ provider }}>{children}</SWRConfig>;
  };
};

describe("useChatBillingRecoveryStatus focus throttling and fresh bypass", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockAuth = {
      user: { id: "user_1" },
      organizationId: "org_1",
      loading: false,
    };
    window.history.replaceState(null, "", "/c/chat-1");
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("throttles healthy focus revalidation for 30 minutes instead of 5 minutes", async () => {
    statusMock.mockResolvedValue(healthyStatus);

    const { unmount } = renderHook(
      () =>
        useChatBillingRecoveryStatus(true, {
          minIntervalMs: HEALTHY_BILLING_FOCUS_THROTTLE_MS,
        }),
      { wrapper: createWrapper() },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(1);
    expect(statusMock).toHaveBeenLastCalledWith(undefined);

    // Focuses at 5m, 15m, and 29m59s stay throttled.
    for (const stepMs of [5 * 60_000, 10 * 60_000, 14 * 60_000 + 59_000]) {
      await act(async () => {
        jest.advanceTimersByTime(stepMs);
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
      });
    }
    expect(statusMock).toHaveBeenCalledTimes(1);

    // After 30 minutes, focus revalidates once.
    await act(async () => {
      jest.advanceTimersByTime(1_000);
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("keeps 30s fresh focus revalidation while an active payment issue is displayed", async () => {
    statusMock.mockResolvedValue(activeIssueStatus);

    const { unmount } = renderHook(
      () =>
        useChatBillingRecoveryStatus(true, {
          minIntervalMs: HEALTHY_BILLING_FOCUS_THROTTLE_MS,
        }),
      { wrapper: createWrapper() },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(1);

    // Within 30s, focus is still deduped.
    await act(async () => {
      jest.advanceTimersByTime(ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS - 1_000);
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(1);

    // At 30s, an active payment issue bypasses the 30-min healthy throttle and requests fresh=1.
    await act(async () => {
      jest.advanceTimersByTime(1_000);
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(2);
    expect(statusMock).toHaveBeenLastCalledWith({ fresh: true });
    unmount();
  });

  it.each(["/?billing-recovery-return=1", "/c/chat-1?refresh=entitlements"])(
    "immediately refreshes with fresh=1 when %s is present",
    async (url) => {
      window.history.replaceState(null, "", url);
      statusMock.mockResolvedValue(healthyStatus);

      const { unmount } = renderHook(
        () =>
          useChatBillingRecoveryStatus(true, {
            minIntervalMs: HEALTHY_BILLING_FOCUS_THROTTLE_MS,
          }),
        { wrapper: createWrapper() },
      );

      await act(async () => {
        await Promise.resolve();
      });
      expect(statusMock).toHaveBeenCalledTimes(1);
      expect(statusMock).toHaveBeenLastCalledWith({ fresh: true });

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
      });
      expect(statusMock).toHaveBeenCalledTimes(2);
      expect(statusMock).toHaveBeenLastCalledWith({ fresh: true });
      unmount();
    },
  );

  it("uses the short 30s recovery throttle on focus after a failed status request", async () => {
    statusMock
      .mockRejectedValueOnce(new Error("Stripe timeout"))
      .mockResolvedValue(healthyStatus);

    const { unmount } = renderHook(() => useBillingRecoveryStatus(true), {
      wrapper: createWrapper(),
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(1);

    // Focus before 30s stays throttled.
    await act(async () => {
      jest.advanceTimersByTime(ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS - 1_000);
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(1);

    // Focus at 30s retries with fresh=1 instead of waiting 30 minutes.
    await act(async () => {
      jest.advanceTimersByTime(1_000);
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(2);
    expect(statusMock).toHaveBeenLastCalledWith({ fresh: true });
    unmount();
  });

  it("rechecks fresh at 30s when an active subscription's upgrade lookup failed", async () => {
    // The status itself loaded; only the pending-upgrade lookup was transient.
    statusMock
      .mockResolvedValueOnce({
        ...healthyStatus,
        upgradeLookupUnavailable: true,
      })
      .mockResolvedValue(healthyStatus);

    const { unmount } = renderHook(
      () =>
        useChatBillingRecoveryStatus(true, {
          minIntervalMs: HEALTHY_BILLING_FOCUS_THROTTLE_MS,
        }),
      { wrapper: createWrapper() },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(1);

    // Not treated as confirmed healthy, so it does not wait 30 minutes.
    await act(async () => {
      jest.advanceTimersByTime(ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS);
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(2);
    expect(statusMock).toHaveBeenLastCalledWith({ fresh: true });
    unmount();
  });

  it("revalidates a cached active payment notice within 30s on remount while keeping healthy remounts throttled for 30m", async () => {
    const sharedCache = new Map();
    const SharedWrapper = ({ children }: { children: React.ReactNode }) => (
      <SWRConfig value={{ provider: () => sharedCache }}>{children}</SWRConfig>
    );

    // Active payment issue: navigating away and remounting after 30s refreshes with fresh=1.
    statusMock
      .mockResolvedValueOnce(activeIssueStatus)
      .mockResolvedValueOnce(healthyStatus);

    const first = renderHook(
      () =>
        useChatBillingRecoveryStatus(true, {
          minIntervalMs: HEALTHY_BILLING_FOCUS_THROTTLE_MS,
        }),
      { wrapper: SharedWrapper },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(1);
    first.unmount();

    // Return to chat after 45s (well inside 30m, past 30s active window).
    jest.advanceTimersByTime(ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS + 15_000);
    const second = renderHook(
      () =>
        useChatBillingRecoveryStatus(true, {
          minIntervalMs: HEALTHY_BILLING_FOCUS_THROTTLE_MS,
        }),
      { wrapper: SharedWrapper },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(2);
    expect(statusMock).toHaveBeenLastCalledWith({ fresh: true });
    expect(second.result.current.data).toEqual(healthyStatus);
    second.unmount();

    // Now cached as confirmed healthy: remounting 5 minutes later stays throttled.
    jest.advanceTimersByTime(5 * 60_000);
    const third = renderHook(
      () =>
        useChatBillingRecoveryStatus(true, {
          minIntervalMs: HEALTHY_BILLING_FOCUS_THROTTLE_MS,
        }),
      { wrapper: SharedWrapper },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(statusMock).toHaveBeenCalledTimes(2);
    third.unmount();
  });
});
