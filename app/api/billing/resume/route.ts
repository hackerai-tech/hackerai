import { NextResponse, after } from "next/server";

import resumeSubscription from "@/lib/actions/resume-subscription";
import { billingRouteErrorResponse } from "@/lib/billing/api-response";
import { phLogger } from "@/lib/posthog/server";
import { rejectUnsafeRequest } from "@/lib/security/same-origin-request";

export const dynamic = "force-dynamic";
// Both resume senders must finish before an operator can release a Stripe key.
export const maxDuration = 120;

/** Resume a paused plan immediately instead of waiting for the resume date. */
export async function POST(request: Request) {
  const rejection = rejectUnsafeRequest(request);
  if (rejection) return rejection;
  try {
    const result = await resumeSubscription();
    after(() => phLogger.flush());
    return NextResponse.json(result);
  } catch (error) {
    after(() => phLogger.flush());
    return billingRouteErrorResponse(error);
  }
}
