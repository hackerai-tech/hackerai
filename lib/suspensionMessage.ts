/**
 * Build a user-facing suspension message from an account suspension category
 * or Stripe customer `blocked_reason` metadata.
 *
 * The raw reason categories come from app/api/fraud/webhook/route.ts:
 *   - early_fraud_warning:<fraud_type>
 *   - dispute_fraudulent:<dispute_id>
 *   - dispute_billing_hold:<dispute_id>
 *   - support_confirmed_fraud:support_case:<case_id>
 *   - security_abuse:<case_id>
 *
 * Specific fraud signals are intentionally not exposed to avoid tipping
 * off bad actors about how detection works.
 */
export function getSuspensionMessage(blockedReason?: string | null): string {
  const reasonLabel = mapBlockedReasonToLabel(blockedReason);
  return `Your account has been suspended due to ${reasonLabel}. Please contact support via chat at https://help.hackerai.co/ if you believe this is a mistake.`;
}

export function mapBlockedReasonToLabel(blockedReason?: string | null): string {
  if (!blockedReason) return "suspicious activity";

  const category = blockedReason.split(":")[0];

  switch (category) {
    case "early_fraud_warning":
      return "a fraud warning from your card issuer";
    case "dispute_fraudulent":
      return "a fraudulent payment dispute (chargeback)";
    case "dispute_billing_hold":
      return "a payment dispute under review";
    case "security_abuse":
      return "security misuse that violates our acceptable use policy";
    case "support_confirmed_fraud":
      return "confirmed fraudulent payment activity";
    default:
      return "suspicious activity";
  }
}
