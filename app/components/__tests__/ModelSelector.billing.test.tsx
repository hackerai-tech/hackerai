import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SWRConfig } from "swr";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BillingAvailabilityProvider } from "@/app/contexts/BillingAvailability";
import { ModelSelector } from "../ModelSelector";

let mockSubscription = "pro";
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ subscription: mockSubscription }),
}));
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({
    user: { id: "user_1" },
    organizationId: "org_1",
    loading: false,
  }),
}));
jest.mock("convex/react", () => ({
  useQuery: () => ({ extraUsageAvailable: false }),
}));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
jest.mock("@/app/hooks/usePricingDialog", () => ({
  redirectToPricing: jest.fn(),
}));
jest.mock("@/lib/utils/settings-dialog", () => ({
  openSettingsDialog: jest.fn(),
}));
jest.mock("@/lib/analytics/client", () => ({
  captureUpgradeCtaClick: jest.fn(),
  captureUpgradeCtaImpression: jest.fn(),
}));

const openSelector = async (billingEnabled: boolean) => {
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <BillingAvailabilityProvider billingEnabled={billingEnabled}>
        <TooltipProvider>
          <ModelSelector value="auto" onChange={jest.fn()} mode="agent" />
        </TooltipProvider>
      </BillingAvailabilityProvider>
    </SWRConfig>,
  );
  await userEvent.click(screen.getByRole("button", { name: /auto|model/i }));
};

beforeEach(() => {
  mockSubscription = "pro";
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({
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
    }),
  })) as unknown as typeof fetch;
});

describe("ModelSelector where plans cannot be bought", () => {
  it("lists only the models the plan can use", async () => {
    await openSelector(false);

    expect(await screen.findByText("HackerAI Pro")).toBeVisible();
    expect(screen.queryByText("HackerAI Max")).not.toBeInTheDocument();
  });

  it("does not offer Free accounts paid models", async () => {
    mockSubscription = "free";
    await openSelector(false);

    expect(
      screen.queryByText("Get access to paid models"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("HackerAI Pro")).not.toBeInTheDocument();
  });

  it("keeps locked models as upgrade options when billing exists", async () => {
    await openSelector(true);

    expect(await screen.findByText("HackerAI Max")).toBeVisible();
  });

  it("shows HackerAI Max for Team users with funded Team Extra Usage even when billing is disabled", async () => {
    mockSubscription = "team";
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        enabled: true,
        balanceDollars: 25,
        autoReloadEnabled: false,
        monthlyCapDollars: null,
        monthlySpentDollars: 0,
        memberDisabled: false,
        memberMonthlyLimitDollars: null,
        memberMonthlySpentDollars: 0,
        monthlyRemainingDollars: null,
        isAdmin: false,
      }),
    })) as unknown as typeof fetch;

    await openSelector(false);

    expect(await screen.findByText("HackerAI Max")).toBeVisible();
  });
});
