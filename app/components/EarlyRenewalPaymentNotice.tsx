"use client";

import { useState } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { useGlobalState } from "@/app/contexts/GlobalState";
import {
  HEALTHY_BILLING_FOCUS_THROTTLE_MS,
  hasActiveBillingRecoveryIssue,
  useChatBillingRecoveryStatus,
} from "@/app/hooks/useBillingRecoveryStatus";
import {
  parseEntitlements,
  resolveSubscriptionTier,
} from "@/lib/auth/entitlements";
import type { SubscriptionCancellationStatus } from "@/lib/billing/api-types";
import { getEarlyRenewalNotice } from "@/lib/billing/early-renewal-notice";
import { BillingRecoveryPanel } from "./BillingRecoveryPanel";
import { PendingUltraUpgradeNotice } from "./PendingUltraUpgradeNotice";

/** Checks healthy billing at most once per 30 minutes on entry/focus; active payment issues refresh promptly. */
const STATUS_MIN_INTERVAL_MS = HEALTHY_BILLING_FOCUS_THROTTLE_MS;
const HIDDEN_KEY_PREFIX = "hackerai:early-renewal-notice:hidden:";
const ULTRA_HIDDEN_KEY_PREFIX = "hackerai:ultra-upgrade-notice:hidden:";

function isHidden(key: string) {
  try {
    return window.sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

/**
 * Compact, non-blocking notice above the composer for a personal subscriber,
 * or a Team admin or owner, whose automatic renewal failed but who can still
 * chat. It reuses the shared recovery panel; it never disables send and never
 * resends anything.
 */
export function EarlyRenewalPaymentNotice({
  actionDisabled,
  suppressed,
}: {
  /** Chat work is in flight: opening billing would navigate away from it. */
  actionDisabled: boolean;
  /** A blocking recovery surface already owns the same action. */
  suppressed: boolean;
}) {
  const { subscription, chatModeAccessResolved } = useGlobalState();
  const { entitlements, organizationId, role } = useAuth();
  // The plan starts as "free" until entitlements resolve, so wait for them
  // before any billing lookup. Free is not excluded: a past-due subscriber's
  // entitlement can already be free. The current token is checked too: global
  // state copies a team entitlement into `subscription` one render after it
  // reports access as resolved.
  const team =
    subscription === "team" ||
    resolveSubscriptionTier(parseEntitlements(entitlements)) === "team";
  // Team billing belongs to the current organization's admins and owners; other
  // members make no billing request. The session role is only a pre-check: the
  // status lookup re-verifies an active admin or owner membership on the server.
  const eligible =
    chatModeAccessResolved &&
    (!team || (!!organizationId && (role === "admin" || role === "owner")));
  // The shared hook adds the signed-in user and organization scope.
  const { data, checkFresh, scopeKey } = useChatBillingRecoveryStatus(
    eligible,
    {
      minIntervalMs: STATUS_MIN_INTERVAL_MS,
    },
  );
  // Hidden in memory even when session storage is unavailable or throws.
  const [hiddenKeys, setHiddenKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const hide = (key: string) => {
    // Hidden for this tab session only; the next app entry shows it again.
    try {
      window.sessionStorage.setItem(key, "1");
    } catch {}
    setHiddenKeys((keys) => new Set(keys).add(key));
  };

  // A pending personal Ultra upgrade, shown even under quota pressure since
  // paying it is the way out. Any renewal problem takes precedence.
  const status: SubscriptionCancellationStatus | undefined = data;
  const ultra =
    eligible &&
    !team &&
    (subscription === "pro" || subscription === "pro-plus") &&
    !hasActiveBillingRecoveryIssue(status)
      ? status?.pendingUltraUpgrade
      : undefined;
  if (ultra && scopeKey) {
    const offerKey = `${scopeKey}:${ultra.invoiceId}`;
    const ultraHiddenKey = `${ULTRA_HIDDEN_KEY_PREFIX}${offerKey}`;
    if (
      hiddenKeys.has(offerKey) ||
      hiddenKeys.has(ultraHiddenKey) ||
      isHidden(ultraHiddenKey)
    )
      return null;
    return (
      <PendingUltraUpgradeNotice
        // A new account, organization or invoice starts with no in-flight action.
        key={offerKey}
        offer={ultra}
        actionDisabled={actionDisabled}
        onDismiss={() => hide(ultraHiddenKey)}
        onStale={() => {
          // Withdrawn for this page until a fresh lookup offers another invoice.
          setHiddenKeys((keys) => new Set(keys).add(offerKey));
          void checkFresh().catch(() => {});
        }}
      />
    );
  }

  const notice = eligible ? getEarlyRenewalNotice(data) : null;
  if (!notice || !data || !scopeKey || suppressed) return null;
  const hiddenKey = `${HIDDEN_KEY_PREFIX}${scopeKey}:${notice.invoiceId}`;
  if (hiddenKeys.has(hiddenKey) || isHidden(hiddenKey)) return null;

  return (
    <BillingRecoveryPanel
      // A new account, organization or invoice starts with no in-flight action.
      key={`${scopeKey}:${notice.invoiceId}`}
      variant="compact"
      status={data}
      subscription={subscription}
      surface="chat_notice"
      // Named from the live Stripe price, which can differ from the token.
      planName={notice.planName}
      planTier={notice.tier}
      actionDisabled={actionDisabled}
      scopeKey={scopeKey}
      onCheck={() => checkFresh()}
      onDismiss={() => hide(hiddenKey)}
    />
  );
}
