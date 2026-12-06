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
 * included) and inside a single- or double-quoted curl -H argument (the value
 * ends at that quote).
 */
const headerPatterns = (name: string, value: (chars: string) => string) => [
  new RegExp(`^[ \\t]*${name}[ \\t]*:[ \\t]*${value("[^\\r\\n]")}`, "gim"),
  new RegExp(
    `(?:-H|--header)[ \\t]{1,16}'${name}[ \\t]*:[ \\t]*${value(`[^'\\r\\n]`)}`,
    "gi",
  ),
  new RegExp(
    `(?:-H|--header)[ \\t]{1,16}"${name}[ \\t]*:[ \\t]*${value(`[^"\\r\\n]`)}`,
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
  (chars) => `(?<value>${chars}+)`,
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

  for (const pattern of AUTHORIZATION_HEADERS) {
    for (const { groups } of text.matchAll(pattern)) {
      const scheme = groups?.scheme?.toLowerCase();
      if (scheme === "digest") {
        for (const param of groups!.value.matchAll(DIGEST_PARAM)) {
          add(param.groups?.quoted ?? param.groups?.bare);
        }
      } else {
        add(groups?.value);
        if (scheme === "basic") add(basicPassword(groups!.value));
      }
    }
  }
  for (const pattern of COOKIE_HEADERS) {
    for (const { groups } of text.matchAll(pattern)) {
      for (const pair of groups!.value.split(";")) add(cookieValue(pair));
    }
  }
  // Only the first pair of a Set-Cookie is the cookie; the rest are
  // attributes.
  for (const pattern of SET_COOKIE_HEADERS) {
    for (const { groups } of text.matchAll(pattern)) {
      add(cookieValue(groups!.value.split(";")[0]));
    }
  }
  for (const pattern of [
    ...TOKEN_HEADERS,
    JSON_FIELD,
    FORM_FIELD,
    INLINE_ARGUMENT,
    MULTIPART_FIELD,
  ]) {
    for (const { groups } of text.matchAll(pattern)) {
      const name = groups!.name;
      if (/^(?:proxy-)?authorization$/i.test(name)) continue;
      if (/^(?:set-)?cookie$/i.test(name)) continue;
      if (DESCRIPTIVE_NAME.test(name)) continue;
      const value = groups!.double ?? groups!.single ?? groups!.value;
      add(value);
      // A JSON string or GraphQL argument may hold escapes; a response
      // echoes the decoded value.
      if (
        (pattern === JSON_FIELD || pattern === INLINE_ARGUMENT) &&
        value.includes("\\")
      ) {
        try {
          add(JSON.parse(`"${value}"`));
        } catch {
          // Not a valid JSON string: the value stands as written.
        }
      }
    }
  }
  for (const { groups } of text.matchAll(URL_USERINFO)) add(groups?.value);
  for (const { groups } of text.matchAll(URL_USERNAME)) {
    if (TOKEN_LIKE_USERNAME.test(groups!.value)) add(groups!.value);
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

const MIN_LIKELY_SECRET_CHARS = 32;
const HIGH_ENTROPY_CANDIDATE = new RegExp(
  `[A-Za-z0-9+/_=-]{${MIN_LIKELY_SECRET_CHARS},}`,
  "g",
);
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
 * Known values may hold this many characters in total. The matcher uses
 * about 20 bytes per character, so this bounds it near 20 MB.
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

const NO_CHILD = -1;
const MANY_CHILDREN = -2;

/**
 * An Aho-Corasick automaton over the values: one pass over a text finds
 * every value, however many share a prefix. A trie node keeps its only
 * child inline; the few nodes where values diverge keep a Map.
 * Throws SecretScanLimitError past MAX_KNOWN_VALUE_TOTAL_CHARS.
 */
export const createValueMatcher = (input: readonly string[]): ValueMatcher => {
  const values = [...new Set(input)].filter(isUsableValue);
  const lookup = new Set(values);
  let total = 0;
  for (const value of values) total += value.length;
  if (total > MAX_KNOWN_VALUE_TOTAL_CHARS) {
    throw new SecretScanLimitError(
      `The known values hold more than ${MAX_KNOWN_VALUE_TOTAL_CHARS} characters.`,
    );
  }

  const capacity = total + 1;
  const edgeChar = new Int32Array(capacity).fill(NO_CHILD);
  const edgeNext = new Int32Array(capacity);
  const branches = new Map<number, Map<number, number>>();
  const output = new Int32Array(capacity).fill(-1);
  let nodes = 1;

  const child = (node: number, code: number): number => {
    const char = edgeChar[node];
    if (char === code) return edgeNext[node];
    if (char === MANY_CHILDREN) return branches.get(node)!.get(code) ?? -1;
    return -1;
  };
  const addChild = (node: number, code: number): number => {
    const next = nodes++;
    const char = edgeChar[node];
    if (char === NO_CHILD) {
      edgeChar[node] = code;
      edgeNext[node] = next;
    } else {
      let map = branches.get(node);
      if (!map) {
        map = new Map([[char, edgeNext[node]]]);
        branches.set(node, map);
        edgeChar[node] = MANY_CHILDREN;
      }
      map.set(code, next);
    }
    return next;
  };
  const forEachChild = (
    node: number,
    visit: (code: number, next: number) => void,
  ) => {
    const char = edgeChar[node];
    if (char >= 0) visit(char, edgeNext[node]);
    else if (char === MANY_CHILDREN) {
      branches.get(node)!.forEach((next, code) => visit(code, next));
    }
  };

  values.forEach((value, index) => {
    let node = 0;
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      const next = child(node, code);
      node = next >= 0 ? next : addChild(node, code);
    }
    output[node] = index;
  });

  // Failure links, breadth first: the longest proper suffix of a node's
  // string that is also in the trie. `dictionary` skips to the nearest one
  // that ends a value.
  const failure = new Int32Array(nodes);
  const dictionary = new Int32Array(nodes).fill(-1);
  const queue = new Int32Array(nodes);
  let tail = 0;
  const link = (parent: number, code: number, node: number) => {
    if (parent !== 0) {
      let state = failure[parent];
      let next = child(state, code);
      while (next < 0 && state !== 0) {
        state = failure[state];
        next = child(state, code);
      }
      failure[node] = next >= 0 ? next : 0;
    }
    const suffix = failure[node];
    dictionary[node] = output[suffix] >= 0 ? suffix : dictionary[suffix];
    queue[tail++] = node;
  };
  forEachChild(0, (code, node) => link(0, code, node));
  for (let head = 0; head < tail; head++) {
    const parent = queue[head];
    forEachChild(parent, (code, node) => link(parent, code, node));
  }

  const lengths = values.map((value) => value.length);
  return {
    values,
    has: (value) => lookup.has(value),
    find: (text, found) => {
      if (values.length === 0) return;
      let state = 0;
      let visited = 0;
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        let next = child(state, code);
        while (next < 0 && state !== 0) {
          state = failure[state];
          next = child(state, code);
        }
        state = next >= 0 ? next : 0;
        for (
          let node = output[state] >= 0 ? state : dictionary[state];
          node >= 0;
          node = dictionary[node]
        ) {
          if (++visited > MAX_VALUE_OCCURRENCES) {
            throw new SecretScanLimitError(
              `More than ${MAX_VALUE_OCCURRENCES} known-value occurrences.`,
            );
          }
          const index = output[node];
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
  let accepted: SecretMatch[] = [];
  for (const kind of PRIORITY) {
    const group = candidates
      .filter((candidate) => candidate.kind === kind)
      .sort((a, b) => a.start - b.start || b.end - a.end);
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
      const value = text.slice(start, end);
      if (
        value.length >= MIN_LIKELY_SECRET_CHARS &&
        looksLikeOpaqueSecret(value)
      ) {
        fresh.push({ ...part, start, end, value });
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

  const matcher = Array.isArray(known)
    ? createValueMatcher(known)
    : (known as ValueMatcher);
  // Values in this text's own credential positions that the caller did not
  // know about; each value is in exactly one matcher.
  const local = collectCredentialValues(text).filter(
    (value) => !matcher.has(value),
  );
  const matchers =
    local.length > 0 ? [matcher, createValueMatcher(local)] : [matcher];
  for (const each of matchers) {
    each.find(text, (start, value) => push("credential", "high", start, value));
  }

  for (const match of text.matchAll(HIGH_ENTROPY_CANDIDATE)) {
    if (looksLikeOpaqueSecret(match[0])) {
      push("high_entropy", "low", match.index, match[0]);
    }
  }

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
