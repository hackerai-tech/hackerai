import type {
  BillingRecoverySurface,
  RenewalSwitchOffer,
} from "@/lib/billing/api-types";

const EVENT_NAME = "hackerai:open-renewal-switch";

export type RenewalSwitchRequest = {
  offer: RenewalSwitchOffer;
  surface: BillingRecoverySurface;
  /** Unpaid renewal balance, already formatted. */
  renewalAmount: string | null;
  /** Lets the surface that opened the dialog refresh its billing status. */
  onChanged: () => Promise<unknown>;
};

/**
 * The dialog lives in the app layout, not in the notice that opens it: the
 * notice unmounts as soon as Ultra is canceled, while checkout still has to
 * open and stay reachable.
 */
export function openRenewalSwitch(request: RenewalSwitchRequest): void {
  window.dispatchEvent(
    new CustomEvent<RenewalSwitchRequest>(EVENT_NAME, { detail: request }),
  );
}

export function onOpenRenewalSwitch(
  callback: (request: RenewalSwitchRequest) => void,
): () => void {
  const handler = (event: Event) =>
    callback((event as CustomEvent<RenewalSwitchRequest>).detail);
  window.addEventListener(EVENT_NAME, handler);
  return () => window.removeEventListener(EVENT_NAME, handler);
}
