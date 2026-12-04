import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockAuthenticate = jest.fn();
const mockRefresh = jest.fn();
const mockLoadSealedSession = jest.fn();
const mockListOrganizationMemberships = jest.fn();
const mockAutoPagination = jest.fn();
const mockResponseCookieSet = jest.fn();
const mockGetOrganization = jest.fn();
const mockStripeSubscriptionsList = jest.fn();
const mockAuthkit = jest.fn();
const mockRedisRecords = new Map<string, unknown>();
const mockAfter = jest.fn();

jest.mock("next/server", () => ({
  after: (...args: unknown[]) => mockAfter(...args),
  NextResponse: {
    json: jest.fn((body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      json: async () => body,
      cookies: {
        set: mockResponseCookieSet,
      },
    })),
  },
}));

jest.mock("@/app/api/workos", () => ({
  workos: {
    userManagement: {
      loadSealedSession: mockLoadSealedSession,
      listOrganizationMemberships: mockListOrganizationMemberships,
    },
    organizations: { getOrganization: mockGetOrganization },
  },
}));

jest.mock("@/app/api/stripe", () => ({
  stripe: { subscriptions: { list: mockStripeSubscriptionsList } },
}));

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: () => ({
    get: async (key: string) => mockRedisRecords.get(key) ?? null,
    // Mirrors WRITE_IF_NEWER_SCRIPT, with Upstash's JSON deserialization.
    eval: async (
      _script: string,
      [key]: string[],
      [json, checkedAt]: string[],
    ) => {
      const current = mockRedisRecords.get(key) as
        { checkedAt?: unknown } | undefined;
      if (
        typeof current?.checkedAt === "number" &&
        current.checkedAt >= Number(checkedAt)
      ) {
        return current;
      }
      mockRedisRecords.set(key, JSON.parse(json));
      return 1;
    },
  }),
}));

jest.mock("@workos-inc/authkit-nextjs", () => ({
  authkit: (...args: unknown[]) => mockAuthkit(...args),
}));

const proPlusSubscription = (overrides: Record<string, unknown> = {}) => ({
  id: "sub_active",
  status: "active",
  cancel_at_period_end: true,
  customer: "cus_active",
  metadata: { workOSOrganizationId: "org_active" },
  items: {
    data: [
      {
        price: {
          id: "price_pro_plus",
          lookup_key: "pro-plus-monthly-plan",
          product: "prod_pro_plus",
        },
      },
    ],
  },
  ...overrides,
});

function makeRequest(sessionCookie = "sealed-session") {
  return {
    cookies: {
      get: jest.fn((name: string) =>
        name === "wos-session" ? { value: sessionCookie } : undefined,
      ),
    },
  } as any;
}

describe("GET /api/entitlements", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.WORKOS_COOKIE_PASSWORD = "cookie-password";

    mockLoadSealedSession.mockReturnValue({
      authenticate: mockAuthenticate,
      refresh: mockRefresh,
    });
    mockAuthenticate.mockResolvedValue({
      authenticated: true,
      user: { id: "user_123" },
      organizationId: "org_active",
    } as never);
    mockRefresh.mockResolvedValue({
      authenticated: true,
      user: { id: "user_123" },
      organizationId: "org_active",
      sealedSession: "refreshed-session",
      entitlements: ["pro-plan"],
    } as never);
    // Unscoped listings select the session organization; scoped listings
    // verify one exact membership for billing recovery.
    mockListOrganizationMemberships.mockImplementation((async (input: {
      userId: string;
      organizationId?: string;
    }) =>
      input.organizationId
        ? {
            data: [
              {
                userId: input.userId,
                organizationId: input.organizationId,
                status: "active",
              },
            ],
          }
        : { autoPagination: mockAutoPagination }) as never);
    mockAutoPagination.mockResolvedValue([] as never);
    mockGetOrganization.mockResolvedValue({
      stripeCustomerId: "cus_active",
    } as never);
    mockStripeSubscriptionsList.mockResolvedValue({
      has_more: false,
      data: [proPlusSubscription()],
    } as never);
    mockRedisRecords.clear();
  });

  it("recovers Pro+ from billing for a stale Free token and authorizes APIs with the same tier", async () => {
    mockRefresh.mockResolvedValueOnce({
      authenticated: true,
      user: { id: "user_123" },
      organizationId: "org_active",
      sealedSession: "refreshed-session",
      entitlements: [],
    } as never);

    const { GET } = await import("../route");
    const response = await GET(makeRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      entitlements: [],
      subscription: "pro-plus",
      organizationId: "org_active",
    });
    expect(mockStripeSubscriptionsList).toHaveBeenCalledWith({
      customer: "cus_active",
      status: "all",
      limit: 100,
    });
    expect(mockResponseCookieSet).toHaveBeenCalledWith(
      "wos-session",
      "refreshed-session",
      expect.any(Object),
    );

    // The next API request carries the same still-Free token.
    mockAuthkit.mockResolvedValueOnce({
      session: {
        user: { id: "user_123", emailVerified: true },
        entitlements: [],
        organizationId: "org_active",
      },
    });
    const { getUserIDAndPro } = await import("@/lib/auth/get-user-id");
    await expect(getUserIDAndPro({} as never)).resolves.toMatchObject({
      userId: "user_123",
      subscription: "pro-plus",
      organizationId: "org_active",
      freeUsageQuotaSubject: undefined,
    });
    // Server authorization reused the recovered record instead of Stripe.
    expect(mockStripeSubscriptionsList).toHaveBeenCalledTimes(1);
  });

  // Verified Free is final; an unverifiable lookup is provisional Free that
  // the client may recheck once the 60-second failure record expires.
  it.each([
    [
      "the organization has no linked Stripe customer",
      () =>
        mockGetOrganization.mockResolvedValue({
          stripeCustomerId: null,
        } as never),
      {},
    ],
    [
      "the subscription belongs to another Stripe customer",
      () =>
        mockStripeSubscriptionsList.mockResolvedValue({
          has_more: false,
          data: [proPlusSubscription({ customer: "cus_other" })],
        } as never),
      {},
    ],
    [
      "the subscription was canceled",
      () =>
        mockStripeSubscriptionsList.mockResolvedValue({
          has_more: false,
          data: [proPlusSubscription({ status: "canceled" })],
        } as never),
      {},
    ],
    [
      "the user is no longer a member",
      () =>
        mockListOrganizationMemberships.mockResolvedValue({
          data: [],
        } as never),
      {},
    ],
    [
      "Stripe is unavailable",
      () =>
        mockStripeSubscriptionsList.mockRejectedValue(
          new Error("Stripe unavailable") as never,
        ),
      { recheckAfterMs: 60_000 },
    ],
  ])(
    "keeps a Free token free in UI and APIs when %s",
    async (_, arrange, recheck) => {
      jest.useFakeTimers();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        arrange();
        mockRefresh.mockResolvedValueOnce({
          authenticated: true,
          user: { id: "user_123" },
          organizationId: "org_active",
          sealedSession: "refreshed-session",
          entitlements: [],
        } as never);

        const { GET } = await import("../route");
        const response = await GET(makeRequest());

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
          entitlements: [],
          subscription: "free",
          organizationId: "org_active",
          ...recheck,
        });

        mockAuthkit.mockResolvedValueOnce({
          session: {
            user: { id: "user_123", emailVerified: true },
            entitlements: [],
            organizationId: "org_active",
          },
        });
        const { getUserIDAndPro } = await import("@/lib/auth/get-user-id");
        await expect(getUserIDAndPro({} as never)).resolves.toMatchObject({
          subscription: "free",
        });
      } finally {
        jest.useRealTimers();
        warn.mockRestore();
      }
    },
  );

  it("refreshes entitlements for the active organization from the session", async () => {
    const { GET } = await import("../route");

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mockLoadSealedSession).toHaveBeenCalledWith({
      cookiePassword: "cookie-password",
      sessionData: "sealed-session",
    });
    expect(mockRefresh).toHaveBeenCalledWith({
      organizationId: "org_active",
    });
    expect(mockListOrganizationMemberships).not.toHaveBeenCalled();
    expect(body).toEqual({
      entitlements: ["pro-plan"],
      subscription: "pro",
      organizationId: "org_active",
    });
    expect(mockResponseCookieSet).toHaveBeenCalledWith(
      "wos-session",
      "refreshed-session",
      {
        httpOnly: true,
        sameSite: "lax",
        secure: true,
      },
    );
  });

  it("recovers a stale Free unscoped session through its only active membership and names that organization", async () => {
    mockAuthenticate.mockResolvedValueOnce({
      authenticated: true,
      user: { id: "user_123" },
    } as never);
    mockAutoPagination.mockResolvedValueOnce([
      { organizationId: "org_only" },
    ] as never);
    mockRefresh.mockResolvedValueOnce({
      authenticated: true,
      user: { id: "user_123" },
      organizationId: "org_only",
      sealedSession: "refreshed-session",
      entitlements: [],
    } as never);
    mockStripeSubscriptionsList.mockResolvedValue({
      has_more: false,
      data: [
        proPlusSubscription({
          metadata: { workOSOrganizationId: "org_only" },
        }),
      ],
    } as never);

    const { GET } = await import("../route");
    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mockListOrganizationMemberships).toHaveBeenCalledWith({
      userId: "user_123",
      statuses: ["active"],
    });
    expect(mockAutoPagination).toHaveBeenCalledTimes(1);
    expect(mockRefresh).toHaveBeenCalledWith({
      organizationId: "org_only",
    });
    // The client moves its token into this organization so authorization
    // that reads the per-organization recovery record agrees with the UI.
    expect(body).toEqual({
      entitlements: [],
      subscription: "pro-plus",
      organizationId: "org_only",
    });

    mockAuthkit.mockResolvedValueOnce({
      session: {
        user: { id: "user_123", emailVerified: true },
        entitlements: [],
        organizationId: "org_only",
      },
    });
    const { getUserIDAndPro } = await import("@/lib/auth/get-user-id");
    await expect(getUserIDAndPro({} as never)).resolves.toMatchObject({
      subscription: "pro-plus",
      organizationId: "org_only",
    });
    expect(mockStripeSubscriptionsList).toHaveBeenCalledTimes(1);
  });

  it("requires organization selection instead of choosing an arbitrary membership", async () => {
    mockAuthenticate.mockResolvedValueOnce({
      authenticated: true,
      user: { id: "user_123" },
    } as never);
    mockAutoPagination.mockResolvedValueOnce([
      { organizationId: "org_first" },
      { organizationId: "org_second" },
    ] as never);

    const { GET } = await import("../route");
    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toEqual({
      error: "Organization selection required",
      code: "organization_selection_required",
    });
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockResponseCookieSet).not.toHaveBeenCalled();
  });

  it("keeps the unscoped refresh for users with no active memberships", async () => {
    mockAuthenticate.mockResolvedValueOnce({
      authenticated: true,
      user: { id: "user_123" },
    } as never);
    mockRefresh.mockResolvedValueOnce({
      sealedSession: "refreshed-session",
      entitlements: [],
    } as never);

    const { GET } = await import("../route");
    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mockRefresh).toHaveBeenCalledWith();
    expect(body).toEqual({
      entitlements: [],
      subscription: "free",
    });
    expect(body).not.toHaveProperty("organizationId");
  });

  it.each([
    ["rate_limit_exceeded", 429, { "Retry-After": "2" }, 2],
    ["server_error", 503, {}, undefined],
  ])(
    "answers a retryable WorkOS refresh failure (%s) with HTTP %i instead of Free",
    async (reason, status, headers, retryAfter) => {
      mockRefresh.mockResolvedValueOnce({
        authenticated: false,
        reason,
        retryable: true,
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      } as never);
      const { NextResponse } = await import("next/server");

      const { GET } = await import("../route");
      const response = await GET(makeRequest());

      expect(response.status).toBe(status);
      expect(NextResponse.json).toHaveBeenLastCalledWith(
        expect.objectContaining({ subscription: "free" }),
        expect.objectContaining({
          status,
          headers: expect.objectContaining(headers),
        }),
      );
      expect(mockResponseCookieSet).not.toHaveBeenCalled();
      expect(mockStripeSubscriptionsList).not.toHaveBeenCalled();
    },
  );

  it("returns the refreshed cookie with a provisional answer when billing outlasts the client deadline", async () => {
    jest.useFakeTimers();
    try {
      mockRefresh.mockResolvedValue({
        authenticated: true,
        user: { id: "user_123" },
        organizationId: "org_active",
        sealedSession: "refreshed-session",
        entitlements: [],
      } as never);
      // Billing answers after 4 s: inside its own lookup timeout, but after
      // the route must reply to a client that aborts at 5 s.
      mockStripeSubscriptionsList.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(
              () => resolve({ has_more: false, data: [proPlusSubscription()] }),
              4_000,
            ),
          ) as never,
      );

      const { GET } = await import("../route");
      const pending = GET(makeRequest());
      await jest.advanceTimersByTimeAsync(3_500);
      const response = await pending;

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        entitlements: [],
        subscription: "free",
        organizationId: "org_active",
        // The lookup timeout plus the record-write timeout.
        recheckAfterMs: 7_000,
      });
      expect(mockResponseCookieSet).toHaveBeenCalledWith(
        "wos-session",
        "refreshed-session",
        expect.any(Object),
      );
      // The continuing lookup was handed to the platform to keep running.
      expect(mockAfter).toHaveBeenCalledTimes(1);
      expect(mockAfter.mock.calls[0][0]).toBeInstanceOf(Promise);

      // A request arriving while that lookup continues joins it instead of
      // starting another provider lookup.
      const joining = GET(makeRequest());
      await jest.advanceTimersByTimeAsync(500);
      await expect((await joining).json()).resolves.toMatchObject({
        subscription: "pro-plus",
      });
      expect(mockStripeSubscriptionsList).toHaveBeenCalledTimes(1);

      // The lookup recorded its result, so the client's recheck is answered
      // from the record.
      await jest.advanceTimersByTimeAsync(1_000);
      const recheck = await GET(makeRequest());
      await expect(recheck.json()).resolves.toMatchObject({
        subscription: "pro-plus",
      });
      expect(mockStripeSubscriptionsList).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not fall back to an unscoped refresh when membership lookup is rate limited", async () => {
    mockAuthenticate.mockResolvedValueOnce({
      authenticated: true,
      user: { id: "user_123" },
    } as never);
    mockAutoPagination.mockRejectedValueOnce(
      Object.assign(new Error("Rate limit exceeded"), { status: 429 }) as never,
    );

    const { GET } = await import("../route");
    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(429);
    expect(body).toEqual({
      error: "Rate limited",
      entitlements: [],
      subscription: "free",
    });
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockResponseCookieSet).not.toHaveBeenCalled();
  });
});
