import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import { CLOUD_TASK_NETWORK_FLAG } from "./task-types";

export { CLOUD_TASK_NETWORK_FLAG };

export type CloudTaskNetworkExperimentArm = "treatment" | "control" | "unknown";

const FLAG_EVAL_TIMEOUT_MS = 1_000;

export function toTaskNetworkExperimentArm(
  decision: boolean | null,
): CloudTaskNetworkExperimentArm {
  if (decision === true) return "treatment";
  if (decision === false) return "control";
  return "unknown";
}

/**
 * Silent server-side evaluation of the HAC-361 rollout flag.
 * Fails closed (`null` -> disabled) on timeout or error so rollout/isolation
 * safety never degrades on PostHog outages.
 */
export async function evaluateCloudTaskNetworkFlagDecision(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean | null> {
  // Emergency kill switch to immediately disable per-task network isolation.
  if (env.CLOUD_TASK_NETWORK_DISABLED === "true") {
    return false;
  }

  if (typeof getPostHogBooleanFlagDecisionForUser !== "function") {
    return null;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() =>
          getPostHogBooleanFlagDecisionForUser(
            CLOUD_TASK_NETWORK_FLAG,
            userId,
            undefined,
            { sendFeatureFlagEvents: false },
          ),
        )
        .catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), FLAG_EVAL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
