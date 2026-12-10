import type { NextRequest } from "next/server";
import {
  evaluateRegionalSubscriptionFirst,
  enforceRegionalSubscriptionFirst,
  subscriptionFirstCountryFromRequest,
} from "../regional-subscription-first.server";
import { isRegionalSubscriptionFirstPossible } from "../regional-subscription-first";

const flagResult = (value: boolean | string | undefined) =>
  value === undefined
    ? undefined
    : {
        key: "regional_subscription_first_v1",
        enabled: value !== false,
        variant: typeof value === "string" ? value : undefined,
        payload: undefined,
      };
const mockGetFeatureFlagResult = jest.fn();
const mockCapture = jest.fn();
const mockFlush = jest.fn();
jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: () => ({
    getFeatureFlagResult: mockGetFeatureFlagResult,
    capture: mockCapture,
    flush: mockFlush,
  }),
}));

const base = {
  userId: "user-1",
  subscription: "free",
  country: "IN",
  surface: "ask" as const,
};
const request = (country?: string, consent?: string, vercelHeader = true) =>
  ({
    headers: new Headers(
      country
        ? { [vercelHeader ? "x-vercel-ip-country" : "cf-ipcountry"]: country }
        : {},
    ),
    cookies: { get: () => (consent ? { value: consent } : undefined) },
  }) as unknown as NextRequest;

describe("regional subscription access", () => {
  const originalVercel = process.env.VERCEL;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.VERCEL = "1";
    mockGetFeatureFlagResult.mockResolvedValue(flagResult("test"));
    mockFlush.mockResolvedValue(undefined);
  });
  afterEach(() => {
    if (originalVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = originalVercel;
    jest.useRealTimers();
  });

  it.each(["IN", "PK", "BD", "NG", "ID", "IR"])(
    "requires payment for a treatment request from %s",
    async (country) => {
      await expect(
        enforceRegionalSubscriptionFirst({ ...base, country }),
      ).rejects.toMatchObject({
        statusCode: 403,
        metadata: { subscription_required: true },
      });
      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          distinctId: base.userId,
          properties: expect.objectContaining({
            regional_subscription_country: country,
            exposure_surface: "ask",
          }),
        }),
      );
    },
  );

  it.each(
    ["ID", "IR"].flatMap((country) =>
      ["pro", "pro-plus", "ultra", "team"].map((subscription) => ({
        country,
        subscription,
      })),
    ),
  )(
    "preserves $subscription access from $country even under treatment",
    async ({ country, subscription }) => {
      await expect(
        enforceRegionalSubscriptionFirst({
          ...base,
          subscription,
          country,
        }),
      ).resolves.toBeUndefined();
      expect(mockGetFeatureFlagResult).not.toHaveBeenCalled();
      expect(mockCapture).not.toHaveBeenCalled();
    },
  );

  it.each(
    ["ID", "IR"].flatMap((country) =>
      (["ask", "agent", "agent_worker"] as const).map((surface) => ({
        country,
        surface,
      })),
    ),
  )(
    "requires payment for $country at the $surface boundary",
    async ({ country, surface }) => {
      await expect(
        enforceRegionalSubscriptionFirst({ ...base, country, surface }),
      ).rejects.toMatchObject({
        statusCode: 403,
        metadata: { subscription_required: true },
      });
    },
  );

  it.each([undefined, "US", "XX", "", "India"])(
    "excludes unknown or out-of-scope country %s",
    async (country) => {
      await expect(
        enforceRegionalSubscriptionFirst({ ...base, country }),
      ).resolves.toBeUndefined();
      expect(mockGetFeatureFlagResult).not.toHaveBeenCalled();
    },
  );

  it.each([false, true, undefined, "unexpected"])(
    "preserves access for inactive/invalid flag %s",
    async (value) => {
      mockGetFeatureFlagResult.mockResolvedValue(flagResult(value));
      await expect(
        enforceRegionalSubscriptionFirst(base),
      ).resolves.toBeUndefined();
      expect(mockCapture).not.toHaveBeenCalled();
    },
  );

  it("allows controls and captures their zero-cost exposure", async () => {
    mockGetFeatureFlagResult.mockResolvedValue(flagResult("control"));
    await expect(enforceRegionalSubscriptionFirst(base)).resolves.toEqual({
      variant: "control",
      country: "IN",
    });
    expect(mockCapture).toHaveBeenCalledTimes(1);
  });

  it.each(["control", "test"])(
    "enforces %s background checks without exposure or flushing",
    async (variant) => {
      mockGetFeatureFlagResult.mockResolvedValue(flagResult(variant));
      const result = enforceRegionalSubscriptionFirst({
        ...base,
        captureExposure: false,
      });
      if (variant === "test")
        await expect(result).rejects.toMatchObject({ statusCode: 403 });
      else await expect(result).resolves.toMatchObject({ variant: "control" });
      expect(mockCapture).not.toHaveBeenCalled();
      expect(mockFlush).not.toHaveBeenCalled();
    },
  );

  it("does not count a presentation lookup as exposure", async () => {
    await evaluateRegionalSubscriptionFirst(base);
    expect(mockCapture).not.toHaveBeenCalled();
    expect(mockGetFeatureFlagResult).toHaveBeenCalledWith(
      "regional_subscription_first_v1",
      "user-1",
      expect.objectContaining({ sendFeatureFlagEvents: false }),
    );
  });

  it("restores access on flag failure and after subscription activation", async () => {
    mockGetFeatureFlagResult.mockRejectedValueOnce(new Error("unavailable"));
    await expect(
      enforceRegionalSubscriptionFirst(base),
    ).resolves.toBeUndefined();
    await expect(
      enforceRegionalSubscriptionFirst({ ...base, subscription: "pro" }),
    ).resolves.toBeUndefined();
  });

  it("never lets telemetry failure bypass the paywall", async () => {
    mockFlush.mockRejectedValueOnce(new Error("offline"));
    await expect(enforceRegionalSubscriptionFirst(base)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it("bounds telemetry flushing for rejected requests", async () => {
    jest.useFakeTimers();
    mockFlush.mockReturnValueOnce(new Promise(() => {}));
    const result = expect(
      enforceRegionalSubscriptionFirst(base),
    ).rejects.toMatchObject({ statusCode: 403 });
    await jest.advanceTimersByTimeAsync(750);
    await result;
  });

  it("requires trusted ingress and consent", () => {
    expect(subscriptionFirstCountryFromRequest(request(" ng "))).toBe("NG");
    expect(subscriptionFirstCountryFromRequest(request(" id "))).toBe("ID");
    expect(subscriptionFirstCountryFromRequest(request(" ir "))).toBe("IR");
    expect(
      subscriptionFirstCountryFromRequest(request("IR", "declined")),
    ).toBeUndefined();
    expect(
      subscriptionFirstCountryFromRequest(request("ID", "declined")),
    ).toBeUndefined();
    expect(
      subscriptionFirstCountryFromRequest(request("IN", "declined")),
    ).toBeUndefined();
    expect(
      subscriptionFirstCountryFromRequest(request("IN", undefined, false)),
    ).toBeUndefined();
    expect(subscriptionFirstCountryFromRequest(request())).toBeUndefined();
    delete process.env.VERCEL;
    expect(subscriptionFirstCountryFromRequest(request("IN"))).toBeUndefined();
  });

  it("reevaluates a returning account using its current request country", async () => {
    await expect(
      enforceRegionalSubscriptionFirst({
        ...base,
        country: subscriptionFirstCountryFromRequest(request("US")),
      }),
    ).resolves.toBeUndefined();
    await expect(
      enforceRegionalSubscriptionFirst({
        ...base,
        country: subscriptionFirstCountryFromRequest(request("IR")),
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      metadata: { subscription_required: true },
    });
  });

  it("keeps unknown locations eligible while fast-pathing confirmed non-regional countries", () => {
    expect(
      isRegionalSubscriptionFirstPossible({
        isVercel: true,
        countryCode: null,
        analyticsAllowed: false,
      }),
    ).toBe(true);
    expect(
      isRegionalSubscriptionFirstPossible({
        isVercel: true,
        countryCode: "IN",
        analyticsAllowed: true,
      }),
    ).toBe(true);
    expect(
      isRegionalSubscriptionFirstPossible({
        isVercel: true,
        countryCode: "US",
        analyticsAllowed: true,
      }),
    ).toBe(false);
    expect(
      isRegionalSubscriptionFirstPossible({
        isVercel: true,
        countryCode: "IN",
        analyticsAllowed: false,
      }),
    ).toBe(false);
    expect(
      isRegionalSubscriptionFirstPossible({
        isVercel: false,
        countryCode: null,
        analyticsAllowed: true,
      }),
    ).toBe(false);
  });
});
