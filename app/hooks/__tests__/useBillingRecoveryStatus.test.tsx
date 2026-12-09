import React from "react";
import { act, renderHook } from "@testing-library/react";
import { SWRConfig } from "swr";
import {
  ACTIVE_BILLING_ISSUE_FOCUS_THROTTLE_MS,
  HEALTHY_BILLING_FOCUS_THROTTLE_MS,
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
});
