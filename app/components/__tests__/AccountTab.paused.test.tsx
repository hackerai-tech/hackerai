import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { resetMockConvexQueries, setMockQueryResult } from "convex/react";

const mockResumeSubscription = jest.fn();
const mockReloadWithEntitlementRefresh = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
const mockBillingStatus =
  jest.fn<
    () => Promise<
      import("@/lib/billing/api-types").SubscriptionCancellationStatus
    >
  >();

jest.mock("@/lib/auth/entitlement-refresh-navigation", () => ({
  reloadWithEntitlementRefresh: mockReloadWithEntitlementRefresh,
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    subscription: "free",
    setMigrateFromPentestgptDialogOpen: jest.fn(),
  }),
}));

jest.mock("@/app/hooks/usePentestgptMigration", () => ({
  usePentestgptMigration: () => ({ isMigrating: false }),
}));

jest.mock("@/app/hooks/usePricingDialog", () => ({
  redirectToPricing: jest.fn(),
}));

jest.mock("@/lib/billing/client", () => ({
  getSubscriptionCancellationStatus: mockBillingStatus,
  keepSubscription: jest.fn(),
  redirectToBillingPortal: jest.fn(),
  resumeSubscription: mockResumeSubscription,
}));

jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: jest.fn(),
  getPermittedAnalyticsUserId: () => null,
  subscribeAuthenticatedAnalytics: () => () => {},
}));

jest.mock("sonner", () => ({
  toast: {
    success: mockToastSuccess,
    error: mockToastError,
  },
}));

jest.mock("../DeleteAccountDialog", () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock("../CancelSubscriptionDialog", () => ({
  __esModule: true,
  default: () => null,
}));

const AccountTab = require("../AccountTab")
  .AccountTab as typeof import("../AccountTab").AccountTab;

const RESUME_AT = Date.UTC(2026, 11, 1, 12);

function pausedRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "pause_1",
    userId: "user_1",
    stripeCustomerId: "cus_1",
    stripeSubscriptionId: "sub_old",
    stripePriceId: "price_pro_plus",
    stripePriceLookupKey: "pro-plus-monthly-plan",
    subscriptionTier: "pro-plus",
    quantity: 1,
    pauseMonths: 2,
    requestedAt: 1,
    pauseEffectiveAt: 2,
    resumeAt: RESUME_AT,
    status: "paused",
    resumeAttemptCount: 0,
    ...overrides,
  };
}

describe("AccountTab while a retention pause is active", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.location.hash = "";
    mockBillingStatus.mockResolvedValue({
      hasActiveSubscription: false,
      cancelAtPeriodEnd: false,
    });
    resetMockConvexQueries();
  });

  it("keeps payment management available to a former subscriber on Free", async () => {
    setMockQueryResult(null);
    mockBillingStatus.mockResolvedValue({
      hasActiveSubscription: false,
      cancelAtPeriodEnd: false,
      billingAccountAvailable: true,
      checkoutRequiresReview: true,
    });
    render(<AccountTab />);
    expect(
      await screen.findByRole("link", { name: "Get billing help" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Manage", exact: true }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: "Update card" })).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Pay invoice" }),
    ).not.toBeInTheDocument();
  });

  it("does not offer a portal to a brand new Free user without a billing account", async () => {
    setMockQueryResult(null);
    render(<AccountTab />);
    await waitFor(() => expect(mockBillingStatus).toHaveBeenCalledTimes(1));
    expect(
      screen.queryByRole("button", { name: "Manage", exact: true }),
    ).not.toBeInTheDocument();
  });

  it("shows nothing extra for free users without a pause", () => {
    setMockQueryResult(null);

    render(<AccountTab />);

    expect(screen.queryByText(/plan is paused/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upgrade" })).toBeVisible();
  });

  it("shows the paused plan with its resume date and resumes on demand", async () => {
    setMockQueryResult(pausedRecord());
    mockResumeSubscription.mockResolvedValue({
      resumed: true,
      stripeSubscriptionId: "sub_new",
      alreadyActive: false,
    } as never);
    const resumeDate = new Intl.DateTimeFormat(undefined, {
      month: "long",
      day: "numeric",
      year: "numeric",
    }).format(new Date(RESUME_AT));

    render(<AccountTab />);

    expect(screen.getByText("Your Pro+ plan is paused.")).toBeVisible();
    expect(
      screen.getByText(
        `It resumes automatically on ${resumeDate}. Resume sooner anytime.`,
      ),
    ).toBeVisible();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Resume now" }));

    await waitFor(() => {
      expect(mockResumeSubscription).toHaveBeenCalledTimes(1);
    });
    expect(mockToastSuccess).toHaveBeenCalledWith(
      "Plan resumed. Refreshing your account...",
    );
    expect(mockReloadWithEntitlementRefresh).toHaveBeenCalledTimes(1);
  });

  it("sends a failed automatic restart to Stripe's payment page without restoring access", async () => {
    setMockQueryResult(pausedRecord({ status: "resume_failed" }));
    mockResumeSubscription.mockResolvedValue({
      resumed: false,
      paymentUrl: "#stripe-resume-invoice",
    } as never);

    render(<AccountTab />);

    expect(
      screen.getByText(
        "We couldn't restart it with your saved card. Resume to approve the payment or use a different card.",
      ),
    ).toBeVisible();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Resume now" }));

    await waitFor(() => {
      expect(window.location.hash).toBe("#stripe-resume-invoice");
    });
    expect(mockResumeSubscription).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Opening…" })).toBeDisabled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
  });

  it("lets the user try again after coming back from Stripe without paying", async () => {
    setMockQueryResult(pausedRecord({ status: "resume_failed" }));
    mockResumeSubscription.mockResolvedValue({
      resumed: false,
      paymentUrl: "#stripe-resume-invoice",
    } as never);

    render(<AccountTab />);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Resume now" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Opening…" })).toBeDisabled();
    });

    // Back button restores the page from the back/forward cache.
    const pageShow = new Event("pageshow");
    Object.defineProperty(pageShow, "persisted", { value: true });
    act(() => {
      window.dispatchEvent(pageShow);
    });

    expect(screen.getByText("Your Pro+ plan is paused.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Resume now" })).toBeEnabled();
    expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
  });

  it("surfaces an error opening the payment step and keeps the button usable", async () => {
    setMockQueryResult(pausedRecord({ status: "resume_failed" }));
    mockResumeSubscription.mockRejectedValue(
      new Error("Could not open the payment page. Please try again.") as never,
    );

    render(<AccountTab />);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Resume now" }));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith(
        "Could not open the payment page. Please try again.",
      );
    });
    expect(window.location.hash).toBe("");
    expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Resume now" })).toBeEnabled();
  });
});
