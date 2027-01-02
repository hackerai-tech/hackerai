import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import type { TeamExtraUsageStatusResponse } from "@/lib/billing/team-extra-usage-status";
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
  DropdownMenuItem: ({
    children,
    onSelect,
  }: {
    children: React.ReactNode;
    onSelect?: (event: Event) => void;
  }) => <div onClick={() => onSelect?.(new Event("select"))}>{children}</div>,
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

describe("SidebarUserNav usage", () => {
  const loadUsage = jest.fn<any>();
  const usageLeft = (remaining: number) => ({
    monthly: {
      remaining,
      limit: 100,
      used: 100 - remaining,
      usagePercentage: 100 - remaining,
      resetTime: null,
    },
    monthlyBudgetUsd: 25,
  });
  const nav = () => (
    <SWRConfig value={{ provider: () => new Map() }}>
      <SidebarUserNav />
    </SWRConfig>
  );
  const toggleMenu = () => fireEvent.click(screen.getByTestId("toggle-menu"));
  const openUsage = () => {
    toggleMenu();
    fireEvent.click(screen.getByText("Usage"));
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockSubscription = "pro";
    mockUseQuery.mockReturnValue(undefined);
    loadUsage.mockReset();
    mockUseAction.mockReturnValue(loadUsage);
  });

  it("reloads usage once each time the menu is reopened", async () => {
    loadUsage.mockResolvedValueOnce(usageLeft(80));
    render(nav());
    openUsage();
    expect(await screen.findByText("80% left")).toBeInTheDocument();
    expect(loadUsage).toHaveBeenCalledTimes(1);

    loadUsage.mockResolvedValueOnce(usageLeft(35));
    toggleMenu();
    toggleMenu();

    expect(await screen.findByText("35% left")).toBeInTheDocument();
    expect(loadUsage).toHaveBeenCalledTimes(2);
  });

  it("retries on reopen after usage failed to load", async () => {
    loadUsage.mockRejectedValueOnce(new Error("offline"));
    render(nav());
    openUsage();
    expect(await screen.findByText("Unable to load usage")).toBeInTheDocument();
    expect(loadUsage).toHaveBeenCalledTimes(1);

    loadUsage.mockResolvedValueOnce(usageLeft(60));
    toggleMenu();
    toggleMenu();

    expect(await screen.findByText("60% left")).toBeInTheDocument();
  });

  it("shows the new plan's usage when the plan changes during a load", async () => {
    let resolvePro: (usage: unknown) => void = () => {};
    loadUsage.mockImplementation(({ subscription }: any) =>
      subscription === "pro"
        ? new Promise((resolve) => {
            resolvePro = resolve;
          })
        : Promise.resolve(usageLeft(90)),
    );
    const { rerender } = render(nav());
    openUsage();

    mockSubscription = "ultra";
    rerender(nav());
    expect(await screen.findByText("90% left")).toBeInTheDocument();

    await act(async () => resolvePro(usageLeft(10)));
    expect(screen.getByText("90% left")).toBeInTheDocument();
  });

  describe("on a Team plan", () => {
    const personalSettings = (query: unknown, args: unknown) => {
      if (args === "skip") return undefined;
      return query === "extraUsage.getExtraUsageSettings"
        ? { balanceDollars: 999, monthlySpentDollars: 888 }
        : { extra_usage_enabled: true };
    };
    const teamStatus: TeamExtraUsageStatusResponse = {
      enabled: true,
      balanceDollars: 85.5,
      autoReloadEnabled: false,
      monthlyCapDollars: 300,
      monthlySpentDollars: 120,
      memberDisabled: false,
      memberMonthlyLimitDollars: null,
      memberMonthlySpentDollars: 14.25,
      isAdmin: false,
    };
    const originalFetch = global.fetch;

    const openTeamUsage = async (overrides = {}) => {
      global.fetch = jest.fn<any>().mockResolvedValue({
        ok: true,
        json: async () => ({ ...teamStatus, ...overrides }),
      }) as any;
      mockSubscription = "team";
      mockUseQuery.mockImplementation(personalSettings);
      loadUsage.mockResolvedValue(usageLeft(50));
      render(nav());
      openUsage();
      await screen.findByText("50% left");
    };

    afterEach(() => {
      global.fetch = originalFetch;
      mockUseQuery.mockReset();
    });

    it("shows the shared team pool instead of the personal balance", async () => {
      await openTeamUsage();

      expect(await screen.findByText("$85.50 available")).toBeInTheDocument();
      expect(screen.getByText("$120.00 spent")).toBeInTheDocument();
      expect(screen.getByText("$300.00 limit")).toBeInTheDocument();
      expect(screen.queryByText("$999.00 available")).not.toBeInTheDocument();
    });

    it("reloads the team pool when the menu is reopened right away", async () => {
      await openTeamUsage();
      expect(await screen.findByText("$85.50 available")).toBeInTheDocument();

      (global.fetch as jest.Mock<any>).mockResolvedValue({
        ok: true,
        json: async () => ({ ...teamStatus, balanceDollars: 25 }),
      });
      toggleMenu();
      toggleMenu();

      expect(await screen.findByText("$25.00 available")).toBeInTheDocument();
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it("says the team pool is loading, then that it failed, beside included usage", async () => {
      let failTeamStatus: () => void = () => {};
      global.fetch = jest.fn<any>().mockReturnValue(
        new Promise((resolve) => {
          failTeamStatus = () => resolve({ ok: false, status: 500 });
        }),
      ) as any;
      mockSubscription = "team";
      loadUsage.mockResolvedValue(usageLeft(50));
      render(nav());
      openUsage();

      expect(await screen.findByText("50% left")).toBeInTheDocument();
      expect(screen.getByText("Team extra usage")).toBeInTheDocument();
      expect(screen.getByText("Loading...")).toBeInTheDocument();

      await act(async () => failTeamStatus());
      expect(await screen.findByText("Unable to load")).toBeInTheDocument();
      expect(screen.getByText("50% left")).toBeInTheDocument();
    });

    it("shows the member's own spend when an admin set them a limit", async () => {
      await openTeamUsage({ memberMonthlyLimitDollars: 50 });

      expect(await screen.findByText("$14.25 spent")).toBeInTheDocument();
      expect(screen.getByText("$50.00 limit")).toBeInTheDocument();
    });

    it("does not offer the pool to a member an admin has paused", async () => {
      await openTeamUsage({ memberDisabled: true });

      expect(await screen.findByText("Paused")).toBeInTheDocument();
      expect(screen.queryByText(/available/)).not.toBeInTheDocument();
    });
  });
});
