import { createHmac, timingSafeEqual } from "node:crypto";

type ReviewDay = {
  convexUrl: string;
  stripeCustomerId: string;
  chicagoDay: string;
};

// The web deployment knows its branch-specific Convex URL. Trigger Preview
// workers inherit a shared URL. Bind the web-selected destination to this
// exact branch and review before the worker can use its service credentials.
export function signPaymentRiskPreview(
  day: ReviewDay,
  branch: string,
  key: string,
): string {
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        "payment-risk-preview-v1",
        branch,
        day.convexUrl,
        day.stripeCustomerId,
        day.chicagoDay,
      ]),
    )
    .digest("hex");
}

export function matchesPaymentRiskPreview(
  day: ReviewDay & { previewProof?: string },
  branch: string | undefined,
  key: string,
): boolean {
  if (
    !branch ||
    !/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(day.convexUrl) ||
    !day.previewProof ||
    !/^[0-9a-f]{64}$/.test(day.previewProof)
  )
    return false;
  return timingSafeEqual(
    Buffer.from(day.previewProof, "hex"),
    Buffer.from(signPaymentRiskPreview(day, branch, key), "hex"),
  );
}
