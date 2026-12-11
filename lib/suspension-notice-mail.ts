import { mapBlockedReasonToLabel } from "./suspensionMessage";
import {
  noticeReplyTo,
  notifyMailConfigured,
  renderNotice,
  sendNotice,
  type NoticeMessage,
  type NoticeOutcome,
} from "./notify-mail";

/**
 * Account bans that block chat access get an email to the account address.
 * An abuse case's restriction is queued in the same transaction as the case's
 * evidence hold and containment writes, so no email precedes them.
 */
export const SUSPENSION_NOTICE_CATEGORIES = [
  "dispute_fraudulent",
  "support_confirmed_fraud",
  "security_abuse",
] as const;

export function isSuspensionNoticeCategory(category: string): boolean {
  return (SUSPENSION_NOTICE_CATEGORIES as readonly string[]).includes(category);
}

/** Ban and restored notices share the notify.hackerai.co sender. */
export function suspensionNoticeConfigured(): boolean {
  return notifyMailConfigured();
}

export type SuspensionNoticeOutcome = NoticeOutcome;

const SUPPORT_URL = "https://help.hackerai.co/";
const APP_URL = "https://hackerai.co/";

/**
 * `reason` is `<category>:<source_id>`, as the in-app suspension message uses.
 * Only the category's public label is shown, never the source ID.
 */
export function buildSuspensionNotice(
  reason: string,
  { repliesReachTeam = Boolean(noticeReplyTo()) } = {},
): NoticeMessage {
  return renderNotice({
    subject: "Your HackerAI account has been suspended",
    heading: "Your account has been suspended",
    paragraphs: [
      `Your HackerAI account has been suspended due to ${mapBlockedReasonToLabel(reason)}.`,
      "If you believe this is a mistake, contact our support team." +
        (repliesReachTeam ? " You can also reply to this email." : ""),
    ],
    action: { label: "Contact support", url: SUPPORT_URL },
  });
}

export function buildRestorationNotice({
  repliesReachTeam = Boolean(noticeReplyTo()),
} = {}): NoticeMessage {
  return renderNotice({
    subject: "Your HackerAI account has been restored",
    heading: "Your account has been restored",
    paragraphs: [
      "Your HackerAI account has been restored, and you can use HackerAI again.",
      repliesReachTeam
        ? "Thanks for your patience. If you have any questions, reply to this email."
        : `Thanks for your patience. If you have any questions, contact support at ${SUPPORT_URL}`,
    ],
    action: { label: "Open HackerAI", url: APP_URL },
  });
}

export function sendSuspensionNotice(
  to: string,
  reason: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SuspensionNoticeOutcome> {
  return sendNotice(to, buildSuspensionNotice(reason), fetchImpl);
}
