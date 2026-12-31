import type Stripe from "stripe";
import { stripe } from "@/app/api/stripe";
import {
  invoiceLineFacts,
  invoiceLineItems,
} from "@/lib/billing/invoice-lines";
import { priceBillingInterval } from "@/lib/billing/subscription-mrr";
import { addedTeamSeats } from "@/lib/billing/team-seat-allowance";
import {
  addTeamSeats,
  takeTeamSeats,
  TEAM_SEAT_POINTS,
} from "@/lib/rate-limit";

/**
 * Stripe retries a webhook for three days, and an invoice can be paid up to a
 * day after it is issued, so an older increase is already recorded.
 */
const PENDING_WEBHOOK_WINDOW_SECONDS = 4 * 24 * 60 * 60;

/**
 * Record seats bought partway through a period with the included usage their
 * prorated price paid for. Recording the same invoice again changes nothing.
 */
export async function recordAddedTeamSeats(
  invoice: Stripe.Invoice,
  subscription: Stripe.Subscription,
  orgId: string,
  memberUserIds: string[],
): Promise<void> {
  const item = subscription.items.data[0];
  if (!item || item.current_period_end * 1000 <= Date.now()) return;

  const added = addedTeamSeats(
    (await invoiceLineItems(invoice)).map(invoiceLineFacts),
    {
      priceId: item.price.id,
      isYearly: priceBillingInterval(item.price) === "year",
      periodStartMs: item.current_period_start * 1000,
      periodEndMs: item.current_period_end * 1000,
    },
    TEAM_SEAT_POINTS,
  );
  if (!added) return;

  // Members who have not sent a request yet are on the seats bought earlier.
  await takeTeamSeats(orgId, memberUserIds);
  await addTeamSeats(orgId, invoice.id, added);
}

/**
 * Record paid seat increases whose webhook has not arrived yet. Call this under
 * the Team lock before seats are given up or offered to someone, so both work
 * from every seat that was bought and the late webhook has nothing left to add.
 */
export async function recordPendingTeamSeats(
  subscription: Stripe.Subscription,
  orgId: string,
  memberUserIds: string[],
): Promise<void> {
  const invoices = stripe.invoices.list({
    subscription: subscription.id,
    status: "paid",
    created: {
      gte: Math.floor(Date.now() / 1000) - PENDING_WEBHOOK_WINDOW_SECONDS,
    },
    limit: 100,
  });
  for await (const invoice of invoices) {
    if (invoice.billing_reason !== "subscription_update") continue;
    await recordAddedTeamSeats(invoice, subscription, orgId, memberUserIds);
  }
}
