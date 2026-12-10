import "server-only";

import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { ChatSDKError } from "@/lib/errors";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import {
  CURRENT_TERMS_VERSION,
  TERMS_ACCEPTANCE_GATE_FLAG,
  accountMayRequireTerms,
  getTermsRequirement,
  type TermsAcceptanceKind,
  type TermsAcceptanceSurface,
  type TermsRequirement,
} from "./terms-acceptance";

type AccountIdentity = {
  userId: string;
  accountCreatedAt: string | undefined;
};

export async function getPendingTermsAcceptanceForUser({
  userId,
  accountCreatedAt,
  signal,
}: AccountIdentity & { signal?: AbortSignal }): Promise<TermsRequirement> {
  if (!accountMayRequireTerms(accountCreatedAt)) return "none";
  signal?.throwIfAborted();
  const latest = await getConvexClient(signal).query(
    api.termsAcceptances.getLatestForUser,
    { serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!, userId },
  );
  return getTermsRequirement({
    accountCreatedAt,
    acceptedVersion: latest?.termsVersion,
  });
}

/** The kill switch controls prompting and request admission. */
export async function getTermsRequirementForUser(
  identity: AccountIdentity & { signal?: AbortSignal },
): Promise<TermsRequirement> {
  const requirement = await getPendingTermsAcceptanceForUser(identity);
  if (requirement === "none") return "none";
  const gateEnabled = await getPostHogBooleanFlagDecisionForUser(
    TERMS_ACCEPTANCE_GATE_FLAG,
    identity.userId,
    undefined,
    { sendFeatureFlagEvents: false },
  );
  return gateEnabled === true ? requirement : "none";
}

/** Refuse Ask and Agent work until the account has accepted the current Terms. */
export async function assertTermsAccepted(
  identity: AccountIdentity & { signal?: AbortSignal },
): Promise<void> {
  if ((await getTermsRequirementForUser(identity)) === "none") return;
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
    termsVersion: CURRENT_TERMS_VERSION,
    kind,
    authorizedTestingConfirmed,
    surface,
  });
}
