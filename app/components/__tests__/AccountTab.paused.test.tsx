import "@testing-library/jest-dom";
import { webcrypto } from "node:crypto";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { resetMockConvexQueries, setMockQueryResult } from "convex/react";
import { RESUME_PAYMENT_MARKER_KEY } from "@/lib/auth/resume-payment-marker";

// jsdom has no SubtleCrypto; use Node's real Web Crypto and observe digests so
// tests can wait for every pending marker check before asserting.
const mockDigest = jest.fn((algorithm: string, data: Uint8Array) =>
  webcrypto.subtle.digest(algorithm, data),
);
const testCrypto = {
  getRandomValues: (array: Uint8Array) => webcrypto.getRandomValues(array),
  subtle: { digest: mockDigest },
};
async function settleMarkerChecks() {
  await act(async () => {
    await Promise.allSettled(mockDigest.mock.results.map((r) => r.value));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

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

let mockSubscription = "free";
let mockAuth: { user: { id: string } | null; organizationId?: string } = {
  user: { id: "user_1" },
};

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => mockAuth,
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    subscription: mockSubscription,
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
    window.sessionStorage.clear();
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: testCrypto,
    });
    mockSubscription = "free";
    mockAuth = { user: { id: "user_1" } };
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
    // Free without a Stripe restart in progress must not reload the page.
    expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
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

  describe("a Resume now request that outlives its view", () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    beforeEach(() => {
      mockBillingStatus.mockReturnValue(new Promise(() => {}));
      setMockQueryResult(pausedRecord());
    });

    it.each([
      [
        "Stripe's payment page",
        (request: ReturnType<typeof deferred<unknown>>) =>
          request.resolve({
            resumed: false,
            paymentUrl: "#stripe-resume-invoice",
          }),
      ],
      [
        "a resumed plan",
        (request: ReturnType<typeof deferred<unknown>>) =>
          request.resolve({
            resumed: true,
            stripeSubscriptionId: "sub_new",
            alreadyActive: false,
          }),
      ],
      [
        "an error",
        (request: ReturnType<typeof deferred<unknown>>) =>
          request.reject(new Error("Could not open the payment page.")),
      ],
    ])(
      "ignores %s returned after switching organization",
      async (_label, settle) => {
        const request = deferred<unknown>();
        mockResumeSubscription.mockReturnValue(request.promise as never);
        const view = render(<AccountTab />);
        await userEvent
          .setup()
          .click(screen.getByRole("button", { name: "Resume now" }));
        expect(screen.getByRole("button", { name: "Opening…" })).toBeDisabled();

        mockAuth = { user: { id: "user_1" }, organizationId: "org_1" };
        view.rerender(<AccountTab />);
        expect(
          screen.getByRole("button", { name: "Resume now" }),
        ).toBeEnabled();

        await act(async () => {
          settle(request);
          await request.promise.catch(() => {});
        });
        await settleMarkerChecks();

        expect(window.location.hash).toBe("");
        expect(
          window.sessionStorage.getItem(RESUME_PAYMENT_MARKER_KEY),
        ).toBeNull();
        expect(mockToastSuccess).not.toHaveBeenCalled();
        expect(mockToastError).not.toHaveBeenCalled();
        expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
        expect(
          screen.getByRole("button", { name: "Resume now" }),
        ).toBeEnabled();
      },
    );

    it("does not replace a newer payment record when the view closes during its digest", async () => {
      mockResumeSubscription.mockResolvedValue({
        resumed: false,
        paymentUrl: "#stripe-resume-invoice",
      } as never);
      const digest = deferred<ArrayBuffer>();
      mockDigest.mockImplementationOnce(() => digest.promise);
      const view = render(<AccountTab />);
      await userEvent
        .setup()
        .click(screen.getByRole("button", { name: "Resume now" }));
      await waitFor(() => expect(mockDigest).toHaveBeenCalledTimes(1));

      view.unmount();
      const newer = `v1.${"0".repeat(32)}.${"f".repeat(64)}`;
      window.sessionStorage.setItem(RESUME_PAYMENT_MARKER_KEY, newer);
      await act(async () => {
        digest.resolve(new ArrayBuffer(32));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(window.sessionStorage.getItem(RESUME_PAYMENT_MARKER_KEY)).toBe(
        newer,
      );
      expect(window.location.hash).toBe("");
    });
  });

  describe("returning from Stripe's restart payment", () => {
    beforeEach(() => {
      // Billing status is irrelevant here; leave it pending.
      mockBillingStatus.mockReturnValue(new Promise(() => {}));
    });

    async function leaveForStripePayment() {
      setMockQueryResult(pausedRecord({ status: "resume_failed" }));
      mockResumeSubscription.mockResolvedValue({
        resumed: false,
        paymentUrl: "#stripe-resume-invoice",
      } as never);
      const view = render(<AccountTab />);
      await userEvent
        .setup()
        .click(screen.getByRole("button", { name: "Resume now" }));
      await waitFor(() => {
        expect(window.location.hash).toBe("#stripe-resume-invoice");
      });
      return view;
    }

    const storedMarker = () =>
      window.sessionStorage.getItem(RESUME_PAYMENT_MARKER_KEY);

    it("stores only a salted digest of the paying account", async () => {
      mockAuth = { user: { id: "user_1" }, organizationId: "org_1" };
      (await leaveForStripePayment()).unmount();
      const first = storedMarker();
      expect(first).toMatch(/^v1\.[0-9a-f]{32}\.[0-9a-f]{64}$/);
      expect(first).not.toContain("user_1");
      expect(first).not.toContain("org_1");

      // Each payment uses a fresh salt, so records are not linkable.
      window.location.hash = "";
      (await leaveForStripePayment()).unmount();
      expect(storedMarker()).not.toBe(first);
    });

    it("refreshes entitlements once the paid pause clears, without looping on the refreshed page", async () => {
      (await leaveForStripePayment()).unmount();

      // Fresh page load: auth and the pause query are both still loading.
      mockAuth = { user: null };
      setMockQueryResult(undefined);
      const view = render(<AccountTab />);
      mockAuth = { user: { id: "user_1" } };
      view.rerender(<AccountTab />);
      await settleMarkerChecks();
      expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
      expect(storedMarker()).not.toBeNull();

      setMockQueryResult(null);
      view.rerender(<AccountTab />);
      await waitFor(() => {
        expect(mockReloadWithEntitlementRefresh).toHaveBeenCalledTimes(1);
      });
      expect(storedMarker()).toBeNull();

      // The refreshed page mounts again; it must not refresh a second time.
      view.unmount();
      render(<AccountTab />);
      await settleMarkerChecks();
      expect(mockReloadWithEntitlementRefresh).toHaveBeenCalledTimes(1);
    });

    it("waits while the payment is still processing, then refreshes when the pause clears", async () => {
      (await leaveForStripePayment()).unmount();

      const view = render(<AccountTab />);
      await settleMarkerChecks();
      expect(screen.getByText("Your Pro+ plan is paused.")).toBeVisible();
      expect(screen.getByRole("button", { name: "Resume now" })).toBeEnabled();
      expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();

      setMockQueryResult(null);
      view.rerender(<AccountTab />);
      await waitFor(() => {
        expect(mockReloadWithEntitlementRefresh).toHaveBeenCalledTimes(1);
      });
    });

    it("refreshes when the back/forward cache restores the page after payment", async () => {
      await leaveForStripePayment();

      setMockQueryResult(null);
      const pageShow = new Event("pageshow");
      Object.defineProperty(pageShow, "persisted", { value: true });
      act(() => {
        window.dispatchEvent(pageShow);
      });

      await waitFor(() => {
        expect(mockReloadWithEntitlementRefresh).toHaveBeenCalledTimes(1);
      });
    });

    it("refreshes only once when several views verify the same payment", async () => {
      (await leaveForStripePayment()).unmount();

      mockDigest.mockClear();

      setMockQueryResult(null);
      render(<AccountTab />);
      render(<AccountTab />);
      await settleMarkerChecks();

      // Both views verified the record; only the one that consumed it reloads.
      expect(mockDigest).toHaveBeenCalledTimes(2);
      expect(mockReloadWithEntitlementRefresh).toHaveBeenCalledTimes(1);
    });

    it("does not refresh a check that finishes after the account changed", async () => {
      (await leaveForStripePayment()).unmount();

      setMockQueryResult(null);
      const view = render(<AccountTab />);
      // The session changes before the original account's check resolves.
      mockAuth = { user: null };
      view.rerender(<AccountTab />);
      await settleMarkerChecks();

      expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
      // The payment still belongs to the original account.
      expect(storedMarker()).not.toBeNull();
      mockAuth = { user: { id: "user_1" } };
      view.rerender(<AccountTab />);
      await waitFor(() => {
        expect(mockReloadWithEntitlementRefresh).toHaveBeenCalledTimes(1);
      });
    });

    it("does not consume a payment record that was replaced during the check", async () => {
      (await leaveForStripePayment()).unmount();

      setMockQueryResult(null);
      render(<AccountTab />);
      // A newer payment replaces the record before this check resolves.
      const replacement = `v1.${"0".repeat(32)}.${"f".repeat(64)}`;
      window.sessionStorage.setItem(RESUME_PAYMENT_MARKER_KEY, replacement);
      await settleMarkerChecks();

      expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
      expect(storedMarker()).toBe(replacement);
    });

    it("drops the pending refresh when the account already has paid access", async () => {
      (await leaveForStripePayment()).unmount();

      mockSubscription = "pro-plus";
      setMockQueryResult(undefined);
      render(<AccountTab />).unmount();
      expect(storedMarker()).toBeNull();

      // A later Free state in this tab is unrelated to that payment.
      mockSubscription = "free";
      setMockQueryResult(null);
      render(<AccountTab />);
      await settleMarkerChecks();
      expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
    });

    it.each([
      ["another user", { user: { id: "user_2" } }],
      [
        "another organization",
        { user: { id: "user_1" }, organizationId: "org_1" },
      ],
    ])(
      "does not refresh for %s in the same tab",
      async (_label, otherScope) => {
        (await leaveForStripePayment()).unmount();

        mockAuth = otherScope;
        setMockQueryResult(null);
        render(<AccountTab />).unmount();
        await waitFor(() => expect(storedMarker()).toBeNull());
        expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();

        // Returning to the original account later does not revive it.
        mockAuth = { user: { id: "user_1" } };
        render(<AccountTab />);
        await settleMarkerChecks();
        expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["a legacy raw account marker", "user_1:"],
      ["a malformed marker", "v1.not-a-salt.not-a-digest"],
    ])("clears %s without refreshing", async (_label, value) => {
      window.sessionStorage.setItem(RESUME_PAYMENT_MARKER_KEY, value);
      setMockQueryResult(null);

      render(<AccountTab />);
      await settleMarkerChecks();

      expect(storedMarker()).toBeNull();
      expect(mockDigest).not.toHaveBeenCalled();
      expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
    });

    it("still opens Stripe but keeps no marker without Web Crypto", async () => {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: undefined,
      });

      (await leaveForStripePayment()).unmount();

      expect(storedMarker()).toBeNull();
      setMockQueryResult(null);
      render(<AccountTab />);
      expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
    });

    it("does not refresh an existing marker it cannot verify without Web Crypto", async () => {
      (await leaveForStripePayment()).unmount();
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: undefined,
      });

      setMockQueryResult(null);
      render(<AccountTab />);

      await waitFor(() => expect(storedMarker()).toBeNull());
      expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
    });
  });
});
