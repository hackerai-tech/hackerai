import {
  isProviderState,
  sanitizeOwnedAuthDiagnosticEvent,
  type FileActionAuthDiagnosticExpectation,
} from "@/lib/analytics/file-auth-diagnostics";

export const CHAT_PERSISTENCE_CHECK_REJECTED_EVENT =
  "chat_persistence_check_rejected";
const VERSION_KEY = "chat_persistence_check_rejected_version";
const VERSION = 1;

/**
 * The two messages:isUserMessagePersisted callers in chat.tsx: the lookup after
 * a failed message admission, and the retry handler's admission check.
 */
export type ChatPersistenceCheckCaller = "failed_admission" | "retry";

const CALLERS: readonly unknown[] = ["failed_admission", "retry"];
const CONVEX_CLIENT_AUTH_STATES: readonly unknown[] = [
  "loading",
  "authenticated",
  "unauthenticated",
  "unavailable",
];
const REQUEST_ID = /^[a-f0-9]{16}$/;
const BUILD_COMMIT = /^[a-f0-9]{40}$/;

// The Convex browser SDK's plain query failure. Production redacts the
// backend's guards, so this cannot say which guard rejected; the request ID
// joins it to the backend's own record.
const QUERY_FAILURE_PREFIX =
  /^\[CONVEX Q\(messages:isUserMessagePersisted\)\] \[Request ID: ([a-f0-9]{16})\] Server Error(?:\n|$)/;

/** Only the SDK's plain Error for this query; nothing else is retained. */
export function readChatPersistenceCheckRequestId(
  error: unknown,
): string | null {
  try {
    if (
      !(error instanceof Error) ||
      Object.getPrototypeOf(error) !== Error.prototype
    )
      return null;
    if (Object.getOwnPropertyDescriptor(error, "data")) return null;
    // No getters, toString, stack or cause.
    const descriptor = Object.getOwnPropertyDescriptor(error, "message");
    const message =
      descriptor && "value" in descriptor ? descriptor.value : undefined;
    if (typeof message !== "string") return null;
    return QUERY_FAILURE_PREFIX.exec(message)?.[1] ?? null;
  } catch {
    // Proxies and exotic objects fail closed without affecting the caller.
    return null;
  }
}

/**
 * The single schema for this event, shared by capture and before_send. Any
 * missing, malformed or extra-valued field rejects the whole diagnostic.
 */
export function projectChatPersistenceCheckRejected(
  read: (key: string) => unknown,
): Record<string, unknown> | null {
  const version = read(VERSION_KEY);
  const caller = read("caller");
  const requestId = read("convex_request_id");
  const requestAuth = read("request_convex_auth_state");
  const auth = read("convex_auth_state");
  const requestProvider = read("request_provider_state");
  const provider = read("provider_state");
  const buildCommit = read("hackerai_frontend_build_commit");

  if (version !== VERSION) return null;
  if (!CALLERS.includes(caller)) return null;
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) return null;
  if (
    !CONVEX_CLIENT_AUTH_STATES.includes(requestAuth) ||
    !CONVEX_CLIENT_AUTH_STATES.includes(auth)
  )
    return null;
  if (!isProviderState(requestProvider) || !isProviderState(provider))
    return null;
  if (
    buildCommit !== undefined &&
    (typeof buildCommit !== "string" || !BUILD_COMMIT.test(buildCommit))
  )
    return null;

  return {
    [VERSION_KEY]: VERSION,
    caller,
    convex_request_id: requestId,
    request_convex_auth_state: requestAuth,
    convex_auth_state: auth,
    request_provider_state: requestProvider,
    provider_state: provider,
    ...(buildCommit !== undefined && {
      hackerai_frontend_build_commit: buildCommit,
    }),
  };
}

/** before_send: rebuild only the committed owner's strict diagnostic. */
export function sanitizeChatPersistenceCheckRejectedEvent<T extends object>(
  event: T | null,
  resolveExpected: () => FileActionAuthDiagnosticExpectation,
): T | null {
  return sanitizeOwnedAuthDiagnosticEvent(
    event,
    CHAT_PERSISTENCE_CHECK_REJECTED_EVENT,
    projectChatPersistenceCheckRejected,
    resolveExpected,
  );
}
