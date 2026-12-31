import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { workos } from "../../workos";
import { stripe } from "../../stripe";
import { requireAdminOrg } from "../team-auth";
import { hasActiveSuspensionForUser } from "@/lib/suspensions";
import { BILLING_ERRORS } from "@/lib/billing/billing-errors";
import { recordPendingTeamSeats } from "@/lib/billing/added-team-seats";
import {
  isSeatUsageAdjustmentLine,
  previewedSeatChange,
  SEAT_USAGE_ADJUSTMENT_DESCRIPTION,
  SEAT_USAGE_ADJUSTMENT_METADATA,
  priceSeatReduction,
} from "@/lib/billing/seat-reduction-credit";
import { isDefinitiveStripeRejection } from "@/lib/billing/late-renewal-period-restart";
import { stripeObjectId } from "@/lib/billing/subscription-payment-failure";
import {
  acquireTeamInvitationLock,
  type TeamInvitationLock,
  TeamInvitationLockUnavailableError,
} from "@/lib/billing/team-invitation-lock";
import {
  proratedSeatPoints,
  type SeatBillingPeriod,
} from "@/lib/billing/team-seat-allowance";
import {
  getVacantSeats,
  POINTS_PER_DOLLAR,
  removeVacantSeats,
  restoreVacantSeats,
  takeTeamSeats,
  TEAM_SEAT_POINTS,
  type VacantSeat,
} from "@/lib/rate-limit";

const MAX_SEATS = 999;

function validateQuantity(
  quantity: unknown,
): { valid: true; value: number } | { valid: false; error: string } {
  if (
    !quantity ||
    typeof quantity !== "number" ||
    !Number.isFinite(quantity) ||
    !Number.isInteger(quantity) ||
    quantity < 2
  ) {
    return {
      valid: false,
      error: "Quantity must be a finite integer of at least 2",
    };
  }
  if (quantity > MAX_SEATS) {
    return { valid: false, error: `Maximum ${MAX_SEATS} seats allowed` };
  }
  return { valid: true, value: quantity };
}

type WorkOSOrganization = Awaited<
  ReturnType<typeof workos.organizations.getOrganization>
>;

interface SeatOperationError {
  error: { message: string; status: number };
}

interface SeatOperationSuccess {
  userId: string;
  organizationId: string;
  organization: WorkOSOrganization;
  activeSubscription: Stripe.Subscription;
  subscriptionItem: Stripe.SubscriptionItem;
  memberUserIds: string[];
  currentMembers: number;
  pendingInvites: number;
  totalUsed: number;
  paymentMethodInfo: string;
}

type SeatOperationContext = SeatOperationError | SeatOperationSuccess;

// Helper to get common data (org, subscription, seats in use) for seat operations
async function getSeatOperationContext({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}): Promise<SeatOperationContext> {
  const [suspendedResult, orgResult, membersResult, invitationsResult] =
    await Promise.allSettled([
      hasActiveSuspensionForUser(userId),
      workos.organizations.getOrganization(organizationId),
      workos.userManagement
        .listOrganizationMemberships({
          organizationId,
          statuses: ["active"],
        })
        .then((page) => page.autoPagination()),
      workos.userManagement
        .listInvitations({
          organizationId,
        })
        .then((page) => page.autoPagination()),
    ]);

  if (suspendedResult.status === "rejected") {
    throw suspendedResult.reason;
  }
  if (suspendedResult.value) {
    return {
      error: { message: BILLING_ERRORS.accountSuspended, status: 403 },
    };
  }
  if (orgResult.status === "rejected") {
    throw orgResult.reason;
  }
  const organization = orgResult.value;

  if (!organization.stripeCustomerId) {
    return { error: { message: "No Stripe customer found", status: 404 } };
  }

  const subscriptions = await stripe.subscriptions.list({
    customer: organization.stripeCustomerId,
    status: "active",
    limit: 1,
    expand: ["data.default_payment_method"],
  });

  if (subscriptions.data.length === 0) {
    return { error: { message: "No active subscription found", status: 404 } };
  }

  const activeSubscription = subscriptions.data[0];
  const subscriptionItem = activeSubscription.items.data[0];

  if (!subscriptionItem) {
    return { error: { message: "No subscription item found", status: 404 } };
  }

  if (membersResult.status === "rejected") {
    throw membersResult.reason;
  }
  if (invitationsResult.status === "rejected") {
    throw invitationsResult.reason;
  }
  const allMembers = membersResult.value;
  const allInvitations = invitationsResult.value;

  const currentMembers = allMembers.length;
  const pendingInvites = allInvitations.filter(
    (inv) => inv.state === "pending",
  ).length;
  const totalUsed = currentMembers + pendingInvites;

  // Get payment method info
  let paymentMethodInfo = "";
  const defaultPaymentMethod = activeSubscription.default_payment_method;
  try {
    if (defaultPaymentMethod) {
      let pm: Stripe.PaymentMethod | null = null;
      if (typeof defaultPaymentMethod === "string") {
        pm = await stripe.paymentMethods.retrieve(defaultPaymentMethod);
      } else {
        pm = defaultPaymentMethod;
      }
      if (pm?.type === "card" && pm.card) {
        const brand = (pm.card.brand || "").toUpperCase();
        const last4 = pm.card.last4 || "";
        paymentMethodInfo = `${brand} *${last4}`;
      }
    }
  } catch (err) {
    console.warn("Failed to retrieve payment method info:", err);
  }

  return {
    userId,
    organizationId,
    organization,
    activeSubscription,
    subscriptionItem,
    memberUserIds: allMembers.map((member) => member.userId),
    currentMembers,
    pendingInvites,
    totalUsed,
    paymentMethodInfo,
  };
}

/** Prefer the Price embedded on the item; retrieve it only when incomplete. */
async function subscriptionItemPrice(
  item: Stripe.SubscriptionItem,
): Promise<Stripe.Price> {
  const { price } = item;
  return price.unit_amount !== undefined &&
    price.recurring?.interval !== undefined
    ? price
    : stripe.prices.retrieve(price.id);
}

const seatBillingPeriod = (
  item: Stripe.SubscriptionItem,
  price: Stripe.Price,
): SeatBillingPeriod => ({
  isYearly: price.recurring?.interval === "year",
  periodStartMs: item.current_period_start * 1000,
  periodEndMs: item.current_period_end * 1000,
});

const SEAT_CREDIT_UNAVAILABLE =
  "Unable to calculate the seat credit. Please try again.";

/** How much of a reduction's time-based credit the removed seats already used. */
async function getSeatReductionPricing(
  {
    organizationId,
    activeSubscription,
    subscriptionItem,
    memberUserIds,
  }: SeatOperationSuccess,
  period: SeatBillingPeriod,
  newQuantity: number,
  prorationDate: number,
) {
  let usedSeats: VacantSeat[];
  try {
    await recordPendingTeamSeats(
      activeSubscription,
      organizationId,
      memberUserIds,
    );
    // Seats of members who have not started yet are not vacant.
    await takeTeamSeats(organizationId, memberUserIds);
    usedSeats = await getVacantSeats(organizationId);
  } catch (error) {
    console.error("Failed to read vacant seats:", error);
    throw new Error(SEAT_CREDIT_UNAVAILABLE);
  }

  const currentQuantity = subscriptionItem.quantity || 1;
  return priceSeatReduction({
    ...period,
    seatsRemoved: currentQuantity - newQuantity,
    vacantSeats: currentQuantity - memberUserIds.length,
    usedSeats,
    nowMs: prorationDate * 1000,
    seatAllowancePoints: TEAM_SEAT_POINTS,
  });
}

/** Preview a seat change by itself, using Stripe's own proration amounts. */
async function previewSeatChange(
  { organization, activeSubscription, subscriptionItem }: SeatOperationSuccess,
  quantity: number,
  prorationDate: number,
) {
  const preview = await stripe.invoices.createPreview({
    customer: organization.stripeCustomerId!,
    subscription: activeSubscription.id,
    subscription_details: {
      items: [{ id: subscriptionItem.id, quantity }],
      // Always use "always_invoice" for preview to get accurate line items
      proration_behavior: "always_invoice",
      proration_date: prorationDate,
    },
  });
  return previewedSeatChange(preview, prorationDate);
}

/**
 * The invoice item that offsets the used part of a seat credit. It is priced
 * from Stripe's own credit, after discounts, so it can never exceed it.
 */
async function seatUsageAdjustmentItem(
  context: SeatOperationSuccess,
  price: Stripe.Price,
  quantity: number,
  prorationDate: number,
  withheldShare: number,
): Promise<Stripe.SubscriptionUpdateParams.AddInvoiceItem | undefined> {
  if (withheldShare <= 0) return undefined;
  const { credit } = await previewSeatChange(context, quantity, prorationDate);
  const amount = Math.round(credit * withheldShare);
  if (amount <= 0) return undefined;

  const product = stripeObjectId(price.product);
  if (!product) throw new Error(SEAT_CREDIT_UNAVAILABLE);
  return {
    quantity: 1,
    discountable: false,
    metadata: SEAT_USAGE_ADJUSTMENT_METADATA,
    price_data: { currency: price.currency, product, unit_amount: amount },
    period: {
      start: { type: "timestamp", timestamp: prorationDate },
      end: {
        type: "timestamp",
        timestamp: context.subscriptionItem.current_period_end,
      },
    },
  };
}

/** Replace the plan name Stripe gives the adjustment on the next invoice. */
async function describeSeatUsageAdjustment(customerId: string) {
  const { data } = await stripe.invoiceItems.list({
    customer: customerId,
    pending: true,
    limit: 10,
  });
  const item = data.find(isSeatUsageAdjustmentLine);
  if (item) {
    await stripe.invoiceItems.update(item.id, {
      description: SEAT_USAGE_ADJUSTMENT_DESCRIPTION,
    });
  }
}

// POST: Preview seat change (increase or decrease)
export const POST = async (req: NextRequest) => {
  try {
    const guard = await requireAdminOrg(req);
    if (!guard.ok) return guard.response;
    const context = await getSeatOperationContext(guard);

    if ("error" in context) {
      return NextResponse.json(
        { error: context.error.message },
        { status: context.error.status },
      );
    }

    const {
      activeSubscription,
      subscriptionItem,
      totalUsed,
      paymentMethodInfo,
    } = context;

    const body = await req.json();
    const quantityResult = validateQuantity(body.quantity);

    if (!quantityResult.valid) {
      return NextResponse.json(
        { error: quantityResult.error },
        { status: 400 },
      );
    }

    const quantity = quantityResult.value;
    const currentQuantity = subscriptionItem.quantity || 1;
    const isIncrease = quantity > currentQuantity;

    if (!isIncrease && quantity < totalUsed) {
      return NextResponse.json(
        {
          error: "Cannot reduce seats below current usage",
          details: `You have ${totalUsed} seats in use. Remove members or revoke invites before reducing seats.`,
        },
        { status: 400 },
      );
    }

    const price = await subscriptionItemPrice(subscriptionItem);
    const pricePerSeatFullPeriod = price.unit_amount
      ? price.unit_amount / 100
      : 0;

    // Calculate monthly equivalent for display
    const period = seatBillingPeriod(subscriptionItem, price);
    const { isYearly } = period;
    const pricePerSeatMonthly = isYearly
      ? pricePerSeatFullPeriod / 12
      : pricePerSeatFullPeriod;

    const prorationDate = Math.floor(Date.now() / 1000);
    const change = await previewSeatChange(context, quantity, prorationDate);
    const { withheldShare } =
      quantity < currentQuantity
        ? await getSeatReductionPricing(
            context,
            period,
            quantity,
            prorationDate,
          )
        : { withheldShare: 0 };
    const withheld = Math.round(change.credit * withheldShare);
    const proratedCharge = isIncrease ? change.amountDue / 100 : 0;
    const proratedCredit = isIncrease ? 0 : (change.credit - withheld) / 100;
    const usedSeatAllowance = withheld / 100;
    // What a new seat includes until the renewal, for the time it is paid for
    const newSeatAllowance =
      proratedSeatPoints(period, prorationDate * 1000, TEAM_SEAT_POINTS) /
      POINTS_PER_DOLLAR;

    const totalDue = isIncrease ? proratedCharge : 0;
    const seatsDelta = Math.abs(quantity - currentQuantity);

    // Per-seat amount for the time left, before any used allowance, for display
    const proratedPerSeat =
      seatsDelta > 0
        ? (proratedCharge + proratedCredit + usedSeatAllowance) / seatsDelta
        : 0;

    // Stripe's flexible billing mode doesn't expose current_period_end directly
    // Calculate next billing date from billing_cycle_anchor and plan interval
    type SubscriptionWithBillingAnchor = Stripe.Subscription & {
      billing_cycle_anchor?: number;
      current_period_end?: number;
    };
    const sub = activeSubscription as SubscriptionWithBillingAnchor;

    let currentPeriodEnd: number | undefined = sub.current_period_end;
    if (!currentPeriodEnd && sub.billing_cycle_anchor) {
      // Calculate next billing date based on interval
      const anchor = new Date(sub.billing_cycle_anchor * 1000);
      const now = new Date();

      // Find the next billing date after now (with safety limit)
      const maxIterations = 120; // 10 years of monthly billing
      let iterations = 0;
      while (anchor <= now && iterations < maxIterations) {
        if (isYearly) {
          anchor.setFullYear(anchor.getFullYear() + 1);
        } else {
          anchor.setMonth(anchor.getMonth() + 1);
        }
        iterations++;
      }
      currentPeriodEnd = Math.floor(anchor.getTime() / 1000);
    }
    const nextInvoiceAmount = pricePerSeatFullPeriod * quantity;

    return NextResponse.json({
      currentQuantity,
      newQuantity: quantity,
      seatsDelta: quantity - currentQuantity,
      proratedCharge: Number(proratedCharge.toFixed(2)),
      proratedCredit: Number(proratedCredit.toFixed(2)),
      usedSeatAllowance: Number(usedSeatAllowance.toFixed(2)),
      ...(isIncrease && {
        newSeatAllowance: Number(newSeatAllowance.toFixed(2)),
        fullSeatAllowance: TEAM_SEAT_POINTS / POINTS_PER_DOLLAR,
      }),
      totalDue: Number(totalDue.toFixed(2)),
      pricePerSeat: Number(pricePerSeatMonthly.toFixed(2)),
      proratedPerSeat: Number(proratedPerSeat.toFixed(2)),
      paymentMethod: paymentMethodInfo,
      currentPeriodEnd,
      nextInvoiceAmount: Number(nextInvoiceAmount.toFixed(2)),
      isIncrease,
      isYearly,
      totalUsed,
    });
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : "An error occurred";
    console.error("Failed to preview seat change:", error);
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
};

// PATCH: Execute seat change (increase or decrease)
export const PATCH = async (req: NextRequest) => {
  let teamLock: TeamInvitationLock | null = null;
  try {
    const guard = await requireAdminOrg(req);
    if (!guard.ok) return guard.response;

    // Seats in use and what they have left must not change while a seat change
    // is priced, so take the lock before reading either.
    teamLock = await acquireTeamInvitationLock(guard.organizationId);
    if (!teamLock) {
      return NextResponse.json(
        { error: "Another team change is in progress. Please try again." },
        { status: 409 },
      );
    }
    const context = await getSeatOperationContext(guard);

    if ("error" in context) {
      return NextResponse.json(
        { error: context.error.message },
        { status: context.error.status },
      );
    }

    const {
      organizationId,
      organization,
      activeSubscription,
      subscriptionItem,
      totalUsed,
      currentMembers,
      pendingInvites,
    } = context;

    const body = await req.json();
    const quantityResult = validateQuantity(body.quantity);

    if (!quantityResult.valid) {
      return NextResponse.json(
        { error: quantityResult.error },
        { status: 400 },
      );
    }

    const quantity = quantityResult.value;
    const currentQuantity = subscriptionItem.quantity || 1;
    const isIncrease = quantity > currentQuantity;
    const isDecrease = quantity < currentQuantity;

    // No change requested
    if (quantity === currentQuantity) {
      return NextResponse.json(
        { error: "Quantity is the same as current seats" },
        { status: 400 },
      );
    }

    if (isDecrease) {
      if (totalUsed === currentQuantity) {
        return NextResponse.json(
          {
            error: "Cannot remove seats while all seats are in use",
            details: "Please remove a member or revoke an invitation first.",
          },
          { status: 400 },
        );
      }

      if (quantity < totalUsed) {
        return NextResponse.json(
          {
            error: "Cannot reduce seats below current usage",
            details: `You have ${currentMembers} members and ${pendingInvites} pending invites (${totalUsed} total). Remove members or revoke invites before reducing seats.`,
          },
          { status: 400 },
        );
      }
    }

    if (isIncrease) {
      // Seat INCREASE: Charge immediately with proration
      try {
        const updatedSubscription = await stripe.subscriptions.update(
          activeSubscription.id,
          {
            items: [
              {
                id: subscriptionItem.id,
                quantity: quantity,
              },
            ],
            proration_behavior: "always_invoice",
            proration_date: Math.floor(Date.now() / 1000),
            payment_behavior: "pending_if_incomplete",
          },
        );

        // Check payment status on the latest invoice
        const latestInvoiceId =
          typeof updatedSubscription.latest_invoice === "string"
            ? updatedSubscription.latest_invoice
            : updatedSubscription.latest_invoice?.id;

        if (latestInvoiceId) {
          let invoice = await stripe.invoices.retrieve(latestInvoiceId, {
            expand: ["payment_intent"],
          });

          // Finalize draft invoice if needed
          if (invoice.status === "draft") {
            invoice = await stripe.invoices.finalizeInvoice(latestInvoiceId, {
              expand: ["payment_intent"],
            });
          }

          // Check if payment needs action (3D Secure, etc.)
          // Note: payment_intent is expanded above but Stripe types don't reflect expansion
          type InvoiceWithPaymentIntent = Stripe.Invoice & {
            payment_intent?: Stripe.PaymentIntent | string | null;
          };
          if (invoice.status !== "paid") {
            const expandedInvoice = invoice as InvoiceWithPaymentIntent;
            const paymentIntent =
              typeof expandedInvoice.payment_intent === "object"
                ? expandedInvoice.payment_intent
                : null;

            if (paymentIntent && paymentIntent.status === "requires_action") {
              return NextResponse.json({
                success: false,
                requiresPayment: true,
                invoiceUrl: invoice.hosted_invoice_url,
                message:
                  "Payment requires additional authentication. Please complete the verification.",
              });
            }

            // Payment failed or pending
            return NextResponse.json({
              success: false,
              requiresPayment: true,
              invoiceUrl: invoice.hosted_invoice_url,
              message: "Payment requires attention. Please complete payment.",
            });
          }
        }

        return NextResponse.json({
          success: true,
          message: `Successfully added ${quantity - currentQuantity} seat${quantity - currentQuantity > 1 ? "s" : ""}. Your new total is ${quantity} seats.`,
          newQuantity: quantity,
        });
      } catch (updateError) {
        console.error("Error updating subscription for seat increase:", {
          error: updateError,
          subscriptionId: activeSubscription.id,
          requestedQuantity: quantity,
        });

        if (updateError instanceof Error) {
          const errorMessage = updateError.message;

          if (
            errorMessage.includes("no attached payment source") ||
            errorMessage.includes("default payment method")
          ) {
            return NextResponse.json(
              {
                error:
                  "No payment method found. Please add a payment method before adding seats.",
                requiresPaymentMethod: true,
              },
              { status: 400 },
            );
          }

          if (
            errorMessage.includes("card was declined") ||
            errorMessage.includes("insufficient funds")
          ) {
            return NextResponse.json(
              {
                error:
                  "Your payment method was declined. Please update your payment method and try again.",
              },
              { status: 400 },
            );
          }

          return NextResponse.json({ error: errorMessage }, { status: 500 });
        }

        return NextResponse.json(
          { error: "Failed to add seats. Please try again." },
          { status: 500 },
        );
      }
    } else {
      // Seat DECREASE: Credit the time left, less included usage already used
      const prorationDate = Math.floor(Date.now() / 1000);
      const price = await subscriptionItemPrice(subscriptionItem);
      const { withheldShare, givenUp } = await getSeatReductionPricing(
        context,
        seatBillingPeriod(subscriptionItem, price),
        quantity,
        prorationDate,
      );
      const adjustmentItem = await seatUsageAdjustmentItem(
        context,
        price,
        quantity,
        prorationDate,
        withheldShare,
      );

      await teamLock.assertOwned();
      if (!(await removeVacantSeats(organizationId, givenUp))) {
        return NextResponse.json(
          { error: "Team usage just changed. Please try again." },
          { status: 409 },
        );
      }
      try {
        await stripe.subscriptions.update(activeSubscription.id, {
          items: [
            {
              id: subscriptionItem.id,
              quantity: quantity,
            },
          ],
          proration_behavior: "create_prorations",
          proration_date: prorationDate,
          ...(adjustmentItem && { add_invoice_items: [adjustmentItem] }),
        });
      } catch (updateError) {
        console.error("Error updating subscription for seat decrease:", {
          error: updateError,
          subscriptionId: activeSubscription.id,
          requestedQuantity: quantity,
        });

        // After an unknown outcome the seats may be gone, so leave them out.
        if (isDefinitiveStripeRejection(updateError)) {
          await restoreVacantSeats(organizationId, givenUp).catch((error) => {
            console.error("Failed to restore vacant seats:", {
              error,
              organizationId,
            });
          });
        }

        const errorMessage =
          updateError instanceof Error
            ? updateError.message
            : "Failed to reduce seats";

        return NextResponse.json(
          {
            error: `Failed to reduce seats: ${errorMessage}. Please try again.`,
          },
          { status: 500 },
        );
      }

      if (adjustmentItem) {
        // The reduction is complete, so a missing label must not fail it.
        await describeSeatUsageAdjustment(organization.stripeCustomerId!).catch(
          (error) => {
            console.error("Failed to describe seat usage adjustment:", error);
          },
        );
      }

      return NextResponse.json({
        success: true,
        message: `Seats reduced to ${quantity}. Any unused part of the removed seats has been credited to your account.`,
        newQuantity: quantity,
      });
    }
  } catch (error: unknown) {
    if (error instanceof TeamInvitationLockUnavailableError) {
      return NextResponse.json(
        { error: "Seats can't be changed right now. Please try again." },
        { status: 503 },
      );
    }
    const errorMessage =
      error instanceof Error ? error.message : "An error occurred";
    console.error("Failed to update seats:", error);
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  } finally {
    await teamLock?.release().catch((error) => {
      console.error("Failed to release team lock:", error);
    });
  }
};
