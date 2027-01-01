import { useEffect, useState } from "react";
import { createCheckoutNavigationDiagnostics } from "@/lib/billing/checkout-navigation-diagnostics";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { toast } from "sonner";
import { openSettingsDialog } from "@/lib/utils/settings-dialog";
import {
  captureAuthenticatedEvent,
  getPostHogRequestHeaders,
  newCheckoutAttemptId,
} from "@/lib/analytics/client";
import {
  PAID_FUNNEL_EVENTS,
  planLookupKeyToBillingInterval,
  planLookupKeyToTier,
  type PaidFunnelPlan,
} from "@/lib/analytics/paid-funnel";
import {
  CHECKOUT_NAVIGATION_GUARD_WINDOW_MS,
  getRecentCheckoutNavigation,
  rememberCheckoutNavigation,
} from "@/lib/billing/checkout-navigation-guard";
import { markSubscriptionStatusDirty } from "@/lib/billing/client";
import { forgetRenewalSwitch } from "./usePendingRenewalSwitch";
import { openSubscriptionCheckout } from "./useTauri";

// Keep a tab's upgrade ownership across pricing dialog remounts. Server routes
// remain authoritative across page loads and tabs, including open-session reuse.
let upgradeInFlight = false;

/**
 * `navigationStarted`: this page is leaving for checkout, so keep showing
 * progress. `authRecoveryStale`: the server refused a checkout-authentication
 * recovery as no longer safe; nothing was started and no fallback is attempted.
 */
export type UpgradeResult = {
  openedInBrowser: boolean;
  navigationStarted?: true;
  authRecoveryStale?: true;
};

export const useUpgrade = () => {
  const { user, organizationId } = useAuth();
  const [upgradeLoading, setUpgradeLoading] = useState(false);
  const [billingReviewScope, setBillingReviewScope] = useState<string | null>(
    null,
  );
  const billingScope = `${user?.id ?? ""}:${organizationId ?? ""}`;
  const billingReviewRequired = billingReviewScope === billingScope;

  // Returning from Stripe with the back button can restore this page from the
  // back/forward cache with the finished navigation's lock still held, which
  // would ignore every later click. The recent-navigation guard still stops
  // an immediate duplicate redirect.
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      upgradeInFlight = false;
      setUpgradeLoading(false);
    };
    window.addEventListener("pageshow", handlePageShow);
    return () => window.removeEventListener("pageshow", handlePageShow);
  }, []);

  const handleUpgrade = async (
    planKey?: PaidFunnelPlan,
    e?: React.MouseEvent<HTMLButtonElement | HTMLDivElement>,
    quantity?: number,
    currentSubscription?: "free" | "pro" | "pro-plus" | "ultra" | "team",
    analyticsContext: {
      source?: string;
      surface?: string;
      reason?: string;
      limit_type?: string;
      /** Opaque recovery token for /api/subscribe only; never sent to analytics. */
      authRecoveryAttempt?: string;
    } = {},
  ): Promise<UpgradeResult> => {
    e?.preventDefault();

    // Prevent duplicate submits
    if (upgradeInFlight) {
      return { openedInBrowser: false };
    }

    if (!user) {
      toast.error("Please sign in to upgrade");
      return { openedInBrowser: false };
    }

    const selectedPlan = planKey || "pro-monthly-plan";
    if (!currentSubscription || currentSubscription === "free") {
      const recentNavigation = getRecentCheckoutNavigation({
        plan: selectedPlan,
      });
      // A confirmed failure can return within the 30-second double-click
      // window. Only the guarded immediate path can resume that exact open
      // session, with no fallback to creation. Keep the in-flight lock above.
      if (
        recentNavigation &&
        !analyticsContext.authRecoveryAttempt?.startsWith("i.")
      ) {
        captureAuthenticatedEvent(
          PAID_FUNNEL_EVENTS.checkoutRedirectSuppressed,
          {
            checkout_attempt_id: recentNavigation.attemptId,
            plan: selectedPlan,
            from_tier: currentSubscription ?? "free",
            to_tier: planLookupKeyToTier(selectedPlan),
            billing_interval: planLookupKeyToBillingInterval(selectedPlan),
            surface: analyticsContext.surface,
            source: analyticsContext.source,
            reason: analyticsContext.reason,
            limit_type: analyticsContext.limit_type,
            suppression_reason: "recent_navigation",
            guard_window_ms: CHECKOUT_NAVIGATION_GUARD_WINDOW_MS,
          },
        );
        toast.info("Checkout is already opening", {
          description: "Wait a moment before trying again.",
        });
        return { openedInBrowser: false };
      }
    }

    upgradeInFlight = true;
    setUpgradeLoading(true);

    let navigationStarted = false;
    let diagnostics:
      ReturnType<typeof createCheckoutNavigationDiagnostics> | undefined;
    let failureStage: "request_failed" | "navigation_exception" =
      "request_failed";

    try {
      const checkoutAttemptId = newCheckoutAttemptId();
      const toTier = planLookupKeyToTier(selectedPlan);
      const billingInterval = planLookupKeyToBillingInterval(selectedPlan);
      const requestBody: {
        plan: string;
        quantity?: number;
        returnPath?: string;
        checkoutAttemptId: string;
        source?: string;
        surface?: string;
        reason?: string;
        limitType?: string;
        fromTier?: string;
        authRecoveryAttempt?: string;
      } = {
        plan: selectedPlan,
        returnPath: window.location.pathname,
        checkoutAttemptId,
        source: analyticsContext.source,
        surface: analyticsContext.surface,
        reason: analyticsContext.reason,
        limitType: analyticsContext.limit_type,
        fromTier: currentSubscription ?? "free",
      };

      // Add quantity for team plans
      if (quantity && quantity > 1) {
        requestBody.quantity = quantity;
      }
      if (analyticsContext.authRecoveryAttempt) {
        requestBody.authRecoveryAttempt = analyticsContext.authRecoveryAttempt;
      }

      // Use regular checkout for new subscriptions (free users)
      if (!currentSubscription || currentSubscription === "free") {
        diagnostics = createCheckoutNavigationDiagnostics({
          attemptId: checkoutAttemptId,
          plan: selectedPlan,
          source: analyticsContext.source,
          surface: analyticsContext.surface,
        });
        captureAuthenticatedEvent("checkout_intent_clicked", {
          checkout_attempt_id: checkoutAttemptId,
          plan: selectedPlan,
          quantity,
          from_tier: currentSubscription ?? "free",
          to_tier: toTier,
          billing_interval: billingInterval,
          surface: analyticsContext.surface,
          source: analyticsContext.source,
          reason: analyticsContext.reason,
          limit_type: analyticsContext.limit_type,
          checkout_type: "new_subscription",
        });

        const res = await fetch("/api/subscribe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...getPostHogRequestHeaders(),
          },
          body: JSON.stringify(requestBody),
        });

        diagnostics.responseReceived(res.status);
        let invalidJson = false;
        const data = await res.json().catch(() => {
          invalidJson = true;
          return {};
        });

        if (!res.ok) {
          diagnostics.failed("http_error", res.status);
          if (data?.code === "recent_renewal_payment_needs_review") {
            setBillingReviewScope(billingScope);
            toast.error("Your previous subscription payment needs review", {
              description:
                "Open Account settings to update your card or get billing help.",
              duration: Infinity,
              action: {
                label: "Review billing",
                onClick: () => openSettingsDialog("Account"),
              },
            });
            return { openedInBrowser: false };
          }
          if (
            analyticsContext.authRecoveryAttempt &&
            data?.code === "checkout_auth_recovery_stale"
          ) {
            // The caller shows the stale state in place; a toast would repeat it.
            return { openedInBrowser: false, authRecoveryStale: true };
          }
          toast.error(
            data?.error || `Something went wrong (HTTP ${res.status})`,
          );
          return { openedInBrowser: false };
        }

        if (invalidJson) {
          diagnostics.failed("invalid_json", res.status);
          toast.error("Unknown error creating checkout session");
          return { openedInBrowser: false };
        }

        const { error, url } = data ?? {};

        if (typeof url === "string" && url) {
          failureStage = "navigation_exception";
          diagnostics.navigationRequested();
          const openedInBrowser = await openSubscriptionCheckout(url);
          rememberCheckoutNavigation({
            attemptId: checkoutAttemptId,
            plan: selectedPlan,
            startedAt: Date.now(),
          });
          // Another plan replaces an accepted Pro+ switch, and its checkout.
          if (selectedPlan !== "pro-plus-monthly-plan") {
            forgetRenewalSwitch(billingScope);
          }
          if (openedInBrowser) {
            diagnostics.openedInExternalBrowser();
          }
          captureAuthenticatedEvent("checkout_redirected", {
            checkout_attempt_id: checkoutAttemptId,
            plan: selectedPlan,
            quantity,
            from_tier: currentSubscription ?? "free",
            to_tier: toTier,
            surface: analyticsContext.surface,
            source: analyticsContext.source,
            reason: analyticsContext.reason,
            limit_type: analyticsContext.limit_type,
            checkout_type: "new_subscription",
            billing_interval: billingInterval,
            ...(openedInBrowser && { opened_in_browser: true }),
          });
          if (openedInBrowser) {
            return { openedInBrowser: true };
          }
          navigationStarted = true;
          return { openedInBrowser: false, navigationStarted: true };
        }

        diagnostics.failed("missing_checkout_url", res.status);
        if (error) {
          toast.error(`Error: ${error}`);
        } else {
          toast.error("Unknown error creating checkout session");
        }
      } else {
        // For existing subscribers, use immediate subscription update
        // This prevents the "free credit" exploit
        captureAuthenticatedEvent("subscription_change_intent_clicked", {
          checkout_attempt_id: checkoutAttemptId,
          plan: selectedPlan,
          quantity,
          from_tier: currentSubscription,
          to_tier: toTier,
          billing_interval: billingInterval,
          surface: analyticsContext.surface,
          source: analyticsContext.source,
          reason: analyticsContext.reason,
          limit_type: analyticsContext.limit_type,
          checkout_type: "subscription_change",
        });

        const res = await fetch("/api/subscription-details", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...getPostHogRequestHeaders(),
          },
          body: JSON.stringify({
            plan: planKey,
            confirm: true,
            quantity: quantity,
            checkoutAttemptId,
            source: analyticsContext.source,
            surface: analyticsContext.surface,
            reason: analyticsContext.reason,
            limitType: analyticsContext.limit_type,
            fromTier: currentSubscription,
          }),
        });

        const result = await res.json().catch(() => ({}));

        if (!res.ok) {
          toast.error(
            result.error || `Something went wrong (HTTP ${res.status})`,
          );
          return { openedInBrowser: false };
        }

        if (result.success) {
          // Subscription updated successfully, refresh to show new plan
          const url = new URL(window.location.href);
          url.searchParams.set("refresh", "entitlements");
          url.hash = ""; // Remove #pricing hash if present
          window.location.href = url.toString();
          navigationStarted = true;
        } else if (result.invoiceUrl) {
          // Payment failed, open hosted invoice payment page (system browser on Desktop)
          markSubscriptionStatusDirty();
          const openedInBrowser = await openSubscriptionCheckout(
            result.invoiceUrl,
            {
              nextStep:
                "Finish paying the invoice in your browser, then return here.",
            },
          );
          if (openedInBrowser) {
            return { openedInBrowser: true };
          }
          navigationStarted = true;
        } else if (result.error) {
          toast.error(`Error: ${result.error}`);
        } else {
          toast.error("Unknown error updating subscription");
        }
      }
      return { openedInBrowser: false };
    } catch (err) {
      diagnostics?.failed(failureStage);
      // Surface real error messages when err is an Error
      if (err instanceof Error) {
        toast.error(err.message);
      } else {
        toast.error("An unexpected error occurred");
      }
      return { openedInBrowser: false };
    } finally {
      if (!navigationStarted) {
        upgradeInFlight = false;
        setUpgradeLoading(false);
      }
    }
  };

  return {
    upgradeLoading,
    handleUpgrade,
    billingReviewRequired,
    clearBillingReview: () => setBillingReviewScope(null),
  };
};
