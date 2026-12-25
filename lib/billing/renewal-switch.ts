import type { BillingRecoverySurface } from "@/lib/billing/api-types";
import type { ParsedCancellationReasonInput } from "@/lib/billing/cancellation-reason-input";

/**
 * Pro+ offer on a failed Ultra renewal, outside the cancel dialog. Gates
 * showing the offer, accepting it, and the reminder email.
 */
export { RENEWAL_SWITCH_FLAG_KEY } from "@/lib/billing/renewal-switch-flag";

const RENEWAL_SWITCH_SURFACES: ReadonlySet<BillingRecoverySurface> = new Set([
  "account_settings",
  "blocked_chat",
  "chat_notice",
  "pricing_dialog",
]);

export function isRenewalSwitchSurface(
  value: unknown,
): value is BillingRecoverySurface {
  return RENEWAL_SWITCH_SURFACES.has(value as BillingRecoverySurface);
}

/**
 * The notice has no survey, so the cancellation record names what happened
 * instead of inventing customer feedback.
 */
export const RENEWAL_SWITCH_CANCELLATION_REASON: ParsedCancellationReasonInput =
  {
    reasonCategory: "other",
    reasonSubcategory: "billing_or_renewal",
    reasonDetails:
      "[Automatic note] Switched to Pro+ from the failed Ultra renewal notice.",
  };
