import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react";
import type { SubscriptionTier } from "@/types";

const mockUseQuery = jest.fn<any>();
const mockUseAction = jest.fn<any>(() => jest.fn());
let mockSubscription: SubscriptionTier = "pro";

jest.mock("convex/react", () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useAction: (...args: unknown[]) => mockUseAction(...args),
}));

jest.mock("@/convex/_generated/api", () => ({
  api: {
    extraUsage: {
      getExtraUsageSettings: "extraUsage.getExtraUsageSettings",
    },
    userCustomization: {
      getUserCustomization: "userCustomization.getUserCustomization",
    },
    rateLimitStatus: {
      getAgentRateLimitStatus: "rateLimitStatus.getAgentRateLimitStatus",
    },
  },
}));

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({
    user: {
      id: "user-1",
      email: "user@example.test",
      firstName: "Alex",
      lastName: "Tester",
      profilePictureUrl: null,
    },
  }),
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    subscription: mockSubscription,
    isCheckingProPlan: false,
  }),
}));

jest.mock("@/app/contexts/BillingAvailability", () => ({
  useBillingEnabled: () => true,
}));

jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

jest.mock("@/hooks/use-is-standalone", () => ({
  useIsStandalone: () => false,
}));

jest.mock("@/hooks/use-shortcut-platform", () => ({
  useShortcutPlatform: () => true,
}));

jest.mock("../ReferralRewardDialog", () => ({
  ReferralRewardDialog: () => null,
}));

jest.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children: React.ReactNode;
  }) => (
    <div data-testid="dropdown-root" data-open={String(Boolean(open))}>
      <button
        type="button"
        data-testid="toggle-menu"
        onClick={() => onOpenChange?.(!open)}
      >
        Toggle menu
      </button>
      {children}
    </div>
  ),
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuItem: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuSeparator: () => null,
  DropdownMenuShortcut: ({ children }: { children: React.ReactNode }) => (
    <span>{children}</span>
  ),
  DropdownMenuSub: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuSubTrigger: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuSubContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

const SidebarUserNav = require("../SidebarUserNav")
  .default as typeof import("../SidebarUserNav").default;

describe("SidebarUserNav subscription gating", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSubscription = "pro";
    mockUseQuery.mockReturnValue(undefined);
  });

  it("skips extraUsage and userCustomization queries while closed and subscribes when a paid user opens the menu", () => {
    render(<SidebarUserNav />);

    expect(mockUseQuery).toHaveBeenCalledWith(
      "extraUsage.getExtraUsageSettings",
      "skip",
    );
    expect(mockUseQuery).toHaveBeenCalledWith(
      "userCustomization.getUserCustomization",
      "skip",
    );
    expect(mockUseQuery).not.toHaveBeenCalledWith(
      "extraUsage.getExtraUsageSettings",
      {},
    );
    expect(mockUseQuery).not.toHaveBeenCalledWith(
      "userCustomization.getUserCustomization",
      {},
    );

    mockUseQuery.mockClear();
    fireEvent.click(screen.getByTestId("toggle-menu"));

    expect(mockUseQuery).toHaveBeenCalledWith(
      "extraUsage.getExtraUsageSettings",
      {},
    );
    expect(mockUseQuery).toHaveBeenCalledWith(
      "userCustomization.getUserCustomization",
      {},
    );

    mockUseQuery.mockClear();
    fireEvent.click(screen.getByTestId("toggle-menu"));

    expect(mockUseQuery).toHaveBeenCalledWith(
      "extraUsage.getExtraUsageSettings",
      "skip",
    );
    expect(mockUseQuery).toHaveBeenCalledWith(
      "userCustomization.getUserCustomization",
      "skip",
    );
  });

  it("keeps extraUsage and userCustomization skipped for free users even when the menu is open", () => {
    mockSubscription = "free";
    render(<SidebarUserNav />);

    fireEvent.click(screen.getByTestId("toggle-menu"));

    expect(mockUseQuery).not.toHaveBeenCalledWith(
      "extraUsage.getExtraUsageSettings",
      {},
    );
    expect(mockUseQuery).not.toHaveBeenCalledWith(
      "userCustomization.getUserCustomization",
      {},
    );
  });
});
