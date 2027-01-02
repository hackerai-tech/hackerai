import { describe, expect, it, jest } from "@jest/globals";
import type Stripe from "stripe";

jest.mock("@/app/api/stripe", () => ({ stripe: {} }));

import {
  subscriptionPlanFromPrice,
  subscriptionTierFromPrice,
  toCurrentSubscriptionContext,
} from "../current-subscription";
import { HACKERAI_PRO_20_MONTHLY_PRICE_ID } from "@/lib/billing/included-usage";
import { GRANDFATHERED_PRO_MONTHLY_PRICE_ID } from "@/lib/pricing/pro-monthly";
import { GRANDFATHERED_PRO_YEARLY_PRICE_ID } from "@/lib/pricing/pro-yearly";

describe("grandfathered Pro monthly Price", () => {
  const basePrice = {
    lookup_key: null,
    currency: "usd",
    recurring: { interval: "month", interval_count: 1 },
  };

  it.each([
    { dollars: 20, id: HACKERAI_PRO_20_MONTHLY_PRICE_ID },
    { dollars: 25, id: GRANDFATHERED_PRO_MONTHLY_PRICE_ID },
  ])(
    "keeps existing $$dollars subscribers on Pro without a lookup key",
    ({ dollars, id }) => {
      const price = {
        ...basePrice,
        id,
        unit_amount: dollars * 100,
      } as Stripe.Price;
      expect(subscriptionPlanFromPrice(price)).toBe("pro-monthly-plan");
      expect(subscriptionTierFromPrice(price)).toBe("pro");
      const context = toCurrentSubscriptionContext({
        id: "sub_old",
        status: "active",
        cancel_at_period_end: false,
        metadata: {},
        items: { data: [{ id: "si_old", price, quantity: 1 }] },
      } as Stripe.Subscription);
      expect(context).toMatchObject({
        plan: "pro-monthly-plan",
        tier: "pro",
        priceId: id,
        unitAmountDollars: dollars,
      });
    },
  );

  it("does not classify an unrelated Price without a lookup key", () => {
    expect(
      subscriptionTierFromPrice({
        ...basePrice,
        id: "price_other",
      } as Stripe.Price),
    ).toBeUndefined();
  });
});

it("preserves the existing $252 annual plan after its lookup key is transferred", () => {
  const price = {
    id: GRANDFATHERED_PRO_YEARLY_PRICE_ID,
    lookup_key: null,
    unit_amount: 25200,
    currency: "usd",
    recurring: { interval: "year", interval_count: 1 },
  } as Stripe.Price;
  expect(subscriptionPlanFromPrice(price)).toBe("pro-yearly-plan");
  expect(subscriptionTierFromPrice(price)).toBe("pro");
  expect(
    toCurrentSubscriptionContext({
      id: "sub_existing_yearly",
      status: "active",
      cancel_at_period_end: false,
      metadata: {},
      items: { data: [{ id: "si_existing", price, quantity: 1 }] },
    } as Stripe.Subscription),
  ).toMatchObject({
    plan: "pro-yearly-plan",
    tier: "pro",
    unitAmountDollars: 252,
    billingInterval: "year",
    priceId: GRANDFATHERED_PRO_YEARLY_PRICE_ID,
  });
});
