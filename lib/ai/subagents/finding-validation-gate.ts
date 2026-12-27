import {
  deriveFindingCategory,
  FINDING_CATEGORIES,
  type FindingCategory,
} from "@/lib/findings/category";
import type { CreateVulnerabilityReportInput } from "@/lib/findings/validation";
import { normalizeNoteTarget } from "@/lib/notes/policy";
import type { AgentPermissionMode, SubscriptionTier } from "@/types/chat";
import type { vulnerabilitySeveritySchema } from "./contracts";
import type { z } from "zod";

export const FINDING_INDEPENDENT_CHECK_FLAG = "finding_independent_check_v1";
export const FINDING_VALIDATION_MAX_COST_DOLLARS = 0.5;
export const FINDING_VALIDATION_MAX_AUTO_PER_RUN = 2;

type CheckedFinding = Pick<
  CreateVulnerabilityReportInput,
  "title" | "target" | "endpoint" | "cwe"
>;

const BROAD_FINDING_CATEGORIES: ReadonlySet<string> = new Set(
  FINDING_CATEGORIES.filter((category) => category !== "other"),
);

const DEFAULT_SCHEME_PORTS: Readonly<Record<string, string>> = {
  "http:": "80",
  "https:": "443",
  "ws:": "80",
  "wss:": "443",
  "ftp:": "21",
  "ftps:": "990",
  "ssh:": "22",
  "sftp:": "22",
};

const normalizeText = (value: string): string =>
  value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");

const SAFE_PARAM_NAME = /^[\w.[\]-]+$/;
const WINDOWS_DRIVE_PATH = /^[a-z]:[\\/]/i;
const BARE_HOST_PATTERN =
  /^(?:localhost|\[[0-9a-f:.]+\]|(?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})(?::\d{1,5})?$/i;

/** Strip `userinfo@` credentials from scheme, protocol-relative, or bare-host URLs without touching paths. */
export const stripUrlUserinfo = (location: string): string => {
  if (WINDOWS_DRIVE_PATH.test(location)) return location;
  const schemeMatch = location.match(
    /^((?:[a-z][a-z0-9+.-]*:)?\/\/)([^/?#]*)(.*)$/i,
  );
  if (schemeMatch) {
    const [, scheme, authority, rest] = schemeMatch;
    const atIndex = authority.lastIndexOf("@");
    return atIndex >= 0
      ? `${scheme}${authority.slice(atIndex + 1)}${rest}`
      : location;
  }
  const bareMatch = location.match(/^([^/?#]+)([/?#].*)?$/);
  if (!bareMatch) return location;
  const [, authority, rest = ""] = bareMatch;
  const atIndex = authority.lastIndexOf("@");
  if (atIndex < 0) return location;
  const userinfo = authority.slice(0, atIndex);
  const host = authority.slice(atIndex + 1);
  if (
    BARE_HOST_PATTERN.test(host) &&
    (userinfo.includes(":") || rest.startsWith("/") || rest.startsWith("?"))
  ) {
    return `${host}${rest}`;
  }
  return location;
};

const decodeSafeParamName = (rawName: string): string | undefined => {
  if (!rawName) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawName);
  } catch {
    return undefined;
  }
  return SAFE_PARAM_NAME.test(decoded) ? decoded : undefined;
};

/**
 * Split query parameters on `&`, keeping `&` inside balanced single- or
 * double-quoted parameter values (e.g. `q='a&b'`) inside that parameter so
 * tokens inside a quoted payload are never mistaken for valueless param names.
 */
const splitQueryParts = (rawQuery: string): string[] => {
  const parts: string[] = [];
  let start = 0;
  let activeQuote: "'" | '"' | null = null;
  for (let i = 0; i < rawQuery.length; i++) {
    const ch = rawQuery[i];
    if (activeQuote) {
      if (ch === activeQuote) activeQuote = null;
      continue;
    }
    if (
      (ch === "'" || ch === '"') &&
      i > start &&
      rawQuery[i - 1] === "=" &&
      rawQuery.indexOf(ch, i + 1) > i
    ) {
      activeQuote = ch;
      continue;
    }
    if (ch === "&") {
      parts.push(rawQuery.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(rawQuery.slice(start));
  return parts;
};

/** Keep parameter names (including safe valueless flags like ?debug) but drop values and URL userinfo. */
export const withoutPayloadValues = (location: string): string => {
  const withoutUserinfo = stripUrlUserinfo(location);
  const [path, ...query] = withoutUserinfo.split("#")[0].split("?");
  if (query.length === 0) return path;
  const parts = splitQueryParts(query.join("?"));
  const names: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const eqIndex = part.indexOf("=");
    if (eqIndex > 0) {
      const name = decodeSafeParamName(part.slice(0, eqIndex));
      if (name) names.push(name);
    } else if (eqIndex === -1 && parts[i - 1] !== "") {
      // Skip bare tokens right after `&&` (shell chains like `?cmd=x&&LEAK`)
      // while retaining genuine valueless query flags like `?debug`.
      const name = decodeSafeParamName(part);
      if (name) names.push(name);
    }
  }
  return names.length > 0 ? `${path}?${names.join("&")}` : path;
};

const URL_PATH_CHARS = `[^\\s<>"'\`?]`;
const HOST_ATOM = `(?:localhost|\\[[0-9a-f:.]+\\]|(?:\\d{1,3}\\.){3}\\d{1,3}|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63})(?::\\d{1,5})?`;

// Match the non-query prefix of embedded URLs (plus `?` when `?` disambiguates
// a query-only host or relative path). Any query/fragment span is scanned by
// `scanEmbeddedUrlEnd` so surrounding wrapper quotes never swallow prose.
const EMBEDDED_URL_PREFIX_PATTERN = new RegExp(
  [
    // Explicit scheme URLs (http://, https://, wss://, ftp://, ssh://, etc.)
    `\\b[a-z][a-z0-9+.-]*:\\/\\/${URL_PATH_CHARS}*`,
    // Protocol-relative URLs (//user:pass@host/path or //host/path)
    `(?<![:\\w/])\\/\\/[^\\s/?#<>"'\`]+(?:\\/${URL_PATH_CHARS}*)?`,
    // Bare-host URLs with path or query (optional userinfo@)
    `(?<![:/\\w@])(?:[^\\s/@<>"'\`]+@)?${HOST_ATOM}(?:\\/${URL_PATH_CHARS}*|\\?(?=[^\\s<>\`]))`,
    // Bare user:pass@host without path/query
    `(?<![:/\\w@])[^\\s/@:<>"'\`]+:[^\\s/@<>"'\`]+@${HOST_ATOM}`,
    // Relative URLs with query string (/path?..., ./path?..., api/orders?...)
    `(?<![:\\w/@])(?:\\/|\\.?\\.?\\/|[\\w.-]+\\/)${URL_PATH_CHARS}*\\?(?=[^\\s<>\`])`,
  ].join("|"),
  "gi",
);

const scanEmbeddedUrlEnd = (
  source: string,
  prefixEnd: number,
  wrapperQuote: string,
): number => {
  let i: number;
  if (source[prefixEnd - 1] === "?") {
    i = prefixEnd;
  } else if (
    source[prefixEnd] === "?" &&
    prefixEnd + 1 < source.length &&
    !/[\s<>`]/.test(source[prefixEnd + 1]) &&
    source[prefixEnd + 1] !== wrapperQuote
  ) {
    i = prefixEnd + 1;
  } else {
    return prefixEnd;
  }

  while (i < source.length) {
    const ch = source[i];
    if (/[\s<>`]/.test(ch)) break;
    // Never cross the closing quote of a wrapped URL (e.g. `'https://.../?q='`).
    if (wrapperQuote && ch === wrapperQuote) break;
    // Consume balanced single- or double-quoted query values immediately after `=`,
    // including spaces inside the quotes, without letting unquoted apostrophes swallow prose.
    if ((ch === "'" || ch === '"') && source[i - 1] === "=") {
      let close = -1;
      for (let j = i + 1; j < source.length; j++) {
        const inner = source[j];
        if (inner === ch) {
          close = j;
          break;
        }
        if (
          inner === "<" ||
          inner === ">" ||
          inner === "`" ||
          inner === "\r" ||
          inner === "\n" ||
          (wrapperQuote && inner === wrapperQuote)
        ) {
          break;
        }
      }
      if (close > i) {
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  return i;
};

/** Separate trailing prose punctuation, unmatched brackets, and closing wrapper quotes from a URL token. */
const splitTrailingUrlSuffix = (
  raw: string,
  precedingWrappers: string = "",
): [string, string] => {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (/[.,;:!?]/.test(ch)) {
      end--;
      continue;
    }
    if ((ch === "'" || ch === '"') && precedingWrappers.includes(ch)) {
      let count = 0;
      for (let i = 0; i < end; i++) {
        if (raw[i] === ch) count++;
      }
      if (count % 2 === 1) {
        end--;
        continue;
      }
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const open = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      let opens = 0;
      let closes = 0;
      for (let i = 0; i < end; i++) {
        if (raw[i] === open) opens++;
        else if (raw[i] === ch) closes++;
      }
      if (closes > opens) {
        end--;
        continue;
      }
    }
    break;
  }
  return [raw.slice(0, end), raw.slice(end)];
};

/** Strip query values and credentials from URLs inside free-text titles without truncating prose. */
export const redactEmbeddedUrls = (text: string): string => {
  const regex = new RegExp(
    EMBEDDED_URL_PREFIX_PATTERN.source,
    EMBEDDED_URL_PREFIX_PATTERN.flags,
  );
  let out = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const matchStart = match.index;
    const prefixEnd = matchStart + match[0].length;
    let wrapperStart = matchStart;
    while (wrapperStart > 0 && /['"([{]/.test(text[wrapperStart - 1])) {
      wrapperStart--;
    }
    const precedingWrappers = text.slice(wrapperStart, matchStart);
    let wrapperQuote = "";
    for (let i = precedingWrappers.length - 1; i >= 0; i--) {
      if (precedingWrappers[i] === "'" || precedingWrappers[i] === '"') {
        wrapperQuote = precedingWrappers[i];
        break;
      }
    }
    const urlEnd = scanEmbeddedUrlEnd(text, prefixEnd, wrapperQuote);
    const fullToken = text.slice(matchStart, urlEnd);
    const [rawUrl, trailing] = splitTrailingUrlSuffix(
      fullToken,
      precedingWrappers,
    );
    out += text.slice(cursor, matchStart);
    out += `${withoutPayloadValues(rawUrl)}${trailing}`;
    cursor = urlEnd;
    regex.lastIndex = urlEnd;
  }
  out += text.slice(cursor);
  return out;
};

/**
 * Specific weakness identifier for a finding: canonical CWE when provided,
 * otherwise derived category or normalized redacted title.
 */
export const findingWeaknessClass = ({
  cwe,
  title,
}: Pick<CheckedFinding, "cwe" | "title">): string => {
  const normalizedCwe = cwe
    ? normalizeText(cwe).replace(/^cwe-0*(\d+)$/, "cwe-$1")
    : "";
  if (normalizedCwe) return normalizedCwe;
  const sanitizedTitle = redactEmbeddedUrls(title);
  const category = deriveFindingCategory({ title: sanitizedTitle });
  return category === "other" ? normalizeText(sanitizedTitle) : category;
};

const urlHost = (value: string): string | undefined => {
  const trimmed = value.trim();
  // Exclude Windows drive paths (e.g. C://work/app, C:\work\app) before URL
  // parsing because `new URL("C://work/app")` interprets `work` as a hostname.
  if (WINDOWS_DRIVE_PATH.test(trimmed)) return undefined;
  // Normalize protocol-relative network URLs (e.g. //shop.example.com/a,
  // //user:pass@shop.example.com:8443/a) to their authority host while keeping
  // triple-slash paths (///work/app) and single-label UNC paths (//work/app)
  // distinct as filesystem paths.
  if (trimmed.startsWith("//") && !trimmed.startsWith("///")) {
    const authority = trimmed.slice(2).split(/[/?#]/)[0];
    const atIndex = authority.lastIndexOf("@");
    const hostPort = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
    if (!BARE_HOST_PATTERN.test(hostPort.replace(/\.(?=(?::\d{1,5})?$)/, "")))
      return undefined;
    try {
      const url = new URL(`https:${trimmed}`);
      const hostname = url.hostname.replace(/\.$/, "").toLowerCase();
      if (!hostname) return undefined;
      const rawPort = url.port ? String(Number(url.port)) : "";
      const port =
        rawPort && rawPort !== "80" && rawPort !== "443" ? rawPort : "";
      return port ? `${hostname}:${port}` : hostname;
    } catch {
      return undefined;
    }
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol === "file:") return undefined;
    const hostname = url.hostname.replace(/\.$/, "").toLowerCase();
    if (!hostname) return undefined;
    const rawPort = url.port ? String(Number(url.port)) : "";
    const port =
      rawPort && rawPort !== DEFAULT_SCHEME_PORTS[url.protocol] ? rawPort : "";
    return port ? `${hostname}:${port}` : hostname;
  } catch {
    return undefined;
  }
};

const canonicalizeBareAuthority = (authority: string): string => {
  const portMatch = authority.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
  if (!portMatch) return authority;
  const port = String(Number(portMatch[2]));
  return port === "80" || port === "443"
    ? portMatch[1]
    : `${portMatch[1]}:${port}`;
};

const SINGLE_LABEL_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * An absolute endpoint names the real host; otherwise read it from the target.
 *
 * Host rules:
 * - Network URLs (`http`, `https`, `ws`, `wss`, `ftp`, `ssh`, etc., excluding
 *   `file:`) always extract their canonical hostname + non-default port.
 * - Bare targets extract a host when unambiguous: multi-label/IP/port
 *   authorities (`shop.example.com/store`, `intranet:8080/api`), `localhost`
 *   (with or without path), or a pathless single DNS label (`intranet`).
 * - Bare single-label targets with a path (`intranet/api`, `services/auth`)
 *   are ambiguous with relative filesystem paths and therefore compare whole,
 *   alongside absolute/relative paths (`/work/app`, `./src`) and descriptions.
 */
const findingHost = ({
  target,
  endpoint,
}: Pick<CheckedFinding, "target" | "endpoint">): string => {
  const host = urlHost(endpoint ?? "") ?? urlHost(target);
  if (host) return host;
  const trimmedTarget = stripUrlUserinfo(target.trim());
  if (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmedTarget) ||
    /^(?:[./\\~]|[a-z]:[\\/])/i.test(trimmedTarget)
  ) {
    return normalizeText(trimmedTarget);
  }
  const hasPath = /[/?#\\]/.test(trimmedTarget);
  const authority = trimmedTarget.split(/[/?#]/)[0];
  const isUnambiguousBareHost =
    /[.:]/.test(authority) ||
    authority.toLowerCase() === "localhost" ||
    (!hasPath && SINGLE_LABEL_HOST.test(authority));
  const bare = isUnambiguousBareHost
    ? normalizeNoteTarget(authority)
    : undefined;
  // Local paths, descriptions, and ambiguous `label/path` targets compare whole.
  return bare?.ok
    ? canonicalizeBareAuthority(bare.target)
    : normalizeText(trimmedTarget);
};

/** One automatic check covers the same weakness across a host's endpoints. */
export const findingCheckKey = (finding: CheckedFinding): string =>
  JSON.stringify([findingHost(finding), findingWeaknessClass(finding)]);

const parseCheckKey = (key: string): readonly [string, string] | undefined => {
  try {
    const parsed = JSON.parse(key);
    return Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
      ? [parsed[0], parsed[1]]
      : undefined;
  } catch {
    return undefined;
  }
};

const isExplicitCwe = (weakness: string): boolean => /^cwe-\d+$/.test(weakness);

/**
 * Policy for deduplicating automatic checks on the same host:
 * - Distinct explicit CWEs stay separate (e.g. CWE-89 SQLi vs CWE-78 command
 *   injection, or CWE-918 SSRF vs CWE-352 CSRF).
 * - An explicit CWE and an untagged finding in the same derived category on the
 *   same host deduplicate in either order (e.g. CWE-89 and untagged "SQL
 *   injection"), preventing two automatic checks on one underlying weakness.
 */
const matchesStartedCheckKey = (
  candidateKey: string,
  startedKey: string,
): boolean => {
  if (candidateKey === startedKey) return true;
  const candidate = parseCheckKey(candidateKey);
  const started = parseCheckKey(startedKey);
  if (!candidate || !started || candidate[0] !== started[0]) return false;
  const [, weakA] = candidate;
  const [, weakB] = started;
  if (isExplicitCwe(weakA) && BROAD_FINDING_CATEGORIES.has(weakB)) {
    return (
      deriveFindingCategory({ cwe: weakA, title: "" }) ===
      (weakB as FindingCategory)
    );
  }
  if (isExplicitCwe(weakB) && BROAD_FINDING_CATEGORIES.has(weakA)) {
    return (
      deriveFindingCategory({ cwe: weakB, title: "" }) ===
      (weakA as FindingCategory)
    );
  }
  return false;
};

export type AutomaticFindingCheckSkipReason =
  | "unsupported_report"
  | "severity"
  | "free_plan"
  | "ask_approval"
  | "disabled_by_user"
  | "repeated_occurrence"
  | "same_weakness_on_host"
  | "run_limit";

/** Decide, without a model call, whether a saved finding gets an automatic check. */
export const decideAutomaticFindingCheck = ({
  toolName,
  finding,
  severity,
  subscription,
  permissionMode,
  autoCheckEnabled,
  repeatedOccurrence,
  startedCheckKeys,
}: {
  toolName: string;
  finding: CheckedFinding;
  severity: z.infer<typeof vulnerabilitySeveritySchema>;
  subscription: SubscriptionTier;
  permissionMode: AgentPermissionMode;
  /** The user's setting for automatic checks. */
  autoCheckEnabled: boolean;
  /** The save only recorded another sighting of an existing finding. */
  repeatedOccurrence: boolean;
  /** Keys of the automatic checks already started in this run. */
  startedCheckKeys: readonly string[];
}):
  | { eligible: true; key: string }
  | { eligible: false; reason: AutomaticFindingCheckSkipReason } => {
  const skip = (reason: AutomaticFindingCheckSkipReason) => ({
    eligible: false as const,
    reason,
  });
  if (toolName !== "create_vulnerability_report")
    return skip("unsupported_report");
  if (severity !== "high" && severity !== "critical") return skip("severity");
  if (subscription === "free") return skip("free_plan");
  if (permissionMode === "ask_approval") return skip("ask_approval");
  if (!autoCheckEnabled) return skip("disabled_by_user");
  if (repeatedOccurrence) return skip("repeated_occurrence");
  const key = findingCheckKey(finding);
  if (startedCheckKeys.some((started) => matchesStartedCheckKey(key, started)))
    return skip("same_weakness_on_host");
  if (startedCheckKeys.length >= FINDING_VALIDATION_MAX_AUTO_PER_RUN)
    return skip("run_limit");
  return { eligible: true, key };
};
