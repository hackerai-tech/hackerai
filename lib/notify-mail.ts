/**
 * Transactional email from notify.hackerai.co through Cloudflare Email
 * Sending. Unset `CLOUDFLARE_ACCOUNT_ID` or `CLOUDFLARE_EMAIL_API_TOKEN` turns
 * every notice off.
 */
export function notifyMailConfigured(): boolean {
  return Boolean(
    process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_EMAIL_API_TOKEN,
  );
}

export const NOTIFY_FROM = {
  address: "noreply@notify.hackerai.co",
  name: "HackerAI",
};

/**
 * Replies go to the team inbox named by `SUSPENSION_NOTICE_REPLY_TO`, kept in
 * deployment config rather than source. Unset, the email has no Reply-To and
 * does not invite replies.
 */
export function noticeReplyTo(): string | undefined {
  const address = process.env.SUSPENSION_NOTICE_REPLY_TO?.trim();
  return address && /^[^\s@]+@[^\s@]+$/.test(address) ? address : undefined;
}

const ICON_URL = "https://hackerai.co/icon-192x192.png";
const FONT_STACK =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export type NoticeMessage = {
  subject: string;
  text: string;
  html: string;
  /** Overrides `NOTIFY_FROM`. Must stay on the notify.hackerai.co domain. */
  from?: { address: string; name: string };
  /** Allowlisted Cloudflare headers, such as List-Unsubscribe. */
  headers?: Record<string, string>;
};

export type NoticeOutcome = {
  status: "sent" | "retry" | "failed" | "uncertain";
  error?: string;
};

export const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char]!,
  );

export type NoticeLayout = {
  subject: string;
  heading: string;
  paragraphs: string[];
  action: { label: string; url: string };
  footer?: string;
  unsubscribeUrl?: string;
};

/** One plain-text and one HTML rendering of the same notice. */
export function renderNotice({
  subject,
  heading,
  paragraphs,
  action,
  footer = "This email was sent to the address on your HackerAI account.",
  unsubscribeUrl,
}: NoticeLayout): NoticeMessage {
  const text = [
    "Hello,",
    "",
    ...paragraphs.flatMap((paragraph) => [paragraph, ""]),
    `${action.label}: ${action.url}`,
    "",
    "HackerAI",
    "",
    footer,
    ...(unsubscribeUrl ? [`Unsubscribe: ${unsubscribeUrl}`] : []),
    "",
  ].join("\n");

  // Table layout with inline styles: the subset every major mail client renders.
  const body = paragraphs
    .map(
      (paragraph) =>
        `<p style="margin:0 0 16px;font-size:15px;line-height:24px;color:#3f3f46;">${escapeHtml(paragraph)}</p>`,
    )
    .join("");
  const unsubscribe = unsubscribeUrl
    ? ` <a href="${escapeHtml(unsubscribeUrl)}" style="color:#71717a;text-decoration:underline;">Unsubscribe</a>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f5;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;font-family:${FONT_STACK};">
<tr><td style="padding:28px 32px 0;">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="vertical-align:middle;"><img src="${ICON_URL}" width="32" height="32" alt="" style="display:block;border:0;border-radius:8px;"></td>
<td style="vertical-align:middle;padding-left:10px;font-size:16px;font-weight:600;color:#09090b;">HackerAI</td>
</tr></table>
</td></tr>
<tr><td style="padding:24px 32px 8px;">
<h1 style="margin:0 0 16px;font-size:20px;line-height:28px;font-weight:600;color:#09090b;">${escapeHtml(heading)}</h1>
${body}
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px;"><tr>
<td style="border-radius:8px;background:#09090b;"><a href="${escapeHtml(action.url)}" style="display:inline-block;padding:12px 20px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">${escapeHtml(action.label)}</a></td>
</tr></table>
</td></tr>
</table>
<p style="max-width:520px;margin:16px auto 0;font-family:${FONT_STACK};font-size:12px;line-height:18px;color:#71717a;text-align:center;">${escapeHtml(footer)}${unsubscribe}</p>
</td></tr>
</table>
</body>
</html>
`;
  return { subject, text, html };
}

/**
 * Send one notice through the Cloudflare REST API. The API has no idempotency
 * key, so a request that may have reached Cloudflare without a response is
 * reported as uncertain and never resent.
 */
export async function sendNotice(
  to: string,
  message: NoticeMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<NoticeOutcome> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_EMAIL_API_TOKEN;
  if (!accountId || !token)
    return { status: "failed", error: "not_configured" };
  if (!/^[^\s@]+@[^\s@]+$/.test(to) || to.length > 320)
    return { status: "failed", error: "invalid_recipient" };

  let response: Response;
  try {
    response = await fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/email/sending/send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: NOTIFY_FROM,
          ...(noticeReplyTo() ? { reply_to: noticeReplyTo() } : {}),
          to,
          ...message,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
  } catch {
    return { status: "uncertain", error: "network_error" };
  }

  const body = (await response.json().catch(() => null)) as {
    errors?: Array<{ code?: number }>;
    result?: {
      delivered?: string[];
      queued?: string[];
      permanent_bounces?: string[];
      suppressed_recipients?: string[];
    };
  } | null;

  if (!response.ok) {
    const error = `http_${response.status}:${body?.errors?.[0]?.code ?? "unknown"}`;
    // 409 means setup is still finishing and nothing was sent; 429 is
    // throttling. A 5xx may repeat a notice, which is safer than none.
    const retryable =
      response.status === 409 ||
      response.status === 429 ||
      response.status >= 500;
    return { status: retryable ? "retry" : "failed", error };
  }

  const result = body?.result;
  if (result?.delivered?.length || result?.queued?.length)
    return { status: "sent" };
  if (result?.permanent_bounces?.length)
    return { status: "failed", error: "permanent_bounce" };
  if (result?.suppressed_recipients?.length)
    return { status: "failed", error: "suppressed" };
  return { status: "uncertain", error: "no_recipient_result" };
}
