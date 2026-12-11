import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

let mockSubscription: "free" | "pro" | "pro-plus" | "ultra" | "team" = "free";
const mockRedirectToPricing = jest.fn();
const mockCaptureUpgradeCtaImpression = jest.fn();
const mockHandleUpgrade = jest.fn();

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "user_1" }, loading: false }),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    subscription: mockSubscription,
    isCheckingProPlan: false,
    toggleChatSidebar: jest.fn(),
    initializeNewChat: jest.fn(),
    closeSidebar: jest.fn(),
    setChatSidebarOpen: jest.fn(),
  }),
}));

jest.mock("@/app/contexts/BillingAvailability", () => ({
  useBillingEnabled: () => true,
}));

jest.mock("@/app/hooks/usePricingDialog", () => ({
  redirectToPricing: (...args: unknown[]) => mockRedirectToPricing(...args),
}));

jest.mock("@/app/hooks/useUpgrade", () => ({
  useUpgrade: () => ({
    upgradeLoading: false,
    handleUpgrade: mockHandleUpgrade,
  }),
}));

jest.mock("@/lib/analytics/client", () => ({
  captureUpgradeCtaImpression: (...args: unknown[]) =>
    mockCaptureUpgradeCtaImpression(...args),
}));

jest.mock("../ComputerPanelToggle", () => ({
  WorkspaceFilesShortcut: () => null,
}));

jest.mock("../UpgradeConfirmationDialog", () => ({
  __esModule: true,
  default: ({
    isOpen,
    targetPlan,
    quantity,
  }: {
    isOpen: boolean;
    targetPlan: string;
    quantity?: number;
  }) =>
    isOpen ? (
      <div
        data-testid="team-upgrade-confirmation"
        data-plan={targetPlan}
        data-quantity={quantity}
      />
    ) : null,
}));

const ChatHeader = require("../ChatHeader")
  .default as typeof import("../ChatHeader").default;
const { UsageTab } = require("../UsageTab") as typeof import("../UsageTab");
const TeamPricingDialog = require("../TeamPricingDialog")
  .default as typeof import("../TeamPricingDialog").default;

describe("In-app conversion surfaces", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSubscription = "free";
    window.history.replaceState({}, "", "/");
  });

  it("keeps a compact Upgrade CTA visible in active chats for Free users and hides it for paid users", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ChatHeader
        hasMessages
        hasActiveChat
        isExistingChat
        id="chat_1"
        chatTitle="Pentest recon"
      />,
    );

    const upgradeButton = screen.getByTestId("active-chat-upgrade-button");
    expect(upgradeButton).toBeVisible();
    expect(mockCaptureUpgradeCtaImpression).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: "chat_header_desktop",
        source: "active_chat_header",
        from_tier: "free",
        cta_text: "Upgrade",
      }),
    );

    await user.click(upgradeButton);
    expect(mockRedirectToPricing).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: "chat_header_desktop",
        source: "active_chat_header",
        from_tier: "free",
        cta_text: "Upgrade",
      }),
    );

    mockSubscription = "pro";
    rerender(
      <ChatHeader
        hasMessages
        hasActiveChat
        isExistingChat
        id="chat_1"
        chatTitle="Pentest recon"
      />,
    );
    expect(
      screen.queryByTestId("active-chat-upgrade-button"),
    ).not.toBeInTheDocument();
  });

  it("keeps New Task visible while a newly created chat waits for its generated title", () => {
    const { rerender } = render(
      <ChatHeader
        hasMessages
        hasActiveChat
        isExistingChat
        isNewlyCreatedChat
        id="chat_new"
        chatTitle={null}
      />,
    );

    expect(screen.getByText("New Task")).toBeVisible();
    expect(screen.getByTestId("share-chat-button")).toHaveClass("opacity-0");

    rerender(
      <ChatHeader
        hasMessages
        hasActiveChat
        isExistingChat
        isNewlyCreatedChat
        id="chat_new"
        chatTitle="Enumerate subdomains"
      />,
    );

    expect(screen.getByText("Enumerate subdomains")).toBeVisible();
    expect(screen.getByTestId("share-chat-button")).toHaveClass("opacity-100");
  });

  it("shows a clear Free summary and Upgrade CTA in UsageTab", async () => {
    const user = userEvent.setup();
    render(<UsageTab />);

    expect(screen.getByText("Free plan")).toBeVisible();
    await user.click(screen.getByRole("button", { name: /Upgrade plan/i }));
    expect(mockRedirectToPricing).toHaveBeenCalledWith({
      surface: "usage_tab",
      source: "account_settings",
      from_tier: "free",
      cta_text: "Upgrade plan",
    });
  });

  it.each(["pro-plus", "ultra"] as const)(
    "routes %s subscribers switching to Team through UpgradeConfirmationDialog instead of raw checkout",
    async (tier) => {
      mockSubscription = tier;
      const user = userEvent.setup();
      render(<TeamPricingDialog isOpen onClose={jest.fn()} />);

      await user.click(
        screen.getAllByRole("button", { name: /Continue to billing/i })[0],
      );

      expect(screen.getByTestId("team-upgrade-confirmation")).toHaveAttribute(
        "data-plan",
        "team-monthly-plan",
      );
      expect(screen.getByTestId("team-upgrade-confirmation")).toHaveAttribute(
        "data-quantity",
        "2",
      );
      expect(mockHandleUpgrade).not.toHaveBeenCalled();
    },
  );
});
