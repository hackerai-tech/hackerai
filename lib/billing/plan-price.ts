import { PRICING } from "../pricing/config";

/** Included usage tracks the monthly price, so the shares match. */
export const PRO_PLUS_SHARE_OF_ULTRA_USAGE_PERCENT = Math.round(
  (PRICING["pro-plus"].monthly / PRICING.ultra.monthly) * 100,
);

/** "$60", or "$59.50" when there are cents. */
export function formatPlanPrice(
  amount: number,
  currency: string,
  locale?: string,
): string {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: currency.toUpperCase(),
    ...(Number.isInteger(amount) && {
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }),
  }).format(amount);
}
