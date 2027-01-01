import { act, renderHook } from "@testing-library/react";
import type { SubscriptionTier } from "@/types";
import { usePricingDialog } from "../usePricingDialog";

jest.mock("@/lib/analytics/client", () => ({
  addAuthenticatedExceptionStep: jest.fn(),
  captureAuthenticatedEvent: jest.fn(() => true),
  captureUpgradeCtaClick: jest.fn(),
}));

const PRICING_URL =
  "/findings?severity=high&pricing_surface=public_pricing_page&pricing_plan=ultra&pricing_billing=yearly#pricing";

const currentUrl = () =>
  `${window.location.pathname}${window.location.search}${window.location.hash}`;

const renderPricing = (subscription: SubscriptionTier) =>
  renderHook(() => usePricingDialog(subscription)).result;

describe("usePricingDialog", () => {
  it("opens plans for an Ultra subscriber with the billing period they chose", () => {
    window.history.replaceState(null, "", PRICING_URL);
    const result = renderPricing("ultra");

    expect(result.current.showPricing).toBe(true);
    expect(result.current.pricingContext).toMatchObject({
      plan: "ultra",
      billing: "yearly",
    });
    expect(currentUrl()).toBe(PRICING_URL);
  });

  it("keeps plans closed for Team and removes only the pricing part of the URL", () => {
    window.history.replaceState(null, "", PRICING_URL);
    const result = renderPricing("team");

    expect(result.current.showPricing).toBe(false);
    expect(currentUrl()).toBe("/findings?severity=high");
  });

  it.each<[SubscriptionTier, boolean]>([
    ["ultra", true],
    ["team", false],
  ])("openPricing for %s opens plans: %s", (subscription, opens) => {
    window.history.replaceState(null, "", "/schedules");
    const result = renderPricing(subscription);

    act(() => result.current.openPricing());

    expect(result.current.showPricing).toBe(opens);
    expect(currentUrl()).toBe(opens ? "/schedules#pricing" : "/schedules");
  });
});
