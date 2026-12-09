import "server-only";

import { stripe } from "@/app/api/stripe";
import {
  PRO_MONTHLY_PRICE_LOOKUP_KEY,
  isCurrentProMonthlyPrice,
  proMonthlyPricePresentation,
  type ProMonthlyPricePresentation,
} from "@/lib/pricing/pro-monthly";

const PRO_MONTHLY_PRICE_CACHE_TTL_MS = 10 * 60 * 1000;

let cachedPrice: {
  value: ProMonthlyPricePresentation;
  expiresAt: number;
} | null = null;
let inFlightLookup: Promise<ProMonthlyPricePresentation | null> | null = null;

/**
 * Returns the verified Pro monthly Stripe price presentation using a 10-minute
 * in-memory cache. Invalid prices and lookup errors are never cached so
 * fail-closed 503 responses recover immediately once Stripe is ready.
 */
export async function getCachedProMonthlyPrice(
  now = Date.now(),
): Promise<ProMonthlyPricePresentation | null> {
  if (cachedPrice && now < cachedPrice.expiresAt) {
    return cachedPrice.value;
  }

  if (inFlightLookup) {
    return inFlightLookup;
  }

  const lookup = (async () => {
    const prices = await stripe.prices.list({
      active: true,
      lookup_keys: [PRO_MONTHLY_PRICE_LOOKUP_KEY],
    });
    const price = prices.data.find(
      (candidate) => candidate.lookup_key === PRO_MONTHLY_PRICE_LOOKUP_KEY,
    );

    if (!price || !isCurrentProMonthlyPrice(price)) {
      return null;
    }

    const presentation = proMonthlyPricePresentation(price);
    cachedPrice = {
      value: presentation,
      expiresAt: Date.now() + PRO_MONTHLY_PRICE_CACHE_TTL_MS,
    };
    return presentation;
  })().finally(() => {
    if (inFlightLookup === lookup) {
      inFlightLookup = null;
    }
  });

  inFlightLookup = lookup;
  return lookup;
}

export function clearProMonthlyPriceCache(): void {
  cachedPrice = null;
  inFlightLookup = null;
}
