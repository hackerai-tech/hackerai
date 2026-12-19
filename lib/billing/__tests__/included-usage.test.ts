import {
  HACKERAI_PRO_20_MONTHLY_PRICE_ID,
  HACKERAI_PRO_29_MONTHLY_PRICE_ID,
  PENTESTGPT_PRO_20_MONTHLY_PRICE_ID,
  PRO_20_MONTHLY_INCLUDED_USAGE_POINTS,
  PRO_29_MONTHLY_INCLUDED_USAGE_POINTS,
  includedUsagePointsForStripePrice,
  pentestgptMigrationPriceOverride,
} from "@/lib/billing/included-usage";
import { GRANDFATHERED_PRO_MONTHLY_PRICE_ID } from "@/lib/pricing/pro-monthly";
import { GRANDFATHERED_PRO_YEARLY_PRICE_ID } from "@/lib/pricing/pro-yearly";

describe("price-specific included usage", () => {
  it.each([
    HACKERAI_PRO_20_MONTHLY_PRICE_ID,
    PENTESTGPT_PRO_20_MONTHLY_PRICE_ID,
  ])("maps %s to the grandfathered $20 allowance", (priceId) => {
    expect(includedUsagePointsForStripePrice(priceId)).toBe(
      PRO_20_MONTHLY_INCLUDED_USAGE_POINTS,
    );
  });

  it("maps the live $29/month Pro price ID to $29 (290,000 points)", () => {
    expect(
      includedUsagePointsForStripePrice(HACKERAI_PRO_29_MONTHLY_PRICE_ID),
    ).toBe(PRO_29_MONTHLY_INCLUDED_USAGE_POINTS);
    expect(
      includedUsagePointsForStripePrice({
        id: HACKERAI_PRO_29_MONTHLY_PRICE_ID,
      }),
    ).toBe(PRO_29_MONTHLY_INCLUDED_USAGE_POINTS);
  });

  it("maps a verified $29/month USD Pro Price object (including test/Preview prices) to $29", () => {
    expect(
      includedUsagePointsForStripePrice({
        id: "price_test_pro_29_monthly",
        lookup_key: "pro-monthly-plan",
        currency: "usd",
        unit_amount: 2900,
        type: "recurring",
        recurring: {
          interval: "month",
          interval_count: 1,
          usage_type: "licensed",
        } as never,
      }),
    ).toBe(PRO_29_MONTHLY_INCLUDED_USAGE_POINTS);

    expect(
      includedUsagePointsForStripePrice({
        id: "price_test_pro_29_exp",
        lookup_key: "pro-monthly-plan-29-experiment",
        currency: "USD",
        unit_amount: 2900,
        type: "recurring",
        recurring: {
          interval: "month",
          interval_count: 1,
          usage_type: "licensed",
        } as never,
      }),
    ).toBe(PRO_29_MONTHLY_INCLUDED_USAGE_POINTS);
  });

  it.each([
    ["grandfathered $25 monthly ID", GRANDFATHERED_PRO_MONTHLY_PRICE_ID],
    ["grandfathered $252 yearly ID", GRANDFATHERED_PRO_YEARLY_PRICE_ID],
    [
      "grandfathered $25 monthly Price object",
      {
        id: GRANDFATHERED_PRO_MONTHLY_PRICE_ID,
        lookup_key: "pro-monthly-plan",
        currency: "usd",
        unit_amount: 2500,
        type: "recurring" as const,
        recurring: { interval: "month", interval_count: 1 } as never,
      },
    ],
    [
      "current $288/yr ($24/mo) annual Pro Price object",
      {
        id: "price_1UNkGkFAn4ulhcn1f5MAsSQJ",
        lookup_key: "pro-yearly-plan",
        currency: "usd",
        unit_amount: 28800,
        type: "recurring" as const,
        recurring: { interval: "year", interval_count: 1 } as never,
      },
    ],
    [
      "legacy $204/yr annual Pro Price object",
      {
        id: "price_1SAb7RFAn4ulhcn12EpqLF2P",
        lookup_key: "pro-yearly-plan",
        currency: "usd",
        unit_amount: 20400,
        type: "recurring" as const,
        recurring: { interval: "year", interval_count: 1 } as never,
      },
    ],
    [
      "non-USD $29 monthly Pro Price",
      {
        id: "price_eur_29",
        lookup_key: "pro-monthly-plan",
        currency: "eur",
        unit_amount: 2900,
        type: "recurring" as const,
        recurring: { interval: "month", interval_count: 1 } as never,
      },
    ],
    [
      "multi-month $29 Pro Price",
      {
        id: "price_3mo_29",
        lookup_key: "pro-monthly-plan",
        currency: "usd",
        unit_amount: 2900,
        type: "recurring" as const,
        recurring: { interval: "month", interval_count: 3 } as never,
      },
    ],
    [
      "metered $29 Pro Price",
      {
        id: "price_metered_29",
        lookup_key: "pro-monthly-plan",
        currency: "usd",
        unit_amount: 2900,
        type: "recurring" as const,
        recurring: {
          interval: "month",
          interval_count: 1,
          usage_type: "metered",
        } as never,
      },
    ],
    [
      "one-time $29 Price",
      {
        id: "price_onetime_29",
        lookup_key: "pro-monthly-plan",
        currency: "usd",
        unit_amount: 2900,
        type: "one_time" as const,
        recurring: null,
      },
    ],
    [
      "Pro+ Price at $29",
      {
        id: "price_pro_plus_29",
        lookup_key: "pro-plus-monthly-plan",
        currency: "usd",
        unit_amount: 2900,
        type: "recurring" as const,
        recurring: { interval: "month", interval_count: 1 } as never,
      },
    ],
    ["unknown price ID", "price_pro_25"],
    ["null", null],
  ])("falls back to the $25 tier default for %s", (_label, price) => {
    expect(includedUsagePointsForStripePrice(price)).toBeUndefined();
  });

  it("preserves the $20 price when a matching PentestGPT user migrates", () => {
    expect(
      pentestgptMigrationPriceOverride(PENTESTGPT_PRO_20_MONTHLY_PRICE_ID),
    ).toBe(HACKERAI_PRO_20_MONTHLY_PRICE_ID);
    expect(
      pentestgptMigrationPriceOverride("price_legacy_other"),
    ).toBeUndefined();
  });
});
