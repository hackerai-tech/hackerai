import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SWRConfig } from "swr";
import type { SubscriptionCancellationStatus } from "@/lib/billing/api-types";

const mockCapture = jest.fn<(...args: unknown[]) => void>();
const mockQueued = jest.fn();
const mockGetImmediate = jest.fn<() => Promise<unknown>>();
const mockHandleUpgrade =
  jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>();
const mockStatus = jest.fn<() => Promise<SubscriptionCancellationStatus>>();
let mockTauri = false;
let mockAuth: {
  user: { id: string } | null;
  organizationId?: string;
  loading: boolean;
} = { user: null, loading: false };
let mockGlobal = {
  subscription: "free",
  chatModeAccessResolved: true,
  isCheckingProPlan: false,
  teamPricingDialogOpen: false,
};

jest.mock("@/lib/actions/checkout-auth-recovery", () => ({
  getCheckoutAuthRecovery: jest.fn(async () => null),
  getImmediateCheckoutAuthRecovery: () => mockGetImmediate(),
}));
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: (...args: unknown[]) => mockCapture(...args),
  captureQueuedAuthenticatedEvent: (args: {
    event: string;
    properties: Record<string, unknown>;
    dedupeKey: string;
    userId?: string;
    sendInstantly?: boolean;
  }) => {
    mockQueued(args);
    return mockCapture(args.event, args.properties);
  },
}));
jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: () => mockTauri,
}));
jest.mock("@/app/hooks/useUpgrade", () => ({
  useUpgrade: () => ({
    upgradeLoading: false,
    handleUpgrade: (...args: unknown[]) => mockHandleUpgrade(...args),
  }),
}));
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => mockAuth,
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => mockGlobal,
}));
jest.mock("@/lib/billing/client", () => ({
  ...jest.requireActual("@/lib/billing/client"),
  getSubscriptionCancellationStatus: () => mockStatus(),
}));

const { ImmediateCheckoutNotice } =
  require("../ImmediateCheckoutNotice") as typeof import("../ImmediateCheckoutNotice");

// Synthetic free account returning from a checkout its bank did not verify.
const offer = {
  immediate: true,
  variant: "test",
  plan: "pro-monthly-plan",
  amountCents: 2900,
  attempt: "i.synthetic_attempt_token_aaaaaaaaaaaaaaaaaaaaaaaaaaa",
  status: "open",
};
const freeBilling: SubscriptionCancellationStatus = {
  billingAccountAvailable: true,
  hasActiveSubscription: false,
  cancelAtPeriodEnd: false,
};

let userSeq = 0;
function newUser() {
  // The lookup cache is per tab and account; a fresh account isolates tests.
  userSeq += 1;
  mockAuth = {
    user: { id: `user_${userSeq}` },
    organizationId: `org_${userSeq}`,
    loading: false,
  };
}

const notice = (props: { actionDisabled?: boolean; suppressed?: boolean }) => (
  <ImmediateCheckoutNotice
    actionDisabled={props.actionDisabled ?? false}
    suppressed={props.suppressed ?? false}
  />
);
const cache = () => new Map();
function setup(props: { actionDisabled?: boolean; suppressed?: boolean } = {}) {
  const provider = cache();
  const view = render(
    <SWRConfig value={{ provider: () => provider }}>{notice(props)}</SWRConfig>,
  );
  return {
    ...view,
    rerenderWith: (next: typeof props) =>
      view.rerender(
        <SWRConfig value={{ provider: () => provider }}>
          {notice(next)}
        </SWRConfig>,
      ),
  };
}
const action = () =>
  screen.queryByRole("button", { name: /Verify or change card|Opening/ });
const events = (name: string) =>
  mockCapture.mock.calls.filter(([event]) => event === name);
const settle = () => act(async () => {});

beforeEach(() => {
  jest.clearAllMocks();
  newUser();
  mockTauri = false;
  mockGlobal = {
    subscription: "free",
    chatModeAccessResolved: true,
    isCheckingProPlan: false,
    teamPricingDialogOpen: false,
  };
  mockStatus.mockResolvedValue(freeBilling);
  mockGetImmediate.mockResolvedValue(offer);
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/c/chat-1");
});

describe("ImmediateCheckoutNotice", () => {
  it("offers the same plan and price and opens checkout only on click", async () => {
    mockHandleUpgrade.mockResolvedValue({
      openedInBrowser: false,
      navigationStarted: true,
    });
    setup();
    expect(
      await screen.findByText("Your bank needs to verify your Pro payment."),
    ).toBeInTheDocument();
    expect(screen.getByText("$29 USD / month")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Hide payment verification notice" }),
    ).toBeInTheDocument();
    expect(mockHandleUpgrade).not.toHaveBeenCalled();

    await userEvent.click(action()!);
    expect(mockHandleUpgrade).toHaveBeenCalledTimes(1);
    expect(mockHandleUpgrade).toHaveBeenCalledWith(
      "pro-monthly-plan",
      undefined,
      undefined,
      "free",
      {
        source: "checkout_auth_immediate",
        surface: "chat_notice",
        authRecoveryAttempt: offer.attempt,
      },
    );
    expect(action()).toHaveTextContent("Opening…");
    expect(action()).toBeDisabled();

    const props = {
      surface: "chat_notice",
      requested_plan: "pro-monthly-plan",
      checkout_status: "open",
    };
    expect(events("checkout_auth_immediate_return")).toEqual([
      [
        "checkout_auth_immediate_return",
        {
          "$feature/checkout-auth-immediate": "test",
          variant: "test",
          ...props,
        },
      ],
    ]);
    expect(events("checkout_auth_immediate_shown")).toEqual([
      ["checkout_auth_immediate_shown", props],
    ]);
    expect(events("checkout_auth_immediate_clicked")).toEqual([
      ["checkout_auth_immediate_clicked", props],
    ]);
    expect(mockQueued.mock.calls.map(([args]) => args)).toEqual([
      {
        event: "checkout_auth_immediate_return",
        properties: {
          "$feature/checkout-auth-immediate": "test",
          variant: "test",
          ...props,
        },
        dedupeKey: `chat_notice:${offer.attempt}`,
        userId: mockAuth.user?.id,
      },
      {
        event: "checkout_auth_immediate_shown",
        properties: props,
        dedupeKey: `chat_notice:${offer.attempt}`,
        userId: mockAuth.user?.id,
      },
      {
        event: "checkout_auth_immediate_clicked",
        properties: props,
        dedupeKey: `chat_notice:${offer.attempt}`,
        sendInstantly: true,
        userId: mockAuth.user?.id,
      },
    ]);
    expect(JSON.stringify(mockCapture.mock.calls)).not.toContain(
      "synthetic_attempt",
    );
  });

  it("records the control return without showing anything", async () => {
    mockGetImmediate.mockResolvedValue({ ...offer, variant: "control" });
    setup();
    await waitFor(() =>
      expect(events("checkout_auth_immediate_return")).toHaveLength(1),
    );
    expect(events("checkout_auth_immediate_return")[0][1]).toMatchObject({
      variant: "control",
      surface: "chat_notice",
    });
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
    expect(events("checkout_auth_immediate_shown")).toHaveLength(0);
  });

  it("stays out of the way while pricing is open and returns after it closes", async () => {
    window.history.replaceState(null, "", "/c/chat-1#pricing");
    setup();
    await waitFor(() => expect(mockGetImmediate).toHaveBeenCalled());
    await settle();
    expect(action()).not.toBeInTheDocument();
    expect(events("checkout_auth_immediate_return")).toHaveLength(0);

    await act(async () => {
      window.history.replaceState(null, "", "/c/chat-1");
      window.dispatchEvent(new Event("hashchange"));
    });
    expect(await screen.findByRole("region")).toBeInTheDocument();
    expect(events("checkout_auth_immediate_return")).toHaveLength(1);
  });

  it("hides a dismissed offer across chats but shows a new attempt", async () => {
    const first = setup();
    await userEvent.click(
      await screen.findByRole("button", {
        name: "Hide payment verification notice",
      }),
    );
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
    first.unmount();

    // Another chat in the same tab reuses the answer and keeps it hidden.
    const second = setup();
    await settle();
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
    expect(mockGetImmediate).toHaveBeenCalledTimes(1);
    second.unmount();

    mockGetImmediate.mockResolvedValue({
      ...offer,
      attempt: "i.synthetic_attempt_token_bbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    setup();
    await settle();
    await settle();
    // Still the cached, dismissed attempt until a back/forward return rechecks.
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
    await act(async () => {
      window.dispatchEvent(
        Object.assign(new Event("pageshow"), { persisted: true }),
      );
    });
    expect(await screen.findByRole("region")).toBeInTheDocument();
    expect(mockGetImmediate).toHaveBeenCalledTimes(2);
  });

  it("holds the action while chat work is in flight without hiding the notice", async () => {
    const view = setup({ actionDisabled: true });
    await screen.findByRole("region");
    expect(action()).toBeDisabled();
    expect(action()).toHaveAttribute(
      "title",
      "Available when the response finishes",
    );
    await userEvent.click(action()!);
    expect(mockHandleUpgrade).not.toHaveBeenCalled();

    view.rerenderWith({ actionDisabled: false });
    expect(action()).toBeEnabled();
  });

  it.each([
    [
      "a paid plan",
      () => (mockGlobal = { ...mockGlobal, subscription: "pro" }),
    ],
    ["Desktop", () => (mockTauri = true)],
    [
      "a free account with no checkout history",
      () =>
        mockStatus.mockResolvedValue({
          ...freeBilling,
          billingAccountAvailable: false,
        }),
    ],
    [
      "a plan still resolving",
      () => (mockGlobal = { ...mockGlobal, isCheckingProPlan: true }),
    ],
    [
      "a billing issue",
      () =>
        mockStatus.mockResolvedValue({
          ...freeBilling,
          checkoutRequiresReview: true,
        }),
    ],
    [
      "an active subscription in billing",
      () =>
        mockStatus.mockResolvedValue({
          ...freeBilling,
          hasActiveSubscription: true,
          subscriptionStatus: "active",
        }),
    ],
  ])("makes no lookup for %s", async (_label, arrange) => {
    arrange();
    setup();
    await settle();
    await settle();
    expect(mockGetImmediate).not.toHaveBeenCalled();
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });

  it("stays hidden while a blocking billing surface owns the chat", async () => {
    setup({ suppressed: true });
    await waitFor(() => expect(mockGetImmediate).toHaveBeenCalled());
    await settle();
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it.each([
    ["the pricing offer", { ...offer, immediate: undefined }],
    ["an expired checkout", { ...offer, status: "expired" }],
    ["an annual plan", { ...offer, plan: "pro-yearly-plan" }],
  ])("ignores %s", async (_label, value) => {
    mockGetImmediate.mockResolvedValue(value);
    setup();
    await waitFor(() => expect(mockGetImmediate).toHaveBeenCalled());
    await settle();
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it("follows up a bounded number of times after a quick return from Stripe", async () => {
    jest.useFakeTimers();
    try {
      const { rememberCheckoutNavigation } =
        await import("@/lib/billing/checkout-navigation-guard");
      rememberCheckoutNavigation({
        attemptId: "ca_return_123",
        plan: "pro-monthly-plan",
        startedAt: Date.now(),
      });
      mockGetImmediate.mockResolvedValue(null);
      setup();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(mockGetImmediate).toHaveBeenCalledTimes(1);

      // The failure webhook lands before the second follow-up.
      mockGetImmediate.mockResolvedValue(offer);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(4_000);
      });
      expect(screen.getByRole("region")).toBeInTheDocument();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(60_000);
      });
      expect(mockGetImmediate).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it("detects a first checkout when Back restores pre-checkout billing data", async () => {
    const { rememberCheckoutNavigation } =
      await import("@/lib/billing/checkout-navigation-guard");
    mockStatus.mockResolvedValue({
      ...freeBilling,
      billingAccountAvailable: false,
    });
    setup();
    await settle();
    expect(mockGetImmediate).not.toHaveBeenCalled();

    rememberCheckoutNavigation({
      attemptId: "ca_first_checkout",
      plan: "pro-monthly-plan",
      startedAt: Date.now(),
    });
    await act(async () => {
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: true }),
      );
    });
    expect(action()).toBeEnabled();
  });

  it("finds a delayed failure on a later Back return without another focus", async () => {
    jest.useFakeTimers();
    try {
      const { rememberCheckoutNavigation } =
        await import("@/lib/billing/checkout-navigation-guard");
      const navigate = (attemptId: string) =>
        rememberCheckoutNavigation({
          attemptId,
          plan: "pro-monthly-plan",
          startedAt: Date.now(),
        });
      navigate("ca_first_return");
      mockGetImmediate.mockResolvedValue(null);
      setup();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      expect(mockGetImmediate).toHaveBeenCalledTimes(3);

      // The same tab is restored before Stripe reports the next failure.
      navigate("ca_next_return");
      await act(async () => {
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true }),
        );
      });
      expect(mockGetImmediate).toHaveBeenCalledTimes(4);
      expect(action()).not.toBeInTheDocument();
      mockGetImmediate.mockResolvedValue(offer);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(4_000);
      });
      expect(action()).toBeEnabled();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_000);
      });
      expect(mockGetImmediate).toHaveBeenCalledTimes(5);
      expect(mockHandleUpgrade).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not follow up without a recent checkout navigation", async () => {
    jest.useFakeTimers();
    try {
      mockGetImmediate.mockResolvedValue(null);
      setup();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_000);
      });
      expect(mockGetImmediate).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("rechecks a visible offer on refocus and hides it once it is settled", async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
    try {
      setup();
      await screen.findByRole("region");

      // An immediate refocus reuses the fresh answer.
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(mockGetImmediate).toHaveBeenCalledTimes(1);

      mockGetImmediate.mockResolvedValue(null);
      now += 11_000;
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() =>
        expect(screen.queryByRole("region")).not.toBeInTheDocument(),
      );
      expect(mockGetImmediate).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("explains a checkout the server no longer allows instead of retrying", async () => {
    mockHandleUpgrade.mockResolvedValue({
      openedInBrowser: false,
      authRecoveryStale: true,
    });
    setup();
    await userEvent.click(
      await screen.findByRole("button", { name: /Verify or change card/ }),
    );
    expect(
      await screen.findByText("This checkout can’t be resumed."),
    ).toBeInTheDocument();
    expect(action()).not.toBeInTheDocument();
    expect(mockHandleUpgrade).toHaveBeenCalledTimes(1);
  });

  it("offers the action again after a checkout error", async () => {
    mockHandleUpgrade.mockResolvedValue({ openedInBrowser: false });
    setup();
    await userEvent.click(
      await screen.findByRole("button", { name: /Verify or change card/ }),
    );
    await waitFor(() => expect(action()).toBeEnabled());
    expect(action()).toHaveTextContent("Verify or change card");
  });

  it("never shows one account's offer to another account", async () => {
    const view = setup();
    await screen.findByRole("region");
    mockGetImmediate.mockResolvedValue(null);
    newUser();
    view.rerenderWith({});
    await waitFor(() =>
      expect(screen.queryByRole("region")).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(mockGetImmediate).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });
});
