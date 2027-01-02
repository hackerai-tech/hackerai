import { withServiceQueryRecovery } from "@/lib/db/service-query-recovery.node";
import { stripe } from "../stripe";
import { rejectUnsafeRequest } from "@/lib/security/same-origin-request";
import {
  PRO_YEARLY_PRICE_LOOKUP_KEY,
  isCurrentProYearlyPrice,
} from "@/lib/pricing/pro-yearly";
import { workos } from "../workos";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { after, NextRequest, NextResponse } from "next/server";
import { SubscriptionTier } from "@/types/chat";
import { getSuspensionMessage } from "@/lib/suspensionMessage";
import { phLogger } from "@/lib/posthog/server";
import {
  PAID_FUNNEL_EVENTS,
  checkoutStartedInsertId,
  createCheckoutAttemptId,
  normalizeCheckoutAttemptId,
  normalizePaidFunnelLabel,
  paidFunnelProperties,
  planLookupKeyToTier,
} from "@/lib/analytics/paid-funnel";
import { checkoutStartedEventUuid } from "@/lib/analytics/paid-funnel-server";
import {
  releaseSubscriptionSchedule,
  subscriptionScheduleId,
} from "@/lib/billing/subscription-schedule";
import { hasActiveSuspensionForUser } from "@/lib/suspensions";
import { BILLING_ERRORS } from "@/lib/billing/billing-errors";
import { subscriptionTierFromPrice } from "@/lib/billing/current-subscription";
import { priceBillingInterval } from "@/lib/billing/subscription-mrr";
import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  resolvePendingUltraUpgrade,
  uniqueUpgradeCustomer,
} from "@/lib/billing/pending-ultra-upgrade";
import {
  invoicePaymentIntent,
  stripeObjectId,
} from "@/lib/billing/subscription-payment-failure";

const unavailable = () =>
  NextResponse.json(
    {
      error:
        "This plan change is no longer available. Refresh your billing details before trying again.",
    },
    { status: 409 },
  );

const MAX_TEAM_SEATS = 999;

function canManageOrganizationBilling(
  membership: Awaited<
    ReturnType<typeof workos.userManagement.listOrganizationMemberships>
  >["data"][number],
) {
  return membership.role?.slug === "admin" || membership.role?.slug === "owner";
}

function resolveQuantity(
  targetPlan: string,
  requestedQuantity: unknown,
): { valid: true; value: number } | { valid: false; error: string } {
  if (!targetPlan.includes("team")) {
    return { valid: true, value: 1 };
  }

  if (requestedQuantity === undefined) {
    return { valid: true, value: 2 };
  }

  if (
    typeof requestedQuantity !== "number" ||
    !Number.isFinite(requestedQuantity) ||
    !Number.isInteger(requestedQuantity) ||
    requestedQuantity < 2
  ) {
    return {
      valid: false,
      error: "Quantity must be a finite integer of at least 2",
    };
  }

  if (requestedQuantity > MAX_TEAM_SEATS) {
    return {
      valid: false,
      error: `Maximum ${MAX_TEAM_SEATS} seats allowed`,
    };
  }

  return { valid: true, value: requestedQuantity };
}

const handleSubscriptionDetails = async (req: NextRequest) => {
  const rejection = rejectUnsafeRequest(req, { jsonBody: true });
  if (rejection) return rejection;
  try {
    const body = await req.json().catch(() => ({}));
    const requestedPlan = body?.plan;
    const confirm: boolean = body?.confirm === true;
    // A stale resume must never fall through to the create/update path.
    const resuming = Object.hasOwn(body ?? {}, "resumeUltra");
    const requestedQuantity: unknown = body?.quantity;
    const checkoutAttemptId =
      normalizeCheckoutAttemptId(body?.checkoutAttemptId) ??
      createCheckoutAttemptId();
    const checkoutSource = normalizePaidFunnelLabel(body?.source);
    const checkoutSurface = normalizePaidFunnelLabel(body?.surface);
    const checkoutReason = normalizePaidFunnelLabel(body?.reason);
    const checkoutLimitType = normalizePaidFunnelLabel(
      body?.limitType ?? body?.limit_type,
    );
    const posthogSessionId = req.headers?.get("x-posthog-session-id");

    const allowedPlans = new Set([
      "pro-monthly-plan",
      "pro-plus-monthly-plan",
      "ultra-monthly-plan",
      "pro-yearly-plan",
      "pro-plus-yearly-plan",
      "ultra-yearly-plan",
      "team-monthly-plan",
      "team-yearly-plan",
    ]);
    const targetPlan =
      typeof requestedPlan === "string" && allowedPlans.has(requestedPlan)
        ? requestedPlan
        : "pro-monthly-plan";

    const ultra =
      targetPlan === "ultra-monthly-plan" || targetPlan === "ultra-yearly-plan";
    if (resuming && (!ultra || confirm)) return unavailable();

    const { userId, organizationId } = await getUserIDAndPro(req);
    if (await hasActiveSuspensionForUser(userId)) {
      return NextResponse.json(
        { error: BILLING_ERRORS.accountSuspended },
        { status: 403 },
      );
    }
    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization" },
        { status: 403 },
      );
    }

    const [user, existingMemberships] = await Promise.all([
      workos.userManagement.getUser(userId),
      // Verify billing permissions in the active organization from the session.
      workos.userManagement.listOrganizationMemberships({
        userId,
        organizationId,
        statuses: ["active"],
      }),
    ]);

    if (!existingMemberships.data || existingMemberships.data.length === 0) {
      return NextResponse.json(
        { error: "No organization found" },
        { status: 404 },
      );
    }

    const membership = existingMemberships.data[0];
    if (!canManageOrganizationBilling(membership)) {
      return NextResponse.json(
        { error: "Only organization admins or owners can manage billing" },
        { status: 403 },
      );
    }

    // Start target price lookup concurrently with organization/customer reads
    // while keeping customer-missing/blocked errors strictly higher precedence.
    const targetPricesOutcomePromise = Promise.resolve()
      .then(() =>
        stripe.prices.list({
          lookup_keys: [targetPlan],
        }),
      )
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );

    const [organization, customers] = await Promise.all([
      workos.organizations.getOrganization(organizationId),
      // Find Stripe customer
      stripe.customers.list({
        email: user.email,
        limit: 10,
      }),
    ]);

    const matchingCustomer = ultra
      ? uniqueUpgradeCustomer(
          customers,
          organization.id,
          organization.stripeCustomerId,
        )
      : customers.data.find(
          (c) => c.metadata.workOSOrganizationId === organization.id,
        );
    if (!matchingCustomer) {
      if (ultra) return unavailable();
      return NextResponse.json(
        { error: "No Stripe customer found" },
        { status: 404 },
      );
    }

    // Reject blocked customers (flagged by fraud webhook)
    if (matchingCustomer.metadata.blocked === "true") {
      return NextResponse.json(
        {
          error: getSuspensionMessage(matchingCustomer.metadata.blocked_reason),
        },
        { status: 403 },
      );
    }

    // Get target price
    const targetPricesResult = await targetPricesOutcomePromise;
    if (!targetPricesResult.ok) {
      throw targetPricesResult.error;
    }
    const targetPrices = targetPricesResult.value;

    if (!targetPrices.data || targetPrices.data.length === 0) {
      return NextResponse.json(
        { error: "Target plan price not found" },
        { status: 404 },
      );
    }

    const targetPrice = targetPrices.data[0];
    if (
      targetPlan === PRO_YEARLY_PRICE_LOOKUP_KEY &&
      !isCurrentProYearlyPrice(targetPrice)
    ) {
      return NextResponse.json(
        { error: "Pro yearly price is unavailable" },
        { status: 503 },
      );
    }
    const targetAmount = targetPrice.unit_amount
      ? targetPrice.unit_amount / 100
      : 0;

    const quantityResult = resolveQuantity(targetPlan, requestedQuantity);
    if (!quantityResult.valid) {
      return NextResponse.json(
        { error: quantityResult.error },
        { status: 400 },
      );
    }
    const quantity = quantityResult.value;

    // Include overlapping past-due or incomplete subscriptions for Ultra.
    const readStartedAt = Date.now();
    const subscriptions = await stripe.subscriptions.list({
      customer: matchingCustomer.id,
      ...(ultra
        ? {
            limit: 2,
            expand: ["data.latest_invoice", "data.latest_invoice.payments"],
          }
        : { status: "active" as const, limit: 1 }),
    });
    const existing = subscriptions.data[0];
    if (
      ultra &&
      (subscriptions.has_more ||
        subscriptions.data.length !== 1 ||
        existing?.status !== "active" ||
        existing.items.has_more ||
        existing.items.data.length !== 1 ||
        existing.items.data[0].price.id === targetPrice.id ||
        (existing.items.data[0].quantity ?? 1) !== 1 ||
        existing.pause_collection ||
        existing.cancel_at ||
        existing.cancel_at_period_end ||
        (existing.metadata?.userId && existing.metadata.userId !== userId))
    )
      return unavailable();

    // Seat changes check who holds a seat and what each seat has already used.
    if (
      existing &&
      subscriptionTierFromPrice(existing.items.data[0]?.price) === "team"
    ) {
      return NextResponse.json(
        {
          error:
            "This account is already on a Team plan. Change seats in Settings > Members.",
        },
        { status: 409 },
      );
    }

    if (existing?.pending_update || resuming) {
      if (!ultra || !existing?.pending_update) return unavailable();
      const recovery = await resolvePendingUltraUpgrade(
        stripe,
        existing,
        matchingCustomer,
        {
          userId,
          organizationId,
          email: user.email,
        },
      );
      if (
        !recovery ||
        recovery.offer.plan !== targetPlan ||
        existing.pending_update.subscription_items?.[0]?.price.id !==
          targetPrice.id
      )
        return unavailable();
      const { offer, invoiceUrl } = recovery;
      if (
        resuming &&
        (body.resumeUltra?.invoiceId !== offer.invoiceId ||
          body.resumeUltra?.amountRemaining !== offer.amountRemaining ||
          body.resumeUltra?.expiresAt !== offer.expiresAt ||
          body.resumeUltra?.plan !== offer.plan)
      )
        return unavailable();
      if (!confirm && !resuming)
        return NextResponse.json({ pendingUltraUpgrade: offer });
      phLogger.event(
        resuming
          ? "ultra_upgrade_invoice_resumed"
          : "ultra_upgrade_duplicate_prevented",
        {
          userId,
          org_id: organizationId,
          checkout_attempt_id:
            existing.pending_update.metadata?.checkoutAttemptId,
          plan: offer.plan,
          action: offer.action,
        },
      );
      after(() => phLogger.flush());
      return NextResponse.json({
        requiresPayment: true,
        invoiceUrl,
        pendingUltraUpgrade: offer,
      });
    }

    let proratedCredit = 0;
    let totalDue = targetAmount * quantity;
    let additionalCredit = 0; // credit left over to be added to customer balance
    let paymentMethodInfo = "";
    let planType: SubscriptionTier = "free";
    let currentPeriodStart: number | null = null; // unix seconds
    let currentPeriodEnd: number | null = null; // unix seconds
    let nextInvoiceDate: number | null = null; // unix seconds
    let nextInvoiceAmountEstimate = targetAmount * quantity; // will be adjusted below
    let proratedAmount = targetAmount * quantity; // actual prorated charge for remaining time

    if (subscriptions.data.length > 0) {
      const subscription = subscriptions.data[0];
      const currentItem = subscription.items.data[0];
      const currentPrice = currentItem?.price;

      // Stripe moved the billing period from the subscription to its items.
      currentPeriodStart =
        currentItem?.current_period_start ??
        (subscription as any).current_period_start ??
        null;
      currentPeriodEnd =
        currentItem?.current_period_end ??
        (subscription as any).current_period_end ??
        null;
      // Changing the billing interval restarts the cycle at payment, so the
      // current period end is no longer the next invoice date. The plan change
      // keeps a planned cancellation, so that subscription has no next invoice.
      if (
        !subscription.cancel_at_period_end &&
        !subscription.cancel_at &&
        priceBillingInterval(currentPrice) === priceBillingInterval(targetPrice)
      ) {
        nextInvoiceDate = currentPeriodEnd;
      }

      // Product names can be shared by Pro and Pro+. Prefer the price.
      const priceTier = subscriptionTierFromPrice(currentPrice);
      const productId = currentPrice?.product;
      if (priceTier) planType = priceTier;

      // Load product metadata (if needed), payment method, and preview invoice
      // concurrently to avoid serial Stripe round-trips.
      const defaultPaymentMethod = subscription.default_payment_method as any;
      const productPromise =
        !priceTier && productId && typeof productId === "string"
          ? Promise.resolve()
              .then(() => stripe.products.retrieve(productId))
              .catch(() => null)
          : Promise.resolve(null);
      const paymentMethodPromise =
        typeof defaultPaymentMethod === "string"
          ? Promise.resolve()
              .then(() => stripe.paymentMethods.retrieve(defaultPaymentMethod))
              .catch(() => null)
          : Promise.resolve(defaultPaymentMethod ?? null);
      const previewOutcomePromise = Promise.resolve()
        .then(() =>
          // Use Stripe's Create Preview Invoice API via the SDK to get EXACT prorated amounts
          stripe.invoices.createPreview({
            customer: matchingCustomer.id,
            subscription: subscription.id,
            subscription_details: {
              items: [
                {
                  id: subscription.items.data[0].id,
                  price: targetPrice.id,
                  quantity: quantity,
                },
              ],
              proration_behavior: "always_invoice",
              proration_date: Math.floor(Date.now() / 1000),
            },
          }),
        )
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );

      const previewOutcome = await previewOutcomePromise;
      if (!previewOutcome.ok) {
        // A scheduled cancellation can still have a valid prorated preview.
        // Only ask for a refresh when Stripe explicitly finds no invoice.
        const { error } = previewOutcome;
        if (
          (subscription.cancel_at_period_end || subscription.cancel_at) &&
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "invoice_upcoming_none"
        ) {
          console.warn(
            "billing_preview_no_invoice_with_scheduled_cancellation",
          );
          return unavailable();
        }
        console.error("Error fetching invoice preview:", previewOutcome.error);
        return NextResponse.json(
          {
            error:
              "Unable to calculate the charge. Please try again before confirming.",
          },
          { status: 503 },
        );
      }

      const [product, pm] = await Promise.all([
        productPromise,
        paymentMethodPromise,
      ]);

      if (!priceTier && product) {
        const productName = product.name?.toLowerCase() || "";
        const productMetadata = product.metadata || {};
        if (productName.includes("ultra") || productMetadata.plan === "ultra")
          planType = "ultra";
        else if (
          productName.includes("team") ||
          productMetadata.plan === "team"
        )
          planType = "team";
        else if (
          productName.includes("pro-plus") ||
          productMetadata.plan === "pro-plus"
        )
          planType = "pro-plus";
        else if (productName.includes("pro") || productMetadata.plan === "pro")
          planType = "pro";
      }

      if (pm?.type === "card" && pm.card) {
        const brand = (pm.card.brand || "").toUpperCase();
        const last4 = pm.card.last4 || "";
        paymentMethodInfo = `${brand} *${last4}`;
      }

      const previewInvoice = previewOutcome.value;

      // Use Stripe's exact amount_due for precision
      totalDue = Math.max(0, (previewInvoice.amount_due || 0) / 100);

      // Extract actual proration amounts from Stripe's line items
      let proratedCharge = 0;
      let creditFromOldPlan = 0;

      for (const line of previewInvoice.lines.data) {
        if (line.amount < 0) {
          // Negative = credit from old subscription
          creditFromOldPlan += Math.abs(line.amount) / 100;
        } else if (line.amount > 0) {
          // Positive = prorated charge for new subscription
          proratedCharge += line.amount / 100;
        }
      }

      // Use the actual credit amount from Stripe (not calculated)
      proratedCredit = creditFromOldPlan;
      proratedAmount = proratedCharge; // actual charge for remaining time

      additionalCredit = 0; // Will add to balance if credit > charge
      if (creditFromOldPlan > proratedCharge) {
        additionalCredit = creditFromOldPlan - proratedCharge;
      }

      // Next invoice will be the full target amount times quantity (no proration on renewal)
      nextInvoiceAmountEstimate = targetAmount * quantity;

      // If confirm flag is true, actually update the subscription
      if (confirm) {
        try {
          let idempotencyKey = `plan-change:${subscription.id}:${checkoutAttemptId}`;
          if (ultra) {
            // Serialize new confirmations across tabs. Retain the reservation
            // through ambiguous errors, but don't pin a cached Stripe 500 to
            // the previous invoice for 24h. Resuming never needs this lock.
            const prior = stripeObjectId(subscription.latest_invoice);
            if (!prior || Date.now() - readStartedAt > 30_000)
              return unavailable();
            const redis = createRedisClient();
            if (!redis) throw new Error("Upgrade reservation unavailable");
            const key = `ultra:${subscription.id}:${prior}`;
            const attempt = createCheckoutAttemptId();
            const reserved = await redis.set(key, attempt, {
              nx: true,
              ex: 180,
            });
            if (reserved !== "OK")
              return NextResponse.json(
                {
                  error:
                    "An upgrade was just submitted. Refresh billing to check its status. If nothing changed, try again in three minutes.",
                },
                { status: 409 },
              );
            idempotencyKey = `${key}:${attempt}`;
          }
          phLogger.event(
            PAID_FUNNEL_EVENTS.checkoutStarted,
            paidFunnelProperties({
              userId,
              eventUuid: checkoutStartedEventUuid(checkoutAttemptId),
              org_id: organization.id,
              checkout_attempt_id: checkoutAttemptId,
              checkout_type: "subscription_change",
              from_tier: planType,
              to_tier: planLookupKeyToTier(targetPlan),
              plan: targetPlan,
              billing_interval: targetPrice.recurring?.interval,
              billing_interval_count: targetPrice.recurring?.interval_count,
              quantity,
              surface: checkoutSurface,
              source: checkoutSource,
              reason: checkoutReason,
              limit_type: checkoutLimitType,
              checkout_amount_dollars: totalDue,
              currency: targetPrice.currency,
              stripe_customer_id: matchingCustomer.id,
              stripe_subscription_id: subscription.id,
              stripe_price_id: targetPrice.id,
              $session_id: posthogSessionId ?? undefined,
              $insert_id: checkoutStartedInsertId(checkoutAttemptId),
              $set: {
                last_checkout_started_at: new Date().toISOString(),
              },
            }),
          );
          after(() => phLogger.flush());

          // A pending retention downgrade would block the item change.
          await releaseSubscriptionSchedule(
            subscriptionScheduleId(subscription),
            {
              userId,
              org_id: organization.id,
              stripe_subscription_id: subscription.id,
              reason: "plan_change",
            },
          );

          // Never send a delayed confirmation based on a snapshot that could
          // outlive its reservation. Leave room for Stripe's transport retry.
          if (ultra && Date.now() - readStartedAt > 30_000)
            return unavailable();
          const updatedSubscription = await stripe.subscriptions.update(
            subscription.id,
            {
              items: [
                {
                  id: subscription.items.data[0].id,
                  price: targetPrice.id,
                  quantity: quantity,
                },
              ],
              proration_behavior: "always_invoice",
              proration_date: Math.floor(Date.now() / 1000),
              payment_behavior: "pending_if_incomplete",
              metadata: {
                ...subscription.metadata,
                checkoutAttemptId,
                ...(checkoutSource && { checkoutSource }),
                ...(checkoutSurface && { checkoutSurface }),
                ...(checkoutReason && { checkoutReason }),
                ...(checkoutLimitType && { checkoutLimitType }),
                checkoutType: "subscription_change",
              },
            },
            {
              idempotencyKey,
              ...(ultra && { timeout: 20_000, maxNetworkRetries: 1 }),
            },
          );

          const latestInvoiceId = stripeObjectId(
            updatedSubscription.latest_invoice,
          );
          if (!latestInvoiceId) return unavailable();
          const expand = ["payments.data.payment.payment_intent"];
          let invoice = await stripe.invoices.retrieve(latestInvoiceId, {
            expand,
          });
          if (invoice.status === "draft") {
            invoice = await stripe.invoices.finalizeInvoice(latestInvoiceId, {
              expand,
            });
          }
          if (invoice.status !== "paid") {
            if (ultra && (planType === "pro" || planType === "pro-plus")) {
              const recovery = await resolvePendingUltraUpgrade(
                stripe,
                { ...updatedSubscription, latest_invoice: invoice },
                matchingCustomer,
                { userId, organizationId, email: user.email },
              );
              if (!recovery || recovery.offer.plan !== targetPlan)
                return unavailable();
              return NextResponse.json({
                success: false,
                requiresPayment: true,
                invoiceUrl: recovery.invoiceUrl,
                pendingUltraUpgrade: recovery.offer,
              });
            }
            if (invoice.status !== "open" || !invoice.hosted_invoice_url)
              return unavailable();
            const authenticate =
              invoicePaymentIntent(invoice)?.status === "requires_action";
            return NextResponse.json({
              success: false,
              requiresPayment: true,
              invoiceUrl: invoice.hosted_invoice_url,
              message: authenticate
                ? "Payment requires additional authentication. Please complete the verification to activate your new plan."
                : "Payment requires attention. Please complete payment to activate your new plan.",
            });
          }
          // Another tab can finish authentication while we fetch the invoice.
          const settled =
            updatedSubscription.pending_update ||
            updatedSubscription.items.data[0]?.price.id !== targetPrice.id
              ? await stripe.subscriptions.retrieve(subscription.id)
              : updatedSubscription;
          if (
            settled.pending_update ||
            stripeObjectId(settled.latest_invoice) !== latestInvoiceId ||
            settled.items.data[0]?.price.id !== targetPrice.id
          )
            return unavailable();

          phLogger.event(
            PAID_FUNNEL_EVENTS.checkoutSucceeded,
            paidFunnelProperties({
              userId,
              org_id: organization.id,
              checkout_attempt_id: checkoutAttemptId,
              checkout_type: "subscription_change",
              from_tier: planType,
              to_tier: planLookupKeyToTier(targetPlan),
              plan: targetPlan,
              billing_interval: targetPrice.recurring?.interval,
              billing_interval_count: targetPrice.recurring?.interval_count,
              quantity,
              surface: checkoutSurface,
              source: checkoutSource,
              reason: checkoutReason,
              limit_type: checkoutLimitType,
              checkout_amount_dollars: totalDue,
              currency: targetPrice.currency,
              stripe_customer_id: matchingCustomer.id,
              stripe_subscription_id: updatedSubscription.id,
              stripe_price_id: targetPrice.id,
              $insert_id: `${PAID_FUNNEL_EVENTS.checkoutSucceeded}:${checkoutAttemptId}`,
              $set: {
                subscription_tier: planLookupKeyToTier(targetPlan),
                last_checkout_succeeded_at: new Date().toISOString(),
              },
            }),
          );

          return NextResponse.json({
            success: true,
            message: "Subscription updated successfully",
            subscriptionId: updatedSubscription.id,
          });
        } catch (updateError) {
          if (
            (updateError as { type?: string })?.type ===
            "StripeIdempotencyError"
          ) {
            return unavailable();
          }
          if (ultra) {
            phLogger.error("ultra_upgrade_update_failed", {
              event: "ultra_upgrade_update_failed",
              userId,
              plan: targetPlan,
              checkout_attempt_id: checkoutAttemptId,
            });
            return NextResponse.json(
              {
                error:
                  "We couldn’t verify the upgrade. Refresh billing before trying again.",
              },
              { status: 503 },
            );
          }
          console.error("Error updating subscription:", {
            userId,
            subscriptionId: subscription.id,
            targetPlan,
            customerId: matchingCustomer.id,
            timestamp: new Date().toISOString(),
          });

          // Handle specific Stripe errors with user-friendly messages
          if (updateError instanceof Error) {
            const errorMessage = updateError.message;

            // No payment method attached
            if (
              errorMessage.includes("no attached payment source") ||
              errorMessage.includes("default payment method")
            ) {
              console.error(
                "Subscription upgrade failed - no payment method:",
                {
                  userId,
                  customerId: matchingCustomer.id,
                  targetPlan,
                  errorMessage,
                },
              );
              return NextResponse.json(
                {
                  error:
                    "No payment method found. Please add a payment method to your account before upgrading.",
                  requiresPaymentMethod: true,
                },
                { status: 400 },
              );
            }

            // Card declined
            if (
              errorMessage.includes("card was declined") ||
              errorMessage.includes("insufficient funds")
            ) {
              console.error("Subscription upgrade failed - payment declined:", {
                userId,
                customerId: matchingCustomer.id,
                targetPlan,
                errorMessage,
              });
              return NextResponse.json(
                {
                  error:
                    "Your payment method was declined. Please update your payment method and try again.",
                },
                { status: 400 },
              );
            }

            // Generic Stripe error
            console.error("Subscription upgrade failed - Stripe error:", {
              userId,
              customerId: matchingCustomer.id,
              targetPlan,
              errorMessage,
            });
            return NextResponse.json(
              {
                error: errorMessage,
              },
              { status: 500 },
            );
          }

          console.error("Subscription upgrade failed - unknown error:", {
            userId,
            customerId: matchingCustomer.id,
            targetPlan,
            error: updateError,
          });
          return NextResponse.json(
            {
              error: "Failed to update subscription. Please try again.",
            },
            { status: 500 },
          );
        }
      }
    }

    // Return preview details if not confirming
    // Keep full precision (Stripe provides amounts in cents, converted to dollars)
    return NextResponse.json({
      proratedAmount: Number(proratedAmount.toFixed(2)),
      proratedCredit: Number(proratedCredit.toFixed(2)),
      totalDue: Number(totalDue.toFixed(2)),
      additionalCredit: Number(additionalCredit.toFixed(2)),
      paymentMethod: paymentMethodInfo,
      currentPlan: planType,
      quantity: quantity,
      // Cycle information (dates are unix seconds)
      currentPeriodStart,
      currentPeriodEnd,
      nextInvoiceDate,
      nextInvoiceAmount: Number(nextInvoiceAmountEstimate.toFixed(2)),
    });
  } catch (error: unknown) {
    phLogger.error("billing_upgrade_preview_failed", {
      event: "billing_upgrade_preview_failed",
      error_type: error instanceof Error ? error.name : "unknown",
    });
    return NextResponse.json(
      { error: "Unable to verify subscription details. Try again shortly." },
      { status: 500 },
    );
  }
};

export const POST = withServiceQueryRecovery(handleSubscriptionDetails);
