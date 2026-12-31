import type Stripe from "stripe";
import { stripe } from "@/app/api/stripe";
import { isSeatUsageAdjustmentLine } from "@/lib/billing/seat-reduction-credit";
import type { SubscriptionInvoiceLineFacts } from "@/lib/billing/subscription-invoice-reset";
import { stripeObjectId } from "@/lib/billing/subscription-payment-failure";

/** Return every invoice line, following Stripe pagination when necessary. */
export async function invoiceLineItems(
  invoice: Stripe.Invoice,
): Promise<Stripe.InvoiceLineItem[]> {
  let lines = invoice.lines?.data ?? [];
  if (invoice.lines?.has_more) {
    lines = [];
    for await (const line of stripe.invoices.listLineItems(invoice.id, {
      limit: 100,
    })) {
      lines.push(line);
    }
  }
  return lines;
}

export function invoiceLineSubscriptionId(
  line: Stripe.InvoiceLineItem,
): string | undefined {
  return (
    stripeObjectId(line.subscription) ??
    line.parent?.subscription_item_details?.subscription ??
    line.parent?.invoice_item_details?.subscription ??
    undefined
  );
}

export function invoiceLinePriceId(
  line: Stripe.InvoiceLineItem,
): string | undefined {
  return (
    stripeObjectId(line.pricing?.price_details?.price) ??
    stripeObjectId(
      (
        line as Stripe.InvoiceLineItem & {
          price?: string | Stripe.Price | null;
        }
      ).price,
    ) ??
    undefined
  );
}

export function invoiceLineIsProration(line: Stripe.InvoiceLineItem): boolean {
  return (
    line.parent?.subscription_item_details?.proration === true ||
    line.parent?.invoice_item_details?.proration === true
  );
}

export function invoiceLineFacts(
  line: Stripe.InvoiceLineItem,
): SubscriptionInvoiceLineFacts {
  return {
    subscriptionId: invoiceLineSubscriptionId(line),
    priceId: invoiceLinePriceId(line),
    proration: invoiceLineIsProration(line),
    amount: line.amount,
    ...(typeof line.quantity === "number" && { quantity: line.quantity }),
    periodStartSeconds: line.period?.start,
    periodEndSeconds: line.period?.end,
    creditedInvoiceId:
      line.parent?.subscription_item_details?.proration_details?.credited_items
        ?.invoice ?? undefined,
    ...(isSeatUsageAdjustmentLine(line) && { seatUsageAdjustment: true }),
  };
}
