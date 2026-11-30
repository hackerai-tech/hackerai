import type Stripe from "stripe";
import { PRICING } from "@/lib/pricing/config";

export const PRO_PLUS_ENTRY_FLAG = "hac248_pro_plus_entry_plan";
export const PRO_PLUS_ENTRY_ASSIGNED_EVENT = "hac248_pro_plus_entry_assigned";
export const PRO_PLUS_ENTRY_EXPOSED_EVENT = "hac248_pro_plus_entry_exposed";
export const PRO_PLUS_MONTHLY_LOOKUP_KEY = "pro-plus-monthly-plan";
export const PRO_PLUS_YEARLY_LOOKUP_KEY = "pro-plus-yearly-plan";

export type ProPlusEntryVariant = "control" | "test";

export function isProPlusEntryVariant(
  value: unknown,
): value is ProPlusEntryVariant {
  return value === "control" || value === "test";
}

export function proPlusEntryProperties(variant: ProPlusEntryVariant) {
  return {
    pricing_experiment_key: PRO_PLUS_ENTRY_FLAG,
    pricing_experiment_variant: variant,
    [`$feature/${PRO_PLUS_ENTRY_FLAG}`]: variant,
  };
}

export function proPlusEntryMetadata(variant: ProPlusEntryVariant | undefined) {
  return variant
    ? {
        pricingExperimentKey: PRO_PLUS_ENTRY_FLAG,
        pricingExperimentVariant: variant,
      }
    : undefined;
}

export function proPlusEntryPropertiesFromMetadata(
  metadata: Stripe.Metadata | null | undefined,
) {
  return metadata?.pricingExperimentKey === PRO_PLUS_ENTRY_FLAG &&
    isProPlusEntryVariant(metadata.pricingExperimentVariant)
    ? proPlusEntryProperties(metadata.pricingExperimentVariant)
    : undefined;
}

export function isCurrentProPlusPrice(
  price: Stripe.Price,
  interval: "month" | "year",
) {
  const monthly = interval === "month";
  return (
    price.active &&
    price.lookup_key ===
      (monthly ? PRO_PLUS_MONTHLY_LOOKUP_KEY : PRO_PLUS_YEARLY_LOOKUP_KEY) &&
    price.currency === "usd" &&
    price.unit_amount ===
      (monthly
        ? PRICING["pro-plus"].monthly
        : PRICING["pro-plus"].yearly * 12) *
        100 &&
    price.billing_scheme === "per_unit" &&
    price.type === "recurring" &&
    price.recurring?.interval === interval &&
    price.recurring.interval_count === 1 &&
    price.recurring.usage_type === "licensed"
  );
}
