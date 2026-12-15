import type { BillingEntitlementClients } from "@/lib/auth/billing-backed-entitlements";
import { resolveAuthorizedSubscription } from "@/lib/auth/entitlement-recovery";
import {
  RECOVERED_TTL_SECONDS,
  recoveryRecordKey,
  resolveSignedIdentityEntitlements,
} from "@/lib/auth/entitlement-recovery-record";

const mockRedisGet = jest.fn();
const mockRedisConstructor = jest.fn();
jest.mock("@upstash/redis", () => ({
  Redis: jest.fn().mockImplementation((config: unknown) => {
    mockRedisConstructor(config);
    return { get: (key: string) => mockRedisGet(key) };
  }),
}));

const USER = "user_1";
const ORG = "org_1";
const NOW = 1_000_000_000;

const freeIdentity = (claims: Record<string, unknown> = {}) => ({
  subject: USER,
  org_id: ORG,
  entitlements: [],
  ...claims,
});

function readerWith(records: Record<string, unknown>) {
  return { get: jest.fn(async (key: string) => records[key] ?? null) };
}

const verified = (overrides: Record<string, unknown> = {}) => ({
  [recoveryRecordKey(USER, ORG)]: {
    tier: "pro-plus",
    checkedAt: NOW - 1_000,
    outcome: "verified",
    ...overrides,
  },
});

const resolve = (
  identity: Parameters<typeof resolveSignedIdentityEntitlements>[0],
  reader: { get(key: string): Promise<unknown> } | null,
) => resolveSignedIdentityEntitlements(identity, { reader, now: () => NOW });

describe("resolveSignedIdentityEntitlements on a deployment without Stripe", () => {
  const billedKey = process.env.STRIPE_SECRET_KEY;
  afterEach(() => {
    process.env.STRIPE_SECRET_KEY = billedKey;
    delete process.env.SELF_HOSTED_PLAN;
    delete process.env.SELF_HOSTED_MODE;
  });

  it("keeps a Free token Free when only the Stripe key is missing", async () => {
    delete process.env.STRIPE_SECRET_KEY;

    await expect(resolve(freeIdentity(), readerWith({}))).resolves.toEqual([]);
  });

  it("lets a Free token use Pro features without reading billing records", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    process.env.SELF_HOSTED_PLAN = "pro";
    process.env.SELF_HOSTED_MODE = "true";
    const reader = readerWith({});

    await expect(resolve(freeIdentity(), reader)).resolves.toEqual([
      "pro-plan",
    ]);
    expect(reader.get).not.toHaveBeenCalled();
  });

  it("keeps a Free token Free when SELF_HOSTED_PLAN is free", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    process.env.SELF_HOSTED_PLAN = "free";
    process.env.SELF_HOSTED_MODE = "true";

    await expect(resolve(freeIdentity(), readerWith({}))).resolves.toEqual([]);
  });
});

describe("resolveSignedIdentityEntitlements", () => {
  const originalUrl = process.env.UPSTASH_REDIS_REST_URL;
  const originalToken = process.env.UPSTASH_REDIS_REST_TOKEN;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
  });

  afterAll(() => {
    if (originalUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = originalUrl;
    if (originalToken === undefined)
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = originalToken;
  });

  it("uses a paid token as issued without reading the record", async () => {
    const reader = readerWith(verified({ tier: "ultra" }));

    await expect(
      resolve(freeIdentity({ entitlements: ["pro-plan"] }), reader),
    ).resolves.toEqual(["pro-plan"]);
    expect(reader.get).not.toHaveBeenCalled();
  });

  it("supplements a stale Free token with the verified Pro+ record", async () => {
    const reader = readerWith(verified());

    await expect(resolve(freeIdentity(), reader)).resolves.toEqual([
      "pro-plus-plan",
    ]);
    expect(reader.get).toHaveBeenCalledWith(recoveryRecordKey(USER, ORG));
  });

  it.each([
    ["no organization claim", { org_id: undefined }],
    ["an empty organization claim", { org_id: "" }],
    ["a non-string organization claim", { org_id: 42 }],
  ])("does not read the record with %s", async (_, claims) => {
    const reader = readerWith(verified());

    await expect(resolve(freeIdentity(claims), reader)).resolves.toEqual([]);
    expect(reader.get).not.toHaveBeenCalled();
  });

  it.each([
    ["another organization's session", { org_id: "org_2" }],
    ["another user's session", { subject: "user_2" }],
  ])("does not apply the record to %s", async (_, claims) => {
    await expect(
      resolve(freeIdentity(claims), readerWith(verified())),
    ).resolves.toEqual([]);
  });

  it.each([
    ["a failed lookup", { outcome: "lookup_failed" }],
    ["a verified Free result", { tier: "free" }],
    ["an unknown tier", { tier: "enterprise" }],
    ["an unknown outcome", { outcome: "trusted" }],
    ["a missing check time", { checkedAt: undefined }],
    ["an expired check", { checkedAt: NOW - RECOVERED_TTL_SECONDS * 1000 }],
    ["a check far in the future", { checkedAt: NOW + 5 * 60_000 }],
  ])("grants nothing for %s", async (_, overrides) => {
    await expect(
      resolve(freeIdentity(), readerWith(verified(overrides))),
    ).resolves.toEqual([]);
  });

  it("grants nothing when the record store is unavailable or fails", async () => {
    const failing = {
      get: jest.fn(async () => Promise.reject(new Error("down"))),
    };

    await expect(resolve(freeIdentity(), null)).resolves.toEqual([]);
    await expect(resolve(freeIdentity(), failing)).resolves.toEqual([]);
  });

  it("reads the configured Upstash Redis and grants nothing when it is unconfigured", async () => {
    mockRedisGet.mockImplementation(
      async (key: string) => verified()[key] ?? null,
    );

    await expect(
      resolveSignedIdentityEntitlements(freeIdentity(), { now: () => NOW }),
    ).resolves.toEqual([]);
    expect(mockRedisConstructor).not.toHaveBeenCalled();

    process.env.UPSTASH_REDIS_REST_URL = "https://redis.example";
    process.env.UPSTASH_REDIS_REST_TOKEN = "synthetic-token";
    await expect(
      resolveSignedIdentityEntitlements(freeIdentity(), { now: () => NOW }),
    ).resolves.toEqual(["pro-plus-plan"]);
    expect(mockRedisConstructor).toHaveBeenCalledWith({
      url: "https://redis.example",
      token: "synthetic-token",
    });
  });
});

describe("records shared between Next.js and Convex", () => {
  function setup(subscriptionList: () => Promise<unknown>) {
    const records = new Map<string, unknown>();
    const store = {
      get: async (key: string) => records.get(key) ?? null,
      // Mirrors WRITE_IF_NEWER_SCRIPT, with Upstash's JSON deserialization.
      eval: async (
        _script: string,
        [key]: string[],
        [json, checkedAt]: string[],
      ) => {
        const current = records.get(key) as { checkedAt?: unknown } | undefined;
        if (
          typeof current?.checkedAt === "number" &&
          current.checkedAt >= Number(checkedAt)
        ) {
          return current;
        }
        records.set(key, JSON.parse(json));
        return 1;
      },
    };
    const clients = {
      workos: {
        userManagement: {
          listOrganizationMemberships: async (input: {
            userId: string;
            organizationId: string;
          }) => ({ data: [{ ...input, status: "active" }] }),
        },
        organizations: {
          getOrganization: async () => ({ stripeCustomerId: "cus_1" }),
        },
      },
      stripe: { subscriptions: { list: subscriptionList } },
    } as unknown as BillingEntitlementClients;
    return {
      store,
      recover: () =>
        resolveAuthorizedSubscription(
          { userId: USER, organizationId: ORG, tokenSubscription: "free" },
          { store, clients, now: () => NOW, lookupTimeoutMs: 1_000 },
        ),
    };
  }

  it("lets Convex upload gates accept the tier Next.js recovered", async () => {
    const { store, recover } = setup(async () => ({
      has_more: false,
      data: [
        {
          id: "sub_1",
          status: "active",
          customer: "cus_1",
          items: { data: [{ price: { lookup_key: "pro-plus-monthly-plan" } }] },
        },
      ],
    }));

    await expect(recover()).resolves.toBe("pro-plus");
    await expect(resolve(freeIdentity(), store)).resolves.toEqual([
      "pro-plus-plan",
    ]);
  });

  it("keeps Convex upload gates closed after a failed Next.js lookup", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const { store, recover } = setup(async () => {
      throw new Error("Stripe unavailable");
    });

    await expect(recover()).resolves.toBe("free");
    await expect(resolve(freeIdentity(), store)).resolves.toEqual([]);
    warn.mockRestore();
  });
});
