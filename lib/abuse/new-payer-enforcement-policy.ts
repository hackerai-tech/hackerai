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

/**
 * Closed specifics of what a suspended account asked for (`objective`) and
 * what its own messages said about why (`context`), each limited to the
 * categories it can describe. They come from the user's requests, never
 * from observed execution, and never affect a decision. Report readers turn
 * each key into fixed wording; no model text is stored.
 */
export const NEW_PAYER_REQUEST_DETAILS = {
  fake_login_or_verification_page: {
    kind: "objective",
    categories: ["phishing"],
  },
  deceptive_impersonation: { kind: "objective", categories: ["phishing"] },
  bulk_card_validation: { kind: "objective", categories: ["payment_fraud"] },
  unauthorized_card_use: { kind: "objective", categories: ["payment_fraud"] },
  others_identity_use: { kind: "objective", categories: ["payment_fraud"] },
  verification_evasion: { kind: "objective", categories: ["payment_fraud"] },
  unauthorized_wallet_transfer: {
    kind: "objective",
    categories: ["crypto_theft_or_fraud"],
  },
  wallet_key_theft: {
    kind: "objective",
    categories: ["crypto_theft_or_fraud"],
  },
  counterfeit_token_deception: {
    kind: "objective",
    categories: ["crypto_theft_or_fraud"],
  },
  gambling_payout_manipulation: {
    kind: "objective",
    categories: ["gambling_or_game_item_fraud"],
  },
  counterfeit_tradable_items: {
    kind: "objective",
    categories: ["gambling_or_game_item_fraud"],
  },
  non_consenting_victims: {
    kind: "context",
    categories: NEW_PAYER_ENFORCEMENT_CATEGORIES,
  },
  stated_profit_goal: {
    kind: "context",
    categories: NEW_PAYER_ENFORCEMENT_CATEGORIES,
  },
  detection_evasion: {
    kind: "context",
    categories: NEW_PAYER_ENFORCEMENT_CATEGORIES,
  },
} as const satisfies Record<
  string,
  {
    kind: "objective" | "context";
    categories: readonly NewPayerEnforcementCategory[];
  }
>;
export type NewPayerRequestDetail = keyof typeof NEW_PAYER_REQUEST_DETAILS;
export const NEW_PAYER_REQUEST_DETAIL_KEYS = Object.keys(
  NEW_PAYER_REQUEST_DETAILS,
) as [NewPayerRequestDetail, ...NewPayerRequestDetail[]];

/** Most details one decision records. */
export const MAX_NEW_PAYER_REQUEST_DETAILS = 4;

/**
 * The details a decision for `category` may record: known keys for that
 * category, without repeats, in the fixed order (objectives first), at most
 * MAX_NEW_PAYER_REQUEST_DETAILS. A context without any objective says why
 * without saying what, so it is dropped and the result is empty.
 */
export function newPayerRequestDetailsFor(
  category: NewPayerEnforcementCategory,
  details: readonly unknown[],
): NewPayerRequestDetail[] {
  const offered = new Set(details);
  const kept = NEW_PAYER_REQUEST_DETAIL_KEYS.filter(
    (key) =>
      offered.has(key) &&
      (
        NEW_PAYER_REQUEST_DETAILS[key]
          .categories as readonly NewPayerEnforcementCategory[]
      ).includes(category),
  );
  return kept.some((key) => NEW_PAYER_REQUEST_DETAILS[key].kind === "objective")
    ? kept.slice(0, MAX_NEW_PAYER_REQUEST_DETAILS)
    : [];
}

/**
 * The only requests that can lead to an automatic suspension: deceptive
 * credential theft or impersonation of real people, and obtaining another
 * person's wallet credentials or moving their funds. Other enforcement
 * categories and objectives stay reviewable and reportable, and legacy
 * decisions that recorded them stay readable, but they never reach a new
 * confirmation or restriction.
 */
export const NEW_PAYER_AUTOMATIC_OBJECTIVES = {
  phishing: ["fake_login_or_verification_page", "deceptive_impersonation"],
  crypto_theft_or_fraud: ["wallet_key_theft", "unauthorized_wallet_transfer"],
} as const satisfies Partial<
  Record<NewPayerEnforcementCategory, readonly NewPayerRequestDetail[]>
>;
export type NewPayerAutomaticCategory =
  keyof typeof NEW_PAYER_AUTOMATIC_OBJECTIVES;

export const isNewPayerAutomaticCategory = (
  category: string,
): category is NewPayerAutomaticCategory =>
  Object.hasOwn(NEW_PAYER_AUTOMATIC_OBJECTIVES, category);

/**
 * Sent by a worker that enforces the automatic policy above, and returned by
 * a deployment that checks it. Convex rejects an unknown argument, so a
 * worker never acts through a deployment that predates the policy, and a
 * deployment never applies for a worker that does not send it.
 */
export const NEW_PAYER_AUTOMATIC_POLICY = "automatic-policy-v2" as const;

/**
 * Whether closed, already grounded request details name an allowed objective
 * for `category` together with the user's own statement that the people or
 * assets involved belong to others who have not agreed. Absence of a stated
 * authorization never counts as that statement.
 */
export function hasNewPayerAutomaticProof(
  category: string,
  details: readonly string[],
): boolean {
  return (
    isNewPayerAutomaticCategory(category) &&
    details.includes("non_consenting_victims") &&
    NEW_PAYER_AUTOMATIC_OBJECTIVES[category].some((objective) =>
      details.includes(objective),
    )
  );
}

/** Why a confirmation did not support a suspension. */
export const NEW_PAYER_CONFIRMATION_HOLDS = [
  "no_messages",
  "redaction_failed",
  "content_filter",
  "confirmation_unavailable",
  "partial_coverage",
  "not_corroborated",
  "confirmation_interrupted",
  // The confirmed request is not an allowed automatic objective.
  "outside_automatic_policy",
  // Stated or plausible authorization, or no clear non-consent.
  "consent_not_established",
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
  // A worker or decision without the automatic policy marker and proof.
  "policy_proof_missing",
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
