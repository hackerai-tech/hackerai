export const CHECKOUT_AUTH_RECOVERY_FLAG = "checkout-auth-recovery";

/** Same exposure shape for both arms and channels. Never send payment identifiers. */
export function checkoutAuthExposure(
  variant: "control" | "test",
  surface: "pricing_dialog" | "reminder",
  plan: string,
  status: "open" | "expired",
) {
  return {
    [`$feature/${CHECKOUT_AUTH_RECOVERY_FLAG}`]: variant,
    variant,
    surface,
    requested_plan: plan,
    checkout_status: status,
  };
}
