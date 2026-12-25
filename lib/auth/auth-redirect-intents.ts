import { NextResponse } from "next/server";

const VALID_PRICING_PLANS = new Set(["pro", "pro-plus", "ultra", "team"]);
const VALID_PRICING_BILLING = new Set(["monthly", "yearly"]);

export const AUTH_REDIRECT_INTENTS: Record<string, string> = {
  pricing: "/#pricing",
  billing: "/#billing",
  "migrate-pentestgpt": "/?confirm-migrate-pentestgpt=true",
};

function getPricingIntentRedirectPath(url: URL): string {
  const rawPlan = url.searchParams.get("plan");
  const rawBilling = url.searchParams.get("billing");
  const plan = rawPlan && VALID_PRICING_PLANS.has(rawPlan) ? rawPlan : null;
  const billing =
    rawBilling && VALID_PRICING_BILLING.has(rawBilling) ? rawBilling : null;

  if (plan === "team") {
    const params = new URLSearchParams();
    params.set("selectedPlan", billing ?? "monthly");
    return `/?${params.toString()}#team-pricing-seat-selection`;
  }

  if (plan || billing) {
    const params = new URLSearchParams();
    params.set("pricing_surface", "public_pricing_page");
    params.set("pricing_source", "pricing_page");
    if (plan) params.set("pricing_plan", plan);
    if (billing) params.set("pricing_billing", billing);
    return `/?${params.toString()}#pricing`;
  }

  return AUTH_REDIRECT_INTENTS.pricing;
}

export function getAuthRedirectPath(url: URL): string | null {
  const intent = url.searchParams.get("intent");
  const confirmMigrate = url.searchParams.get("confirm-migrate-pentestgpt");

  if (intent === "pricing") {
    return getPricingIntentRedirectPath(url);
  }

  if (intent && AUTH_REDIRECT_INTENTS[intent]) {
    return AUTH_REDIRECT_INTENTS[intent];
  }

  if (confirmMigrate === "true") {
    return AUTH_REDIRECT_INTENTS["migrate-pentestgpt"];
  }

  return null;
}

export function redirectToAuthorizationUrl(
  authorizationUrl: string,
  requestUrl: URL,
): NextResponse {
  const response = NextResponse.redirect(authorizationUrl);
  const redirectPath = getAuthRedirectPath(requestUrl);

  if (redirectPath) {
    response.cookies.set("post_login_redirect", redirectPath, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 600,
      path: "/",
    });
  }

  return response;
}
