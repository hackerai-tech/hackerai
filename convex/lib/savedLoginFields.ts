import { ConvexError, v } from "convex/values";
import { SAVED_LOGIN_MAX_PLAINTEXT_BYTES } from "./savedLoginEnvelope";

/**
 * Field rules shared by the save request (browser handoff) and the worker's
 * create. The worker binds the exact name and origin list into the
 * envelope's AAD, so values that would change under normalization are
 * refused instead of normalized. Errors name the field, never its value.
 */
export const MAX_SAVED_LOGIN_ORIGINS = 5;
const MAX_NAME_LENGTH = 60;
const MAX_ROLE_LENGTH = 60;
const MAX_ORIGIN_LENGTH = 2048;
const MAX_CHECK_PATH_LENGTH = 2048;
const MAX_IDENTITY_MARKER_LENGTH = 200;
const MAX_COOKIE_COUNT = 500;
const MAX_DROPPED_COOKIE_DOMAINS = 20;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const COOKIE_DOMAIN = /^\.?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i;

export const invalid = (message: string): never => {
  throw new ConvexError({ code: "VALIDATION_ERROR", message });
};

export function validateSavedLoginName(name: string) {
  if (
    !name ||
    name !== name.trim() ||
    name.length > MAX_NAME_LENGTH ||
    CONTROL_CHARACTERS.test(name)
  ) {
    invalid("Saved login name is invalid");
  }
  return name;
}

function normalizeText(value: string, maxLength: number, label: string) {
  const text = value.trim();
  if (!text || text.length > maxLength || CONTROL_CHARACTERS.test(text)) {
    invalid(`${label} is invalid`);
  }
  return text;
}

export const normalizeAccountRole = (value: string) =>
  normalizeText(value, MAX_ROLE_LENGTH, "Account role");

export const normalizeIdentityMarker = (value: string | undefined) =>
  value === undefined
    ? undefined
    : normalizeText(value, MAX_IDENTITY_MARKER_LENGTH, "Identity marker");

function isOrigin(value: string) {
  try {
    const url = new URL(value);
    return (
      value.length <= MAX_ORIGIN_LENGTH &&
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === value
    );
  } catch {
    return false;
  }
}

/** 1 to 5 distinct exact http(s) origins; the first is the check target. */
export function validateSavedLoginOrigins(origins: string[]) {
  if (
    origins.length < 1 ||
    origins.length > MAX_SAVED_LOGIN_ORIGINS ||
    new Set(origins).size !== origins.length ||
    !origins.every(isOrigin)
  ) {
    invalid("Origins must be 1 to 5 distinct http(s) origins");
  }
  return origins;
}

export function validateCheckPath(value: string | undefined) {
  if (value === undefined) return undefined;
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    // URL parsing reads a backslash as "/", so "/\host" would leave the origin.
    value.includes("\\") ||
    value.length > MAX_CHECK_PATH_LENGTH ||
    CONTROL_CHARACTERS.test(value)
  ) {
    invalid("Check path must be a path on the first origin");
  }
  return value;
}

const isCount = (value: number, max: number) =>
  Number.isInteger(value) && value >= 0 && value <= max;

/** Sizes the worker measured after filtering. Domains only, never values. */
export function validateSavedLoginCounters(
  counters: {
    cookieCount: number;
    storageOriginCount: number;
    stateBytes: number;
    droppedCookieDomains?: string[];
  },
  originCount: number,
) {
  const dropped = counters.droppedCookieDomains;
  if (
    !isCount(counters.cookieCount, MAX_COOKIE_COUNT) ||
    !isCount(counters.storageOriginCount, originCount) ||
    !isCount(counters.stateBytes, SAVED_LOGIN_MAX_PLAINTEXT_BYTES) ||
    counters.stateBytes === 0 ||
    (dropped !== undefined &&
      (dropped.length > MAX_DROPPED_COOKIE_DOMAINS ||
        !dropped.every(
          (domain) => domain.length <= 253 && COOKIE_DOMAIN.test(domain),
        )))
  ) {
    invalid("Saved login counters are invalid");
  }
}

export const savedLoginScopeValidator = v.union(
  v.literal("project"),
  v.literal("personal"),
);

export const browserLoginSaveRequestValidator = v.object({
  // Captured at request time: resume clears controlled_session_name.
  session_name: v.string(),
  name: v.string(),
  account_role: v.string(),
  origins: v.array(v.string()),
  check_path: v.optional(v.string()),
  identity_marker: v.optional(v.string()),
  scope: savedLoginScopeValidator,
  project_id: v.optional(v.id("projects")),
  replace_saved_login_id: v.optional(v.id("saved_logins")),
  requested_at: v.number(),
});

export const loginSaveFailureCodeValidator = v.union(
  v.literal("nothing_to_save"),
  v.literal("too_large"),
  v.literal("limit"),
  v.literal("duplicate_name"),
  v.literal("unavailable"),
  v.literal("failed"),
);

export const browserLoginSaveResultValidator = v.object({
  status: v.union(v.literal("saved"), v.literal("failed")),
  code: v.optional(loginSaveFailureCodeValidator),
  saved_login_id: v.optional(v.id("saved_logins")),
  finished_at: v.number(),
});
