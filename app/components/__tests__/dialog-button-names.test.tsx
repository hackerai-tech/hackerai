import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { ChatLayoutListsProvider } from "@/app/contexts/ChatLayoutLists";
import { MessageSearchDialog } from "../MessageSearchDialog";
import PricingDialog from "../PricingDialog";
import { ManageSeatsDialog } from "../TeamDialogs";
import TeamPricingDialog from "../TeamPricingDialog";
import { TeamTab } from "../TeamTab";

let mockSubscription = "free";

jest.mock("@/app/contexts/GlobalState", () => {
  const state = () => ({
    subscription: mockSubscription,
    isCheckingProPlan: false,
    setTeamPricingDialogOpen: jest.fn(),
    setChatSidebarOpen: jest.fn(),
    closeSidebar: jest.fn(),
    markChatNavigationStarted: jest.fn(),
  });
  return { useGlobalState: state, useGlobalStateActions: state };
});
jest.mock("@/app/contexts/DesktopWorkflow", () => ({
  useDesktopWorkflow: () => ({ enabled: false }),
  recordDesktopAction: jest.fn(),
}));
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "synthetic-user" } }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
jest.mock("@/app/hooks/useChats", () => ({
  useChats: () => ({
    results: [],
    status: "Exhausted",
    loadMore: jest.fn(),
    isLoading: false,
  }),
}));
jest.mock("@/app/hooks/useUpgrade", () => ({
  useUpgrade: () => ({ upgradeLoading: false, handleUpgrade: jest.fn() }),
}));
jest.mock("@/lib/analytics/client", () => ({
  addAuthenticatedExceptionStep: jest.fn(),
  captureAuthenticatedEvent: jest.fn(() => true),
  captureUpgradeCtaImpression: jest.fn(),
  captureQueuedAuthenticatedEvent: jest.fn(),
  getIdentifiedAnalyticsUserId: () => null,
  getPermittedAnalyticsUserId: () => null,
  subscribeAuthenticatedAnalytics: () => () => {},
}));
jest.mock("../UpgradeConfirmationDialog", () => ({
  __esModule: true,
  default: () => null,
}));

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  mockSubscription = "free";
  window.history.replaceState({}, "", "/");
});

const team = {
  members: [],
  invitations: [],
  isAdmin: true,
  teamInfo: {
    teamId: "team",
    teamName: "Example team",
    currentSeats: 2,
    totalSeats: 3,
    availableSeats: 1,
    billingPeriod: "monthly",
  },
};

it.each<[string, string, ReactElement, string[]]>([
  [
    "plan dialog",
    "free",
    <PricingDialog key="plan" isOpen onClose={jest.fn()} />,
    ["Close"],
  ],
  [
    "Team plan dialog",
    "free",
    <TeamPricingDialog key="team" isOpen onClose={jest.fn()} />,
    ["Close", "Decrease seats", "Increase seats"],
  ],
  [
    "task search",
    "free",
    <ChatLayoutListsProvider key="search">
      <MessageSearchDialog isOpen onClose={jest.fn()} />
    </ChatLayoutListsProvider>,
    ["Close"],
  ],
  [
    "seat dialog",
    "team",
    <ManageSeatsDialog
      key="seats"
      open
      onOpenChange={jest.fn()}
      currentSeats={3}
      totalUsedSeats={2}
      onSuccess={jest.fn()}
    />,
    ["Close", "Decrease seats", "Increase seats"],
  ],
  ["member list", "team", <TeamTab key="members" />, ["Team options"]],
])("names every button in the %s", async (_, subscription, view, names) => {
  mockSubscription = subscription;
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => team,
  })) as unknown as typeof fetch;
  render(view);

  for (const name of names) {
    expect(
      (await screen.findAllByRole("button", { name })).length,
    ).toBeGreaterThan(0);
  }
  expect(screen.queryAllByRole("button", { name: "" })).toEqual([]);
});

it("names the seat count field after its visible label", () => {
  render(
    <ManageSeatsDialog
      open
      onOpenChange={jest.fn()}
      currentSeats={3}
      totalUsedSeats={2}
      onSuccess={jest.fn()}
    />,
  );
  expect(
    screen.getByRole("spinbutton", { name: "Number of seats" }),
  ).toHaveValue(3);
});
