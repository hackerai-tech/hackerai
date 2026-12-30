import "@testing-library/jest-dom";
import type { ReactElement } from "react";
import {
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { SWRConfig } from "swr";
import type { SubscriptionTier } from "@/types/chat";
import type { TeamExtraUsageStatusResponse } from "@/lib/billing/team-extra-usage-status";

let mockSubscription: SubscriptionTier;
let mockMaxEntitlement: unknown;
let mockIsMobile: boolean;
let mockAuthState: {
  user: { id: string } | null;
  organizationId: string | null;
  loading: boolean;
};
const noExtraUsage = {
  extraUsageAvailable: false,
  reason: "disabled",
  hasBalance: false,
  autoReloadEnabled: false,
};
const teamFundedExtraUsage: TeamExtraUsageStatusResponse = {
  enabled: true,
  balanceDollars: 42.5,
  autoReloadEnabled: false,
  monthlyCapDollars: 200,
  monthlySpentDollars: 35,
  memberDisabled: false,
  memberMonthlyLimitDollars: 50,
  memberMonthlySpentDollars: 10,
  monthlyRemainingDollars: 40,
  isAdmin: true,
};
const teamUnfundedExtraUsage: TeamExtraUsageStatusResponse = {
  enabled: false,
  balanceDollars: 0,
  autoReloadEnabled: false,
  monthlyCapDollars: null,
  monthlySpentDollars: 0,
  memberDisabled: false,
  memberMonthlyLimitDollars: null,
  memberMonthlySpentDollars: 0,
  monthlyRemainingDollars: null,
  isAdmin: true,
};
const mockUseQuery = jest.fn((_query: unknown, args: unknown) =>
  args === "skip" ? undefined : mockMaxEntitlement,
);
const mockRedirectToPricing = jest.fn();
const mockOpenSettingsDialog = jest.fn();
const mockFetch = jest.fn<typeof fetch>();

const render = (ui: ReactElement) =>
  rtlRender(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      {ui}
    </SWRConfig>,
  );

Object.defineProperty(globalThis, "ResizeObserver", {
  configurable: true,
  value: class ResizeObserverMock {
    observe() {
      return undefined;
    }

    unobserve() {
      return undefined;
    }

    disconnect() {
      return undefined;
    }
  },
});

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    subscription: mockSubscription,
  }),
}));

jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mockIsMobile,
}));

jest.mock("@/app/hooks/usePricingDialog", () => ({
  redirectToPricing: (...args: unknown[]) => mockRedirectToPricing(...args),
}));

jest.mock("@/lib/utils/settings-dialog", () => ({
  openSettingsDialog: (...args: unknown[]) => mockOpenSettingsDialog(...args),
}));

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => mockAuthState,
}));

jest.mock("convex/react", () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
}));

const { ModelSelector } = jest.requireActual<
  typeof import("../../ModelSelector")
>("../../ModelSelector");

describe("ModelSelector", () => {
  beforeEach(() => {
    mockSubscription = "pro";
    mockMaxEntitlement = undefined;
    mockIsMobile = false;
    mockAuthState = {
      user: { id: "user_1" },
      organizationId: "org_1",
      loading: false,
    };
    mockUseQuery.mockClear();
    mockRedirectToPricing.mockClear();
    mockOpenSettingsDialog.mockClear();
    mockFetch.mockReset();
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  it("skips the Max entitlement query until a Pro user opens the selector", () => {
    render(<ModelSelector value="auto" onChange={jest.fn()} mode="agent" />);

    expect(mockUseQuery).toHaveBeenLastCalledWith(expect.anything(), "skip");

    fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));

    expect(mockUseQuery).toHaveBeenLastCalledWith(expect.anything(), {});
  });

  const TIER_DESCRIPTIONS = [
    ["Auto", "Balances speed and reasoning for each request."],
    ["HackerAI Fast", "Quick answers and straightforward tasks."],
    ["HackerAI Pro", "Deeper reasoning for technical tasks."],
    ["HackerAI Max", "Advanced reasoning for complex investigations."],
  ] as const;

  // Provider, version and reasoning-effort copy must not reach the selector.
  const PROVIDER_COPY = /Powered by|DeepSeek|Grok|Flash|reasoning effort|V4/i;

  const getOptionRow = (label: string) =>
    screen
      .getAllByRole("button", { name: new RegExp(`^${label}\\b`, "i") })
      .find((button) => button.hasAttribute("aria-pressed"))!;

  it.each(["ask", "agent"] as const)(
    "shows each tier's description under its name without hover in %s mode",
    async (mode) => {
      mockMaxEntitlement = noExtraUsage;
      const user = userEvent.setup();
      render(<ModelSelector value="auto" onChange={jest.fn()} mode={mode} />);
      fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));

      for (const [label, description] of TIER_DESCRIPTIONS) {
        const row = getOptionRow(label);
        expect(within(row).getByText(description)).toBeVisible();
      }
      // Paid rows keep their cost affordance alongside the inline copy.
      expect(
        within(getOptionRow("HackerAI Fast")).getByLabelText("Cost: Low cost"),
      ).toBeInTheDocument();

      // Hovering a paid row and the locked Max row reveals no extra copy.
      await user.hover(getOptionRow("HackerAI Pro"));
      await user.hover(getOptionRow("HackerAI Max"));
      expect(
        (await screen.findAllByText("Set up Extra Usage")).length,
      ).toBeGreaterThan(0);
      expect(document.body).not.toHaveTextContent(PROVIDER_COPY);
      expect(
        screen.queryByText("Advanced reasoning for complex investigations.", {
          selector: "[role='tooltip'] *",
        }),
      ).not.toBeInTheDocument();
    },
  );

  it("keeps Agent tiers locked as upgrades in Free Ask with inline descriptions", () => {
    mockSubscription = "free";
    const onChange = jest.fn();
    render(<ModelSelector value="auto" onChange={onChange} mode="ask" />);

    fireEvent.click(screen.getByRole("button", { name: /^Model$/i }));
    const maxButton = screen.getByRole("button", { name: /HackerAI Max/i });
    expect(maxButton).toHaveAccessibleName(
      "HackerAI Max. Upgrade to Pro+ or Ultra for Max mode.",
    );
    // The gate announcement replaces the name; the capability stays readable.
    expect(maxButton).toHaveAccessibleDescription(
      "Advanced reasoning for complex investigations.",
    );
    const proButton = screen.getByRole("button", { name: /HackerAI Pro/i });
    expect(proButton).toHaveAccessibleName(
      "HackerAI Pro. Upgrade your plan to unlock.",
    );
    expect(
      within(proButton).getByText("Deeper reasoning for technical tasks."),
    ).toBeVisible();

    fireEvent.click(proButton);
    expect(onChange).not.toHaveBeenCalled();
    expect(mockRedirectToPricing).toHaveBeenCalled();
  });

  it("selects Auto as a first-class option", () => {
    const onChange = jest.fn();
    render(
      <ModelSelector value="hackerai-pro" onChange={onChange} mode="agent" />,
    );

    fireEvent.click(screen.getByRole("button", { name: /HackerAI Pro/i }));
    fireEvent.click(
      screen.getByRole("button", {
        name: /^Auto Balances speed and reasoning/i,
      }),
    );

    expect(onChange).toHaveBeenCalledWith("auto");
  });

  it("selects HackerAI Pro in agent mode without a high-cost warning", () => {
    const onChange = jest.fn();
    render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

    fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));
    fireEvent.click(screen.getByRole("button", { name: /HackerAI Pro/i }));
    expect(onChange).toHaveBeenCalledWith("hackerai-pro");
  });

  it("opens the Max access dialog when a Pro user clicks the locked desktop row", () => {
    mockMaxEntitlement = noExtraUsage;
    const onChange = jest.fn();
    render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

    fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));
    const maxButton = screen.getByRole("button", { name: /HackerAI Max/i });

    expect(maxButton).toHaveAccessibleName(
      "HackerAI Max. Use Extra Usage or upgrade to Pro+ or Ultra for Max mode.",
    );

    fireEvent.click(maxButton);

    expect(onChange).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "Unlock HackerAI Max" }),
    ).toBeVisible();
    expect(
      screen.getByText(/pay for Max as you go, or upgrade to Pro\+ or Ultra/i),
    ).toBeVisible();
    expect(mockOpenSettingsDialog).not.toHaveBeenCalled();
    expect(mockRedirectToPricing).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Use Extra Usage" }));

    expect(mockOpenSettingsDialog).toHaveBeenCalledWith("Extra Usage");
  });

  it("opens pricing from the locked Max desktop dialog", () => {
    mockMaxEntitlement = noExtraUsage;
    render(<ModelSelector value="auto" onChange={jest.fn()} mode="agent" />);

    fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));
    fireEvent.click(screen.getByRole("button", { name: /HackerAI Max/i }));
    fireEvent.click(screen.getByRole("button", { name: "Upgrade plan" }));

    expect(mockRedirectToPricing).toHaveBeenCalledWith({
      surface: "model_selector",
      source: "max_model_gate",
      from_tier: "pro",
      cta_text: "Upgrade plan",
    });
    expect(mockOpenSettingsDialog).not.toHaveBeenCalled();
  });

  it("shows inline descriptions in the mobile sheet and both Max access choices after a locked selection", () => {
    mockIsMobile = true;
    mockMaxEntitlement = noExtraUsage;
    const onChange = jest.fn();
    render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

    fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));
    const sheet = screen.getByRole("dialog", { name: "Select model" });
    for (const [label, description] of TIER_DESCRIPTIONS) {
      expect(within(getOptionRow(label)).getByText(description)).toBeVisible();
    }
    expect(sheet).not.toHaveTextContent(PROVIDER_COPY);
    const maxButton = within(sheet).getByRole("button", {
      name: /HackerAI Max/i,
    });
    expect(maxButton).toHaveAccessibleName(
      "HackerAI Max. Use Extra Usage or upgrade to Pro+ or Ultra for Max mode.",
    );

    fireEvent.click(maxButton);

    expect(
      screen.getByRole("dialog", { name: "Unlock HackerAI Max" }),
    ).toBeVisible();
    expect(
      screen.getByText(/pay for Max as you go, or upgrade to Pro\+ or Ultra/i),
    ).toBeVisible();
    expect(onChange).not.toHaveBeenCalled();
    expect(mockOpenSettingsDialog).not.toHaveBeenCalled();
    expect(mockRedirectToPricing).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Use Extra Usage" }));

    expect(mockOpenSettingsDialog).toHaveBeenCalledWith("Extra Usage");
    expect(mockRedirectToPricing).not.toHaveBeenCalled();
  });

  it("opens pricing from the locked Max mobile dialog", () => {
    mockIsMobile = true;
    mockMaxEntitlement = { ...noExtraUsage, reason: "empty" };
    render(<ModelSelector value="auto" onChange={jest.fn()} mode="agent" />);

    fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));
    fireEvent.click(screen.getByRole("button", { name: /HackerAI Max/i }));
    fireEvent.click(screen.getByRole("button", { name: "Upgrade plan" }));

    expect(mockRedirectToPricing).toHaveBeenCalledWith({
      surface: "model_selector_mobile",
      source: "max_model_gate",
      from_tier: "pro",
      cta_text: "Upgrade plan",
    });
    expect(mockOpenSettingsDialog).not.toHaveBeenCalled();
  });

  it("shows a checking state while lazy Max entitlement is loading", () => {
    const onChange = jest.fn();
    render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

    fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));

    const maxButton = screen.getByRole("button", { name: /HackerAI Max/i });
    expect(maxButton).toHaveAccessibleName(
      "HackerAI Max. Checking Extra Usage for Max mode.",
    );
    expect(maxButton).toBeDisabled();

    fireEvent.click(maxButton);

    expect(onChange).not.toHaveBeenCalled();
    expect(mockOpenSettingsDialog).not.toHaveBeenCalled();
  });

  it("selects HackerAI Max on Pro when extra usage is available", () => {
    mockMaxEntitlement = {
      extraUsageAvailable: true,
      reason: "available",
      hasBalance: true,
      autoReloadEnabled: false,
    };
    const onChange = jest.fn();
    render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

    fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));
    fireEvent.click(screen.getByRole("button", { name: /HackerAI Max/i }));

    expect(onChange).toHaveBeenCalledWith("hackerai-max");
    expect(mockRedirectToPricing).not.toHaveBeenCalled();
  });

  it("selects HackerAI Max for Ultra users", () => {
    mockSubscription = "ultra";
    const onChange = jest.fn();
    render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

    fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));
    fireEvent.click(screen.getByRole("button", { name: /HackerAI Max/i }));

    expect(onChange).toHaveBeenCalledWith("hackerai-max");
  });

  describe("Team Extra Usage Max entitlement", () => {
    const mockTeamStatus = (status: TeamExtraUsageStatusResponse) => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => status,
      } as Response);
    };

    beforeEach(() => {
      mockSubscription = "team";
    });

    it("skips the team status fetch until a Team user opens the selector", async () => {
      mockTeamStatus(teamFundedExtraUsage);
      render(<ModelSelector value="auto" onChange={jest.fn()} mode="agent" />);

      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockUseQuery).toHaveBeenLastCalledWith(expect.anything(), "skip");

      fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));

      await waitFor(() =>
        expect(mockFetch).toHaveBeenCalledWith("/api/team/extra-usage/status", {
          cache: "no-store",
        }),
      );
      expect(mockUseQuery).toHaveBeenLastCalledWith(expect.anything(), "skip");
    });

    it("shows a checking state while team extra usage is loading", () => {
      mockFetch.mockReturnValue(new Promise(() => {}));
      const onChange = jest.fn();
      render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

      fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));

      const maxButton = screen.getByRole("button", { name: /HackerAI Max/i });
      expect(maxButton).toHaveAccessibleName(
        "HackerAI Max. Checking Extra Usage for Max mode.",
      );
      expect(maxButton).toBeDisabled();

      fireEvent.click(maxButton);
      expect(onChange).not.toHaveBeenCalled();
      expect(mockOpenSettingsDialog).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      "unlocks and selects HackerAI Max when team extra usage is funded (mobile: %s)",
      async (mobile) => {
        mockIsMobile = mobile;
        mockTeamStatus(teamFundedExtraUsage);
        const onChange = jest.fn();
        render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

        fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));

        await waitFor(() => {
          const maxButton = screen.getByRole("button", {
            name: /HackerAI Max/i,
          });
          expect(maxButton).toBeEnabled();
          expect(maxButton).not.toHaveAccessibleName(/Extra Usage/i);
        });

        fireEvent.click(screen.getByRole("button", { name: /HackerAI Max/i }));

        expect(onChange).toHaveBeenCalledWith("hackerai-max");
        expect(mockOpenSettingsDialog).not.toHaveBeenCalled();
        expect(mockRedirectToPricing).not.toHaveBeenCalled();
      },
    );

    it("unlocks HackerAI Max on Team when balance is zero but auto-reload is enabled", async () => {
      mockTeamStatus({
        ...teamFundedExtraUsage,
        balanceDollars: 0,
        autoReloadEnabled: true,
      });
      const onChange = jest.fn();
      render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

      fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));

      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /HackerAI Max/i }),
        ).toBeEnabled(),
      );
      fireEvent.click(screen.getByRole("button", { name: /HackerAI Max/i }));

      expect(onChange).toHaveBeenCalledWith("hackerai-max");
    });

    it("keeps a saved HackerAI Max selection for Team users with funded extra usage", async () => {
      mockTeamStatus(teamFundedExtraUsage);
      render(
        <ModelSelector
          value="hackerai-max"
          onChange={jest.fn()}
          mode="agent"
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: /^HackerAI Max$/i }));

      await waitFor(() => {
        const maxButton = screen
          .getAllByRole("button", { name: /HackerAI Max/i })
          .find((button) => button.hasAttribute("aria-pressed"));
        expect(maxButton).toBeDefined();
        expect(maxButton).toBeEnabled();
        expect(maxButton).not.toHaveAccessibleName(/Checking Extra Usage/i);
        expect(maxButton).toHaveAttribute("aria-pressed", "true");
      });
    });

    it("locks HackerAI Max for Team admins when team extra usage is disabled and opens Extra Usage settings", async () => {
      mockTeamStatus(teamUnfundedExtraUsage);
      const onChange = jest.fn();
      render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

      fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));

      const maxButton = await screen.findByRole("button", {
        name: "HackerAI Max. Set up Extra Usage for Max mode.",
      });
      expect(maxButton).toBeEnabled();

      fireEvent.click(maxButton);

      expect(onChange).not.toHaveBeenCalled();
      expect(mockOpenSettingsDialog).toHaveBeenCalledWith("Extra Usage");
      expect(mockRedirectToPricing).not.toHaveBeenCalled();
    });

    it("routes locked non-admin Team members to Usage settings instead of Extra Usage", async () => {
      mockTeamStatus({
        ...teamFundedExtraUsage,
        memberDisabled: true,
        isAdmin: false,
      });
      const onChange = jest.fn();
      render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

      fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));

      const maxButton = await screen.findByRole("button", {
        name: "HackerAI Max. View Team Extra Usage for Max mode.",
      });
      fireEvent.click(maxButton);

      expect(onChange).not.toHaveBeenCalled();
      expect(mockOpenSettingsDialog).toHaveBeenCalledWith("Usage");
      expect(mockRedirectToPricing).not.toHaveBeenCalled();
    });

    it("keeps HackerAI Max locked when the monthly cap is exhausted or status lookup fails", async () => {
      mockTeamStatus({
        ...teamFundedExtraUsage,
        monthlyRemainingDollars: 0,
      });
      const onChange = jest.fn();
      const { unmount } = render(
        <ModelSelector value="auto" onChange={onChange} mode="agent" />,
      );

      fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));
      const cappedMaxButton = await screen.findByRole("button", {
        name: "HackerAI Max. Set up Extra Usage for Max mode.",
      });
      fireEvent.click(cappedMaxButton);
      expect(onChange).not.toHaveBeenCalled();
      unmount();

      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
      } as Response);
      render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);
      fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));
      const errorFallbackButton = await screen.findByRole("button", {
        name: "HackerAI Max. Set up Extra Usage for Max mode.",
      });
      expect(errorFallbackButton).toBeEnabled();
      fireEvent.click(errorFallbackButton);
      expect(onChange).not.toHaveBeenCalled();
      expect(mockOpenSettingsDialog).toHaveBeenCalledWith("Extra Usage");
    });
  });

  it("does not display a stale paid model as selected for free users", () => {
    mockSubscription = "free";

    render(
      <ModelSelector value="hackerai-pro" onChange={jest.fn()} mode="agent" />,
    );

    expect(screen.getByRole("button", { name: /^Auto$/i })).toBeVisible();
  });

  it("does not display stale Max as selected for Pro without extra usage", () => {
    mockMaxEntitlement = { ...noExtraUsage, reason: "empty" };

    render(
      <ModelSelector value="hackerai-max" onChange={jest.fn()} mode="agent" />,
    );

    fireEvent.click(screen.getByRole("button", { name: /HackerAI Pro/i }));

    const proButton = screen
      .getAllByRole("button", { name: /HackerAI Pro/i })
      .find((button) => button.hasAttribute("aria-pressed"));
    const maxButton = screen.getByRole("button", { name: /HackerAI Max/i });

    expect(proButton).toBeDefined();
    expect(proButton).toHaveAttribute("aria-pressed", "true");
    expect(maxButton).toHaveAttribute("aria-pressed", "false");
  });

  it("displays stale Max as selected for Pro users with extra usage available", () => {
    mockMaxEntitlement = {
      extraUsageAvailable: true,
      reason: "available",
      hasBalance: false,
      autoReloadEnabled: true,
    };

    render(
      <ModelSelector value="hackerai-max" onChange={jest.fn()} mode="agent" />,
    );

    fireEvent.click(screen.getByRole("button", { name: /HackerAI Max/i }));

    const maxButton = screen
      .getAllByRole("button", { name: /HackerAI Max/i })
      .find((button) => button.hasAttribute("aria-pressed"));

    expect(maxButton).toBeDefined();
    expect(maxButton).toHaveAttribute("aria-pressed", "true");
  });

  describe("Pro+ included Max", () => {
    beforeEach(() => {
      mockSubscription = "pro-plus";
      mockMaxEntitlement = noExtraUsage;
    });

    it.each([false, true])(
      "selects Max without Extra Usage (mobile: %s)",
      (mobile) => {
        mockIsMobile = mobile;
        const onChange = jest.fn();
        render(<ModelSelector value="auto" onChange={onChange} mode="agent" />);

        fireEvent.click(screen.getByRole("button", { name: /^Auto$/i }));
        const maxButton = screen.getByRole("button", { name: /HackerAI Max/i });
        expect(maxButton).toBeEnabled();
        expect(maxButton).not.toHaveAccessibleName(/Extra Usage/i);

        fireEvent.click(maxButton);

        expect(onChange).toHaveBeenCalledWith("hackerai-max");
        expect(
          screen.queryByRole("dialog", { name: "Unlock HackerAI Max" }),
        ).not.toBeInTheDocument();
        expect(mockOpenSettingsDialog).not.toHaveBeenCalled();
        expect(mockRedirectToPricing).not.toHaveBeenCalled();
        // Included Max does not wait on the Extra Usage lookup.
        expect(mockUseQuery).not.toHaveBeenCalledWith(expect.anything(), {});
      },
    );

    it("keeps a saved Max selection", () => {
      render(
        <ModelSelector
          value="hackerai-max"
          onChange={jest.fn()}
          mode="agent"
        />,
      );

      expect(
        screen.getByRole("button", { name: /^HackerAI Max$/i }),
      ).toBeVisible();
    });
  });
});
