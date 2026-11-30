// Recognize the same billing account after returning from Stripe. A fresh salt
// prevents separate payment markers from linking back to each other.
export const RESUME_PAYMENT_MARKER_KEY = "hackerai:pause-resume-payment";

const VERSION = "v1";
const RECORD_PATTERN = /^v1\.([0-9a-f]{32})\.([0-9a-f]{64})$/;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

async function digestScope(salt: string, scope: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${VERSION}:${salt}:${scope}`),
  );
  return toHex(new Uint8Array(digest));
}

// An async check may finish after a new payment or another check has consumed
// the marker. Only the check that removes its own record may refresh.
export function clearResumePaymentMarker(expected?: string): boolean {
  try {
    const storage = window.sessionStorage;
    if (
      expected !== undefined &&
      storage.getItem(RESUME_PAYMENT_MARKER_KEY) !== expected
    ) {
      return false;
    }
    storage.removeItem(RESUME_PAYMENT_MARKER_KEY);
    return true;
  } catch {
    return false;
  }
}

export function readResumePaymentMarker(): string | null {
  let record: string | null;
  try {
    record = window.sessionStorage.getItem(RESUME_PAYMENT_MARKER_KEY);
  } catch {
    return null;
  }
  if (record === null || RECORD_PATTERN.test(record)) return record;
  // Also remove raw account IDs left by an earlier version of the tab.
  clearResumePaymentMarker(record);
  return null;
}

/**
 * Compute a record without touching storage, so a caller can drop it if the
 * account changed while the digest was pending. Null when Web Crypto is
 * unavailable; the customer can still pay without it.
 */
export async function createResumePaymentMarker(
  scope: string,
): Promise<string | null> {
  try {
    const salt = toHex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
    return `${VERSION}.${salt}.${await digestScope(salt, scope)}`;
  } catch {
    return null;
  }
}

export function storeResumePaymentMarker(record: string): void {
  try {
    window.sessionStorage.setItem(RESUME_PAYMENT_MARKER_KEY, record);
  } catch {
    // Storage is unavailable; the refresh after payment is best-effort.
  }
}

export async function resumePaymentMarkerMatches(
  record: string,
  scope: string,
): Promise<boolean> {
  const match = RECORD_PATTERN.exec(record);
  if (!match) return false;
  try {
    return (await digestScope(match[1], scope)) === match[2];
  } catch {
    return false;
  }
}
