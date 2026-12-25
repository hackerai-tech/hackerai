import { PostHog } from "posthog-node";
import { getPostHogFlagWithoutExposure } from "../posthog/flag-assignment";

/**
 * Holdout experiment for the abandoned-checkout reminder. Assignment happens
 * only after a reminder passes every eligibility check, and both arms record
 * exposure at that point, so `control` is "would have been emailed".
 * Unconfigured PostHog or a disabled flag sends nothing.
 */
export const CHECKOUT_RECOVERY_EMAIL_FLAG = "checkout-recovery-email";
export const CHECKOUT_RECOVERY_EMAIL_EXPOSURE =
  "checkout_recovery_email_exposure";
export const CHECKOUT_RECOVERY_EMAIL_OUTCOME =
  "checkout_recovery_email_outcome";

export type CheckoutRecoveryVariant = "control" | "test";

export type CheckoutRecoveryAnalytics = {
  /** "off": flag disabled for this user. "unavailable": evaluation failed. */
  assign(
    userId: string,
    flag?: string,
  ): Promise<CheckoutRecoveryVariant | "off" | "unavailable">;
  /** A boolean rollout flag. "unavailable": evaluation failed. */
  enabled(userId: string, flag: string): Promise<boolean | "unavailable">;
  capture(
    userId: string,
    event: string,
    properties: Record<string, unknown>,
  ): void;
  flush(): Promise<void>;
};

/**
 * Convex reads `POSTHOG_PROJECT_API_KEY` (the public project key) and
 * `POSTHOG_HOST`. Null when unset.
 */
export function checkoutRecoveryAnalytics(): CheckoutRecoveryAnalytics | null {
  const key = process.env.POSTHOG_PROJECT_API_KEY;
  if (!key) return null;
  const client = new PostHog(key, {
    host: process.env.POSTHOG_HOST ?? "https://us.i.posthog.com",
    flushAt: 20,
    flushInterval: 0,
    featureFlagsRequestTimeoutMs: 3_000,
  });
  return {
    async assign(userId, flag = CHECKOUT_RECOVERY_EMAIL_FLAG) {
      try {
        const variant = await getPostHogFlagWithoutExposure(
          client,
          flag,
          userId,
        );
        if (variant === "control" || variant === "test") return variant;
        return variant === false ? "off" : "unavailable";
      } catch {
        return "unavailable";
      }
    },
    async enabled(userId, flag) {
      try {
        const value = await getPostHogFlagWithoutExposure(client, flag, userId);
        return typeof value === "boolean" ? value : "unavailable";
      } catch {
        return "unavailable";
      }
    },
    capture(userId, event, properties) {
      client.capture({
        distinctId: userId,
        event,
        properties: {
          ...properties,
          // Server events must not overwrite the person's location.
          $geoip_disable: true,
        },
      });
    },
    async flush() {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          client.shutdown(),
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, 3_000);
          }),
        ]);
      } catch {
        // Telemetry must never change whether a reminder is sent.
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    },
  };
}
