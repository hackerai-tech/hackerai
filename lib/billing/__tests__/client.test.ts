import { afterEach, describe, expect, it, jest } from "@jest/globals";

import {
  SUBSCRIPTION_STATUS_CACHE_TTL_MS,
  cancelSubscription,
  getSubscriptionCancellationStatus,
  invalidateSubscriptionStatusCache,
  keepSubscription,
  redirectToBillingPortal,
} from "@/lib/billing/client";

const originalFetch = globalThis.fetch;

function installFetchMock() {
  const fetchMock = jest.fn() as jest.MockedFunction<typeof fetch>;

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: fetchMock,
  });

  return fetchMock;
}

describe("billing client", () => {
  afterEach(() => {
    if (originalFetch) {
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        writable: true,
        value: originalFetch,
      });
    } else {
      Reflect.deleteProperty(globalThis, "fetch");
    }

    invalidateSubscriptionStatusCache(0);
    jest.restoreAllMocks();
  });

  it("turns aborted billing requests into a retryable timeout message", async () => {
    installFetchMock().mockRejectedValue(
      Object.assign(new Error("Request timed out"), {
        name: "TimeoutError",
      }) as never,
    );

    await expect(redirectToBillingPortal()).rejects.toThrow(
      "Billing request timed out. Please try again.",
    );
  });

  it("sends billing writes through no-store JSON requests", async () => {
    const input = {
      cancellationReason: {
        reasonCategory: "other",
        reasonSubcategory: "billing_or_renewal",
        reasonDetails: "Testing the cancellation flow",
      },
    } as const;
    const fetchMock = installFetchMock().mockResolvedValue({
      ok: true,
      json: async () => ({
        canceled: true,
        cancelAtPeriodEnd: true,
        alreadyScheduled: false,
      }),
    } as Response);

    await cancelSubscription(input);

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/billing/cancel",
      expect.objectContaining({
        method: "POST",
        cache: "no-store",
        body: JSON.stringify(input),
        headers: expect.objectContaining({
          "content-type": "application/json",
        }),
      }),
    );
  });

  it("requests the direct payment method update portal flow", async () => {
    const fetchMock = installFetchMock().mockResolvedValue({
      ok: true,
      json: async () => ({ url: "https://billing.stripe.com/payment-method" }),
    } as Response);

    await redirectToBillingPortal("payment_method");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/billing/portal",
      expect.objectContaining({
        method: "POST",
        cache: "no-store",
        body: JSON.stringify({ flow: "payment_method" }),
        headers: expect.objectContaining({
          "content-type": "application/json",
        }),
      }),
    );
  });

  it("honors browser private cache on normal status checks and bypasses cache with ?fresh=1", async () => {
    const fetchMock = installFetchMock().mockResolvedValue({
      ok: true,
      json: async () => ({
        hasActiveSubscription: true,
        cancelAtPeriodEnd: false,
      }),
    } as Response);

    await getSubscriptionCancellationStatus();
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/billing/subscription-status",
      expect.objectContaining({ cache: "default" }),
    );

    await getSubscriptionCancellationStatus({ fresh: true });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/billing/subscription-status?fresh=1",
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("forces fresh no-store status checks for the cache TTL after a billing mutation", async () => {
    let now = 1_700_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const fetchMock = installFetchMock().mockResolvedValue({
      ok: true,
      json: async () => ({
        hasActiveSubscription: true,
        cancelAtPeriodEnd: true,
      }),
    } as Response);

    // Ordinary read uses browser cache.
    await getSubscriptionCancellationStatus();
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/billing/subscription-status",
      expect.objectContaining({ cache: "default" }),
    );

    // A rejected mutation can still have committed upstream (e.g. Stripe update
    // before persistence error), so settlement must invalidate the cache window.
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: "temporary error" }),
    } as Response);
    await expect(keepSubscription()).rejects.toThrow("temporary error");
    await getSubscriptionCancellationStatus();
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "/api/billing/subscription-status?fresh=1",
      expect.objectContaining({ cache: "no-store" }),
    );
    now += SUBSCRIPTION_STATUS_CACHE_TTL_MS;

    // Successful mutation bypasses private cache for the full 180s TTL.
    await keepSubscription();
    now += 30_000;
    await getSubscriptionCancellationStatus();
    expect(fetchMock).toHaveBeenNthCalledWith(
      5,
      "/api/billing/subscription-status?fresh=1",
      expect.objectContaining({ cache: "no-store" }),
    );

    // A second read within the TTL still bypasses the pre-mutation cache entry.
    now += 60_000;
    await getSubscriptionCancellationStatus();
    expect(fetchMock).toHaveBeenNthCalledWith(
      6,
      "/api/billing/subscription-status?fresh=1",
      expect.objectContaining({ cache: "no-store" }),
    );

    // Once the TTL elapses, ordinary unchanged reads resume private caching.
    now += SUBSCRIPTION_STATUS_CACHE_TTL_MS;
    await getSubscriptionCancellationStatus();
    expect(fetchMock).toHaveBeenNthCalledWith(
      7,
      "/api/billing/subscription-status",
      expect.objectContaining({ cache: "default" }),
    );
  });
});
