"use client";

import { useState, useEffect, useLayoutEffect, useRef } from "react";
import dynamic from "next/dynamic";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { Button } from "@/components/ui/button";
import { useGlobalState } from "@/app/contexts/GlobalState";
import { useBillingEnabled } from "@/app/contexts/BillingAvailability";
import { redirectToPricing } from "@/app/hooks/usePricingDialog";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { usePentestgptMigration } from "@/app/hooks/usePentestgptMigration";
import {
  ArrowDownCircle,
  CalendarClock,
  X,
  ChevronDown,
  Loader2,
  PauseCircle,
  Play,
  Sparkle,
  Undo2,
} from "lucide-react";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import {
  proFeatures,
  proPlusFeatures,
  ultraFeatures,
  teamFeatures,
} from "@/lib/pricing/features";
import { PRICING } from "@/lib/pricing/config";

const UpgradeConfirmationDialog = dynamic(
  () => import("./UpgradeConfirmationDialog"),
  { ssr: false },
);
const DeleteAccountDialog = dynamic(() => import("./DeleteAccountDialog"), {
  ssr: false,
});
const CancelSubscriptionDialog = dynamic(
  () => import("./CancelSubscriptionDialog"),
  { ssr: false },
);
import {
  getSubscriptionCancellationStatus,
  keepSubscription,
  redirectToBillingPortal as openBillingPortal,
  resumeSubscription,
} from "@/lib/billing/client";
import type {
  BillingPortalFlow,
  ScheduledDowngradeSubscriptionResult,
  PauseSubscriptionResult,
  SubscriptionCancellationStatus,
} from "@/lib/billing/api-types";
import type { SubscriptionTier } from "@/types";
import { BillingRecoveryPanel } from "./BillingRecoveryPanel";
import { reloadWithEntitlementRefresh } from "@/lib/auth/entitlement-refresh-navigation";
import {
  clearResumePaymentMarker,
  createResumePaymentMarker,
  readResumePaymentMarker,
  resumePaymentMarkerMatches,
  storeResumePaymentMarker,
} from "@/lib/auth/resume-payment-marker";

type AccountCancellationStatus = SubscriptionCancellationStatus & {
  subscription: SubscriptionTier;
  billingScope: string;
  statusUnavailable?: boolean;
};

function formatCancellationDate(currentPeriodEnd?: number) {
  if (!currentPeriodEnd) return null;

  return new Intl.DateTimeFormat(undefined, {
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(new Date(currentPeriodEnd));
}

function getPlanDisplayName(tier: SubscriptionTier | undefined) {
  switch (tier) {
    case "ultra":
      return "Ultra";
    case "team":
      return "Team";
    case "pro-plus":
      return "Pro+";
    case "pro":
      return "Pro";
    default:
      return "paid";
  }
}

function formatRenewalPrice(status: AccountCancellationStatus | null) {
  if (
    status?.cancelAtPeriodEnd ||
    status?.renewalAmountDollars === undefined ||
    !status.renewalCurrency ||
    !status.renewalInterval
  ) {
    return null;
  }

  const amount = new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: status.renewalCurrency.toUpperCase(),
    maximumFractionDigits: Number.isInteger(status.renewalAmountDollars)
      ? 0
      : 2,
  }).format(status.renewalAmountDollars);
  const intervalCount = status.renewalIntervalCount ?? 1;
  const interval =
    intervalCount === 1
      ? status.renewalInterval
      : `${intervalCount} ${status.renewalInterval}s`;
  return `${amount} every ${interval}`;
}

interface AccountTabProps {
  /** Pre-resolved team admin status from SettingsDialog to avoid a duplicate role check. */
  teamAdminOverride?: boolean;
}

const AccountTab = ({ teamAdminOverride }: AccountTabProps = {}) => {
  const { user, organizationId, role, roles } = useAuth();
  const billingScope = `${user?.id ?? ""}:${organizationId ?? ""}`;
  const { subscription, setMigrateFromPentestgptDialogOpen } = useGlobalState();
  const [showAnnualSwitch, setShowAnnualSwitch] = useState(false);
  const [showDeleteAccount, setShowDeleteAccount] = useState(false);
  const [hasOpenedDeleteAccount, setHasOpenedDeleteAccount] = useState(false);
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  const [hasOpenedCancelDialog, setHasOpenedCancelDialog] = useState(false);
  const [isKeepingPlan, setIsKeepingPlan] = useState(false);
  // The billing scope whose "Resume now" request is outstanding, so another
  // account or organization never sees that button as pending.
  const [resumingScope, setResumingScope] = useState<string | null>(null);
  const isResumingPlan = resumingScope === billingScope;
  const resumeRunRef = useRef<object | null>(null);
  const [isOpeningBillingPortal, setIsOpeningBillingPortal] = useState(false);
  // Paused plans drop to the free tier, so the pause record is the only
  // signal that a "Resume now" action applies.
  const activePause = useQuery(
    api.subscriptionPauses.getMyActivePause,
    subscription === "free" ? {} : "skip",
  );
  const roleIsAdmin =
    subscription === "team" &&
    (role === "admin" || Boolean(roles?.includes("admin")));
  const [refreshedTeamAdmin, setRefreshedTeamAdmin] = useState<{
    scope: string;
    isAdmin: boolean;
  } | null>(null);

  useEffect(() => {
    if (teamAdminOverride !== undefined || subscription !== "team") return;
    const controller = new AbortController();

    fetch("/api/team/role", { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!controller.signal.aborted && typeof data?.isAdmin === "boolean") {
          setRefreshedTeamAdmin({
            scope: billingScope,
            isAdmin: data.isAdmin,
          });
        }
      })
      .catch(() => {
        // Keep seeded session role on transient error; server routes enforce admin.
      });

    return () => controller.abort();
  }, [teamAdminOverride, subscription, billingScope]);

  const isTeamAdmin =
    subscription === "team" &&
    (teamAdminOverride ??
      (refreshedTeamAdmin?.scope === billingScope
        ? refreshedTeamAdmin.isAdmin
        : roleIsAdmin));
  const [cancellationStatus, setCancellationStatus] =
    useState<AccountCancellationStatus | null>(null);
  const { isMigrating } = usePentestgptMigration();

  // For individual plans (pro/pro-plus/ultra), user always has billing access
  // For team plans, only admins can manage billing
  const billingEnabled = useBillingEnabled();
  // Without Stripe there is no subscription to manage or status to load.
  const canManageBilling =
    billingEnabled &&
    (subscription === "free" ||
      subscription === "pro" ||
      subscription === "pro-plus" ||
      subscription === "ultra" ||
      (subscription === "team" && isTeamAdmin));

  const currentPlanFeatures =
    subscription === "team"
      ? teamFeatures
      : subscription === "pro-plus"
        ? proPlusFeatures
        : proFeatures;
  const hasCurrentCancellationStatus =
    canManageBilling &&
    cancellationStatus?.subscription === subscription &&
    cancellationStatus.billingScope === billingScope;
  const currentCancellationStatus = hasCurrentCancellationStatus
    ? cancellationStatus
    : null;
  const cancellationEndDate = formatCancellationDate(
    currentCancellationStatus?.currentPeriodEnd,
  );
  const renewalPrice = formatRenewalPrice(currentCancellationStatus);
  const noActiveSubscription =
    currentCancellationStatus?.hasActiveSubscription === false;
  const cancellationScheduled =
    currentCancellationStatus?.cancelAtPeriodEnd === true;
  const scheduledPause = cancellationScheduled
    ? (currentCancellationStatus?.pause ?? null)
    : null;
  const pauseResumeDate = formatCancellationDate(scheduledPause?.resumeAt);
  const pendingPlanChange =
    !cancellationScheduled && currentCancellationStatus?.pendingPlanChange
      ? currentCancellationStatus.pendingPlanChange
      : null;
  const pendingPlanChangeDate = formatCancellationDate(
    pendingPlanChange?.effectiveAt,
  );
  const pendingPlanChangeName = getPlanDisplayName(
    pendingPlanChange?.targetTier,
  );
  const pausedPlan =
    subscription === "free" &&
    activePause &&
    activePause.status !== "scheduled" &&
    activePause.status !== "canceled"
      ? activePause
      : null;
  const pausedPlanResumeDate = formatCancellationDate(pausedPlan?.resumeAt);
  const pastDueStatus =
    currentCancellationStatus?.subscriptionStatus === "past_due" ||
    currentCancellationStatus?.subscriptionStatus === "unpaid"
      ? currentCancellationStatus.subscriptionStatus
      : null;
  const isCheckingCancellationStatus =
    canManageBilling && !hasCurrentCancellationStatus;

  useEffect(() => {
    if (!canManageBilling || hasCurrentCancellationStatus) return;

    let ignore = false;

    getSubscriptionCancellationStatus()
      .then((status) => {
        if (!ignore)
          setCancellationStatus({ ...status, subscription, billingScope });
      })
      .catch((error) => {
        if (!ignore) {
          console.warn(
            "Failed to load subscription cancellation status",
            error,
          );
          setCancellationStatus({
            subscription,
            billingScope,
            hasActiveSubscription: false,
            cancelAtPeriodEnd: false,
            statusUnavailable: true,
          });
        }
      });

    return () => {
      ignore = true;
    };
  }, [
    canManageBilling,
    hasCurrentCancellationStatus,
    subscription,
    billingScope,
  ]);

  const redirectToBillingPortal = async (flow?: BillingPortalFlow) => {
    if (isOpeningBillingPortal) return;
    setIsOpeningBillingPortal(true);
    try {
      const url =
        flow === "payment_method"
          ? await openBillingPortal(flow, {
              renewalInvoiceId: currentCancellationStatus?.latestInvoiceId,
            })
          : await openBillingPortal(flow);
      window.location.href = url;
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to open billing portal",
      );
      setIsOpeningBillingPortal(false);
    }
  };

  const checkBilling = async () => {
    const status = await getSubscriptionCancellationStatus({ fresh: true });
    setCancellationStatus({ ...status, subscription, billingScope });
    return status;
  };

  const handleCancelSubscription = () => {
    setHasOpenedCancelDialog(true);
    setShowCancelDialog(true);
  };

  const handleCancellationCompleted = ({
    cancelAtPeriodEnd,
    currentPeriodEnd,
  }: {
    cancelAtPeriodEnd: boolean;
    currentPeriodEnd?: number;
  }) => {
    setCancellationStatus({
      subscription,
      billingScope,
      hasActiveSubscription: cancelAtPeriodEnd,
      cancelAtPeriodEnd,
      currentPeriodEnd: cancelAtPeriodEnd ? currentPeriodEnd : undefined,
    });
  };

  const handlePauseScheduled = (result: PauseSubscriptionResult) => {
    setCancellationStatus({
      ...(currentCancellationStatus ?? {}),
      subscription,
      billingScope,
      hasActiveSubscription: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: result.pauseEffectiveAt,
      pause: {
        months: result.months,
        pauseEffectiveAt: result.pauseEffectiveAt,
        resumeAt: result.resumeAt,
      },
    });
  };

  const handleDowngradeScheduled = (
    result: ScheduledDowngradeSubscriptionResult,
  ) => {
    setCancellationStatus({
      ...(currentCancellationStatus ?? {}),
      subscription,
      billingScope,
      hasActiveSubscription: true,
      cancelAtPeriodEnd: false,
      pendingPlanChange: {
        targetTier: result.toTier,
        targetPlan: result.toPlan,
        targetAmountDollars: result.targetAmountDollars,
        currency: result.currency,
        effectiveAt: result.effectiveAt,
      },
    });
  };

  const handleKeepPlan = async () => {
    if (isKeepingPlan) return;

    const wasPause = Boolean(scheduledPause);
    const wasPlanChange = Boolean(pendingPlanChange);
    setIsKeepingPlan(true);
    try {
      const result = await keepSubscription();
      setCancellationStatus({
        ...(currentCancellationStatus ?? {}),
        subscription,
        billingScope,
        hasActiveSubscription: true,
        cancelAtPeriodEnd: result.cancelAtPeriodEnd,
        currentPeriodEnd: result.currentPeriodEnd,
        pause: undefined,
        pendingPlanChange: undefined,
      });
      toast.success(
        wasPause
          ? "Pause canceled. Your plan will renew as usual."
          : wasPlanChange
            ? "Plan change canceled. Your current plan will renew as usual."
            : "Cancellation removed. Your plan will renew as usual.",
      );
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to keep plan active",
      );
    } finally {
      setIsKeepingPlan(false);
    }
  };

  // A "Resume now" request belongs to the account, organization and mounted
  // view that started it. Ending any of those abandons it: its late result
  // must not navigate, write or clear a payment marker, toast or reload.
  // Layout timing invalidates it in the same commit that shows the new scope.
  useLayoutEffect(
    () => () => {
      resumeRunRef.current = null;
      setResumingScope(null);
    },
    [billingScope],
  );

  // Returning from Stripe with the browser's back button can restore this page
  // from the back/forward cache with the button still pending.
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      resumeRunRef.current = null;
      setResumingScope(null);
    };
    window.addEventListener("pageshow", handlePageShow);
    return () => window.removeEventListener("pageshow", handlePageShow);
  }, []);

  // After paying the restart invoice, the session still carries Free
  // entitlements. Refresh once the pause record clears, which can happen after
  // the return (remount or back/forward restore) while Stripe's webhook is
  // still processing. The marker is consumed before reloading so the refreshed
  // page cannot loop, and only by the check that removes it, so concurrent
  // checks refresh at most once.
  const userId = user?.id;
  useEffect(() => {
    if (!userId) return;
    const marker = readResumePaymentMarker();
    if (marker === null) return;
    if (subscription !== "free") {
      clearResumePaymentMarker();
      return;
    }
    let current = true;
    void resumePaymentMarkerMatches(marker, billingScope).then((matches) => {
      // Another account seen in this tab ends that payment's refresh, even
      // if this view has since changed.
      if (!matches) {
        clearResumePaymentMarker(marker);
        return;
      }
      // undefined is still loading; a remaining pause means the invoice is
      // unpaid or not yet processed. A newer check owns any later change.
      if (!current || activePause !== null) return;
      if (clearResumePaymentMarker(marker)) reloadWithEntitlementRefresh();
    });
    return () => {
      current = false;
    };
  }, [userId, billingScope, subscription, activePause]);

  const handleResumePlan = async () => {
    if (resumeRunRef.current !== null) return;

    const run = {};
    const scope = billingScope;
    const isCurrent = () => resumeRunRef.current === run;
    resumeRunRef.current = run;
    // Only this record may be cleared later, never one written after it.
    const markerAtStart = readResumePaymentMarker();
    setResumingScope(scope);
    try {
      const result = await resumeSubscription();
      if (!isCurrent()) return;
      if (!result.resumed) {
        // Stripe's hosted invoice shows the price and handles bank approval
        // or a different card. Access returns only once that invoice is paid.
        const marker = userId ? await createResumePaymentMarker(scope) : null;
        if (!isCurrent()) return;
        if (marker) storeResumePaymentMarker(marker);
        window.location.href = result.paymentUrl;
        return;
      }
      toast.success(
        result.alreadyActive
          ? "Your plan is already active. Refreshing your account..."
          : "Plan resumed. Refreshing your account...",
      );
      // Entitlements come from the WorkOS session, so reload with the same
      // refresh hint the PentestGPT migration uses.
      if (markerAtStart !== null) clearResumePaymentMarker(markerAtStart);
      reloadWithEntitlementRefresh();
    } catch (error) {
      if (!isCurrent()) return;
      resumeRunRef.current = null;
      setResumingScope(null);
      toast.error(
        error instanceof Error ? error.message : "Failed to resume plan",
      );
    }
  };

  const handleOpenMigrateConfirm = () => {
    if (isMigrating) return;
    setMigrateFromPentestgptDialogOpen(true);
  };

  return (
    <div className="space-y-6 min-h-0">
      <div className="border-b py-2">
        <div className="flex items-center justify-between">
          <div>
            <div className="font-medium">
              {subscription === "ultra"
                ? "HackerAI Ultra"
                : subscription === "team"
                  ? "HackerAI Team"
                  : subscription === "pro-plus"
                    ? "HackerAI Pro+"
                    : subscription === "pro"
                      ? "HackerAI Pro"
                      : billingEnabled
                        ? "Get HackerAI Pro"
                        : "HackerAI Free"}
            </div>
            {renewalPrice && (
              <div className="mt-0.5 text-sm text-muted-foreground">
                Renews at {renewalPrice}
              </div>
            )}
          </div>
          {subscription !== "free" ? (
            canManageBilling ? (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isKeepingPlan}
                  >
                    {isKeepingPlan ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>Keeping...</span>
                      </>
                    ) : (
                      <>
                        <span>Manage</span>
                        <ChevronDown className="h-4 w-4" />
                      </>
                    )}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  {!currentCancellationStatus?.statusUnavailable &&
                    (subscription === "pro" || subscription === "pro-plus") && (
                      <>
                        <DropdownMenuItem
                          onClick={() =>
                            redirectToPricing({
                              surface: "account_tab_manage_menu",
                              source: "account_settings",
                              from_tier: subscription,
                              cta_text: "Upgrade plan",
                            })
                          }
                        >
                          <Sparkle className="h-4 w-4" />
                          <span>Upgrade plan</span>
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                      </>
                    )}
                  {cancellationScheduled ? (
                    <>
                      <DropdownMenuItem disabled>
                        {scheduledPause ? (
                          <PauseCircle className="h-4 w-4" />
                        ) : (
                          <CalendarClock className="h-4 w-4" />
                        )}
                        <span>
                          {scheduledPause
                            ? "Pause scheduled"
                            : "Cancellation scheduled"}
                        </span>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onClick={handleKeepPlan}
                        disabled={isKeepingPlan}
                      >
                        {isKeepingPlan ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Undo2 className="h-4 w-4" />
                        )}
                        <span>
                          {scheduledPause ? "Cancel pause" : "Keep plan"}
                        </span>
                      </DropdownMenuItem>
                    </>
                  ) : pendingPlanChange ? (
                    <>
                      <DropdownMenuItem disabled>
                        <ArrowDownCircle className="h-4 w-4" />
                        <span>{`Switching to ${pendingPlanChangeName}`}</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={handleKeepPlan}
                        disabled={isKeepingPlan}
                      >
                        {isKeepingPlan ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Undo2 className="h-4 w-4" />
                        )}
                        <span>Keep current plan</span>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        onClick={handleCancelSubscription}
                      >
                        <X className="h-4 w-4" />
                        <span>Cancel subscription</span>
                      </DropdownMenuItem>
                    </>
                  ) : currentCancellationStatus?.statusUnavailable ? (
                    <DropdownMenuItem disabled>
                      <CalendarClock className="h-4 w-4" />
                      <span>Subscription status unavailable</span>
                    </DropdownMenuItem>
                  ) : noActiveSubscription ? (
                    <DropdownMenuItem disabled>
                      <CalendarClock className="h-4 w-4" />
                      <span>No active subscription</span>
                    </DropdownMenuItem>
                  ) : isCheckingCancellationStatus ? (
                    <DropdownMenuItem disabled>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Checking subscription</span>
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={handleCancelSubscription}
                    >
                      <X className="h-4 w-4" />
                      <span>Cancel subscription</span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null
          ) : billingEnabled ? (
            <Button
              type="button"
              variant="default"
              size="sm"
              onClick={() =>
                redirectToPricing({
                  surface: "account_tab",
                  source: "account_settings",
                  from_tier: subscription,
                  cta_text: "Upgrade",
                })
              }
            >
              Upgrade
            </Button>
          ) : null}
        </div>

        {cancellationScheduled && scheduledPause && (
          <div className="mt-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
            <span className="font-medium text-foreground">
              Pause scheduled.
            </span>{" "}
            {cancellationEndDate
              ? `Your plan stays active until ${cancellationEndDate}.`
              : "Your plan stays active until the end of the current billing period."}{" "}
            {pauseResumeDate
              ? `Billing pauses after that and resumes automatically on ${pauseResumeDate}.`
              : `Billing pauses after that for ${scheduledPause.months} month${scheduledPause.months === 1 ? "" : "s"}.`}
          </div>
        )}

        {pendingPlanChange && (
          <div className="mt-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
            <span className="font-medium text-foreground">
              {`Switching to ${pendingPlanChangeName}.`}
            </span>{" "}
            {pendingPlanChangeDate
              ? `Your current plan stays active until ${pendingPlanChangeDate}, then renews as ${pendingPlanChangeName}.`
              : `Your current plan stays active until your renewal, then switches to ${pendingPlanChangeName}.`}
          </div>
        )}

        {cancellationScheduled && !scheduledPause && (
          <div className="mt-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
            <span className="font-medium text-foreground">
              Cancellation scheduled.
            </span>{" "}
            {cancellationEndDate
              ? `Your plan stays active until ${cancellationEndDate}.`
              : "Your plan stays active until the end of the current billing period."}
          </div>
        )}

        {pausedPlan && (
          <div
            role="status"
            className="mt-3 flex flex-col gap-3 rounded-md border border-border bg-muted/40 px-3 py-3 text-sm md:flex-row md:items-center md:justify-between"
          >
            <div className="flex min-w-0 items-start gap-3">
              <PauseCircle
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
              />
              <div className="text-muted-foreground">
                <span className="font-medium text-foreground">
                  {`Your ${getPlanDisplayName(pausedPlan.subscriptionTier)} plan is paused.`}
                </span>{" "}
                {pausedPlan.status === "resume_failed"
                  ? "We couldn't restart it with your saved card. Resume to approve the payment or use a different card."
                  : pausedPlanResumeDate
                    ? `It resumes automatically on ${pausedPlanResumeDate}. Resume sooner anytime.`
                    : "It resumes automatically on the scheduled date. Resume sooner anytime."}
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="ml-7 shrink-0 self-start md:ml-0 md:self-auto"
              disabled={isResumingPlan}
              onClick={() => void handleResumePlan()}
            >
              {isResumingPlan ? (
                <>
                  <Loader2
                    aria-hidden="true"
                    className="h-4 w-4 animate-spin"
                  />
                  Opening…
                </>
              ) : (
                <>
                  <Play aria-hidden="true" className="h-4 w-4" />
                  Resume now
                </>
              )}
            </Button>
          </div>
        )}

        {currentCancellationStatus?.statusUnavailable && (
          <p role="status" className="mt-3 text-sm text-muted-foreground">
            We couldn&apos;t determine your current subscription. Use Payment →
            Manage to review billing, or contact support.
          </p>
        )}

        {currentCancellationStatus &&
          (pastDueStatus ||
            currentCancellationStatus.checkoutRequiresReview) && (
            <div className="mt-3">
              <BillingRecoveryPanel
                key={`${billingScope}:${currentCancellationStatus.latestInvoiceId ?? "review"}`}
                status={currentCancellationStatus}
                subscription={subscription}
                surface="account_settings"
                scopeKey={billingScope}
                onCheck={checkBilling}
              />
            </div>
          )}

        {canManageBilling &&
          currentCancellationStatus?.canSwitchToAnnual &&
          (subscription === "pro" ||
            subscription === "pro-plus" ||
            subscription === "ultra") && (
            <div className="mt-4">
              <Button
                variant="outline"
                onClick={() => setShowAnnualSwitch(true)}
              >
                Switch to annual
              </Button>
              <p className="mt-2 text-sm text-muted-foreground">
                ${PRICING[subscription].yearly * 12} billed annually. Review
                your credit and amount due before confirming.
              </p>
              {showAnnualSwitch && (
                <UpgradeConfirmationDialog
                  key={billingScope}
                  isOpen
                  onClose={() => setShowAnnualSwitch(false)}
                  planName={getPlanDisplayName(subscription)}
                  price={PRICING[subscription].yearly * 12}
                  targetPlan={`${subscription}-yearly-plan`}
                  annualSwitch
                  source="annual_switch"
                  surface="account_settings"
                />
              )}
            </div>
          )}

        <div className="mt-2 rounded-lg bg-transparent px-0">
          <span className="text-sm font-semibold inline-block pb-4">
            {subscription === "ultra"
              ? "Thanks for subscribing to Ultra! Your plan includes everything in Pro, plus:"
              : subscription === "team"
                ? "Thanks for subscribing to Team! Your plan includes:"
                : subscription === "pro-plus"
                  ? "Thanks for subscribing to Pro+! Your plan includes everything in Pro, plus:"
                  : subscription === "pro"
                    ? "Thanks for subscribing to Pro! Your plan includes:"
                    : "Get everything in Free, and more."}
          </span>
          <ul className="mb-2 flex flex-col gap-5">
            {(subscription === "ultra"
              ? ultraFeatures
              : currentPlanFeatures
            ).map((feature, index) => (
              <li key={index} className="relative">
                <div className="flex justify-start gap-3.5">
                  <feature.icon className="mt-0.5 h-5 w-5 shrink-0" />
                  <span className="font-normal">{feature.text}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>

      {subscription === "free" && (
        <div className="border-b pb-6">
          <div className="flex items-center justify-between py-3">
            <div>
              <div className="font-medium">Migrate from PentestGPT</div>
              <div className="text-sm text-muted-foreground mt-1">
                Transfer your active PentestGPT subscription
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleOpenMigrateConfirm}
              disabled={isMigrating}
            >
              {isMigrating ? "Migrating..." : "Migrate"}
            </Button>
          </div>
        </div>
      )}

      {canManageBilling &&
        (subscription !== "free" ||
          currentCancellationStatus?.billingAccountAvailable ||
          currentCancellationStatus?.statusUnavailable) && (
          <div>
            <div className="space-y-4">
              <div className="flex items-center justify-between py-3">
                <div>
                  <div className="font-medium">Payment</div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={
                    isOpeningBillingPortal || isCheckingCancellationStatus
                  }
                  onClick={() =>
                    void redirectToBillingPortal(
                      pastDueStatus &&
                        currentCancellationStatus?.renewalPaymentRequired
                        ? "payment_method"
                        : undefined,
                    )
                  }
                >
                  {pastDueStatus &&
                  currentCancellationStatus?.renewalPaymentRequired
                    ? "Update card"
                    : "Manage"}
                </Button>
              </div>
            </div>
          </div>
        )}

      {/* Delete Account Section */}
      <div>
        <div className="flex items-center justify-between py-3">
          <div>
            <div className="font-medium">Delete account</div>
          </div>
          <Button
            type="button"
            data-testid="delete-account-button"
            variant="destructive"
            size="sm"
            onClick={() => {
              setHasOpenedDeleteAccount(true);
              setShowDeleteAccount(true);
            }}
            aria-label="Delete account"
          >
            Delete
          </Button>
        </div>
      </div>

      {hasOpenedDeleteAccount && (
        <DeleteAccountDialog
          open={showDeleteAccount}
          onOpenChange={setShowDeleteAccount}
        />
      )}

      {hasOpenedCancelDialog && (
        <CancelSubscriptionDialog
          open={showCancelDialog}
          onOpenChange={setShowCancelDialog}
          onCancellationCompleted={handleCancellationCompleted}
          onPauseScheduled={handlePauseScheduled}
          onDowngradeApplied={handleDowngradeScheduled}
        />
      )}
    </div>
  );
};

export { AccountTab };
