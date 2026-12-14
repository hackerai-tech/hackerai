import type { BillingEntitlementClients } from "@/lib/auth/billing-backed-entitlements";
import {
  ENTITLEMENT_API_RECHECK_MS,
  resolveAuthorizedSubscription,
  resolveAuthorizedSubscriptionWithin,
  WRITE_IF_NEWER_SCRIPT,
  type EntitlementRecoveryStore,
} from "@/lib/auth/entitlement-recovery";

const ORG = "org_1";
const CUSTOMER = "cus_1";

// Applies WRITE_IF_NEWER_SCRIPT's ordering to an in-memory record map, with
// Upstash's JSON deserialization of the stored value.
function writeIfNewer(
  records: Map<string, { value: unknown; ex: number }>,
  [key]: string[],
  [json, checkedAt, expiresAt]: string[],
  now: number,
): unknown {
  const current = records.get(key)?.value as
    { checkedAt?: unknown } | undefined;
  if (
    typeof current?.checkedAt === "number" &&
    current.checkedAt >= Number(checkedAt)
  ) {
    return current;
  }
  if (Number(expiresAt) <= now) return 0;
  records.set(key, {
    value: JSON.parse(json),
    ex: (Number(expiresAt) - Number(checkedAt)) / 1000,
  });
  return 1;
}

function createStore(now: () => number) {
  const records = new Map<string, { value: unknown; ex: number }>();
  return {
    records,
    get: jest.fn(async (key: string): Promise<unknown> => {
      return records.get(key)?.value ?? null;
    }),
    eval: jest.fn(
      async (
        _script: string,
        keys: string[],
        args: string[],
      ): Promise<unknown> => writeIfNewer(records, keys, args, now()),
    ),
  } satisfies EntitlementRecoveryStore & { records: unknown };
}

function createClients({
  status = "active",
  list,
}: {
  status?: string;
  list?: () => Promise<never>;
} = {}) {
  return {
    workos: {
      userManagement: {
        listOrganizationMemberships: jest.fn(
          async (input: { userId: string; organizationId: string }) => ({
            data:
              input.organizationId === ORG
                ? [{ ...input, status: "active" }]
                : [],
          }),
        ),
      },
      organizations: {
        getOrganization: jest.fn(async () => ({
          stripeCustomerId: CUSTOMER,
        })),
      },
    },
    stripe: {
      subscriptions: {
        list: jest.fn(
          list ??
            (async () => ({
              has_more: false,
              data: [
                {
                  id: "sub_1",
                  status,
                  customer: CUSTOMER,
                  items: {
                    data: [{ price: { lookup_key: "pro-plus-monthly-plan" } }],
                  },
                },
              ],
            })),
        ),
      },
    },
  } satisfies BillingEntitlementClients;
}

function setup({
  clients = createClients(),
  withStore = true,
  lookupTimeoutMs = 1_000,
  storeTimeoutMs,
}: {
  clients?: ReturnType<typeof createClients>;
  withStore?: boolean;
  lookupTimeoutMs?: number;
  storeTimeoutMs?: number;
} = {}) {
  let now = 1_000_000;
  const store = createStore(() => now);
  return {
    store,
    clients,
    advance: (ms: number) => {
      now += ms;
    },
    deps: {
      store: withStore ? store : null,
      clients,
      now: () => now,
      lookupTimeoutMs,
      ...(storeTimeoutMs !== undefined ? { storeTimeoutMs } : {}),
    },
  };
}

const freeToken = (userId: string, organizationId = ORG) => ({
  userId,
  organizationId,
  tokenSubscription: "free" as const,
});

describe("resolveAuthorizedSubscription on a deployment without Stripe", () => {
  const billedKey = process.env.STRIPE_SECRET_KEY;
  afterEach(() => {
    process.env.STRIPE_SECRET_KEY = billedKey;
    delete process.env.SELF_HOSTED_PLAN;
    delete process.env.SELF_HOSTED_MODE;
  });

  it("keeps a Free token Free when only the Stripe key is missing", async () => {
    // A hosted deployment that loses STRIPE_SECRET_KEY has no SELF_HOSTED_PLAN.
    delete process.env.STRIPE_SECRET_KEY;
    const { deps } = setup({
      clients: createClients({ status: "canceled" }),
    });

    await expect(
      resolveAuthorizedSubscription(freeToken("user_lost_key"), deps),
    ).resolves.toBe("free");
    await expect(
      resolveAuthorizedSubscriptionWithin(
        { ...freeToken("user_lost_key"), responseBudgetMs: 1_000 },
        deps,
      ),
    ).resolves.toEqual({ tier: "free" });
  });

  it.each([undefined, "false"])(
    "does not elevate a Free token from a leftover plan when Stripe is missing (mode=%s)",
    async (mode) => {
      if (mode === undefined) delete process.env.SELF_HOSTED_MODE;
      else process.env.SELF_HOSTED_MODE = mode;
      delete process.env.STRIPE_SECRET_KEY;
      process.env.SELF_HOSTED_PLAN = "pro";
      const { deps } = setup();
      await expect(
        resolveAuthorizedSubscription(
          { userId: "user_stale", tokenSubscription: "free" },
          deps,
        ),
      ).resolves.toBe("free");
    },
  );

  it("gives a Free token Pro without billing or store access", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    process.env.SELF_HOSTED_MODE = "true";
    process.env.SELF_HOSTED_PLAN = "pro";
    const { deps, store, clients } = setup();

    await expect(
      resolveAuthorizedSubscription(freeToken("user_self_hosted"), deps),
    ).resolves.toBe("pro");
    await expect(
      resolveAuthorizedSubscriptionWithin(
        { ...freeToken("user_self_hosted"), responseBudgetMs: 1_000 },
        deps,
      ),
    ).resolves.toEqual({ tier: "pro" });
    expect(store.get).not.toHaveBeenCalled();
    expect(clients.stripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it("uses the tier SELF_HOSTED_PLAN names, including Free", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    process.env.SELF_HOSTED_MODE = "true";
    const { deps } = setup();

    process.env.SELF_HOSTED_PLAN = "ultra";
    await expect(
      resolveAuthorizedSubscription(freeToken("user_ultra"), deps),
    ).resolves.toBe("ultra");

    process.env.SELF_HOSTED_PLAN = "free";
    await expect(
      resolveAuthorizedSubscription(freeToken("user_free"), deps),
    ).resolves.toBe("free");

    // Team needs a billed organization, so it is not a self-hosted choice.
    process.env.SELF_HOSTED_PLAN = "team";
    await expect(
      resolveAuthorizedSubscription(freeToken("user_team"), deps),
    ).resolves.toBe("free");
  });

  it("never grants a plan once Stripe is configured", async () => {
    process.env.SELF_HOSTED_MODE = "true";
    process.env.SELF_HOSTED_PLAN = "ultra";
    const { deps } = setup();

    await expect(
      resolveAuthorizedSubscription(
        { userId: "user_billed", tokenSubscription: "free" },
        deps,
      ),
    ).resolves.toBe("free");
  });
});

describe("resolveAuthorizedSubscription", () => {
  it("uses a paid token as issued without billing or store access", async () => {
    const { deps, store, clients } = setup();

    await expect(
      resolveAuthorizedSubscription(
        { ...freeToken("user_paid"), tokenSubscription: "pro" },
        deps,
      ),
    ).resolves.toBe("pro");
    expect(store.get).not.toHaveBeenCalled();
    expect(clients.stripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it("keeps an unscoped Free token free without billing or store access", async () => {
    const { deps, store } = setup();

    await expect(
      resolveAuthorizedSubscription(
        { userId: "user_unscoped", tokenSubscription: "free" },
        deps,
      ),
    ).resolves.toBe("free");
    expect(store.get).not.toHaveBeenCalled();
  });

  it("recovers Pro+ once and serves later authorization from the shared record", async () => {
    const { deps, store, clients } = setup();

    await expect(
      resolveAuthorizedSubscription(
        {
          ...freeToken("user_recovered"),
          maxRecordAgeMs: ENTITLEMENT_API_RECHECK_MS,
        },
        deps,
      ),
    ).resolves.toBe("pro-plus");
    await expect(
      resolveAuthorizedSubscription(freeToken("user_recovered"), deps),
    ).resolves.toBe("pro-plus");

    expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(1);
    expect([...store.records.values()]).toEqual([
      {
        value: expect.objectContaining({
          tier: "pro-plus",
          outcome: "verified",
        }),
        ex: 600,
      },
    ]);
  });

  it("does not authorize from a recovered record past its lifetime", async () => {
    const { deps, store, clients } = setup();
    store.records.set("auth:billing-entitlement:v1:user_stale_server:org_1", {
      value: {
        tier: "pro-plus",
        checkedAt: deps.now() - 600_000,
        outcome: "verified",
      },
      ex: 600,
    });
    clients.stripe.subscriptions.list.mockResolvedValueOnce({
      has_more: false,
      data: [],
    } as never);

    await expect(
      resolveAuthorizedSubscription(freeToken("user_stale_server"), deps),
    ).resolves.toBe("free");
    expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(1);
  });

  it("does not apply one organization's recovered tier to another organization", async () => {
    const { deps, clients } = setup();

    await resolveAuthorizedSubscription(freeToken("user_two_orgs"), deps);
    await expect(
      resolveAuthorizedSubscription(
        freeToken("user_two_orgs", "org_other"),
        deps,
      ),
    ).resolves.toBe("free");
    expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(1);
  });

  it("rechecks billing for the entitlement API only after the minimum interval", async () => {
    const { deps, clients, advance } = setup();
    const apiCheck = {
      ...freeToken("user_api"),
      maxRecordAgeMs: ENTITLEMENT_API_RECHECK_MS,
    };

    await resolveAuthorizedSubscription(apiCheck, deps);
    advance(ENTITLEMENT_API_RECHECK_MS - 1);
    await resolveAuthorizedSubscription(apiCheck, deps);
    expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(1);

    // The subscription ended; the next permitted recheck downgrades.
    clients.stripe.subscriptions.list.mockResolvedValueOnce({
      has_more: false,
      data: [],
    } as never);
    advance(1);
    await expect(resolveAuthorizedSubscription(apiCheck, deps)).resolves.toBe(
      "free",
    );
    await expect(
      resolveAuthorizedSubscription(freeToken("user_api"), deps),
    ).resolves.toBe("free");
    expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(2);
  });

  it("shares one billing lookup across concurrent requests", async () => {
    const { deps, clients } = setup();

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        resolveAuthorizedSubscription(freeToken("user_concurrent"), deps),
      ),
    );

    expect(results).toEqual(Array(5).fill("pro-plus"));
    expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(1);
  });

  it("fails closed on a canceled subscription", async () => {
    const { deps } = setup({ clients: createClients({ status: "canceled" }) });

    await expect(
      resolveAuthorizedSubscription(freeToken("user_canceled"), deps),
    ).resolves.toBe("free");
  });

  it("fails closed on a provider failure and waits before looking up again", async () => {
    const { deps, store, clients } = setup({
      clients: createClients({
        list: async () => {
          throw new Error("Stripe unavailable");
        },
      }),
    });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      resolveAuthorizedSubscription(freeToken("user_outage"), deps),
    ).resolves.toBe("free");
    await expect(
      resolveAuthorizedSubscription(freeToken("user_outage"), deps),
    ).resolves.toBe("free");

    expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(1);
    expect([...store.records.values()]).toEqual([
      {
        value: expect.objectContaining({
          tier: "free",
          outcome: "lookup_failed",
        }),
        ex: 60,
      },
    ]);
    warn.mockRestore();
  });

  it("fails closed when billing does not answer before the deadline", async () => {
    const { deps } = setup({
      clients: createClients({ list: () => new Promise<never>(() => {}) }),
      lookupTimeoutMs: 5,
    });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      resolveAuthorizedSubscription(freeToken("user_stalled"), deps),
    ).resolves.toBe("free");
    warn.mockRestore();
  });

  it("does not look up billing without a working shared store", async () => {
    const missing = setup({ withStore: false });
    const failing = setup();
    failing.store.get.mockRejectedValueOnce(new Error("Redis down"));

    await expect(
      resolveAuthorizedSubscription(freeToken("user_no_store"), missing.deps),
    ).resolves.toBe("free");
    await expect(
      resolveAuthorizedSubscription(freeToken("user_store_down"), failing.deps),
    ).resolves.toBe("free");

    expect(missing.clients.stripe.subscriptions.list).not.toHaveBeenCalled();
    expect(failing.clients.stripe.subscriptions.list).not.toHaveBeenCalled();
  });

  it("stays free when the recovered tier cannot be recorded for server authorization", async () => {
    const { deps, store, clients } = setup();
    store.eval.mockRejectedValueOnce(new Error("Redis write failed"));
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      resolveAuthorizedSubscription(
        {
          ...freeToken("user_unrecorded"),
          maxRecordAgeMs: ENTITLEMENT_API_RECHECK_MS,
        },
        deps,
      ),
    ).resolves.toBe("free");
    // Billing verified Pro+, but Convex reads only the shared record, which
    // holds nothing: the API must agree with it rather than grant Pro+.
    expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(1);
    expect(store.records.size).toBe(0);
    warn.mockRestore();
  });

  describe("for the entitlement API", () => {
    const apiCheck = (userId: string, responseBudgetMs = 1_000) => ({
      ...freeToken(userId),
      maxRecordAgeMs: ENTITLEMENT_API_RECHECK_MS,
      responseBudgetMs,
    });

    it("marks verified Free final but unverifiable Free provisional until its failure record expires", async () => {
      const verified = setup({
        clients: createClients({ status: "canceled" }),
      });
      await expect(
        resolveAuthorizedSubscriptionWithin(
          apiCheck("user_verified_free"),
          verified.deps,
        ),
      ).resolves.toEqual({ tier: "free" });

      const { deps, clients, advance } = setup({
        clients: createClients({
          list: async () => {
            throw new Error("Stripe unavailable");
          },
        }),
      });
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_outage"), deps),
      ).resolves.toEqual({ tier: "free", recheckAfterMs: 60_000 });

      // Inside the failure record's lifetime: no lookup, recheck at expiry.
      advance(45_000);
      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_outage"), deps),
      ).resolves.toEqual({ tier: "free", recheckAfterMs: 15_000 });
      expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(1);

      // After it expires the recheck looks billing up again and recovers.
      clients.stripe.subscriptions.list.mockResolvedValueOnce({
        has_more: false,
        data: [
          {
            id: "sub_1",
            status: "active",
            customer: CUSTOMER,
            items: {
              data: [{ price: { lookup_key: "pro-plus-monthly-plan" } }],
            },
          },
        ],
      } as never);
      advance(15_000);
      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_outage"), deps),
      ).resolves.toEqual({ tier: "pro-plus" });
      warn.mockRestore();
    });

    it("marks a shared-store read failure provisional", async () => {
      const { deps, store, clients } = setup();
      store.get.mockRejectedValueOnce(new Error("Redis down"));

      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_redis"), deps),
      ).resolves.toEqual({ tier: "free", recheckAfterMs: 60_000 });
      expect(clients.stripe.subscriptions.list).not.toHaveBeenCalled();
    });

    it("answers within its budget and records the slower lookup for the recheck", async () => {
      let finishBilling: () => void = () => {};
      const { deps } = setup({
        clients: createClients({
          list: () =>
            new Promise<never>((resolve) => {
              finishBilling = () =>
                resolve({
                  has_more: false,
                  data: [
                    {
                      id: "sub_1",
                      status: "active",
                      customer: CUSTOMER,
                      items: {
                        data: [
                          { price: { lookup_key: "pro-plus-monthly-plan" } },
                        ],
                      },
                    },
                  ],
                } as never);
            }),
        }),
        lookupTimeoutMs: 1_000,
        storeTimeoutMs: 500,
      });

      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_slow", 5), deps),
        // Recheck once the lookup and its record write can have settled.
      ).resolves.toEqual({ tier: "free", recheckAfterMs: 1_500 });

      finishBilling();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_slow"), deps),
      ).resolves.toEqual({ tier: "pro-plus" });
    });

    it("hands the lookup to keepAlive before the budget and joins it from later requests", async () => {
      let finishBilling: () => void = () => {};
      const { deps, clients } = setup({
        clients: createClients({
          list: () =>
            new Promise<never>((resolve) => {
              finishBilling = () =>
                resolve({
                  has_more: false,
                  data: [
                    {
                      id: "sub_1",
                      status: "active",
                      customer: CUSTOMER,
                      items: {
                        data: [
                          { price: { lookup_key: "pro-plus-monthly-plan" } },
                        ],
                      },
                    },
                  ],
                } as never);
            }),
        }),
        lookupTimeoutMs: 1_000,
      });
      const keepAlive = jest.fn();

      const first = resolveAuthorizedSubscriptionWithin(
        { ...apiCheck("user_kept", 5), keepAlive },
        deps,
      );
      // Registered synchronously, before the budget can expire.
      expect(keepAlive).toHaveBeenCalledTimes(1);
      const work = keepAlive.mock.calls[0][0] as Promise<unknown>;
      await expect(first).resolves.toEqual({
        tier: "free",
        recheckAfterMs: 3_000,
      });

      // A request during the continuing lookup joins it.
      const joining = resolveAuthorizedSubscriptionWithin(
        apiCheck("user_kept"),
        deps,
      );
      finishBilling();
      await expect(joining).resolves.toEqual({ tier: "pro-plus" });
      await expect(work).resolves.toEqual({ tier: "pro-plus" });
      expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(1);
    });

    it("bounds a stalled record write and lets the next request look up again", async () => {
      const { deps, store, clients } = setup({ storeTimeoutMs: 5 });
      store.eval.mockImplementationOnce(() => new Promise<never>(() => {}));
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_write"), deps),
      ).resolves.toEqual({ tier: "free", recheckAfterMs: 60_000 });
      expect(store.records.size).toBe(0);

      // The stalled write no longer holds the in-flight lookup open.
      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_write"), deps),
      ).resolves.toEqual({ tier: "pro-plus" });
      expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(2);
      warn.mockRestore();
    });

    it("keeps a newer record when a timed-out older write lands late", async () => {
      const { deps, store, clients, advance } = setup({ storeTimeoutMs: 5 });
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      // The first lookup fails; its failure-record write stalls past the
      // local timeout but is still delivered to Redis later.
      clients.stripe.subscriptions.list.mockRejectedValueOnce(
        new Error("Stripe unavailable") as never,
      );
      let deliverStaleWrite: () => void = () => {};
      store.eval.mockImplementationOnce(
        (_script, keys, args) =>
          new Promise((resolve) => {
            deliverStaleWrite = () =>
              resolve(writeIfNewer(store.records, keys, args, deps.now()));
          }),
      );

      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_race"), deps),
      ).resolves.toEqual({ tier: "free", recheckAfterMs: 60_000 });

      // A later lookup verifies Pro+ and records it.
      advance(1_000);
      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_race"), deps),
      ).resolves.toEqual({ tier: "pro-plus" });

      deliverStaleWrite();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect([...store.records.values()]).toEqual([
        {
          value: expect.objectContaining({
            tier: "pro-plus",
            outcome: "verified",
          }),
          ex: 600,
        },
      ]);
      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_race"), deps),
      ).resolves.toEqual({ tier: "pro-plus" });
      expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(2);
      warn.mockRestore();
    });

    it("answers from a newer record another instance wrote during its lookup", async () => {
      const { deps, store } = setup();
      const key = "auth:billing-entitlement:v1:user_other_instance:org_1";
      store.eval.mockImplementationOnce(async (_script, keys, args) => {
        // Another server instance finished a later lookup first.
        store.records.set(key, {
          value: {
            tier: "ultra",
            checkedAt: deps.now() + 1,
            outcome: "verified",
          },
          ex: 600,
        });
        return writeIfNewer(store.records, keys, args, deps.now());
      });

      await expect(
        resolveAuthorizedSubscriptionWithin(
          apiCheck("user_other_instance"),
          deps,
        ),
      ).resolves.toEqual({ tier: "ultra" });
      expect(store.records.get(key)?.value).toEqual(
        expect.objectContaining({ tier: "ultra" }),
      );
      expect(store.eval).toHaveBeenCalledWith(
        WRITE_IF_NEWER_SCRIPT,
        [key],
        [expect.any(String), String(deps.now()), String(deps.now() + 600_000)],
      );
    });

    it("rejects a write-race record outside the read-side clock-skew bound", async () => {
      const { deps, store, clients } = setup();
      const key = "auth:billing-entitlement:v1:user_future_race:org_1";
      store.records.set(key, {
        value: {
          tier: "pro-plus",
          checkedAt: deps.now() + 60_001,
          outcome: "verified",
        },
        ex: 600,
      });
      clients.stripe.subscriptions.list.mockResolvedValueOnce({
        has_more: false,
        data: [],
      } as never);

      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_future_race"), deps),
      ).resolves.toEqual({ tier: "free", recheckAfterMs: 60_000 });
      expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(1);
      expect(store.records.get(key)?.value).toEqual(
        expect.objectContaining({ tier: "pro-plus" }),
      );
    });

    it("does not recreate an expired paid record when its timed-out write arrives late", async () => {
      const { deps, store, clients, advance } = setup({ storeTimeoutMs: 5 });
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      let deliverOldPaidWrite: () => void = () => {};
      store.eval.mockImplementationOnce(
        (_script, keys, args) =>
          new Promise((resolve) => {
            deliverOldPaidWrite = () =>
              resolve(writeIfNewer(store.records, keys, args, deps.now()));
          }),
      );

      await expect(
        resolveAuthorizedSubscriptionWithin(
          apiCheck("user_expired_race"),
          deps,
        ),
      ).resolves.toEqual({ tier: "free", recheckAfterMs: 60_000 });

      // A newer lookup verifies Free and remains authoritative for its full
      // lifetime while the abandoned paid write is still in flight.
      clients.stripe.subscriptions.list.mockResolvedValueOnce({
        has_more: false,
        data: [],
      } as never);
      advance(1_000);
      await expect(
        resolveAuthorizedSubscriptionWithin(
          apiCheck("user_expired_race"),
          deps,
        ),
      ).resolves.toEqual({ tier: "free" });

      // Redis expires the newer record. The older paid command arrives only
      // afterwards, with its original absolute expiry already in the past.
      advance(600_000);
      store.records.clear();
      deliverOldPaidWrite();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(store.records.size).toBe(0);
      warn.mockRestore();
    });

    it("bounds a stalled record read without looking billing up", async () => {
      const { deps, store, clients } = setup({ storeTimeoutMs: 5 });
      store.get.mockImplementationOnce(() => new Promise<never>(() => {}));

      await expect(
        resolveAuthorizedSubscriptionWithin(apiCheck("user_read"), deps),
      ).resolves.toEqual({ tier: "free", recheckAfterMs: 60_000 });
      expect(clients.stripe.subscriptions.list).not.toHaveBeenCalled();
    });
  });

  it("does not trust a malformed shared record", async () => {
    const { deps, store, clients } = setup();
    store.get.mockResolvedValueOnce({
      tier: "enterprise",
      checkedAt: 1_000_000,
      outcome: "verified",
    });
    clients.stripe.subscriptions.list.mockResolvedValueOnce({
      has_more: false,
      data: [],
    } as never);

    await expect(
      resolveAuthorizedSubscription(freeToken("user_malformed"), deps),
    ).resolves.toBe("free");
    expect(clients.stripe.subscriptions.list).toHaveBeenCalledTimes(1);
  });
});
