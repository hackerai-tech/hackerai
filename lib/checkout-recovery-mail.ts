import { renderNotice, type NoticeMessage } from "./notify-mail";

function planName(requestedPlan: string): string {
  if (requestedPlan.startsWith("team-")) return "Team";
  if (requestedPlan.startsWith("ultra-")) return "Ultra";
  if (requestedPlan.startsWith("pro-plus-")) return "Pro+";
  return "Pro";
}

/** Link format used in previously delivered checkout reminders. */
export function checkoutRecoveryResumeUrl(
  appUrl: string,
  requestedPlan: string,
): string {
  const url = new URL("/", appUrl);
  url.searchParams.set("utm_source", "hackerai");
  url.searchParams.set("utm_medium", "email");
  url.searchParams.set("utm_campaign", "checkout_recovery");
  if (requestedPlan.startsWith("team-")) {
    // Seat selection and the sign-in handoff both read the billing interval.
    url.searchParams.set(
      "selectedPlan",
      requestedPlan.includes("yearly") ? "yearly" : "monthly",
    );
    url.hash = "team-pricing-seat-selection";
  } else {
    url.hash = "pricing";
  }
  return url.toString();
}

export function checkoutRecoveryUnsubscribeUrl(
  appUrl: string,
  token: string,
): string {
  const url = new URL("/api/email/unsubscribe", appUrl);
  url.searchParams.set("token", token);
  return url.toString();
}

const REMINDER_FOOTER =
  "You're getting this because you started a HackerAI checkout. We send this reminder at most once a month.";

/**
 * Sent minutes after a bank verification failure while the personal monthly
 * checkout is still open. The link opens the app, never the Stripe session.
 */
export function buildCheckoutAuthImmediateEmail({
  appUrl,
  requestedPlan,
  unsubscribeToken,
  amountCents,
}: {
  appUrl: string;
  requestedPlan: string;
  unsubscribeToken: string;
  amountCents: number;
}): NoticeMessage {
  const plan = planName(requestedPlan);
  const dollars = amountCents / 100;
  const price = Number.isInteger(dollars) ? `${dollars}` : dollars.toFixed(2);
  const unsubscribeUrl = checkoutRecoveryUnsubscribeUrl(
    appUrl,
    unsubscribeToken,
  );
  const resumeUrl = new URL("/", appUrl);
  resumeUrl.searchParams.set("utm_source", "hackerai");
  resumeUrl.searchParams.set("utm_medium", "email");
  resumeUrl.searchParams.set("utm_campaign", "checkout_auth_immediate");
  resumeUrl.hash = "pricing";
  const heading = "Trouble verifying your HackerAI payment?";
  const message = renderNotice({
    subject: heading,
    heading,
    paragraphs: [
      `Your bank didn't finish verifying the payment for HackerAI ${plan} ($${price} USD per month), so your upgrade didn't go through.`,
      "Return to checkout and approve the verification request from your bank, or try a different card.",
      "If you need help, contact us at https://help.hackerai.co/.",
    ],
    action: { label: "Return to checkout", url: resumeUrl.toString() },
    footer: REMINDER_FOOTER,
    unsubscribeUrl,
  });
  return withUnsubscribeHeaders(message, unsubscribeUrl);
}

export function withUnsubscribeHeaders(
  message: NoticeMessage,
  unsubscribeUrl: string,
): NoticeMessage {
  // Cloudflare accepts only HTTPS one-click unsubscribe (RFC 8058) URLs.
  return unsubscribeUrl.startsWith("https://")
    ? {
        ...message,
        headers: {
          "List-Unsubscribe": `<${unsubscribeUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      }
    : message;
}
