import { afterEach, describe, expect, it, jest } from "@jest/globals";

import {
  cancelSubscription,
  getSubscriptionCancellationStatus,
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
});
