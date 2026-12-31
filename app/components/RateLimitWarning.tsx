import { BlockedChatBillingRecovery } from "./BlockedChatBillingRecovery";
import { X } from "lucide-react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { redirectToPricing } from "../hooks/usePricingDialog";
import { useBillingEnabled } from "@/app/contexts/BillingAvailability";
import { openSettingsDialog } from "@/lib/utils/settings-dialog";
import type { ChatMode, SubscriptionTier } from "@/types";
import type { FreeAllowancePeriod } from "@/lib/rate-limit/free-allowance-period";
import type { LimitCapReason } from "@/lib/limit-pressure";
import type { AgentRunSpendCapBasis } from "@/lib/chat/agent-run-spend-cap";
import type { MonthlyUsageProgressStore } from "@/lib/chat/monthly-usage-progress";
import {
  SPENDING_LIMIT_EXPLANATION,
  getExtraUsageLimitCta,
  getLimitTypeForCapReason,
  shouldShowUpgradeCta,
} from "@/lib/limit-pressure";
import {
  captureAddCreditCtaClick,
  captureAddCreditCtaImpression,
  captureUpgradeCtaImpression,
} from "@/lib/analytics/client";

// Discriminated union for warning data
export type RateLimitWarningData =
  | {
      warningType: "sliding-window";
      remaining: number;
      resetTime: Date;
      mode: ChatMode;
      subscription: SubscriptionTier;
    }
  | {
      warningType: "token-bucket";
      bucketType: "monthly" | "daily";
      /**
       * Free allowance policy. "refill": the starter allowance before its
       * one-time refill, resetTime is the refill. "intro": cumulative
       * introductory usage after it, resetTime is when monthly limits resume.
       */
      allowancePeriod?: FreeAllowancePeriod;
      remainingPercent: number;
      resetTime: Date;
      subscription: SubscriptionTier;
      severity?: "info" | "warning";
      usedDollars?: number;
      limitDollars?: number;
      capReason?: LimitCapReason;
      midStream?: boolean;
      cutOff?: boolean;
    }
  | {
      warningType: "extra-usage-active";
      bucketType: "monthly";
      resetTime: Date;
      subscription: SubscriptionTier;
      capReason?: LimitCapReason;
      midStream?: boolean;
    }
  | {
      warningType: "paid-daily-free-allowance";
      resetTime: Date;
      subscription: SubscriptionTier;
      mode: ChatMode;
      costLimitDollars: number;
      /** Present once the response has crossed a usage threshold. */
      usedDollars?: number;
      midStream?: boolean;
    }
  | {
      warningType: "agent-run-spend-cap";
      resetTime: Date;
      subscription: "pro";
      mode: "agent";
      runCostDollars: number;
      runCapDollars: number;
      monthlyRemainingDollars: number;
      capBasis: AgentRunSpendCapBasis;
      premiumContinuationAllowed: boolean;
      midStream?: boolean;
    };

interface RateLimitWarningProps {
  data: RateLimitWarningData;
  onDismiss: () => void;
  compact?: boolean;
}

const subscribeToNothing = () => () => {};

const formatTimeUntil = (resetTime: Date): string => {
  const now = new Date();
  const timeDiff = resetTime.getTime() - now.getTime();

  if (timeDiff <= 0) {
    return "now";
  }

  const daysUntil = Math.floor(timeDiff / (1000 * 60 * 60 * 24));
  const hoursUntil = Math.floor(
    (timeDiff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60),
  );
  const minutesUntil = Math.floor((timeDiff % (1000 * 60 * 60)) / (1000 * 60));

  if (daysUntil === 0 && hoursUntil === 0 && minutesUntil === 0) {
    return "in less than a minute";
  }
  if (daysUntil >= 1 && hoursUntil === 0) {
    return `in ${daysUntil} ${daysUntil === 1 ? "day" : "days"}`;
  }
  if (daysUntil >= 1) {
    return `in ${daysUntil}d ${hoursUntil}h`;
  }
  if (hoursUntil === 0) {
    return `in ${minutesUntil} ${minutesUntil === 1 ? "minute" : "minutes"}`;
  }
  if (minutesUntil === 0) {
    return `in ${hoursUntil} ${hoursUntil === 1 ? "hour" : "hours"}`;
  }
  return `in ${hoursUntil}h ${minutesUntil}m`;
};

const toCents = (dollars: number) => Math.round(dollars * 100) / 100;

// The refill and the return of monthly limits are one-time dates, not a
// recurring reset, so show them as dates in the user's own time zone.
const formatRefillTime = (date: Date) =>
  date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
const formatMonthlyResumeDate = (date: Date) =>
  date.toLocaleDateString("en-US", { month: "short", day: "numeric" });

const getIntroAllowanceMessage = (
  data: Extract<RateLimitWarningData, { warningType: "token-bucket" }>,
  purchase: (sentence: string) => string,
): string => {
  const next =
    data.allowancePeriod === "refill"
      ? `One-time refill on ${formatRefillTime(data.resetTime)}.`
      : `Monthly limits resume on ${formatMonthlyResumeDate(data.resetTime)}.`;
  const limitDollars =
    data.limitDollars !== undefined ? toCents(data.limitDollars) : 0;
  const allowance =
    limitDollars > 0
      ? `$${limitDollars.toFixed(2)} free allowance`
      : "free allowance";

  if (data.remainingPercent === 0) {
    return `You've used your ${allowance}${data.cutOff ? " and this response was cut off" : ""}. ${purchase("Upgrade for higher limits.")}${next}`;
  }
  if (data.usedDollars !== undefined && limitDollars > 0) {
    const usedDollars = toCents(data.usedDollars);
    const usedPercent = Math.min(
      99,
      Math.round((usedDollars / limitDollars) * 100),
    );
    return `You've used $${usedDollars.toFixed(2)} of your ${allowance} (${usedPercent}%). ${next}`;
  }
  return `You have ${data.remainingPercent}% of your ${allowance} left. ${next}`;
};

const getMessage = (
  data: RateLimitWarningData,
  timeString: string,
  billingEnabled: boolean,
): string => {
  // Without billing there is no plan or credit to buy, so skip that advice.
  const purchase = (sentence: string) => (billingEnabled ? `${sentence} ` : "");
  // Paid monthly usage refills only when the renewal invoice is paid, never
  // on a timer. A reset time already past means that renewal is pending, so
  // "resets now" would be wrong. Free and daily allowances reset on a timer,
  // as do all plans on a deployment without billing.
  const paidRenewalPending =
    billingEnabled &&
    data.subscription !== "free" &&
    data.resetTime.getTime() <= Date.now();
  const monthlyReset = (sentence: string) =>
    paidRenewalPending ? "Your usage refills when your plan renews." : sentence;

  if (data.warningType === "sliding-window") {
    if (data.remaining === 0) {
      const used =
        data.mode === "agent"
          ? "You've used today's free Agent requests."
          : "You've used all your daily free requests.";
      if (!billingEnabled) return `${used} They reset at midnight UTC.`;
      return data.mode === "agent"
        ? `${used} Upgrade to keep running Agent today, or wait for the reset at midnight UTC.`
        : `${used} Upgrade to keep going today, or wait for the reset at midnight UTC.`;
    }

    return `You have ${data.remaining} daily ${data.remaining === 1 ? "request" : "requests"} remaining today.`;
  }

  if (data.warningType === "extra-usage-active") {
    return `You're now using extra usage credits. ${monthlyReset(`Your monthly limit resets ${timeString}.`)}`;
  }

  if (data.warningType === "paid-daily-free-allowance") {
    const limit = `$${data.costLimitDollars.toFixed(2)}`;
    if (data.usedDollars !== undefined) {
      return `$${data.usedDollars.toFixed(2)} of today's free ${limit} allowance used. This response stops when it runs out. Resets ${timeString}.`;
    }
    return `You've used your plan's monthly usage. This ${data.mode === "agent" ? "Agent" : "Ask"} response is running on today's free ${limit} allowance with a lower-cost model, and it will stop if that runs out. Resets ${timeString}.`;
  }

  if (data.warningType === "agent-run-spend-cap") {
    if (data.capBasis === "scheduled_run")
      return `This scheduled run paused after using $${data.runCostDollars.toFixed(2)} of its $${data.runCapDollars.toFixed(2)} per-run budget. Continue to keep working.`;
    return `This Pro Agent run paused after using $${data.runCostDollars.toFixed(2)} of the $${data.runCapDollars.toFixed(2)} legacy per-run safety cap. Continue to keep working.`;
  }

  if (data.subscription === "free" && data.bucketType === "daily") {
    if (data.remainingPercent === 0) {
      return `You've used today's free Agent allowance${data.cutOff ? " and this response was cut off" : ""}. ${purchase("Upgrade to continue.")}Resets ${timeString} at midnight UTC.`;
    }
    return `You've used $${(data.usedDollars ?? 0).toFixed(2)} of today's $${(data.limitDollars ?? 0.1).toFixed(2)} free Agent allowance. Resets ${timeString} at midnight UTC.`;
  }

  if (
    data.subscription === "free" &&
    (data.allowancePeriod === "refill" || data.allowancePeriod === "intro")
  ) {
    return getIntroAllowanceMessage(data, purchase);
  }

  // Token bucket warning — show dollar amounts when available
  const freePeriod = data.allowancePeriod === "weekly" ? "weekly" : "monthly";
  if (data.remainingPercent === 0) {
    if (data.capReason === "extra_usage_cap" && data.subscription !== "free") {
      return `You've reached your monthly extra usage spending limit${data.cutOff ? " and this response was cut off" : ""}. ${SPENDING_LIMIT_EXPLANATION}`;
    }
    if (data.cutOff) {
      if (data.subscription === "free") {
        return `You've reached your free ${freePeriod} usage limit and this response was cut off. ${purchase("Upgrade for higher limits.")}Resets ${timeString}.`;
      }
      if (data.capReason === "paid_daily_free_allowance_cut_off") {
        return `Today's free allowance was used up and this response was cut off. ${purchase("Add credits to continue.")}Resets ${timeString}.`;
      }
      return `You've reached your monthly limit and this response was cut off. ${purchase("Add credits or upgrade to continue.")}${monthlyReset(`Resets ${timeString}.`)}`;
    }
    if (data.subscription === "free") {
      return `You've reached your free ${freePeriod} usage limit. ${purchase("Upgrade for higher limits.")}Resets ${timeString}.`;
    }

    return `You've reached your monthly usage limit. ${monthlyReset(`It resets ${timeString}.`)}`;
  }

  if (
    data.usedDollars !== undefined &&
    data.limitDollars !== undefined &&
    toCents(data.limitDollars) > 0
  ) {
    // Derive the percent from the cent-rounded amounts shown beside it, so
    // "$0.20 of $0.25" never reads as 79%. Exhausted buckets return above,
    // so usage remains here: cap at 99% even when cents round up to the limit.
    const usedDollars = toCents(data.usedDollars);
    const limitDollars = toCents(data.limitDollars);
    const usedPercent = Math.min(
      99,
      Math.round((usedDollars / limitDollars) * 100),
    );
    return `You've used $${usedDollars.toFixed(2)} of $${limitDollars.toFixed(2)} (${usedPercent}%). ${monthlyReset(`Resets ${timeString}.`)}`;
  }

  return `You have ${data.remainingPercent}% of your ${freePeriod} usage remaining. ${monthlyReset(`It resets ${timeString}.`)}`;
};

const getUpgradeCtaText = (
  data: RateLimitWarningData,
  limitType: string,
): string => {
  if (
    data.subscription === "free" &&
    (limitType === "daily_requests" ||
      limitType === "free_monthly" ||
      limitType === "free_daily_cost")
  ) {
    return "Keep going";
  }

  return "Upgrade plan";
};

const WARNING_STYLES = "bg-input-chat border-black/8 dark:border-border";

export const RateLimitWarning = ({
  monthlyUsageProgress,
  ...props
}: RateLimitWarningProps & {
  /** The chat's latest amount for this warning while an Agent runs. */
  monthlyUsageProgress?: MonthlyUsageProgressStore;
}) => {
  const data = useSyncExternalStore(
    monthlyUsageProgress?.subscribe ?? subscribeToNothing,
    () => monthlyUsageProgress?.resolve(props.data) ?? props.data,
    () => props.data,
  );
  // Billing recovery needs billing; without it, show the limit notice itself.
  const billingEnabled = useBillingEnabled();
  const isBlocked =
    billingEnabled &&
    data.warningType === "token-bucket" &&
    data.remainingPercent === 0;
  return isBlocked ? (
    <BlockedChatBillingRecovery>
      <RateLimitWarningContent {...props} data={data} />
    </BlockedChatBillingRecovery>
  ) : (
    <RateLimitWarningContent {...props} data={data} />
  );
};

const RateLimitWarningContent = ({
  data,
  onDismiss,
  compact = false,
}: RateLimitWarningProps) => {
  const isPersonalMonthlyWarning =
    data.warningType === "token-bucket" &&
    ["pro", "pro-plus", "ultra"].includes(data.subscription) &&
    !data.cutOff &&
    (data.capReason === "monthly_near_limit" ||
      (!data.capReason && data.remainingPercent > 0));
  // Reuse the live personal-wallet entitlement so an already visible warning
  // reacts to purchases, the Extra Usage toggle, and spending-cap changes.
  const extraUsage = useQuery(
    api.extraUsage.getMaxModelExtraUsageEntitlement,
    isPersonalMonthlyWarning ? {} : "skip",
  );
  const hideMonthlyWarning =
    isPersonalMonthlyWarning &&
    (extraUsage === undefined ||
      (extraUsage?.extraUsageAvailable === true && extraUsage.hasBalance));
  const billingEnabled = useBillingEnabled();
  const capturedUpgradeImpressionRef = useRef(false);
  const capturedAddCreditImpressionRef = useRef(false);
  const timeString = formatTimeUntil(data.resetTime);
  const message = getMessage(data, timeString, billingEnabled);
  const capReason =
    data.warningType === "sliding-window" ||
    data.warningType === "agent-run-spend-cap" ||
    data.warningType === "paid-daily-free-allowance"
      ? undefined
      : data.capReason;
  // Credits are the way past a used-up monthly plan, so the daily-allowance
  // banner offers them too.
  const extraUsageCta =
    billingEnabled &&
    (data.warningType === "token-bucket" ||
      data.warningType === "paid-daily-free-allowance") &&
    !hideMonthlyWarning
      ? getExtraUsageLimitCta({
          subscription: data.subscription,
          capReason,
        })
      : null;
  const showUsageCta =
    data.warningType === "extra-usage-active" ||
    data.warningType === "paid-daily-free-allowance";
  const showUpgrade =
    billingEnabled &&
    !hideMonthlyWarning &&
    data.warningType !== "agent-run-spend-cap" &&
    data.warningType !== "extra-usage-active" &&
    data.warningType !== "paid-daily-free-allowance" &&
    shouldShowUpgradeCta({
      subscription: data.subscription,
      capReason,
    });
  const limitType =
    data.warningType === "sliding-window"
      ? "daily_requests"
      : data.warningType === "agent-run-spend-cap"
        ? "monthly"
        : data.warningType === "paid-daily-free-allowance"
          ? "paid_daily_free_allowance"
          : data.warningType === "token-bucket"
            ? getLimitTypeForCapReason(capReason)
            : getLimitTypeForCapReason(data.capReason ?? "extra_usage_active");
  const limitSeverity =
    data.warningType === "token-bucket" && data.remainingPercent === 0
      ? "hit"
      : "warning";
  const upgradeCtaText = getUpgradeCtaText(data, limitType);
  const ctaClassName = `h-7 text-xs font-medium border-black/8 dark:border-border ${compact ? "px-2.5" : "px-3"}`;

  useEffect(() => {
    if (!showUpgrade || capturedUpgradeImpressionRef.current) return;
    capturedUpgradeImpressionRef.current = true;
    captureUpgradeCtaImpression({
      surface: "rate_limit_warning",
      source: "limit_pressure",
      from_tier: data.subscription,
      limit_type: limitType,
      limit_severity: limitSeverity,
      cap_reason: capReason,
      cta_text: upgradeCtaText,
    });
  }, [
    capReason,
    data.subscription,
    limitSeverity,
    limitType,
    showUpgrade,
    upgradeCtaText,
  ]);

  useEffect(() => {
    if (!extraUsageCta || capturedAddCreditImpressionRef.current) return;
    capturedAddCreditImpressionRef.current = true;
    captureAddCreditCtaImpression({
      surface: "rate_limit_warning",
      source: "limit_pressure",
      from_tier: data.subscription,
      limit_type: limitType,
      limit_severity: limitSeverity,
      cap_reason: capReason,
      cta_text: extraUsageCta.analyticsText,
    });
  }, [capReason, data.subscription, extraUsageCta, limitSeverity, limitType]);

  if (hideMonthlyWarning) return null;

  return (
    <div
      data-testid="rate-limit-warning"
      className={`mb-2 flex items-center justify-between gap-2 rounded-[22px] border px-3 ${compact ? "mx-4 min-w-0 py-1.5" : "py-2.5"} ${WARNING_STYLES}`}
    >
      <div className="flex-1 flex items-center gap-2 flex-wrap">
        <span
          className={`text-foreground text-sm ${compact ? "leading-5" : ""}`}
        >
          {message}
        </span>
        {extraUsageCta && (
          <Button
            onClick={() => {
              captureAddCreditCtaClick({
                surface: "rate_limit_warning",
                source: "limit_pressure",
                from_tier: data.subscription,
                limit_type: limitType,
                limit_severity: limitSeverity,
                cap_reason: capReason,
                cta_text: extraUsageCta.analyticsText,
              });
              openSettingsDialog(extraUsageCta.settingsTab);
            }}
            size="sm"
            variant={
              extraUsageCta.analyticsText === "Add Credits"
                ? "default"
                : "outline"
            }
            className={ctaClassName}
          >
            {extraUsageCta.label}
          </Button>
        )}
        {showUsageCta && (
          <Button
            onClick={() => openSettingsDialog("Usage")}
            size="sm"
            variant="outline"
            className={ctaClassName}
          >
            View Usage
          </Button>
        )}
        {showUpgrade && (
          <Button
            onClick={() =>
              redirectToPricing({
                surface: "rate_limit_warning",
                source: "limit_pressure",
                from_tier: data.subscription,
                limit_type: limitType,
                reason: capReason,
                cta_text: upgradeCtaText,
              })
            }
            size="sm"
            variant="outline"
            className={ctaClassName}
          >
            {upgradeCtaText}
          </Button>
        )}
      </div>
      <button
        onClick={onDismiss}
        className={
          compact
            ? "flex h-7 w-7 flex-shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            : "flex-shrink-0 text-muted-foreground hover:text-foreground cursor-pointer transition-colors"
        }
        aria-label="Dismiss warning"
      >
        <X className={compact ? "h-4 w-4" : "h-5 w-5"} />
      </button>
    </div>
  );
};
