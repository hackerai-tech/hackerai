import { NextRequest } from "next/server";
import { z } from "zod";
import { withServiceQueryRecovery } from "@/lib/db/service-query-recovery.node";
import { privateConditionalJsonResponse } from "@/lib/api/http-cache";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { phLogger } from "@/lib/posthog/server";
import { isFindingBountyReportEnabled } from "@/lib/findings/bounty-policy";
import { canUseFindingChecks } from "@/lib/findings/independent-check-policy";
import {
  getBountyReportView,
  renderBountyReportDownload,
  setBountySecretDecision,
  type BountyReportFailure,
} from "@/lib/findings/bounty-report-service";

// Reads, decisions and downloads of already redacted reports. Reports are
// composed only by the Agent's own tool. Markdown downloads stay no-store
// because a download can hold a value the user chose to keep; redacted JSON
// views use private ETag revalidation (`private, no-cache`, `Vary: Cookie`).

const findingId = z.string().trim().min(1).max(128);
const version = z.coerce.number().int().min(1);
const decisionRequest = z
  .object({
    findingId,
    version: z.number().int().min(1),
    secretId: z.string().trim().min(1).max(128),
    decision: z.enum(["redact", "keep"]),
  })
  .strict();

const NO_STORE = { "Cache-Control": "no-store" };

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: NO_STORE });

const STATUS: Record<BountyReportFailure["error"], number> = {
  not_found: 404,
  invalid: 400,
  conflict: 409,
  blocked: 409,
  refuted: 409,
  too_large: 413,
};

const failed = ({ error, message, checks }: BountyReportFailure) =>
  json({ error, message, ...(checks && { checks }) }, STATUS[error]);

const unavailable = (stage: string, error: unknown) => {
  if (error instanceof ChatSDKError) return error.toResponse();
  try {
    phLogger.warn("finding_bounty_report_route_failed", {
      stage,
      failure_kind: error instanceof Error ? "error" : "thrown_value",
    });
  } catch {
    // Diagnostics cannot replace the response.
  }
  return json({ message: "The report is unavailable right now." }, 503);
};

export const GET = withServiceQueryRecovery(async (req: NextRequest) => {
  try {
    const { userId, subscription } = await getUserIDAndPro(req);
    const params = req.nextUrl.searchParams;
    if (!(await isFindingBountyReportEnabled(userId)))
      // A download must never succeed with the state body as its text.
      return params.get("format") === "markdown"
        ? json({ message: "Bug bounty reports are not available." }, 404)
        : privateConditionalJsonResponse(req, { enabled: false });
    const id = findingId.safeParse(params.get("findingId"));
    const requested = params.has("version")
      ? version.safeParse(params.get("version"))
      : null;
    if (!id.success || (requested && !requested.success))
      return json({ message: "Invalid report" }, 400);
    const args = {
      userId,
      findingId: id.data,
      ...(requested?.success && { version: requested.data }),
      ...((await canUseFindingChecks(userId, subscription)) && {
        independentCheck: true,
      }),
    };

    if (params.get("format") === "markdown") {
      const download = await renderBountyReportDownload({
        ...args,
        ...(params.get("confirmRefuted") === "1" && { confirmRefuted: true }),
      });
      if (!download.success) return failed(download);
      return new Response(download.markdown, {
        headers: {
          ...NO_STORE,
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": `attachment; filename="bug-bounty-report-v${download.version}.md"`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const view = await getBountyReportView(args);
    if (!view.success) return failed(view);
    const { success: _success, ...report } = view;
    return privateConditionalJsonResponse(req, { enabled: true, ...report });
  } catch (error) {
    return unavailable("read", error);
  }
});

export async function POST(req: NextRequest) {
  try {
    const { userId, subscription } = await getUserIDAndPro(req);
    if (!(await isFindingBountyReportEnabled(userId)))
      return json({ message: "Bug bounty reports are not available." }, 404);
    const body = decisionRequest.safeParse(await req.json().catch(() => null));
    if (!body.success) return json({ message: "Invalid decision" }, 400);
    const view = await setBountySecretDecision({
      userId,
      ...body.data,
      ...((await canUseFindingChecks(userId, subscription)) && {
        independentCheck: true,
      }),
    });
    if (!view.success) return failed(view);
    const { success: _success, ...report } = view;
    return json({ enabled: true, ...report });
  } catch (error) {
    return unavailable("decision", error);
  }
}
