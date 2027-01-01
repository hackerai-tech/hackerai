import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React from "react";
import { SWRConfig } from "swr";
import ChatRouteLayout from "../layout";
import HomePageClient from "../HomePageClient";
import ChatPage from "../c/[id]/page";
import { BillingAvailabilityProvider } from "@/app/contexts/BillingAvailability";
import { redirectToPricing } from "@/app/hooks/usePricingDialog";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import type { SubscriptionTier } from "@/types";

type MockGlobalState = {
  subscription: SubscriptionTier;
  isCheckingProPlan: boolean;
  teamPricingDialogOpen: boolean;
  setTeamPricingDialogOpen: React.Dispatch<React.SetStateAction<boolean>>;
};

const mockGlobalStateContext = React.createContext<MockGlobalState | null>(
  null,
);

jest.mock("convex/react", () => ({
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
}));

jest.mock("@/app/hooks/useHasAuthenticatedBefore", () => ({
  useHasAuthenticatedBefore: () => true,
}));

jest.mock("@/app/components/ChatLayout", () => {
  const { PersistentChatHostContext } = jest.requireActual(
    "@/app/contexts/PersistentChatHostContext",
  );
  return {
    ChatLayout: ({ children }: { children: React.ReactNode }) => (
      <PersistentChatHostContext.Provider value={true}>
        {children}
      </PersistentChatHostContext.Provider>
    ),
  };
});

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn() }),
}));

jest.mock("@/app/hooks/usePentestgptMigration", () => ({
  usePentestgptMigration: () => ({ isMigrating: false, migrate: jest.fn() }),
}));

jest.mock("@/app/components/extra-usage", () => ({
  ExtraUsagePurchaseToast: () => null,
}));

jest.mock("@/app/contexts/ChatRoutePresentationContext", () => ({
  ChatRoutePresentationProvider: ({
    children,
  }: {
    children: React.ReactNode;
  }) => <>{children}</>,
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => {
    const state = require("react").useContext(mockGlobalStateContext);
    if (!state) throw new Error("Missing test global state");
    return state;
  },
}));

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "free-user" } }),
}));

jest.mock("@/app/hooks/useUpgrade", () => ({
  useUpgrade: () => ({ upgradeLoading: false, handleUpgrade: jest.fn() }),
}));

jest.mock("@/lib/analytics/client", () => ({
  addAuthenticatedExceptionStep: jest.fn(),
  captureAuthenticatedEvent: jest.fn(() => true),
  captureUpgradeCtaClick: jest.fn(),
  captureUpgradeCtaImpression: jest.fn(),
  captureQueuedAuthenticatedEvent: jest.fn(),
  getPermittedAnalyticsUserId: () => null,
  subscribeAuthenticatedAnalytics: () => () => {},
}));

jest.mock("@/app/components/UpgradeConfirmationDialog", () => ({
  __esModule: true,
  default: () => null,
}));

function ChatRoute({
  subscription = "free",
  children,
}: {
  subscription?: SubscriptionTier;
  children?: React.ReactNode;
}) {
  const [teamPricingDialogOpen, setTeamPricingDialogOpen] = React.useState(
    () => window.location.hash === "#team-pricing-seat-selection",
  );

  return (
    <SWRConfig value={{ provider: () => new Map() }}>
      <mockGlobalStateContext.Provider
        value={{
          subscription,
          isCheckingProPlan: false,
          teamPricingDialogOpen,
          setTeamPricingDialogOpen,
        }}
      >
        <ChatRouteLayout>{children}</ChatRouteLayout>
      </mockGlobalStateContext.Provider>
    </SWRConfig>
  );
}

const UpgradeButton = () => (
  <button onClick={() => redirectToPricing({ surface: "account_settings" })}>
    Upgrade plan
  </button>
);

describe("Plans from the chat routes", () => {
  beforeEach(() => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        hasActiveSubscription: true,
        cancelAtPeriodEnd: false,
        canSwitchToAnnual: true,
      }),
    }) as jest.Mock;
  });

  it.each([
    ["/", <HomePageClient key="home" />],
    ["/c/existing-chat", <ChatPage key="chat" />],
    ["/findings", <h1 key="findings">Findings</h1>],
  ])(
    "opens one plan dialog from an upgrade button on %s",
    async (path, page) => {
      window.history.replaceState({}, "", path);
      const user = userEvent.setup();
      render(
        <ChatRoute subscription="pro">
          {page}
          <UpgradeButton />
        </ChatRoute>,
      );

      await user.click(
        await screen.findByRole("button", { name: "Upgrade plan" }),
      );

      expect(
        await screen.findByRole("dialog", { name: "Upgrade your plan" }),
      ).toBeVisible();
      expect(window.location.pathname).toBe(path);
      // A second mounted dialog would count every view twice.
      expect(
        jest
          .mocked(captureAuthenticatedEvent)
          .mock.calls.filter(([event]) => event === "pricing_viewed"),
      ).toHaveLength(1);
    },
  );

  it("lets an Ultra monthly subscriber reach the annual switch", async () => {
    window.history.replaceState(
      {},
      "",
      "/?pricing_plan=ultra&pricing_billing=yearly#pricing",
    );
    render(<ChatRoute subscription="ultra" />);

    expect(
      await screen.findByRole("button", { name: "Switch to annual" }),
    ).toBeEnabled();
  });

  it("does not offer plans where billing is unavailable", async () => {
    window.history.replaceState({}, "", "/findings");
    const user = userEvent.setup();
    render(
      <BillingAvailabilityProvider billingEnabled={false}>
        <ChatRoute>
          <UpgradeButton />
        </ChatRoute>
      </BillingAvailabilityProvider>,
    );

    await user.click(
      await screen.findByRole("button", { name: "Upgrade plan" }),
    );

    expect(captureAuthenticatedEvent).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("Team pricing from an existing chat", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/c/existing-chat#pricing");
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        key: "hac46-pro-monthly-29-pricing",
        variant: "control",
        priceLookupKey: "pro-monthly-plan",
        displayedAmountDollars: 25,
        stripePriceId: "price_pro_25",
      }),
    }) as jest.Mock;
  });

  it("opens Team seat selection without leaving the chat route", async () => {
    const user = userEvent.setup();
    render(<ChatRoute />);

    await user.click(
      await screen.findByRole("button", { name: "View Team Plans" }),
    );

    expect(
      await screen.findByRole("dialog", { name: "Team Pricing" }),
    ).toBeVisible();
    expect(window.location.pathname).toBe("/c/existing-chat");
    expect(window.location.hash).toBe("#team-pricing-seat-selection");
  });

  it("restores Team seat selection from a selected-chat URL", async () => {
    window.history.replaceState(
      {},
      "",
      "/c/existing-chat?selectedPlan=yearly&numSeats=3#team-pricing-seat-selection",
    );

    render(<ChatRoute />);

    expect(
      await screen.findByRole("dialog", { name: "Team Pricing" }),
    ).toBeVisible();
  });

  it("opens Team seat selection after client-side navigation from /pricing even when initial state was closed", async () => {
    window.history.replaceState(
      {},
      "",
      "/?selectedPlan=yearly#team-pricing-seat-selection",
    );

    function ClientNavigatedRoute() {
      // Simulate GlobalState having initialized teamPricingDialogOpen=false on /pricing.
      const [teamPricingDialogOpen, setTeamPricingDialogOpen] =
        React.useState(false);

      return (
        <mockGlobalStateContext.Provider
          value={{
            subscription: "free",
            isCheckingProPlan: false,
            teamPricingDialogOpen,
            setTeamPricingDialogOpen,
          }}
        >
          <ChatRouteLayout>
            <div />
          </ChatRouteLayout>
        </mockGlobalStateContext.Provider>
      );
    }

    render(<ClientNavigatedRoute />);

    expect(
      await screen.findByRole("dialog", { name: "Team Pricing" }),
    ).toBeVisible();
    const params = new URLSearchParams(window.location.search);
    expect(params.get("selectedPlan")).toBe("yearly");
  });
});
