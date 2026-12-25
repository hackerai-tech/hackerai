import { renderNotice, type NoticeMessage } from "./notify-mail";

type PlanCopy = { name: string; pitch: string; team: boolean };

function planCopy(requestedPlan: string): PlanCopy {
  if (requestedPlan.startsWith("team-"))
    return {
      name: "Team",
      pitch:
        "Team gives every seat 1.6x the monthly usage of Pro, with central billing and seat management.",
      team: true,
    };
  if (requestedPlan.startsWith("ultra-"))
    return {
      name: "Ultra",
      pitch:
        "Ultra includes everything in Pro with 8x the monthly usage and priority access to new features.",
      team: false,
    };
  if (requestedPlan.startsWith("pro-plus-"))
    return {
      name: "Pro+",
      pitch:
        "Pro+ includes everything in Pro with 2.4x the monthly usage, for longer Agent runs.",
      team: false,
    };
  return {
    name: "Pro",
    pitch:
      "Pro gives you the best AI models for pentesting, higher usage limits, file uploads and cloud agents in an isolated Kali sandbox.",
    team: false,
  };
}

/** Where the email sends the user: the pricing dialog, inside our own checks. */
export function checkoutRecoveryResumeUrl(
  appUrl: string,
  requestedPlan: string,
): string {
  const url = new URL("/", appUrl);
  url.searchParams.set("utm_source", "hackerai");
  url.searchParams.set("utm_medium", "email");
  url.searchParams.set("utm_campaign", "checkout_recovery");
  if (planCopy(requestedPlan).team) {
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

export function buildCheckoutRecoveryEmail({
  appUrl,
  requestedPlan,
  unsubscribeToken,
  verificationAmountCents,
}: {
  appUrl: string;
  requestedPlan: string;
  unsubscribeToken: string;
  verificationAmountCents?: number;
}): NoticeMessage {
  const plan = planCopy(requestedPlan);
  const unsubscribeUrl = checkoutRecoveryUnsubscribeUrl(
    appUrl,
    unsubscribeToken,
  );
  const message = renderNotice({
    subject: `Finish upgrading to HackerAI ${plan.name}`,
    heading: `Your ${plan.name} upgrade is waiting`,
    paragraphs: verificationAmountCents
      ? [
          `Bank verification didn't finish for your HackerAI ${plan.name} checkout ($${verificationAmountCents / 100} USD per month).`,
          "Return to checkout and approve the verification request from your bank, or try a different card.",
          "If you need help, contact us at https://help.hackerai.co/.",
        ]
      : [
          `You started upgrading to HackerAI ${plan.name} but didn't finish checkout, so you haven't been charged.`,
          plan.pitch,
          "If something went wrong at checkout, contact us at https://help.hackerai.co/ and we'll help.",
        ],
    action: {
      label: verificationAmountCents
        ? "Return to checkout"
        : `Upgrade to ${plan.name}`,
      url: checkoutRecoveryResumeUrl(appUrl, requestedPlan),
    },
    footer: REMINDER_FOOTER,
    unsubscribeUrl,
  });
  return withUnsubscribeHeaders(message, unsubscribeUrl);
}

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
  const plan = planCopy(requestedPlan);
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
      `Your bank didn't finish verifying the payment for HackerAI ${plan.name} ($${price} USD per month), so your upgrade didn't go through.`,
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
