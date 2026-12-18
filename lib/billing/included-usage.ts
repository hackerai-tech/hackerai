import type Stripe from "stripe";
import { planLookupKeyToTier } from "@/lib/analytics/paid-funnel";
import { PRICING } from "@/lib/pricing/config";
import { GRANDFATHERED_PRO_MONTHLY_PRICE_ID } from "@/lib/pricing/pro-monthly";
import { GRANDFATHERED_PRO_YEARLY_PRICE_ID } from "@/lib/pricing/pro-yearly";

/** Current HackerAI Pro price retained by grandfathered $20/month customers. */
export const HACKERAI_PRO_20_MONTHLY_PRICE_ID =
  "price_1S7i1qFAn4ulhcn1kyxA8jp6";

/** Legacy PentestGPT Pro price used to identify $20/month migrations. */
export const PENTESTGPT_PRO_20_MONTHLY_PRICE_ID =
  "price_1OhIo2FAn4ulhcn1JyrRXnwe";

/** Current live HackerAI Pro $29/month Stripe Price. */
export const HACKERAI_PRO_29_MONTHLY_PRICE_ID =
  "price_1U96xFFAn4ulhcn1SpuD6OCN";

/** Included provider/tool usage for the grandfathered $20/month Pro variant. */
export const PRO_20_MONTHLY_INCLUDED_USAGE_POINTS = 200_000;

/** Included provider/tool usage for a $29/month Pro subscription. */
export const PRO_29_MONTHLY_INCLUDED_USAGE_POINTS = 290_000;

const PRO_20_MONTHLY_PRICE_IDS = new Set([
  HACKERAI_PRO_20_MONTHLY_PRICE_ID,
  PENTESTGPT_PRO_20_MONTHLY_PRICE_ID,
]);

const PRO_29_EXCLUDED_PRICE_IDS = new Set([
  HACKERAI_PRO_20_MONTHLY_PRICE_ID,
  PENTESTGPT_PRO_20_MONTHLY_PRICE_ID,
  GRANDFATHERED_PRO_MONTHLY_PRICE_ID,
  GRANDFATHERED_PRO_YEARLY_PRICE_ID,
]);

type StripePriceLike = Pick<
  Stripe.Price,
  "id" | "lookup_key" | "currency" | "unit_amount" | "type" | "recurring"
>;

function isPro29MonthlyStripePrice(price: StripePriceLike): boolean {
  if (price.id === HACKERAI_PRO_29_MONTHLY_PRICE_ID) return true;
  if (PRO_29_EXCLUDED_PRICE_IDS.has(price.id)) return false;
  return (
    planLookupKeyToTier(price.lookup_key ?? undefined) === "pro" &&
    price.currency?.toLowerCase() === "usd" &&
    price.unit_amount === PRICING.pro.monthly * 100 &&
    price.type === "recurring" &&
    price.recurring?.interval === "month" &&
    price.recurring?.interval_count === 1 &&
    price.recurring?.usage_type !== "metered"
  );
}

/**
 * Return a price-specific included-usage cap, or undefined for tier defaults.
 *
 * Only a verified $29/month USD Pro subscription receives $29 (290,000 points).
 * Grandfathered $25/month, $20/month, and annual Pro plans remain on $25 / $20.
 */
export function includedUsagePointsForStripePrice(
  priceOrId: Partial<StripePriceLike> | string | null | undefined,
): number | undefined {
  if (!priceOrId) return undefined;
  const priceId = typeof priceOrId === "string" ? priceOrId : priceOrId.id;
  if (priceId && PRO_20_MONTHLY_PRICE_IDS.has(priceId)) {
    return PRO_20_MONTHLY_INCLUDED_USAGE_POINTS;
  }
  if (priceId === HACKERAI_PRO_29_MONTHLY_PRICE_ID) {
    return PRO_29_MONTHLY_INCLUDED_USAGE_POINTS;
  }
  if (
    typeof priceOrId === "object" &&
    typeof priceOrId.id === "string" &&
    isPro29MonthlyStripePrice(priceOrId as StripePriceLike)
  ) {
    return PRO_29_MONTHLY_INCLUDED_USAGE_POINTS;
  }
  return undefined;
}

/** Keep grandfathered PentestGPT $20 customers on the HackerAI $20 price. */
export function pentestgptMigrationPriceOverride(
  legacyPriceId: string | null | undefined,
): string | undefined {
  return legacyPriceId === PENTESTGPT_PRO_20_MONTHLY_PRICE_ID
    ? HACKERAI_PRO_20_MONTHLY_PRICE_ID
    : undefined;
}
