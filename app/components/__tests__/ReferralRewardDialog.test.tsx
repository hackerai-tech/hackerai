import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import { ReferralRewardDialog } from "../ReferralRewardDialog";

jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(),
}));

it("announces that the referral link could not be loaded", async () => {
  const originalFetch = global.fetch;
  global.fetch = jest.fn(async () => ({
    ok: false,
    json: async () => ({ error: "Unable to load referral link" }),
  })) as unknown as typeof fetch;
  try {
    render(<ReferralRewardDialog open onOpenChange={jest.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Unable to load referral link",
    );
  } finally {
    global.fetch = originalFetch;
  }
});
