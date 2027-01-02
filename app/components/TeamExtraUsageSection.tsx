"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { toast } from "sonner";
import { openCreditCheckout } from "@/app/hooks/useTauri";
import { isTeamExtraUsageStatusKey } from "@/lib/billing/team-extra-usage-status";
import {
  AdjustSpendingLimitDialog,
  AutoReloadDialog,
  AutoReloadDisabledAlert,
  BuyExtraUsageDialog,
} from "@/app/components/extra-usage";
import { savedDollarsText } from "@/app/components/extra-usage/saved-dollars";
import {
  captureAddCreditCtaClick,
  captureAddCreditCtaImpression,
  captureAuthenticatedEvent,
  newCheckoutAttemptId,
} from "@/lib/analytics/client";
import {
  PAID_FUNNEL_EVENTS,
  paidFunnelProperties,
} from "@/lib/analytics/paid-funnel";

type Member = {
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  monthlyLimitDollars?: number;
  monthlySpentDollars: number;
  disabled: boolean;
};

type Pool = {
  enabled: boolean;
  balanceDollars: number;
  autoReloadEnabled: boolean;
  autoReloadThresholdDollars?: number;
  autoReloadAmountDollars?: number;
  monthlyCapDollars?: number;
  monthlySpentDollars: number;
  autoReloadDisabledReason?: string;
};

const getUsageColorClass = (percentage: number): string => {
  if (percentage >= 90) return "bg-red-500";
  if (percentage >= 70) return "bg-orange-500";
  return "bg-blue-500";
};

/**
 * Admin-only section inside the Team tab. Shows the team-pool balance and
 * exposes controls to fund the pool, set caps, and manage per-member limits.
 * Mirrors ExtraUsageSection's idiom; data comes from /api/team/extra-usage.
 */
export const TeamExtraUsageSection = () => {
  const { mutate: mutateCache } = useSWRConfig();
  const [pool, setPool] = useState<Pool | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);

  const [showBuyDialog, setShowBuyDialog] = useState(false);
  const [showSpendingLimitDialog, setShowSpendingLimitDialog] = useState(false);
  const [showAutoReloadDialog, setShowAutoReloadDialog] = useState(false);
  const [memberDialog, setMemberDialog] = useState<Member | null>(null);
  const editButtonsRef = useRef(new Map<string, HTMLButtonElement>());
  const editedMemberIdRef = useRef<string | null>(null);
  const capturedBuyCtaImpressionRef = useRef(false);
  const checkoutOpenedInBrowserRef = useRef(false);
  const latestLoadRef = useRef(0);
  const loadsInFlightRef = useRef(0);
  const quietRefreshPendingRef = useRef(false);

  const load = useCallback(
    async ({ quiet = false } = {}): Promise<void> => {
      // A quiet refresh waits for a running load rather than superseding it, so
      // its failure can't discard a save's reload. It runs once that finishes.
      if (quiet && loadsInFlightRef.current > 0) {
        quietRefreshPendingRef.current = true;
        return;
      }
      // A save's reload can overlap a quiet refresh; only the newest applies.
      const loadId = ++latestLoadRef.current;
      const isLatest = () => loadId === latestLoadRef.current;
      loadsInFlightRef.current += 1;
      if (!quiet) {
        setLoading(true);
        setLoadError(false);
      }
      try {
        const res = await fetch("/api/team/extra-usage");
        if (!res.ok) throw new Error(await res.text());
        const data = await res.json();
        if (!isLatest()) return;
        setPool(data.pool);
        setMembers(data.members);
        setLoadError(false);
        void mutateCache(isTeamExtraUsageStatusKey);
      } catch (err) {
        console.error("Failed to load team extra usage:", err);
        if (!quiet && isLatest()) {
          toast.error("Failed to load team extra usage");
          setLoadError(true);
        }
      } finally {
        loadsInFlightRef.current -= 1;
        // The newest load ends any spinner a superseded one started.
        if (isLatest()) setLoading(false);
        if (loadsInFlightRef.current === 0 && quietRefreshPendingRef.current) {
          quietRefreshPendingRef.current = false;
          void load({ quiet: true });
        }
      }
    },
    [mutateCache],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Closing the member form returns focus to the Edit button that opened it.
  // A save disables the button and redraws the list, so wait until it is ready.
  useEffect(() => {
    if (memberDialog) {
      editedMemberIdRef.current = memberDialog.userId;
    } else if (!loading && !busy && editedMemberIdRef.current) {
      editButtonsRef.current.get(editedMemberIdRef.current)?.focus();
      editedMemberIdRef.current = null;
    }
  }, [memberDialog, loading, busy]);

  // Desktop finishes checkout in the system browser. Refresh the pool when
  // the admin returns so the purchased balance shows without a reload.
  useEffect(() => {
    const refreshAfterBrowserCheckout = () => {
      if (
        checkoutOpenedInBrowserRef.current &&
        document.visibilityState === "visible"
      ) {
        void load({ quiet: true });
      }
    };
    window.addEventListener("focus", refreshAfterBrowserCheckout);
    document.addEventListener("visibilitychange", refreshAfterBrowserCheckout);
    return () => {
      window.removeEventListener("focus", refreshAfterBrowserCheckout);
      document.removeEventListener(
        "visibilitychange",
        refreshAfterBrowserCheckout,
      );
    };
  }, [load]);

  useEffect(() => {
    if (!pool?.enabled || capturedBuyCtaImpressionRef.current) return;

    capturedBuyCtaImpressionRef.current = true;
    captureAddCreditCtaImpression({
      surface: "team_extra_usage_settings",
      source: "current_team_balance_row",
      cta_text: "Buy extra usage",
    });
  }, [pool?.enabled]);

  const updatePool = async (
    patch: Record<string, unknown>,
  ): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await fetch("/api/team/extra-usage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: "Failed" }));
        throw new Error(body.error || "Failed");
      }
      await load();
      return true;
    } catch (err) {
      console.error("Failed to update pool:", err);
      toast.error(
        err instanceof Error ? err.message : "Failed to update settings",
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  const updateMember = async (
    userId: string,
    patch: { monthlyLimitDollars?: number | null; disabled?: boolean },
  ): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await fetch(
        `/api/team/extra-usage/members/${encodeURIComponent(userId)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(patch),
        },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: "Failed" }));
        throw new Error(body.error || "Failed");
      }
      await load();
      return true;
    } catch (err) {
      console.error("Failed to update member:", err);
      toast.error(
        err instanceof Error ? err.message : "Failed to update member",
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePool = async (enabled: boolean) => {
    const ok = await updatePool({ enabled });
    if (!ok) return;
    toast.success(
      enabled ? "Team extra usage enabled" : "Team extra usage disabled",
    );
  };

  const handlePurchase = async (amountDollars: number) => {
    setBusy(true);
    try {
      const checkoutAttemptId = newCheckoutAttemptId();
      const res = await fetch("/api/team/extra-usage/purchase", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amountDollars, checkoutAttemptId }),
      });
      const data = await res.json();
      if (!res.ok || !data.url) {
        throw new Error(data.error || "Failed to start checkout");
      }
      captureAuthenticatedEvent(
        PAID_FUNNEL_EVENTS.addCreditCheckoutStarted,
        paidFunnelProperties({
          checkout_attempt_id: checkoutAttemptId,
          checkout_type: "team_extra_usage_purchase",
          surface: "team_extra_usage_settings",
          source: "buy_team_extra_usage_dialog",
          amount_dollars: amountDollars,
          stripe_checkout_session_id: data.checkoutSessionId,
        }),
      );
      if (await openCreditCheckout(data.url)) {
        checkoutOpenedInBrowserRef.current = true;
        setShowBuyDialog(false);
      }
    } catch (err) {
      console.error("Failed to start checkout:", err);
      toast.error(
        err instanceof Error ? err.message : "Failed to start checkout",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSpendingLimit = async (limitDollars: number | null) => {
    const ok = await updatePool({ monthlyCapDollars: limitDollars });
    if (!ok) return;
    setShowSpendingLimitDialog(false);
    toast.success(
      limitDollars === null
        ? "Team spending limit removed"
        : "Team spending limit updated",
    );
  };

  const handleSaveAutoReload = async (
    thresholdDollars: number,
    amountDollars: number,
  ) => {
    const ok = await updatePool({
      autoReloadEnabled: true,
      autoReloadThresholdDollars: thresholdDollars,
      autoReloadAmountDollars: amountDollars,
    });
    if (!ok) return;
    setShowAutoReloadDialog(false);
    toast.success("Auto-reload enabled");
  };

  const handleTurnOffAutoReload = async () => {
    const ok = await updatePool({ autoReloadEnabled: false });
    if (!ok) return;
    setShowAutoReloadDialog(false);
    toast.success("Auto-reload disabled");
  };

  if (loading) {
    return (
      <section className="flex flex-col gap-6">
        <p className="text-sm text-muted-foreground">Loading team usage…</p>
      </section>
    );
  }

  if (!pool) {
    return (
      <section className="flex flex-col gap-3 items-start">
        <p className="text-sm text-muted-foreground">
          {loadError
            ? "Couldn't load team usage."
            : "No team usage data available."}
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void load()}
          disabled={loading}
        >
          Retry
        </Button>
      </section>
    );
  }

  const monthlyCapDollars = pool.monthlyCapDollars;
  const effectiveCapDollars = monthlyCapDollars;

  return (
    <>
      <section
        data-testid="team-extra-usage-section"
        className="flex flex-col gap-6"
      >
        <div className="w-full min-w-0 flex flex-row gap-x-8 gap-y-3 justify-between items-center">
          <div className="flex flex-col gap-1.5 min-w-0">
            <p className="text-sm font-medium">Team extra usage</p>
            <p className="text-sm text-muted-foreground">
              Fund a shared pool that any member can use when they hit the team
              subscription limit. Set per-member caps below.
            </p>
          </div>
          <Switch
            checked={pool.enabled}
            onCheckedChange={handleTogglePool}
            disabled={busy}
            aria-label="Toggle team extra usage"
          />
        </div>

        {pool.enabled && (
          <>
            {effectiveCapDollars != null && effectiveCapDollars > 0 && (
              <div className="w-full flex flex-col gap-2">
                <div className="w-full flex flex-row gap-x-8 gap-y-3 justify-between items-center flex-wrap">
                  <div className="flex flex-col gap-1.5 min-w-0">
                    <p className="text-sm">
                      ${pool.monthlySpentDollars.toFixed(2)} spent (team)
                    </p>
                    <p className="text-sm text-muted-foreground whitespace-nowrap">
                      Resets{" "}
                      {new Date(
                        new Date().getFullYear(),
                        new Date().getMonth() + 1,
                        1,
                      ).toLocaleDateString("en-US", {
                        month: "short",
                        day: "numeric",
                      })}
                    </p>
                  </div>
                  <div className="flex items-center gap-3 md:flex-1 md:max-w-xl">
                    <div className="flex-1">
                      <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className={`h-full transition-all duration-500 ${getUsageColorClass(
                            (pool.monthlySpentDollars / effectiveCapDollars) *
                              100,
                          )}`}
                          style={{
                            width: `${Math.min(100, (pool.monthlySpentDollars / effectiveCapDollars) * 100)}%`,
                          }}
                        />
                      </div>
                    </div>
                    <p className="text-sm text-muted-foreground whitespace-nowrap text-right">
                      {Math.min(
                        100,
                        Math.round(
                          (pool.monthlySpentDollars / effectiveCapDollars) *
                            100,
                        ),
                      )}
                      % used
                    </p>
                  </div>
                </div>
              </div>
            )}

            <div className="w-full flex flex-row gap-x-8 gap-y-3 justify-between items-center">
              <div className="flex flex-col gap-1.5 min-w-0">
                <p className="text-sm">
                  {effectiveCapDollars != null
                    ? `$${effectiveCapDollars.toFixed(2)}`
                    : "Unlimited"}
                </p>
                <p className="text-sm text-muted-foreground">
                  Team monthly spending limit
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShowSpendingLimitDialog(true)}
                disabled={busy}
                className="min-w-[5rem]"
                aria-label="Adjust team spending limit"
              >
                Adjust
              </Button>
            </div>

            <div className="w-full flex flex-row gap-x-8 gap-y-3 justify-between items-center flex-wrap">
              <div className="flex flex-col gap-1.5 min-w-0">
                <p className="text-sm">${pool.balanceDollars.toFixed(2)}</p>
                <p className="text-sm text-muted-foreground whitespace-nowrap">
                  Current team balance
                  <span className="mx-1">·</span>
                  <button
                    type="button"
                    onClick={() => setShowAutoReloadDialog(true)}
                    className={
                      pool.autoReloadEnabled
                        ? "text-green-500 underline hover:text-green-400"
                        : "text-red-500 underline hover:text-red-400"
                    }
                    aria-label="Configure auto-reload"
                  >
                    Auto-reload {pool.autoReloadEnabled ? "on" : "off"}
                  </button>
                </p>
                {!pool.autoReloadEnabled && pool.autoReloadDisabledReason && (
                  <AutoReloadDisabledAlert
                    reason={pool.autoReloadDisabledReason}
                    updateInBillingPortal
                  />
                )}
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  captureAddCreditCtaClick({
                    surface: "team_extra_usage_settings",
                    source: "current_team_balance_row",
                    cta_text: "Buy extra usage",
                  });
                  setShowBuyDialog(true);
                }}
                disabled={busy}
                className="min-w-[5rem]"
                aria-label="Buy team extra usage"
              >
                Buy extra usage
              </Button>
            </div>

            {/* Per-member limits */}
            <div className="w-full flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <p className="text-sm font-medium">Member spending limits</p>
                <p className="text-sm text-muted-foreground">
                  Set a monthly cap or pause access for individual members.
                </p>
              </div>
              <div className="w-full border rounded-md divide-y">
                {members.map((m) => {
                  const displayName =
                    `${m.firstName} ${m.lastName}`.trim() || m.email;
                  return (
                    <div
                      key={m.userId}
                      className="flex items-center justify-between gap-4 px-4 py-3"
                    >
                      <div className="flex flex-col min-w-0">
                        <p className="text-sm truncate">{displayName}</p>
                        <p className="text-xs text-muted-foreground truncate">
                          ${m.monthlySpentDollars.toFixed(2)} spent
                          <span className="mx-1">·</span>
                          {m.monthlyLimitDollars != null
                            ? `$${m.monthlyLimitDollars.toFixed(2)} limit`
                            : "No member limit"}
                          {m.disabled && (
                            <>
                              <span className="mx-1">·</span>
                              <span className="text-red-500">Disabled</span>
                            </>
                          )}
                        </p>
                      </div>
                      <Button
                        ref={(element) => {
                          if (element)
                            editButtonsRef.current.set(m.userId, element);
                          else editButtonsRef.current.delete(m.userId);
                        }}
                        variant="outline"
                        size="sm"
                        onClick={() => setMemberDialog(m)}
                        disabled={busy}
                        aria-label={`Edit limits for ${displayName}`}
                      >
                        Edit
                      </Button>
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </section>

      <BuyExtraUsageDialog
        open={showBuyDialog}
        onOpenChange={setShowBuyDialog}
        onPurchase={handlePurchase}
        isLoading={busy}
        title="Buy team extra usage"
        description="Fund a shared pool that team members can use when they hit the team subscription limit."
        lineItemLabel="Team extra usage"
        paymentMethodMode="checkout"
      />

      <AdjustSpendingLimitDialog
        open={showSpendingLimitDialog}
        onOpenChange={setShowSpendingLimitDialog}
        onSave={handleSaveSpendingLimit}
        isLoading={busy}
        currentLimitDollars={monthlyCapDollars ?? null}
      />

      <AutoReloadDialog
        open={showAutoReloadDialog}
        onOpenChange={setShowAutoReloadDialog}
        onSave={handleSaveAutoReload}
        onTurnOff={handleTurnOffAutoReload}
        onCancel={() => setShowAutoReloadDialog(false)}
        isLoading={busy}
        isEnabled={pool.autoReloadEnabled}
        currentThresholdDollars={pool.autoReloadThresholdDollars ?? null}
        currentAmountDollars={pool.autoReloadAmountDollars ?? null}
      />

      {memberDialog && (
        <MemberSpendLimitDialog
          member={memberDialog}
          isLoading={busy}
          onClose={() => setMemberDialog(null)}
          onSave={async (patch) => {
            const ok = await updateMember(memberDialog.userId, patch);
            if (!ok) return;
            setMemberDialog(null);
            toast.success("Member updated");
          }}
        />
      )}
    </>
  );
};

// =============================================================================
// MemberSpendLimitDialog — inline since this is its only caller.
// =============================================================================

const MemberSpendLimitDialog = ({
  member,
  isLoading,
  onClose,
  onSave,
}: {
  member: Member;
  isLoading: boolean;
  onClose: () => void;
  onSave: (patch: {
    monthlyLimitDollars?: number | null;
    disabled?: boolean;
  }) => void | Promise<void>;
}) => {
  const [limitInput, setLimitInput] = useState<string>(
    member.monthlyLimitDollars != null
      ? savedDollarsText(member.monthlyLimitDollars)
      : "",
  );
  const [disabled, setDisabled] = useState<boolean>(member.disabled);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = limitInput.trim();
    let monthlyLimitDollars: number | null;
    if (trimmed === "") {
      monthlyLimitDollars = null;
    } else {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || parsed < 0) {
        toast.error("Spending limit must be a non-negative number");
        return;
      }
      monthlyLimitDollars = parsed;
    }
    await onSave({ monthlyLimitDollars, disabled });
  };

  const displayName =
    `${member.firstName} ${member.lastName}`.trim() || member.email;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle className="[overflow-wrap:anywhere]">
              Edit limits for {displayName}
            </DialogTitle>
            <DialogDescription>
              Currently ${member.monthlySpentDollars.toFixed(2)} spent this
              month from the team pool.
            </DialogDescription>
          </DialogHeader>

          <label className="flex flex-col gap-1.5">
            <span className="text-sm">Monthly spending limit (USD)</span>
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              value={limitInput}
              onChange={(e) => setLimitInput(e.target.value)}
              placeholder="No limit"
              disabled={isLoading}
              className="border rounded-md px-3 py-2 text-sm bg-background"
            />
            <span className="text-xs text-muted-foreground">
              Leave blank for no per-member cap.
            </span>
          </label>

          <label className="flex items-center gap-3">
            <Switch
              checked={!disabled}
              onCheckedChange={(checked) => setDisabled(!checked)}
              disabled={isLoading}
              aria-label="Allow this member to use team extra usage"
            />
            <span className="text-sm">
              {disabled
                ? "Blocked from team extra usage"
                : "Can use team extra usage"}
            </span>
          </label>

          <div className="flex justify-end gap-2 mt-2">
            <Button
              type="button"
              variant="ghost"
              onClick={onClose}
              disabled={isLoading}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={isLoading}>
              Save
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
