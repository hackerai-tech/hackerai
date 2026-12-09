"use client";

import { createContext, useContext, type ReactNode } from "react";

// Defaults to billing on, so surfaces rendered outside the provider keep the
// hosted behavior.
const BillingAvailabilityContext = createContext(true);

/**
 * Supplies whether this deployment can sell plans. The root layout reads it
 * from the server (`isBillingConfigured`), because browsers never see
 * STRIPE_SECRET_KEY.
 */
export function BillingAvailabilityProvider({
  billingEnabled,
  children,
}: {
  billingEnabled: boolean;
  children: ReactNode;
}) {
  return (
    <BillingAvailabilityContext.Provider value={billingEnabled}>
      {children}
    </BillingAvailabilityContext.Provider>
  );
}

/**
 * False on a self-hosted install without Stripe, where upgrade, checkout and
 * billing-management actions cannot work and should not be shown.
 */
export const useBillingEnabled = (): boolean =>
  useContext(BillingAvailabilityContext);
