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

function stringLeaves(raw: string, into: string[]) {
  // Only decoding another embedded string spends a parse level. Walk each
  // decoded tree once, without recursion or a cutoff on object nesting.
  const pending: { value: unknown; parseDepth: number }[] = [
    { value: raw, parseDepth: 0 },
  ];
  while (pending.length) {
    const { value, parseDepth } = pending.pop()!;
    if (typeof value === "string") {
      into.push(value);
      if (parseDepth >= MAX_JSON_PARSE_DEPTH || !JSON_CANDIDATE.test(value))
        continue;
      try {
        pending.push({ value: JSON.parse(value), parseDepth: parseDepth + 1 });
      } catch {
        // The raw string is already covered.
      }
    } else if (value !== null && typeof value === "object") {
      const entries = Array.isArray(value) ? value : Object.values(value);
      for (let i = entries.length - 1; i >= 0; i--) {
        pending.push({ value: entries[i], parseDepth });
      }
    }
  }
}

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
const valueOf = (item: unknown) => {
  const value = (item as { value?: unknown } | null)?.value;
  return typeof value === "string" ? value : undefined;
};

/**
 * Every value in a browser state of any shape, for the run's redactor:
 * cookies and the localStorage and sessionStorage of every origin, with the
 * string leaves of JSON values under a decoding bound. Nothing is filtered,
 * so a raw export from the live browser also covers what the save drops.
 */
export function browserStateValues(state: unknown): string[] {
  const raw = state as { cookies?: unknown; origins?: unknown } | null;
  const values: string[] = [];
  for (const cookie of listOf(raw?.cookies)) {
    const value = valueOf(cookie);
    if (value !== undefined) stringLeaves(value, values);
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
      if (value !== undefined) stringLeaves(value, values);
    }
  }
  return values;
}

/** Every value a loaded or saved login could echo back, for the run's redactor. */
export const savedLoginValues = (state: BrowserState): string[] =>
  browserStateValues(state);
