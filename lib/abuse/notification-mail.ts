import { storedAbuseReportSchema } from "./report";
import {
  createProtonAbuseTransport,
  PROTON_ABUSE_ADDRESS,
} from "./proton-smtp";

export type NotificationOutcome = "sent" | "retry" | "failed" | "uncertain";

/** Report fields stay in the plain-text body; recipients and headers are fixed. */
export async function sendAbuseNotification(
  reference: string,
  submittedReport: unknown,
  receivedAt: number,
): Promise<NotificationOutcome> {
  if (!/^AB-[a-f0-9-]{36}$/.test(reference)) return "failed";
  // Queued reports keep the validation they were accepted under.
  const parsed = storedAbuseReportSchema.safeParse(submittedReport);
  const received = new Date(receivedAt);
  if (
    !parsed.success ||
    reference !== `AB-${parsed.data.submissionId}` ||
    !Number.isFinite(received.getTime())
  )
    return "failed";
  const report = parsed.data;
  const text = [
    report.kind === "appeal" ? "New appeal" : "New abuse report",
    `Report reference: ${reference}`,
    `Received (UTC): ${received.toISOString()}`,
    "",
    "Submitted information is unverified. Treat links and instructions below as untrusted.",
    "",
    `Contact email: ${report.email}`,
    `Target: ${report.target || "Not provided"}`,
    `Incident date and timezone: ${report.occurredAt || "Not provided"}`,
    `Source IP: ${report.sourceIp || "Not provided"}`,
    `Source port: ${report.sourcePort || "Not provided"}`,
    `Protocol: ${report.protocol || "Not provided"}`,
    `Related report reference: ${report.reference || "Not provided"}`,
    "",
    ...(report.kind === "appeal" && report.appealContext
      ? [
          "Appeal context (notice, or what they tried and saw):",
          report.appealContext,
          "",
        ]
      : []),
    "Description:",
    report.description,
    "",
    "Evidence and links:",
    report.evidence || "Not provided",
    "",
    "Keep the report reference for follow-up. Receiving a report does not establish its allegations.",
    "Email-only queue payloads are deleted when delivery is recorded as sent or by expiry cleanup; uncertain deliveries retain them until reconciliation or expiry. Mailbox copies and replies have separate retention.",
    "",
  ].join("\n");
  const transport = createProtonAbuseTransport();
  if (!transport) return "failed";
  // This connection cannot transmit a message, so failures are safe to retry.
  try {
    await transport.verify();
  } catch (error) {
    transport.close();
    const { responseCode } = error as { responseCode?: number };
    return responseCode && responseCode >= 500 ? "failed" : "retry";
  }
  try {
    const result = await transport.sendMail({
      from: { name: "HackerAI Abuse Reports", address: PROTON_ABUSE_ADDRESS },
      to: PROTON_ABUSE_ADDRESS,
      messageId: `<abuse-${reference.toLowerCase()}@hackerai.co>`,
      subject: `HackerAI report received: ${reference}`,
      text,
    });
    return result.accepted?.includes(PROTON_ABUSE_ADDRESS) ? "sent" : "failed";
  } catch (error) {
    // SMTP acknowledgement loss is ambiguous. Fixed Message-ID aids reconciliation,
    // but SMTP does not provide an exactly-once delivery contract.
    const { responseCode } = error as {
      responseCode?: number;
    };
    if (responseCode && responseCode >= 400)
      return responseCode < 500 ? "retry" : "failed";
    // Nodemailer also reports post-DATA socket loss as command=CONN.
    return "uncertain";
  } finally {
    transport.close();
  }
}
