import { after } from "next/server";

import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { phLogger } from "@/lib/posthog/server";
import type { SubscriptionTier } from "@/types";

/**
 * Ask Convex to email this customer if they are a top customer. Optional: it
 * must not delay, fail or retry the billing work that queues it.
 */
export function queueTopCustomerEmail({
  userIds,
  tier,
  ...email
}: {
  kind: "payment_failed" | "canceled";
  sourceId: string;
  userIds: string[];
  tier: SubscriptionTier | null;
  customerId: string;
  subscriptionId: string;
  occurredAt: number;
}): void {
  const appUrl = process.env.NEXT_PUBLIC_BASE_URL;
  if (
    !appUrl ||
    userIds.length !== 1 ||
    (tier !== "pro" && tier !== "pro-plus" && tier !== "ultra")
  )
    return;
  const userId = userIds[0];
  after(async () => {
    const logFields = {
      userId,
      kind: email.kind,
      stripe_subscription_id: email.subscriptionId,
    };
    try {
      const result = await getConvexClient().mutation(
        api.topCustomerEmails.enqueue,
        {
          serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
          appUrl,
          userId,
          tier,
          ...email,
        },
      );
      phLogger.info("top_customer_email_queued", {
        ...logFields,
        queued: result.queued,
        reason: result.reason,
      });
    } catch (error) {
      phLogger.warn("top_customer_email_queue_failed", { ...logFields, error });
    }
    await phLogger.flush();
  });
}
