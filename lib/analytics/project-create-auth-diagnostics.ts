import { ConvexError } from "convex/values";
import {
  isProviderState,
  projectTokenDecision,
  sanitizeOwnedAuthDiagnosticEvent,
  type FileActionAuthDiagnosticExpectation,
} from "@/lib/analytics/file-auth-diagnostics";

export const PROJECT_CREATE_AUTH_DIAGNOSTIC_EVENT =
  "project_create_auth_diagnostic";
export const PROJECT_CREATE_AUTH_DIAGNOSTIC_VERSION = 1;

const CONVEX_CLIENT_AUTH_STATES: readonly unknown[] = [
  "loading",
  "authenticated",
  "unauthenticated",
  "unavailable",
];
const TOKEN_ATTEMPTS: readonly unknown[] = ["same", "changed", "unavailable"];
const BUILD_COMMIT = /^[a-f0-9]{40}$/;

/** Read an own data property without invoking accessors. Proxy traps may throw. */
function readOwnData(target: unknown, key: string): unknown {
  if (typeof target !== "object" || target === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/**
 * Only createProject's own auth guard: a ConvexError whose data is exactly
 * `{ code: "UNAUTHORIZED", message: "Not authenticated" }`. Plain Errors,
 * other codes (such as PROJECT_LIMIT_REACHED) and extra data never match.
 * Nothing from the error is retained.
 */
export function isProjectCreateUnauthorizedRejection(error: unknown): boolean {
  try {
    if (!(error instanceof ConvexError)) return false;
    const data = readOwnData(error, "data");
    if (
      typeof data !== "object" ||
      data === null ||
      Object.getPrototypeOf(data) !== Object.prototype ||
      Reflect.ownKeys(data).length !== 2
    )
      return false;
    return (
      readOwnData(data, "code") === "UNAUTHORIZED" &&
      readOwnData(data, "message") === "Not authenticated"
    );
  } catch {
    return false;
  }
}

/**
 * The single schema for this event. Rebuilds only known closed fields; any
 * missing, malformed or inconsistent field rejects the whole diagnostic.
 */
export function projectCreateAuthDiagnosticFields(
  read: (key: string) => unknown,
): Record<string, unknown> | null {
  const version = read("project_create_auth_diagnostic_version");
  const requestAuth = read("request_convex_auth_state");
  const auth = read("convex_auth_state");
  const requestProvider = read("request_provider_state");
  const provider = read("provider_state");
  const tokenAttempt = read("token_attempt");
  const buildCommit = read("hackerai_frontend_build_commit");

  if (version !== PROJECT_CREATE_AUTH_DIAGNOSTIC_VERSION) return null;
  if (
    !CONVEX_CLIENT_AUTH_STATES.includes(requestAuth) ||
    !CONVEX_CLIENT_AUTH_STATES.includes(auth)
  )
    return null;
  if (!isProviderState(requestProvider) || !isProviderState(provider))
    return null;
  const requestToken = projectTokenDecision(read, "request_token_");
  if (!requestToken) return null;
  if (!TOKEN_ATTEMPTS.includes(tokenAttempt)) return null;
  if (
    buildCommit !== undefined &&
    (typeof buildCommit !== "string" || !BUILD_COMMIT.test(buildCommit))
  )
    return null;

  return {
    project_create_auth_diagnostic_version: version,
    request_convex_auth_state: requestAuth,
    convex_auth_state: auth,
    request_provider_state: requestProvider,
    provider_state: provider,
    ...requestToken,
    token_attempt: tokenAttempt,
    ...(buildCommit !== undefined && {
      hackerai_frontend_build_commit: buildCommit,
    }),
  };
}

/** before_send: rebuild only the committed owner's strict diagnostic. */
export function sanitizeProjectCreateAuthDiagnosticEvent<T extends object>(
  event: T | null,
  resolveExpected: () => FileActionAuthDiagnosticExpectation,
): T | null {
  return sanitizeOwnedAuthDiagnosticEvent(
    event,
    PROJECT_CREATE_AUTH_DIAGNOSTIC_EVENT,
    projectCreateAuthDiagnosticFields,
    resolveExpected,
  );
}
