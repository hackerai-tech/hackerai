import {
  calculateCvss31,
  CVSS31_METRIC_VALUES,
  type Cvss31Breakdown,
  type FindingSeverity,
} from "./cvss31";
import {
  calculateCvss40,
  CVSS40_METRIC_ABBREVIATIONS,
  CVSS40_METRIC_VALUES,
  findCvss40BasisIssues,
  type Cvss40Basis,
  type Cvss40Breakdown,
  type Cvss40Metric,
} from "./cvss40";
import { codeBlock, longestBacktickRun } from "./markdown";
import {
  collectCredentialValues,
  createValueMatcher,
  findSecrets,
  MAX_KNOWN_VALUE_TOTAL_CHARS,
  SecretScanLimitError,
  type SecretConfidence,
  type SecretKind,
  type SecretMatch,
  type ValueMatcher,
} from "./secrets";

/** A header as sent, in order. Repeated names are allowed. */
export type BountyHeader = readonly [name: string, value: string];

export type BountyRequest = {
  method: string;
  url: string;
  headers: readonly BountyHeader[];
  body?: string;
};

/** HTTP/2 and later have no text form a raw request block can show. */
export type BountyHttpVersion = "HTTP/1.0" | "HTTP/1.1";

export type BountyResponse = {
  /** The version on the captured status line. Absent means HTTP/1.1. */
  http_version?: BountyHttpVersion;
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

/**
 * Messages never quote the URL, a header or a body: they can hold the very
 * secrets the report redacts.
 */
export class BountyReportError extends Error {}

/**
 * In UTF-8 bytes, as curl receives it. Linux limits one argument to 128 KiB;
 * the rest is headroom. The body is one --data-raw argument and each header
 * one -H argument.
 */
export const MAX_CURL_ARGUMENT_BYTES = 100 * 1024;
export const MAX_REQUEST_BODY_BYTES = MAX_CURL_ARGUMENT_BYTES;
/**
 * The URL and every header together, in UTF-8 bytes, so the whole curl
 * command stays far below the limit on all arguments at once.
 */
export const MAX_REQUEST_HEAD_BYTES = 64 * 1024;
export const MAX_RESPONSE_BODY_CHARS = 2_000;
/**
 * A response body is shown up to MAX_RESPONSE_BODY_CHARS, but its credential
 * values are collected from all of it, so a value echoed elsewhere is still
 * found. Longer bodies are refused.
 */
const MAX_RESPONSE_BODY_SCAN_CHARS = 1024 * 1024;
/** Longest secret a scan must see whole: the private key bound. */
const SECRET_SPAN_CHARS = 32_768;
const MAX_KNOWN_VALUES = 2_000;
const MAX_KNOWN_VALUE_CHARS = 16_384;

const fail = (where: string | undefined, message: string): never => {
  throw new BountyReportError(where ? `${where}: ${message}` : message);
};

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// Field values may hold HTAB; every other control would end or corrupt the
// header line.
const FIELD_VALUE_CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/;

const assertHeaders = (
  headers: readonly BountyHeader[],
  where: string | undefined,
) => {
  if (!Array.isArray(headers)) fail(where, "headers must be a list.");
  headers.forEach((header, index) => {
    const [name, value] = Array.isArray(header) ? header : [];
    if (typeof name !== "string" || !TOKEN.test(name)) {
      fail(where, `header ${index + 1} has an invalid name.`);
    }
    if (typeof value !== "string" || FIELD_VALUE_CONTROL.test(value)) {
      fail(
        where,
        `header ${index + 1} has a line break or control character in its value.`,
      );
    }
  });
};

const assertRequest = (request: BountyRequest, where?: string) => {
  if (typeof request.method !== "string" || !TOKEN.test(request.method)) {
    fail(where, "the HTTP method is not a valid token.");
  }
  if (typeof request.url !== "string") fail(where, "the URL is missing.");
  // URL parsers read "\" as "/" but curl sends it as written, so the two
  // renderings would disagree.
  if (/[\s\x00-\x1f\x7f\\]/.test(request.url)) {
    fail(
      where,
      "the request URL must be percent-encoded, without spaces, backslashes or control characters.",
    );
  }
  let url: URL | undefined;
  try {
    url = new URL(request.url);
  } catch {
    fail(where, "the request URL is not a valid absolute URL.");
  }
  if (url!.protocol !== "http:" && url!.protocol !== "https:") {
    fail(where, "the request URL must use http or https.");
  }
  // curl sends userinfo as an Authorization header the raw request would not
  // show, so the two renderings would disagree. The parser drops an empty
  // userinfo ("https://:@host"), but curl still sends it, so look for the
  // "@" delimiter in the authority as written.
  const authority = request.url
    .slice(url!.protocol.length)
    .replace(/^\/*/, "")
    .split(/[/?#]/, 1)[0];
  if (url!.username || url!.password || authority.includes("@")) {
    fail(
      where,
      "the request URL has a user name or password; send credentials in an Authorization header instead.",
    );
  }
  assertHeaders(request.headers, where);
  assertRequestSize(request, where);
  let hosts = 0;
  request.headers.forEach(([name, value], index) => {
    // curl reads "Name:" followed only by whitespace as "remove the header".
    if (value !== "" && value.trim() === "") {
      fail(where, `header ${index + 1} has a value of only whitespace.`);
    }
    if (name.toLowerCase() === "host") {
      hosts += 1;
      if (value.trim() === "") fail(where, "the Host header is empty.");
    }
  });
  if (hosts > 1) fail(where, "the request has more than one Host header.");
  if (request.body !== undefined) {
    if (typeof request.body !== "string") {
      fail(where, "the request body must be text.");
    }
    if (request.method === "HEAD") {
      fail(where, "a HEAD request cannot have a body.");
    }
    // A command-line argument ends at NUL, so curl could not send it.
    if (request.body.includes("\0")) {
      fail(where, "the request body has a NUL character.");
    }
  }
};

/**
 * The size caps: each curl argument (header or body) and the URL plus
 * headers. Checked on the request as given and again on every request a
 * report renders, since a placeholder or a restored value changes its size.
 */
const UTF8_ENCODER = new TextEncoder();

const assertRequestSize = (request: BountyRequest, where?: string) => {
  let headBytes = UTF8_ENCODER.encode(request.url).length;
  request.headers.forEach(([name, value], index) => {
    // As curl receives the -H argument: "Name: value", or "Name;" when empty.
    const bytes = UTF8_ENCODER.encode(`${name}: ${value}`).length;
    if (bytes > MAX_CURL_ARGUMENT_BYTES) {
      fail(
        where,
        `header ${index + 1} is longer than ${MAX_CURL_ARGUMENT_BYTES / 1024} KiB; shorten it before exporting.`,
      );
    }
    headBytes += bytes;
  });
  if (headBytes > MAX_REQUEST_HEAD_BYTES) {
    fail(
      where,
      `the URL and headers are longer than ${MAX_REQUEST_HEAD_BYTES / 1024} KiB together; shorten them before exporting.`,
    );
  }
  // Every character takes at least one byte, so the length check first
  // bounds the encoding.
  if (
    typeof request.body === "string" &&
    (request.body.length > MAX_REQUEST_BODY_BYTES ||
      UTF8_ENCODER.encode(request.body).length > MAX_REQUEST_BODY_BYTES)
  ) {
    fail(
      where,
      `the request body is longer than ${MAX_REQUEST_BODY_BYTES / 1024} KiB; shorten it before exporting.`,
    );
  }
};

const assertResponse = (response: BountyResponse, where?: string) => {
  if (
    response.http_version !== undefined &&
    response.http_version !== "HTTP/1.0" &&
    response.http_version !== "HTTP/1.1"
  ) {
    fail(where, HTTP_VERSION_MESSAGE);
  }
  if (
    !Number.isInteger(response.status) ||
    response.status < 100 ||
    response.status > 599
  ) {
    fail(where, "the response status must be an integer from 100 to 599.");
  }
  if (
    response.reason !== undefined &&
    (typeof response.reason !== "string" ||
      FIELD_VALUE_CONTROL.test(response.reason))
  ) {
    fail(where, "the response reason has a line break or control character.");
  }
  assertHeaders(response.headers, where);
  if (response.body !== undefined && typeof response.body !== "string") {
    fail(where, "the response body must be text.");
  }
  if (
    response.body !== undefined &&
    response.body.length > MAX_RESPONSE_BODY_SCAN_CHARS
  ) {
    fail(
      where,
      `the response body is longer than ${MAX_RESPONSE_BODY_SCAN_CHARS / 1024} KiB; shorten it before exporting.`,
    );
  }
};

export const HTTP_VERSION_MESSAGE =
  "the response must be HTTP/1.0 or HTTP/1.1. The raw request block needs an HTTP/1.1 capture; capture the exchange again over HTTP/1.1, for example with curl --http1.1.";

const isHost = ([name]: BountyHeader) => name.toLowerCase() === "host";

/**
 * The path and query exactly as written. URL parsing would resolve "../"
 * segments, which is the payload in a path traversal finding; curl's
 * --path-as-is keeps them too.
 */
const requestTarget = (url: string) => {
  const target =
    url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").replace(/#.*$/, "") ||
    "/";
  return target.startsWith("/") ? target : `/${target}`;
};

/**
 * The URL's host and port as a client sends them. A redacted URL can carry a
 * placeholder the parser rejects; then the authority is taken as written.
 */
const urlHost = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    const authority = url
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .split(/[/?#]/, 1)[0];
    return authority.slice(authority.lastIndexOf("@") + 1);
  }
};

const rawHttpRequest = (request: BountyRequest): string => {
  const host = request.headers.find(isHost)?.[1] ?? urlHost(request.url);
  const lines = [
    `${request.method} ${requestTarget(request.url)} HTTP/1.1`,
    `Host: ${host}`,
    ...request.headers
      .filter((header) => !isHost(header))
      .map(([name, value]) => `${name}: ${value}`),
  ];
  // The blank line ends the headers; Burp waits for it.
  return `${lines.join("\n")}\n\n${request.body ?? ""}`;
};

/**
 * The request as it goes on the wire, ready to paste into Burp Repeater.
 * Host comes from a Host header when there is one, otherwise from the URL.
 */
export const renderRawHttpRequest = (request: BountyRequest): string => {
  assertRequest(request);
  return rawHttpRequest(request);
};

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

const hasHeader = (request: BountyRequest, name: string) =>
  request.headers.some(([other]) => other.toLowerCase() === name);

const curlCommand = (request: BountyRequest): string => {
  const args: string[] = [
    "curl -i -s -g --path-as-is",
    request.method === "HEAD" ? "--head" : `-X ${shellQuote(request.method)}`,
    shellQuote(request.url),
    ...request.headers.map(([name, value]) =>
      // "Name:" would remove the header; "Name;" sends it empty.
      value === ""
        ? `-H ${shellQuote(`${name};`)}`
        : `-H ${shellQuote(`${name}: ${value}`)}`,
    ),
  ];
  if (request.body !== undefined) {
    if (!hasHeader(request, "content-type")) {
      args.push(`-H ${shellQuote("Content-Type:")}`);
    }
    if (!hasHeader(request, "expect")) {
      args.push(`-H ${shellQuote("Expect:")}`);
    }
    args.push(`--data-raw ${shellQuote(request.body)}`);
  }
  return args.join(" \\\n  ");
};

/**
 * A POSIX shell curl command that sends the same request as
 * `renderRawHttpRequest`. curl adds User-Agent, Accept and Content-Length
 * unless given; its default form Content-Type and its Expect: 100-continue
 * are suppressed so a body is sent exactly as recorded.
 */
export const renderCurlCommand = (request: BountyRequest): string => {
  assertRequest(request);
  return curlCommand(request);
};

const rawHttpResponse = (response: BountyResponse): string => {
  const status = `${response.http_version ?? "HTTP/1.1"} ${response.status}${response.reason ? ` ${response.reason}` : ""}`;
  const head = [
    status,
    ...response.headers.map(([name, value]) => `${name}: ${value}`),
  ].join("\n");
  return response.body === undefined || response.body === ""
    ? head
    : `${head}\n\n${response.body}`;
};

export const renderRawHttpResponse = (response: BountyResponse): string => {
  assertResponse(response);
  return rawHttpResponse(response);
};

// CommonMark reads \r alone as a line break too. C1 controls include NEL and
// the terminal CSI; NEL and the Unicode line and paragraph separators break
// lines in some renderers.
const LINE_SEPARATORS = String.fromCharCode(0x2028, 0x2029);
const CONTROL = new RegExp(`[\\x00-\\x1f\\x7f-\\x9f${LINE_SEPARATORS}]`, "g");
/** One line of plain text: controls become spaces, runs of space collapse. */
const plain = (value: string) =>
  value
    .replace(CONTROL, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

const isWordChar = (char: string | undefined) =>
  char !== undefined && /[A-Za-z0-9]/.test(char);

const escapeInline = (text: string) =>
  text.replace(/[&<>\\`*_[\]#|~]/g, (char, offset: number) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "_":
        return isWordChar(text[offset - 1]) && isWordChar(text[offset + 1])
          ? "_"
          : "\\_";
      default:
        return `\\${char}`;
    }
  });

/**
 * User text as literal Markdown on one line, safe inside a table cell: no
 * HTML, entity, link, image, emphasis, code or heading syntax survives. An
 * underscore between letters is left alone; it cannot start emphasis.
 */
const inline = (value: string) => escapeInline(plain(value));

/**
 * A well-formed single-backtick span: one backtick on each side, neither part
 * of a longer backtick run. The report view splits prose the same way.
 */
const CODE_SPAN = /(?<!`)`([^`]+)`(?!`)/;

/**
 * Prose as `inline` text, except that each well-formed single-backtick span
 * stays a code span, whose content Markdown shows literally. A span holding a
 * pipe or a backslash would break a table cell, so it stays escaped text, as
 * does any backtick outside a well-formed span.
 */
const prose = (value: string) => {
  const text = plain(value);
  if (!text.includes("`")) return escapeInline(text);
  return text
    .split(CODE_SPAN)
    .map((part, index) => {
      if (index % 2 === 0) return escapeInline(part);
      const span = `\`${part}\``;
      return part.includes("|") || part.includes("\\")
        ? escapeInline(span)
        : span;
    })
    .join("");
};

/**
 * A code span for a table cell: its delimiter is longer than any backtick
 * run inside. A table splits a row at a pipe even inside a code span, and a
 * code span keeps backslashes literal, so a value with a pipe or a backslash
 * falls back to escaped text instead.
 */
const codeSpan = (value: string) => {
  const text = plain(value);
  if (text.includes("|") || text.includes("\\")) return inline(text);
  const ticks = "`".repeat(longestBacktickRun(text) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${ticks}${pad}${text}${pad}${ticks}`;
};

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

const CVSS40_METRICS = Object.keys(
  CVSS40_METRIC_ABBREVIATIONS,
) as Cvss40Metric[];

const isText = (value: unknown): value is string => typeof value === "string";
const isOneOf = (value: unknown, allowed: readonly string[]) =>
  isText(value) && allowed.includes(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Fail closed on values the types promise but runtime data may break, so
 * the Markdown never shows "undefined" or "NaN" and nothing throws a
 * TypeError on a null container.
 */
const validateReport = (report: BountyReport) => {
  if (!isRecord(report)) fail(undefined, "the report must be an object.");
  for (const field of ["title", "asset", "impact"] as const) {
    if (!isText(report[field])) fail(undefined, `the ${field} must be text.`);
  }
  if (
    report.cwe !== undefined &&
    (!isRecord(report.cwe) ||
      !Number.isSafeInteger(report.cwe.id) ||
      report.cwe.id < 1 ||
      !isText(report.cwe.name))
  ) {
    fail(undefined, "the CWE needs a positive whole id and a name.");
  }
  if (report.cve !== undefined && !isText(report.cve)) {
    fail(undefined, "the CVE must be text.");
  }
  if (
    !isRecord(report.cvss40) ||
    !isRecord(report.cvss40.metrics) ||
    !isRecord(report.cvss40.basis)
  ) {
    fail(undefined, "CVSS 4.0 needs its metrics and basis.");
  }
  if (report.cvss31 !== undefined && !isRecord(report.cvss31)) {
    fail(undefined, "CVSS 3.1 must be a set of metrics.");
  }
  if (!Array.isArray(report.accounts)) {
    fail(undefined, "the accounts must be a list.");
  }
  if (!Array.isArray(report.steps))
    fail(undefined, "the steps must be a list.");
  for (const metric of CVSS40_METRICS) {
    if (
      !isOneOf(report.cvss40?.metrics?.[metric], CVSS40_METRIC_VALUES[metric])
    ) {
      fail(
        undefined,
        `CVSS 4.0 ${CVSS40_METRIC_ABBREVIATIONS[metric]} has an invalid value.`,
      );
    }
  }
  if (report.cvss31 !== undefined) {
    for (const [metric, allowed] of Object.entries(CVSS31_METRIC_VALUES)) {
      if (!isOneOf(report.cvss31[metric as keyof Cvss31Breakdown], allowed)) {
        fail(undefined, `CVSS 3.1 ${metric} has an invalid value.`);
      }
    }
  }
  report.accounts.forEach((account, index) => {
    if (
      !isRecord(account) ||
      !isText(account.name) ||
      !isOneOf(account.role, Object.keys(ROLE_LABELS)) ||
      (account.session !== undefined && !isText(account.session))
    ) {
      fail(
        undefined,
        `account ${index + 1} has an invalid name, role or session.`,
      );
    }
  });
  report.steps.forEach((step, index) => {
    const where = `Step ${index + 1}`;
    if (!isRecord(step)) fail(where, "the step must be an object.");
    if (!isOneOf(step.kind, Object.keys(KIND_LABELS))) {
      fail(where, "the step kind is invalid.");
    }
    if (!isOneOf(step.provenance, ["captured", "reconstructed"])) {
      fail(where, "the provenance is invalid.");
    }
    if (
      !isText(step.action) ||
      (step.actor !== undefined && !isText(step.actor))
    ) {
      fail(where, "the action and actor must be text.");
    }
    for (const part of ["request", "response"] as const) {
      if (step[part] !== undefined && !isRecord(step[part])) {
        fail(where, `the ${part} must be an object.`);
      }
    }
    if (step.request) assertRequest(step.request, where);
    if (step.response) assertResponse(step.response, where);
  });
};

const listSteps = (steps: readonly number[]) =>
  steps.length === 1
    ? `step ${steps[0]}`
    : `steps ${steps.slice(0, -1).join(", ")} and ${steps[steps.length - 1]}`;

const formatBasis = (entry: unknown): string => {
  if (!entry || typeof entry !== "object") return "Not stated";
  const { kind, steps, note } = entry as Record<string, unknown>;
  const explained = isText(note) && note.trim() ? prose(note) : "";
  if (kind === "assumption") {
    return explained ? `Assumption: ${explained}` : "Assumption, not explained";
  }
  if (kind === "evidence") {
    const cited = Array.isArray(steps)
      ? [...new Set(steps.filter((step) => Number.isSafeInteger(step)))]
      : [];
    const head =
      cited.length > 0
        ? `Evidence: ${listSteps(cited as number[])}`
        : "Evidence, no step cited";
    return explained ? `${head} (${explained})` : head;
  }
  return "Not stated";
};

const draftSummary = (report: BountyReport): string => {
  const cvss40 = calculateCvss40(report.cvss40.metrics);
  const rows: Array<[string, string]> = [
    ["Asset", `${inline(report.asset)} (scope not checked)`],
  ];
  if (report.cwe) {
    rows.push(["Weakness", `CWE-${report.cwe.id}: ${inline(report.cwe.name)}`]);
  }
  if (report.cve) rows.push(["CVE", inline(report.cve)]);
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
    `# ${prose(report.title)}`,
    [
      "| Field | Value |",
      "| --- | --- |",
      ...rows.map(([name, value]) => `| ${name} | ${value} |`),
    ].join("\n"),
    `**Impact:** ${prose(report.impact)}`,
  ];
  if (report.accounts.length > 0) {
    parts.push(
      [
        "## Test accounts",
        "",
        "| Account | Role | Session |",
        "| --- | --- | --- |",
        ...report.accounts.map((account) => {
          const session =
            account.session === undefined ? "" : plain(account.session);
          return `| ${inline(account.name)} | ${inline(ROLE_LABELS[account.role])} | ${session ? codeSpan(session) : "Not recorded"} |`;
        }),
      ].join("\n"),
    );
  }
  parts.push("## Steps to reproduce");
  return parts.join("\n\n");
};

const isContentLength = ([name]: BountyHeader) =>
  name.toLowerCase() === "content-length";

/**
 * `resized` marks a request whose body redaction changed. The raw request
 * then states the redacted body's length, and curl, which computes the
 * length of what it sends, gets no Content-Length. A request left as
 * recorded keeps its own, even a wrong one, as a smuggling proof needs.
 */
const stepRequest = (
  request: BountyRequest,
  number: number,
  resized: boolean,
) => {
  const raw: BountyRequest = resized
    ? (() => {
        const length = String(UTF8_ENCODER.encode(request.body ?? "").length);
        return {
          ...request,
          headers: request.headers.map((header) =>
            isContentLength(header) ? ([header[0], length] as const) : header,
          ),
        };
      })()
    : request;
  const curl: BountyRequest = resized
    ? {
        ...request,
        headers: request.headers.filter((header) => !isContentLength(header)),
      }
    : request;
  // What is shown, placeholders or restored values included, must still
  // fit the caps the input was checked against.
  assertRequestSize(raw, `Step ${number}`);
  if (curl !== raw) assertRequestSize(curl, `Step ${number}`);
  return { raw: rawHttpRequest(raw), curl: curlCommand(curl) };
};

const draftStep = (
  step: BountyStep,
  number: number,
  resized: boolean,
): string => {
  const parts = [
    `### Step ${number}${KIND_LABELS[step.kind]}: ${prose(step.action)}`,
  ];
  const notes: string[] = [];
  if (step.actor) notes.push(`As ${inline(step.actor)}.`);
  if (step.request) {
    notes.push(
      step.provenance === "captured"
        ? "A capture file was saved for this request."
        : "Reconstructed from the finding's evidence, not captured: check it before submitting.",
    );
  }
  if (notes.length > 0) parts.push(notes.join(" "));
  if (step.request) {
    const { raw, curl } = stepRequest(step.request, number, resized);
    parts.push("**Request**", codeBlock(raw, "http"), codeBlock(curl, "bash"));
  }
  if (step.response) {
    parts.push(
      "**Response**",
      codeBlock(rawHttpResponse(step.response), "http"),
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
    ...CVSS40_METRICS.map(
      (metric) =>
        `| ${CVSS40_METRIC_NAMES[metric]} (${CVSS40_METRIC_ABBREVIATIONS[metric]}) | ${CVSS40_VALUE_NAMES[metric][report.cvss40.metrics[metric]]} | ${formatBasis(report.cvss40.basis[metric])} |`,
    ),
  ].join("\n");

/** Markdown for a report whose fields are already redacted and trimmed. */
const draftMarkdown = (
  report: BountyReport,
  resized: readonly boolean[],
): string =>
  `${[
    draftSummary(report),
    ...report.steps.map((step, index) =>
      draftStep(step, index + 1, resized[index]),
    ),
    draftBasis(report),
  ].join("\n\n")}\n`;

/**
 * Where a raw text field sits: `location` is its step number, or 0 for the
 * summary and the CVSS basis. `header` names the header a value belongs to.
 */
type FieldContext = {
  location: number;
  header?: string;
  session?: boolean;
  requestBody?: boolean;
  responseBody?: boolean;
};

/**
 * Rebuild the report with every free-text field passed through `visit`, in
 * the order the Markdown shows them. This is the one list of raw fields that
 * can hold a credential; detection and redaction both walk it.
 */
const mapReportText = (
  report: BountyReport,
  visit: (text: string, context: FieldContext) => string,
): BountyReport => {
  const text = (value: string, location: number) => visit(value, { location });
  const optional = (value: string | undefined, location: number) =>
    value === undefined ? undefined : text(value, location);
  const headers = (list: readonly BountyHeader[], location: number) =>
    list.map(([name, value]) => {
      const visitedName = text(name, location);
      return [visitedName, visit(value, { location, header: name })] as const;
    });

  const title = text(report.title, 0);
  const asset = text(report.asset, 0);
  const cwe = report.cwe && { ...report.cwe, name: text(report.cwe.name, 0) };
  const cve = optional(report.cve, 0);
  const impact = text(report.impact, 0);
  const accounts = report.accounts.map((account) => {
    const name = text(account.name, 0);
    const session =
      account.session === undefined
        ? undefined
        : visit(account.session, { location: 0, session: true });
    return { ...account, name, session };
  });
  const steps = report.steps.map((step, index) => {
    const location = index + 1;
    const action = text(step.action, location);
    const actor = optional(step.actor, location);
    let request: BountyRequest | undefined;
    if (step.request) {
      const method = text(step.request.method, location);
      const url = text(step.request.url, location);
      const requestHeaders = headers(step.request.headers, location);
      const body =
        step.request.body === undefined
          ? undefined
          : visit(step.request.body, { location, requestBody: true });
      request = { method, url, headers: requestHeaders, body };
    }
    let response: BountyResponse | undefined;
    if (step.response) {
      const reason = optional(step.response.reason, location);
      const responseHeaders = headers(step.response.headers, location);
      const body =
        step.response.body === undefined
          ? undefined
          : visit(step.response.body, { location, responseBody: true });
      response = {
        ...(step.response.http_version && {
          http_version: step.response.http_version,
        }),
        status: step.response.status,
        reason,
        headers: responseHeaders,
        body,
      };
    }
    return { ...step, action, actor, request, response };
  });
  const basis: Partial<Cvss40Basis> = {};
  for (const metric of CVSS40_METRICS) {
    const entry = report.cvss40.basis[metric] as unknown;
    if (
      entry &&
      typeof entry === "object" &&
      isText((entry as Record<string, unknown>).note)
    ) {
      const note = (entry as { note: string }).note;
      basis[metric] = {
        ...(entry as Cvss40Basis[Cvss40Metric]),
        note: text(note, 0),
      };
    } else if (entry !== undefined) {
      basis[metric] = entry as Cvss40Basis[Cvss40Metric];
    }
  }
  return {
    ...report,
    title,
    asset,
    cwe,
    cve,
    impact,
    accounts,
    steps,
    cvss40: { ...report.cvss40, basis },
  };
};

/**
 * The part of a response body a report can show, plus the margin a secret
 * crossing the cut can reach into. Only this part is scanned for the
 * secrets to redact; credential values come from the whole body.
 */
const responseWindow = (body: string) =>
  body.slice(0, MAX_RESPONSE_BODY_CHARS + SECRET_SPAN_CHARS);

const AUTH_SCHEME_SESSION =
  /^(?:bearer|basic|token|digest|negotiate|ntlm|apikey)[ \t]+\S/i;

/** The text a credential detector reads for a field. */
const detectorText = (text: string, context: FieldContext) => {
  // Header and session values read as header lines, so a value counts as a
  // credential by the header that holds it.
  if (context.header !== undefined) return `${context.header}: ${text}`;
  if (context.session) {
    // A session field should hold a placeholder. "Bearer <token>" reads as
    // an Authorization value, so the token after the scheme counts; any
    // other value without whitespace is the session itself.
    const session = text.trim();
    if (!session) return "";
    if (AUTH_SCHEME_SESSION.test(session)) return `Authorization: ${session}`;
    return /\s/.test(session) ? session : `Session: ${session}`;
  }
  return text;
};

/**
 * Credential values from every raw field, before anything is rendered, and
 * from `sourceTexts` where the report repeats them.
 */
const collectKnownValues = (
  report: BountyReport,
  sourceTexts: readonly string[],
): string[] => {
  const values = new Set<string>();
  const fields: string[] = [];
  mapReportText(report, (text, context) => {
    for (const value of collectCredentialValues(detectorText(text, context))) {
      values.add(value);
    }
    fields.push(text);
    return text;
  });
  // A value the source labels as a credential is one in the report too,
  // even where the report repeats it without the label.
  for (const text of sourceTexts) {
    for (const value of collectCredentialValues(text)) {
      if (fields.some((field) => field.includes(value))) values.add(value);
    }
  }
  if (values.size > MAX_KNOWN_VALUES) {
    fail(
      undefined,
      `the report holds more than ${MAX_KNOWN_VALUES} credential values; shorten the evidence.`,
    );
  }
  let total = 0;
  for (const value of values) {
    if (value.length > MAX_KNOWN_VALUE_CHARS) {
      fail(
        undefined,
        `a credential value is longer than ${MAX_KNOWN_VALUE_CHARS / 1024} KiB; shorten the evidence.`,
      );
    }
    total += value.length;
  }
  if (total > MAX_KNOWN_VALUE_TOTAL_CHARS) {
    fail(
      undefined,
      `the credential values are longer than ${MAX_KNOWN_VALUE_TOTAL_CHARS / 1024} KiB in total; shorten the evidence.`,
    );
  }
  return [...values];
};

/** A raw field after detection: what is shown, and its secrets. */
type ScannedField = {
  text: string;
  matches: SecretMatch[];
  /** The trim note for a long response body. */
  suffix: string;
};

const STRING_END = /["\r\n]/;

/**
 * Where to cut a body near `cut` without showing the start of a quoted
 * value too long to be read as a credential: the opening quote of a string
 * still open at `cut` that does not end within MAX_KNOWN_VALUE_CHARS
 * characters, otherwise `cut` itself. Strings are JSON-style, so a
 * backslash escapes the next character; a line break ends one, as stray
 * quotes in other text do not pair across lines.
 */
const openStringStart = (text: string, cut: number): number => {
  let open = -1;
  let i = 0;
  for (; i < cut; i++) {
    const char = text[i];
    if (open < 0) {
      if (char === '"') open = i;
    } else if (char === "\\") {
      i++;
    } else if (STRING_END.test(char)) {
      open = -1;
    }
  }
  if (open < 0) return cut;
  const limit = Math.min(text.length, open + 1 + MAX_KNOWN_VALUE_CHARS + 1);
  for (; i < limit; i++) {
    const char = text[i];
    if (char === "\\") i++;
    else if (STRING_END.test(char)) return cut;
  }
  return open;
};

const scanField = (
  text: string,
  context: FieldContext,
  known: ValueMatcher,
): ScannedField => {
  // When `detectorText(text, context) === text` and the full field is scanned
  // unsliced, `collectKnownValues` already collected every local credential
  // value from `text` into `known`. Header, session, and truncated response
  // body fields can surface values differently without their wrapper/full tail.
  const alreadyCollected = context.header === undefined && !context.session;
  if (!context.responseBody || text.length <= MAX_RESPONSE_BODY_CHARS) {
    return {
      text,
      matches: findSecrets(text, known, {
        skipLocalCredentials: alreadyCollected,
      }),
      suffix: "",
    };
  }
  // Trim a long body, never cutting through a secret: a partial token would
  // escape detection and still leak most of its value. Matches do not
  // overlap, so at most one crosses the cut.
  const window = responseWindow(text);
  const matches = findSecrets(window, known);
  let cut = openStringStart(text, MAX_RESPONSE_BODY_CHARS);
  for (const match of matches) {
    if (match.start < cut && cut < match.end) cut = match.start;
  }
  return {
    text: text.slice(0, cut),
    matches: matches.filter((match) => match.end <= cut),
    suffix: `\n[... ${text.length - cut} more characters trimmed]`,
  };
};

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

/**
 * Validate, collect credential values from every raw field, then find the
 * secrets of each field in display order. Rendering escapes and quotes
 * values, so redaction has to happen on these raw fields, before rendering.
 */
const analyze = (report: BountyReport, sourceTexts: readonly string[]) => {
  validateReport(report);
  const knownValues = collectKnownValues(report, sourceTexts);

  // One id per distinct value, numbered per kind in order of appearance, so
  // the same token reads as the same placeholder everywhere.
  const secrets = new Map<string, BountySecret>();
  const perKind = new Map<SecretKind, number>();
  const fields: Array<ScannedField & { secrets: BountySecret[] }> = [];
  try {
    // Built once, then reused for every field.
    const known = createValueMatcher(knownValues);
    mapReportText(report, (text, context) => {
      const field = scanField(text, context, known);
      const fieldSecrets = field.matches.map((match) => {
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
        if (!secret.steps.includes(context.location)) {
          secret.steps.push(context.location);
        }
        return secret;
      });
      fields.push({ ...field, secrets: fieldSecrets });
      return text;
    });
  } catch (error) {
    if (error instanceof SecretScanLimitError) {
      fail(undefined, "the report holds too many possible secrets to review.");
    }
    throw error;
  }
  return { fields, secrets: [...secrets.values()] };
};

/** What the report shows instead of a secret; made from its id, never its value. */
export const placeholderFor = (secret: { id: string }) =>
  `<REDACTED_${secret.id.toUpperCase().replace(/-/g, "_")}>`;

export const findBountyReportSecrets = (report: BountyReport): BountySecret[] =>
  analyze(report, []).secrets;

/**
 * A placeholder redaction wrote: its field, numbered in the order
 * `mapReportText` visits fields, and its offset in that field's redacted
 * text. Text that only looks like a placeholder is not one.
 */
export type BountyPlaceholderAt = { field: number; offset: number };

export type RedactedBountySecret = BountySecret & {
  at: BountyPlaceholderAt[];
};

/**
 * A report with every secret, of either confidence, replaced by its
 * placeholder and every long response body already trimmed. It holds no
 * secret value, so it can be stored; `renderRedactedBountyReportMarkdown`
 * renders it, and its checks come from `checkBountyReportWith`.
 */
export type RedactedBountyReport = {
  report: BountyReport;
  secrets: RedactedBountySecret[];
};

/**
 * Redact every secret. The values of low-confidence hits come back apart,
 * keyed by secret id, for a caller that has to find them again; they are not
 * part of the redacted report and must not be stored with it.
 * `sourceTexts` are texts the report was written from, such as the finding:
 * a credential value they label is redacted wherever the report repeats it.
 * They are read for that only and are not part of the report.
 */
export const redactBountyReport = (
  report: BountyReport,
  { sourceTexts = [] }: { sourceTexts?: readonly string[] } = {},
): RedactedBountyReport & {
  lowConfidenceValues: ReadonlyMap<string, string>;
} => {
  const { fields, secrets } = analyze(report, sourceTexts);
  const lowConfidenceValues = new Map<string, string>();
  const at = new Map<string, BountyPlaceholderAt[]>();
  let index = 0;
  const redacted = mapReportText(report, () => {
    const fieldIndex = index++;
    const field = fields[fieldIndex];
    if (field.matches.length === 0) return field.text + field.suffix;
    // Matches are sorted and do not overlap.
    const pieces: string[] = [];
    let offset = 0;
    let cursor = 0;
    field.matches.forEach((match, position) => {
      const secret = field.secrets[position];
      if (secret.confidence === "low") {
        lowConfidenceValues.set(secret.id, match.value);
      }
      const before = field.text.slice(cursor, match.start);
      pieces.push(before);
      offset += before.length;
      let placed = at.get(secret.id);
      if (!placed) {
        placed = [];
        at.set(secret.id, placed);
      }
      placed.push({ field: fieldIndex, offset });
      const placeholder = placeholderFor(secret);
      pieces.push(placeholder);
      offset += placeholder.length;
      cursor = match.end;
    });
    pieces.push(field.text.slice(cursor), field.suffix);
    return pieces.join("");
  });
  // A value first seen as a likely secret can turn out to be a credential.
  for (const secret of secrets) {
    if (secret.confidence === "high") lowConfidenceValues.delete(secret.id);
  }
  return {
    report: redacted,
    secrets: secrets.map((secret) => ({
      ...secret,
      at: at.get(secret.id) ?? [],
    })),
    lowConfidenceValues,
  };
};

/**
 * Markdown for a redacted report. `kept` maps the id of a low-confidence
 * hit the user chose to keep to its value; that value replaces the
 * placeholders redaction wrote for it, and nothing else. High-confidence
 * secrets always stay redacted.
 */
const resolvePlaceholders = (
  { report, secrets }: RedactedBountyReport,
  kept: ReadonlyMap<string, string>,
) => {
  const byField = new Map<
    number,
    Array<{ offset: number; secret: RedactedBountySecret }>
  >();
  for (const secret of secrets) {
    for (const { field, offset } of secret.at) {
      const placed = byField.get(field) ?? [];
      placed.push({ offset, secret });
      byField.set(field, placed);
    }
  }
  const restores = (secret: BountySecret) =>
    secret.confidence === "low" && kept.has(secret.id);
  // A body that still holds a placeholder is not the body that was sent.
  const resized = report.steps.map(() => false);
  let index = 0;
  const shown = mapReportText(report, (text, context) => {
    const placed = byField.get(index++);
    if (!placed || placed.length === 0) return text;
    placed.sort((a, b) => a.offset - b.offset);
    let pieces: string[] | undefined;
    let cursor = 0;
    for (const { offset, secret } of placed) {
      const placeholder = placeholderFor(secret);
      if (offset < cursor || !text.startsWith(placeholder, offset)) {
        fail(undefined, "the stored report does not match its secret list.");
      }
      if (restores(secret)) {
        if (!pieces) pieces = cursor > 0 ? [text.slice(0, cursor)] : [];
        pieces.push(text.slice(cursor, offset), kept.get(secret.id)!);
      } else {
        if (pieces)
          pieces.push(text.slice(cursor, offset + placeholder.length));
        if (context.requestBody) resized[context.location - 1] = true;
      }
      cursor = offset + placeholder.length;
    }
    if (!pieces) return text;
    pieces.push(text.slice(cursor));
    return pieces.join("");
  });
  return { shown, resized };
};

export const renderRedactedBountyReportMarkdown = (
  redacted: RedactedBountyReport,
  kept: ReadonlyMap<string, string> = new Map(),
): string => {
  const { shown, resized } = resolvePlaceholders(redacted, kept);
  return draftMarkdown(shown, resized);
};

export type BountyScore = { score: number; severity: string; vector: string };

export type BountyBasisRow = {
  metric: string;
  value: string;
  kind: "evidence" | "assumption" | "missing";
  steps: number[];
  note?: string;
};

/** One step as the report shows it, with its request already rendered. */
export type BountySectionStep = {
  number: number;
  kind: BountyStepKind;
  action: string;
  actor?: string;
  provenance: BountyStep["provenance"];
  request?: { raw: string; curl: string };
  response?: string;
};

/**
 * The redacted report in the parts the report view lays out: the same text
 * the Markdown shows, placeholders included, with each request rendered as
 * the Markdown renders it. Single-line fields are plain text.
 */
export type BountyReportSections = {
  title: string;
  asset: string;
  cwe?: { id: number; name: string };
  cve?: string;
  cvss40: BountyScore;
  cvss31?: BountyScore;
  basis: BountyBasisRow[];
  impact: string;
  accounts: Array<{ name: string; role: string; session?: string }>;
  steps: BountySectionStep[];
};

const basisRow = (
  metric: Cvss40Metric,
  report: BountyReport,
): BountyBasisRow => {
  const entry = report.cvss40.basis[metric] as unknown;
  const row = {
    metric: CVSS40_METRIC_ABBREVIATIONS[metric],
    value: CVSS40_VALUE_NAMES[metric][report.cvss40.metrics[metric]],
  };
  if (!isRecord(entry)) return { ...row, kind: "missing", steps: [] };
  const note = isText(entry.note) && entry.note.trim() ? plain(entry.note) : "";
  const steps = Array.isArray(entry.steps)
    ? [...new Set(entry.steps.filter((step) => Number.isSafeInteger(step)))]
    : [];
  const kind =
    entry.kind === "evidence" || entry.kind === "assumption"
      ? entry.kind
      : "missing";
  return {
    ...row,
    kind,
    steps: kind === "evidence" ? steps : [],
    ...(note && { note }),
  };
};

/** The sections of a stored redacted report, with no value restored. */
export const bountyReportSections = (
  redacted: RedactedBountyReport,
): BountyReportSections => {
  const { shown: report, resized } = resolvePlaceholders(redacted, new Map());
  const cvss40 = calculateCvss40(report.cvss40.metrics);
  const cvss31 = report.cvss31 && calculateCvss31(report.cvss31);
  return {
    title: plain(report.title),
    asset: plain(report.asset),
    ...(report.cwe && {
      cwe: { id: report.cwe.id, name: plain(report.cwe.name) },
    }),
    ...(report.cve && { cve: plain(report.cve) }),
    cvss40: {
      score: cvss40.score,
      severity: severityLabel(cvss40.severity),
      vector: cvss40.vector,
    },
    ...(cvss31 && {
      cvss31: {
        score: cvss31.score,
        severity: severityLabel(cvss31.severity),
        vector: cvss31.vector,
      },
    }),
    basis: CVSS40_METRICS.map((metric) => basisRow(metric, report)),
    impact: plain(report.impact),
    accounts: report.accounts.map((account) => ({
      name: plain(account.name),
      role: ROLE_LABELS[account.role],
      ...(account.session !== undefined &&
        plain(account.session) && { session: plain(account.session) }),
    })),
    steps: report.steps.map((step, index) => ({
      number: index + 1,
      kind: step.kind,
      action: plain(step.action),
      ...(step.actor && { actor: plain(step.actor) }),
      provenance: step.provenance,
      ...(step.request && {
        request: stepRequest(step.request, index + 1, resized[index]),
      }),
      ...(step.response && { response: rawHttpResponse(step.response) }),
    })),
  };
};

/**
 * The report as Markdown. Every secret is replaced by a placeholder, except
 * low-confidence hits the user chose to keep.
 */
export const renderBountyReportMarkdown = (
  report: BountyReport,
  decisions: BountySecretDecisions = {},
): string => {
  const { lowConfidenceValues, ...redacted } = redactBountyReport(report);
  const kept = new Map(
    [...lowConfidenceValues].filter(([id]) => decisions[id] === "keep"),
  );
  return renderRedactedBountyReportMarkdown(redacted, kept);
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
): BountyCheck[] =>
  checkBountyReportWith(report, findBountyReportSecrets(report), decisions);

/**
 * The checklist from secrets found earlier, so a stored redacted report is
 * checked against its own secrets and the current decisions. Redaction does
 * not change the scope, steps, control or CVSS checks.
 */
export const checkBountyReportWith = (
  report: BountyReport,
  secrets: readonly BountySecret[],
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

  const undecided = secrets.filter(
    (secret) => secret.confidence === "low" && !decisions[secret.id],
  );
  const kept = secrets.filter(
    (secret) => secret.confidence === "low" && decisions[secret.id] === "keep",
  ).length;
  const redacted = secrets.length - kept;
  const count = (n: number) => `${n} ${n === 1 ? "secret" : "secrets"}`;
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
            kept === 0
              ? redacted === 0
                ? "No secrets found."
                : `${count(redacted)} redacted.`
              : redacted === 0
                ? `${count(kept)} kept, none redacted.`
                : `${count(redacted)} redacted, ${kept} kept.`,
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
