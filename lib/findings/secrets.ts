/**
 * Find and redact live secrets in text bound for a bug bounty report.
 *
 * Three kinds of hit, strongest first:
 * - known token formats (JWTs, cloud and SaaS keys, private keys);
 * - values in credential positions: Authorization and token headers, cookies,
 *   and token or password fields in JSON, query strings and form bodies;
 * - long high-entropy strings, which are only likely secrets.
 *
 * A value seen in a credential position is also a secret wherever else it
 * appears, such as echoed in a response body. Callers collect those values
 * from every part of a report with `collectCredentialValues` and pass them to
 * `findSecrets` for each part.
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

// Order matters: when two patterns overlap, the earlier one wins.
const KNOWN_FORMATS: ReadonlyArray<{ kind: SecretKind; pattern: RegExp }> = [
  {
    kind: "private_key",
    pattern:
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    kind: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  },
  { kind: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    kind: "github_token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g,
  },
  { kind: "gitlab_token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: "slack_token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  {
    kind: "stripe_key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  },
  { kind: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  // API keys with an "sk-" prefix, including its "sk-ant-" and "sk-proj-"
  // variants.
  { kind: "sk_api_key", pattern: /\bsk-[A-Za-z0-9_-]{20,}/g },
];

// Field and header names that hold credentials. "token_type", "auth_method"
// and similar describe a credential rather than hold one.
const CREDENTIAL_NAME =
  "[A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|passwd|api[_-]?key|apikey|session|sess(?:ion)?id|credential|private[_-]?key|signature|auth(?:orization|(?!or)))[A-Za-z0-9_.-]*";
const DESCRIPTIVE_NAME =
  /(?:[_-](?:type|types|method|methods|url|uri|endpoint|expires?|expires[_-]?(?:in|at)|count|length|name|names|hint|policy|required|enabled))$/i;

// A header at the start of a line (raw HTTP) or inside curl's -H argument.
const HEADER_START = String.raw`(?:^|-H\s+['"]|--header\s+['"])`;
const AUTHORIZATION_HEADER = new RegExp(
  `${HEADER_START}(?:proxy-)?authorization\\s*:\\s*(?:(?:bearer|basic|token|digest|negotiate|ntlm|apikey)\\s+)?([^'"\\r\\n]+)`,
  "gim",
);
const COOKIE_HEADER = new RegExp(
  `${HEADER_START}cookie\\s*:\\s*([^'"\\r\\n]+)`,
  "gim",
);
const SET_COOKIE_HEADER = new RegExp(
  `${HEADER_START}set-cookie\\s*:\\s*[^=\\s;]+=([^;'"\\r\\n]+)`,
  "gim",
);
const TOKEN_HEADER = new RegExp(
  `${HEADER_START}(${CREDENTIAL_NAME})\\s*:\\s*([^'"\\r\\n]+)`,
  "gim",
);
const JSON_FIELD = new RegExp(
  `"(${CREDENTIAL_NAME})"\\s*:\\s*"((?:[^"\\\\\\r\\n]|\\\\.)+)"`,
  "gi",
);
const FORM_FIELD = new RegExp(
  `(?:^|[?&])(${CREDENTIAL_NAME})=([^&\\s#'"]+)`,
  "gim",
);

const PLACEHOLDER = /^<[^<>\s]+>$/;
const MIN_CREDENTIAL_LENGTH = 6;
const MIN_COOKIE_VALUE_LENGTH = 8;

// Values are redacted everywhere they appear, so a short plain word such as
// "expired" after "Session:" must not count: it would be replaced throughout.
const isUsableValue = (value: string, minLength = MIN_CREDENTIAL_LENGTH) =>
  value.length >= minLength &&
  !PLACEHOLDER.test(value) &&
  !/^[A-Za-z]{1,11}$/.test(value) &&
  !/^(?:\*+|x+|redacted|null|undefined|true|false)$/i.test(value);

/**
 * Values in credential positions, deduplicated, in order of first
 * appearance. Placeholders such as `<USER_A_SESSION>` are skipped.
 */
export const collectCredentialValues = (text: string): string[] => {
  const values = new Set<string>();
  const add = (raw: string | undefined, minLength?: number) => {
    const value = raw?.trim();
    if (value && isUsableValue(value, minLength)) values.add(value);
  };

  for (const match of text.matchAll(AUTHORIZATION_HEADER)) add(match[1]);
  for (const match of text.matchAll(COOKIE_HEADER)) {
    for (const pair of match[1].split(";")) {
      const separator = pair.indexOf("=");
      if (separator > 0) {
        add(pair.slice(separator + 1), MIN_COOKIE_VALUE_LENGTH);
      }
    }
  }
  for (const match of text.matchAll(SET_COOKIE_HEADER)) {
    add(match[1], MIN_COOKIE_VALUE_LENGTH);
  }
  for (const pattern of [TOKEN_HEADER, JSON_FIELD, FORM_FIELD]) {
    for (const match of text.matchAll(pattern)) {
      if (/^(?:proxy-)?authorization$/i.test(match[1])) continue;
      if (DESCRIPTIVE_NAME.test(match[1])) continue;
      add(match[2]);
    }
  }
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

const HIGH_ENTROPY_CANDIDATE = /[A-Za-z0-9+_=-]{32,}/g;
const MIN_ENTROPY_BITS_PER_CHAR = 4;

const looksLikeOpaqueSecret = (value: string): boolean =>
  // Identifiers and hashes are usually safe to show and common in reports.
  !/^[0-9a-f]+$/i.test(value) &&
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  ) &&
  /[a-z]/.test(value) &&
  /[A-Z]/.test(value) &&
  /[0-9]/.test(value) &&
  shannonEntropy(value) >= MIN_ENTROPY_BITS_PER_CHAR;

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every likely secret in `text`, sorted by position, without overlaps.
 * `knownValues` are credential values collected elsewhere in the same
 * report; each of their occurrences is a high-confidence hit.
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
  ) =>
    candidates.push({
      kind,
      confidence,
      start,
      end: start + value.length,
      value,
    });

  for (const { kind, pattern } of KNOWN_FORMATS) {
    for (const match of text.matchAll(pattern)) {
      push(kind, "high", match.index, match[0]);
    }
  }

  const credentialValues = [
    ...new Set([...collectCredentialValues(text), ...knownValues]),
  ]
    .filter((value) => isUsableValue(value, 1))
    // Longer values first, so a value that contains another wins.
    .sort((a, b) => b.length - a.length);
  for (const value of credentialValues) {
    for (const match of text.matchAll(new RegExp(escapeRegExp(value), "g"))) {
      push("credential", "high", match.index, value);
    }
  }

  for (const match of text.matchAll(HIGH_ENTROPY_CANDIDATE)) {
    if (looksLikeOpaqueSecret(match[0])) {
      push("high_entropy", "low", match.index, match[0]);
    }
  }

  // Keep the first candidate that claims a range: known formats, then
  // credential values (longest first), then entropy hits.
  const accepted: SecretMatch[] = [];
  for (const candidate of candidates) {
    if (
      !accepted.some(
        (other) => candidate.start < other.end && other.start < candidate.end,
      )
    ) {
      accepted.push(candidate);
    }
  }
  return accepted.sort((a, b) => a.start - b.start);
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
