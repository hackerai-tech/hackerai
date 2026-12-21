import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { partnerCookie } from "@/lib/influencers/cookie";

const mockWithAuth = jest.fn<() => Promise<{ user: { id: string } | null }>>();
const mockMutation = jest.fn<(...args: unknown[]) => Promise<string | null>>();
jest.mock("@workos-inc/authkit-nextjs", () => ({ withAuth: mockWithAuth }));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ mutation: mockMutation }),
}));
const mockCookieSet = jest.fn();
const mockCookieDelete = jest.fn();
const mockCookieGet =
  jest.fn<(name: string) => { value: string } | undefined>();
const mockCookies = jest.fn(async () => ({
  get: mockCookieGet,
  set: mockCookieSet,
  delete: mockCookieDelete,
}));

const mockHeaders = jest.fn(async () => new Headers());
jest.mock("next/headers", () => ({
  cookies: mockCookies,
  headers: mockHeaders,
}));

const { saveAnalyticsConsent } =
  require("../analytics-consent") as typeof import("../analytics-consent");

describe("saveAnalyticsConsent", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCookieGet.mockReset();
    mockWithAuth.mockResolvedValue({ user: null });
    mockMutation.mockResolvedValue(null);
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
  });

  it("stores an HttpOnly consent choice", async () => {
    await saveAnalyticsConsent("accepted");

    expect(mockCookieSet).toHaveBeenCalledWith(
      "hackerai_analytics_consent",
      "accepted",
      expect.objectContaining({
        httpOnly: true,
        sameSite: "lax",
        maxAge: 180 * 24 * 60 * 60,
        path: "/",
      }),
    );
    expect(mockCookieDelete).not.toHaveBeenCalled();
  });

  it.each([
    ["DE", true],
    ["US", false],
  ] as const)(
    "only clears an earlier click on first opt-in when consent is required in %s",
    async (country, shouldClear) => {
      mockHeaders.mockResolvedValueOnce(
        new Headers({ "x-vercel-ip-country": country }),
      );
      mockCookieGet.mockImplementation((name) =>
        name === "hackerai_partner" ? { value: "earlier-click" } : undefined,
      );
      await saveAnalyticsConsent("accepted");
      expect(
        mockCookieDelete.mock.calls.some(
          ([name]) => name === "hackerai_partner",
        ),
      ).toBe(shouldClear);
      expect(mockMutation).not.toHaveBeenCalled();
    },
  );

  it("withdraws persisted attribution for the authenticated user without browser cookies", async () => {
    mockWithAuth.mockResolvedValue({ user: { id: "user_authenticated" } });
    mockMutation.mockResolvedValueOnce("next-page").mockResolvedValueOnce(null);
    await saveAnalyticsConsent("declined");
    expect(mockMutation).toHaveBeenCalledTimes(2);
    expect(mockMutation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ cursor: "next-page" }),
    );
    expect(mockMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "user_authenticated" }),
    );
  });

  it("preserves visitor cookies and reports failed durable withdrawal", async () => {
    mockWithAuth.mockResolvedValue({ user: { id: "user_authenticated" } });
    mockMutation.mockRejectedValue(new Error("Unavailable"));
    await expect(saveAnalyticsConsent("declined")).rejects.toThrow(
      "Unavailable",
    );
    expect(mockCookieDelete.mock.calls).toEqual([["hackerai_partner_visit"]]);
  });

  it("keeps both anonymous IDs after a partial withdrawal until reacceptance finishes the retry", async () => {
    const previous = process.env.WORKOS_COOKIE_PASSWORD;
    process.env.WORKOS_COOKIE_PASSWORD = "test-only-cookie-signing";
    try {
      const visitorId = "11111111-1111-4111-8111-111111111111";
      const secondId = "22222222-2222-4222-8222-222222222222";
      const jar = new Map([
        ["hackerai_partner", partnerCookie("demo", Date.now(), visitorId)],
        [
          "hackerai_partner_visitor",
          partnerCookie("visitor", Date.now(), secondId),
        ],
      ]);
      mockCookieGet.mockImplementation((name) => {
        const value = jar.get(name);
        return value ? { value } : undefined;
      });
      mockCookieSet.mockImplementation((name, value) =>
        jar.set(String(name), String(value)),
      );
      mockCookieDelete.mockImplementation((name) => jar.delete(String(name)));
      mockMutation
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("Unavailable"));
      await expect(saveAnalyticsConsent("declined")).rejects.toThrow(
        "Unavailable",
      );
      expect(jar.has("hackerai_partner")).toBe(true);
      expect(jar.has("hackerai_partner_visitor")).toBe(true);
      expect(jar.get("hackerai_analytics_consent")).toBe("declined");
      expect(mockMutation.mock.calls.map(([, args]) => args)).toEqual([
        expect.objectContaining({ visitorId }),
        expect.objectContaining({ visitorId: secondId }),
      ]);

      mockMutation.mockRejectedValueOnce(new Error("Still unavailable"));
      await expect(saveAnalyticsConsent("accepted")).rejects.toThrow(
        "Still unavailable",
      );
      expect(jar.get("hackerai_analytics_consent")).toBe("declined");
      expect(jar.has("hackerai_partner")).toBe(true);
      expect(jar.has("hackerai_partner_visitor")).toBe(true);
      mockMutation.mockClear();
      await saveAnalyticsConsent("accepted");
      expect(mockMutation.mock.calls.map(([, args]) => args)).toEqual([
        expect.objectContaining({ visitorId }),
        expect.objectContaining({ visitorId: secondId }),
      ]);
      expect(jar.get("hackerai_analytics_consent")).toBe("accepted");
      expect(jar.has("hackerai_partner")).toBe(false);
      expect(jar.has("hackerai_partner_visitor")).toBe(false);
    } finally {
      mockCookieSet.mockReset();
      mockCookieDelete.mockReset();
      if (previous === undefined) delete process.env.WORKOS_COOKIE_PASSWORD;
      else process.env.WORKOS_COOKIE_PASSWORD = previous;
    }
  });

  it("removes existing optional analytics and attribution cookies on rejection", async () => {
    await saveAnalyticsConsent("declined");

    expect(mockCookieDelete.mock.calls.map(([name]) => name)).toEqual([
      "hackerai_partner_visit",
      "hackerai_partner",
      "hackerai_partner_visitor",
      "hackerai_first_touch_attribution",
      "hackerai_ref",
      "hackerai_ref_at",
      "ph_phc_test_posthog",
    ]);
  });
});
