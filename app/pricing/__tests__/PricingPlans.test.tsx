import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

let mockAuth: { user: { id: string } | null; loading: boolean } = {
  user: null,
  loading: false,
};
const mockCaptureUpgradeCtaClick = jest.fn();

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => mockAuth,
}));

jest.mock("@/lib/analytics/client", () => ({
  captureUpgradeCtaClick: (...args: unknown[]) =>
    mockCaptureUpgradeCtaClick(...args),
}));

const { PricingPlans } =
  require("../PricingPlans") as typeof import("../PricingPlans");

describe("PricingPlans", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth = { user: null, loading: false };
  });

  it("deep-links selected plan and billing frequency for signed-out visitors", async () => {
    const user = userEvent.setup();
    render(<PricingPlans />);

    expect(screen.getByRole("link", { name: /Choose Pro$/i })).toHaveAttribute(
      "href",
      "/signup?intent=pricing&plan=pro&billing=monthly",
    );
    expect(screen.getByRole("link", { name: /Choose Team/i })).toHaveAttribute(
      "href",
      "/signup?intent=pricing&plan=team&billing=monthly",
    );

    await user.click(screen.getByRole("radio", { name: "Yearly billing" }));

    expect(screen.getByRole("link", { name: /Choose Pro$/i })).toHaveAttribute(
      "href",
      "/signup?intent=pricing&plan=pro&billing=yearly",
    );
    expect(screen.getByRole("link", { name: /Choose Team/i })).toHaveAttribute(
      "href",
      "/signup?intent=pricing&plan=team&billing=yearly",
    );
    expect(screen.getByText(/\$1,992 billed yearly/)).toBeVisible();
  });

  it("routes signed-in users directly to in-app pricing dialogs instead of /signup", async () => {
    mockAuth = { user: { id: "user_1" }, loading: false };
    const user = userEvent.setup();
    render(<PricingPlans />);

    expect(screen.getByRole("link", { name: /Go to app/i })).toHaveAttribute(
      "href",
      "/",
    );
    expect(screen.getByRole("link", { name: /Choose Pro\+/i })).toHaveAttribute(
      "href",
      "/?pricing_surface=public_pricing_page&pricing_source=pricing_page&pricing_plan=pro-plus&pricing_billing=monthly#pricing",
    );
    expect(screen.getByRole("link", { name: /Choose Team/i })).toHaveAttribute(
      "href",
      "/?selectedPlan=monthly#team-pricing-seat-selection",
    );

    const proPlusLink = screen.getByRole("link", { name: /Choose Pro\+/i });
    proPlusLink.addEventListener("click", (event) => event.preventDefault());
    await user.click(proPlusLink);
    expect(mockCaptureUpgradeCtaClick).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: "public_pricing_page",
        source: "pricing_page",
        target_plan: "pro-plus",
        billing_interval: "month",
        signed_in: true,
      }),
    );
  });
});
