import { useEffect, useRef, useState } from "react";
import type { SubscriptionTier } from "@/types";
import {
  addAuthenticatedExceptionStep,
  captureAuthenticatedEvent,
  captureUpgradeCtaClick,
} from "@/lib/analytics/client";

type PricingRedirectAnalytics = {
  surface?: string;
  source?: string;
  from_tier?: SubscriptionTier;
  reason?: string;
  limit_type?: string;
  cta_text?: string;
};

export type PricingDialogContext = {
  surface?: string;
  source?: string;
  fromTier?: SubscriptionTier;
  reason?: string;
  limitType?: string;
  billing?: "monthly" | "yearly";
  plan?: "pro" | "pro-plus" | "ultra";
};

const PRICING_CONTEXT_PARAMS = {
  surface: "pricing_surface",
  source: "pricing_source",
  fromTier: "pricing_from_tier",
  reason: "pricing_reason",
  limitType: "pricing_limit_type",
  billing: "pricing_billing",
  plan: "pricing_plan",
} as const;

const readPricingContext = (): PricingDialogContext => {
  const params = new URLSearchParams(window.location.search);
  const fromTier = params.get(PRICING_CONTEXT_PARAMS.fromTier);
  const billing = params.get(PRICING_CONTEXT_PARAMS.billing);
  const plan = params.get(PRICING_CONTEXT_PARAMS.plan);

  return {
    surface: params.get(PRICING_CONTEXT_PARAMS.surface) ?? undefined,
    source: params.get(PRICING_CONTEXT_PARAMS.source) ?? undefined,
    fromTier:
      fromTier === "free" ||
      fromTier === "pro" ||
      fromTier === "pro-plus" ||
      fromTier === "ultra" ||
      fromTier === "team"
        ? fromTier
        : undefined,
    reason: params.get(PRICING_CONTEXT_PARAMS.reason) ?? undefined,
    limitType: params.get(PRICING_CONTEXT_PARAMS.limitType) ?? undefined,
    billing:
      billing === "monthly" || billing === "yearly" ? billing : undefined,
    plan:
      plan === "pro" || plan === "pro-plus" || plan === "ultra"
        ? plan
        : undefined,
  };
};

const clearPricingContextParams = (url: URL) => {
  for (const key of Object.values(PRICING_CONTEXT_PARAMS)) {
    url.searchParams.delete(key);
  }
};

const safeDiagnosticLabel = (value: string | undefined): string =>
  value && /^[a-z0-9_-]{1,64}$/i.test(value) ? value : "unknown";

export const usePricingDialog = (subscription?: SubscriptionTier) => {
  const [showPricing, setShowPricing] = useState(false);
  const [pricingContext, setPricingContext] = useState<PricingDialogContext>(
    {},
  );
  const capturedPricingViewRef = useRef(false);
  const previousPricingOpenRef = useRef<boolean | null>(null);

  useEffect(() => {
    // Check if URL hash is #pricing
    const checkHash = () => {
      const shouldShow = window.location.hash === "#pricing";
      if (previousPricingOpenRef.current !== shouldShow) {
        const context = shouldShow ? readPricingContext() : {};
        addAuthenticatedExceptionStep("pricing_dialog_state_changed", {
          open: shouldShow,
          surface: safeDiagnosticLabel(context.surface),
          source: safeDiagnosticLabel(context.source),
          reason: safeDiagnosticLabel(context.reason),
          limit_type: safeDiagnosticLabel(context.limitType),
        });
        previousPricingOpenRef.current = shouldShow;
      }

      // Team plans are managed in Settings; Ultra can still switch to annual.
      if (shouldShow && subscription === "team") {
        const url = new URL(window.location.href);
        clearPricingContextParams(url);
        window.history.replaceState(
          null,
          document.title || "",
          `${url.pathname}${url.search}`,
        );
        setShowPricing(false);
        return;
      }

      setShowPricing(shouldShow);
      if (!shouldShow) {
        capturedPricingViewRef.current = false;
        setPricingContext({});
        return;
      }

      const context = readPricingContext();
      setPricingContext(context);

      if (!capturedPricingViewRef.current) {
        if (
          captureAuthenticatedEvent("pricing_viewed", {
            subscription,
            surface: context.surface,
            source: context.source,
            from_tier: context.fromTier,
            reason: context.reason,
            limit_type: context.limitType,
            ...(context.billing && { billing_frequency: context.billing }),
            ...(context.plan && { selected_plan: context.plan }),
          })
        ) {
          capturedPricingViewRef.current = true;
        }
      }
    };

    // Check on mount
    checkHash();

    // Listen for hash changes
    window.addEventListener("hashchange", checkHash);

    return () => {
      window.removeEventListener("hashchange", checkHash);
    };
  }, [subscription]);

  const handleClosePricing = () => {
    setShowPricing(false);
    // Remove hash from URL
    if (window.location.hash === "#pricing") {
      const url = new URL(window.location.href);
      clearPricingContextParams(url);
      url.hash = "";
      window.history.replaceState(
        null,
        document.title || "",
        `${url.pathname}${url.search}`,
      );
      // replaceState does not emit hashchange. Let the chat retry notice
      // resume only once the pricing dialog has closed.
      window.dispatchEvent(new Event("hashchange"));
    }
    setPricingContext({});
  };

  const openPricing = () => {
    // Don't allow opening pricing for team users
    if (subscription === "team") {
      return;
    }

    const url = new URL(window.location.href);
    clearPricingContextParams(url);
    url.hash = "pricing";
    window.history.pushState(null, document.title || "", url.toString());
    window.dispatchEvent(new Event("hashchange"));
  };

  return {
    showPricing,
    handleClosePricing,
    openPricing,
    pricingContext,
  };
};

// Utility function to redirect to pricing (can be used without the hook)
// Note: This doesn't check subscription tier, so use sparingly
// Consider using openPricing from the hook instead when possible
export const redirectToPricing = (analytics: PricingRedirectAnalytics = {}) => {
  captureUpgradeCtaClick({
    surface: analytics.surface ?? "unknown",
    source: analytics.source ?? "redirect_to_pricing",
    ...(analytics.from_tier && { from_tier: analytics.from_tier }),
    ...(analytics.reason && { reason: analytics.reason }),
    ...(analytics.limit_type && { limit_type: analytics.limit_type }),
    ...(analytics.cta_text && { cta_text: analytics.cta_text }),
  });

  const url = new URL(window.location.href);
  clearPricingContextParams(url);
  if (analytics.surface) {
    url.searchParams.set(PRICING_CONTEXT_PARAMS.surface, analytics.surface);
  }
  if (analytics.source) {
    url.searchParams.set(PRICING_CONTEXT_PARAMS.source, analytics.source);
  }
  if (analytics.from_tier) {
    url.searchParams.set(PRICING_CONTEXT_PARAMS.fromTier, analytics.from_tier);
  }
  if (analytics.reason) {
    url.searchParams.set(PRICING_CONTEXT_PARAMS.reason, analytics.reason);
  }
  if (analytics.limit_type) {
    url.searchParams.set(
      PRICING_CONTEXT_PARAMS.limitType,
      analytics.limit_type,
    );
  }
  url.hash = "pricing";

  window.history.pushState(null, document.title || "", url.toString());
  window.dispatchEvent(new Event("hashchange"));
};
