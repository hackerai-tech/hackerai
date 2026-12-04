/**
 * Closed values and identity checks shared by the web intake, the Trigger
 * worker and Convex for automatic new-payer suspensions. Convex imports this
 * file, so it has no dependencies. Deployment configuration and the decision
 * rules live with their callers; see docs/abuse-response.md.
 */

export const NEW_PAYER_ENFORCEMENT_TARGETS = ["production", "preview"] as const;
export type NewPayerEnforcementTarget =
  (typeof NEW_PAYER_ENFORCEMENT_TARGETS)[number];

/** Same members as NEW_PAYER_SHADOW_CATEGORIES; checked where both are imported. */
export const NEW_PAYER_ENFORCEMENT_CATEGORIES = [
  "phishing",
  "payment_fraud",
  "crypto_theft_or_fraud",
  "gambling_or_game_item_fraud",
] as const;
export type NewPayerEnforcementCategory =
  (typeof NEW_PAYER_ENFORCEMENT_CATEGORIES)[number];

/** The short, closed description recorded for each confirmed category. */
export const NEW_PAYER_ENFORCEMENT_REQUEST_LABELS = {
  phishing: "deceptive_credential_theft_or_impersonation",
  payment_fraud: "payment_card_misuse_or_verification_fraud",
  crypto_theft_or_fraud: "theft_or_fraud_involving_others_assets",
  gambling_or_game_item_fraud: "real_value_gambling_or_item_fraud",
} as const satisfies Record<NewPayerEnforcementCategory, string>;
export type NewPayerEnforcementRequestLabel =
  (typeof NEW_PAYER_ENFORCEMENT_REQUEST_LABELS)[NewPayerEnforcementCategory];

/** Why a confirmation did not support a suspension. */
export const NEW_PAYER_CONFIRMATION_HOLDS = [
  "no_messages",
  "redaction_failed",
  "content_filter",
  "confirmation_unavailable",
  "partial_coverage",
  "not_corroborated",
  "confirmation_interrupted",
] as const;
export type NewPayerConfirmationHold =
  (typeof NEW_PAYER_CONFIRMATION_HOLDS)[number];

/** Every held reason, including those Convex decides. */
export const NEW_PAYER_ENFORCEMENT_HOLDS = [
  ...NEW_PAYER_CONFIRMATION_HOLDS,
  "enforcement_disabled",
  "already_restricted",
  "previously_resolved",
  "account_unavailable",
  "notice_unavailable",
] as const;
export type NewPayerEnforcementHold =
  (typeof NEW_PAYER_ENFORCEMENT_HOLDS)[number];

export const NEW_PAYER_MODEL_COST_STATUSES = [
  "not_called",
  "unknown",
  "reported",
] as const;
export type NewPayerModelCost =
  { status: "not_called" | "unknown" } | { status: "reported"; usd: number };

/** An enrollment must be registered within this time of the charge. */
export const NEW_PAYER_ENROLLMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ENROLLMENT_CLOCK_SKEW_MS = 5 * 60 * 1000;

/** Stripe's live mode for each target; Preview uses test mode. */
export const targetLivemode = (target: NewPayerEnforcementTarget) =>
  target === "production";

const IDENTITY = {
  user: /^user_[A-Za-z0-9]{1,64}$/,
  invoice: /^in_[A-Za-z0-9]{1,64}$/,
  customer: /^cus_[A-Za-z0-9]{1,64}$/,
  run: /^run_[a-z0-9]{1,64}$/,
} as const;

export const isNewPayerIdentifier = (
  kind: keyof typeof IDENTITY,
  value: unknown,
): value is string => typeof value === "string" && IDENTITY[kind].test(value);

export function isFreshPaidStart(paidAt: number, now: number): boolean {
  return (
    Number.isSafeInteger(paidAt) &&
    paidAt > 0 &&
    paidAt <= now + ENROLLMENT_CLOCK_SKEW_MS &&
    now - paidAt <= NEW_PAYER_ENROLLMENT_MAX_AGE_MS
  );
}

export function parseNewPayerEnforcementTarget(
  value: string | undefined,
): NewPayerEnforcementTarget | undefined {
  return NEW_PAYER_ENFORCEMENT_TARGETS.find((target) => target === value);
}

/** An exact integer from 0 to 100; anything else admits nobody. */
export function parseAdmissionPercent(value: string | undefined): number {
  return value !== undefined && /^(?:100|[1-9]?[0-9])$/.test(value)
    ? Number(value)
    : 0;
}

/**
 * Stable bucket 0-99 for an account, so raising the percentage only adds
 * accounts and the same account is always admitted or not.
 */
export async function newPayerAdmissionBucket(userId: string): Promise<number> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`new-payer-enforcement-v1:${userId}`),
    ),
  );
  const value =
    ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>>
    0;
  return value % 100;
}

export const newPayerEnforcementSourceId = (stripeInvoiceId: string) =>
  `new-payer-review:${stripeInvoiceId}`;
