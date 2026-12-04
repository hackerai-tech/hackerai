import { getSuspensionMessage } from "./suspensionMessage";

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

/** Cloudflare Email Sending on notify.hackerai.co. Unset vars turn notices off. */
export function suspensionNoticeConfigured(): boolean {
  return Boolean(
    process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_EMAIL_API_TOKEN,
  );
}

// Plain addresses match the format verified against the live API.
export const SUSPENSION_NOTICE_FROM = "noreply@notify.hackerai.co";

export type SuspensionNoticeOutcome = {
  status: "sent" | "retry" | "failed" | "uncertain";
  error?: string;
};

/** `reason` is `<category>:<source_id>`, as the in-app suspension message uses. */
export function buildSuspensionNotice(
  reason: string,
  { repliesMonitored = false } = {},
) {
  return {
    subject: "Your HackerAI account has been suspended",
    text: [
      "Hello,",
      "",
      getSuspensionMessage(reason),
      "",
      "This message was sent to the email address on your HackerAI account." +
        (repliesMonitored ? "" : " Replies to this address are not monitored."),
      "",
      "HackerAI",
      "",
    ].join("\n"),
  };
}

/**
 * Send one notice through the Cloudflare REST API. The API has no idempotency
 * key, so a request that may have reached Cloudflare without a response is
 * reported as uncertain and never resent.
 */
export async function sendSuspensionNotice(
  to: string,
  reason: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SuspensionNoticeOutcome> {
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
          from: SUSPENSION_NOTICE_FROM,
          to,
          ...buildSuspensionNotice(reason),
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
