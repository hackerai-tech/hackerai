import type { SubscriptionCancellationStatus } from "./api-types";

/** Preserve invoice-only events from older status responses without guessing a subscription. */
export function recoveryProperties(status?: SubscriptionCancellationStatus) {
  return {
    ...(status?.latestInvoiceId && {
      stripe_invoice_id: status.latestInvoiceId,
      ...(status.renewalSubscriptionId && {
        stripe_subscription_id: status.renewalSubscriptionId,
      }),
    }),
    ...(status?.renewalPaymentRequired &&
      !status.checkoutRequiresReview && {
        recovery_reason: status.renewalPaymentFailure ?? "unknown",
      }),
  };
}
