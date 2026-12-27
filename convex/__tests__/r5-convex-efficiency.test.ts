import { describe, expect, it, jest } from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  query: (config: unknown) => config,
  mutation: (config: unknown) => config,
  action: (config: unknown) => config,
  internalQuery: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
  internalAction: (config: unknown) => config,
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));

const agentLocalAutoContinues =
  require("../agentLocalAutoContinues") as typeof import("../agentLocalAutoContinues");
const { readBundleCapUsage } =
  require("../lib/extraUsageBundleCap") as typeof import("../lib/extraUsageBundleCap");
const { EXTRA_USAGE_BUNDLES } =
  require("../../lib/billing/extra-usage-bundles") as typeof import("../../lib/billing/extra-usage-bundles");

describe("Round 5 Convex reactive and query batch efficiency", () => {
  describe("agentLocalAutoContinues.getForChat", () => {
    it("returns null without reading the chats table when no auto-continue rows exist", async () => {
      const queriedTables: string[] = [];
      const ctx = {
        auth: {
          getUserIdentity: async () => ({ subject: "user-1" }),
        },
        db: {
          query: jest.fn((table: string) => {
            queriedTables.push(table);
            return {
              withIndex: () => ({
                order: () => ({
                  first: async () => null,
                }),
              }),
            };
          }),
        },
      } as any;

      const result = await (agentLocalAutoContinues.getForChat as any).handler(
        ctx,
        { chatId: "chat-ask-1" },
      );

      expect(result).toBeNull();
      expect(queriedTables).toEqual(["agent_local_auto_continues"]);
    });

    it("short-circuits historical desktop chats older than RECENT_STOP_MS without scanning recent rows", async () => {
      const queries: Array<{ table: string; index: string }> = [];
      const oldStoppedAt = Date.now() - 24 * 60 * 60 * 1000;
      const ctx = {
        auth: {
          getUserIdentity: async () => ({ subject: "user-1" }),
        },
        db: {
          query: jest.fn((table: string) => ({
            withIndex: (index: string) => {
              queries.push({ table, index });
              if (table === "agent_local_auto_continues") {
                return {
                  order: () => ({
                    first: async () => ({
                      _id: "auto-1",
                      chat_id: "chat-old-1",
                      user_id: "user-1",
                      stopped_run_id: "run-old",
                      stopped_at: oldStoppedAt,
                      state: "expired",
                    }),
                  }),
                  unique: async () => null,
                  collect: async () => {
                    throw new Error("should not scan recentRowsForChat");
                  },
                };
              }
              if (table === "chats") {
                return {
                  first: async () => ({
                    _id: "chats:1",
                    id: "chat-old-1",
                    user_id: "user-1",
                  }),
                };
              }
              return {
                first: async () => null,
                unique: async () => null,
              };
            },
          })),
        },
      } as any;

      const result = await (agentLocalAutoContinues.getForChat as any).handler(
        ctx,
        { chatId: "chat-old-1" },
      );

      expect(result).toBeNull();
      // Only probed latestRow + chats ownership; did not call recentRowsForChat.
      expect(
        queries.filter((q) => q.table === "agent_local_auto_continues"),
      ).toHaveLength(1);
    });
  });

  describe("readBundleCapUsage N+1 elimination", () => {
    it("skips per-purchase reservation lookups for sessions already loaded in current-month reservations and batches legacy lookups", async () => {
      const now = Date.UTC(2026, 11, 15, 12, 0, 0);
      const firstBundleId = EXTRA_USAGE_BUNDLES[0]!.id;
      const checkoutLookups: string[] = [];
      let inFlight = 0;
      let maxCheckoutInFlight = 0;

      const ctx = {
        db: {
          query: jest.fn((table: string) => ({
            withIndex: (index: string, build: (q: any) => unknown) => {
              const eq: Record<string, unknown> = {};
              const q: any = {
                eq: (f: string, v: unknown) => {
                  eq[f] = v;
                  return q;
                },
                gte: () => q,
                lt: () => q,
              };
              build(q);

              if (
                table === "extra_usage_bundle_reservations" &&
                index === "by_user_period_status_bundle"
              ) {
                return {
                  take: async () => {
                    if (eq.status === "consumed") {
                      return [
                        {
                          _id: "res-1",
                          bundle_id: firstBundleId,
                          credit_dollars: 50,
                          stripe_checkout_session_id: "cs_known_1",
                          stripe_customer_id: "cus_1",
                          created_at: now - 1000,
                        },
                        {
                          _id: "res-2",
                          bundle_id: firstBundleId,
                          credit_dollars: 50,
                          stripe_checkout_session_id: "cs_known_2",
                          stripe_customer_id: "cus_1",
                          created_at: now - 500,
                        },
                      ];
                    }
                    return [];
                  },
                };
              }

              if (
                table === "extra_usage_purchases" &&
                index === "by_user_bundle_created_at"
              ) {
                return {
                  take: async () => {
                    if (eq.bundle_id === firstBundleId) {
                      return [
                        {
                          stripe_checkout_session_id: "cs_known_1",
                          amount_dollars: 50,
                          status: "credited",
                        },
                        {
                          stripe_checkout_session_id: "cs_known_2",
                          amount_dollars: 50,
                          status: "credited",
                        },
                        {
                          stripe_checkout_session_id: "cs_legacy_1",
                          amount_dollars: 25,
                          status: "credited",
                        },
                        {
                          stripe_checkout_session_id: "cs_legacy_2",
                          amount_dollars: 10,
                          status: "created",
                        },
                      ];
                    }
                    return [];
                  },
                };
              }

              if (
                table === "extra_usage_bundle_reservations" &&
                index === "by_stripe_checkout_session_id"
              ) {
                const sessionId = String(eq.stripe_checkout_session_id);
                checkoutLookups.push(sessionId);
                return {
                  first: async () => {
                    inFlight++;
                    maxCheckoutInFlight = Math.max(
                      maxCheckoutInFlight,
                      inFlight,
                    );
                    await new Promise((resolve) => setTimeout(resolve, 10));
                    inFlight--;
                    return null;
                  },
                };
              }

              return { take: async () => [], first: async () => null };
            },
          })),
        },
      } as any;

      const usage = await readBundleCapUsage(ctx, "user-1", now);

      expect(usage.complete).toBe(true);
      if (usage.complete) {
        // 50 + 50 from consumed reservations + 25 legacy credited = 125 used; 10 pending.
        expect(usage.usedDollars).toBe(125);
        expect(usage.pendingDollars).toBe(10);
      }
      // Only the 2 unmatched legacy sessions were queried (0 lookups for cs_known_1 / cs_known_2),
      // and both legacy lookups ran concurrently.
      expect(checkoutLookups.sort()).toEqual(["cs_legacy_1", "cs_legacy_2"]);
      expect(maxCheckoutInFlight).toBe(2);
    });
  });
});
