import { tool } from "ai";
import { z } from "zod";
import type { ToolContext } from "@/types";
import { phLogger } from "@/lib/posthog/server";
import { isFindingBountyReportEnabled } from "@/lib/findings/bounty-policy";
import { composeBountyReport } from "@/lib/findings/bounty-report-service";
import { CVSS40_METRIC_VALUES } from "@/lib/findings/cvss40";

// Schemas live here, not in the shared tool schemas module, so the Head Start
// bundle never imports report runtime code. Byte limits are the library's;
// these caps only bound the input.

const KIB = 1024;
const text = (max: number) => z.string().trim().min(1).max(max);
const headersSchema = z
  .array(
    z.object({ name: text(200), value: z.string().max(100 * KIB) }).strict(),
  )
  .max(100);

const requestSchema = z
  .object({
    method: text(20),
    url: text(64 * KIB),
    headers: headersSchema,
    body: z
      .string()
      .max(100 * KIB)
      .optional(),
  })
  .strict();

const responseSchema = z
  .object({
    http_version: z
      .enum(["HTTP/1.0", "HTTP/1.1"], {
        error:
          "Only HTTP/1.0 and HTTP/1.1 responses are accepted: the raw request needs an HTTP/1.1 capture. Capture the exchange again over HTTP/1.1, for example with curl --http1.1.",
      })
      .optional()
      .describe(
        "The version on the status line you saw. Defaults to HTTP/1.1.",
      ),
    status: z.number().int().min(100).max(599),
    reason: z.string().trim().max(200).optional(),
    headers: headersSchema,
    body: z
      .string()
      .max(KIB * KIB)
      .optional(),
  })
  .strict();

const stepSchema = z
  .object({
    kind: z.enum(["setup", "exploit", "verify", "control"]),
    action: text(2_000),
    actor: text(100).optional(),
    request: requestSchema
      .optional()
      .describe("The exact request, when you have it. Omit rather than guess."),
    response: responseSchema
      .optional()
      .describe(
        "Only a response you actually observed earlier in this chat. Never invent one.",
      ),
  })
  .strict();

const PLACEHOLDER = /^<[A-Z][A-Z0-9_]{0,63}>$/;
const accountSchema = z
  .object({
    name: text(100),
    role: z.enum(["attacker", "victim", "other"]),
    session: z
      .string()
      .regex(PLACEHOLDER, "Use a placeholder such as <USER_A_SESSION>.")
      .optional(),
  })
  .strict();

const metric = <T extends readonly [string, ...string[]]>(values: T) =>
  z.enum(values);
const metricsSchema = z
  .object({
    attack_vector: metric(CVSS40_METRIC_VALUES.attack_vector),
    attack_complexity: metric(CVSS40_METRIC_VALUES.attack_complexity),
    attack_requirements: metric(CVSS40_METRIC_VALUES.attack_requirements),
    privileges_required: metric(CVSS40_METRIC_VALUES.privileges_required),
    user_interaction: metric(CVSS40_METRIC_VALUES.user_interaction),
    vulnerable_confidentiality: metric(
      CVSS40_METRIC_VALUES.vulnerable_confidentiality,
    ),
    vulnerable_integrity: metric(CVSS40_METRIC_VALUES.vulnerable_integrity),
    vulnerable_availability: metric(
      CVSS40_METRIC_VALUES.vulnerable_availability,
    ),
    subsequent_confidentiality: metric(
      CVSS40_METRIC_VALUES.subsequent_confidentiality,
    ),
    subsequent_integrity: metric(CVSS40_METRIC_VALUES.subsequent_integrity),
    subsequent_availability: metric(
      CVSS40_METRIC_VALUES.subsequent_availability,
    ),
  })
  .strict();

const basisEntrySchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("evidence"),
      steps: z.array(z.number().int().min(1)).min(1).max(30),
      note: z.string().trim().max(500).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("assumption"), note: text(500) }).strict(),
]);
const basisSchema = z
  .object(
    Object.fromEntries(
      Object.keys(CVSS40_METRIC_VALUES).map((key) => [key, basisEntrySchema]),
    ) as Record<keyof typeof CVSS40_METRIC_VALUES, typeof basisEntrySchema>,
  )
  .strict();

const composeBountyReportInputSchema = z
  .object({
    finding_id: text(100),
    expected_updated_at: z
      .number()
      .int()
      .describe("updated_at from the get_report call made for this report"),
    asset: text(500)
      .optional()
      .describe(
        "The affected asset as the program names it. Defaults to the finding's target.",
      ),
    cwe_name: text(200)
      .optional()
      .describe(
        "The CWE name for the finding's CWE id, e.g. 'Authorization Bypass Through User-Controlled Key'. Required when the finding has a CWE.",
      ),
    accounts: z.array(accountSchema).max(10),
    steps: z.array(stepSchema).min(1).max(30),
    cvss40: z.object({ metrics: metricsSchema, basis: basisSchema }).strict(),
  })
  .strict();
type ComposeBountyReportInput = z.infer<typeof composeBountyReportInputSchema>;

const composeBountyReportTool = tool({
  description: `Save a bug bounty report draft for a saved finding, for the user to review, download and submit themselves. Call get_report first and pass its updated_at as expected_updated_at. This tool sends no traffic.
The title, impact, asset, CWE id, CVE and CVSS 3.1 come from the saved finding. You supply the accounts, the ordered steps and CVSS 4.0.
- Steps: build them only from the finding's evidence and what you observed earlier in this chat. At least one exploit step. Include the exact request when you have it; include a response only if you observed it. Never invent a response. Give the response's http_version as you saw it on the status line; an HTTP/2 exchange must be captured again over HTTP/1.1.
- Control: add a control step showing the request failing for an account that should not have access. If you have none, tell the user the exact control request to run.
- Credentials: write every cookie, token, API key and password as a placeholder such as <USER_A_SESSION>, never the value. The server still redacts every secret it finds.
- CVSS 4.0: score all 11 base metrics. Each basis cites step numbers as evidence or states an assumption; a High impact metric must cite a step.
The result lists each secret's id, kind and confidence, never its value. A possible secret (low confidence) blocks the download until the user chooses Redact or Keep; say so. Each call saves a new version. Do not paste the report into chat.`,
  inputSchema: composeBountyReportInputSchema,
});

const unavailable = {
  success: false as const,
  error: "unavailable" as const,
  message: "Bug bounty reports are not available for this account.",
};

/**
 * Reports an unexpected failure without the caught value, which can carry
 * report content or credentials. Best-effort.
 */
const reportToolFailure = (context: ToolContext, caught: unknown) => {
  try {
    const error = new Error("Bug bounty report tool failed");
    error.name = "FindingBountyReportToolError";
    phLogger.error(error.message, {
      event: "finding_bounty_report_tool_failed",
      failure_kind: caught instanceof Error ? "error" : "non_error",
      userId: context.userID,
      chat_id: context.chatId,
      error,
    });
  } catch {
    // best-effort
  }
};

const toText = ({ output }: { output: unknown }) => ({
  type: "text" as const,
  value: JSON.stringify(output),
});

const toHeaders = (headers: ReadonlyArray<{ name: string; value: string }>) =>
  headers.map(({ name, value }) => [name, value] as const);

export const createComposeBountyReport = (context: ToolContext) =>
  tool({
    ...composeBountyReportTool,
    execute: async (
      {
        finding_id,
        expected_updated_at,
        asset,
        cwe_name,
        accounts,
        steps,
        cvss40,
      }: ComposeBountyReportInput,
      { abortSignal },
    ) => {
      try {
        if (!(await isFindingBountyReportEnabled(context.userID)))
          return unavailable;
        if (!context.assistantMessageId)
          return {
            success: false as const,
            error: "unavailable" as const,
            message: "The report could not be saved from this response.",
          };
        abortSignal?.throwIfAborted();
        const result = await composeBountyReport({
          userId: context.userID,
          chatId: context.chatId,
          findingId: finding_id,
          assistantMessageId: context.assistantMessageId,
          ...(context.triggerRunId && { triggerRunId: context.triggerRunId }),
          expectedUpdatedAt: expected_updated_at,
          ...(abortSignal && { abortSignal }),
          input: {
            ...(asset && { asset }),
            ...(cwe_name && { cweName: cwe_name }),
            accounts,
            steps: steps.map(({ request, response, ...step }) => ({
              ...step,
              ...(request && {
                request: { ...request, headers: toHeaders(request.headers) },
              }),
              ...(response && {
                response: { ...response, headers: toHeaders(response.headers) },
              }),
            })),
            cvss40,
          },
        });
        if (!result.success) return result;
        return {
          success: true as const,
          report_id: result.reportId,
          version: result.version,
          can_export: result.canExport,
          checks: result.checks,
          secrets: result.secrets.map(
            ({ id, kind, confidence, steps, decision }) => ({
              id,
              kind,
              confidence,
              steps,
              ...(decision && { decision }),
            }),
          ),
          raw_credentials_in_steps: result.rawCredentialsInSteps,
          message:
            result.rawCredentialsInSteps > 0
              ? `Saved. ${result.rawCredentialsInSteps} credential value(s) were written out in steps and were redacted; use placeholders instead.`
              : "Saved.",
        };
      } catch (error) {
        if (abortSignal?.aborted) throw error;
        reportToolFailure(context, error);
        return {
          success: false as const,
          error: "general" as const,
          message:
            "The report could not be saved. Call compose_bounty_report again; each call saves a new version.",
        };
      }
    },
    toModelOutput: toText,
  });
