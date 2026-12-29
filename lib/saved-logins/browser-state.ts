import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { SAVED_LOGIN_MAX_PLAINTEXT_BYTES } from "../../convex/lib/savedLoginEnvelope";

/**
 * agent-browser 0.39.3 state files, as its daemon writes and reads them:
 * nonce (12) | AES-256-GCM ciphertext | tag (16), keyed by sha256 of the
 * daemon's key string. Worker memory only; nothing here logs a value.
 */
export type BrowserCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  size?: number;
  httpOnly: boolean;
  secure: boolean;
  session?: boolean;
  sameSite?: string;
};
export type BrowserStorageItem = { name: string; value: string };
export type BrowserOriginState = {
  origin: string;
  localStorage: BrowserStorageItem[];
  sessionStorage: BrowserStorageItem[];
};
export type BrowserState = {
  cookies: BrowserCookie[];
  origins: BrowserOriginState[];
};

export type SavedLoginStateErrorCode =
  "nothing_to_save" | "too_large" | "unavailable" | "failed";

export class SavedLoginStateError extends Error {
  constructor(
    readonly code: SavedLoginStateErrorCode,
    /** The export command's exit code, for the run log only. */
    readonly exitCode?: number,
  ) {
    super(`Saved login state refused: ${code}`);
    this.name = "SavedLoginStateError";
  }
}

const MAX_COOKIES = 500;
const MAX_DROPPED_DOMAINS = 20;
const COOKIE_DOMAIN = /^\.?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i;

const daemonKey = (key: string) =>
  createHash("sha256").update(key, "utf8").digest();

export function openAgentBrowserState(bytes: Buffer, key: string): unknown {
  try {
    if (bytes.length < 12 + 16) throw new Error();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      daemonKey(key),
      bytes.subarray(0, 12),
    );
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    const json = Buffer.concat([
      decipher.update(bytes.subarray(12, bytes.length - 16)),
      decipher.final(),
    ]).toString("utf8");
    return JSON.parse(json);
  } catch {
    throw new SavedLoginStateError("failed");
  }
}

export function sealAgentBrowserState(state: BrowserState, key: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", daemonKey(key), nonce);
  const body = Buffer.concat([
    cipher.update(JSON.stringify(state), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readCookie(raw: unknown): BrowserCookie {
  if (
    !isRecord(raw) ||
    typeof raw.name !== "string" ||
    typeof raw.value !== "string" ||
    typeof raw.domain !== "string" ||
    !raw.domain ||
    typeof raw.path !== "string" ||
    typeof raw.expires !== "number" ||
    typeof raw.httpOnly !== "boolean" ||
    typeof raw.secure !== "boolean" ||
    (raw.size !== undefined && typeof raw.size !== "number") ||
    (raw.session !== undefined && typeof raw.session !== "boolean") ||
    (raw.sameSite !== undefined && typeof raw.sameSite !== "string")
  ) {
    throw new SavedLoginStateError("failed");
  }
  return {
    name: raw.name,
    value: raw.value,
    domain: raw.domain,
    path: raw.path,
    expires: raw.expires,
    ...(raw.size !== undefined ? { size: raw.size } : {}),
    httpOnly: raw.httpOnly,
    secure: raw.secure,
    ...(raw.session !== undefined ? { session: raw.session } : {}),
    ...(raw.sameSite !== undefined ? { sameSite: raw.sameSite } : {}),
  };
}

function readItems(raw: unknown): BrowserStorageItem[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new SavedLoginStateError("failed");
  return raw.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.name !== "string" ||
      typeof item.value !== "string"
    )
      throw new SavedLoginStateError("failed");
    return { name: item.name, value: item.value };
  });
}

/** A cookie reaches a host as the browser decides: exact for host-only, suffix for Domain. */
function cookieReaches(domain: string, host: string) {
  const cookieDomain = domain.toLowerCase();
  if (!cookieDomain.startsWith(".")) return cookieDomain === host;
  const base = cookieDomain.slice(1);
  return host === base || host.endsWith(`.${base}`);
}

/**
 * Names of the cookies a page needs to stay signed in: the HttpOnly ones that
 * reach every path of its host, or all of those when a site uses no HttpOnly.
 */
export function signInCookieNames(state: BrowserState, url: string) {
  const host = new URL(url).hostname.toLowerCase();
  const reaching = state.cookies.filter(
    (cookie) => cookie.path === "/" && cookieReaches(cookie.domain, host),
  );
  const httpOnly = reaching.filter((cookie) => cookie.httpOnly);
  return [
    ...new Set(
      (httpOnly.length ? httpOnly : reaching).map((cookie) => cookie.name),
    ),
  ];
}

export type FilteredBrowserState = {
  state: BrowserState;
  plaintext: string;
  cookieCount: number;
  storageOriginCount: number;
  stateBytes: number;
  /** Domains only, so the user can add a missing origin. Never values. */
  droppedCookieDomains: string[];
};

/**
 * Keep only what the listed origins need: unexpired cookies that reach a
 * listed host and localStorage of listed origins. sessionStorage is always
 * dropped (it belongs to one tab). IndexedDB is never in the file, so apps
 * that keep their session there restore logged out.
 */
export function filterBrowserState(
  raw: unknown,
  origins: string[],
  now = Date.now(),
): FilteredBrowserState {
  if (
    !isRecord(raw) ||
    !Array.isArray(raw.cookies) ||
    (raw.origins !== undefined && !Array.isArray(raw.origins))
  )
    throw new SavedLoginStateError("failed");
  const hosts = origins.map((origin) => new URL(origin).hostname.toLowerCase());
  const listed = new Set(origins);
  const cookies: BrowserCookie[] = [];
  const dropped = new Set<string>();
  for (const entry of raw.cookies) {
    const cookie = readCookie(entry);
    if (cookie.expires > 0 && cookie.expires * 1000 <= now) continue;
    if (hosts.some((host) => cookieReaches(cookie.domain, host))) {
      cookies.push(cookie);
    } else if (
      dropped.size < MAX_DROPPED_DOMAINS &&
      cookie.domain.length <= 253 &&
      COOKIE_DOMAIN.test(cookie.domain)
    ) {
      dropped.add(cookie.domain.toLowerCase());
    }
  }
  const kept: BrowserOriginState[] = [];
  for (const entry of (raw.origins ?? []) as unknown[]) {
    if (!isRecord(entry) || typeof entry.origin !== "string")
      throw new SavedLoginStateError("failed");
    const localStorage = readItems(entry.localStorage);
    readItems(entry.sessionStorage);
    if (listed.has(entry.origin) && localStorage.length > 0)
      kept.push({ origin: entry.origin, localStorage, sessionStorage: [] });
  }
  if (cookies.length === 0 && kept.length === 0)
    throw new SavedLoginStateError("nothing_to_save");
  if (cookies.length > MAX_COOKIES) throw new SavedLoginStateError("too_large");
  const state = { cookies, origins: kept };
  const plaintext = JSON.stringify(state);
  const stateBytes = Buffer.byteLength(plaintext, "utf8");
  if (stateBytes > SAVED_LOGIN_MAX_PLAINTEXT_BYTES)
    throw new SavedLoginStateError("too_large");
  return {
    state,
    plaintext,
    cookieCount: cookies.length,
    storageOriginCount: kept.length,
    stateBytes,
    droppedCookieDomains: [...dropped],
  };
}

const MAX_JSON_PARSE_DEPTH = 6;
const JSON_CANDIDATE = /^\s*[[{"]/;
const MIN_SECRET_LENGTH = 4;

// Literal sentinel strings that appear when an app clears or flags a storage
// key (e.g. localStorage.setItem("token", "null"), auth: "true"); never mask
// these globally even under a secret key name.
const SENTINEL_NON_SECRETS = new Set([
  "empty",
  "false",
  "none",
  "null",
  "true",
  "undefined",
]);

// Ordinary words that appear in app state and tool results; never mask them
// when there is no explicit credential key or HttpOnly cookie context.
const NON_SECRET_WORDS = new Set([
  ...SENTINEL_NON_SECRETS,
  "active",
  "admin",
  "anonymous",
  "auto",
  "basic",
  "bearer",
  "closed",
  "cookie",
  "dark",
  "default",
  "digest",
  "disabled",
  "enabled",
  "error",
  "expired",
  "failed",
  "guest",
  "inactive",
  "invalid",
  "light",
  "logged_in",
  "logged_out",
  "member",
  "missing",
  "open",
  "owner",
  "paid",
  "password",
  "pending",
  "private",
  "public",
  "secret",
  "session",
  "success",
  "system",
  "token",
  "unknown",
  "unpaid",
  "user",
  "valid",
  "verified",
]);

/** Splits camelCase, snake_case, kebab-case, dots and colons into lowercase segments. */
const keySegments = (key: string): string[] =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const SECRET_SEGMENTS = new Set([
  "access",
  "apikey",
  "auth",
  "authorization",
  "bearer",
  "cookie",
  "cookies",
  "cred",
  "credential",
  "credentials",
  "csrf",
  "grant",
  "jwt",
  "nonce",
  "oauth",
  "pass",
  "passwd",
  "password",
  "pwd",
  "refresh",
  "secret",
  "secrets",
  "sess",
  "sessid",
  "session",
  "sessionid",
  "sid",
  "sig",
  "signature",
  "sso",
  "ticket",
  "tok",
  "token",
  "tokens",
  "xsrf",
]);

// Compound names like api_key, private_key, access_key, signing_key.
const SECRET_KEY_PAIRS = new Set([
  "access",
  "api",
  "auth",
  "client",
  "encryption",
  "master",
  "private",
  "secret",
  "session",
  "signing",
]);

// Trailing metadata segments describe a credential rather than hold one
// (e.g. token_type, expires_at, auth_method, session_status, password_hint,
// cookie_consent, session_flag).
const DESCRIPTIVE_TAIL_SEGMENTS = new Set([
  "alg",
  "algorithm",
  "at",
  "audience",
  "banner",
  "choice",
  "choices",
  "consent",
  "count",
  "created",
  "date",
  "description",
  "enabled",
  "endpoint",
  "error",
  "expire",
  "expired",
  "expires",
  "expiry",
  "flag",
  "flags",
  "format",
  "header",
  "hint",
  "in",
  "issuer",
  "label",
  "length",
  "max",
  "message",
  "method",
  "methods",
  "min",
  "mode",
  "ms",
  "name",
  "names",
  "notice",
  "policy",
  "pref",
  "preference",
  "preferences",
  "prefix",
  "prefs",
  "provider",
  "required",
  "scope",
  "scopes",
  "sec",
  "seconds",
  "setting",
  "settings",
  "state",
  "status",
  "time",
  "timestamp",
  "title",
  "ttl",
  "type",
  "types",
  "updated",
  "uri",
  "url",
  "version",
]);

/**
 * True when a cookie or field name indicates a credential (token, session,
 * password, secret, auth, api_key, etc.) rather than metadata about one.
 */
export function isSecretKeyName(key: string | undefined): boolean {
  if (!key) return false;
  const segments = keySegments(key);
  if (!segments.length) return false;
  const last = segments[segments.length - 1];
  if (DESCRIPTIVE_TAIL_SEGMENTS.has(last)) return false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (SECRET_SEGMENTS.has(seg)) return true;
    if (seg === "key" && i > 0 && SECRET_KEY_PAIRS.has(segments[i - 1])) {
      return true;
    }
    // Common joined cookie/field names such as jsessionid, phpsessid, xsrftoken.
    if (
      seg.endsWith("token") ||
      seg.endsWith("secret") ||
      seg.endsWith("passwd") ||
      seg.endsWith("password") ||
      seg.endsWith("sessid") ||
      seg.endsWith("sessionid") ||
      seg.endsWith("apikey")
    ) {
      return true;
    }
  }
  return false;
}

const KNOWN_SECRET_FORMAT =
  /^(?:eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|(?:Bearer|Basic|Token)\s+\S{8,}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)/;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?.*)?$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const URL_OR_PATH_PATTERN = /^(?:https?:\/\/|wss?:\/\/|\/)/i;
const PURE_HEX_PATTERN = /^[0-9a-f]{32,}$/i;
const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9+/_=~.-]{24,}$/;
const UNHYPHENATED_TOKEN_PATTERN = /^[A-Za-z0-9+/_=]{24,}$/;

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

/**
 * True when an unlabelled string looks like a secret: a known token/key format,
 * a 32+ char high-entropy hex token, or a 24+ char random high-entropy token.
 * Normal app data (names, invoice IDs, UUIDs, URLs, dates, status words) is
 * left alone so the Agent can inspect and compare accounts.
 */
export function looksLikeSecretValue(raw: string): boolean {
  const value = raw.trim();
  if (value.length < MIN_SECRET_LENGTH) return false;
  if (KNOWN_SECRET_FORMAT.test(value)) return true;
  if (/\s/.test(value)) return false;
  if (
    UUID_PATTERN.test(value) ||
    ISO_DATE_PATTERN.test(value) ||
    EMAIL_PATTERN.test(value) ||
    URL_OR_PATH_PATTERN.test(value)
  ) {
    return false;
  }
  if (PURE_HEX_PATTERN.test(value)) {
    return shannonEntropy(value) >= 3.2;
  }
  if (!OPAQUE_TOKEN_PATTERN.test(value)) return false;
  const hasLower = /[a-z]/.test(value);
  const hasUpper = /[A-Z]/.test(value);
  const hasDigit = /[0-9]/.test(value);
  const classes = Number(hasLower) + Number(hasUpper) + Number(hasDigit);
  if (classes === 3) return shannonEntropy(value) >= 4.0;
  if (classes >= 2 && UNHYPHENATED_TOKEN_PATTERN.test(value)) {
    return shannonEntropy(value) >= 4.0;
  }
  return false;
}

// Generic child keys that carry a secret when their direct parent is a secret
// container (e.g. { session: { id: "..." } }, { token: { value: "..." } }).
const VALUE_HOLDER_CHILD_KEYS = new Set(["code", "hash", "id", "key", "value"]);

const isUsableSecret = (
  value: string,
  key: string | undefined,
  forceSecret: boolean,
  parentSecret: boolean,
): boolean => {
  const trimmed = value.trim();
  if (trimmed.length < MIN_SECRET_LENGTH) return false;
  const lower = trimmed.toLowerCase();
  if (SENTINEL_NON_SECRETS.has(lower)) return false;
  if (forceSecret || isSecretKeyName(key)) return true;
  if (parentSecret && key && VALUE_HOLDER_CHILD_KEYS.has(key.toLowerCase())) {
    return true;
  }
  if (NON_SECRET_WORDS.has(lower)) return false;
  return looksLikeSecretValue(trimmed);
};

function secretLeaves(
  raw: string,
  key: string | undefined,
  forceSecret: boolean,
  into: string[],
) {
  // Walk each JSON-decoded tree iteratively under a parse-depth bound.
  // A JSON container stored under a secret key (e.g. localStorage["auth"])
  // evaluates each child property by its own field name so ordinary fields
  // like user names, invoice IDs, "paid" or "success" are not masked.
  const pending: {
    value: unknown;
    key: string | undefined;
    forceSecret: boolean;
    parentSecret: boolean;
    parseDepth: number;
  }[] = [{ value: raw, key, forceSecret, parentSecret: false, parseDepth: 0 }];

  while (pending.length) {
    const item = pending.pop()!;
    const { value, parseDepth } = item;
    if (typeof value === "string") {
      if (parseDepth < MAX_JSON_PARSE_DEPTH && JSON_CANDIDATE.test(value)) {
        try {
          const parsed: unknown = JSON.parse(value);
          if (parsed !== null && typeof parsed === "object") {
            // Keep the raw top-level HttpOnly cookie value as well so cookies
            // containing non-string JSON payloads (e.g. "[123456789]") stay masked.
            if (
              item.forceSecret &&
              parseDepth === 0 &&
              isUsableSecret(value, item.key, true, false)
            ) {
              into.push(value);
            }
            pending.push({
              value: parsed,
              key: item.key,
              forceSecret: item.forceSecret,
              parentSecret: false,
              parseDepth: parseDepth + 1,
            });
            continue;
          }
          if (typeof parsed === "string") {
            if (
              isUsableSecret(
                parsed,
                item.key,
                item.forceSecret,
                item.parentSecret,
              )
            ) {
              into.push(parsed);
            }
            pending.push({
              value: parsed,
              key: item.key,
              forceSecret: item.forceSecret,
              parentSecret: item.parentSecret,
              parseDepth: parseDepth + 1,
            });
            continue;
          }
        } catch {
          // Not JSON; fall through and evaluate as a plain string.
        }
      }
      if (
        isUsableSecret(value, item.key, item.forceSecret, item.parentSecret)
      ) {
        into.push(value);
        // For "Bearer <token>" style strings, also mask the bare token.
        const schemeMatch = /^(?:Bearer|Basic|Token)\s+(\S{8,})$/i.exec(
          value.trim(),
        );
        if (schemeMatch) into.push(schemeMatch[1]);
      }
    } else if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) {
        const element = value[i];
        pending.push({
          value: element,
          // Keep the array's key only for primitive elements (e.g. tokens: [...]),
          // never for objects inside an array (e.g. invoices: [{ status: "paid" }]).
          key:
            element !== null && typeof element === "object"
              ? undefined
              : item.key,
          forceSecret: false,
          parentSecret: false,
          parseDepth,
        });
      }
    } else if (value !== null && typeof value === "object") {
      const childParentSecret = item.forceSecret || isSecretKeyName(item.key);
      const entries = Object.entries(value);
      for (let i = entries.length - 1; i >= 0; i--) {
        const [fieldKey, fieldValue] = entries[i];
        pending.push({
          value: fieldValue,
          key: fieldKey,
          forceSecret: false,
          parentSecret: childParentSecret,
          parseDepth,
        });
      }
    }
  }
}

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
const nameOf = (item: unknown) => {
  const name = (item as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : undefined;
};
const valueOf = (item: unknown) => {
  const value = (item as { value?: unknown } | null)?.value;
  return typeof value === "string" ? value : undefined;
};

/**
 * Secret-like values in a browser state of any shape, for the run's redactor:
 * HttpOnly cookies, secret-named cookies/storage fields (token, session,
 * password, etc.), and unlabelled high-entropy or known-format secrets, with
 * JSON string leaves decoded under a depth bound. Ordinary app data (names,
 * invoice IDs, status words like "paid" or "success") is skipped.
 */
export function browserStateValues(state: unknown): string[] {
  const raw = state as { cookies?: unknown; origins?: unknown } | null;
  const values: string[] = [];
  for (const cookie of listOf(raw?.cookies)) {
    const value = valueOf(cookie);
    if (value === undefined) continue;
    const httpOnly =
      (cookie as { httpOnly?: unknown } | null)?.httpOnly === true;
    secretLeaves(value, nameOf(cookie), httpOnly, values);
  }
  for (const origin of listOf(raw?.origins)) {
    const entry = origin as {
      localStorage?: unknown;
      sessionStorage?: unknown;
    } | null;
    for (const item of [
      ...listOf(entry?.localStorage),
      ...listOf(entry?.sessionStorage),
    ]) {
      const value = valueOf(item);
      if (value !== undefined) secretLeaves(value, nameOf(item), false, values);
    }
  }
  return values;
}

/** Secret-like values a loaded or saved login could echo back, for the run's redactor. */
export const savedLoginValues = (state: BrowserState): string[] =>
  browserStateValues(state);
