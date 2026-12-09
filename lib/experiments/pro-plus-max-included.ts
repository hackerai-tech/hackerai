import type { PostHog } from "posthog-node";
import { getPostHogFlagWithoutExposure } from "@/lib/posthog/flag-assignment";
import type { SubscriptionTier } from "@/types";

/**
 * Pro Plus subscribers in `test` may use HackerAI Max from their included
 * allowance; `control` keeps Max behind Extra Usage. Assignment is stable per
 * user. Exposure is recorded only when the Agent model selector checks Max
 * access, so evaluating the flag for a request does not enroll anyone.
 */
export const PRO_PLUS_MAX_INCLUDED_KEY = "pro_plus_max_included_v1";
export const PRO_PLUS_MAX_INCLUDED_EXPOSURE = "pro_plus_max_included_exposed";

export type ProPlusMaxIncludedVariant = "control" | "test";

export type ProPlusMaxIncludedAssignment = {
  variant: ProPlusMaxIncludedVariant;
};

/** Only a `test` assignment for a current Pro Plus subscriber includes Max. */
export function includesMaxForProPlus(
  assignment: ProPlusMaxIncludedAssignment | undefined,
  subscription: SubscriptionTier,
): boolean {
  return subscription === "pro-plus" && assignment?.variant === "test";
}

/**
 * Fail closed: an unavailable or unknown evaluation keeps the control
 * behavior, so it can never grant Max without Extra Usage by mistake.
 */
export async function evaluateProPlusMaxIncluded({
  posthog,
  userId,
  subscription,
}: {
  posthog: Pick<PostHog, "getFeatureFlagResult"> | null;
  userId: string;
  subscription: SubscriptionTier;
}): Promise<ProPlusMaxIncludedAssignment | undefined> {
  if (!posthog || !userId || subscription !== "pro-plus") return undefined;
  try {
    const variant = await getPostHogFlagWithoutExposure(
      posthog,
      PRO_PLUS_MAX_INCLUDED_KEY,
      userId,
      { subscription },
    );
    return variant === "control" || variant === "test"
      ? { variant }
      : undefined;
  } catch {
    return undefined;
  }
}

export function captureProPlusMaxIncludedExposure({
  posthog,
  userId,
  assignment,
  extraUsageAvailable,
}: {
  posthog: Pick<PostHog, "capture">;
  userId: string;
  assignment: ProPlusMaxIncludedAssignment;
  extraUsageAvailable: boolean;
}) {
  posthog.capture({
    distinctId: userId,
    event: PRO_PLUS_MAX_INCLUDED_EXPOSURE,
    properties: {
      [`$feature/${PRO_PLUS_MAX_INCLUDED_KEY}`]: assignment.variant,
      experiment_key: PRO_PLUS_MAX_INCLUDED_KEY,
      experiment_variant: assignment.variant,
      max_included: assignment.variant === "test",
      // Stratifies the readout: control users with Extra Usage could already
      // use Max, so treatment moves their Max spend onto the allowance.
      extra_usage_available: extraUsageAvailable,
      exposure_surface: "agent_model_selector",
      subscription_tier: "pro-plus",
    },
  });
}
