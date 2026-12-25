import {
  PRO_PLUS_SHARE_OF_ULTRA_USAGE_PERCENT,
  formatPlanPrice,
} from "./billing/plan-price";
import {
  checkoutRecoveryUnsubscribeUrl,
  withUnsubscribeHeaders,
} from "./checkout-recovery-mail";
import { renderNotice, type NoticeMessage } from "./notify-mail";

/** Days after a monthly Ultra renewal first failed, while it is still unpaid. */
export function buildRenewalSwitchEmail({
  appUrl,
  unsubscribeToken,
  renewalAmount,
  proPlusAmount,
  currency,
}: {
  appUrl: string;
  unsubscribeToken: string;
  /** Major units, such as 200 for $200. */
  renewalAmount: number;
  proPlusAmount: number;
  currency: string;
}): NoticeMessage {
  const renewal = formatPlanPrice(renewalAmount, currency, "en-US");
  const proPlus = formatPlanPrice(proPlusAmount, currency, "en-US");
  const url = new URL("/", appUrl);
  url.searchParams.set("utm_source", "hackerai");
  url.searchParams.set("utm_medium", "email");
  url.searchParams.set("utm_campaign", "ultra_renewal_switch");
  url.hash = "billing";
  const unsubscribeUrl = checkoutRecoveryUnsubscribeUrl(
    appUrl,
    unsubscribeToken,
  );
  const heading = "Your HackerAI Ultra renewal didn't go through";
  return withUnsubscribeHeaders(
    renderNotice({
      subject: heading,
      heading,
      paragraphs: [
        `We still can't collect the ${renewal} payment for your Ultra renewal. If it stays unpaid, Ultra ends. You can fix it in one of two ways:`,
        "1. Keep Ultra: update your card or pay the invoice.",
        `2. Switch to Pro+ for ${proPlus} per month: we cancel Ultra, and the unpaid renewal isn't charged. Pro+ starts when you check out, with about ${PRO_PLUS_SHARE_OF_ULTRA_USAGE_PERCENT}% of Ultra's monthly usage.`,
        "If you need help, contact us at https://help.hackerai.co/.",
      ],
      action: { label: "Review your options", url: url.toString() },
      footer: "You're getting this because your HackerAI Ultra renewal failed.",
      unsubscribeUrl,
    }),
    unsubscribeUrl,
  );
}
