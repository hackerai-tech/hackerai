import { toast } from "sonner";
import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { BlockedChatBillingRecovery } from "../BlockedChatBillingRecovery";
import {
  BillingRequestError,
  getSubscriptionCancellationStatus,
  redirectToBillingPortal,
  openRenewalInvoice,
} from "@/lib/billing/client";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import type { SubscriptionCancellationStatus } from "@/lib/billing/api-types";

let mockAuth = {
  user: { id: "user_test" },
  organizationId: "org_test" as string | undefined,
  loading: false,
};
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => mockAuth,
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ subscription: "free" }),
}));
jest.mock("@/lib/billing/client", () => ({
  ...jest.requireActual("@/lib/billing/client"),
  getSubscriptionCancellationStatus: jest.fn(),
  redirectToBillingPortal: jest.fn(),
  openRenewalInvoice: jest.fn(),
}));
jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: jest.fn(),
  getPermittedAnalyticsUserId: () => "user_test",
  subscribeAuthenticatedAnalytics: () => () => {},
}));
jest.mock("@/lib/utils/settings-dialog", () => ({
  openSettingsDialog: jest.fn(),
}));
jest.mock("sonner", () => ({
  toast: { error: jest.fn(), success: jest.fn() },
}));
const statusMock = jest.mocked(getSubscriptionCancellationStatus);
const portalMock = jest.mocked(redirectToBillingPortal);
const delinquent: SubscriptionCancellationStatus = {
  hasActiveSubscription: true,
  cancelAtPeriodEnd: false,
  subscriptionStatus: "past_due",
  latestInvoiceId: "in_sandbox",
  renewalPaymentRequired: true,
};
function setup(count = 1) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      {Array.from({ length: count }, (_, i) => (
        <BlockedChatBillingRecovery key={i}>
          <button>Add credits or upgrade</button>
        </BlockedChatBillingRecovery>
      ))}
    </SWRConfig>,
  );
}
beforeEach(() => {
  jest.clearAllMocks();
  mockAuth = {
    user: { id: "user_test" },
    organizationId: "org_test",
    loading: false,
  };
  statusMock.mockResolvedValue(delinquent);
});
it.each(["past_due", "unpaid"] as const)(
  "shows renewal recovery for %s even after the tier drops to free",
  async (subscriptionStatus) => {
    statusMock.mockResolvedValue({ ...delinquent, subscriptionStatus });
    setup();
    expect(
      screen.queryByText("Add credits or upgrade"),
    ).not.toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "Update card" }),
    ).toBeEnabled();
    expect(
      screen.getByText(/access returns after payment succeeds/i),
    ).toBeVisible();
    expect(
      screen.queryByText("Add credits or upgrade"),
    ).not.toBeInTheDocument();
    expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "recovery_prompt_impressed",
        properties: expect.objectContaining({
          surface: "blocked_chat",
          subscription_status: subscriptionStatus,
        }),
      }),
    );
  },
);
it("explains an insufficient-funds retry without offering credits", async () => {
  statusMock.mockResolvedValue({
    ...delinquent,
    renewalPaymentFailure: "insufficient_funds",
  });
  setup();
  expect(
    await screen.findByText(/declined the renewal for insufficient funds/),
  ).toBeVisible();
  expect(screen.getByText(/Pay the invoice after adding funds/)).toBeVisible();
  expect(screen.queryByText("Add credits or upgrade")).not.toBeInTheDocument();
});
it("opens the existing portal at the current chat and never resumes on selection", async () => {
  portalMock.mockRejectedValue(new Error("Portal unavailable"));
  setup();
  fireEvent.click(await screen.findByRole("button", { name: "Update card" }));
  await waitFor(() =>
    expect(portalMock).toHaveBeenCalledWith("payment_method", {
      renewalInvoiceId: "in_sandbox",
      surface: "blocked_chat",
      returnPath: "/",
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Update card" })).toBeEnabled(),
  );
  expect(screen.queryByText("Add credits or upgrade")).not.toBeInTheDocument();
});
it("shares one status lookup across saved stops", async () => {
  setup(3);
  expect(
    await screen.findAllByRole("button", { name: "Update card" }),
  ).toHaveLength(3);
  expect(statusMock).toHaveBeenCalledTimes(1);
});
it("offers ordinary usage actions only after a successful non-delinquent lookup", async () => {
  statusMock.mockResolvedValue({
    ...delinquent,
    subscriptionStatus: "active",
    renewalPaymentRequired: undefined,
  });
  setup();
  expect(await screen.findByText("Add credits or upgrade")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Update card" }),
  ).not.toBeInTheDocument();
});
it("allows a free account without a billing account to use its normal limit actions", async () => {
  statusMock.mockRejectedValue(
    new BillingRequestError(
      "No billing account found for this organization",
      404,
    ),
  );
  setup();
  expect(await screen.findByText("Add credits or upgrade")).toBeVisible();
});
it("keeps upgrade usable when the server confirms an unscoped user has no memberships", async () => {
  mockAuth = { ...mockAuth, organizationId: undefined };
  statusMock.mockResolvedValue({
    hasActiveSubscription: false,
    cancelAtPeriodEnd: false,
  });
  setup();
  expect(
    await screen.findByRole("button", { name: "Add credits or upgrade" }),
  ).toBeEnabled();
  expect(screen.queryByText("Account settings")).not.toBeInTheDocument();
  expect(portalMock).not.toHaveBeenCalled();
});
it("still shows recovery for an unscoped user's resolved past-due membership", async () => {
  mockAuth = { ...mockAuth, organizationId: undefined };
  setup();
  expect(
    await screen.findByRole("button", { name: "Update card" }),
  ).toBeEnabled();
  expect(screen.queryByText("Add credits or upgrade")).not.toBeInTheDocument();
});
it("does not mistake a billing outage for exhausted usage and allows rechecking", async () => {
  statusMock
    .mockRejectedValueOnce(new Error("Unavailable"))
    .mockResolvedValueOnce(delinquent);
  setup();
  fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
  expect(
    await screen.findByRole("button", { name: "Update card" }),
  ).toBeEnabled();
  expect(screen.queryByText("Add credits or upgrade")).not.toBeInTheDocument();
});
it("does not offer billing mutations to a non-admin", async () => {
  statusMock.mockRejectedValue(
    new BillingRequestError("Only admins or owners can manage billing", 403),
  );
  setup();
  expect(
    await screen.findByText(/Ask your billing administrator/),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Update card" }),
  ).not.toBeInTheDocument();
  expect(screen.queryByText("Add credits or upgrade")).not.toBeInTheDocument();
});
it("never reuses the previous organization's delinquency state", async () => {
  const view = setup();
  await screen.findByRole("button", { name: "Update card" });
  statusMock.mockResolvedValue({
    hasActiveSubscription: false,
    cancelAtPeriodEnd: false,
  });
  mockAuth = { ...mockAuth, organizationId: "org_other" };
  view.rerender(
    <SWRConfig value={{ provider: () => new Map() }}>
      <BlockedChatBillingRecovery>
        <button>Other organization usage</button>
      </BlockedChatBillingRecovery>
    </SWRConfig>,
  );
  expect(await screen.findByText("Other organization usage")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Update card" }),
  ).not.toBeInTheDocument();
});
it("rechecks a reopened chat after successful payment without granting access itself", async () => {
  const first = setup();
  await screen.findByRole("button", { name: "Update card" });
  first.unmount();
  statusMock.mockResolvedValue({
    ...delinquent,
    subscriptionStatus: "active",
    renewalPaymentRequired: undefined,
  });
  setup();
  expect(await screen.findByText("Add credits or upgrade")).toBeVisible();
  expect(portalMock).not.toHaveBeenCalled();
});
it("does not treat an ambiguous organization as a free billing account", async () => {
  statusMock.mockRejectedValue(
    new BillingRequestError("No organization found", 404),
  );
  setup();
  expect(
    await screen.findByRole("button", { name: "Check again" }),
  ).toBeVisible();
  expect(screen.queryByText("Add credits or upgrade")).not.toBeInTheDocument();
});

it("does not recommend credits for delinquency outside automatic recovery", async () => {
  statusMock.mockResolvedValue({
    ...delinquent,
    renewalPaymentRequired: undefined,
    cancelAtPeriodEnd: true,
  });
  setup();
  expect(
    await screen.findByText(/Your subscription needs billing attention/),
  ).toBeVisible();
  expect(screen.queryByText("Add credits or upgrade")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Update card" }),
  ).not.toBeInTheDocument();
});

it("keeps a manual server-admitted retry available during billing lookup outages", async () => {
  statusMock.mockRejectedValue(new Error("Unavailable"));
  const onRetry = jest.fn();
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <BlockedChatBillingRecovery onRetry={onRetry}>
        <button>Upgrade</button>
      </BlockedChatBillingRecovery>
    </SWRConfig>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  expect(onRetry).toHaveBeenCalledTimes(1);
  expect(
    screen.queryByRole("button", { name: "Upgrade" }),
  ).not.toBeInTheDocument();
});

it.each(["focus", "online"])(
  "rechecks billing on %s after returning or reconnecting",
  async (eventName) => {
    jest.useFakeTimers();
    try {
      const { act } = await import("@testing-library/react");
      let view: ReturnType<typeof setup>;
      await act(async () => {
        view = setup();
      });
      expect(screen.getByRole("button", { name: "Update card" })).toBeVisible();
      statusMock.mockResolvedValue({
        ...delinquent,
        subscriptionStatus: "active",
        renewalPaymentRequired: undefined,
      });
      await act(async () => {
        jest.advanceTimersByTime(31_000);
      });
      await act(async () => {
        window.dispatchEvent(new Event(eventName));
        jest.advanceTimersByTime(1);
      });
      expect(statusMock).toHaveBeenCalledTimes(2);
      expect(
        screen.queryByRole("button", { name: "Update card" }),
      ).not.toBeInTheDocument();
      expect(screen.getByText("Add credits or upgrade")).toBeVisible();
      view!.unmount();
    } finally {
      jest.useRealTimers();
    }
  },
);

it("offers invoice authentication directly in the blocked chat", async () => {
  statusMock.mockResolvedValue({
    ...delinquent,
    renewalInvoicePayable: true,
    renewalPaymentFailure: "authentication_required",
  });
  jest
    .mocked(openRenewalInvoice)
    .mockRejectedValue(new Error("Invoice changed. Check again."));
  setup();
  fireEvent.click(
    await screen.findByRole("button", { name: "Complete payment" }),
  );
  await waitFor(() => expect(openRenewalInvoice).toHaveBeenCalledTimes(1));
  expect(
    await screen.findByText("Invoice changed. Check again."),
  ).toBeVisible();
  expect(portalMock).not.toHaveBeenCalled();
});
it("keeps canceled payment review ahead of usage purchases", async () => {
  statusMock.mockResolvedValue({
    hasActiveSubscription: false,
    cancelAtPeriodEnd: false,
    checkoutRequiresReview: true,
  });
  setup();
  expect(
    await screen.findByRole("link", { name: "Get billing help" }),
  ).toBeVisible();
  expect(screen.queryByText("Add credits or upgrade")).not.toBeInTheDocument();
});

it("offers an explicit entitlement refresh after a payment status check succeeds", async () => {
  statusMock.mockResolvedValueOnce(delinquent).mockResolvedValue({
    hasActiveSubscription: true,
    cancelAtPeriodEnd: false,
    subscriptionStatus: "active",
    renewalInvoicePaid: true,
  });
  setup();
  fireEvent.click(
    await screen.findByRole("button", { name: "Check payment status" }),
  );
  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith(
      expect.stringContaining("Refresh"),
      expect.objectContaining({
        action: expect.objectContaining({ label: "Refresh" }),
      }),
    ),
  );
});

it.each([
  [
    { ...delinquent, renewalPaymentRequired: false },
    "Payment is not confirmed yet. Review your invoice or update your card.",
  ],
  [
    {
      hasActiveSubscription: false,
      cancelAtPeriodEnd: false,
      checkoutRequiresReview: true,
    },
    "Your previous payment still needs review. Contact billing support.",
  ],
] as const)(
  "preserves status-check feedback for non-renewal recovery (%j)",
  async (status, feedback) => {
    statusMock.mockResolvedValue(status);
    setup();
    fireEvent.click(
      await screen.findByRole("button", { name: "Check payment status" }),
    );
    expect(await screen.findByText(feedback)).toBeVisible();
    expect(
      screen.queryByText("Add credits or upgrade"),
    ).not.toBeInTheDocument();
  },
);
