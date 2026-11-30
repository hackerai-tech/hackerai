import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { stripe } from "@/app/api/stripe";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import {
  PRO_PLUS_MONTHLY_LOOKUP_KEY,
  isCurrentProPlusPrice,
} from "@/lib/experiments/pro-plus-entry";
import { resolveProPlusEntryVariant } from "@/lib/experiments/pro-plus-entry.server";
import { PRICING } from "@/lib/pricing/config";
import {
  PRO_MONTHLY_PRICE_LOOKUP_KEY,
  isCurrentProMonthlyPrice,
  proMonthlyPricePresentation,
} from "@/lib/pricing/pro-monthly";

export const dynamic = "force-dynamic";

// Keep the established pricing endpoint for the existing UI callers.
export async function GET(req: NextRequest) {
  const user = await getUserIDAndPro(req);

  try {
    const variant = await resolveProPlusEntryVariant(req, user);
    const lookupKey =
      variant === "test"
        ? PRO_PLUS_MONTHLY_LOOKUP_KEY
        : PRO_MONTHLY_PRICE_LOOKUP_KEY;
    const prices = await stripe.prices.list({
      active: true,
      lookup_keys: [lookupKey],
    });
    const price = prices.data.find(
      (candidate) => candidate.lookup_key === lookupKey,
    );

    if (
      !price ||
      !(variant === "test"
        ? isCurrentProPlusPrice(price, "month")
        : isCurrentProMonthlyPrice(price))
    ) {
      return NextResponse.json(
        { error: "Pro monthly price is unavailable" },
        {
          status: 503,
          headers: { "Cache-Control": "private, no-store, max-age=0" },
        },
      );
    }

    return NextResponse.json(
      {
        ...proMonthlyPricePresentation(price),
        priceLookupKey: lookupKey,
        displayedAmountDollars:
          variant === "test"
            ? PRICING["pro-plus"].monthly
            : PRICING.pro.monthly,
        ...(variant && { variant }),
      },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch {
    return NextResponse.json(
      { error: "Pro monthly price is unavailable" },
      {
        status: 503,
        headers: { "Cache-Control": "private, no-store, max-age=0" },
      },
    );
  }
}
