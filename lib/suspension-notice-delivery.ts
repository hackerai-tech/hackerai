import { createHash } from "node:crypto";
import {
  createProtonAbuseTransport,
  PROTON_ABUSE_ADDRESS,
} from "./abuse/proton-smtp";
import {
  buildSuspensionNotice,
  sendSuspensionNotice,
  type SuspensionNoticeOutcome,
} from "./suspension-notice-mail";

export async function deliverSuspensionNotice(
  email: string,
  reason: string,
  suspensionId: string,
): Promise<SuspensionNoticeOutcome> {
  const outcome = await sendSuspensionNotice(email, reason);
  // This response guarantees the recipient was refused by Cloudflare's plan.
  if (outcome.status !== "failed" || outcome.error !== "http_403:10208")
    return outcome;
  const transport = createProtonAbuseTransport();
  if (!transport) return outcome;

  const messageHash = createHash("sha256")
    .update(`security-suspension-notice:${suspensionId}`)
    .digest("hex")
    .slice(0, 32);
  try {
    const result = await transport.sendMail({
      from: { name: "HackerAI Abuse", address: PROTON_ABUSE_ADDRESS },
      to: email,
      messageId: `<suspension-${messageHash}@hackerai.co>`,
      // Replies to the abuse sender reach the abuse team.
      ...buildSuspensionNotice(reason, { repliesReachTeam: true }),
    });
    if (result.accepted?.includes(email)) return { status: "sent" };
    if (result.rejected?.includes(email))
      return { status: "failed", error: "smtp_recipient_rejected" };
    return { status: "uncertain", error: "smtp_no_recipient_result" };
  } catch (error) {
    const { code, responseCode } = error as {
      code?: string;
      responseCode?: number;
    };
    // Nodemailer reports EDNS before opening the SMTP connection.
    if (code === "EDNS") return { status: "retry", error: "smtp_dns" };
    if (responseCode && responseCode >= 400 && responseCode < 600)
      return {
        status: responseCode < 500 ? "retry" : "failed",
        error: `smtp_${responseCode}`,
      };
    return { status: "uncertain", error: "smtp_no_acknowledgment" };
  } finally {
    transport.close();
  }
}
