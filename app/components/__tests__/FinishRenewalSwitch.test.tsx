import "@testing-library/jest-dom";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useUpgrade } from "@/app/hooks/useUpgrade";
import { openRenewalSwitch } from "@/lib/billing/renewal-switch-dialog";
import { FinishRenewalSwitchNotice } from "../FinishRenewalSwitch";
import { RegionalSubscriptionGate } from "../RegionalSubscriptionGate";
import { RenewalSwitchDialog } from "../RenewalSwitchDialog";

// The dialog, paywall, reminder and checkout hook are real. Only the account,
// the server, analytics and the Desktop bridge are replaced.
let mockAuth: { user: { id: string } | null; organizationId?: string };
let mockSubscription: string;
let mockDesktop: boolean;
let needsPlanToChat: boolean;
const mockOpenCheckout = jest.fn();
const mockFetch = jest.fn();

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => mockAuth,
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    subscription: mockSubscription,
    isCheckingProPlan: false,
  }),
}));
jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: () => mockDesktop,
  openSubscriptionCheckout: (...args: unknown[]) => mockOpenCheckout(...args),
}));
jest.mock("@/lib/billing/client", () => ({
  downgradeSubscription: async () => ({ checkoutRequired: true }),
  markSubscriptionStatusDirty: () => {},
}));
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: () => true,
  captureQueuedAuthenticatedEvent: () => true,
  getPostHogRequestHeaders: () => ({}),
  newCheckoutAttemptId: () => "11111111-1111-4111-8111-111111111111",
}));
jest.mock("sonner", () => ({ toast: { error: jest.fn(), info: jest.fn() } }));

function PickUltra() {
  const { handleUpgrade } = useUpgrade();
  return (
    <button
      onClick={() =>
        void handleUpgrade("ultra-monthly-plan", undefined, undefined, "free")
      }
    >
      Pick Ultra
    </button>
  );
}
const app = () => (
  <>
    <RenewalSwitchDialog />
    <RegionalSubscriptionGate running={false}>
      <FinishRenewalSwitchNotice />
      <button>Send task</button>
    </RegionalSubscriptionGate>
    <PickUltra />
  </>
);

/** Accepts Pro+, which opens checkout, then closes the dialog unpaid. */
async function acceptThenLeaveCheckout() {
  act(() =>
    openRenewalSwitch({
      offer: {
        targetPlan: "pro-plus-monthly-plan",
        targetAmountDollars: 60,
        currency: "usd",
      },
      surface: "blocked_chat",
      renewalAmount: "$200.00",
      onChanged: async () => undefined,
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Switch to Pro+" }));
  await waitFor(() => expect(checkoutPlans()).toEqual([PRO_PLUS]));
  await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
}

const PRO_PLUS = "pro-plus-monthly-plan";
const checkoutPlans = () =>
  mockFetch.mock.calls
    .filter(([url]) => url === "/api/subscribe")
    .map(([, init]) => JSON.parse(init.body).plan);
const passTime = (ms: number) => {
  const later = Date.now() + ms;
  jest.spyOn(Date, "now").mockReturnValue(later);
};

describe("an accepted Pro+ switch that is not paid yet", () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    mockAuth = { user: { id: "user_1" }, organizationId: "org_1" };
    mockSubscription = "free";
    mockDesktop = true;
    needsPlanToChat = true;
    mockOpenCheckout.mockReset().mockResolvedValue(true);
    mockFetch.mockReset().mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url === "/api/subscribe"
          ? { url: "https://checkout.stripe.com/c/pay/cs_test_1" }
          : url.includes("pro-monthly")
            ? {
                priceLookupKey: "pro-monthly-plan",
                displayedAmountDollars: 29,
                currency: "usd",
                billingInterval: "month",
                stripePriceId: "price_1",
              }
            : {
                assignment: needsPlanToChat
                  ? { variant: "test", country: "IN" }
                  : null,
              },
    }));
    global.fetch = mockFetch;
  });

  it("leads back to Pro+ checkout instead of offering Pro", async () => {
    render(app());
    await screen.findByText("Choose a subscription to start");
    await acceptThenLeaveCheckout();

    expect(screen.getByTestId("finish-renewal-switch")).toHaveTextContent(
      "$60 / month",
    );
    expect(
      screen.queryByText("Choose a subscription to start"),
    ).not.toBeInTheDocument();
    passTime(31_000); // Past the double-click guard on checkout.
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to checkout" }),
    );
    await waitFor(() => expect(checkoutPlans()).toEqual([PRO_PLUS, PRO_PLUS]));
    expect(mockOpenCheckout).toHaveBeenCalledTimes(2);
  });

  it("survives an app restart, but not Stripe's 24-hour checkout limit", async () => {
    const first = render(app());
    await acceptThenLeaveCheckout();
    first.unmount();

    const second = render(app());
    expect(await screen.findByText("Finish switching to Pro+")).toBeVisible();
    second.unmount();

    passTime(24 * 60 * 60 * 1000 + 1);
    render(app());
    expect(
      await screen.findByText("Choose a subscription to start"),
    ).toBeVisible();
  });

  it("gives way once the customer picks another plan", async () => {
    render(app());
    await acceptThenLeaveCheckout();
    await userEvent.click(screen.getByRole("button", { name: "Pick Ultra" }));
    expect(
      await screen.findByText("Choose a subscription to start"),
    ).toBeVisible();
    expect(
      screen.queryByText("Finish switching to Pro+"),
    ).not.toBeInTheDocument();
  });

  it("keeps the reminder when opening another plan fails", async () => {
    render(app());
    await acceptThenLeaveCheckout();
    mockFetch.mockImplementation(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: "Try again" }),
    }));
    await userEvent.click(screen.getByRole("button", { name: "Pick Ultra" }));
    await waitFor(() => expect(checkoutPlans()).toHaveLength(2));
    expect(screen.getByText("Finish switching to Pro+")).toBeVisible();
  });

  it.each([
    ["account", { user: { id: "user_2" }, organizationId: "org_1" }],
    ["organization", { user: { id: "user_1" }, organizationId: "org_2" }],
  ])("is never shown to, or cleared by, another %s", async (_label, auth) => {
    const view = render(app());
    await acceptThenLeaveCheckout();
    const accepted = mockAuth;
    mockAuth = auth;
    view.rerender(app());
    expect(
      await screen.findByText("Choose a subscription to start"),
    ).toBeVisible();
    expect(
      screen.queryByText("Finish switching to Pro+"),
    ).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Pick Ultra" }));
    await waitFor(() => expect(mockOpenCheckout).toHaveBeenCalledTimes(2));
    mockAuth = accepted;
    view.rerender(app());
    expect(await screen.findByText("Finish switching to Pro+")).toBeVisible();
  });

  describe("when Free can still chat", () => {
    beforeEach(() => {
      needsPlanToChat = false;
    });

    it("shows a Desktop notice above the message box that can be hidden", async () => {
      render(app());
      await acceptThenLeaveCheckout();
      expect(
        screen.getByRole("region", { name: "Finish switching to Pro+" }),
      ).toHaveTextContent("It starts when you pay $60/month at checkout.");
      expect(screen.getByText("Send task")).toBeVisible();

      passTime(31_000);
      await userEvent.click(
        screen.getByRole("button", { name: "Continue to checkout" }),
      );
      await waitFor(() =>
        expect(checkoutPlans()).toEqual([PRO_PLUS, PRO_PLUS]),
      );
      await userEvent.click(
        screen.getByRole("button", { name: "Hide Pro+ checkout notice" }),
      );
      expect(screen.queryByRole("region")).not.toBeInTheDocument();
    });

    it("disappears at the 24-hour limit while the app stays open", async () => {
      const first = render(app());
      await acceptThenLeaveCheckout();
      first.unmount();

      jest.useFakeTimers({ now: Date.now() });
      try {
        render(app());
        await act(() => jest.advanceTimersByTimeAsync(23 * 60 * 60 * 1000));
        expect(screen.getByRole("region")).toBeVisible();
        await act(() => jest.advanceTimersByTimeAsync(60 * 60 * 1000));
        expect(screen.queryByRole("region")).not.toBeInTheDocument();
      } finally {
        jest.useRealTimers();
      }
    });

    it("shows no notice on the web, where checkout replaces the page", async () => {
      mockDesktop = false;
      render(app());
      await acceptThenLeaveCheckout();
      expect(screen.queryByRole("region")).not.toBeInTheDocument();
    });

    it("disappears once Pro+ is active", async () => {
      const view = render(app());
      await acceptThenLeaveCheckout();
      expect(screen.getByRole("region")).toBeVisible();
      mockSubscription = "pro-plus";
      view.rerender(app());
      expect(screen.queryByRole("region")).not.toBeInTheDocument();
    });
  });
});
