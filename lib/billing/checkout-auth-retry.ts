import { createHash } from "node:crypto";
import {
  readImmediateMarker,
  IMMEDIATE_FLAG,
  type ImmediateMarker,
} from "./checkout-auth-marker";
import { stripe } from "@/app/api/stripe";
import {
  findCheckoutAuthRecovery,
  type CheckoutAuthRecovery,
  type CheckoutAuthRecoveryPlan,
} from "@/lib/billing/checkout-auth-recovery";
import { getPostHogFeatureFlagVariantForUser } from "@/lib/posthog/server";
import { CHECKOUT_AUTH_RECOVERY_FLAG } from "@/lib/experiments/checkout-auth-recovery";

const ATTEMPT_PATTERN = /^(?:i\.)?[A-Za-z0-9_-]{43}$/;
const RETURN_PATH_PATTERN = /^\/c\/[A-Za-z0-9_-]{1,128}$/;

export type CheckoutAuthRecoveryVariant = "control" | "test";

/** Client-safe view: no Stripe identifiers or URLs. */
export type CheckoutAuthRecoveryView = {
  variant: CheckoutAuthRecoveryVariant;
  plan: CheckoutAuthRecoveryPlan;
  amountCents: number;
  attempt: string;
  status: "open" | "expired";
  immediate?: true;
  validUntil?: number;
};

type ResolvedRecovery = {
  variant: CheckoutAuthRecoveryVariant;
  recovery: CheckoutAuthRecovery;
  attempt: string;
};

/** Opaque, stable per exact Session and Price. Not a credential. */
export function attemptFor(
  userId: string,
  customerId: string,
  recovery: CheckoutAuthRecovery,
): string {
  return createHash("sha256")
    .update(
      [
        "checkout-auth-recovery:v1",
        userId,
        customerId,
        recovery.sessionId,
        recovery.priceId,
        recovery.paymentAttempt,
        recovery.status,
      ].join("\0"),
    )
    .digest("base64url");
}

/** Mirrors the origins /api/subscribe uses when it creates a session. */
function trustedReturnOrigins(): Set<string> {
  const origins = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    try {
      origins.add(new URL(raw).origin);
    } catch {
      // Misconfigured origins are simply not trusted.
    }
  };
  if (process.env.VERCEL_ENV === "preview" && process.env.VERCEL === "1") {
    for (const host of [process.env.VERCEL_BRANCH_URL, process.env.VERCEL_URL])
      if (host) add(`https://${host}`);
  } else {
    add(process.env.NEXT_PUBLIC_BASE_URL);
  }
  return origins;
}

function isTrustedReturnUrl(raw: string | null, origins: Set<string>) {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    return (
      origins.has(url.origin) &&
      !url.username &&
      !url.password &&
      (url.pathname === "/" || RETURN_PATH_PATTERN.test(url.pathname))
    );
  } catch {
    return false;
  }
}

function isHostedStripeCheckoutUrl(raw: string | null): raw is string {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      url.hostname === "checkout.stripe.com" &&
      !url.port &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export function trustedCheckoutOrigin(
  recovery: CheckoutAuthRecovery,
): string | null {
  const origins = trustedReturnOrigins();
  if (
    (recovery.status === "open" && !isHostedStripeCheckoutUrl(recovery.url)) ||
    !isTrustedReturnUrl(recovery.successUrl, origins) ||
    !isTrustedReturnUrl(recovery.cancelUrl, origins)
  )
    return null;
  return new URL(recovery.successUrl!).origin;
}

/** Recomputes eligibility from the authenticated payer; accepts no client identity. */
export async function resolveRecovery(
  payer: {
    userId: string;
    customerId: string;
    organizationId: string;
  },
  marker?: ImmediateMarker,
): Promise<ResolvedRecovery | null> {
  const { userId, customerId } = payer;

  const variant = await getPostHogFeatureFlagVariantForUser(
    marker ? IMMEDIATE_FLAG : CHECKOUT_AUTH_RECOVERY_FLAG,
    userId,
    { sendFeatureFlagEvents: false },
  );
  if (variant !== "control" && variant !== "test") return null;

  if (marker && variant !== marker.variant) return null;
  const recovery = await findCheckoutAuthRecovery(stripe, {
    userId,
    customerId,
    organizationId: payer.organizationId,
  });
  if (!recovery) return null;

  const attempt = attemptFor(userId, customerId, recovery);
  if (marker && (recovery.status !== "open" || marker.attempt !== attempt))
    return null;
  if (!trustedCheckoutOrigin(recovery)) return null;
  return {
    variant,
    recovery,
    attempt: marker ? "i." + attempt : attempt,
  };
}

/** Called only by the guarded subscribe route, never as a public server action. */
export async function verifyCheckoutAuthRetry(input: {
  userId: string;
  customerId: string;
  organizationId: string;
  attempt: string;
  plan: string;
  priceId: string;
}) {
  if (typeof input.attempt !== "string" || !ATTEMPT_PATTERN.test(input.attempt))
    return null;
  const immediate = input.attempt.startsWith("i.");
  const marker = immediate
    ? await readImmediateMarker(input.userId).catch(() => null)
    : null;
  if (immediate && !marker) return null;
  const resolved = await resolveRecovery(input, marker ?? undefined);
  if (
    !resolved ||
    resolved.variant !== "test" ||
    resolved.attempt !== input.attempt ||
    resolved.recovery.plan !== input.plan ||
    resolved.recovery.priceId !== input.priceId
  )
    return null;
  return resolved.recovery;
}
