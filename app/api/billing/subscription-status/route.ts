import { NextRequest, NextResponse } from "next/server";

import getSubscriptionCancellationStatus from "@/lib/actions/subscription-status";
import { billingRouteErrorResponse } from "@/lib/billing/api-response";

export const dynamic = "force-dynamic";

export const SUBSCRIPTION_STATUS_PRIVATE_CACHE_CONTROL = "private, max-age=180";
export const SUBSCRIPTION_STATUS_NO_STORE_CACHE_CONTROL = "private, no-store";

const shouldBypassSubscriptionStatusCache = (req?: NextRequest): boolean => {
  if (!req?.url) return false;
  try {
    const { searchParams } = new URL(req.url);
    return (
      searchParams.get("fresh") === "1" ||
      searchParams.get("billing-recovery-return") === "1"
    );
  } catch {
    return false;
  }
};

export async function GET(req?: NextRequest) {
  try {
    const status = await getSubscriptionCancellationStatus();
    const hasActiveBillingIssue = Boolean(
      status.pendingUltraUpgrade ||
      status.upgradeLookupUnavailable ||
      status.renewalPaymentRequired ||
      status.checkoutRequiresReview ||
      status.subscriptionStatus === "past_due" ||
      status.subscriptionStatus === "unpaid",
    );
    const bypassCache =
      shouldBypassSubscriptionStatusCache(req) || hasActiveBillingIssue;
    return NextResponse.json(status, {
      headers: {
        "Cache-Control": bypassCache
          ? SUBSCRIPTION_STATUS_NO_STORE_CACHE_CONTROL
          : SUBSCRIPTION_STATUS_PRIVATE_CACHE_CONTROL,
        Vary: "Cookie",
      },
    });
  } catch (error) {
    return billingRouteErrorResponse(error);
  }
}
