import { findingEvidenceLabel } from "./evidence-status";
import { findingStatusLabel, getFindingDisposition } from "./disposition";
import {
  FINDING_CHECK_LABELS,
  findingCheckReason,
  hasFindingCheckResult,
  type FindingCheckView,
} from "./independent-check";
import { FINDING_CLOSURE_REASON_LABELS } from "./lifecycle";
import type { FindingDetailRecord } from "@/types/finding";

/** Longest run of backticks. A loop, not a spread, so huge input is safe. */
export const longestBacktickRun = (text: string) => {
  let longest = 0;
  let run = 0;
  for (const char of text) {
    run = char === "`" ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
};

/**
 * A fenced code block whose fence is longer than any backtick run inside, so
 * embedded fences in PoCs, patches and HTTP cannot close it early.
 */
export const codeBlock = (code: string, language = "") => {
  const marker = "`".repeat(Math.max(3, longestBacktickRun(code) + 1));
  // The closing fence supplies the final line break.
  const content = code.endsWith("\n") ? code.slice(0, -1) : code;
  return `${marker}${language}\n${content}\n${marker}`;
};

export type FindingCheckTextFormat = "markdown" | "plain";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const escapeMarkdownListItem = (text: string) =>
  oneLine(text)
    .replace(/([\\`~])/g, "\\$1")
    .replace(/<!--/g, "\\<!--")
    .replace(/^</, "\\<");

/** Escape backslashes, fence markers, HTML block openers, and block prefixes so untrusted check text cannot hijack Markdown structure. */
const escapeMarkdownLine = (text: string) =>
  escapeMarkdownListItem(text).replace(
    /^(#{1,6}|>|-|\+|\*|\d+\.)(?=\s|$)/,
    "\\$1",
  );

/** Preserve literal text (such as Windows backslashes) for plain-line HTML/PDF renderers without letting summary lines spoof fences, headings, or rules. */
const formatPlainCheckLine = (text: string) => {
  const line = oneLine(text);
  return /^(?:`{3,}\s*$|#{1,3} |---$)/.test(line) ? `Summary: ${line}` : line;
};

/** The result as Markdown, without a heading. Undefined without a result. */
export function renderFindingCheckMarkdown(
  check: Pick<
    FindingCheckView,
    | "status"
    | "outdated"
    | "reason"
    | "summary"
    | "steps"
    | "evidence_refs"
    | "limitations"
    | "unverified_assumptions"
    | "finished_at"
  >,
  options?: { format?: FindingCheckTextFormat },
): string | undefined {
  if (!hasFindingCheckResult(check)) return undefined;
  const plain = options?.format === "plain";
  const formatLine = plain ? formatPlainCheckLine : escapeMarkdownLine;
  const formatItem = plain ? oneLine : escapeMarkdownListItem;
  const list = (title: string, items: string[] = [], numbered = false) =>
    items.length > 0
      ? [
          `### ${title}`,
          items
            .map(
              (item, index) =>
                `${numbered ? `${index + 1}.` : "-"} ${formatItem(item)}`,
            )
            .join("\n"),
        ]
      : [];
  return [
    `Result: ${FINDING_CHECK_LABELS[check.status]}`,
    ...(check.outdated
      ? [
          "Outdated: the finding was edited after this check started, so the result may no longer apply.",
        ]
      : []),
    ...(check.finished_at
      ? [`Checked: ${new Date(check.finished_at).toISOString()}`]
      : []),
    findingCheckReason(check),
    check.summary && formatLine(check.summary),
    ...list("Steps performed", check.steps, true),
    ...(check.evidence_refs?.length
      ? ["### Verified evidence", codeBlock(check.evidence_refs.join("\n"))]
      : []),
    ...list("Unverified assumptions", check.unverified_assumptions),
    ...list("Limits", check.limitations),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Export the saved finding without another model call or sandbox execution. */
export function renderFindingMarkdown(
  finding: FindingDetailRecord,
  options?: { checkFormat?: FindingCheckTextFormat },
): string {
  // Derived from the record itself so every export of the same saved state agrees.
  const disposition = getFindingDisposition(finding);
  const sections: Array<[string, string | undefined]> = [
    [
      "Evidence basis",
      `${findingEvidenceLabel(finding.evidence_status)}. Agent-reported assessment, not independent verification.\n\n${finding.evidence_status_reason ?? "The evidence basis was not recorded for this report; no runtime reproduction is inferred."}`,
    ],
    // Present only when the export asked for it and the check has a result.
    [
      "Independent check",
      finding.independent_check &&
        renderFindingCheckMarkdown(finding.independent_check, {
          format: options?.checkFormat,
        }),
    ],
    ["Description", finding.description],
    ["Impact", finding.impact],
    ["Evidence", codeBlock(finding.evidence)],
    ["Technical analysis", finding.technical_analysis],
    ["Reproduction steps", finding.poc_description],
    ["Proof of concept", codeBlock(finding.poc_script_code)],
    ["Assumptions and prerequisites", finding.assumptions],
    ["Confidence rationale", finding.confidence_rationale],
    ["Counterevidence", finding.counterevidence],
    ["What would change severity", finding.severity_change_conditions],
    ["Remediation", finding.remediation_steps],
  ];
  const lines = [
    `# ${finding.title.replace(/[\r\n]+/g, " ")}`,
    "",
    `${finding.status === "closed" ? "Reported severity" : "Severity"}: ${finding.severity} (${finding.cvss_score})`,
    `CVSS: ${finding.cvss_vector}`,
    `Status: ${findingStatusLabel(finding, disposition)} (${finding.status})`,
    `Assessment confidence: ${finding.confidence ?? "Not recorded"}`,
    `Target: ${finding.target}`,
    ...(finding.endpoint ? [`Endpoint: ${finding.endpoint}`] : []),
    ...(finding.method ? [`Method: ${finding.method}`] : []),
    ...(finding.cve ? [`CVE: ${finding.cve}`] : []),
    ...(finding.cwe ? [`CWE: ${finding.cwe}`] : []),
    `Fix effort: ${finding.fix_effort}`,
    `Created: ${new Date(finding.created_at).toISOString()}`,
    `Updated: ${new Date(finding.updated_at).toISOString()}`,
  ];
  if (finding.status === "closed") {
    lines.push(
      "",
      "## Closure",
      "",
      `Reason: ${finding.closure_reason ? FINDING_CLOSURE_REASON_LABELS[finding.closure_reason] : "unspecified"}`,
    );
    if (finding.closure_context)
      lines.push("", codeBlock(finding.closure_context));
    if (finding.closed_at)
      lines.push("", `Closed: ${new Date(finding.closed_at).toISOString()}`);
  } else if (disposition?.kind === "corrected") {
    lines.push("", "## Latest correction", "", codeBlock(disposition.reason));
  }
  for (const [title, value] of sections) {
    if (value) lines.push("", `## ${title}`, "", value);
  }
  if (finding.evidence_refs?.length) {
    lines.push(
      "",
      "## Evidence references",
      "",
      codeBlock(finding.evidence_refs.join("\n")),
    );
  }
  if (finding.evidence_verification?.warning) {
    lines.push(
      "",
      "## Evidence verification incomplete",
      "",
      finding.evidence_verification.warning,
      "",
      codeBlock(finding.evidence_verification.unavailable_refs.join("\n")),
    );
  }
  for (const location of finding.code_locations ?? []) {
    lines.push(
      "",
      "## Code location",
      "",
      `${location.file}:${location.start_line}-${location.end_line}`,
    );
    if (location.label) lines.push("", location.label);
    if (location.snippet) lines.push("", codeBlock(location.snippet));
    if (location.fix_before && location.fix_after) {
      lines.push(
        "",
        "### Before",
        "",
        codeBlock(location.fix_before),
        "",
        "### After",
        "",
        codeBlock(location.fix_after),
      );
    }
  }
  if (finding.correction_history?.length) {
    lines.push(
      "",
      "## Correction history",
      "",
      `Showing the latest ${finding.correction_history.length} of ${finding.correction_count ?? finding.correction_history.length} recorded corrections. Earlier report content is not retained here.`,
    );
    for (const revision of finding.correction_history) {
      lines.push(
        "",
        `### ${new Date(revision.updated_at).toISOString()}`,
        "",
        codeBlock(revision.reason),
        "",
        `Changed fields: ${revision.changed_fields.join(", ")}`,
        `Severity: ${revision.previous_severity} (${revision.previous_cvss_score}) -> ${revision.severity} (${revision.cvss_score})`,
        `Confidence: ${revision.previous_confidence ?? "Not recorded"} -> ${revision.confidence ?? "Not recorded"}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
