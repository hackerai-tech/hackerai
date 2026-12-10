import Stripe from "stripe";

export function extractInvoicePaymentIntentId(
  invoice: Stripe.Invoice,
): string | undefined {
  const paymentIntent = (
    invoice as unknown as {
      payment_intent?: string | { id: string } | null;
    }
  ).payment_intent;
  return typeof paymentIntent === "string" ? paymentIntent : paymentIntent?.id;
}

export async function getDefaultPaymentMethodId(
  stripe: Stripe,
  customerId: string,
): Promise<string | null> {
  // First check active subscriptions
  const subscriptions = await stripe.subscriptions.list({
    customer: customerId,
    status: "active",
    limit: 1,
  });

  const subPm = subscriptions.data?.[0]?.default_payment_method;
  const subPmId = typeof subPm === "string" ? subPm : subPm?.id || null;
  if (subPmId) {
    return subPmId;
  }

  // Fall back to customer's default payment method
  const customerResponse = await stripe.customers.retrieve(customerId);
  if (customerResponse.deleted) {
    return null;
  }
  // Type narrowing: after the deleted check, we know it's a Customer
  const customer = customerResponse as Stripe.Customer;

  const pm = customer.invoice_settings?.default_payment_method;
  return typeof pm === "string" ? pm : pm?.id || null;
}

export type AutoReloadInvoiceResult = {
  success: boolean;
  invoiceId?: string;
  paymentIntentId?: string;
  error?: string;
  failureKind?: "definitive" | "indeterminate" | "released";
};

export async function createAutoReloadInvoice(
  stripe: Stripe,
  params: {
    customerId: string;
    paymentMethodId: string;
    amountCents: number;
    operationId: string;
    existingInvoiceId: string | undefined;
    metadata: Record<string, string>;
    description: string;
    recordInvoice: (invoiceId: string) => Promise<void>;
  },
): Promise<AutoReloadInvoiceResult> {
  const {
    customerId,
    paymentMethodId,
    amountCents,
    operationId,
    existingInvoiceId,
    metadata,
    description,
    recordInvoice,
  } = params;
  let invoice: Stripe.Invoice | undefined;

  try {
    // Every POST in the invoice sequence uses the same persisted operation as
    // its idempotency root. Retrying after a timeout therefore resumes the
    // original invoice instead of charging the card again.
    invoice = existingInvoiceId
      ? await stripe.invoices.retrieve(existingInvoiceId)
      : await stripe.invoices.create(
          {
            customer: customerId,
            collection_method: "send_invoice",
            days_until_due: 0,
            auto_advance: false,
            pending_invoice_items_behavior: "exclude",
            metadata,
          },
          { idempotencyKey: `${operationId}:invoice` },
        );

    if (!existingInvoiceId) {
      await recordInvoice(invoice.id);
    }

    if (invoice.status === "draft") {
      await stripe.invoiceItems.create(
        {
          customer: customerId,
          invoice: invoice.id,
          amount: amountCents,
          currency: "usd",
          description,
        },
        { idempotencyKey: `${operationId}:item` },
      );

      invoice = await stripe.invoices.finalizeInvoice(
        invoice.id,
        {},
        { idempotencyKey: `${operationId}:finalize` },
      );
    }

    // Check if already paid (shouldn't happen, but handle it)
    if (invoice.status === "paid") {
      return {
        success: true,
        invoiceId: invoice.id,
        paymentIntentId: extractInvoicePaymentIntentId(invoice),
      };
    }

    if (invoice.status !== "open") {
      return {
        success: false,
        invoiceId: invoice.id,
        error: `Invoice status: ${invoice.status}`,
        failureKind: "definitive",
      };
    }

    const paidInvoice = await stripe.invoices.pay(
      invoice.id,
      { payment_method: paymentMethodId },
      { idempotencyKey: `${operationId}:pay` },
    );

    if (paidInvoice.status === "paid") {
      return {
        success: true,
        invoiceId: paidInvoice.id,
        paymentIntentId: extractInvoicePaymentIntentId(paidInvoice),
      };
    }

    return {
      success: false,
      invoiceId: paidInvoice.id,
      error: `Invoice status: ${paidInvoice.status}`,
      failureKind: "definitive",
    };
  } catch (error) {
    const message =
      error instanceof Stripe.errors.StripeError
        ? error.message
        : "Payment failed";
    const stripeErrorType =
      error instanceof Stripe.errors.StripeError
        ? (error as Stripe.errors.StripeError).type
        : undefined;
    const definitive = stripeErrorType === "StripeCardError";
    const released =
      stripeErrorType === "StripeAuthenticationError" ||
      stripeErrorType === "StripePermissionError" ||
      stripeErrorType === "StripeInvalidRequestError";
    if (definitive && invoice && invoice.status === "open") {
      try {
        await stripe.invoices.voidInvoice(
          invoice.id,
          {},
          { idempotencyKey: `${operationId}:void` },
        );
      } catch {
        // Do not forget an invoice that might still be payable. Retain the
        // operation for reconciliation if voiding did not complete cleanly.
        return {
          success: false,
          invoiceId: invoice.id,
          error: message,
          failureKind: "indeterminate",
        };
      }
    }
    return {
      success: false,
      invoiceId: invoice?.id,
      error: message,
      failureKind: definitive
        ? "definitive"
        : released && !invoice?.id
          ? "released"
          : "indeterminate",
    };
  }
}

export const isMissingStripeResource = (error: unknown): boolean => {
  const stripeError = error as {
    type?: string;
    code?: string;
    statusCode?: number;
  };
  return (
    stripeError?.type === "StripeInvalidRequestError" &&
    (stripeError.code === "resource_missing" || stripeError.statusCode === 404)
  );
};

export type RetireAutoReloadInvoiceResult =
  | { status: "released" }
  | { status: "paid"; invoice: Stripe.Invoice }
  | { status: "indeterminate" };

/**
 * Retire a known unpaid invoice before clearing a stale wallet operation.
 * Draft invoices cannot have charged the customer and can be deleted; open
 * invoices are voided with a stable idempotency key. Any ambiguous Stripe
 * result keeps the operation quarantined for the next reconciliation pass.
 */
export async function retireAutoReloadInvoice(
  stripe: Stripe,
  invoice: Stripe.Invoice,
  operationId: string,
): Promise<RetireAutoReloadInvoiceResult> {
  if (invoice.status === "paid") return { status: "paid", invoice };
  if (invoice.status === "void" || invoice.status === "uncollectible") {
    return { status: "released" };
  }

  try {
    if (invoice.status === "draft") {
      await stripe.invoices.del(invoice.id);
      return { status: "released" };
    }
    if (invoice.status === "open") {
      const voidedInvoice = await stripe.invoices.voidInvoice(
        invoice.id,
        {},
        { idempotencyKey: `${operationId}:void-stale` },
      );
      if (voidedInvoice.status === "void") return { status: "released" };
      if (voidedInvoice.status === "paid") {
        return { status: "paid", invoice: voidedInvoice };
      }
    }
  } catch (error) {
    if (isMissingStripeResource(error)) return { status: "released" };
    try {
      const latestInvoice = await stripe.invoices.retrieve(invoice.id);
      if (latestInvoice.status === "paid") {
        return { status: "paid", invoice: latestInvoice };
      }
      if (
        latestInvoice.status === "void" ||
        latestInvoice.status === "uncollectible"
      ) {
        return { status: "released" };
      }
    } catch (reconcileError) {
      if (isMissingStripeResource(reconcileError)) {
        return { status: "released" };
      }
    }
  }

  return { status: "indeterminate" };
}
