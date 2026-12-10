/**
 * In-app acceptance of the Terms of Service and Privacy Policy.
 *
 * To publish a material Terms change, update this file in the same PR as the
 * Terms page: set `CURRENT_TERMS_VERSION` and `TERMS_UPDATE` to the new
 * effective date and summary. Every account that accepted an older version is
 * asked once to agree to the new one. Wording-only edits keep the version so
 * nobody is prompted.
 */

/** The Terms page date of the text users accept. */
export const CURRENT_TERMS_VERSION = "2026-11-10";

/** Shown on the "We've updated our Terms" screen after a version bump. */
export const TERMS_UPDATE: {
  effectiveDate: string;
  changes: readonly string[];
} = {
  effectiveDate: CURRENT_TERMS_VERSION,
  changes: [],
};

/**
 * Accounts created at or after this time accept in the app before first use.
 * Older accounts agreed through the sign-up notice only.
 */
export const TERMS_GATE_NEW_ACCOUNTS_SINCE = Date.parse(
  "2026-12-09T00:00:00.000Z",
);

/**
 * Also ask accounts that predate the gate and have never accepted in the app.
 * Turn on with the next material Terms update.
 */
export const PROMPT_ACCOUNTS_WITHOUT_ACCEPTANCE = false;

/** Server-side kill switch; the gate stays off if it cannot be evaluated. */
export const TERMS_ACCEPTANCE_GATE_FLAG = "terms-acceptance-gate";

/** Dispatched on window when the API refuses a request for missing acceptance. */
export const TERMS_ACCEPTANCE_REQUIRED_EVENT =
  "hackerai:terms-acceptance-required";

export type TermsAcceptanceKind = "new_account" | "updated_terms";
export type TermsRequirement = "none" | TermsAcceptanceKind;
export type TermsAcceptanceSurface = "web" | "desktop";

const parseAccountCreatedAt = (accountCreatedAt: string | undefined) => {
  if (!accountCreatedAt) return undefined;
  const createdAt = Date.parse(accountCreatedAt);
  return Number.isFinite(createdAt) ? createdAt : undefined;
};

/**
 * Whether this account could owe acceptance, decided from its creation time
 * alone so most requests skip the acceptance read.
 */
export function accountMayRequireTerms(
  accountCreatedAt: string | undefined,
): boolean {
  if (PROMPT_ACCOUNTS_WITHOUT_ACCEPTANCE) return true;
  const createdAt = parseAccountCreatedAt(accountCreatedAt);
  return createdAt !== undefined && createdAt >= TERMS_GATE_NEW_ACCOUNTS_SINCE;
}

export function getTermsRequirement({
  accountCreatedAt,
  acceptedVersion,
}: {
  accountCreatedAt: string | undefined;
  acceptedVersion: string | undefined;
}): TermsRequirement {
  if (!accountMayRequireTerms(accountCreatedAt)) return "none";
  if (acceptedVersion === CURRENT_TERMS_VERSION) return "none";
  if (acceptedVersion !== undefined) return "updated_terms";
  const createdAt = parseAccountCreatedAt(accountCreatedAt);
  return createdAt !== undefined && createdAt >= TERMS_GATE_NEW_ACCOUNTS_SINCE
    ? "new_account"
    : "updated_terms";
}

export function isTermsAcceptanceRequiredMetadata(
  metadata: Record<string, unknown> | undefined,
): boolean {
  return metadata?.terms_acceptance_required === true;
}
