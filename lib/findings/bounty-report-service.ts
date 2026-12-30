import { createHash } from "node:crypto";
import type { FunctionReturnType } from "convex/server";
import { api } from "@/convex/_generated/api";
import {
  BOUNTY_RESTORE_FIELDS,
  MAX_CONVEX_ARRAY_LENGTH,
  type BountyRestoreField,
} from "@/convex/findingBountyReportValidators";
import { getConvexClient } from "@/lib/db/convex-client";
import {
  compileCaptureStep,
  createCaptureVerificationBudget,
  matchCaptureStep,
  parseCapture,
  resolveAllowedCapturePath,
  resolveAllowedCapturePaths,
  UNREADABLE_CAPTURE,
  type ParsedCapture,
} from "./bounty-capture-verification";
import {
  BountyReportError,
  bountyReportSections,
  canExportBountyReport,
  checkBountyReportWith,
  placeholderFor,
  redactBountyReport,
  renderRedactedBountyReportMarkdown,
  type BountyAccount,
  type BountyCheck,
  type BountyReport,
  type BountySecret,
  type BountySecretDecisions,
  type RedactedBountySecret,
  type BountyStep,
} from "./bounty-report";
import type { Cvss40Basis, Cvss40Breakdown } from "./cvss40";
import { hasFindingCheckResult } from "./independent-check";
import { renderFindingCheckMarkdown } from "./markdown";
import {
  collectCredentialValues,
  createValueMatcher,
  findSecrets,
  redactSecrets,
  SecretScanLimitError,
} from "./secrets";

const serviceKey = () => process.env.CONVEX_SERVICE_ROLE_KEY!;

type FindingDetail = Extract<
  FunctionReturnType<typeof api.findings.getReportForBackend>,
  { success: true }
>["report"];
type StoredSecret = Extract<
  FunctionReturnType<typeof api.findingBountyReports.composeForBackend>,
  { success: true }
>["secrets"][number];

export type BountyStepAgentInput = Omit<BountyStep, "provenance"> & {
  capture_ref?: string;
};

export type CaptureFileReader = (
  path: string,
  abortSignal?: AbortSignal,
) => Promise<string | Uint8Array | null>;

/** What the Agent supplies; the finding supplies everything else. */
export type BountyReportAgentInput = {
  asset?: string;
  cweName?: string;
  accounts: BountyAccount[];
  steps: BountyStepAgentInput[];
  cvss40: { metrics: Cvss40Breakdown; basis: Partial<Cvss40Basis> };
};

export type BountyReportFailure = {
  success: false;
  error:
    "not_found" | "conflict" | "invalid" | "too_large" | "blocked" | "refuted";
  message: string;
  checks?: BountyCheck[];
};

/** A secret as the browser and the Agent see it: never a value or a hash. */
export type BountySecretView = {
  id: string;
  kind: string;
  /** Stands for the value in the report, so a reader can find it there. */
  placeholder: string;
  confidence: "high" | "low";
  steps: number[];
  decision?: "redact" | "keep";
  keepAvailable: boolean;
  /**
   * Why a possible secret cannot be kept: its value was never in the finding,
   * or the finding has changed since the report was composed.
   */
  keepUnavailable?: "not_in_finding" | "finding_changed";
};

const failure = (
  error: BountyReportFailure["error"],
  message: string,
  checks?: BountyCheck[],
): BountyReportFailure => ({
  success: false,
  error,
  message,
  ...(checks && { checks }),
});

const sha256 = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

/**
 * The checklist and export gate, always derived from the stored row. A
 * stored Keep counts only while the finding still holds its value
 * (`keptValues`, from `readKeptValues`); otherwise the hit is unresolved.
 * With kept values, the report is rendered with them restored, as the
 * download is; a rendering the size caps refuse blocks the secrets check,
 * so the view and the download never disagree. `restored` is that
 * rendering.
 */
export const deriveBountyChecks = (
  report: BountyReport,
  secrets: readonly StoredSecret[],
  keptValues: ReadonlyMap<string, string>,
) => {
  const decisions: BountySecretDecisions = Object.fromEntries(
    secrets.flatMap((secret) =>
      secret.decision === "redact" ||
      (secret.decision === "keep" && keptValues.has(secret.id))
        ? [[secret.id, secret.decision]]
        : [],
    ),
  );
  const checks = checkBountyReportWith(
    report,
    secrets as readonly BountySecret[],
    decisions,
  );
  // Restore only values the owner kept; every one of them was verified.
  const values = new Map(
    secrets.flatMap((secret) =>
      decisions[secret.id] === "keep"
        ? [[secret.id, keptValues.get(secret.id)!] as const]
        : [],
    ),
  );
  let restored: string | undefined;
  if (values.size > 0) {
    try {
      restored = renderRedactedBountyReportMarkdown(
        { report, secrets: secrets as RedactedBountySecret[] },
        values,
      );
    } catch (error) {
      if (!(error instanceof BountyReportError)) throw error;
      const index = checks.findIndex((check) => check.id === "secrets");
      checks[index] = {
        id: "secrets",
        status: "block",
        message: `The kept values cannot be exported: ${error.message} Choose Redact for a kept value.`,
      };
    }
  }
  return { checks, canExport: canExportBountyReport(checks), restored };
};

const CWE = /^CWE-(\d+)$/;

/**
 * The report from the finding and the Agent's input. Per-step provenance is
 * supplied only by server-side capture verification; unverified steps default
 * to reconstructed and `capture_ref` is never persisted on stored steps.
 */
export const buildBountyReport = (
  finding: FindingDetail,
  input: BountyReportAgentInput,
  provenances?: ReadonlyArray<BountyStep["provenance"]>,
): BountyReport => {
  if (!input.steps.some((step) => step.kind === "exploit"))
    throw new BountyReportError(
      "add at least one exploit step: the report has to show the vulnerability.",
    );
  const cweId = finding.cwe?.match(CWE)?.[1];
  if (cweId && !input.cweName?.trim())
    throw new BountyReportError(
      `name the weakness for ${finding.cwe} in cwe_name.`,
    );
  return {
    title: finding.title,
    asset: input.asset?.trim() || finding.target,
    ...(cweId && { cwe: { id: Number(cweId), name: input.cweName!.trim() } }),
    ...(finding.cve && { cve: finding.cve }),
    cvss31: finding.cvss_breakdown,
    cvss40: input.cvss40,
    impact: finding.impact,
    accounts: input.accounts,
    steps: input.steps.map(({ capture_ref: _captureRef, ...step }, index) => ({
      ...step,
      provenance:
        step.request && provenances?.[index] === "captured"
          ? ("captured" as const)
          : ("reconstructed" as const),
    })),
  };
};

const resolveStepProvenances = async (
  finding: FindingDetail,
  steps: readonly BountyStepAgentInput[],
  readCaptureFile?: CaptureFileReader,
  abortSignal?: AbortSignal,
): Promise<Array<BountyStep["provenance"]>> => {
  if (!readCaptureFile || !finding.evidence_refs?.length) {
    return steps.map(() => "reconstructed");
  }
  const cache = new Map<string, ReturnType<CaptureFileReader>>();
  const loadFile = (path: string) => {
    let pending = cache.get(path);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => readCaptureFile(path, abortSignal))
        .catch((error) => {
          if (abortSignal?.aborted) throw error;
          return null;
        });
      cache.set(path, pending);
    }
    return pending;
  };

  // Every step shares one parse of each file and one bound on the work.
  const budget = createCaptureVerificationBudget();
  const captures = new Map<string, ParsedCapture>();
  const loadCapture = async (path: string) => {
    const content = await loadFile(path);
    abortSignal?.throwIfAborted();
    let capture = captures.get(path);
    if (!capture) {
      capture =
        content === null ? UNREADABLE_CAPTURE : parseCapture(content, budget);
      captures.set(path, capture);
    }
    return capture;
  };

  const allowedPaths = resolveAllowedCapturePaths(finding.evidence_refs);
  const provenances: Array<BountyStep["provenance"]> = [];
  for (const step of steps) {
    abortSignal?.throwIfAborted();
    const expected = compileCaptureStep(step);
    if (!expected) {
      provenances.push("reconstructed");
      continue;
    }
    if (step.capture_ref?.trim()) {
      const allowedPath = resolveAllowedCapturePath(
        step.capture_ref,
        finding.evidence_refs,
      );
      if (!allowedPath) {
        provenances.push("reconstructed");
        continue;
      }
      const capture = await loadCapture(allowedPath);
      provenances.push(
        matchCaptureStep(capture, expected, budget) === "match"
          ? "captured"
          : "reconstructed",
      );
      continue;
    }

    // No capture_ref: search the finding's saved evidence files. Only a unique
    // match counts as captured; zero or multiple matches stay reconstructed so
    // an explicit capture_ref is required to disambiguate. A file that cannot
    // be verified might also match, so it leaves the step reconstructed too.
    let matches = 0;
    for (const candidatePath of allowedPaths) {
      abortSignal?.throwIfAborted();
      const capture = await loadCapture(candidatePath);
      const result = matchCaptureStep(capture, expected, budget);
      if (result === "unverifiable") {
        matches = 0;
        break;
      }
      if (result === "match") {
        matches += 1;
        if (matches > 1) break;
      }
    }
    provenances.push(matches === 1 ? "captured" : "reconstructed");
  }
  return provenances;
};

/** Where a likely secret's value sits in the finding, read again on download. */
const locate = (finding: FindingDetail, value: string) => {
  for (const field of BOUNTY_RESTORE_FIELDS) {
    const offset = finding[field].indexOf(value);
    if (offset >= 0) return { field, offset, length: value.length };
  }
  return undefined;
};

const readPointer = (
  finding: FindingDetail,
  restore: { field: BountyRestoreField; offset: number; length: number },
) =>
  finding[restore.field].slice(restore.offset, restore.offset + restore.length);

/**
 * Kept values, read from the finding as it is now. A value whose hash no
 * longer matches is missing from the map.
 */
const readKeptValues = (
  finding: FindingDetail | null,
  secrets: readonly StoredSecret[],
) => {
  const values = new Map<string, string>();
  if (!finding) return values;
  for (const secret of secrets) {
    if (secret.confidence !== "low" || !secret.restore) continue;
    const value = readPointer(finding, secret.restore);
    if (sha256(value) === secret.value_sha256) values.set(secret.id, value);
  }
  return values;
};

const toSecretViews = (
  secrets: readonly StoredSecret[],
  keepable: ReadonlyMap<string, string>,
): BountySecretView[] =>
  secrets.map((secret) => ({
    id: secret.id,
    kind: secret.kind,
    placeholder: placeholderFor(secret),
    confidence: secret.confidence,
    steps: secret.steps,
    ...(secret.decision && { decision: secret.decision }),
    keepAvailable: keepable.has(secret.id),
    ...(secret.confidence === "low" &&
      !keepable.has(secret.id) && {
        keepUnavailable: secret.restore
          ? ("finding_changed" as const)
          : ("not_in_finding" as const),
      }),
  }));

const readFinding = async (
  userId: string,
  chatId: string,
  findingId: string,
): Promise<FindingDetail | null> => {
  const result = await getConvexClient().query(
    api.findings.getReportForBackend,
    { serviceKey: serviceKey(), userId, chatId, findingId },
  );
  return result.success ? result.report : null;
};

/**
 * Compose, redact and save a new version. Nothing here contacts the target.
 * Messages and results never carry a secret value.
 */
export async function composeBountyReport({
  userId,
  chatId,
  findingId,
  assistantMessageId,
  triggerRunId,
  expectedUpdatedAt,
  input,
  readCaptureFile,
  abortSignal,
}: {
  userId: string;
  chatId: string;
  findingId: string;
  assistantMessageId: string;
  triggerRunId?: string;
  expectedUpdatedAt: number;
  input: BountyReportAgentInput;
  readCaptureFile?: CaptureFileReader;
  abortSignal?: AbortSignal;
}) {
  const finding = await readFinding(userId, chatId, findingId);
  abortSignal?.throwIfAborted();
  if (!finding)
    return failure("not_found", "The report is not available in this chat.");
  if (finding.updated_at !== expectedUpdatedAt)
    return failure(
      "conflict",
      "The report changed. Read it again with get_report before composing.",
    );

  const provenances = await resolveStepProvenances(
    finding,
    input.steps,
    readCaptureFile,
    abortSignal,
  );
  abortSignal?.throwIfAborted();

  let redacted;
  let markdown;
  try {
    // The finding's own labelled credentials are redacted wherever the
    // report repeats them; the finding's text is not copied into the report.
    redacted = redactBountyReport(
      buildBountyReport(finding, input, provenances),
      {
        sourceTexts: BOUNTY_RESTORE_FIELDS.map((field) => finding[field]),
      },
    );
    markdown = renderRedactedBountyReportMarkdown(redacted);
  } catch (error) {
    if (error instanceof BountyReportError)
      return failure("invalid", error.message);
    throw error;
  }
  const { report, secrets, lowConfidenceValues } = redacted;
  const stored = secrets.map((secret) => {
    const value = lowConfidenceValues.get(secret.id);
    if (secret.confidence !== "low" || value === undefined)
      return { ...secret, steps: [...secret.steps], at: [...secret.at] };
    const restore = locate(finding, value);
    return {
      ...secret,
      steps: [...secret.steps],
      at: [...secret.at],
      value_sha256: sha256(value),
      ...(restore && { restore }),
    };
  });
  // Convex refuses a longer array before the mutation runs.
  if (
    stored.length > MAX_CONVEX_ARRAY_LENGTH ||
    stored.some((secret) => secret.at.length > MAX_CONVEX_ARRAY_LENGTH)
  )
    return failure(
      "too_large",
      `The report holds more than ${MAX_CONVEX_ARRAY_LENGTH.toLocaleString("en-US")} redacted values, or repeats one more often than that; shorten the steps.`,
    );

  // A stopped run saves nothing.
  abortSignal?.throwIfAborted();
  const saved = await getConvexClient().mutation(
    api.findingBountyReports.composeForBackend,
    {
      serviceKey: serviceKey(),
      userId,
      chatId,
      findingId,
      assistantMessageId,
      ...(triggerRunId !== undefined && { triggerRunId }),
      expectedUpdatedAt,
      report: JSON.stringify(report),
      markdown,
      secrets: stored,
    },
  );
  if (!saved.success) return failure(saved.error, saved.message);

  const keptValues = readKeptValues(finding, saved.secrets);
  const { checks, canExport } = deriveBountyChecks(
    report,
    saved.secrets,
    keptValues,
  );
  return {
    success: true as const,
    reportId: `${findingId}@${saved.version}`,
    version: saved.version,
    checks,
    canExport,
    secrets: toSecretViews(saved.secrets, keptValues),
    // Credentials the Agent wrote out in steps instead of using placeholders.
    rawCredentialsInSteps: secrets.filter(
      (secret) =>
        secret.confidence === "high" && secret.steps.some((step) => step > 0),
    ).length,
  };
}

const loadReport = async (
  userId: string,
  findingId: string,
  version?: number,
  includeVersions = true,
) => {
  const result = await getConvexClient().query(
    api.findingBountyReports.getForBackend,
    {
      serviceKey: serviceKey(),
      userId,
      findingId,
      ...(version !== undefined && { version }),
      ...(includeVersions === false && { includeVersions: false }),
    },
  );
  if (!result.available) return null;
  return {
    ...result.report,
    versions: result.versions,
    parsed: JSON.parse(result.report.report) as BountyReport,
  };
};

const needsFinding = (secrets: readonly StoredSecret[]) =>
  secrets.some((secret) => secret.confidence === "low" && secret.restore);

/**
 * A stored version with its checks, derived from the finding as it is now.
 * The view and the download both use this, so they always agree.
 */
const loadCheckedReport = async (
  userId: string,
  findingId: string,
  version?: number,
  includeVersions = true,
) => {
  const row = await loadReport(userId, findingId, version, includeVersions);
  if (!row) return null;
  const finding = needsFinding(row.secrets)
    ? await readFinding(userId, row.chat_id, findingId)
    : undefined;
  const keptValues = readKeptValues(finding ?? null, row.secrets);
  return {
    row,
    finding,
    keptValues,
    ...deriveBountyChecks(row.parsed, row.secrets, keptValues),
  };
};

/** The finding's independent check, as the page and the download show it. */
export type BountyReportCheck = { refuted: boolean; markdown: string };

const KNOWN_AUTH_SCHEMES = new Set([
  "bearer",
  "basic",
  "token",
  "digest",
  "negotiate",
  "ntlm",
  "apikey",
]);
const PROSE_AUTH_VALUES = new Set([
  "absent",
  "accepted",
  "active",
  "bypassed",
  "checked",
  "denied",
  "disabled",
  "empty",
  "enabled",
  "enforced",
  "error",
  "example",
  "expired",
  "failed",
  "forbidden",
  "hidden",
  "inactive",
  "invalid",
  "masked",
  "missing",
  "needed",
  "none",
  "not",
  "null",
  "ok",
  "omitted",
  "optional",
  "passed",
  "pending",
  "placeholder",
  "present",
  "redacted",
  "rejected",
  "removed",
  "required",
  "revoked",
  "skipped",
  "unauthorized",
  "undefined",
  "unknown",
  "unset",
  "valid",
]);
const INLINE_AUTH_HEADER =
  /\b((?:proxy-)?authorization)["'`]?[ \t]*:[ \t]*["'`]?(bearer|basic|token|negotiate|ntlm|apikey)[ \t]+["'`]?([^\s,;'"`)\]]{6,1024})["'`]?/gi;
const INLINE_AUTH_START = /\b((?:proxy-)?authorization)["'`]?[ \t]*:[ \t]*/gi;
const INLINE_DIGEST_START =
  /\b(?:proxy-)?authorization["'`]?[ \t]*:[ \t]*["'`]?digest[ \t]+/gi;
const INLINE_COOKIE_START = /\b((?:set-)?cookie)["'`]?[ \t]*:[ \t]*/gi;
const INLINE_TOKEN_HEADER =
  /\b((?:x-[A-Za-z0-9_-]{0,48}(?:api[_-]?key|token|secret|auth|session)[A-Za-z0-9_-]{0,48}|api[_-]?key))[ \t]*:[ \t]*["'`]?([^\s,;'"`)\]]{6,1024})["'`]?/gi;
const INLINE_SIGNATURE_OR_CRED_PARAM =
  /(?:^|[?&#;,\s])([A-Za-z0-9_.-]{0,64}(?:token|secret|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|jwt|bearer|session|sess(?:ion)?id|credential|private[_-]?key|signature)[A-Za-z0-9_.-]{0,64})=([^\s'"`)\]]{6,1024})/gi;
const DIGEST_SENSITIVE_PARAM = /^(?:response|nonce|cnonce)$/i;
const HEADER_TOKEN_NAME_STICKY = /([!#$%&'*+\-.^_`|~0-9A-Za-z]+)[ \t]*=/y;
const COOKIE_NAME_STICKY = /([!#$%&'*+\-.^_`|~0-9A-Za-z]+)=/y;
// Bare Cookie/Digest values may contain apostrophes, backticks, or internal
// brackets; strip unmatched trailing ")" or "]" when prose wraps the header.
const HEADER_BARE_VALUE_STICKY = /([^\s,;)\]]*)/y;
const COOKIE_BARE_VALUE_STICKY = /([^\s,;]*)/y;
const DIGEST_SEP_STICKY = /[ \t]*,[ \t]*/y;
const COOKIE_SEP_STICKY = /[ \t]*;[ \t]*/y;

const WITHHELD_CHECK_RESULT =
  "Withheld: this result could not be scanned for secrets.";

const stripTrailingPunctuation = (value: string) =>
  value.replace(/[.,;:!?]+$/, "");

const hasSurplusClosingBracket = (
  value: string,
  open: string,
  close: string,
) => {
  if (!value.endsWith(close)) return false;
  let balance = 0;
  for (const ch of value) {
    if (ch === open) balance++;
    else if (ch === close) balance--;
  }
  return balance < 0;
};

const stripOuterWrapperQuote = (value: string, outerQuote: string) => {
  let stripped = stripTrailingPunctuation(value);
  while (
    hasSurplusClosingBracket(stripped, "(", ")") ||
    hasSurplusClosingBracket(stripped, "[", "]")
  ) {
    stripped = stripTrailingPunctuation(stripped.slice(0, -1));
  }
  if (outerQuote) {
    if (stripped.endsWith(`\\${outerQuote}`)) {
      return stripped.slice(0, -2);
    }
    if (stripped.endsWith(outerQuote)) {
      return stripped.slice(0, -1);
    }
  }
  return stripped;
};

const decodeJsonStringBody = (raw: string): string | undefined => {
  if (!raw.includes("\\")) return undefined;
  try {
    const parsed: unknown = JSON.parse(`"${raw}"`);
    return typeof parsed === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const collectTailCredential = (
  tail: string,
  wrapper: string,
  values: string[],
): boolean => {
  const trimmed = tail.trim();
  if (!trimmed) return true;
  const val = scanHeaderValue(trimmed, 0, HEADER_BARE_VALUE_STICKY);
  if (!val.ok) return false;
  if (val.quoted) {
    addDecodedVariant(values, val.raw);
    if (val.unescaped !== val.raw) {
      addDecodedVariant(values, val.unescaped);
    }
  } else {
    const stripped = stripOuterWrapperQuote(val.raw, wrapper);
    if (stripped) addDecodedVariant(values, stripped);
  }
  return true;
};

const scanCookiePairs = (
  text: string,
  startPos: number,
  wrapper: string,
  isSetCookie: boolean,
  values: string[],
): boolean => {
  let pos = startPos;
  while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) {
    pos++;
  }
  let pairIndex = 0;
  while (pos < text.length) {
    COOKIE_NAME_STICKY.lastIndex = pos;
    const nameMatch = COOKIE_NAME_STICKY.exec(text);
    if (!nameMatch) break;
    pos = COOKIE_NAME_STICKY.lastIndex;
    const val = scanHeaderValue(text, pos, COOKIE_BARE_VALUE_STICKY);
    if (!val.ok) return false;
    pos = val.next;
    if (!isSetCookie || pairIndex === 0) {
      const raw = val.quoted
        ? val.raw
        : stripOuterWrapperQuote(val.raw, wrapper);
      addDecodedVariant(values, raw);
      if (val.unescaped !== val.raw) {
        addDecodedVariant(values, val.unescaped);
      }
      const jsonDecoded = decodeJsonStringBody(val.raw);
      if (jsonDecoded !== undefined) addDecodedVariant(values, jsonDecoded);
    }
    pairIndex++;
    if (isSetCookie) break;
    COOKIE_SEP_STICKY.lastIndex = pos;
    const sep = COOKIE_SEP_STICKY.exec(text);
    if (!sep) break;
    pos = COOKIE_SEP_STICKY.lastIndex;
  }
  return true;
};

const addDecodedVariant = (values: string[], raw: string) => {
  const value = raw.trim();
  if (!value) return;
  values.push(value);
  if (/%[0-9A-Fa-f]{2}/.test(value)) {
    try {
      const decoded = decodeURIComponent(value);
      if (decoded !== value) values.push(decoded);
    } catch {
      // Not valid percent-encoding: keep the raw value.
    }
  }
};

/**
 * Scan a quoted parameter/cookie value supporting backslash-escaped characters
 * with no length cap. Returns `closed: false` if the closing quote is missing.
 */
const scanQuotedHeaderValue = (
  text: string,
  start: number,
  quote: string,
):
  | { closed: true; raw: string; unescaped: string; next: number }
  | { closed: false } => {
  let i = start + 1;
  let unescaped = "";
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\r" || ch === "\n") return { closed: false };
    if (ch === "\\" && i + 1 < text.length) {
      const nextCh = text[i + 1];
      if (nextCh === "\r" || nextCh === "\n") return { closed: false };
      unescaped += nextCh;
      i += 2;
      continue;
    }
    if (ch === quote) {
      return {
        closed: true,
        raw: text.slice(start + 1, i),
        unescaped,
        next: i + 1,
      };
    }
    unescaped += ch;
    i++;
  }
  return { closed: false };
};

const scanHeaderValue = (
  text: string,
  pos: number,
  bareRegex: RegExp,
):
  | { ok: true; quoted: boolean; raw: string; unescaped: string; next: number }
  | { ok: false } => {
  const ch = text[pos];
  if (ch === '"' || ch === "'" || ch === "`") {
    const scanned = scanQuotedHeaderValue(text, pos, ch);
    if (!scanned.closed) return { ok: false };
    return {
      ok: true,
      quoted: true,
      raw: scanned.raw,
      unescaped: scanned.unescaped,
      next: scanned.next,
    };
  }
  bareRegex.lastIndex = pos;
  const bare = bareRegex.exec(text);
  if (!bare) return { ok: false };
  return {
    ok: true,
    quoted: false,
    raw: bare[1],
    unescaped: bare[1],
    next: bareRegex.lastIndex,
  };
};

/**
 * Validator summaries and steps are prose, so headers often appear mid-sentence
 * rather than at line start. Scan inline credential headers linearly with RFC
 * token names, escaped-quote support, and no pair/length caps. Signals
 * `incomplete: true` when parsing cannot finish safely so the caller withholds
 * the prose instead of returning a partially scanned result.
 */
const preHeaderWrapperQuote = (text: string, index: number): string => {
  if (index <= 0) return "";
  const prev = text[index - 1];
  return prev === '"' || prev === "'" || prev === "`" ? prev : "";
};

const scanDigestParams = (
  text: string,
  startPos: number,
  wrapper: string,
  values: string[],
): boolean => {
  let pos = startPos;
  while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) {
    pos++;
  }
  while (pos < text.length) {
    HEADER_TOKEN_NAME_STICKY.lastIndex = pos;
    const nameMatch = HEADER_TOKEN_NAME_STICKY.exec(text);
    if (!nameMatch) break;
    pos = HEADER_TOKEN_NAME_STICKY.lastIndex;
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) {
      pos++;
    }
    const val = scanHeaderValue(text, pos, HEADER_BARE_VALUE_STICKY);
    if (!val.ok) return false;
    pos = val.next;
    if (DIGEST_SENSITIVE_PARAM.test(nameMatch[1])) {
      const raw = val.quoted
        ? val.raw
        : stripOuterWrapperQuote(val.raw, wrapper);
      addDecodedVariant(values, raw);
      if (val.unescaped !== val.raw) {
        addDecodedVariant(values, val.unescaped);
      }
    }
    DIGEST_SEP_STICKY.lastIndex = pos;
    const sep = DIGEST_SEP_STICKY.exec(text);
    if (!sep) break;
    pos = DIGEST_SEP_STICKY.lastIndex;
  }
  return true;
};

const extractInlineCheckCredentials = (
  text: string,
): { headerLines: string[]; values: string[]; incomplete: boolean } => {
  const hasColon = text.includes(":");
  const hasEquals = text.includes("=");
  if (!hasColon && !hasEquals) {
    return { headerLines: [], values: [], incomplete: false };
  }
  const headerLines: string[] = [];
  const values: string[] = [];
  if (hasColon) {
    for (const match of text.matchAll(INLINE_AUTH_HEADER)) {
      const token = stripTrailingPunctuation(match[3]);
      if (token) headerLines.push(`${match[1]}: ${match[2]} ${token}`);
    }
    for (const match of text.matchAll(INLINE_AUTH_START)) {
      const pos = (match.index ?? 0) + match[0].length;
      if (pos >= text.length) continue;
      const wrapper = preHeaderWrapperQuote(text, match.index ?? 0);
      const ch = text[pos];
      if (ch === '"' || ch === "'" || ch === "`") {
        const scanned = scanQuotedHeaderValue(text, pos, ch);
        if (!scanned.closed) {
          return { headerLines, values, incomplete: true };
        }
        const jsonDecoded = decodeJsonStringBody(scanned.raw);
        const candidates = [
          scanned.raw.trim(),
          scanned.unescaped.trim(),
          ...(jsonDecoded !== undefined ? [jsonDecoded.trim()] : []),
        ];
        const firstMatch = candidates[0].match(/^([A-Za-z]+)[ \t]+(.+)$/);
        const scheme = firstMatch?.[1]?.toLowerCase() ?? "";
        if (firstMatch && KNOWN_AUTH_SCHEMES.has(scheme)) {
          for (const candidate of new Set(candidates)) {
            const tail = candidate.replace(/^[A-Za-z]+[ \t]+/, "");
            if (scheme === "digest") {
              if (!scanDigestParams(tail, 0, "", values)) {
                return { headerLines, values, incomplete: true };
              }
            } else if (!collectTailCredential(tail, "", values)) {
              return { headerLines, values, incomplete: true };
            }
          }
          continue;
        }
        if (KNOWN_AUTH_SCHEMES.has(candidates[0].toLowerCase())) continue;
        for (const candidate of new Set(candidates)) {
          addDecodedVariant(values, candidate);
        }
        continue;
      }
      HEADER_BARE_VALUE_STICKY.lastIndex = pos;
      const bare = HEADER_BARE_VALUE_STICKY.exec(text);
      const raw = bare ? stripOuterWrapperQuote(bare[1], wrapper) : "";
      if (!raw) continue;
      const lower = raw.toLowerCase();
      if (lower === "digest" || PROSE_AUTH_VALUES.has(lower)) continue;
      if (KNOWN_AUTH_SCHEMES.has(lower)) {
        let tokenPos = HEADER_BARE_VALUE_STICKY.lastIndex;
        while (
          tokenPos < text.length &&
          (text[tokenPos] === " " || text[tokenPos] === "\t")
        ) {
          tokenPos++;
        }
        if (tokenPos >= text.length) continue;
        const val = scanHeaderValue(text, tokenPos, HEADER_BARE_VALUE_STICKY);
        if (!val.ok) {
          return { headerLines, values, incomplete: true };
        }
        if (val.quoted) {
          addDecodedVariant(values, val.raw);
          if (val.unescaped !== val.raw) {
            addDecodedVariant(values, val.unescaped);
          }
        } else {
          const token = stripOuterWrapperQuote(val.raw, wrapper);
          if (token) {
            headerLines.push(`${match[1]}: ${raw} ${token}`);
            addDecodedVariant(values, token);
          }
        }
        continue;
      }
      headerLines.push(`${match[1]}: ${raw}`);
    }
    for (const match of text.matchAll(INLINE_DIGEST_START)) {
      const startPos = (match.index ?? 0) + match[0].length;
      const wrapper = preHeaderWrapperQuote(text, match.index ?? 0);
      if (!scanDigestParams(text, startPos, wrapper, values)) {
        return { headerLines, values, incomplete: true };
      }
    }
    for (const match of text.matchAll(INLINE_COOKIE_START)) {
      const pos = (match.index ?? 0) + match[0].length;
      if (pos >= text.length) continue;
      const isSetCookie = match[1].toLowerCase() === "set-cookie";
      const ch = text[pos];
      if (ch === '"' || ch === "'" || ch === "`") {
        const scanned = scanQuotedHeaderValue(text, pos, ch);
        if (!scanned.closed) {
          return { headerLines, values, incomplete: true };
        }
        const jsonDecoded = decodeJsonStringBody(scanned.raw);
        const bodies = new Set([
          scanned.raw,
          scanned.unescaped,
          ...(jsonDecoded !== undefined ? [jsonDecoded] : []),
        ]);
        for (const body of bodies) {
          if (!scanCookiePairs(body, 0, "", isSetCookie, values)) {
            return { headerLines, values, incomplete: true };
          }
        }
        continue;
      }
      const wrapper = preHeaderWrapperQuote(text, match.index ?? 0);
      if (!scanCookiePairs(text, pos, wrapper, isSetCookie, values)) {
        return { headerLines, values, incomplete: true };
      }
    }
    for (const match of text.matchAll(INLINE_TOKEN_HEADER)) {
      const token = stripTrailingPunctuation(match[2]);
      if (token) headerLines.push(`${match[1]}: ${token}`);
    }
  }
  if (hasEquals) {
    for (const match of text.matchAll(INLINE_SIGNATURE_OR_CRED_PARAM)) {
      const raw = match[2];
      const stripped = stripTrailingPunctuation(raw);
      if (stripped && stripped !== raw) {
        addDecodedVariant(values, stripped);
      }
    }
  }
  return { headerLines, values, incomplete: false };
};

/**
 * Redact raw check text fields before renderFindingCheckMarkdown flattens
 * newlines and adds list prefixes, so line-anchored header and multipart
 * secret patterns still match. Also cross-matches credentials from the finding,
 * inline prose headers, and across check fields.
 */
const redactCheckForBounty = (
  check: NonNullable<
    FunctionReturnType<
      typeof api.findingIndependentChecks.getLatestCheckForBackend
    >
  >,
  findingSources: readonly string[],
): string | undefined => {
  if (!hasFindingCheckResult(check)) return undefined;
  try {
    const rawCheckSources = [
      check.summary ?? "",
      ...(check.steps ?? []),
      ...(check.limitations ?? []),
      ...(check.unverified_assumptions ?? []),
    ];
    const inline = rawCheckSources.map(extractInlineCheckCredentials);
    if (inline.some((entry) => entry.incomplete)) {
      return WITHHELD_CHECK_RESULT;
    }
    const inlineHeaders = inline.flatMap((entry) => entry.headerLines);
    const inlineValues = inline.flatMap((entry) => entry.values);
    const matcher = createValueMatcher([
      ...[...findingSources, ...rawCheckSources, ...inlineHeaders].flatMap(
        collectCredentialValues,
      ),
      ...inlineValues,
    ]);
    const redactText = (text: string) =>
      redactSecrets(text, findSecrets(text, matcher), () => "<REDACTED>");
    const redactedCheck = {
      ...check,
      evidence_refs: [],
      ...(check.summary !== undefined
        ? { summary: redactText(check.summary) }
        : {}),
      ...(check.steps ? { steps: check.steps.map(redactText) } : {}),
      ...(check.limitations
        ? { limitations: check.limitations.map(redactText) }
        : {}),
      ...(check.unverified_assumptions
        ? {
            unverified_assumptions:
              check.unverified_assumptions.map(redactText),
          }
        : {}),
    };
    const markdown = renderFindingCheckMarkdown(redactedCheck);
    return markdown ? redactText(markdown) : undefined;
  } catch (error) {
    if (error instanceof SecretScanLimitError)
      return "Withheld: this result could not be scanned for secrets.";
    throw error;
  }
};

type LatestCheckQueryResult = Awaited<
  ReturnType<typeof fetchLatestIndependentCheck>
>;

const fetchLatestIndependentCheck = (userId: string, findingId: string) =>
  getConvexClient().query(
    api.findingIndependentChecks.getLatestCheckForBackend,
    {
      serviceKey: serviceKey(),
      userId,
      findingId,
    },
  );

const startParallelIndependentCheck = (
  enabled: boolean,
  userId: string,
  findingId: string,
):
  | Promise<
      | { ok: true; value: LatestCheckQueryResult }
      | { ok: false; error: unknown }
    >
  | undefined => {
  if (!enabled) return undefined;
  return fetchLatestIndependentCheck(userId, findingId).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
};

/**
 * The finding's latest check result, or undefined without one. It is not part
 * of the stored report, so it is redacted here: secrets of its own, and any
 * the finding labels. Evidence paths are private to the sandbox and left out.
 */
const loadIndependentCheck = async (
  userId: string,
  chatId: string,
  findingId: string,
  reportFindingUpdatedAt: number,
  preloadedCheck?: Promise<
    { ok: true; value: LatestCheckQueryResult } | { ok: false; error: unknown }
  >,
  preloadedFinding?: Awaited<ReturnType<typeof readFinding>> | undefined,
): Promise<BountyReportCheck | undefined> => {
  let check: LatestCheckQueryResult;
  if (preloadedCheck) {
    const settled = await preloadedCheck;
    if (!settled.ok) throw settled.error;
    check = settled.value;
  } else {
    check = await fetchLatestIndependentCheck(userId, findingId);
  }
  // An owned finding without a check returns status: "not_checked". Null means
  // the finding is missing or inaccessible, so fail closed instead of silently
  // omitting the check and refutation gate.
  if (!check) {
    throw new Error("Independent check is unavailable.");
  }
  if (!hasFindingCheckResult(check)) return undefined;
  const finding =
    preloadedFinding !== undefined
      ? preloadedFinding
      : await readFinding(userId, chatId, findingId);
  if (!finding) {
    throw new Error("Independent check is unavailable.");
  }
  // Attach check text only when this report version matches the finding
  // revision currently on record, so a verdict for claim B never attaches to
  // report A. Preserve the refutation gate with empty markdown when refuted so
  // closing or updating a refuted finding cannot bypass export confirmation.
  if (reportFindingUpdatedAt !== finding.updated_at) {
    return check.status === "refuted"
      ? { refuted: true, markdown: "" }
      : undefined;
  }
  // An outdated check evaluated an earlier revision whose removed credentials
  // are no longer in the current finding; withhold its prose rather than
  // risking disclosure, while preserving status and refutation confirmation.
  const markdown = check.outdated
    ? renderFindingCheckMarkdown({
        status: check.status,
        outdated: true,
        finished_at: check.finished_at,
        reason: check.reason,
        summary:
          "Check details withheld: this check evaluated an earlier revision of the finding and cannot be rescanned against that revision's credentials.",
      })
    : redactCheckForBounty(
        check,
        BOUNTY_RESTORE_FIELDS.map((field) => finding[field] ?? ""),
      );
  if (!markdown) return undefined;
  return {
    refuted: check.status === "refuted",
    markdown,
  };
};

/**
 * The stored report in the parts the report view lays out, with no value
 * restored. A row that no longer renders gives none; the view then shows
 * its stored Markdown, and the download refuses it as it did before.
 */
const sectionsOf = (row: {
  parsed: BountyReport;
  secrets: readonly StoredSecret[];
}) => {
  try {
    return bountyReportSections({
      report: row.parsed,
      secrets: row.secrets as RedactedBountySecret[],
    });
  } catch (error) {
    if (error instanceof BountyReportError) return undefined;
    throw error;
  }
};

/** The owner's report for the browser: redacted, with derived checks. */
export async function getBountyReportView({
  userId,
  findingId,
  version,
  independentCheck = false,
}: {
  userId: string;
  findingId: string;
  version?: number;
  /** Include the finding's independent check, when this user may see it. */
  independentCheck?: boolean;
}) {
  const checkPromise = startParallelIndependentCheck(
    independentCheck,
    userId,
    findingId,
  );
  const loaded = await loadCheckedReport(userId, findingId, version);
  if (!loaded) return failure("not_found", "The report is not available.");
  const { row, finding, keptValues, checks, canExport } = loaded;
  const check = independentCheck
    ? await loadIndependentCheck(
        userId,
        row.chat_id,
        findingId,
        row.finding_updated_at,
        checkPromise,
        finding,
      )
    : undefined;
  const sections = sectionsOf(row);
  return {
    success: true as const,
    version: row.version,
    versions: row.versions,
    createdAt: row.created_at,
    // Omit the duplicate rendered Markdown (~45-50% of payload) when structured
    // sections are available; Copy/Download fetch `?format=markdown` on demand.
    ...(sections === undefined ? { markdown: row.markdown } : {}),
    sections,
    checks,
    canExport,
    secrets: toSecretViews(row.secrets, keptValues),
    ...(check && { independentCheck: check }),
  };
}

/** Record Redact or Keep, then return the view with its new checks. */
export async function setBountySecretDecision({
  userId,
  findingId,
  version,
  secretId,
  decision,
  independentCheck,
}: {
  userId: string;
  findingId: string;
  version: number;
  secretId: string;
  decision: "redact" | "keep";
  independentCheck?: boolean;
}) {
  const result = await getConvexClient().mutation(
    api.findingBountyReports.setDecisionForBackend,
    {
      serviceKey: serviceKey(),
      userId,
      findingId,
      version,
      secretId,
      decision,
    },
  );
  if (!result.success) return failure(result.error, result.message);
  return getBountyReportView({ userId, findingId, version, independentCheck });
}

/**
 * The Markdown to download. Refused while a check blocks export, with the
 * same checks the view shows. Kept values are read again from the finding
 * and restored in memory only; a Keep whose value no longer matches its hash
 * is unresolved, so it blocks the download. A finding its independent check
 * refuted is refused too, until the user confirms.
 */
export async function renderBountyReportDownload({
  userId,
  findingId,
  version,
  independentCheck = false,
  confirmRefuted = false,
}: {
  userId: string;
  findingId: string;
  version?: number;
  independentCheck?: boolean;
  confirmRefuted?: boolean;
}) {
  const checkPromise = startParallelIndependentCheck(
    independentCheck,
    userId,
    findingId,
  );
  const loaded = await loadCheckedReport(userId, findingId, version, false);
  if (!loaded) return failure("not_found", "The report is not available.");
  const { row, finding, checks, canExport, restored } = loaded;
  if (!canExport)
    return failure(
      "blocked",
      "Resolve the checklist before downloading the report.",
      checks,
    );
  const check = independentCheck
    ? await loadIndependentCheck(
        userId,
        row.chat_id,
        findingId,
        row.finding_updated_at,
        checkPromise,
        finding,
      )
    : undefined;
  if (check?.refuted && !confirmRefuted)
    return failure(
      "refuted",
      "An independent check refuted this finding. Confirm to export it anyway.",
    );
  const withCheck = (report: string) => ({
    success: true as const,
    version: row.version,
    markdown: check?.markdown
      ? `${report.trimEnd()}\n\n## Independent check\n\n${check.markdown}\n`
      : report,
  });
  // With kept values, the rendering the checks were derived from.
  if (restored !== undefined) return withCheck(restored);
  let markdown;
  try {
    markdown = renderRedactedBountyReportMarkdown({
      report: row.parsed,
      secrets: row.secrets as RedactedBountySecret[],
    });
  } catch (error) {
    if (error instanceof BountyReportError)
      return failure("invalid", error.message);
    throw error;
  }
  return withCheck(markdown);
}
