import { formatPlanPrice } from "./billing/plan-price";
import {
  checkoutRecoveryUnsubscribeUrl,
  withUnsubscribeHeaders,
} from "./checkout-recovery-mail";
import { escapeHtml, type NoticeMessage } from "./notify-mail";

/** Boolean rollout flag, checked when the email is sent. */
export const TOP_CUSTOMER_EMAIL_FLAG_KEY = "top-customer-email";

export type TopCustomerTier = "pro" | "pro-plus" | "ultra";

const PLAN_NAMES: Record<TopCustomerTier, string> = {
  pro: "Pro",
  "pro-plus": "Pro+",
  ultra: "Ultra",
};

/** Added by `topCustomerEmails.grantReplyCredit` once someone reads the reply. */
export const REPLY_CREDIT_DOLLARS = 20;

const FROM = {
  address: "ross@notify.hackerai.co",
  name: "Ross from HackerAI",
};

type Link = { label: string; url: string };

/**
 * A short letter, not the branded notice: it asks for a reply, and replies go
 * to the team inbox that `sendNotice` sets as Reply-To.
 */
function renderLetter({
  subject,
  paragraphs,
  footer,
  appUrl,
  unsubscribeToken,
}: {
  subject: string;
  paragraphs: Array<string | { text: string; link: Link }>;
  footer: string;
  appUrl: string;
  unsubscribeToken: string;
}): NoticeMessage {
  const unsubscribeUrl = checkoutRecoveryUnsubscribeUrl(
    appUrl,
    unsubscribeToken,
  );
  const body = ["Hi,", ...paragraphs, "Ross"];
  const text = [
    ...body.flatMap((paragraph) => [
      typeof paragraph === "string"
        ? paragraph
        : `${paragraph.text} ${paragraph.link.url}`,
      "",
    ]),
    footer,
    `Unsubscribe: ${unsubscribeUrl}`,
    "",
  ].join("\n");
  const htmlBody = body
    .map((paragraph) => {
      const content =
        typeof paragraph === "string"
          ? escapeHtml(paragraph)
          : `${escapeHtml(paragraph.text)} <a href="${escapeHtml(paragraph.link.url)}">${escapeHtml(paragraph.link.label)}</a>`;
      return `<p style="margin:0 0 16px;">${content}</p>`;
    })
    .join("\n");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:24px;">
<div style="max-width:560px;">
${htmlBody}
<p style="margin:24px 0 0;font-size:12px;line-height:18px;color:#71717a;">${escapeHtml(footer)} <a href="${escapeHtml(unsubscribeUrl)}" style="color:#71717a;">Unsubscribe</a></p>
</div>
</body>
</html>
`;
  return withUnsubscribeHeaders(
    { subject, text, html, from: FROM },
    unsubscribeUrl,
  );
}

type Letter = {
  appUrl: string;
  unsubscribeToken: string;
  tier: TopCustomerTier;
};

/** A day after a renewal first failed, while it is still unpaid. */
export function buildTopCustomerPaymentFailedEmail({
  tier,
  amount,
  currency,
  ...letter
}: Letter & {
  /** Major units, such as 200 for $200. */
  amount: number;
  currency: string;
}): NoticeMessage {
  const url = new URL("/", letter.appUrl);
  url.searchParams.set("utm_source", "hackerai");
  url.searchParams.set("utm_medium", "email");
  url.searchParams.set("utm_campaign", "top_customer_payment_failed");
  url.hash = "billing";
  return renderLetter({
    ...letter,
    subject: "Your HackerAI renewal didn't go through",
    paragraphs: [
      `I'm Ross, the founder of HackerAI. Your ${formatPlanPrice(amount, currency, "en-US")} ${PLAN_NAMES[tier]} renewal didn't go through. You're one of our best customers, so I wanted to check in.`,
      {
        text: "If it's only the card, you can fix it here:",
        link: { label: "Update payment", url: url.toString() },
      },
      "If it's something else, what happened? Was it the price, or did something in HackerAI not work for you? Just reply to this email. One sentence is enough.",
    ],
    footer: "You're getting this because your HackerAI renewal failed.",
  });
}

/** Hours after the customer canceled, unless they changed their mind. */
export function buildTopCustomerCanceledEmail({
  tier,
  ...letter
}: Letter): NoticeMessage {
  return renderLetter({
    ...letter,
    subject: "Why did you cancel HackerAI?",
    paragraphs: [
      `I'm Ross, the founder of HackerAI. I saw that you canceled ${PLAN_NAMES[tier]}. You've been one of our best customers, so I'd like to know why.`,
      "What would have made you stay? Just reply to this email. One sentence is enough.",
      `As a thank you, I'll add $${REPLY_CREDIT_DOLLARS} of Extra Usage to your account, whatever your answer is. It works on any paid plan, now or if you come back later.`,
    ],
    footer: "You're getting this because you canceled your HackerAI plan.",
  });
}
