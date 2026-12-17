import "@testing-library/jest-dom";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

const mockHandleUpgrade = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockFetch = jest.fn();
const mockClearBillingReview = jest.fn();
const mockCapture = jest.fn();
const mockGetCheckoutAuthRecovery = jest.fn<() => Promise<unknown>>();
let mockBillingReviewRequired = false;
let mockAuthLoading = false;
let mockSubscription = "free";
let mockUser: { id: string } | null = { id: "user_free" };
let mockOrganizationId: string | undefined;
let mockIsTauri = false;
let mockBilling = {
  data: { hasActiveSubscription: false, cancelAtPeriodEnd: false } as
    | import("@/lib/billing/api-types").SubscriptionCancellationStatus
    | undefined,
  isLoading: false,
  error: undefined as Error | undefined,
  mutate: jest.fn(),
};

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({
    user: mockUser,
    organizationId: mockOrganizationId,
    loading: mockAuthLoading,
  }),
}));
// The server action is the network boundary; the exposure helper stays real.
jest.mock("@/lib/actions/checkout-auth-recovery", () => ({
  getCheckoutAuthRecovery: () => mockGetCheckoutAuthRecovery(),
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    subscription: mockSubscription,
    isCheckingProPlan: false,
    setTeamPricingDialogOpen: jest.fn(),
  }),
}));
jest.mock("@/app/hooks/useUpgrade", () => ({
  useUpgrade: () => ({
    upgradeLoading: false,
    handleUpgrade: mockHandleUpgrade,
    billingReviewRequired: mockBillingReviewRequired,
    clearBillingReview: mockClearBillingReview,
  }),
}));
jest.mock("@/app/hooks/useBillingRecoveryStatus", () => ({
  useBillingRecoveryStatus: () => mockBilling,
}));

jest.mock("@/app/hooks/useTauri", () => ({
  navigateToAuth: jest.fn(),
  isTauriEnvironment: () => mockIsTauri,
}));
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: (...args: unknown[]) => mockCapture(...args),
  captureQueuedAuthenticatedEvent: jest.fn(),
  captureUpgradeCtaImpression: jest.fn(),
  getPermittedAnalyticsUserId: () => null,
  subscribeAuthenticatedAnalytics: () => () => {},
}));
jest.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <>{children}</> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children: React.ReactNode }) => (
    <h2>{children}</h2>
  ),
}));
jest.mock("../BillingFrequencySelector", () => ({
  __esModule: true,
  default: ({
    onChange,
  }: {
    onChange: (value: "monthly" | "yearly") => void;
  }) => <button onClick={() => onChange("yearly")}>Yearly</button>,
}));
jest.mock("../UpgradeConfirmationDialog", () => ({
  __esModule: true,
  default: ({
    isOpen,
    annualSwitch,
    targetPlan,
  }: {
    isOpen: boolean;
    annualSwitch?: boolean;
    targetPlan: string;
  }) =>
    isOpen ? (
      <div
        data-testid="confirmation"
        data-annual={annualSwitch}
        data-plan={targetPlan}
      />
    ) : null,
}));

const PricingDialog = require("../PricingDialog")
  .default as typeof import("../PricingDialog").default;

describe("PricingDialog prices and billing status", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBillingReviewRequired = false;
    mockAuthLoading = false;
    mockSubscription = "free";
    mockUser = { id: "user_free" };
    mockOrganizationId = undefined;
    mockIsTauri = false;
    mockGetCheckoutAuthRecovery.mockResolvedValue(null);
    mockBilling = {
      data: { hasActiveSubscription: false, cancelAtPeriodEnd: false },
      isLoading: false,
      error: undefined,
      mutate: jest.fn(),
    };
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: mockFetch,
    });
  });

  it.each(["pro", "pro-plus", "ultra"])(
    "offers same-tier annual switching for eligible %s subscribers",
    async (tier) => {
      mockSubscription = tier;
      mockBilling.data = {
        hasActiveSubscription: true,
        cancelAtPeriodEnd: false,
        canSwitchToAnnual: true,
      };
      const close = jest.fn();
      render(<PricingDialog isOpen onClose={close} />);
      expect(
        screen.queryByRole("button", { name: "Switch to annual" }),
      ).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Yearly" }));
      expect(
        screen.getByRole("button", { name: "Switch to annual" }),
      ).toBeEnabled();
      await userEvent.click(
        screen.getByRole("button", { name: "Switch to annual" }),
      );
      expect(screen.getByTestId("confirmation")).toHaveAttribute(
        "data-annual",
        "true",
      );
      expect(screen.getByTestId("confirmation")).toHaveAttribute(
        "data-plan",
        `${tier}-yearly-plan`,
      );
      expect(close).not.toHaveBeenCalled();
    },
  );

  it("preserves review controls when a fresh status check fails despite a healthy cached status", async () => {
    mockBillingReviewRequired = true;
    render(<PricingDialog isOpen onClose={jest.fn()} />);
    await act(async () => {
      await Promise.resolve();
    });
    mockFetch.mockRejectedValueOnce(new Error("Billing unavailable") as never);
    await userEvent.click(
      screen.getByRole("button", { name: "Check payment status" }),
    );
    expect(
      await screen.findByText(
        "We couldn't verify your billing status. Please try again.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Get billing help" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Get Pro+" })).toBeDisabled();
    expect(mockClearBillingReview).not.toHaveBeenCalled();
    expect(mockBilling.mutate).not.toHaveBeenCalled();
  });

  it("updates cached status and clears review only after a successful fresh check", async () => {
    mockBillingReviewRequired = true;
    render(<PricingDialog isOpen onClose={jest.fn()} />);
    await act(async () => {
      await Promise.resolve();
    });
    const fresh = { hasActiveSubscription: false, cancelAtPeriodEnd: false };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => fresh,
    } as never);
    await userEvent.click(
      screen.getByRole("button", { name: "Check payment status" }),
    );
    await waitFor(() =>
      expect(mockClearBillingReview).toHaveBeenCalledTimes(1),
    );
    expect(mockBilling.mutate).toHaveBeenCalledWith(fresh, {
      revalidate: false,
    });
  });

  it("shows the canceled-renewal review panel and disables plan purchases", async () => {
    mockBilling.data = {
      hasActiveSubscription: false,
      cancelAtPeriodEnd: false,
      billingAccountAvailable: true,
      checkoutRequiresReview: true,
    };
    render(<PricingDialog isOpen onClose={jest.fn()} />);
    expect(
      screen.getByRole("region", { name: "Subscription payment recovery" }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Get billing help" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Get Pro+" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Get Ultra" })).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Pay invoice" }),
    ).not.toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("keeps plan purchases disabled while billing status is unknown without showing a false billing-issue banner", async () => {
    mockBilling.data = undefined;
    mockBilling.error = new Error("Billing unavailable");
    render(<PricingDialog isOpen onClose={jest.fn()} />);
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Get Pro+" })).toBeDisabled();
    expect(
      screen.queryByText("Resolve your billing issue before changing plans."),
    ).not.toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("shows $29 immediately without fetching a presentation price", async () => {
    render(<PricingDialog isOpen onClose={jest.fn()} />);
    expect(screen.getByText("29")).toBeVisible();
    expect(screen.queryByText("…")).not.toBeInTheDocument();
    expect(mockFetch).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Get Pro" }));
    expect(mockHandleUpgrade).toHaveBeenCalledWith(
      "pro-monthly-plan",
      undefined,
      undefined,
      "free",
      expect.objectContaining({ surface: "pricing_dialog" }),
    );
  });

  it("shows the yearly price and explicit annual totals and selects annual checkout", async () => {
    render(<PricingDialog isOpen onClose={jest.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Yearly" }));
    expect(screen.getByText("24")).toBeVisible();
    expect(screen.getByText(/\$288 billed yearly/)).toBeVisible();
    expect(screen.getByText(/\$600 billed yearly/)).toBeVisible();
    expect(screen.getByText(/\$1,992 billed yearly/)).toBeVisible();
    expect(mockFetch).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Get Pro" }));
    expect(mockHandleUpgrade).toHaveBeenCalledWith(
      "pro-yearly-plan",
      undefined,
      undefined,
      "free",
      expect.objectContaining({ surface: "pricing_dialog" }),
    );
  });

  it("opens directly on yearly billing when requested by deep-link context", () => {
    render(
      <PricingDialog
        isOpen
        onClose={jest.fn()}
        context={{ billing: "yearly", plan: "pro", source: "pricing_page" }}
      />,
    );
    expect(screen.getByText("24")).toBeVisible();
    expect(screen.getByText(/\$288 billed yearly/)).toBeVisible();
  });

  it("blocks checkout during an auth refresh before the billing check is enabled", async () => {
    mockAuthLoading = true;
    mockBilling.data = undefined;
    const { rerender } = render(<PricingDialog isOpen onClose={jest.fn()} />);
    expect(screen.getByText("29")).toBeVisible();
    const proButton = screen.getByRole("button", { name: "Get Pro" });
    expect(proButton).toBeDisabled();
    await userEvent.click(proButton);
    expect(mockHandleUpgrade).not.toHaveBeenCalled();

    mockAuthLoading = false;
    mockBilling.isLoading = true;
    rerender(<PricingDialog isOpen onClose={jest.fn()} />);
    expect(proButton).toBeDisabled();
    mockBilling.isLoading = false;
    mockBilling.data = {
      hasActiveSubscription: false,
      cancelAtPeriodEnd: false,
    };
    rerender(<PricingDialog isOpen onClose={jest.fn()} />);
    expect(proButton).toBeEnabled();
  });

  it("hides a fast billing check while keeping checkout blocked until it completes", () => {
    jest.useFakeTimers();
    mockBilling.isLoading = true;
    const { rerender } = render(<PricingDialog isOpen onClose={jest.fn()} />);
    expect(screen.getByText("29")).toBeVisible();
    expect(screen.getByRole("button", { name: "Get Pro" })).toBeDisabled();
    act(() => jest.advanceTimersByTime(200));
    expect(
      screen.queryByText("Checking your billing status…"),
    ).not.toBeInTheDocument();
    mockBilling.isLoading = false;
    rerender(<PricingDialog isOpen onClose={jest.fn()} />);
    act(() => jest.advanceTimersByTime(500));
    expect(
      screen.queryByText("Checking your billing status…"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Get Pro" })).toBeEnabled();
  });

  it("shows slow billing checks after 300ms and restarts the delay on reopen", () => {
    jest.useFakeTimers();
    mockBilling.isLoading = true;
    const { rerender } = render(<PricingDialog isOpen onClose={jest.fn()} />);
    act(() => jest.advanceTimersByTime(299));
    expect(
      screen.queryByText("Checking your billing status…"),
    ).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.getByText("Checking your billing status…")).toBeVisible();
    expect(screen.getByRole("button", { name: "Get Pro" })).toBeDisabled();
    rerender(<PricingDialog isOpen={false} onClose={jest.fn()} />);
    rerender(<PricingDialog isOpen onClose={jest.fn()} />);
    expect(
      screen.queryByText("Checking your billing status…"),
    ).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(300));
    expect(screen.getByText("Checking your billing status…")).toBeVisible();
    mockBilling.isLoading = false;
    rerender(<PricingDialog isOpen onClose={jest.fn()} />);
    expect(
      screen.queryByText("Checking your billing status…"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Get Pro" })).toBeEnabled();
  });

  describe("checkout authentication recovery", () => {
    beforeEach(() => {
      mockBilling.data!.billingAccountAvailable = true;
    });
    const recovery = (overrides: Record<string, unknown> = {}) => ({
      variant: "test",
      plan: "pro-monthly-plan",
      amountCents: 2900,
      attempt: "attempt_fake_token",
      status: "open",
      ...overrides,
    });
    const capturedEvents = (name: string) =>
      mockCapture.mock.calls.filter(([event]) => event === name);
    const findRecoveryPanel = () =>
      screen.findByRole("region", {
        name: "Your bank needs to verify your Pro payment",
      });
    const flushLookup = () =>
      act(async () => {
        await Promise.resolve();
      });

    it("shows the test panel with plan and monthly price, exposes once and keeps plans available", async () => {
      mockOrganizationId = "org_personal";
      mockGetCheckoutAuthRecovery.mockResolvedValue(recovery());
      const { rerender } = render(<PricingDialog isOpen onClose={jest.fn()} />);
      const panel = await findRecoveryPanel();
      expect(panel).toHaveTextContent("Pro · $29 USD / month");
      expect(
        screen.getByRole("button", { name: /Verify or change card/ }),
      ).toBeEnabled();
      expect(screen.getByRole("button", { name: "Get Pro" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Get Pro+" })).toBeEnabled();
      // Viewing never starts a payment.
      expect(mockHandleUpgrade).not.toHaveBeenCalled();

      rerender(<PricingDialog isOpen onClose={jest.fn()} />);
      expect(capturedEvents("checkout_auth_recovery_exposure")).toEqual([
        [
          "checkout_auth_recovery_exposure",
          {
            "$feature/checkout-auth-recovery": "test",
            variant: "test",
            surface: "pricing_dialog",
            requested_plan: "pro-monthly-plan",
            checkout_status: "open",
          },
        ],
      ]);
      expect(capturedEvents("checkout_auth_recovery_shown")).toHaveLength(1);
    });

    it("keeps the monthly recovery visible when yearly billing is selected", async () => {
      mockGetCheckoutAuthRecovery.mockResolvedValue(recovery());
      render(
        <PricingDialog
          isOpen
          onClose={jest.fn()}
          context={{ billing: "yearly", plan: "pro", source: "pricing_page" }}
        />,
      );
      expect(await findRecoveryPanel()).toHaveTextContent(
        "Pro · $29 USD / month",
      );
      expect(screen.getByText("24")).toBeVisible();
    });

    it("exposes control without changing the dialog", async () => {
      mockGetCheckoutAuthRecovery.mockResolvedValue(
        recovery({ variant: "control" }),
      );
      render(<PricingDialog isOpen onClose={jest.fn()} />);
      await waitFor(() =>
        expect(capturedEvents("checkout_auth_recovery_exposure")).toHaveLength(
          1,
        ),
      );
      expect(capturedEvents("checkout_auth_recovery_exposure")[0][1]).toEqual(
        expect.objectContaining({ variant: "control" }),
      );
      expect(screen.queryByRole("region")).not.toBeInTheDocument();
      expect(capturedEvents("checkout_auth_recovery_shown")).toHaveLength(0);
    });

    it("returns to Stripe through the ordinary checkout with the recovery attempt, without sending it to analytics", async () => {
      mockGetCheckoutAuthRecovery.mockResolvedValue(
        recovery({ status: "expired" }),
      );
      mockHandleUpgrade.mockResolvedValue({
        openedInBrowser: false,
        navigationStarted: true,
      });
      render(<PricingDialog isOpen onClose={jest.fn()} />);
      await findRecoveryPanel();
      await userEvent.click(
        screen.getByRole("button", { name: /Verify or change card/ }),
      );
      expect(mockHandleUpgrade).toHaveBeenCalledTimes(1);
      expect(mockHandleUpgrade).toHaveBeenCalledWith(
        "pro-monthly-plan",
        undefined,
        undefined,
        "free",
        {
          source: "checkout_auth_recovery",
          surface: "pricing_dialog",
          authRecoveryAttempt: "attempt_fake_token",
        },
      );
      expect(capturedEvents("checkout_auth_recovery_clicked")).toEqual([
        [
          "checkout_auth_recovery_clicked",
          {
            surface: "pricing_dialog",
            requested_plan: "pro-monthly-plan",
            checkout_status: "expired",
          },
        ],
      ]);
      expect(JSON.stringify(mockCapture.mock.calls)).not.toContain(
        "attempt_fake_token",
      );
      expect(screen.getByRole("button", { name: /Opening/ })).toBeDisabled();
    });

    it("shows a stale recovery in place without starting another checkout", async () => {
      mockGetCheckoutAuthRecovery.mockResolvedValue(recovery());
      mockHandleUpgrade.mockResolvedValue({
        openedInBrowser: false,
        authRecoveryStale: true,
      });
      render(<PricingDialog isOpen onClose={jest.fn()} />);
      await findRecoveryPanel();
      await userEvent.click(
        screen.getByRole("button", { name: /Verify or change card/ }),
      );
      expect(
        await screen.findByText("This checkout can’t be resumed"),
      ).toBeVisible();
      expect(
        screen.queryByRole("button", { name: /Verify or change card/ }),
      ).not.toBeInTheDocument();
      expect(mockHandleUpgrade).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Get Pro" })).toBeEnabled();
    });

    it.each([
      ["a guest", () => (mockUser = null)],
      [
        "a first visit without a billing account",
        () => (mockBilling.data!.billingAccountAvailable = false),
      ],
      ["a paid subscriber", () => (mockSubscription = "pro")],
      ["Desktop", () => (mockIsTauri = true)],
      ["a billing lookup in progress", () => (mockBilling.isLoading = true)],
      [
        "a failed billing lookup",
        () => {
          mockBilling.data = undefined;
          mockBilling.error = new Error("Billing unavailable");
        },
      ],
      ["a payment review", () => (mockBillingReviewRequired = true)],
      [
        "an unpaid renewal",
        () =>
          (mockBilling.data = {
            hasActiveSubscription: false,
            cancelAtPeriodEnd: false,
            subscriptionStatus: "past_due",
          }),
      ],
    ])("keeps the current dialog for %s", async (_label, arrange) => {
      arrange();
      mockGetCheckoutAuthRecovery.mockResolvedValue(recovery());
      render(<PricingDialog isOpen onClose={jest.fn()} />);
      await flushLookup();
      expect(mockGetCheckoutAuthRecovery).not.toHaveBeenCalled();
      expect(
        screen.queryByText(/needs to verify your/),
      ).not.toBeInTheDocument();
      expect(mockCapture).not.toHaveBeenCalledWith(
        "checkout_auth_recovery_exposure",
        expect.anything(),
      );
    });

    it("falls back to the normal dialog quietly when the lookup is unavailable", async () => {
      mockGetCheckoutAuthRecovery.mockRejectedValue(new Error("unavailable"));
      render(<PricingDialog isOpen onClose={jest.fn()} />);
      await flushLookup();
      expect(mockGetCheckoutAuthRecovery).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("region")).not.toBeInTheDocument();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Get Pro" })).toBeEnabled();
    });

    it("discards a lookup that finishes after the dialog closes or the account changes", async () => {
      let resolveFirst: (value: unknown) => void = () => {};
      mockGetCheckoutAuthRecovery.mockImplementationOnce(
        () => new Promise((resolve) => (resolveFirst = resolve)),
      );
      const { rerender } = render(<PricingDialog isOpen onClose={jest.fn()} />);
      rerender(<PricingDialog isOpen={false} onClose={jest.fn()} />);
      await act(async () => resolveFirst(recovery()));

      let resolveSecond: (value: unknown) => void = () => {};
      mockGetCheckoutAuthRecovery.mockImplementationOnce(
        () => new Promise((resolve) => (resolveSecond = resolve)),
      );
      rerender(<PricingDialog isOpen onClose={jest.fn()} />);
      mockUser = { id: "user_other" };
      rerender(<PricingDialog isOpen onClose={jest.fn()} />);
      await act(async () => resolveSecond(recovery()));
      await flushLookup();

      expect(mockGetCheckoutAuthRecovery).toHaveBeenCalledTimes(3);
      expect(
        screen.queryByText(/needs to verify your/),
      ).not.toBeInTheDocument();
      expect(mockCapture).not.toHaveBeenCalledWith(
        "checkout_auth_recovery_exposure",
        expect.anything(),
      );
    });
  });
});
