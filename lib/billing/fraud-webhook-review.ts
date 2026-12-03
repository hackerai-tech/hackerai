export const DELETED_CUSTOMER_DISPUTE_REVIEW = "deleted_customer_dispute";
export const DELETED_CUSTOMER_EFW_REVIEW =
  "deleted_customer_early_fraud_warning";

export type DeletedCustomerReview =
  typeof DELETED_CUSTOMER_DISPUTE_REVIEW | typeof DELETED_CUSTOMER_EFW_REVIEW;

/** Deleted-customer reviews may only be recorded before Stripe cleanup. */
export function isDeletedCustomerReview(
  reason: string,
): reason is DeletedCustomerReview {
  return (
    reason === DELETED_CUSTOMER_DISPUTE_REVIEW ||
    reason === DELETED_CUSTOMER_EFW_REVIEW
  );
}
