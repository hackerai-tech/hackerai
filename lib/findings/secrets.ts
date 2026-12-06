/**
 * Find and redact live secrets in text bound for a bug bounty report.
 *
 * Three kinds of hit, strongest first:
 * - known token formats (JWTs, cloud and SaaS keys, private keys);
 * - values in credential positions: Authorization and token headers, cookies,
 *   URL userinfo, and token or password fields in JSON, query strings,
 *   fragments and form bodies;
 * - long high-entropy strings, which are only likely secrets.
 *
 * A value seen in a credential position is also a secret wherever else it
 * appears, such as echoed in a response body. Callers collect those values
 * from every part of a report with `collectCredentialValues` and pass them to
 * `findSecrets` for each part.
 *
 * Every pattern is bounded or linear: report text is attacker-influenced
 * (response bodies come from the target), so no input may make a scan
 * quadratic.
 */

export type SecretKind =
  | "private_key"
  | "jwt"
  | "aws_access_key"
  | "github_token"
  | "gitlab_token"
  | "slack_token"
  | "stripe_key"
  | "google_api_key"
  | "sk_api_key"
  | "credential"
  | "high_entropy";

export type SecretConfidence = "high" | "low";

export type SecretMatch = {
  kind: SecretKind;
  confidence: SecretConfidence;
  start: number;
  end: number;
  value: string;
};

/** The text holds more possible secrets than a report can review. */
export class SecretScanLimitError extends Error {}

export const MAX_SECRET_CANDIDATES = 100_000;

/**
 * A PEM block longer than this, or without an END marker, is redacted from
 * its BEGIN marker for this many characters. Real private keys are shorter.
 */
export const MAX_PRIVATE_KEY_CHARS = 32_768;

// When two patterns overlap, the earlier one wins.
const KNOWN_FORMATS: ReadonlyArray<{ kind: SecretKind; pattern: RegExp }> = [
  {
    kind: "jwt",
    pattern:
      /\beyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{0,4096}/g,
  },
  { kind: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    kind: "github_token",
    pattern:
      /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255})\b/g,
  },
  { kind: "gitlab_token", pattern: /\bglpat-[A-Za-z0-9_-]{20,255}/g },
  { kind: "slack_token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,255}/g },
  {
    kind: "stripe_key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,255}/g,
  },
  { kind: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  // API keys with an "sk-" prefix, including its "sk-ant-" and "sk-proj-"
  // variants.
  { kind: "sk_api_key", pattern: /\bsk-[A-Za-z0-9_-]{20,255}/g },
];

const PRIORITY: readonly SecretKind[] = [
  "private_key",
  ...KNOWN_FORMATS.map(({ kind }) => kind),
  "credential",
  "high_entropy",
];

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;

/**
 * Private key blocks in one pass over BEGIN and END markers. A BEGIN without
 * an END within MAX_PRIVATE_KEY_CHARS starts a bounded, truncated block.
 */
const findPrivateKeys = (text: string): Array<[start: number, end: number]> => {
  const begins = [...text.matchAll(PEM_BEGIN)];
  if (begins.length === 0) return [];
  const ends = [...text.matchAll(PEM_END)];
  const blocks: Array<[number, number]> = [];
  let next = 0;
  let covered = 0;
  for (const begin of begins) {
    if (begin.index < covered) continue;
    const bodyStart = begin.index + begin[0].length;
    while (next < ends.length && ends[next].index < bodyStart) next++;
    const end = ends[next];
    const limit = begin.index + MAX_PRIVATE_KEY_CHARS;
    const blockEnd =
      end && end.index + end[0].length <= limit
        ? end.index + end[0].length
        : Math.min(text.length, limit);
    blocks.push([begin.index, blockEnd]);
    covered = blockEnd;
  }
  return blocks;
};

// Field and header names that hold credentials. "token_type", "auth_method"
// and similar describe a credential rather than hold one. Each side is
// bounded so a long run without a delimiter fails fast.
const CREDENTIAL_NAME =
  "[A-Za-z0-9_.-]{0,64}(?:token|secret|passw(?:or)?d|passwd|pwd|pass|api[_-]?key|apikey|jwt|bearer|session|sess(?:ion)?id|credential|private[_-]?key|signature|auth(?:orization|(?!or)))[A-Za-z0-9_.-]{0,64}";
const DESCRIPTIVE_NAME =
  /(?:[_-](?:type|types|method|methods|url|uri|endpoint|expires?|expires[_-]?(?:in|at)|count|length|name|names|hint|policy|required|enabled))$/i;

const AUTH_SCHEMES = "bearer|basic|token|digest|negotiate|ntlm|apikey";

/**
 * A header as a raw HTTP line (the value runs to the end of the line, quotes
 * included) and inside a curl -H argument (the value ends at the quote).
 */
const headerPatterns = (name: string, value: (chars: string) => string) => [
  new RegExp(`^[ \\t]*${name}[ \\t]*:[ \\t]*${value("[^\\r\\n]")}`, "gim"),
  new RegExp(
    `(?:-H|--header)[ \\t]{1,16}['"]${name}[ \\t]*:[ \\t]*${value(`[^'"\\r\\n]`)}`,
    "gi",
  ),
];
const AUTHORIZATION_HEADERS = headerPatterns(
  "(?:proxy-)?authorization",
  (chars) => `(?:(?<scheme>${AUTH_SCHEMES})[ \\t]+)?(?<value>${chars}+)`,
);
const COOKIE_HEADERS = headerPatterns(
  "cookie",
  (chars) => `(?<value>${chars}+)`,
);
const SET_COOKIE_HEADERS = headerPatterns(
  "set-cookie",
  (chars) => `[^=\\s;]{1,256}=(?<value>[^;'"\\r\\n]+)`,
);
const TOKEN_HEADERS = headerPatterns(
  `(?<name>${CREDENTIAL_NAME})`,
  (chars) => `(?<value>${chars}+)`,
);
const DIGEST_PARAM = new RegExp(
  String.raw`\b(?:response|nonce|cnonce)[ \t]*=[ \t]*(?:"(?<quoted>[^"\r\n]{1,1024})"|(?<bare>[^,\s"]{1,1024}))`,
  "gi",
);
const JSON_FIELD = new RegExp(
  `"(?<name>${CREDENTIAL_NAME})"\\s*:\\s*"(?<value>(?:[^"\\\\\\r\\n]|\\\\.){1,16384})"`,
  "gi",
);
// Query strings, OAuth fragments, form bodies and "name=value" in prose.
const FORM_FIELD = new RegExp(
  `(?:^|[?&#;\\s])(?<name>${CREDENTIAL_NAME})=(?<value>[^&\\s#"]{1,16384})`,
  "gim",
);
const URL_USERINFO = new RegExp(
  String.raw`\bhttps?://[^\s/?#@:'"<>]{0,256}:(?<value>[^\s/?#@"<>]{1,256})@`,
  "gi",
);

const PLACEHOLDER = /^<[^<>\s]+>$/;
const MIN_CREDENTIAL_LENGTH = 6;

// Words that sit in credential positions without being credentials. Values
// are redacted everywhere they appear, so "expired" after "Session:" must not
// count: it would be replaced throughout the report.
const NOT_CREDENTIALS = new Set([
  "active",
  "anonymous",
  "apikey",
  "basic",
  "bearer",
  "changed",
  "default",
  "digest",
  "disabled",
  "empty",
  "enabled",
  "example",
  "expired",
  "false",
  "hidden",
  "inactive",
  "invalid",
  "masked",
  "missing",
  "negotiate",
  "none",
  "null",
  "omitted",
  "optional",
  "password",
  "pending",
  "placeholder",
  "redacted",
  "removed",
  "required",
  "revoked",
  "secret",
  "session",
  "string",
  "token",
  "true",
  "undefined",
  "unknown",
  "unset",
  "valid",
]);

const isUsableValue = (value: string) =>
  value.length >= MIN_CREDENTIAL_LENGTH &&
  !PLACEHOLDER.test(value) &&
  !NOT_CREDENTIALS.has(value.toLowerCase()) &&
  !/^(?:\*+|x+|\.+|-+)$/i.test(value);

/**
 * Values in credential positions, deduplicated, in order of first
 * appearance. Placeholders such as `<USER_A_SESSION>` are skipped.
 */
export const collectCredentialValues = (text: string): string[] => {
  const values = new Set<string>();
  const add = (raw: string | undefined) => {
    const value = raw?.trim();
    if (value && isUsableValue(value)) values.add(value);
  };

  for (const pattern of AUTHORIZATION_HEADERS) {
    for (const { groups } of text.matchAll(pattern)) {
      if (groups?.scheme?.toLowerCase() === "digest") {
        for (const param of groups.value.matchAll(DIGEST_PARAM)) {
          add(param.groups?.quoted ?? param.groups?.bare);
        }
      } else {
        add(groups?.value);
      }
    }
  }
  for (const pattern of COOKIE_HEADERS) {
    for (const { groups } of text.matchAll(pattern)) {
      for (const pair of groups!.value.split(";")) {
        const separator = pair.indexOf("=");
        if (separator > 0) add(pair.slice(separator + 1));
      }
    }
  }
  for (const pattern of SET_COOKIE_HEADERS) {
    for (const { groups } of text.matchAll(pattern)) add(groups?.value);
  }
  for (const pattern of [...TOKEN_HEADERS, JSON_FIELD, FORM_FIELD]) {
    for (const { groups } of text.matchAll(pattern)) {
      const name = groups!.name;
      if (/^(?:proxy-)?authorization$/i.test(name)) continue;
      if (/^(?:set-)?cookie$/i.test(name)) continue;
      if (DESCRIPTIVE_NAME.test(name)) continue;
      add(groups!.value);
    }
  }
  for (const { groups } of text.matchAll(URL_USERINFO)) add(groups?.value);
  return [...values];
};

const shannonEntropy = (value: string): number => {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
};

const HIGH_ENTROPY_CANDIDATE = /[A-Za-z0-9+/_=-]{32,}/g;
const MIN_ENTROPY_BITS_PER_CHAR = 4;

const looksLikeOpaqueSecret = (value: string): boolean =>
  // Identifiers, hashes and paths are usually safe to show and common in
  // reports.
  !/^[0-9a-f]+$/i.test(value) &&
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  ) &&
  !/^\/|\/\//.test(value) &&
  /[a-z]/.test(value) &&
  /[A-Z]/.test(value) &&
  /[0-9]/.test(value) &&
  shannonEntropy(value) >= MIN_ENTROPY_BITS_PER_CHAR;

/**
 * Every occurrence of each value, in one pass over the text: values are
 * indexed by their first MIN_CREDENTIAL_LENGTH characters, so the cost does
 * not grow with the number of values. Occurrences of one value do not
 * overlap each other.
 */
const findValues = (
  text: string,
  values: readonly string[],
  found: (start: number, value: string) => void,
) => {
  const byPrefix = new Map<string, string[]>();
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    const prefix = value.slice(0, MIN_CREDENTIAL_LENGTH);
    const group = byPrefix.get(prefix);
    if (group) group.push(value);
    else byPrefix.set(prefix, [value]);
  }
  if (byPrefix.size === 0) return;
  const nextFree = new Map<string, number>();
  for (let i = 0; i + MIN_CREDENTIAL_LENGTH <= text.length; i++) {
    const group = byPrefix.get(text.slice(i, i + MIN_CREDENTIAL_LENGTH));
    if (!group) continue;
    for (const value of group) {
      if ((nextFree.get(value) ?? 0) <= i && text.startsWith(value, i)) {
        found(i, value);
        nextFree.set(value, i + value.length);
      }
    }
  }
};

/**
 * Keep the candidates of each kind, in PRIORITY order, that overlap nothing
 * already kept. Within a kind the earliest start wins, then the longest.
 * Each pass is a linear sweep over two lists sorted by start.
 */
const selectNonOverlapping = (candidates: SecretMatch[]): SecretMatch[] => {
  let accepted: SecretMatch[] = [];
  for (const kind of PRIORITY) {
    const group = candidates
      .filter((candidate) => candidate.kind === kind)
      .sort((a, b) => a.start - b.start || b.end - a.end);
    const fresh: SecretMatch[] = [];
    let pointer = 0;
    let freshEnd = -1;
    for (const candidate of group) {
      while (
        pointer < accepted.length &&
        accepted[pointer].end <= candidate.start
      ) {
        pointer++;
      }
      if (
        pointer < accepted.length &&
        accepted[pointer].start < candidate.end
      ) {
        continue;
      }
      if (candidate.start < freshEnd) continue;
      fresh.push(candidate);
      freshEnd = candidate.end;
    }
    const merged: SecretMatch[] = [];
    let a = 0;
    let b = 0;
    while (a < accepted.length || b < fresh.length) {
      if (
        b >= fresh.length ||
        (a < accepted.length && accepted[a].start < fresh[b].start)
      ) {
        merged.push(accepted[a++]);
      } else {
        merged.push(fresh[b++]);
      }
    }
    accepted = merged;
  }
  return accepted;
};

/**
 * Every likely secret in `text`, sorted by position, without overlaps.
 * `knownValues` are credential values collected elsewhere in the same
 * report; each of their occurrences is a high-confidence hit.
 * Throws SecretScanLimitError past MAX_SECRET_CANDIDATES.
 */
export const findSecrets = (
  text: string,
  knownValues: readonly string[] = [],
): SecretMatch[] => {
  const candidates: SecretMatch[] = [];
  const push = (
    kind: SecretKind,
    confidence: SecretConfidence,
    start: number,
    value: string,
  ) => {
    if (candidates.length >= MAX_SECRET_CANDIDATES) {
      throw new SecretScanLimitError(
        `More than ${MAX_SECRET_CANDIDATES} possible secrets.`,
      );
    }
    candidates.push({
      kind,
      confidence,
      start,
      end: start + value.length,
      value,
    });
  };

  for (const [start, end] of findPrivateKeys(text)) {
    push("private_key", "high", start, text.slice(start, end));
  }
  for (const { kind, pattern } of KNOWN_FORMATS) {
    for (const match of text.matchAll(pattern)) {
      push(kind, "high", match.index, match[0]);
    }
  }

  const credentialValues = [
    ...new Set([...collectCredentialValues(text), ...knownValues]),
  ].filter(isUsableValue);
  findValues(text, credentialValues, (start, value) =>
    push("credential", "high", start, value),
  );

  for (const match of text.matchAll(HIGH_ENTROPY_CANDIDATE)) {
    if (looksLikeOpaqueSecret(match[0])) {
      push("high_entropy", "low", match.index, match[0]);
    }
  }

  return selectNonOverlapping(candidates);
};

/** Replace each match, which must come from `findSecrets(text)`. */
export const redactSecrets = (
  text: string,
  matches: readonly SecretMatch[],
  replacement: (match: SecretMatch) => string,
): string => {
  let result = "";
  let cursor = 0;
  for (const match of [...matches].sort((a, b) => a.start - b.start)) {
    result += text.slice(cursor, match.start) + replacement(match);
    cursor = match.end;
  }
  return result + text.slice(cursor);
};
