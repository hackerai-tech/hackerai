"use client";

import type { AnnualSwitchQuote } from "@/lib/billing/annual-switch";
import type { PendingUltraUpgrade } from "@/lib/billing/api-types";
import { markSubscriptionStatusDirty } from "@/lib/billing/client";
import { PendingUltraUpgradeDialogContent } from "./PendingUltraUpgradeNotice";
import React, { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { X } from "lucide-react";
import { Loader2 } from "lucide-react";
import {
  captureAuthenticatedEvent,
  getPostHogRequestHeaders,
  newCheckoutAttemptId,
} from "@/lib/analytics/client";
import { openSubscriptionCheckout } from "@/app/hooks/useTauri";

interface UpgradeConfirmationDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onExternalCheckoutOpened?: () => void;
  planName: string;
  price: number;
  targetPlan: string;
  quantity?: number;
  annualSwitch?: boolean;
  source?: string;
  surface?: string;
  reason?: string;
  limitType?: string;
}

// Safely validate and format unix seconds into a display date
const isValidUnix = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

const formatUnixDate = (ts?: number) =>
  isValidUnix(ts) ? new Date(ts * 1000).toLocaleDateString() : "";

interface SubscriptionDetails {
  quote?: AnnualSwitchQuote;
  annualAmount?: number;
  billingIntervalChanged?: boolean;
  additionalCredit?: number;
  paymentMethod: string;
  currentPlan: string;
  proratedAmount: number;
  proratedCredit: number;
  totalDue: number;
  currentPeriodStart?: number;
  currentPeriodEnd?: number;
  nextInvoiceDate?: number;
  nextInvoiceAmount?: number;
  quantity?: number;
}

const UpgradeConfirmationDialog: React.FC<UpgradeConfirmationDialogProps> = ({
  isOpen,
  onClose,
  onExternalCheckoutOpened,
  planName,
  price,
  targetPlan,
  quantity,
  annualSwitch = false,
  source,
  surface,
  reason,
  limitType,
}) => {
  const [details, setDetails] = useState<SubscriptionDetails | null>(null);
  // The same Ultra upgrade already awaits payment: resume it, never confirm anew.
  const [pendingUltra, setPendingUltra] = useState<PendingUltraUpgrade | null>(
    null,
  );
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string>("");
  const [checkoutAttemptId, setCheckoutAttemptId] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (!isOpen) {
      setCheckoutAttemptId(null);
      return;
    }

    setCheckoutAttemptId(newCheckoutAttemptId());
    if (annualSwitch)
      captureAuthenticatedEvent("annual_switch_confirmation_viewed", {
        surface,
        target_plan: targetPlan,
      });
  }, [isOpen, targetPlan, annualSwitch, surface]);

  // Back may restore the original, still-busy confirmation dialog from memory.
  useEffect(() => {
    if (!isOpen || !targetPlan.startsWith("ultra-") || annualSwitch) return;
    const refresh = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setConfirming(false);
      setCheckoutAttemptId(newCheckoutAttemptId());
    };
    window.addEventListener("pageshow", refresh);
    return () => window.removeEventListener("pageshow", refresh);
  }, [isOpen, targetPlan, annualSwitch]);

  const endpoint = annualSwitch
    ? "/api/billing/annual-switch"
    : "/api/subscription-details";

  useEffect(() => {
    let active = true;
    setDetails(null);
    setPendingUltra(null);
    const fetchDetails = async () => {
      if (!isOpen || !checkoutAttemptId) return;

      setLoadingDetails(true);
      setError("");
      try {
        // Single API call: preview + current details in one response
        const previewRes = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...getPostHogRequestHeaders(),
          },
          body: JSON.stringify({
            plan: targetPlan,
            confirm: false,
            quantity: quantity,
            checkoutAttemptId,
            source,
            surface,
            reason,
            limitType,
          }),
        });

        const previewData = await previewRes.json().catch(() => ({}));
        if (!active) return;
        if (!previewRes.ok) {
          setError(previewData.error || "Failed to calculate upgrade preview");
          return;
        }
        if (previewData.pendingUltraUpgrade) {
          setPendingUltra(previewData.pendingUltraUpgrade);
          return;
        }

        setDetails({
          quote: previewData.quote,
          annualAmount: previewData.annualAmount,
          billingIntervalChanged: previewData.billingIntervalChanged,
          paymentMethod: previewData.paymentMethod,
          currentPlan: previewData.currentPlan,
          proratedAmount: previewData.proratedAmount ?? price,
          proratedCredit: previewData.proratedCredit,
          totalDue: previewData.totalDue,
          additionalCredit: previewData.additionalCredit || 0,
          currentPeriodStart: previewData.currentPeriodStart,
          currentPeriodEnd: previewData.currentPeriodEnd,
          nextInvoiceDate: previewData.nextInvoiceDate,
          nextInvoiceAmount: previewData.nextInvoiceAmount,
          quantity: previewData.quantity,
        });
      } catch (error) {
        console.error("Error fetching subscription details:", error);
        if (active)
          setError(
            "Unable to load the charge preview. Close and reopen this dialog to try again.",
          );
      } finally {
        if (active) setLoadingDetails(false);
      }
    };

    void fetchDetails();
    return () => {
      active = false;
    };
  }, [
    endpoint,
    isOpen,
    targetPlan,
    price,
    quantity,
    checkoutAttemptId,
    source,
    surface,
    reason,
    limitType,
  ]);

  const proratedCredit = details?.proratedCredit || 0;
  const additionalCredit = (details as any)?.additionalCredit || 0;
  const totalDue = details?.totalDue ?? price;
  const canConfirm = Boolean(
    checkoutAttemptId &&
    details &&
    !loadingDetails &&
    (!annualSwitch || details.quote),
  );

  const handleConfirmPayment = async () => {
    if (!canConfirm || !details) {
      setError("Still preparing checkout details. Please wait a moment.");
      return;
    }

    setConfirming(true);
    setError("");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...getPostHogRequestHeaders(),
        },
        body: JSON.stringify({
          plan: targetPlan,
          confirm: true,
          quantity: quantity,
          checkoutAttemptId,
          source,
          surface,
          reason,
          limitType,
          fromTier: details.currentPlan,
          ...(annualSwitch && { quote: details.quote }),
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        // Handle error without throwing (cleaner console)
        setError(result.error || "Failed to update subscription");
        setConfirming(false);
        return;
      }

      if (result.success) {
        // Subscription updated successfully
        onClose();

        // Redirect with refresh=entitlements to trigger entitlement sync
        setTimeout(() => {
          const url = new URL(window.location.href);
          url.searchParams.set("refresh", "entitlements");
          url.hash = ""; // Remove #pricing hash if present
          window.location.href = url.toString();
        }, 500);
      } else if (result.requiresPayment && result.invoiceUrl) {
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
          setConfirming(false);
          onClose();
          onExternalCheckoutOpened?.();
        }
      } else {
        setError(result.message || "Failed to update subscription");
        setConfirming(false);
      }
    } catch (error) {
      console.error("Error confirming payment:", error);
      setError(
        error instanceof Error
          ? error.message
          : "Failed to update subscription. Please try again.",
      );
      setConfirming(false);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent
        className="!max-w-[600px] !w-[90vw] sm:!w-full !max-h-[90vh] overflow-y-auto"
        showCloseButton={false}
      >
        <div className="flex items-center justify-between mb-6">
          <DialogTitle className="text-2xl font-semibold">
            {pendingUltra
              ? "Finish your Ultra upgrade"
              : "Confirm plan changes"}
          </DialogTitle>
          <button
            onClick={onClose}
            className="text-foreground opacity-50 transition hover:opacity-75"
            aria-label="Close dialog"
          >
            <X className="h-6 w-6" />
          </button>
        </div>

        <div className="space-y-6">
          {pendingUltra ? (
            <PendingUltraUpgradeDialogContent
              key={pendingUltra.invoiceId}
              offer={pendingUltra}
              surface={surface ?? "upgrade_dialog"}
              onClose={onClose}
              onOpenedInBrowser={() => {
                onClose();
                onExternalCheckoutOpened?.();
              }}
            />
          ) : loadingDetails ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
          ) : details ? (
            <>
              {/* Plan Details */}
              <div className="flex items-center justify-between pb-4 border-b">
                <div>
                  <div className="text-lg font-medium">
                    HackerAI {planName} subscription
                    {details?.quantity && details.quantity > 1 && (
                      <span className="text-muted-foreground font-normal">
                        {" "}
                        ({details.quantity} seats)
                      </span>
                    )}
                  </div>
                  <div className="text-sm text-muted-foreground mt-1">
                    {details.billingIntervalChanged
                      ? `$${details.annualAmount?.toFixed(2)} billed annually. The switch takes effect after payment succeeds. Unused monthly time is credited below.`
                      : "When you keep the same billing interval, the upgrade charge is prorated for the time left in your billing period. Additional included usage is prorated for the time until your next monthly allowance refill. Your billing renewal date stays the same; upgrading does not start a fresh full allowance."}
                  </div>
                  {isValidUnix(details?.currentPeriodStart) &&
                    isValidUnix(details?.currentPeriodEnd) && (
                      <div className="text-xs text-muted-foreground mt-1">
                        Current period:{" "}
                        {formatUnixDate(details.currentPeriodStart)} –{" "}
                        {formatUnixDate(details.currentPeriodEnd)}
                      </div>
                    )}
                </div>
                <div className="text-lg font-semibold">
                  ${(details?.proratedAmount ?? price).toFixed(2)}
                </div>
              </div>

              {/* Adjustment - only show if there's a prorated credit */}
              {proratedCredit > 0 && (
                <div className="flex items-start justify-between pb-4 border-b">
                  <div>
                    <div className="text-lg font-medium">Proration credit</div>
                    <div className="text-sm text-muted-foreground mt-1">
                      Credit for unused time on your{" "}
                      {details?.currentPlan || "current"} plan
                    </div>
                  </div>
                  <div className="text-lg font-semibold text-green-600">
                    -${proratedCredit.toFixed(2)}
                  </div>
                </div>
              )}

              {/* Additional credit to balance */}
              {additionalCredit > 0 && (
                <div className="flex items-start justify-between pb-4 border-b">
                  <div>
                    <div className="text-lg font-medium">Credit to balance</div>
                    <div className="text-sm text-muted-foreground mt-1">
                      Excess credit will be added to your account balance
                    </div>
                  </div>
                  <div className="text-lg font-semibold text-green-600">
                    -${additionalCredit.toFixed(2)}
                  </div>
                </div>
              )}

              {/* Total */}
              <div className="flex items-center justify-between pb-6 border-b">
                <div className="text-xl font-semibold">Total due today</div>
                <div className="text-xl font-semibold">
                  ${totalDue.toFixed(2)}
                </div>
              </div>

              {/* Next Invoice Estimate */}
              {isValidUnix(details?.nextInvoiceDate) &&
                typeof details?.nextInvoiceAmount === "number" && (
                  <div className="flex items-center justify-between pb-6 border-b">
                    <div>
                      <div className="text-base font-medium">
                        Next invoice on{" "}
                        {formatUnixDate(details.nextInvoiceDate)}
                      </div>
                      <div className="text-xs text-muted-foreground mt-1">
                        Estimate; subject to changes to your account balance or
                        usage.
                      </div>
                      <div className="text-xs text-muted-foreground mt-1">
                        Included usage refills monthly, including on annually
                        billed plans.
                      </div>
                    </div>
                    <div className="text-base font-semibold">
                      ${Number(details.nextInvoiceAmount).toFixed(2)}
                    </div>
                  </div>
                )}

              {/* Payment Method */}
              {details?.paymentMethod && (
                <div className="flex items-center justify-between pb-6 border-b">
                  <div className="text-base font-medium">Payment Method</div>
                  <div className="text-base">{details.paymentMethod}</div>
                </div>
              )}
            </>
          ) : null}

          {/* Error Message */}
          {error && (
            <div className="p-4 bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-900 rounded-lg">
              <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
            </div>
          )}

          {/* Action Buttons */}
          {!pendingUltra && (
            <div className="flex items-center justify-end gap-3 pt-2">
              <Button
                variant="outline"
                size="lg"
                onClick={onClose}
                disabled={confirming || loadingDetails}
                className="px-8"
              >
                Cancel
              </Button>
              <Button
                variant="default"
                size="lg"
                onClick={handleConfirmPayment}
                disabled={confirming || loadingDetails || !canConfirm}
                className="px-8"
              >
                {confirming ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Processing...
                  </>
                ) : (
                  "Confirm and pay"
                )}
              </Button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default UpgradeConfirmationDialog;
