import { ConvexError } from "convex/values";
import {
  isProviderState,
  projectTokenDecision,
  sanitizeOwnedAuthDiagnosticEvent,
  type FileActionAuthDiagnosticExpectation,
} from "@/lib/analytics/file-auth-diagnostics";

/**
 * One strict, owner-bound diagnostic for a Convex mutation's own
 * missing-identity guard. Every instance shares the same closed fields; only
 * the event name, its version key and the guard's exact message differ.
 */
export type MutationAuthDiagnostic = {
  event: string;
  version: 1;
  versionKey: string;
  /** Only the mutation's own guard rejection. Nothing from it is retained. */
  isRejection: (error: unknown) => boolean;
  /** The single schema for the event; null rejects the whole diagnostic. */
  fields: (read: (key: string) => unknown) => Record<string, unknown> | null;
  /** before_send: rebuild only the committed owner's strict diagnostic. */
  sanitize: <T extends object>(
    event: T | null,
    resolveExpected: () => FileActionAuthDiagnosticExpectation,
  ) => T | null;
};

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

export function defineMutationAuthDiagnostic({
  event,
  versionKey,
  guardMessage,
}: {
  event: string;
  versionKey: string;
  /** The guard's exact `message`, beside `code: "UNAUTHORIZED"`. */
  guardMessage: string;
}): MutationAuthDiagnostic {
  const version = 1 as const;

  // A ConvexError whose data is exactly `{ code: "UNAUTHORIZED", message }`.
  // Plain Errors, other codes and extra data never match.
  const isRejection = (error: unknown): boolean => {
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
        readOwnData(data, "message") === guardMessage
      );
    } catch {
      return false;
    }
  };

  // Rebuilds only known closed fields; any missing, malformed or
  // inconsistent field rejects the whole diagnostic.
  const fields = (
    read: (key: string) => unknown,
  ): Record<string, unknown> | null => {
    const readVersion = read(versionKey);
    const requestAuth = read("request_convex_auth_state");
    const auth = read("convex_auth_state");
    const requestProvider = read("request_provider_state");
    const provider = read("provider_state");
    const tokenAttempt = read("token_attempt");
    const buildCommit = read("hackerai_frontend_build_commit");

    if (readVersion !== version) return null;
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
      [versionKey]: version,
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
  };

  return {
    event,
    version,
    versionKey,
    isRejection,
    fields,
    sanitize: (sanitized, resolveExpected) =>
      sanitizeOwnedAuthDiagnosticEvent(
        sanitized,
        event,
        fields,
        resolveExpected,
      ),
  };
}
