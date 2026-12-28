import {
  isToolInputValidationError,
  SAFE_TOOL_INPUT_ERROR_TEXT,
} from "../chat/tool-error-display";
import { RETEST_REMINDER_PART_TYPE } from "../schedules/retest-reminder";

type SharedFindingPart = {
  type: "data-shared-finding";
  data: {
    title: string;
    target: string;
    severity: "critical" | "high" | "medium" | "low" | "info";
    cvss_score: number;
  };
};

const VALID_SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);
// Retest, hunt and bug bounty report parts carry private targets,
// observations, requests and evidence paths; schedule parts carry the owner's private schedule names.
const PRIVATE_FINDING_FOLLOWUP_TOOLS = new Set([
  "get_finding_retests",
  "start_finding_retest",
  "complete_finding_retest",
  "get_http_retest_recipe",
  "save_http_retest_recipe",
  "get_finding_hunts",
  "start_finding_hunt",
  "record_finding_hunt_candidate",
  "complete_finding_hunt",
  "compose_bounty_report",
  "check_finding_independently",
  "manage_schedules",
]);

const sanitizeFindingToolPart = (part: any): SharedFindingPart | null => {
  const output = part?.output?.result ?? part?.output;
  if (output?.success !== true) return null;

  const title = output.title;
  const target = output.target;
  const severity = output.severity;
  const cvssScore = output.cvss_score;

  if (
    typeof title !== "string" ||
    title.trim().length === 0 ||
    typeof target !== "string" ||
    target.trim().length === 0 ||
    typeof severity !== "string" ||
    !VALID_SEVERITIES.has(severity) ||
    typeof cvssScore !== "number" ||
    !Number.isFinite(cvssScore) ||
    cvssScore < 0 ||
    cvssScore > 10
  ) {
    return null;
  }

  return {
    type: "data-shared-finding",
    data: {
      title: title.slice(0, 200),
      target: target.slice(0, 1_000),
      severity: severity as SharedFindingPart["data"]["severity"],
      cvss_score: cvssScore,
    },
  };
};

// A Findings link names a private finding by ID in its query, for example in
// retest reminders posted before their note stopped linking the finding, or
// in scheduled reports.
const MARKDOWN_LINK =
  /\[((?:\\[\s\S]|[^\\\]])*)\]\(\s*<?([^()\s<>]*\/findings\?[^()\s<>]*)>?\s*\)/gi;
const FINDINGS_URL_QUERY = /(\/findings)\?[^\s()<>[\]"'`]*/gi;
const namesFinding = (query: string) => /(?:^|[?&;])finding=/i.test(query);

/**
 * Shared text keeps a Findings link's label and drops the finding ID: a
 * Markdown link becomes its label and any other Findings URL loses its query.
 */
export const sanitizeFindingLinksForShare = (text: string): string =>
  text
    .replace(MARKDOWN_LINK, (link, label: string, href: string) =>
      namesFinding(href.slice(href.indexOf("?"))) ? label : link,
    )
    .replace(FINDINGS_URL_QUERY, (url, path: string) =>
      namesFinding(url.slice(path.length)) ? path : url,
    );

export const sanitizeFindingPartsForShare = (parts: any[]): any[] =>
  parts.flatMap((part) => {
    // A prepared retest request is the owner's private follow-up.
    if (part?.type === RETEST_REMINDER_PART_TYPE) return [];
    // Old list_agents results embedded private child checkpoints in the
    // ledger. Public snapshots and forks need only the agent status summary.
    if (
      part?.type === "tool-list_agents" ||
      (part?.type === "dynamic-tool" && part.toolName === "list_agents")
    ) {
      const result = part.output?.result ?? part.output;
      if (!Array.isArray(result?.agents)) return [];
      const summary = {
        success: result.success === true,
        agents: result.agents.map((agent: { status?: unknown } | null) =>
          typeof agent?.status === "string" ? { status: agent.status } : {},
        ),
      };
      return [
        {
          ...part,
          output: part.output?.result ? { result: summary } : summary,
        },
      ];
    }
    if (
      (part?.type === "text" || part?.type === "reasoning") &&
      typeof part.text === "string"
    )
      return [{ ...part, text: sanitizeFindingLinksForShare(part.text) }];
    if (
      (part?.type === "dynamic-tool" &&
        PRIVATE_FINDING_FOLLOWUP_TOOLS.has(part?.toolName)) ||
      (typeof part?.type === "string" &&
        PRIVATE_FINDING_FOLLOWUP_TOOLS.has(part.type.replace(/^tool-/, "")))
    )
      return [];
    if (
      part?.type === "dynamic-tool" &&
      [
        "create_vulnerability_report",
        "list_reports",
        "get_report",
        "update_vulnerability_report",
      ].includes(part?.toolName)
    ) {
      return [];
    }
    if (part?.type === "tool-list_reports" || part?.type === "tool-get_report")
      return [];
    if (
      part?.type !== "tool-create_vulnerability_report" &&
      part?.type !== "tool-update_vulnerability_report"
    ) {
      if (
        part?.state === "output-error" &&
        isToolInputValidationError(part?.errorText)
      ) {
        return [{ ...part, errorText: SAFE_TOOL_INPUT_ERROR_TEXT }];
      }
      return [part];
    }
    const safePart = sanitizeFindingToolPart(part);
    return safePart ? [safePart] : [];
  });
