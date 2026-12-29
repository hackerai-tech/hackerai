/**
 * In-app acceptance of the Terms of Service and Privacy Policy.
 *
 * A Terms release edits the Terms page and `TERMS_RELEASE` in the same PR.
 * Any version after the introductory one asks every account for a receipt of
 * that exact version. See docs/terms-releases.md.
 */

/** The version that introduced in-app acceptance for new accounts. */
export const INTRODUCTORY_TERMS_VERSION = "2026-11-10";

type IsoDate = `${number}-${number}-${number}`;

/**
 * `version` is the Terms effective date (UTC) and the public page date.
 * A later release needs a nonempty approved summary for the update screen.
 */
export type TermsRelease =
  | { version: typeof INTRODUCTORY_TERMS_VERSION; summary: readonly [] }
  | { version: IsoDate; summary: readonly [string, ...string[]] };

export const TERMS_RELEASE: TermsRelease = {
  version: INTRODUCTORY_TERMS_VERSION,
  summary: [],
};

/** The Terms page date of the text users accept. */
export const CURRENT_TERMS_VERSION: string = TERMS_RELEASE.version;

/** Shown on the "We've updated our Terms" screen. */
export const TERMS_UPDATE: {
  effectiveDate: string;
  changes: readonly string[];
} = {
  effectiveDate: TERMS_RELEASE.version,
  changes: TERMS_RELEASE.summary,
};

/**
 * For the introductory version, accounts created at or after this time accept
 * in the app before first use. Older accounts agreed through the sign-up notice.
 */
export const TERMS_GATE_NEW_ACCOUNTS_SINCE = Date.parse(
  "2026-12-09T00:00:00.000Z",
);

/**
 * Kill switch for the introductory version only. A later release requires a
 * receipt from every account whatever the flag says.
 */
export const TERMS_ACCEPTANCE_GATE_FLAG = "terms-acceptance-gate";

/** Dispatched on window when the API refuses a request for missing acceptance. */
export const TERMS_ACCEPTANCE_REQUIRED_EVENT =
  "hackerai:terms-acceptance-required";

export type TermsAcceptanceKind = "new_account" | "updated_terms";
export type TermsRequirement = "none" | TermsAcceptanceKind;
export type TermsAcceptanceSurface = "web" | "desktop";

/** Whether every account needs a receipt for this exact version. */
export const termsReleaseRequiresEveryAccount = (
  release: TermsRelease = TERMS_RELEASE,
) => release.version !== INTRODUCTORY_TERMS_VERSION;

const newAccountsSince = (release: TermsRelease) =>
  release.version === INTRODUCTORY_TERMS_VERSION
    ? TERMS_GATE_NEW_ACCOUNTS_SINCE
    : Date.parse(`${release.version}T00:00:00.000Z`);

/** A missing or malformed creation time never counts as a new account. */
const isNewAccount = (
  accountCreatedAt: string | undefined,
  release: TermsRelease,
) => {
  const createdAt = accountCreatedAt ? Date.parse(accountCreatedAt) : NaN;
  return Number.isFinite(createdAt) && createdAt >= newAccountsSince(release);
};

/**
 * Whether this account could owe acceptance, decided without reading its
 * receipts so most requests skip the read while the introductory version is
 * current.
 */
export function accountMayRequireTerms(
  accountCreatedAt: string | undefined,
  release: TermsRelease = TERMS_RELEASE,
): boolean {
  return (
    termsReleaseRequiresEveryAccount(release) ||
    isNewAccount(accountCreatedAt, release)
  );
}

/**
 * A new account without any receipt confirms both statements. Everyone else
 * who owes acceptance gets the one-click update.
 */
export function getTermsRequirement({
  accountCreatedAt,
  acceptedCurrent,
  hasAnyReceipt,
  release = TERMS_RELEASE,
}: {
  accountCreatedAt: string | undefined;
  /** A receipt exists for exactly `release.version`. */
  acceptedCurrent: boolean;
  /** A receipt exists for any version. */
  hasAnyReceipt: boolean;
  release?: TermsRelease;
}): TermsRequirement {
  if (acceptedCurrent || !accountMayRequireTerms(accountCreatedAt, release))
    return "none";
  return !hasAnyReceipt && isNewAccount(accountCreatedAt, release)
    ? "new_account"
    : "updated_terms";
}

export function isTermsAcceptanceRequiredMetadata(
  metadata: Record<string, unknown> | undefined,
): boolean {
  return metadata?.terms_acceptance_required === true;
}
