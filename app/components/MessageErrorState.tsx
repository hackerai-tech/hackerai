import { CloudWorkspaceRegionChoice } from "./CloudWorkspaceRegionChoice";
import { BlockedChatBillingRecovery } from "./BlockedChatBillingRecovery";
import { useState, useEffect, useId, useMemo, useRef } from "react";
import { useAction, useQuery } from "convex/react";
import { Button } from "@/components/ui/button";
import {
  BuyExtraUsageDialog,
  getApproximateWeeklyExtraUsageSpend,
  getRecommendedExtraUsagePurchaseAmount,
} from "@/app/components/extra-usage/BuyExtraUsageDialog";
import { api } from "@/convex/_generated/api";
import { toast } from "sonner";
import { isTauriEnvironment, openCreditCheckout } from "@/app/hooks/useTauri";
import { MemoizedMarkdown } from "./MemoizedMarkdown";
import {
  ChatSDKError,
  deserializeChatSDKErrorFromStream,
  isNetworkStreamError,
} from "@/lib/errors";
import { useGlobalState } from "@/app/contexts/GlobalState";
import { useBillingEnabled } from "@/app/contexts/BillingAvailability";
import { redirectToPricing } from "@/app/hooks/usePricingDialog";
import { useStartNewChat } from "@/app/hooks/useStartNewChat";
import { openSettingsDialog } from "@/lib/utils/settings-dialog";
import {
  captureAddCreditCtaClick,
  captureAddCreditCtaImpression,
  captureAuthenticatedEvent,
  newCheckoutAttemptId,
  capturePaidDailyFreeAllowanceClick,
  capturePaidDailyFreeAllowanceImpression,
  captureUpgradeCtaImpression,
} from "@/lib/analytics/client";
import {
  PAID_FUNNEL_EVENTS,
  paidFunnelProperties,
} from "@/lib/analytics/paid-funnel";
import type { ChatMode } from "@/types";
import type { LimitCapReason } from "@/lib/limit-pressure";
import {
  SPENDING_LIMIT_EXPLANATION,
  getPaidDailyFreeAllowanceCtaText,
  getExtraUsageLimitCta,
  getLimitTypeForCapReason,
  shouldShowUpgradeCta,
} from "@/lib/limit-pressure";
import type { RetryOptions } from "../hooks/useChatHandlers";
import { decideExtraUsageResumeRetry } from "@/lib/chat/extra-usage-resume-retry";
import { formatTaskUiCopy } from "@/app/utils/task-ui-copy";
import { useVisibleSecondTick } from "@/lib/utils/visual-activity";

interface MessageErrorStateProps {
  error: Error;
  onRetry: (options?: RetryOptions) => void;
  onReconnect?: () => void;
  mode?: ChatMode;
}

const formatCountdown = (ms: number): string => {
  if (ms <= 0) return "";
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
};

const getCurrentReturnPath = (): string => {
  const fullPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (fullPath.length <= 400) return fullPath;
  return window.location.pathname.length <= 400
    ? window.location.pathname
    : "/";
};

export const MessageErrorState = (props: MessageErrorStateProps) => {
  const error = deserializeChatSDKErrorFromStream(props.error) ?? props.error;
  if (
    error instanceof ChatSDKError &&
    error.metadata?.cloud_workspace_region_selection_required === true
  ) {
    return <CloudWorkspaceRegionChoice onRetry={() => props.onRetry()} />;
  }
  const isUsageBlock =
    error instanceof ChatSDKError &&
    error.type === "rate_limit" &&
    error.metadata?.capReason !== "free_concurrency";
  return isUsageBlock ? (
    <BlockedChatBillingRecovery onRetry={() => props.onRetry()}>
      <MessageErrorContent {...props} />
    </BlockedChatBillingRecovery>
  ) : (
    <MessageErrorContent {...props} />
  );
};

const MessageErrorContent = ({
  error,
  onRetry,
  onReconnect,
  mode,
}: MessageErrorStateProps) => {
  const { subscription, setSelectedModel } = useGlobalState();
  const billingEnabled = useBillingEnabled();
  const startNewChat = useStartNewChat();
  const structuredStreamError = useMemo(
    () => deserializeChatSDKErrorFromStream(error),
    [error],
  );
  const displayError = structuredStreamError ?? error;
  const isRateLimitError =
    displayError instanceof ChatSDKError && displayError.type === "rate_limit";

  const metadata =
    displayError instanceof ChatSDKError ? displayError.metadata : undefined;
  const resetTimestamp = metadata?.resetTimestamp as number | undefined;
  const capReason = metadata?.capReason as LimitCapReason | undefined;
  // The free refill and the return of monthly limits happen once, so their
  // countdowns must not read as a recurring reset.
  const countdownLabel =
    metadata?.allowancePeriod === "refill"
      ? "One-time refill in"
      : metadata?.allowancePeriod === "intro"
        ? "Monthly limits resume in"
        : "Resets in";
  const reconnectHelpId = useId();
  const upgradeImpressionRef = useRef(false);
  const addCreditImpressionRef = useRef(false);
  const paidDailyFreeAllowanceImpressionRef = useRef(false);

  const hasResetTimestamp =
    typeof resetTimestamp === "number" && Number.isFinite(resetTimestamp);
  const [expiredResetTimestamp, setExpiredResetTimestamp] = useState<
    number | null
  >(null);
  const isCountdownActive =
    hasResetTimestamp && expiredResetTimestamp !== resetTimestamp;
  const now = useVisibleSecondTick(isCountdownActive);
  const timeRemaining = isCountdownActive
    ? Math.max(0, resetTimestamp - now)
    : 0;
  if (isCountdownActive && now >= resetTimestamp) {
    setExpiredResetTimestamp(resetTimestamp);
  }
  const [showBuyDialog, setShowBuyDialog] = useState(false);
  const [isPurchasing, setIsPurchasing] = useState(false);
  // Desktop pays in the system browser and the chat doesn't retry by itself.
  const [checkoutOpenedInBrowser, setCheckoutOpenedInBrowser] = useState(false);
  const [isUpdatingPayment, setIsUpdatingPayment] = useState(false);
  const createPurchaseSession = useAction(
    api.extraUsageActions.createPurchaseSession,
  );
  const createBillingPortalSession = useAction(
    api.extraUsageActions.createBillingPortalSession,
  );
  const extraUsageSettings = useQuery(
    api.extraUsage.getExtraUsageSettings,
    showBuyDialog ? {} : "skip",
  );

  // Extract error message - check for cause first, then message
  const errorMessage = formatTaskUiCopy(
    (() => {
      if (displayError instanceof ChatSDKError) {
        return typeof displayError.cause === "string"
          ? displayError.cause
          : displayError.message;
      }
      return displayError.message || "An error occurred.";
    })(),
  );
  const isProviderContentBlocked =
    metadata?.providerErrorCategory === "content_blocked" ||
    /provider blocked this request|flagged by its safety system|PROHIBITED_CONTENT|content[_ -]?filter|content[_ -]?policy/i.test(
      errorMessage,
    );
  const canReconnect =
    !isProviderContentBlocked &&
    !!onReconnect &&
    isNetworkStreamError(displayError);

  const isPaidUser = subscription !== "free";
  // The server message and resetTimestamp describe the subscription cycle,
  // while the spending limit resets each calendar month.
  const isSpendingLimitBlock =
    isRateLimitError && isPaidUser && capReason === "extra_usage_cap";
  const canUpgrade =
    billingEnabled && shouldShowUpgradeCta({ subscription, capReason });
  const extraUsageCta = billingEnabled
    ? getExtraUsageLimitCta({ subscription, capReason })
    : null;
  const limitType = getLimitTypeForCapReason(capReason);
  const isConcurrencyLimit = limitType === "concurrency";
  const upgradeCtaText =
    subscription === "free" &&
    (limitType === "daily_requests" || limitType === "free_monthly")
      ? "Keep going"
      : "Upgrade Plan";
  const isSuspensionError = metadata?.suspensionCategory !== undefined;
  const paidDailyFreeAllowance =
    metadata?.paidDailyFreeAllowance &&
    typeof metadata.paidDailyFreeAllowance === "object"
      ? (metadata.paidDailyFreeAllowance as Record<string, unknown>)
      : undefined;
  const canUsePaidDailyFreeAllowance =
    isRateLimitError &&
    paidDailyFreeAllowance?.type === "paid_daily_free_allowance" &&
    paidDailyFreeAllowance.available === true;
  // The allowance exists but the user picked a specific model; switching to
  // Auto is all it takes, so say so instead of showing a dead end.
  const allowanceNeedsAutoModel =
    isRateLimitError &&
    paidDailyFreeAllowance?.type === "paid_daily_free_allowance" &&
    paidDailyFreeAllowance.available === false &&
    paidDailyFreeAllowance.unavailableReason === "unsupported_model";
  const switchToAutoCtaText = "Switch to Auto and continue";
  const paidDailyFreeAllowanceCtaText = getPaidDailyFreeAllowanceCtaText(mode);
  const allowanceCostRemaining =
    typeof paidDailyFreeAllowance?.costRemainingDollars === "number"
      ? paidDailyFreeAllowance.costRemainingDollars
      : undefined;
  const isAddCredits = extraUsageCta?.analyticsText === "Add Credits";
  const shouldFocusPaidAllowanceActions =
    (canUsePaidDailyFreeAllowance || allowanceNeedsAutoModel) && isAddCredits;
  const showRateLimitRetry = !shouldFocusPaidAllowanceActions;
  const showRateLimitUsage =
    !shouldFocusPaidAllowanceActions && !isConcurrencyLimit;
  const showUpgrade = canUpgrade && !shouldFocusPaidAllowanceActions;
  // The purchase below funds a personal balance, which Team chats never spend.
  // Team credits are bought from the team's own Extra Usage settings.
  const isDirectAddCredits = isAddCredits && subscription !== "team";
  const isPaymentRecovery = capReason === "auto_reload_failed";
  const extraUsageCtaText = isDirectAddCredits
    ? "Add $15 and continue"
    : isPaymentRecovery
      ? "Update card and retry"
      : extraUsageCta?.label;
  const recommendedPurchaseAmountDollars =
    getRecommendedExtraUsagePurchaseAmount(
      getApproximateWeeklyExtraUsageSpend(
        extraUsageSettings?.monthlySpentDollars,
      ),
    );

  // Retry the stopped task once after returning from an extra-usage purchase
  // or payment update. The decision is guarded per chat so a flag that comes
  // back on the URL after a failed retry cannot fire the retry in a loop.
  useEffect(() => {
    let storage: Storage | null = null;
    try {
      storage = window.sessionStorage;
    } catch {
      storage = null;
    }
    const decision = decideExtraUsageResumeRetry({
      href: window.location.href,
      storage,
    });
    if (!decision.flagged) return;

    window.history.replaceState(window.history.state, "", decision.nextUrl);
    captureAuthenticatedEvent("extra_usage_resume_retry", {
      source: decision.source,
      retried: decision.retry,
      ...(decision.retry ? {} : { skipped_reason: decision.reason }),
      cap_reason: capReason,
    });
    if (decision.retry) onRetry({ source: "extra_usage_resume" });
  }, [onRetry, capReason]);

  const handlePurchaseCredits = async (amountDollars: number) => {
    setIsPurchasing(true);
    try {
      const checkoutAttemptId = newCheckoutAttemptId();
      const result = await createPurchaseSession({
        amountDollars,
        baseUrl: window.location.origin,
        checkoutAttemptId,
        returnPath: getCurrentReturnPath(),
        // Desktop finishes checkout in the system browser. Its return page
        // must not retry this chat there; the app offers Continue instead.
        resumeAfterPurchase: !isTauriEnvironment(),
        enableExtraUsageAfterPurchase: true,
      });

      if (!result.url) {
        toast.error(result.error || "Failed to create checkout session");
        return;
      }

      captureAuthenticatedEvent(
        PAID_FUNNEL_EVENTS.addCreditCheckoutStarted,
        paidFunnelProperties({
          checkout_attempt_id: checkoutAttemptId,
          checkout_type: "extra_usage_purchase",
          surface: "message_error_state",
          source: "rate_limit_error",
          amount_dollars: amountDollars,
          stripe_checkout_session_id: result.checkoutSessionId,
        }),
      );
      if (
        await openCreditCheckout(result.url, {
          nextStep: "Finish paying there, then select Continue here.",
        })
      ) {
        setShowBuyDialog(false);
        setCheckoutOpenedInBrowser(true);
      }
    } catch (error) {
      console.error("Failed to purchase credits:", error);
      toast.error("Failed to purchase credits");
    } finally {
      setIsPurchasing(false);
    }
  };

  const handleUpdatePaymentMethod = async () => {
    setIsUpdatingPayment(true);
    try {
      const returnUrl = new URL(window.location.href);
      returnUrl.searchParams.set("extra-usage-payment-retry", "true");
      const result = await createBillingPortalSession({
        flow: "payment_method",
        baseUrl: returnUrl.toString(),
      });

      if (!result.url) {
        toast.error(result.error || "Failed to open billing portal");
        return;
      }

      window.location.href = result.url;
    } catch (error) {
      console.error("Failed to update payment method:", error);
      toast.error("Failed to open billing portal");
    } finally {
      setIsUpdatingPayment(false);
    }
  };

  useEffect(() => {
    if (!isRateLimitError || !showUpgrade || upgradeImpressionRef.current)
      return;

    upgradeImpressionRef.current = true;
    captureUpgradeCtaImpression({
      surface: "message_error_state",
      source: "rate_limit_error",
      from_tier: subscription,
      cap_reason: capReason,
      limit_type: limitType,
      cta_text: upgradeCtaText,
    });
  }, [
    capReason,
    isRateLimitError,
    limitType,
    showUpgrade,
    subscription,
    upgradeCtaText,
  ]);

  useEffect(() => {
    if (
      !isRateLimitError ||
      !isPaidUser ||
      !extraUsageCta ||
      addCreditImpressionRef.current
    ) {
      return;
    }

    addCreditImpressionRef.current = true;
    captureAddCreditCtaImpression({
      surface: "message_error_state",
      source: "rate_limit_error",
      from_tier: subscription,
      cap_reason: capReason,
      cta_text: extraUsageCtaText ?? extraUsageCta.analyticsText,
    });
  }, [
    capReason,
    extraUsageCta,
    extraUsageCtaText,
    isPaidUser,
    isRateLimitError,
    subscription,
  ]);

  useEffect(() => {
    if (
      (!canUsePaidDailyFreeAllowance && !allowanceNeedsAutoModel) ||
      paidDailyFreeAllowanceImpressionRef.current
    ) {
      return;
    }

    paidDailyFreeAllowanceImpressionRef.current = true;
    capturePaidDailyFreeAllowanceImpression({
      surface: "message_error_state",
      source: "rate_limit_error",
      from_tier: subscription,
      cap_reason: capReason,
      cta_text: allowanceNeedsAutoModel
        ? switchToAutoCtaText
        : paidDailyFreeAllowanceCtaText,
      allowance_unavailable_reason: paidDailyFreeAllowance?.unavailableReason,
      allowance_requests_today: paidDailyFreeAllowance?.requestsUsed,
      allowance_cost_remaining_dollars:
        paidDailyFreeAllowance?.costRemainingDollars,
    });
  }, [
    canUsePaidDailyFreeAllowance,
    allowanceNeedsAutoModel,
    capReason,
    paidDailyFreeAllowance,
    paidDailyFreeAllowanceCtaText,
    subscription,
  ]);

  return (
    <div
      className={
        isProviderContentBlocked
          ? "bg-amber-500/10 border border-amber-500/25 rounded-lg p-3"
          : "bg-destructive/10 border border-destructive/20 rounded-lg p-3"
      }
    >
      <div
        className={
          isProviderContentBlocked
            ? "text-foreground text-sm mb-2"
            : "text-destructive text-sm mb-2"
        }
      >
        {isSpendingLimitBlock ? (
          <p>
            You&apos;ve reached your monthly extra usage spending limit.{" "}
            {SPENDING_LIMIT_EXPLANATION}
          </p>
        ) : isRateLimitError ? (
          <MemoizedMarkdown content={errorMessage} />
        ) : isProviderContentBlocked ? (
          <>
            <p>{errorMessage}</p>
            <p className="text-xs text-muted-foreground mt-1">
              Retrying with the same conversation usually fails again.
            </p>
          </>
        ) : (
          <p>{errorMessage}</p>
        )}
        {canReconnect && !isSuspensionError && (
          // Reconnect only reattaches to the stream; it neither starts work nor
          // confirms what the run did while this page was disconnected.
          <p
            id={reconnectHelpId}
            className="text-xs text-muted-foreground mt-1"
          >
            Reconnect returns to this stream.{" "}
            {mode === "agent"
              ? "Retry checks for an active Agent run, then continues saved work if that run ended."
              : "Retry starts a new attempt."}
          </p>
        )}
        {isRateLimitError && !isSpendingLimitBlock && timeRemaining > 0 && (
          <p className="text-xs text-muted-foreground mt-1">
            {countdownLabel} {formatCountdown(timeRemaining)}
          </p>
        )}
        {canUsePaidDailyFreeAllowance && (
          <p className="text-xs text-muted-foreground mt-2">
            Your paid-plan limit is used up, but you still have
            {allowanceCostRemaining !== undefined
              ? ` up to $${allowanceCostRemaining.toFixed(2)}`
              : " some"}{" "}
            of free usage today. Continue this request in{" "}
            {mode === "agent"
              ? "Agent"
              : mode === "ask"
                ? "Ask"
                : "the current"}{" "}
            mode with our low-cost model. The daily allowance resets at midnight
            UTC.
          </p>
        )}
        {allowanceNeedsAutoModel && (
          <p className="text-xs text-muted-foreground mt-2">
            Your paid-plan limit is used up, but you still get some free usage
            today on Auto. Switch to Auto to continue this request with our
            low-cost model. The daily allowance resets at midnight UTC.
          </p>
        )}
      </div>
      <div className="flex gap-2 flex-wrap">
        {isRateLimitError ? (
          <>
            {checkoutOpenedInBrowser ? (
              <Button variant="default" size="sm" onClick={() => onRetry()}>
                Continue
              </Button>
            ) : (
              showRateLimitRetry && (
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => onRetry()}
                  disabled={timeRemaining > 0 && !isPaidUser}
                >
                  {timeRemaining > 0 && !isPaidUser
                    ? `Try again in ${formatCountdown(timeRemaining)}`
                    : "Try Again"}
                </Button>
              )
            )}
            {showRateLimitUsage && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => openSettingsDialog("Usage")}
              >
                View Usage
              </Button>
            )}
            {extraUsageCta && (
              <Button
                variant={
                  isAddCredits && !checkoutOpenedInBrowser
                    ? "default"
                    : "outline"
                }
                size="sm"
                disabled={isPurchasing || isUpdatingPayment}
                onClick={() => {
                  captureAddCreditCtaClick({
                    surface: "message_error_state",
                    source: "rate_limit_error",
                    from_tier: subscription,
                    cap_reason: capReason,
                    cta_text: extraUsageCtaText ?? extraUsageCta.analyticsText,
                  });
                  if (isDirectAddCredits) {
                    setShowBuyDialog(true);
                  } else if (isPaymentRecovery) {
                    void handleUpdatePaymentMethod();
                  } else {
                    openSettingsDialog(extraUsageCta.settingsTab);
                  }
                }}
              >
                {isUpdatingPayment ? "Opening billing..." : extraUsageCtaText}
              </Button>
            )}
            {canUsePaidDailyFreeAllowance && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  capturePaidDailyFreeAllowanceClick({
                    surface: "message_error_state",
                    source: "rate_limit_error",
                    from_tier: subscription,
                    cap_reason: capReason,
                    cta_text: paidDailyFreeAllowanceCtaText,
                    allowance_requests_today:
                      paidDailyFreeAllowance?.requestsUsed,
                    allowance_cost_remaining_dollars:
                      paidDailyFreeAllowance?.costRemainingDollars,
                  });
                  onRetry({
                    limitRescue: { type: "paid_daily_free_allowance" },
                  });
                }}
              >
                {paidDailyFreeAllowanceCtaText}
              </Button>
            )}
            {allowanceNeedsAutoModel && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  capturePaidDailyFreeAllowanceClick({
                    surface: "message_error_state",
                    source: "rate_limit_error",
                    from_tier: subscription,
                    cap_reason: capReason,
                    cta_text: switchToAutoCtaText,
                    allowance_unavailable_reason:
                      paidDailyFreeAllowance?.unavailableReason,
                  });
                  setSelectedModel("auto");
                  onRetry({
                    limitRescue: { type: "paid_daily_free_allowance" },
                    selectedModel: "auto",
                  });
                }}
              >
                {switchToAutoCtaText}
              </Button>
            )}
            {showUpgrade && (
              <Button
                variant={isAddCredits ? "outline" : "default"}
                size="sm"
                onClick={() =>
                  redirectToPricing({
                    surface: "message_error_state",
                    source: "rate_limit_error",
                    from_tier: subscription,
                    reason: capReason,
                    limit_type: limitType,
                    cta_text: upgradeCtaText,
                  })
                }
              >
                {upgradeCtaText}
              </Button>
            )}
          </>
        ) : isProviderContentBlocked ? (
          <Button variant="outline" size="sm" onClick={() => startNewChat()}>
            New Task
          </Button>
        ) : (
          <>
            {isSuspensionError ? (
              <Button
                variant="default"
                size="sm"
                onClick={() =>
                  window.open(
                    "https://help.hackerai.co/",
                    "_blank",
                    "noopener,noreferrer",
                  )
                }
              >
                Contact Support
              </Button>
            ) : (
              <>
                {canReconnect && (
                  <Button
                    variant="default"
                    size="sm"
                    onClick={onReconnect}
                    aria-describedby={reconnectHelpId}
                  >
                    Reconnect
                  </Button>
                )}
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => onRetry()}
                  aria-describedby={canReconnect ? reconnectHelpId : undefined}
                >
                  Retry
                </Button>
              </>
            )}
          </>
        )}
      </div>
      <BuyExtraUsageDialog
        open={showBuyDialog}
        onOpenChange={setShowBuyDialog}
        onPurchase={handlePurchaseCredits}
        isLoading={isPurchasing}
        recommendedAmountDollars={recommendedPurchaseAmountDollars}
        title="Add credits and continue"
        description={
          isTauriEnvironment()
            ? "Choose how much extra usage to add. Checkout opens in your browser. Once payment succeeds, select Continue here."
            : "Choose how much extra usage to add. Your stopped task will retry after payment succeeds."
        }
      />
    </div>
  );
};
