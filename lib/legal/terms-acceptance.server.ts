import "server-only";

import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { ChatSDKError } from "@/lib/errors";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import {
  TERMS_ACCEPTANCE_GATE_FLAG,
  TERMS_RELEASE,
  accountMayRequireTerms,
  getTermsRequirement,
  termsReleaseRequiresEveryAccount,
  type TermsAcceptanceKind,
  type TermsAcceptanceSurface,
  type TermsRequirement,
} from "./terms-acceptance";

type AccountIdentity = {
  userId: string;
  accountCreatedAt: string | undefined;
  signal?: AbortSignal;
};

export type TermsAcceptanceStatus = {
  requirement: TermsRequirement;
  /** A stored receipt exists for exactly the current version. */
  accepted: boolean;
};

/** The account's status from its receipts, before the kill switch. */
export async function getTermsAcceptanceStatus({
  userId,
  accountCreatedAt,
  signal,
}: AccountIdentity): Promise<TermsAcceptanceStatus> {
  const release = TERMS_RELEASE;
  if (!accountMayRequireTerms(accountCreatedAt, release))
    return { requirement: "none", accepted: false };
  signal?.throwIfAborted();
  const { acceptedAt, hasAnyReceipt } = await getConvexClient(signal).query(
    api.termsAcceptances.getStatusForUser,
    {
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
      userId,
      termsVersion: release.version,
    },
  );
  const accepted = acceptedAt !== null;
  return {
    requirement: getTermsRequirement({
      accountCreatedAt,
      acceptedCurrent: accepted,
      hasAnyReceipt,
      release,
    }),
    accepted,
  };
}

/**
 * The status that controls prompting and request admission. The kill switch
 * applies only to the introductory version and leaves it open when PostHog
 * cannot decide. A later release never consults it.
 */
export async function getEnforcedTermsStatus(
  identity: AccountIdentity,
): Promise<TermsAcceptanceStatus> {
  const status = await getTermsAcceptanceStatus(identity);
  if (
    status.requirement === "none" ||
    termsReleaseRequiresEveryAccount(TERMS_RELEASE)
  )
    return status;
  const gateEnabled = await getPostHogBooleanFlagDecisionForUser(
    TERMS_ACCEPTANCE_GATE_FLAG,
    identity.userId,
    undefined,
    { sendFeatureFlagEvents: false },
  );
  return gateEnabled === true ? status : { ...status, requirement: "none" };
}

/** Refuse Ask and Agent work until the account has accepted the current Terms. */
export async function assertTermsAccepted(
  identity: AccountIdentity,
): Promise<void> {
  if ((await getEnforcedTermsStatus(identity)).requirement === "none") return;
  throw new ChatSDKError(
    "forbidden:chat",
    "Accept the Terms of Service to continue.",
    { terms_acceptance_required: true },
  );
}

export async function recordTermsAcceptance({
  userId,
  kind,
  authorizedTestingConfirmed,
  surface,
}: {
  userId: string;
  kind: TermsAcceptanceKind;
  authorizedTestingConfirmed: boolean;
  surface: TermsAcceptanceSurface;
}) {
  return await getConvexClient().mutation(api.termsAcceptances.recordForUser, {
    serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
    userId,
    termsVersion: TERMS_RELEASE.version,
    kind,
    authorizedTestingConfirmed,
    surface,
  });
}
