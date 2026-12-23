import "@testing-library/jest-dom";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockCapture = jest.fn();
const mockQueued = jest.fn();
const mockGetCheckoutAuthRecovery = jest.fn<() => Promise<unknown>>();

jest.mock("@/lib/actions/checkout-auth-recovery", () => ({
  getCheckoutAuthRecovery: () => mockGetCheckoutAuthRecovery(),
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
  isTauriEnvironment: () => false,
}));

const { CheckoutAuthRecoveryOffer } =
  require("../CheckoutAuthRecoveryPanel") as typeof import("../CheckoutAuthRecoveryPanel");

const recovery = {
  variant: "test",
  plan: "pro-monthly-plan",
  amountCents: 2900,
  attempt: "attempt_fake_token",
  status: "open",
};
const action = () =>
  screen.getByRole("button", { name: /Verify or change card|Opening/ });
const exposures = () =>
  mockCapture.mock.calls.filter(
    ([event]) => event === "checkout_auth_recovery_exposure",
  );

describe("CheckoutAuthRecoveryOffer", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCheckoutAuthRecovery.mockResolvedValue(recovery);
  });

  it("checks a quick return even when the cached status predates the billing account", async () => {
    const { rememberCheckoutNavigation } =
      await import("@/lib/billing/checkout-navigation-guard");
    const { unmount } = render(
      <CheckoutAuthRecoveryOffer
        hasBillingAccount={false}
        busy={false}
        onContinue={jest.fn(async () => undefined)}
      />,
    );
    expect(mockGetCheckoutAuthRecovery).not.toHaveBeenCalled();
    unmount();
    rememberCheckoutNavigation({
      attemptId: "ca_return_123",
      plan: "pro-monthly-plan",
      startedAt: Date.now(),
    });
    render(
      <CheckoutAuthRecoveryOffer
        hasBillingAccount={false}
        busy={false}
        onContinue={jest.fn(async () => undefined)}
      />,
    );
    await screen.findByRole("button", { name: /Verify or change card/ });
    window.sessionStorage.clear();
  });

  it("keeps immediate email returns out of the original pricing experiment", async () => {
    mockGetCheckoutAuthRecovery.mockResolvedValue({
      ...recovery,
      immediate: true,
    });
    render(
      <CheckoutAuthRecoveryOffer
        hasBillingAccount
        busy={false}
        onContinue={jest.fn(async () => undefined)}
      />,
    );
    await userEvent.click(
      await screen.findByRole("button", { name: /Verify or change card/ }),
    );
    expect(mockCapture.mock.calls.map(([event]) => event)).toEqual([
      "checkout_auth_immediate_shown",
      "checkout_auth_immediate_clicked",
    ]);
    expect(mockQueued.mock.calls.map(([args]) => args)).toEqual([
      {
        event: "checkout_auth_immediate_shown",
        properties: {
          surface: "pricing_dialog",
          requested_plan: "pro-monthly-plan",
          checkout_status: "open",
        },
        dedupeKey: "pricing_dialog:attempt_fake_token",
      },
      {
        event: "checkout_auth_immediate_clicked",
        properties: {
          surface: "pricing_dialog",
          requested_plan: "pro-monthly-plan",
          checkout_status: "open",
        },
        dedupeKey: "pricing_dialog:attempt_fake_token",
        sendInstantly: true,
      },
    ]);
  });

  it("sends one checkout request while Stripe is opening", async () => {
    const onContinue = jest.fn(() => new Promise<never>(() => {}));
    render(
      <CheckoutAuthRecoveryOffer
        hasBillingAccount
        busy={false}
        onContinue={onContinue}
      />,
    );
    await userEvent.click(
      await screen.findByRole("button", { name: /Verify or change card/ }),
    );
    await userEvent.click(action());
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(action()).toHaveTextContent("Opening…");
    expect(action()).toBeDisabled();
  });

  it("offers the action again after a checkout error that is not stale", async () => {
    const onContinue = jest.fn(async () => ({ openedInBrowser: false }));
    render(
      <CheckoutAuthRecoveryOffer
        hasBillingAccount
        busy={false}
        onContinue={onContinue}
      />,
    );
    await userEvent.click(
      await screen.findByRole("button", { name: /Verify or change card/ }),
    );
    await waitFor(() => expect(action()).toBeEnabled());
    expect(action()).toHaveTextContent("Verify or change card");
    expect(
      screen.queryByText("This checkout can’t be resumed"),
    ).not.toBeInTheDocument();
  });

  it("waits while another checkout from the dialog is starting", async () => {
    const onContinue = jest.fn(async () => undefined);
    render(
      <CheckoutAuthRecoveryOffer
        hasBillingAccount
        busy
        onContinue={onContinue}
      />,
    );
    expect(
      await screen.findByRole("button", { name: /Verify or change card/ }),
    ).toBeDisabled();
  });

  it("rechecks after returning through the back/forward cache and hides a finished recovery", async () => {
    render(
      <CheckoutAuthRecoveryOffer
        hasBillingAccount
        busy={false}
        onContinue={jest.fn(async () => undefined)}
      />,
    );
    await screen.findByRole("button", { name: /Verify or change card/ });
    mockGetCheckoutAuthRecovery.mockResolvedValue(null);
    await act(async () => {
      window.dispatchEvent(
        Object.assign(new Event("pageshow"), { persisted: true }),
      );
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Verify or change card/ }),
      ).not.toBeInTheDocument(),
    );
    expect(mockGetCheckoutAuthRecovery).toHaveBeenCalledTimes(2);
    expect(exposures()).toHaveLength(1);
  });

  it.each([
    ["an annual plan", { ...recovery, plan: "pro-yearly-plan" }],
    ["a zero amount", { ...recovery, amountCents: 0 }],
    ["a missing attempt", { ...recovery, attempt: "" }],
    ["an unknown status", { ...recovery, status: "paid" }],
    ["an unknown variant", { ...recovery, variant: "holdout" }],
  ])("ignores a lookup with %s", async (_label, value) => {
    mockGetCheckoutAuthRecovery.mockResolvedValue(value);
    render(
      <CheckoutAuthRecoveryOffer
        hasBillingAccount
        busy={false}
        onContinue={jest.fn(async () => undefined)}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockGetCheckoutAuthRecovery).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
    expect(mockCapture).not.toHaveBeenCalled();
  });
});
