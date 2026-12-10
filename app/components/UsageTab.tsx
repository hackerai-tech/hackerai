"use client";

import { Sparkle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useGlobalState } from "@/app/contexts/GlobalState";
import { useBillingEnabled } from "@/app/contexts/BillingAvailability";
import { redirectToPricing } from "@/app/hooks/usePricingDialog";
import { IncludedUsageCard } from "@/app/components/usage/IncludedUsageCard";
import { OnDemandUsageCard } from "@/app/components/usage/OnDemandUsageCard";
import { UsageLogsTable } from "@/app/components/usage/UsageLogsTable";

const UsageTab = () => {
  const { subscription } = useGlobalState();
  const billingEnabled = useBillingEnabled();

  if (subscription === "free") {
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-border bg-muted/25 p-5 space-y-3">
          <div className="space-y-1">
            <h4 className="text-sm font-semibold text-foreground">Free plan</h4>
            <p className="text-sm text-muted-foreground">
              Free accounts include limited daily Ask requests and local Agent
              mode. Upgrade to unlock higher monthly usage limits, isolated
              cloud Kali sandboxes, file uploads, and detailed usage tracking.
            </p>
          </div>
          {billingEnabled && (
            <Button
              type="button"
              size="sm"
              onClick={() =>
                redirectToPricing({
                  surface: "usage_tab",
                  source: "account_settings",
                  from_tier: "free",
                  cta_text: "Upgrade plan",
                })
              }
            >
              <Sparkle className="mr-1.5 h-3.5 w-3.5 fill-current" />
              Upgrade plan
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <IncludedUsageCard subscription={subscription} />
        <OnDemandUsageCard subscription={subscription} />
      </div>
      <UsageLogsTable />
    </div>
  );
};

export { UsageTab };
