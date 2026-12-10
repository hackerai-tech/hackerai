import { NextRequest, NextResponse } from "next/server";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { escapeHtml } from "@/lib/notify-mail";

/**
 * Lifecycle email unsubscribe. GET shows a confirmation button, so link
 * scanners that prefetch the email link do not unsubscribe anyone. POST
 * unsubscribes, either from that button or from a mail client's RFC 8058
 * one-click request.
 */

const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

function page(title: string, body: string, status = 200) {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<main style="max-width:440px;margin:64px auto;padding:28px 32px;background:#fff;border:1px solid #e4e4e7;border-radius:12px;">
<h1 style="margin:0 0 12px;font-size:20px;line-height:28px;color:#09090b;">${escapeHtml(title)}</h1>
${body}
</main>
</body>
</html>`;
  return new NextResponse(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

const paragraph = (text: string) =>
  `<p style="margin:0;font-size:15px;line-height:24px;color:#3f3f46;">${escapeHtml(text)}</p>`;

const invalidLink = () =>
  page(
    "Link not valid",
    paragraph(
      "This unsubscribe link is not valid. Contact https://help.hackerai.co/ and we'll remove you.",
    ),
    400,
  );

export async function GET(req: NextRequest) {
  const token = req.nextUrl.searchParams.get("token") ?? "";
  if (!TOKEN_PATTERN.test(token)) return invalidLink();
  const action = `/api/email/unsubscribe?token=${encodeURIComponent(token)}`;
  return page(
    "Unsubscribe from HackerAI reminders",
    `${paragraph("You'll stop getting reminder emails such as unfinished checkout reminders. Billing receipts and account notices still arrive.")}
<form method="post" action="${escapeHtml(action)}" style="margin:20px 0 0;">
<button type="submit" style="padding:12px 20px;font-size:14px;font-weight:600;color:#fff;background:#09090b;border:0;border-radius:8px;cursor:pointer;">Unsubscribe</button>
</form>`,
  );
}

export async function POST(req: NextRequest) {
  const token = req.nextUrl.searchParams.get("token") ?? "";
  if (!TOKEN_PATTERN.test(token)) return invalidLink();
  try {
    const { unsubscribed } = await getConvexClient().mutation(
      api.checkoutRecovery.unsubscribe,
      { serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!, token },
    );
    if (!unsubscribed) return invalidLink();
  } catch {
    return page(
      "Something went wrong",
      paragraph("We couldn't update your preference. Please try again."),
      500,
    );
  }
  return page(
    "You're unsubscribed",
    paragraph("You won't get HackerAI reminder emails anymore."),
  );
}
