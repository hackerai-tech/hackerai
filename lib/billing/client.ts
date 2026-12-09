import type {
  BillingPortalFlow,
  BillingPortalOptions,
  DowngradeSubscriptionInput,
  DowngradeSubscriptionResult,
  CancelSubscriptionInput,
  CancelSubscriptionResult,
  GetRetentionOffersInput,
  KeepSubscriptionResult,
  PauseSubscriptionInput,
  PauseSubscriptionResult,
  ResumeSubscriptionResult,
  RetentionOffers,
  SubscriptionCancellationStatus,
} from "@/lib/billing/api-types";

export class BillingRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "BillingRequestError";
  }
}

const BILLING_REQUEST_TIMEOUT_MS = 15_000;
const BILLING_REQUEST_TIMEOUT_MESSAGE =
  "Billing request timed out. Please try again.";
/** Matches `Cache-Control: private, max-age=180` on `/api/billing/subscription-status`. */
export const SUBSCRIPTION_STATUS_CACHE_TTL_MS = 180_000;

let subscriptionStatusCacheBypassUntil = 0;

/**
 * Forces subsequent `getSubscriptionCancellationStatus()` reads to bypass the
 * browser's private HTTP cache for the route's cache window so recent billing
 * mutations are not shadowed by a pre-mutation cached response.
 */
export function invalidateSubscriptionStatusCache(
  ttlMs = SUBSCRIPTION_STATUS_CACHE_TTL_MS,
): void {
  subscriptionStatusCacheBypassUntil =
    ttlMs > 0
      ? Math.max(subscriptionStatusCacheBypassUntil, Date.now() + ttlMs)
      : 0;
}

function billingRequestSignal(
  signal: RequestInit["signal"],
): RequestInit["signal"] {
  if (signal) return signal;
  if (typeof AbortSignal === "undefined") return undefined;

  const timeout = (
    AbortSignal as typeof AbortSignal & {
      timeout?: (milliseconds: number) => AbortSignal;
    }
  ).timeout;

  return timeout?.(BILLING_REQUEST_TIMEOUT_MS);
}

function isAbortLikeError(error: unknown) {
  const name =
    error && typeof error === "object" && "name" in error
      ? String((error as { name?: unknown }).name)
      : "";

  return name === "AbortError" || name === "TimeoutError";
}

async function readBillingError(response: Response): Promise<string> {
  const fallback = `Billing request failed (${response.status})`;

  try {
    const body = (await response.json()) as {
      error?: unknown;
      message?: unknown;
    };
    if (typeof body.error === "string" && body.error) return body.error;
    if (typeof body.message === "string" && body.message) return body.message;
  } catch {}

  return fallback;
}

async function billingFetchJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  let response: Response;

  try {
    response = await fetch(path, {
      cache: "no-store",
      ...init,
      signal: billingRequestSignal(init.signal),
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
    });
  } catch (error) {
    if (isAbortLikeError(error)) {
      throw new Error(BILLING_REQUEST_TIMEOUT_MESSAGE);
    }

    throw error;
  }

  if (!response.ok) {
    throw new BillingRequestError(
      await readBillingError(response),
      response.status,
    );
  }

  return (await response.json()) as T;
}

async function billingMutationJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  try {
    return await billingFetchJson<T>(path, init);
  } finally {
    invalidateSubscriptionStatusCache();
  }
}

export async function getSubscriptionCancellationStatus(options?: {
  fresh?: boolean;
}): Promise<SubscriptionCancellationStatus> {
  const forceFresh =
    Boolean(options?.fresh) || Date.now() < subscriptionStatusCacheBypassUntil;
  const path = forceFresh
    ? "/api/billing/subscription-status?fresh=1"
    : "/api/billing/subscription-status";
  return billingFetchJson<SubscriptionCancellationStatus>(path, {
    cache: forceFresh ? "no-store" : "default",
  });
}

export async function redirectToBillingPortal(
  flow?: BillingPortalFlow,
  options?: BillingPortalOptions,
): Promise<string> {
  const { url } = await billingFetchJson<{ url?: unknown }>(
    "/api/billing/portal",
    {
      method: "POST",
      ...((flow || options) && { body: JSON.stringify({ flow, ...options }) }),
    },
  );

  if (typeof url !== "string" || !url) {
    throw new Error("Failed to open billing portal");
  }

  return url;
}

export async function openRenewalInvoice(): Promise<string> {
  const { url } = await billingFetchJson<{ url?: unknown }>(
    "/api/billing/renewal-invoice",
    { method: "POST" },
  );
  if (typeof url !== "string" || !url)
    throw new Error("Failed to open invoice payment page");
  return url;
}

export async function keepSubscription(): Promise<KeepSubscriptionResult> {
  return billingMutationJson<KeepSubscriptionResult>("/api/billing/keep", {
    method: "POST",
  });
}

export async function cancelSubscription(
  input: CancelSubscriptionInput,
): Promise<CancelSubscriptionResult> {
  return billingMutationJson<CancelSubscriptionResult>("/api/billing/cancel", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function getRetentionOffers(
  input: GetRetentionOffersInput,
): Promise<RetentionOffers> {
  return billingFetchJson<RetentionOffers>("/api/billing/retention-offers", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function pauseSubscription(
  input: PauseSubscriptionInput,
): Promise<PauseSubscriptionResult> {
  return billingMutationJson<PauseSubscriptionResult>("/api/billing/pause", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function downgradeSubscription(
  input: DowngradeSubscriptionInput,
): Promise<DowngradeSubscriptionResult> {
  return billingMutationJson<DowngradeSubscriptionResult>(
    "/api/billing/downgrade",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export async function resumeSubscription(): Promise<ResumeSubscriptionResult> {
  return billingMutationJson<ResumeSubscriptionResult>("/api/billing/resume", {
    method: "POST",
  });
}
