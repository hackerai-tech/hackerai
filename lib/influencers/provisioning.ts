import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  DEFAULT_ANNUAL_BPS,
  DEFAULT_MONTHLY_BPS,
  validPartnerCode,
} from "./policy";

export const partnerRequestSchema = z
  .object({
    targetUrl: z.url(),
    stripeAccountId: z.string().startsWith("acct_"),
    live: z.boolean(),
    code: z.string().refine(validPartnerCode),
    name: z.string().trim().min(1).max(100),
    email: z
      .email()
      .max(254)
      .transform((email) => email.toLowerCase()),
    monthlyBps: z.number().int().min(0).max(10000).default(DEFAULT_MONTHLY_BPS),
    annualBps: z.number().int().min(0).max(10000).default(DEFAULT_ANNUAL_BPS),
  })
  .strict();

// Operator credentials must never follow redirects or travel over public HTTP.
export function partnerProvisioningUrl(base: string): URL {
  const url = new URL(base);
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  ) {
    throw new Error(
      "Partner creation requires HTTPS (HTTP is allowed only on localhost)",
    );
  }
  return new URL("/api/internal/influencers/partners", url.origin);
}

// The web origin is operator-supplied. Never send it the reusable Convex
// credential. A captured proof only covers this exact, idempotent create.
function signature(
  key: string,
  endpoint: URL,
  timestamp: string,
  digest: string,
) {
  return createHmac("sha256", key)
    .update(
      [
        "hackerai:partner-create:v1",
        "POST",
        endpoint.href,
        timestamp,
        digest,
      ].join("\n"),
    )
    .digest("hex");
}

export function partnerAuthorization(key: string, endpoint: URL, body: string) {
  const timestamp = String(Date.now());
  const digest = createHash("sha256").update(body).digest("hex");
  return `PartnerV1 ${timestamp}.${digest}.${signature(key, endpoint, timestamp, digest)}`;
}

/** Authenticate the declared digest before reading the bounded body. */
export function authorizedPartnerDigest(
  key: string,
  endpoint: URL,
  header: string,
) {
  const match = /^PartnerV1 (\d{13})\.([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(
    header,
  );
  if (!match) return null;
  const [, timestamp, digest, proof] = match;
  if (Math.abs(Date.now() - Number(timestamp)) > 60_000) return null;
  const expected = signature(key, endpoint, timestamp, digest);
  return timingSafeEqual(Buffer.from(expected), Buffer.from(proof))
    ? digest
    : null;
}
