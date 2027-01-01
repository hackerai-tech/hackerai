import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { RenewalSwitchOffer } from "@/lib/billing/api-types";

const STORAGE_KEY = "hackerai:billing:pending-renewal-switch:v1";
const CHANGED_EVENT = "hackerai:pending-renewal-switch-changed";
/** Stripe closes an unpaid checkout after 24 hours. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type PendingRenewalSwitch = {
  /** User and organization that accepted; nobody else may see it. */
  scope: string;
  offer: RenewalSwitchOffer;
  expiresAt: number;
};

function read(): PendingRenewalSwitch | null {
  try {
    const stored = JSON.parse(
      window.localStorage.getItem(STORAGE_KEY) ?? "null",
    ) as PendingRenewalSwitch | null;
    return stored &&
      stored.expiresAt > Date.now() &&
      stored.offer.targetPlan === "pro-plus-monthly-plan" &&
      Number.isFinite(stored.offer.targetAmountDollars) &&
      /^[a-z]{3}$/i.test(stored.offer.currency)
      ? stored
      : null;
  } catch {
    return null;
  }
}

function write(value: PendingRenewalSwitch | null) {
  try {
    if (value) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Only the reminder is lost; the checkout dialog still works.
  }
  window.dispatchEvent(new Event(CHANGED_EVENT));
}

/** Ultra is canceled and Pro+ is not paid yet. */
export function rememberRenewalSwitch(
  scope: string,
  offer: RenewalSwitchOffer,
): void {
  write({ scope, offer, expiresAt: Date.now() + MAX_AGE_MS });
}

/** This account chose another plan or hid the reminder. */
export function forgetRenewalSwitch(scope: string): void {
  if (read()?.scope === scope) write(null);
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGED_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(CHANGED_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

const getServerSnapshot = () => null;

/** An accepted Pro+ switch this account has not paid for, or null. */
export function usePendingRenewalSwitch(
  scope: string | null,
): PendingRenewalSwitch | null {
  // A string, so an unchanged value does not look like a new snapshot.
  const snapshot = useSyncExternalStore(
    subscribe,
    () => {
      const stored = read();
      return stored && stored.scope === scope ? JSON.stringify(stored) : null;
    },
    getServerSnapshot,
  );
  const pending = useMemo(
    () => (snapshot ? (JSON.parse(snapshot) as PendingRenewalSwitch) : null),
    [snapshot],
  );
  const expiresAt = pending?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    // Nothing else re-reads the record while the app is left open.
    const timer = setTimeout(
      () => window.dispatchEvent(new Event(CHANGED_EVENT)),
      expiresAt - Date.now(),
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);
  return pending;
}
