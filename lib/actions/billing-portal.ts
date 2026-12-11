"use server";

import { headers } from "next/headers";
import { after } from "next/server";
import { CURRENT_SUBSCRIPTION_STATUSES } from "@/lib/billing/current-subscription";
import { isPayableRenewalInvoice } from "@/lib/billing/renewal-invoice";
import { stripe } from "../../app/api/stripe";
import { isExpectedBillingContextError } from "@/lib/actions/billing-action-errors";
import { getBillingActionContext } from "@/lib/actions/billing-context";
import { phLogger } from "@/lib/posthog/server";
import { getExtraUsageReturnUrl } from "@/lib/billing/extra-usage-return";
import type {
  BillingPortalFlow,
  BillingPortalOptions,
} from "@/lib/billing/api-types";
import {
  PAID_FUNNEL_EVENTS,
  paidFunnelProperties,
} from "@/lib/analytics/paid-funnel";
import { assertUserCanStartBillingTransaction } from "@/lib/suspensions";

// Never look up a client-supplied invoice. Match the displayed ID against
// the authenticated customer's single current subscription instead.
async function verifiedRenewal(customer: string, displayedId: string) {
  const subscriptions = await stripe.subscriptions.list(
    { customer, limit: 10, expand: ["data.latest_invoice"] },
    { timeout: 3000, maxNetworkRetries: 0 },
  );
  const current = subscriptions.data.filter((s) =>
    CURRENT_SUBSCRIPTION_STATUSES.has(s.status),
  );
  if (subscriptions.has_more || current.length !== 1) return;
  const subscription = current[0];
  const invoice = subscription.latest_invoice;
  if (
    !invoice ||
    typeof invoice === "string" ||
    invoice.id !== displayedId ||
    !isPayableRenewalInvoice(subscription, invoice, customer)
  )
    return;
  return {
    stripe_invoice_id: invoice.id,
    stripe_subscription_id: subscription.id,
  };
}

export default async function redirectToBillingPortal(
  flow?: BillingPortalFlow,
  options?: BillingPortalOptions,
) {
  const startedAt = Date.now();
  const context = await getBillingActionContext().catch((error) => {
    if (isExpectedBillingContextError(error)) {
      throw error;
    }

    phLogger.error("billing_portal_action_failed", {
      event: "billing_portal_action_failed",
      stage: "billing_context",
      duration_ms: Date.now() - startedAt,
      error,
    });
    throw error;
  });
  await assertUserCanStartBillingTransaction(context.user.id);
  const stripeCustomerId = context.stripeCustomerId;
  const billingFields = {
    userId: context.user.id,
    org_id: context.organizationId,
    stripe_customer_id: stripeCustomerId,
  };

  // Preview's configured base URL can point at an older branch. Keep recovery
  // on this deployment, just as checkout does, without trusting a client origin.
  const isPreview = process.env.VERCEL_ENV === "preview";
  const requestHost = isPreview ? (await headers()).get("host") : null;
  const trustedPreviewHosts = [
    process.env.VERCEL_BRANCH_URL,
    process.env.VERCEL_URL,
  ];
  const previewHost = isPreview
    ? requestHost && trustedPreviewHosts.includes(requestHost)
      ? requestHost
      : (process.env.VERCEL_BRANCH_URL ?? process.env.VERCEL_URL)
    : undefined;
  const baseUrl = previewHost
    ? `https://${previewHost}`
    : process.env.NEXT_PUBLIC_BASE_URL;
  const returnUrl =
    options?.returnPath || flow === "payment_method"
      ? getExtraUsageReturnUrl(baseUrl!, options?.returnPath)
      : null;
  if (returnUrl && flow === "payment_method") {
    returnUrl.searchParams.set("billing-recovery-return", "1");
  }
  if (returnUrl && flow === "payment_method") {
    returnUrl.searchParams.set("refresh", "entitlements");
  }
  let billingPortalSession:
    | Awaited<ReturnType<typeof stripe.billingPortal.sessions.create>>
    | undefined;
  try {
    billingPortalSession = await stripe.billingPortal.sessions.create({
      customer: stripeCustomerId,
      return_url: returnUrl?.toString() ?? `${baseUrl}`,
      ...(flow === "payment_method" && {
        flow_data: { type: "payment_method_update" },
      }),
    });
  } catch (error) {
    phLogger.error("billing_portal_action_failed", {
      event: "billing_portal_action_failed",
      ...billingFields,
      stage: "stripe_session_create",
      duration_ms: Date.now() - startedAt,
      error,
    });
    throw error;
  }

  if (!billingPortalSession?.url) {
    const error = new Error("Failed to create billing portal session");
    phLogger.error("billing_portal_action_failed", {
      event: "billing_portal_action_failed",
      ...billingFields,
      stage: "missing_session_url",
      duration_ms: Date.now() - startedAt,
      error,
    });
    throw error;
  }

  if (flow === "payment_method") {
    const sessionId = billingPortalSession.id;
    const openedAt = new Date();
    const capture = (renewal?: Awaited<ReturnType<typeof verifiedRenewal>>) =>
      phLogger.event(
        PAID_FUNNEL_EVENTS.paymentUpdateOpened,
        paidFunnelProperties({
          ...billingFields,
          ...renewal,
          eventTimestamp: openedAt,
          surface: options?.surface ?? "account_settings",
          stripe_billing_portal_session_id: sessionId,
          $insert_id: `${PAID_FUNNEL_EVENTS.paymentUpdateOpened}:${sessionId}:${context.user.id}`,
        }),
      );
    const displayedId = options?.renewalInvoiceId;
    if (
      typeof displayedId === "string" &&
      /^in_[A-Za-z0-9_]{1,252}$/.test(displayedId)
    ) {
      // A slow or unavailable analytics lookup must never delay card recovery.
      after(async () => {
        const renewal = await verifiedRenewal(
          stripeCustomerId,
          displayedId,
        ).catch(() => undefined);
        capture(renewal);
        await phLogger.flush();
      });
    } else {
      capture();
    }
  }

  return billingPortalSession.url;
}
