import { describe, expect, it, jest } from "@jest/globals";

jest.mock("next/server", () => ({
  NextResponse: {
    redirect: jest.fn((url: string) => ({
      url,
      cookies: { set: jest.fn() },
    })),
  },
}));

const { getAuthRedirectPath } =
  require("../auth-redirect-intents") as typeof import("../auth-redirect-intents");

describe("getAuthRedirectPath", () => {
  it("keeps bare intent=pricing backward compatible", () => {
    expect(
      getAuthRedirectPath(new URL("https://hackerai.co/signup?intent=pricing")),
    ).toBe("/#pricing");
  });

  it("returns a signed-out billing email reader to billing settings", () => {
    expect(
      getAuthRedirectPath(new URL("https://hackerai.co/login?intent=billing")),
    ).toBe("/#billing");
  });

  it("preserves allowlisted plan and billing cadence for individual plans", () => {
    expect(
      getAuthRedirectPath(
        new URL(
          "https://hackerai.co/signup?intent=pricing&plan=pro-plus&billing=yearly",
        ),
      ),
    ).toBe(
      "/?pricing_surface=public_pricing_page&pricing_source=pricing_page&pricing_plan=pro-plus&pricing_billing=yearly#pricing",
    );
  });

  it("routes Team pricing intent directly to the Team seat selection dialog", () => {
    expect(
      getAuthRedirectPath(
        new URL(
          "https://hackerai.co/signup?intent=pricing&plan=team&billing=yearly",
        ),
      ),
    ).toBe("/?selectedPlan=yearly#team-pricing-seat-selection");
  });

  it("ignores untrusted plan or billing values", () => {
    expect(
      getAuthRedirectPath(
        new URL(
          "https://hackerai.co/signup?intent=pricing&plan=//evil.example&billing=lifetime",
        ),
      ),
    ).toBe("/#pricing");
  });
});
