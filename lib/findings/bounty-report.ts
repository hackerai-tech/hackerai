import {
  calculateCvss31,
  type Cvss31Breakdown,
  type FindingSeverity,
} from "./cvss31";
import {
  calculateCvss40,
  CVSS40_METRIC_ABBREVIATIONS,
  findCvss40BasisIssues,
  type Cvss40Basis,
  type Cvss40Breakdown,
  type Cvss40Metric,
} from "./cvss40";
import {
  collectCredentialValues,
  findSecrets,
  redactSecrets,
  type SecretConfidence,
  type SecretKind,
  type SecretMatch,
} from "./secrets";

/** A header as sent, in order. Repeated names are allowed. */
export type BountyHeader = readonly [name: string, value: string];

export type BountyRequest = {
  method: string;
  url: string;
  headers: readonly BountyHeader[];
  body?: string;
};

export type BountyResponse = {
  status: number;
  reason?: string;
  headers: readonly BountyHeader[];
  body?: string;
};

export type BountyStepKind = "setup" | "exploit" | "verify" | "control";

/**
 * One action. `captured` means a saved capture file backs the request;
 * `reconstructed` means it was rebuilt from the finding's evidence and the
 * reader should check it before submitting.
 */
export type BountyStep = {
  kind: BountyStepKind;
  action: string;
  actor?: string;
  request?: BountyRequest;
  response?: BountyResponse;
  provenance: "captured" | "reconstructed";
};

export type BountyAccount = {
  name: string;
  role: "attacker" | "victim" | "other";
  /** Placeholder shown instead of the session, e.g. `<USER_A_SESSION>`. */
  session?: string;
};

/** Steps are numbered from 1 in order; CVSS basis entries cite those numbers. */
export type BountyReport = {
  title: string;
  asset: string;
  cwe?: { id: number; name: string };
  cve?: string;
  cvss31?: Cvss31Breakdown;
  cvss40: { metrics: Cvss40Breakdown; basis: Partial<Cvss40Basis> };
  impact: string;
  accounts: readonly BountyAccount[];
  steps: readonly BountyStep[];
};

export class BountyReportError extends Error {}

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const assertRequest = (request: BountyRequest): URL => {
  if (!TOKEN.test(request.method)) {
    throw new BountyReportError(`Invalid HTTP method "${request.method}".`);
  }
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    throw new BountyReportError(`Invalid request URL "${request.url}".`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BountyReportError("Request URLs must use http or https.");
  }
  if (/[\s\x00-\x1f\x7f]/.test(request.url)) {
    throw new BountyReportError(
      "Request URLs must be percent-encoded, without spaces or control characters.",
    );
  }
  for (const [name, value] of request.headers) {
    if (!TOKEN.test(name) || /[\r\n]/.test(value)) {
      throw new BountyReportError(`Invalid header "${name}".`);
    }
  }
  return url;
};

const isHost = ([name]: BountyHeader) => name.toLowerCase() === "host";

/**
 * The path and query exactly as written. URL parsing would resolve "../"
 * segments, which is the payload in a path traversal finding; curl's
 * --path-as-is keeps them too.
 */
const requestTarget = (url: string) =>
  url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").replace(/#.*$/, "") || "/";

/**
 * The request as it goes on the wire, ready to paste into Burp Repeater.
 * Host comes from the URL; a Host header in `headers` is ignored.
 */
export const renderRawHttpRequest = (request: BountyRequest): string => {
  const url = assertRequest(request);
  const target = requestTarget(request.url);
  const lines = [
    `${request.method} ${target.startsWith("/") ? target : `/${target}`} HTTP/1.1`,
    `Host: ${url.host}`,
    ...request.headers
      .filter((header) => !isHost(header))
      .map(([name, value]) => `${name}: ${value}`),
  ];
  // The blank line ends the headers; Burp waits for it.
  return `${lines.join("\n")}\n\n${request.body ?? ""}`;
};

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * A POSIX shell curl command that sends the same request as
 * `renderRawHttpRequest`. curl adds User-Agent, Accept and Content-Length
 * unless given; its default form Content-Type is suppressed so a body is sent
 * exactly as recorded.
 */
export const renderCurlCommand = (request: BountyRequest): string => {
  assertRequest(request);
  const headers = request.headers.filter((header) => !isHost(header));
  const args: string[] = [
    "curl -i -s -g --path-as-is",
    request.method === "HEAD" ? "--head" : `-X ${shellQuote(request.method)}`,
    shellQuote(request.url),
    ...headers.map(([name, value]) =>
      // "Name:" would remove the header; "Name;" sends it empty.
      value === ""
        ? `-H ${shellQuote(`${name};`)}`
        : `-H ${shellQuote(`${name}: ${value}`)}`,
    ),
  ];
  if (request.body !== undefined) {
    if (!headers.some(([name]) => name.toLowerCase() === "content-type")) {
      args.push(`-H ${shellQuote("Content-Type:")}`);
    }
    args.push(`--data-raw ${shellQuote(request.body)}`);
  }
  return args.join(" \\\n  ");
};

export const MAX_RESPONSE_BODY_CHARS = 2_000;

export const renderRawHttpResponse = (
  response: BountyResponse,
  body = response.body,
): string => {
  const status = `HTTP/1.1 ${response.status}${response.reason ? ` ${response.reason}` : ""}`;
  const head = [
    status,
    ...response.headers.map(([name, value]) => `${name}: ${value}`),
  ].join("\n");
  return body === undefined || body === "" ? head : `${head}\n\n${body}`;
};

/**
 * Trim a long body, never cutting through a secret: a partial token would
 * escape detection and still leak most of its value.
 */
const trimBody = (body: string, knownValues: readonly string[]): string => {
  if (body.length <= MAX_RESPONSE_BODY_CHARS) return body;
  let cut = MAX_RESPONSE_BODY_CHARS;
  for (const match of findSecrets(body, knownValues)) {
    if (match.start < cut && cut < match.end) cut = match.start;
  }
  return `${body.slice(0, cut)}\n[... ${body.length - cut} more characters trimmed]`;
};

const fence = (language: string, body: string) => {
  const longestRun = Math.max(
    0,
    ...[...body.matchAll(/`+/g)].map((run) => run[0].length),
  );
  const marker = "`".repeat(Math.max(3, longestRun + 1));
  // The closing fence supplies the final line break.
  const content = body.endsWith("\n") ? body.slice(0, -1) : body;
  return `${marker}${language}\n${content}\n${marker}`;
};

// Escape backslashes first: otherwise "\|" in a value becomes "\\|", where
// the pipe is no longer escaped and splits the table cell.
const cell = (value: string) =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\s*\r?\n\s*/g, " ");
const oneLine = (value: string) => value.replace(/\s*\r?\n\s*/g, " ").trim();
const severityLabel = (severity: FindingSeverity) =>
  severity === "info"
    ? "None"
    : severity.charAt(0).toUpperCase() + severity.slice(1);

const CVSS40_METRIC_NAMES: Record<Cvss40Metric, string> = {
  attack_vector: "Attack vector",
  attack_complexity: "Attack complexity",
  attack_requirements: "Attack requirements",
  privileges_required: "Privileges required",
  user_interaction: "User interaction",
  vulnerable_confidentiality: "Confidentiality, vulnerable system",
  vulnerable_integrity: "Integrity, vulnerable system",
  vulnerable_availability: "Availability, vulnerable system",
  subsequent_confidentiality: "Confidentiality, subsequent systems",
  subsequent_integrity: "Integrity, subsequent systems",
  subsequent_availability: "Availability, subsequent systems",
};

const IMPACT_VALUE_NAMES = { H: "High", L: "Low", N: "None" } as const;
const CVSS40_VALUE_NAMES: Record<Cvss40Metric, Record<string, string>> = {
  attack_vector: { N: "Network", A: "Adjacent", L: "Local", P: "Physical" },
  attack_complexity: { L: "Low", H: "High" },
  attack_requirements: { N: "None", P: "Present" },
  privileges_required: { N: "None", L: "Low", H: "High" },
  user_interaction: { N: "None", P: "Passive", A: "Active" },
  vulnerable_confidentiality: IMPACT_VALUE_NAMES,
  vulnerable_integrity: IMPACT_VALUE_NAMES,
  vulnerable_availability: IMPACT_VALUE_NAMES,
  subsequent_confidentiality: IMPACT_VALUE_NAMES,
  subsequent_integrity: IMPACT_VALUE_NAMES,
  subsequent_availability: IMPACT_VALUE_NAMES,
};

const ROLE_LABELS: Record<BountyAccount["role"], string> = {
  attacker: "Attacker",
  victim: "Owns the data",
  other: "Other",
};

const KIND_LABELS: Record<BountyStepKind, string> = {
  setup: " (setup)",
  exploit: "",
  verify: " (verify)",
  control: " (negative control)",
};

const listSteps = (steps: readonly number[]) =>
  steps.length === 1
    ? `step ${steps[0]}`
    : `steps ${steps.slice(0, -1).join(", ")} and ${steps[steps.length - 1]}`;

const formatBasis = (basis: Partial<Cvss40Basis>[Cvss40Metric]): string => {
  if (!basis) return "Not stated";
  if (basis.kind === "assumption") return `Assumption: ${basis.note}`;
  const cited = `Evidence: ${listSteps(basis.steps)}`;
  return basis.note ? `${cited} (${basis.note})` : cited;
};

/** A part of the report, located for the checklist. */
type Section = { step?: number; text: string };

const draftSummary = (report: BountyReport): string => {
  const cvss40 = calculateCvss40(report.cvss40.metrics);
  const rows: Array<[string, string]> = [
    ["Asset", `${report.asset} (scope not checked)`],
  ];
  if (report.cwe) {
    rows.push(["Weakness", `CWE-${report.cwe.id}: ${report.cwe.name}`]);
  }
  if (report.cve) rows.push(["CVE", report.cve]);
  rows.push([
    "CVSS 4.0",
    `${cvss40.score.toFixed(1)} ${severityLabel(cvss40.severity)} \`${cvss40.vector}\``,
  ]);
  if (report.cvss31) {
    const cvss31 = calculateCvss31(report.cvss31);
    rows.push([
      "CVSS 3.1",
      `${cvss31.score.toFixed(1)} ${severityLabel(cvss31.severity)} \`${cvss31.vector}\``,
    ]);
  }

  const parts = [
    `# ${oneLine(report.title)}`,
    [
      "| Field | Value |",
      "| --- | --- |",
      ...rows.map(([name, value]) => `| ${name} | ${cell(value)} |`),
    ].join("\n"),
    `**Impact:** ${oneLine(report.impact)}`,
  ];
  if (report.accounts.length > 0) {
    parts.push(
      [
        "## Test accounts",
        "",
        "| Account | Role | Session |",
        "| --- | --- | --- |",
        ...report.accounts.map(
          (account) =>
            `| ${cell(account.name)} | ${ROLE_LABELS[account.role]} | ${account.session ? `\`${cell(account.session)}\`` : "Not recorded"} |`,
        ),
      ].join("\n"),
    );
  }
  parts.push("## Steps to reproduce");
  return parts.join("\n\n");
};

const draftStep = (
  step: BountyStep,
  number: number,
  knownValues: readonly string[],
): string => {
  const parts = [
    `### Step ${number}${KIND_LABELS[step.kind]}: ${oneLine(step.action)}`,
  ];
  const notes: string[] = [];
  if (step.actor) notes.push(`As ${oneLine(step.actor)}.`);
  if (step.request) {
    notes.push(
      step.provenance === "captured"
        ? "A capture file was saved for this request."
        : "Reconstructed from the finding's evidence, not captured: check it before submitting.",
    );
  }
  if (notes.length > 0) parts.push(notes.join(" "));
  if (step.request) {
    parts.push(
      "**Request**",
      fence("http", renderRawHttpRequest(step.request)),
      fence("bash", renderCurlCommand(step.request)),
    );
  }
  if (step.response) {
    const body =
      step.response.body === undefined
        ? undefined
        : trimBody(step.response.body, knownValues);
    parts.push(
      "**Response**",
      fence("http", renderRawHttpResponse(step.response, body)),
    );
  }
  return parts.join("\n\n");
};

const draftBasis = (report: BountyReport): string =>
  [
    "## CVSS 4.0 basis",
    "",
    "| Metric | Value | Basis |",
    "| --- | --- | --- |",
    ...(Object.keys(CVSS40_METRIC_ABBREVIATIONS) as Cvss40Metric[]).map(
      (metric) =>
        `| ${CVSS40_METRIC_NAMES[metric]} (${CVSS40_METRIC_ABBREVIATIONS[metric]}) | ${CVSS40_VALUE_NAMES[metric][report.cvss40.metrics[metric]]} | ${cell(formatBasis(report.cvss40.basis[metric]))} |`,
    ),
  ].join("\n");

/** Raw text of every part that can hold a credential, before trimming. */
const rawTexts = (report: BountyReport): string[] => [
  report.title,
  report.impact,
  ...report.steps.flatMap((step) => [
    step.action,
    ...(step.request
      ? [renderRawHttpRequest(step.request), renderCurlCommand(step.request)]
      : []),
    ...(step.response ? [renderRawHttpResponse(step.response)] : []),
  ]),
];

export type BountySecret = {
  /** Stable for the same report; used to record a Redact or Keep choice. */
  id: string;
  kind: SecretKind;
  confidence: SecretConfidence;
  /** Step numbers where it appears; 0 is the summary or the CVSS basis. */
  steps: number[];
};

/**
 * A choice for a low-confidence hit. High-confidence secrets are always
 * redacted, whatever is recorded here.
 */
export type BountySecretDecisions = Readonly<Record<string, "redact" | "keep">>;

const analyze = (report: BountyReport) => {
  const knownValues = [
    ...new Set(rawTexts(report).flatMap(collectCredentialValues)),
  ];
  const sections: Section[] = [
    { text: draftSummary(report) },
    ...report.steps.map((step, index) => ({
      step: index + 1,
      text: draftStep(step, index + 1, knownValues),
    })),
    { text: draftBasis(report) },
  ];

  // One id per distinct value, numbered per kind in order of appearance, so
  // the same token reads as the same placeholder everywhere.
  const secrets = new Map<string, BountySecret>();
  const perKind = new Map<SecretKind, number>();
  const scanned = sections.map((section) => {
    const matches = findSecrets(section.text, knownValues).map((match) => {
      let secret = secrets.get(match.value);
      if (!secret) {
        const number = (perKind.get(match.kind) ?? 0) + 1;
        perKind.set(match.kind, number);
        secret = {
          id: `${match.kind}-${number}`,
          kind: match.kind,
          confidence: match.confidence,
          steps: [],
        };
        secrets.set(match.value, secret);
      } else if (match.confidence === "high") {
        secret.confidence = "high";
      }
      const location = section.step ?? 0;
      if (!secret.steps.includes(location)) secret.steps.push(location);
      return { match, secret };
    });
    return { section, matches };
  });
  return { scanned, secrets: [...secrets.values()] };
};

const placeholderFor = (secret: BountySecret) =>
  `<REDACTED_${secret.id.toUpperCase().replace(/-/g, "_")}>`;

export const findBountyReportSecrets = (report: BountyReport): BountySecret[] =>
  analyze(report).secrets;

/**
 * The report as Markdown. Every secret is replaced by a placeholder, except
 * low-confidence hits the user chose to keep.
 */
export const renderBountyReportMarkdown = (
  report: BountyReport,
  decisions: BountySecretDecisions = {},
): string => {
  const { scanned } = analyze(report);
  const sections = scanned.map(({ section, matches }) => {
    const redacted = matches.filter(
      ({ secret }) =>
        secret.confidence === "high" || decisions[secret.id] !== "keep",
    );
    const bySpan = new Map<SecretMatch, BountySecret>(
      redacted.map(({ match, secret }) => [match, secret]),
    );
    return redactSecrets(section.text, [...bySpan.keys()], (match) =>
      placeholderFor(bySpan.get(match)!),
    );
  });
  return `${sections.join("\n\n")}\n`;
};

export type BountyCheckId = "scope" | "steps" | "control" | "secrets" | "cvss";

/** `block` disables Copy and Download until resolved. */
export type BountyCheck = {
  id: BountyCheckId;
  status: "pass" | "warn" | "block";
  message: string;
};

const CVSS31_TO_40: Array<[keyof Cvss31Breakdown, Cvss40Metric, string]> = [
  ["attack_vector", "attack_vector", "AV"],
  ["attack_complexity", "attack_complexity", "AC"],
  ["privileges_required", "privileges_required", "PR"],
  ["user_interaction", "user_interaction", "UI"],
  ["confidentiality", "vulnerable_confidentiality", "C/VC"],
  ["integrity", "vulnerable_integrity", "I/VI"],
  ["availability", "vulnerable_availability", "A/VA"],
];

/**
 * Shared metrics on which the two versions disagree. 3.1's Required user
 * interaction maps to 4.0's Passive or Active; the rest compare directly.
 * This is a warning, not an error: the versions do not map one to one.
 */
const cvssDisagreements = (report: BountyReport): string[] => {
  if (!report.cvss31) return [];
  const v31 = report.cvss31;
  const v40 = report.cvss40.metrics;
  return CVSS31_TO_40.filter(([metric31, metric40]) => {
    const a = v31[metric31];
    const b = v40[metric40];
    return metric31 === "user_interaction"
      ? (a === "N") !== (b === "N")
      : a !== b;
  }).map(([, , label]) => label);
};

const stepList = (steps: readonly number[]) =>
  listSteps(steps).replace(/^s/, "S");

const locationList = (steps: readonly number[]) => {
  const numbered = steps.filter((step) => step > 0);
  const parts = numbered.length > 0 ? [listSteps(numbered)] : [];
  if (steps.includes(0)) parts.unshift("the summary");
  return parts.join(" and ");
};

/** The "Before you submit" checklist. */
export const checkBountyReport = (
  report: BountyReport,
  decisions: BountySecretDecisions = {},
): BountyCheck[] => {
  const checks: BountyCheck[] = [
    {
      id: "scope",
      status: "warn",
      message:
        "Scope not checked: confirm the asset is in the program's scope before submitting.",
    },
  ];

  const withRequests = report.steps
    .map((step, index) => ({ step, number: index + 1 }))
    .filter(({ step }) => step.request);
  const reconstructed = withRequests
    .filter(({ step }) => step.provenance === "reconstructed")
    .map(({ number }) => number);
  checks.push(
    withRequests.length === 0
      ? {
          id: "steps",
          status: "warn",
          message: "No step shows a request a triager can replay.",
        }
      : reconstructed.length > 0
        ? {
            id: "steps",
            status: "warn",
            message: `${stepList(reconstructed)} ${reconstructed.length === 1 ? "is" : "are"} reconstructed, not captured: check ${reconstructed.length === 1 ? "it" : "them"} against the target.`,
          }
        : {
            id: "steps",
            status: "pass",
            message: "A capture file backs every request.",
          },
  );

  const controls = report.steps
    .map((step, index) => ({ step, number: index + 1 }))
    .filter(({ step }) => step.kind === "control")
    .map(({ number }) => number);
  checks.push(
    controls.length > 0
      ? {
          id: "control",
          status: "pass",
          message: `Negative control in ${listSteps(controls)}.`,
        }
      : {
          id: "control",
          status: "warn",
          message:
            "No control step: show that the request fails for an account that should not have access.",
        },
  );

  const secrets = findBountyReportSecrets(report);
  const undecided = secrets.filter(
    (secret) => secret.confidence === "low" && !decisions[secret.id],
  );
  const redacted = secrets.filter(
    (secret) => secret.confidence === "high" || decisions[secret.id] !== "keep",
  );
  checks.push(
    undecided.length > 0
      ? {
          id: "secrets",
          status: "block",
          message: `Possible ${undecided.length === 1 ? "secret" : "secrets"} in ${locationList([...new Set(undecided.flatMap((secret) => secret.steps))].sort((a, b) => a - b))}: choose Redact or Keep.`,
        }
      : {
          id: "secrets",
          status: "pass",
          message:
            redacted.length === 0
              ? "No secrets found."
              : `${redacted.length} ${redacted.length === 1 ? "secret" : "secrets"} redacted.`,
        },
  );

  const issues = findCvss40BasisIssues(
    report.cvss40.metrics,
    report.cvss40.basis,
    report.steps.length,
  );
  const disagreements = cvssDisagreements(report);
  checks.push(
    issues.length > 0
      ? {
          id: "cvss",
          status: "warn",
          message: issues.map((issue) => issue.message).join(" "),
        }
      : disagreements.length > 0
        ? {
            id: "cvss",
            status: "warn",
            message: `CVSS 3.1 and 4.0 disagree on ${disagreements.join(", ")}.`,
          }
        : {
            id: "cvss",
            status: "pass",
            message:
              "Every CVSS 4.0 metric cites a step or is marked as an assumption.",
          },
  );
  return checks;
};

export const canExportBountyReport = (checks: readonly BountyCheck[]) =>
  checks.every((check) => check.status !== "block");
