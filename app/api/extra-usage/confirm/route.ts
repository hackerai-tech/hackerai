import { NextRequest, NextResponse } from "next/server";
import { stripe } from "@/app/api/stripe";
import {
  fulfillPaidExtraUsagePurchase,
  logExtraUsagePurchasePending,
  parseExtraUsageCheckoutSession,
} from "@/lib/billing/extra-usage-fulfillment";
import { logExtraUsagePurchase } from "@/lib/billing/extra-usage-purchase-logging";
import { getExtraUsageReturnUrl } from "@/lib/billing/extra-usage-return";

const ROUTE = "/api/extra-usage/confirm" as const;

/**
 * GET /api/extra-usage/confirm?session_id=cs_xxx
 *
 * Landing endpoint after Stripe Checkout completes. Verifies the session
 * directly with Stripe and credits the user's balance synchronously so they
 * see the new balance immediately on return. The async webhook at
 * /api/extra-usage/webhook remains the safety net for cases where the user
 * closes the tab before this route runs — both paths share a session-scoped
 * idempotency key (`cs_<session_id>`), so whichever commits first wins.
 */
export async function GET(req: NextRequest) {
  const sessionId = req.nextUrl.searchParams.get("session_id");
  const origin = req.nextUrl.origin;

  if (!sessionId || !sessionId.startsWith("cs_")) {
    return NextResponse.redirect(origin, { status: 303 });
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (session.metadata?.type !== "extra_usage_purchase") {
      return NextResponse.redirect(origin, { status: 303 });
    }

    const parsedResult = parseExtraUsageCheckoutSession({
      session,
      routePath: ROUTE,
      requestHeaders: req.headers,
    });
    if (!parsedResult.ok) {
      return NextResponse.redirect(
        parsedResult.reason === "invalid_purchase_metadata"
          ? getExtraUsageReturnUrl(origin, session.metadata.returnPath)
          : origin,
        { status: 303 },
      );
    }

    const parsed = parsedResult.data;
    const redirectUrl = getExtraUsageReturnUrl(
      origin,
      session.metadata.returnPath,
    );
    redirectUrl.searchParams.set("extra-usage-purchased", "true");
    redirectUrl.searchParams.set(
      "amount",
      String(parsed.purchase.amountDollars),
    );

    // Async payment methods (e.g. bank debits) finalize later — webhook will
    // credit when Stripe sends `checkout.session.async_payment_succeeded` or
    // an eventual `checkout.session.completed` with `payment_status: paid`.
    if (session.payment_status !== "paid") {
      logExtraUsagePurchasePending({
        session,
        parsed,
        routePath: ROUTE,
        requestHeaders: req.headers,
      });
      redirectUrl.searchParams.set("extra-usage-pending", "true");
      return NextResponse.redirect(redirectUrl, { status: 303 });
    }

    const fulfillment = await fulfillPaidExtraUsagePurchase({
      session,
      parsed,
      fulfillmentRoute: "confirm",
      routePath: ROUTE,
      requestHeaders: req.headers,
    });
    if (!fulfillment.ok) {
      const fallback = new URL(origin);
      fallback.searchParams.set("extra-usage-purchased", "true");
      return NextResponse.redirect(fallback, { status: 303 });
    }

    if (session.metadata.resumeAfterPurchase === "true") {
      redirectUrl.searchParams.set("extra-usage-resume", "true");
    }

    return NextResponse.redirect(redirectUrl, { status: 303 });
  } catch (err) {
    logExtraUsagePurchase("error", "extra_usage_purchase_confirm_failed", {
      route: ROUTE,
      requestHeaders: req.headers,
      stripeCheckoutSessionId: sessionId,
      result: "confirm_failed",
      error: err,
    });
    // Webhook is the safety net — don't block the user on confirm failures.
    const fallback = new URL(origin);
    fallback.searchParams.set("extra-usage-purchased", "true");
    return NextResponse.redirect(fallback, { status: 303 });
  }
}
