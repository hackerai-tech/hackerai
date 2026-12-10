import { tool } from "ai";
import { z } from "zod";
import type { AnySandbox, SandboxManager, ToolContext } from "@/types";
import { phLogger } from "@/lib/posthog/server";
import { isFindingBountyReportEnabled } from "@/lib/findings/bounty-policy";
import {
  CAPTURE_READ_TIMEOUT_MS,
  MAX_CAPTURE_FILE_BYTES,
} from "@/lib/findings/bounty-capture-verification";
import {
  composeBountyReport,
  type CaptureFileReader,
} from "@/lib/findings/bounty-report-service";
import { CVSS40_METRIC_VALUES } from "@/lib/findings/cvss40";
import {
  isCentrifugoSandbox,
  isE2BSandbox,
} from "@/lib/ai/tools/utils/sandbox-types";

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
    capture_ref: text(500)
      .optional()
      .describe(
        "Path to one of the finding's saved evidence_refs files that contains this step's captured exchange. The server verifies the file; omit when no saved capture backs this step.",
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
- Steps: build them only from the finding's evidence and what you observed earlier in this chat. At least one exploit step. Include the exact request when you have it; include a response only if you observed it. Never invent a response. Give the response's http_version as you saw it on the status line; an HTTP/2 exchange must be captured again over HTTP/1.1. When one of the finding's saved evidence_refs files contains the step's captured exchange, pass its exact path in capture_ref so the server can verify it; omit capture_ref when reconstructed.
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

const readBoundedStream = async (
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | null> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const decoded = new TextDecoder("utf-8", { ignoreBOM: true }).decode(merged);
  return decoded.includes("\0") ? null : decoded;
};

const withTimeoutSignal = (abortSignal?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(CAPTURE_READ_TIMEOUT_MS);
  return abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
};

const raceSignal = <T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> => {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};

const readFromSandbox = async (
  sandbox: AnySandbox,
  path: string,
  abortSignal?: AbortSignal,
): Promise<string | null> => {
  const signal = withTimeoutSignal(abortSignal);
  if (isCentrifugoSandbox(sandbox) && sandbox.supportsNativeFileRelay?.()) {
    const nativeFiles = sandbox.files as unknown as {
      stat?: (
        target: string,
        options?: { signal?: AbortSignal; timeoutMs?: number },
      ) => Promise<{
        kind?: string;
        sizeBytes?: number;
      }>;
      readText?: (
        target: string,
        options?: {
          maxFullBytes?: number;
          maxResultBytes?: number;
          signal?: AbortSignal;
          timeoutMs?: number;
        },
      ) => Promise<{
        content?: string;
        tooLarge?: boolean;
        truncated?: boolean;
        error?: string;
      }>;
    };
    if (nativeFiles.readText) {
      // Stat first so oversized or non-regular files fail closed without
      // triggering a full disk line-count scan in the desktop reader.
      if (nativeFiles.stat) {
        const info = await raceSignal(
          nativeFiles.stat(path, {
            signal,
            timeoutMs: CAPTURE_READ_TIMEOUT_MS,
          }),
          signal,
        );
        if (
          info.kind !== "file" ||
          typeof info.sizeBytes !== "number" ||
          info.sizeBytes > MAX_CAPTURE_FILE_BYTES
        ) {
          return null;
        }
      }
      const payload = await raceSignal(
        nativeFiles.readText(path, {
          maxFullBytes: MAX_CAPTURE_FILE_BYTES,
          maxResultBytes: MAX_CAPTURE_FILE_BYTES,
          signal,
          timeoutMs: CAPTURE_READ_TIMEOUT_MS,
        }),
        signal,
      );
      if (
        payload.error ||
        payload.tooLarge ||
        payload.truncated ||
        typeof payload.content !== "string" ||
        payload.content.includes("\0")
      ) {
        return null;
      }
      return payload.content;
    }
  }

  if (isE2BSandbox(sandbox)) {
    const result = (await raceSignal(
      sandbox.files.read(path, {
        format: "stream",
        user: "user" as const,
        signal,
      }),
      signal,
    )) as unknown;
    if (
      result &&
      typeof (result as ReadableStream<Uint8Array>).getReader === "function"
    ) {
      return readBoundedStream(
        result as ReadableStream<Uint8Array>,
        MAX_CAPTURE_FILE_BYTES,
        signal,
      );
    }
    if (typeof result === "string") {
      return Buffer.byteLength(result, "utf8") <= MAX_CAPTURE_FILE_BYTES &&
        !result.includes("\0")
        ? result
        : null;
    }
    return null;
  }

  const genericFiles = (
    sandbox as unknown as {
      files?: { read?: (target: string) => Promise<string> };
    }
  ).files;
  if (typeof genericFiles?.read !== "function") return null;
  const content = await raceSignal(genericFiles.read(path), signal);
  if (
    typeof content !== "string" ||
    Buffer.byteLength(content, "utf8") > MAX_CAPTURE_FILE_BYTES ||
    content.includes("\0")
  ) {
    return null;
  }
  return content;
};

const createSandboxCaptureReader = (
  sandboxManager?: SandboxManager,
): CaptureFileReader | undefined => {
  if (!sandboxManager) return undefined;
  let sandboxPromise: Promise<AnySandbox | null> | undefined;
  const getSandbox = (abortSignal?: AbortSignal) => {
    if (!sandboxPromise) {
      sandboxPromise = sandboxManager
        .getSandbox()
        .then(({ sandbox }) => sandbox)
        .catch((error) => {
          if (abortSignal?.aborted) throw error;
          return null;
        });
    }
    return sandboxPromise;
  };
  return async (path, abortSignal) => {
    abortSignal?.throwIfAborted();
    const pendingSandbox = getSandbox(abortSignal);
    const sandbox = abortSignal
      ? await raceSignal(pendingSandbox, abortSignal)
      : await pendingSandbox;
    abortSignal?.throwIfAborted();
    if (!sandbox) return null;
    try {
      return await readFromSandbox(sandbox, path, abortSignal);
    } catch (error) {
      if (abortSignal?.aborted) throw error;
      return null;
    }
  };
};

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
        const readCaptureFile = createSandboxCaptureReader(
          context.sandboxManager,
        );
        const result = await composeBountyReport({
          userId: context.userID,
          chatId: context.chatId,
          findingId: finding_id,
          assistantMessageId: context.assistantMessageId,
          ...(context.triggerRunId && { triggerRunId: context.triggerRunId }),
          expectedUpdatedAt: expected_updated_at,
          ...(readCaptureFile && { readCaptureFile }),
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
