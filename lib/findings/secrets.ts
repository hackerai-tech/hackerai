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

// When two patterns overlap, the earlier one wins. JWTs are scanned in a
// dedicated linear pass anchored on ".eyJ" (see `findJwts`) before these
// patterns so non-JWT "eyJ" prefixes never trigger partial regex matches.
const KNOWN_FORMAT_REGEXES: ReadonlyArray<{
  kind: SecretKind;
  pattern: RegExp;
}> = [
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
  "jwt",
  ...KNOWN_FORMAT_REGEXES.map(({ kind }) => kind),
  "credential",
  "high_entropy",
];

// ASCII character class lookup tables for linear-time scanners.
const IS_WORD = new Uint8Array(128);
const IS_B64URL = new Uint8Array(128);
const IS_OPAQUE = new Uint8Array(128);
const IS_HEX = new Uint8Array(128);
for (let c = 48; c <= 57; c++) {
  IS_WORD[c] = 1;
  IS_B64URL[c] = 1;
  IS_OPAQUE[c] = 1;
  IS_HEX[c] = 1;
}
for (let c = 65; c <= 90; c++) {
  IS_WORD[c] = 1;
  IS_B64URL[c] = 1;
  IS_OPAQUE[c] = 1;
  if (c <= 70) IS_HEX[c] = 1;
}
for (let c = 97; c <= 122; c++) {
  IS_WORD[c] = 1;
  IS_B64URL[c] = 1;
  IS_OPAQUE[c] = 1;
  if (c <= 102) IS_HEX[c] = 1;
}
IS_WORD[95] = 1; // _
IS_B64URL[45] = 1; // -
IS_B64URL[95] = 1; // _
IS_OPAQUE[43] = 1; // +
IS_OPAQUE[45] = 1; // -
IS_OPAQUE[47] = 1; // /
IS_OPAQUE[61] = 1; // =
IS_OPAQUE[95] = 1; // _

const JWT_MAX_PART_CHARS = 4096;
const JWT_MIN_PART_CHARS = 8;

/**
 * Equivalent to `/\beyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{0,4096}/g`
 * anchored on `".eyJ"` so text full of `"eyJ..."` prefixes without a payload
 * delimiter skips in a single `indexOf` pass. Because `'.'` is outside
 * `IS_B64URL`, backward walks never cross an earlier `'.'`, keeping total work
 * linear even on repeated `".eyJ"`.
 */
const findJwts = (
  text: string,
  visit: (start: number, end: number) => void,
) => {
  const len = text.length;
  let cursor = 0;
  let searchFrom = 0;
  while (searchFrom < len) {
    const dot = text.indexOf(".eyJ", searchFrom);
    if (dot < 0) return;

    // Walk backward across contiguous base64url chars before `dot` (bounded
    // by `cursor` and max header length `3 + 4096`).
    const minRun = Math.max(cursor, dot - (3 + JWT_MAX_PART_CHARS));
    let runStart = dot;
    while (runStart > minRun) {
      const code = text.charCodeAt(runStart - 1);
      if (code >= 128 || IS_B64URL[code] === 0) break;
      runStart--;
    }

    const maxHeaderStart = dot - (3 + JWT_MIN_PART_CHARS);
    let headerStart = -1;
    let probe = runStart;
    while (probe <= maxHeaderStart) {
      const idx = text.indexOf("eyJ", probe);
      if (idx < 0 || idx > maxHeaderStart) break;
      const prev = idx > 0 ? text.charCodeAt(idx - 1) : -1;
      if (idx === 0 || prev >= 128 || IS_WORD[prev] === 0) {
        headerStart = idx;
        break;
      }
      probe = idx + 1;
    }

    if (headerStart >= 0) {
      const payloadStart = dot + 4;
      const payloadLimit = Math.min(len, payloadStart + JWT_MAX_PART_CHARS);
      let p = payloadStart;
      while (p < payloadLimit) {
        const code = text.charCodeAt(p);
        if (code >= 128 || IS_B64URL[code] === 0) break;
        p++;
      }
      if (
        p - payloadStart >= JWT_MIN_PART_CHARS &&
        p < len &&
        text.charCodeAt(p) === 46
      ) {
        const sigStart = p + 1;
        const sigLimit = Math.min(len, sigStart + JWT_MAX_PART_CHARS);
        let sigEnd = sigStart;
        while (sigEnd < sigLimit) {
          const code = text.charCodeAt(sigEnd);
          if (code >= 128 || IS_B64URL[code] === 0) break;
          sigEnd++;
        }
        visit(headerStart, sigEnd);
        cursor = sigEnd;
        searchFrom = sigEnd;
        continue;
      }
    }

    searchFrom = dot + 4;
  }
};

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;

/**
 * Private key blocks in one pass over BEGIN and END markers. A BEGIN without
 * an END within MAX_PRIVATE_KEY_CHARS starts a bounded, truncated block.
 */
const findPrivateKeys = (text: string): Array<[start: number, end: number]> => {
  if (!text.includes("-----BEGIN ")) return [];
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
 * included) and inside a single- or double-quoted curl -H argument (the value
 * ends at that quote).
 */
const curlHeaderPatterns = (name: string, value: (chars: string) => string) =>
  [
    new RegExp(
      `(?:-H|--header)[ \\t]{1,16}'${name}[ \\t]*:[ \\t]*${value(`[^'\\r\\n]`)}`,
      "gi",
    ),
    new RegExp(
      `(?:-H|--header)[ \\t]{1,16}"${name}[ \\t]*:[ \\t]*${value(`[^"\\r\\n]`)}`,
      "gi",
    ),
  ] as const;

const headerPatterns = (name: string, value: (chars: string) => string) => [
  new RegExp(`^[ \\t]*${name}[ \\t]*:[ \\t]*${value("[^\\r\\n]")}`, "gim"),
  ...curlHeaderPatterns(name, value),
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
  (chars) => `(?<value>${chars}+)`,
);
const CREDENTIAL_NAME_EXACT = new RegExp(`^${CREDENTIAL_NAME}$`, "i");
// Superset pre-filter for CREDENTIAL_NAME keywords so texts with no credential
// words skip the 7 CREDENTIAL_NAME regex passes.
const HAS_CREDENTIAL_KEYWORD =
  /token|secret|pass|pwd|api[_-]?key|jwt|bearer|sess|credential|private[_-]?key|signature|auth/i;
const HAS_CURL_HEADER_FLAG = /(?:-H|--header)[ \t]/i;
const HAS_AUTHORIZATION = /authorization/i;
const HAS_COOKIE = /cookie/i;
const HAS_SET_COOKIE = /set-cookie/i;
const HAS_CONTENT_DISPOSITION = /content-disposition/i;
// Raw line-start header name matcher avoiding prefix backtracking on lines
// whose header name does not match CREDENTIAL_NAME. Matches only the name
// prefix so a non-credential header never consumes past U+2028/U+2029, while a
// credential header reads its full [^\r\n]+ value via sticky LINE_REST.
// Min keyword length is 3 ("pwd"/"jwt"); max is 64 + "authorization"(13) + 64 = 141.
const TOKEN_HEADER_LINE = new RegExp(
  String.raw`^[ \t]*(?<name>[A-Za-z0-9_.-]{3,141})[ \t]*:[ \t]*`,
  "gm",
);
const LINE_REST = /[^\r\n]+/y;

const [TOKEN_CURL_SINGLE_HEADER, TOKEN_CURL_DOUBLE_HEADER] = curlHeaderPatterns(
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
// Query strings, OAuth fragments, form bodies and "name=value" in prose. A
// bare value ends at "&", "#", ";" or whitespace.
const FORM_FIELD = new RegExp(
  `(?:^|[?&#;\\s])(?<name>${CREDENTIAL_NAME})=(?:"(?<double>[^"\\r\\n]{1,16384})"|'(?<single>[^'\\r\\n]{1,16384})'|(?<value>[^&\\s#;"]{1,16384}))`,
  "gim",
);
// GraphQL arguments and other unquoted keys: password: "value".
const INLINE_ARGUMENT = new RegExp(
  `(?:^|[\\s({,])(?<name>${CREDENTIAL_NAME})[ \\t]{0,16}:[ \\t]{0,16}"(?<value>(?:[^"\\\\\\r\\n]|\\\\.){1,16384})"`,
  "gim",
);
// A multipart/form-data part: its headers, a blank line, then the value.
const MULTIPART_FIELD = new RegExp(
  String.raw`content-disposition:[ \t]*form-data[^\r\n]{0,256}?;[ \t]*name="(?<name>${CREDENTIAL_NAME})"[^\r\n]{0,256}\r?\n(?:[^\r\n]{1,256}\r?\n){0,8}\r?\n(?<value>[^\r\n]{1,16384})`,
  "gi",
);
const URL_USERINFO = new RegExp(
  String.raw`\bhttps?://[^\s/?#@:'"<>]{0,256}:(?<value>[^\s/?#@"<>]{1,256})@`,
  "gi",
);
// A username alone often carries a token (https://<token>@host). A plain
// name does not, so only token-like usernames count.
const URL_USERNAME = new RegExp(
  String.raw`\bhttps?://(?<value>[^\s/?#@:'"<>]{1,256})@`,
  "gi",
);
const TOKEN_LIKE_USERNAME = /[0-9_]/;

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

/** A value without one pair of matching outer quotes. */
const unquote = (value: string) =>
  value.length >= 2 &&
  (value[0] === '"' || value[0] === "'") &&
  value[value.length - 1] === value[0]
    ? value.slice(1, -1)
    : value;

/** The value of a "name=value" cookie pair, if it has one. */
const cookieValue = (pair: string) => {
  const separator = pair.indexOf("=");
  return separator > 0 ? pair.slice(separator + 1) : undefined;
};

/** The password of a Basic authorization value, if it decodes to user:pass. */
const basicPassword = (value: string): string | undefined => {
  const encoded = unquote(value.trim());
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    return undefined;
  }
  let decoded: string;
  try {
    const binary = atob(encoded);
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(binary, (char) => char.charCodeAt(0)),
    );
  } catch {
    return undefined;
  }
  const separator = decoded.indexOf(":");
  if (separator < 0 || /[\x00-\x1f\x7f]/.test(decoded)) return undefined;
  return decoded.slice(separator + 1);
};

/**
 * Values in credential positions, deduplicated, in order of first
 * appearance. Placeholders such as `<USER_A_SESSION>` are skipped. Outer
 * quotes are not part of a value, and a percent-encoded value also counts in
 * its decoded form, so an unquoted or decoded echo is still found.
 */
export const collectCredentialValues = (text: string): string[] => {
  const hasColon = text.includes(":");
  const hasEquals = text.includes("=");
  if (!hasColon && !hasEquals) return [];

  const values = new Set<string>();
  const add = (raw: string | undefined) => {
    if (raw === undefined) return;
    const value = unquote(raw.trim());
    if (!isUsableValue(value)) return;
    values.add(value);
    if (/%[0-9A-Fa-f]{2}/.test(value)) {
      try {
        const decoded = decodeURIComponent(value);
        if (isUsableValue(decoded)) values.add(decoded);
      } catch {
        // Not valid percent-encoding: the value stands as written.
      }
    }
  };

  const hasSingle = hasColon && text.includes("'");
  const hasDouble = hasColon && text.includes('"');
  const hasCurl = (hasSingle || hasDouble) && HAS_CURL_HEADER_FLAG.test(text);
  const hasCurlSingle = hasCurl && hasSingle;
  const hasCurlDouble = hasCurl && hasDouble;

  const runHeaderGroup = (
    patterns: readonly RegExp[],
    visit: (groups: Record<string, string>) => void,
  ) => {
    for (const { groups } of text.matchAll(patterns[0])) visit(groups!);
    if (hasCurlSingle) {
      for (const { groups } of text.matchAll(patterns[1])) visit(groups!);
    }
    if (hasCurlDouble) {
      for (const { groups } of text.matchAll(patterns[2])) visit(groups!);
    }
  };

  if (hasColon && HAS_AUTHORIZATION.test(text)) {
    runHeaderGroup(AUTHORIZATION_HEADERS, (groups) => {
      const scheme = groups.scheme?.toLowerCase();
      if (scheme === "digest") {
        for (const param of groups.value.matchAll(DIGEST_PARAM)) {
          add(param.groups?.quoted ?? param.groups?.bare);
        }
      } else {
        add(groups.value);
        if (scheme === "basic") add(basicPassword(groups.value));
      }
    });
  }
  if (hasColon && HAS_COOKIE.test(text)) {
    runHeaderGroup(COOKIE_HEADERS, (groups) => {
      for (const pair of groups.value.split(";")) add(cookieValue(pair));
    });
  }
  // Only the first pair of a Set-Cookie is the cookie; the rest are
  // attributes.
  if (hasColon && HAS_SET_COOKIE.test(text)) {
    runHeaderGroup(SET_COOKIE_HEADERS, (groups) => {
      add(cookieValue(groups.value.split(";")[0]));
    });
  }

  if (HAS_CREDENTIAL_KEYWORD.test(text)) {
    const visitNamed = (
      groups: Record<string, string>,
      decodeJsonEscapes: boolean,
    ) => {
      const name = groups.name;
      if (/^(?:proxy-)?authorization$/i.test(name)) return;
      if (/^(?:set-)?cookie$/i.test(name)) return;
      if (DESCRIPTIVE_NAME.test(name)) return;
      const value = groups.double ?? groups.single ?? groups.value;
      add(value);
      // A JSON string or GraphQL argument may hold escapes; a response
      // echoes the decoded value.
      if (decodeJsonEscapes && value.includes("\\")) {
        try {
          add(JSON.parse(`"${value}"`));
        } catch {
          // Not a valid JSON string: the value stands as written.
        }
      }
    };

    if (hasColon) {
      TOKEN_HEADER_LINE.lastIndex = 0;
      for (let m; (m = TOKEN_HEADER_LINE.exec(text));) {
        const name = m.groups!.name;
        if (!CREDENTIAL_NAME_EXACT.test(name)) continue;
        LINE_REST.lastIndex = TOKEN_HEADER_LINE.lastIndex;
        const value = LINE_REST.exec(text)?.[0];
        if (value === undefined) continue;
        visitNamed({ name, value }, false);
        TOKEN_HEADER_LINE.lastIndex = LINE_REST.lastIndex;
      }
      if (hasCurlSingle) {
        for (const { groups } of text.matchAll(TOKEN_CURL_SINGLE_HEADER)) {
          visitNamed(groups!, false);
        }
      }
      if (hasCurlDouble) {
        for (const { groups } of text.matchAll(TOKEN_CURL_DOUBLE_HEADER)) {
          visitNamed(groups!, false);
        }
      }
      if (hasDouble) {
        for (const { groups } of text.matchAll(JSON_FIELD)) {
          visitNamed(groups!, true);
        }
      }
    }
    if (hasEquals) {
      for (const { groups } of text.matchAll(FORM_FIELD)) {
        visitNamed(groups!, false);
      }
    }
    if (hasColon && hasDouble) {
      for (const { groups } of text.matchAll(INLINE_ARGUMENT)) {
        visitNamed(groups!, true);
      }
      if (text.includes("\n") && HAS_CONTENT_DISPOSITION.test(text)) {
        for (const { groups } of text.matchAll(MULTIPART_FIELD)) {
          visitNamed(groups!, false);
        }
      }
    }
  }

  if (hasColon && text.includes("@") && text.includes("://")) {
    for (const { groups } of text.matchAll(URL_USERINFO)) add(groups?.value);
    for (const { groups } of text.matchAll(URL_USERNAME)) {
      if (TOKEN_LIKE_USERNAME.test(groups!.value)) add(groups!.value);
    }
  }
  return [...values];
};

const MIN_LIKELY_SECRET_CHARS = 32;
const MIN_ENTROPY_BITS_PER_CHAR = 4;
const UUID_EXACT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Reusable scratch buffers for ASCII Shannon entropy (single-threaded JS).
// Only slots recorded in OPAQUE_TOUCHED[0..distinct-1] are dirtied and reset
// before returning.
const OPAQUE_COUNTS = new Uint32Array(128);
const OPAQUE_TOUCHED = new Uint8Array(128);

// Callers pass runs of ASCII IS_OPAQUE characters (< 128).
const looksLikeOpaqueSecretSlice = (
  text: string,
  start: number,
  end: number,
): boolean => {
  const len = end - start;
  if (len < MIN_LIKELY_SECRET_CHARS) return false;
  if (text.charCodeAt(start) === 47) return false; // leading '/'

  let hasLower = false;
  let hasUpper = false;
  let hasDigit = false;
  let hasNonHex = false;
  let prevSlash = false;
  let distinct = 0;

  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 47) {
      if (prevSlash) {
        for (let k = 0; k < distinct; k++) OPAQUE_COUNTS[OPAQUE_TOUCHED[k]] = 0;
        return false;
      }
      prevSlash = true;
    } else {
      prevSlash = false;
    }
    if (c >= 97 && c <= 122) hasLower = true;
    else if (c >= 65 && c <= 90) hasUpper = true;
    else if (c >= 48 && c <= 57) hasDigit = true;
    if (IS_HEX[c] === 0) hasNonHex = true;

    const prevCount = OPAQUE_COUNTS[c];
    if (prevCount === 0) OPAQUE_TOUCHED[distinct++] = c;
    OPAQUE_COUNTS[c] = prevCount + 1;
  }

  // Since log2(15) = 3.907 < 4, fewer than 16 distinct characters can never
  // reach MIN_ENTROPY_BITS_PER_CHAR.
  let accepted = false;
  if (hasLower && hasUpper && hasDigit && hasNonHex && distinct >= 16) {
    if (
      len !== 36 ||
      text.charCodeAt(start + 8) !== 45 ||
      !UUID_EXACT.test(text.slice(start, end))
    ) {
      let entropy = 0;
      for (let k = 0; k < distinct; k++) {
        const p = OPAQUE_COUNTS[OPAQUE_TOUCHED[k]] / len;
        entropy -= p * Math.log2(p);
      }
      accepted = entropy >= MIN_ENTROPY_BITS_PER_CHAR;
    }
  }

  for (let k = 0; k < distinct; k++) OPAQUE_COUNTS[OPAQUE_TOUCHED[k]] = 0;
  return accepted;
};

/**
 * Boyer-Moore-style skip-32 scan for `[A-Za-z0-9+/_=-]{32,}` runs that pass
 * `looksLikeOpaqueSecretSlice`. Any non-opaque char at `j` within
 * `[i, i + 31]` proves no 32-char run can cross `j`, advancing `i = j + 1`.
 */
const findHighEntropySecrets = (
  text: string,
  visit: (start: number, end: number) => void,
) => {
  const len = text.length;
  let i = 0;
  while (i + MIN_LIKELY_SECRET_CHARS <= len) {
    let j = i + MIN_LIKELY_SECRET_CHARS - 1;
    while (j >= i) {
      const c = text.charCodeAt(j);
      if (c >= 128 || IS_OPAQUE[c] === 0) break;
      j--;
    }
    if (j >= i) {
      i = j + 1;
      continue;
    }
    let end = i + MIN_LIKELY_SECRET_CHARS;
    while (end < len) {
      const c = text.charCodeAt(end);
      if (c >= 128 || IS_OPAQUE[c] === 0) break;
      end++;
    }
    if (looksLikeOpaqueSecretSlice(text, i, end)) {
      visit(i, end);
    }
    i = end + 1;
  }
};

/**
 * Known values may hold this many characters in total. The flat trie stores
 * six Int32Arrays (~24 bytes/char steady-state, ~34 bytes/char build peak, plus
 * bounded dense transition tables), capping matcher memory around ~35 MB.
 */
export const MAX_KNOWN_VALUE_TOTAL_CHARS = 1_048_576;
/** Value occurrences one scan may visit, overlapping ones included. */
const MAX_VALUE_OCCURRENCES = 1_000_000;

/**
 * A fixed set of values to find in many texts. Build it once per report with
 * `createValueMatcher` and pass it to `findSecrets` for every field.
 */
export type ValueMatcher = {
  readonly values: readonly string[];
  has(value: string): boolean;
  /**
   * Every occurrence of each value, overlapping ones included, in one pass
   * over the text.
   */
  find(text: string, found: (start: number, value: string) => void): void;
};

const DENSE_PROMOTE_DEGREE = 4;
const MAX_DENSE_TABLES = 1024;

/**
 * An Aho-Corasick automaton over the values: one pass over a text finds
 * every value, however many share a prefix. Low-degree nodes use a flat
 * sibling list with zero per-node Map allocations; higher-degree branching
 * nodes (and root when branching) promote to a 128-entry ASCII lookup table.
 * Root is node 0 and every usable value has length >= 6, so 0 unambiguously
 * represents "none" across `firstChild`, `nextSibling`, `output`, `dictionary`,
 * `denseIdx`, and dense tables without `.fill(-1)` passes.
 * Throws SecretScanLimitError past MAX_KNOWN_VALUE_TOTAL_CHARS.
 */
export const createValueMatcher = (input: readonly string[]): ValueMatcher => {
  const values = [...new Set(input)].filter(isUsableValue);
  const lookup = new Set(values);
  let total = 0;
  let minLen = Number.POSITIVE_INFINITY;
  for (const value of values) {
    total += value.length;
    if (value.length < minLen) minLen = value.length;
  }
  if (total > MAX_KNOWN_VALUE_TOTAL_CHARS) {
    throw new SecretScanLimitError(
      `The known values hold more than ${MAX_KNOWN_VALUE_TOTAL_CHARS} characters.`,
    );
  }

  const capacity = total + 1;
  // 0 = none; >0 = child node id; <0 = promoted table tag (-1 - compactIdx)
  const firstChild = new Int32Array(capacity);
  const nextSibling = new Int32Array(capacity);
  const nodeChar = new Int32Array(capacity);
  // 0 = none; >0 = value index + 1
  const output = new Int32Array(capacity);
  // Build-only metadata (not retained by the returned matcher).
  const childCount = new Uint16Array(capacity);
  // 0 = not promoted; >0 = promoted table slot + 1
  const denseIdx = new Int32Array(capacity);
  const denseTables: Int32Array[] = [];
  const denseExtra: Array<Map<number, number> | undefined> = [];
  const overflowMaps: Map<number, number>[] = [];
  let nodes = 1;

  const promoteNode = (node: number) => {
    if (denseTables.length < MAX_DENSE_TABLES) {
      const idx = denseTables.length;
      const table = new Int32Array(128);
      let extra: Map<number, number> | undefined;
      for (let cur = firstChild[node]; cur > 0; cur = nextSibling[cur]) {
        const ch = nodeChar[cur];
        if (ch < 128) table[ch] = cur;
        else {
          if (!extra) extra = new Map();
          extra.set(ch, cur);
        }
      }
      denseTables.push(table);
      denseExtra.push(extra);
      denseIdx[node] = idx + 1;
    } else {
      const idx = MAX_DENSE_TABLES + overflowMaps.length;
      const map = new Map<number, number>();
      for (let cur = firstChild[node]; cur > 0; cur = nextSibling[cur]) {
        map.set(nodeChar[cur], cur);
      }
      overflowMaps.push(map);
      denseIdx[node] = idx + 1;
    }
  };

  const childBuild = (node: number, code: number): number => {
    const slot = denseIdx[node];
    if (slot > 0) {
      const idx = slot - 1;
      if (idx < MAX_DENSE_TABLES) {
        return code < 128
          ? denseTables[idx][code]
          : (denseExtra[idx]?.get(code) ?? 0);
      }
      return overflowMaps[idx - MAX_DENSE_TABLES].get(code) ?? 0;
    }
    for (let cur = firstChild[node]; cur > 0; cur = nextSibling[cur]) {
      if (nodeChar[cur] === code) return cur;
    }
    return 0;
  };

  const addChild = (node: number, code: number): number => {
    const next = nodes++;
    nodeChar[next] = code;
    nextSibling[next] = firstChild[node];
    firstChild[node] = next;
    const count = ++childCount[node];
    const slot = denseIdx[node];
    if (slot > 0) {
      const idx = slot - 1;
      if (idx < MAX_DENSE_TABLES) {
        if (code < 128) denseTables[idx][code] = next;
        else {
          let extra = denseExtra[idx];
          if (!extra) {
            extra = new Map();
            denseExtra[idx] = extra;
          }
          extra.set(code, next);
        }
      } else {
        overflowMaps[idx - MAX_DENSE_TABLES].set(code, next);
      }
    } else if (count >= DENSE_PROMOTE_DEGREE || (node === 0 && count >= 2)) {
      promoteNode(node);
    }
    return next;
  };

  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    let node = 0;
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      const next = childBuild(node, code);
      node = next > 0 ? next : addChild(node, code);
    }
    output[node] = index + 1;
  }

  // Failure links, breadth first: the longest proper suffix of a node's
  // string that is also in the trie. `dictionary` skips to the nearest one
  // that ends a value.
  const failure = new Int32Array(nodes);
  const dictionary = new Int32Array(nodes);
  const queue = new Int32Array(nodes);
  let tail = 0;
  for (let cur = firstChild[0]; cur > 0; cur = nextSibling[cur]) {
    queue[tail++] = cur;
  }
  for (let head = 0; head < tail; head++) {
    const parent = queue[head];
    for (let cur = firstChild[parent]; cur > 0; cur = nextSibling[cur]) {
      const code = nodeChar[cur];
      let state = failure[parent];
      let next = childBuild(state, code);
      while (next === 0 && state !== 0) {
        state = failure[state];
        next = childBuild(state, code);
      }
      failure[cur] = next;
      dictionary[cur] = output[next] > 0 ? next : dictionary[next];
      queue[tail++] = cur;
    }
  }

  // Detect a single-child prefix shared by every value (e.g. "eyJhbG" across
  // 2,000 JWTs) so `find` can jump straight to occurrences via `indexOf`.
  let commonNode = 0;
  let commonLen = 0;
  if (values.length > 0) {
    while (childCount[commonNode] === 1 && output[commonNode] === 0) {
      commonNode = firstChild[commonNode];
      commonLen++;
    }
  }
  // Promote the branch node at the end of a non-self-overlapping common
  // prefix even when it has fewer than DENSE_PROMOTE_DEGREE children so
  // `commonSimpleSkip` can reject non-matching trailing characters in O(1).
  if (
    commonLen > 0 &&
    output[commonNode] === 0 &&
    dictionary[commonNode] === 0 &&
    failure[commonNode] === 0 &&
    childCount[commonNode] > 0 &&
    denseIdx[commonNode] === 0 &&
    denseTables.length < MAX_DENSE_TABLES
  ) {
    promoteNode(commonNode);
  }
  const commonPrefix = commonLen > 0 ? values[0].slice(0, commonLen) : "";
  const firstCommonChar = commonLen > 0 ? commonPrefix.charCodeAt(0) : -1;
  const commonSlot = denseIdx[commonNode];
  const commonAsciiTable =
    commonLen > 0 && commonSlot > 0 && commonSlot - 1 < MAX_DENSE_TABLES
      ? denseTables[commonSlot - 1]
      : undefined;
  const commonSimpleSkip =
    commonLen > 0 &&
    commonAsciiTable !== undefined &&
    output[commonNode] === 0 &&
    dictionary[commonNode] === 0 &&
    failure[commonNode] === 0;
  const rootSlot = denseIdx[0];
  const rootAsciiTable =
    commonLen === 0 &&
    rootSlot > 0 &&
    rootSlot - 1 < MAX_DENSE_TABLES &&
    denseExtra[rootSlot - 1] === undefined
      ? denseTables[rootSlot - 1]
      : undefined;

  // Compact lookup tags into `firstChild` so `denseIdx` and `childCount` are
  // not retained by the returned closure.
  const denseCount = denseTables.length;
  for (let u = 0; u < nodes; u++) {
    const slot = denseIdx[u];
    if (slot > 0) {
      const idx = slot - 1;
      const compactIdx =
        idx < MAX_DENSE_TABLES ? idx : denseCount + (idx - MAX_DENSE_TABLES);
      firstChild[u] = -1 - compactIdx;
    }
  }

  const child = (node: number, code: number): number => {
    const fc = firstChild[node];
    if (fc > 0) {
      for (let cur = fc; cur > 0; cur = nextSibling[cur]) {
        if (nodeChar[cur] === code) return cur;
      }
      return 0;
    }
    if (fc === 0) return 0;
    const idx = -1 - fc;
    if (idx < denseCount) {
      return code < 128
        ? denseTables[idx][code]
        : (denseExtra[idx]?.get(code) ?? 0);
    }
    return overflowMaps[idx - denseCount].get(code) ?? 0;
  };

  const lengths = values.map((value) => value.length);
  return {
    values,
    has: (value) => lookup.has(value),
    find: (text, found) => {
      const len = text.length;
      if (values.length === 0 || len < minLen) return;
      let state = 0;
      let visited = 0;
      for (let i = 0; i < len; i++) {
        if (state === 0) {
          if (commonLen > 0) {
            if (commonSimpleSkip) {
              let search = i;
              let matchedPos = -1;
              while (search < len) {
                const pos = text.indexOf(commonPrefix, search);
                if (pos < 0) return;
                const nextIdx = pos + commonLen;
                if (nextIdx >= len) return;
                const nextCode = text.charCodeAt(nextIdx);
                if (nextCode < 128 && commonAsciiTable![nextCode] === 0) {
                  search = nextCode === firstCommonChar ? nextIdx : nextIdx + 1;
                  continue;
                }
                matchedPos = pos;
                break;
              }
              if (matchedPos < 0) return;
              state = commonNode;
              i = matchedPos + commonLen - 1;
              continue;
            }
            const pos = text.indexOf(commonPrefix, i);
            if (pos < 0) return;
            state = commonNode;
            i = pos + commonLen - 1;
            for (
              let node = output[state] > 0 ? state : dictionary[state];
              node > 0;
              node = dictionary[node]
            ) {
              if (++visited > MAX_VALUE_OCCURRENCES) {
                throw new SecretScanLimitError(
                  `More than ${MAX_VALUE_OCCURRENCES} known-value occurrences.`,
                );
              }
              const index = output[node] - 1;
              found(i + 1 - lengths[index], values[index]);
            }
            continue;
          }
          if (rootAsciiTable !== undefined) {
            let next = 0;
            while (i < len) {
              const code = text.charCodeAt(i);
              if (code < 128) {
                next = rootAsciiTable[code];
                if (next > 0) break;
              }
              i++;
            }
            if (i >= len) return;
            state = next;
            for (
              let node = output[state] > 0 ? state : dictionary[state];
              node > 0;
              node = dictionary[node]
            ) {
              if (++visited > MAX_VALUE_OCCURRENCES) {
                throw new SecretScanLimitError(
                  `More than ${MAX_VALUE_OCCURRENCES} known-value occurrences.`,
                );
              }
              const index = output[node] - 1;
              found(i + 1 - lengths[index], values[index]);
            }
            continue;
          }
        }

        const code = text.charCodeAt(i);
        let next = child(state, code);
        while (next === 0 && state !== 0) {
          state = failure[state];
          next = child(state, code);
        }
        state = next;
        for (
          let node = output[state] > 0 ? state : dictionary[state];
          node > 0;
          node = dictionary[node]
        ) {
          if (++visited > MAX_VALUE_OCCURRENCES) {
            throw new SecretScanLimitError(
              `More than ${MAX_VALUE_OCCURRENCES} known-value occurrences.`,
            );
          }
          const index = output[node] - 1;
          found(i + 1 - lengths[index], values[index]);
        }
      }
    },
  };
};

/**
 * Disjoint matches that cover the union of the candidates. Kinds take turns
 * in PRIORITY order: a kind keeps the parts of its candidates that nothing
 * already kept covers. Within a kind the earliest start comes first, then
 * the longest. A part keeps its candidate's whole value, so a secret reads
 * as the same placeholder however it was split. A likely secret is only a
 * guess about the whole string, so a part of one counts only if that part
 * still looks like a secret on its own.
 * Each pass is a linear sweep over lists sorted by start.
 */
const selectCovering = (
  text: string,
  candidates: SecretMatch[],
): SecretMatch[] => {
  if (candidates.length === 0) return [];
  const byKind = new Map<SecretKind, SecretMatch[]>();
  for (const candidate of candidates) {
    const list = byKind.get(candidate.kind);
    if (list) list.push(candidate);
    else byKind.set(candidate.kind, [candidate]);
  }

  let accepted: SecretMatch[] = [];
  for (const kind of PRIORITY) {
    const group = byKind.get(kind);
    if (!group) continue;
    group.sort((a, b) => a.start - b.start || b.end - a.end);
    // This kind's union, split where the value changes.
    const parts: SecretMatch[] = [];
    let covered = -1;
    for (const candidate of group) {
      if (candidate.end <= covered) continue;
      const start = Math.max(candidate.start, covered);
      const last = parts[parts.length - 1];
      if (last && last.end === start && last.value === candidate.value) {
        last.end = candidate.end;
      } else {
        parts.push({ ...candidate, start });
      }
      covered = candidate.end;
    }
    if (accepted.length === 0) {
      accepted = parts;
      continue;
    }
    // Minus what higher-priority kinds already cover.
    const fresh: SecretMatch[] = [];
    const keep = (part: SecretMatch, start: number, end: number) => {
      if (
        kind !== "high_entropy" ||
        (start === part.start && end === part.end)
      ) {
        fresh.push({ ...part, start, end });
        return;
      }
      if (looksLikeOpaqueSecretSlice(text, start, end)) {
        fresh.push({ ...part, start, end, value: text.slice(start, end) });
      }
    };
    let pointer = 0;
    for (const part of parts) {
      while (pointer < accepted.length && accepted[pointer].end <= part.start) {
        pointer++;
      }
      let from = part.start;
      for (
        let next = pointer;
        next < accepted.length && accepted[next].start < part.end;
        next++
      ) {
        if (accepted[next].start > from) {
          keep(part, from, accepted[next].start);
        }
        from = Math.max(from, accepted[next].end);
      }
      if (from < part.end) keep(part, from, part.end);
    }
    if (fresh.length === 0) continue;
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

export type FindSecretsOptions = {
  /**
   * Skip running `collectCredentialValues(text)` when the caller has already
   * collected every credential value from this exact unsliced `text` into
   * `known`.
   */
  skipLocalCredentials?: boolean;
};

/**
 * Every likely secret in `text`, sorted by position, without overlaps.
 * Where secrets overlap, the matches cover their union; a match then spans
 * only part of its `value`.
 * `known` holds credential values collected elsewhere in the same report,
 * as a list or as a matcher built once for the whole report; each of their
 * occurrences is a high-confidence hit.
 * Throws SecretScanLimitError past MAX_SECRET_CANDIDATES or the matcher's
 * limits.
 */
export const findSecrets = (
  text: string,
  known: readonly string[] | ValueMatcher = [],
  options?: FindSecretsOptions,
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
  findJwts(text, (start, end) => {
    push("jwt", "high", start, text.slice(start, end));
  });
  for (const { kind, pattern } of KNOWN_FORMAT_REGEXES) {
    for (const match of text.matchAll(pattern)) {
      push(kind, "high", match.index, match[0]);
    }
  }

  const matcher = Array.isArray(known)
    ? createValueMatcher(known)
    : (known as ValueMatcher);
  // Values in this text's own credential positions that the caller did not
  // know about; each value is in exactly one matcher.
  const local = options?.skipLocalCredentials
    ? []
    : collectCredentialValues(text).filter((value) => !matcher.has(value));
  const matchers =
    local.length > 0 ? [matcher, createValueMatcher(local)] : [matcher];
  for (const each of matchers) {
    each.find(text, (start, value) => push("credential", "high", start, value));
  }

  findHighEntropySecrets(text, (start, end) => {
    push("high_entropy", "low", start, text.slice(start, end));
  });

  return selectCovering(text, candidates);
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
