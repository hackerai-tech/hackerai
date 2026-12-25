import {
  isProviderState,
  sanitizeOwnedAuthDiagnosticEvent,
  type FileActionAuthDiagnosticExpectation,
} from "@/lib/analytics/file-auth-diagnostics";

export const CHAT_PERSISTENCE_CHECK_REJECTED_EVENT =
  "chat_persistence_check_rejected";
const VERSION_KEY = "chat_persistence_check_rejected_version";
export const CHAT_EDIT_SAVE_REJECTED_EVENT = "chat_edit_save_rejected";
const EDIT_VERSION_KEY = "chat_edit_save_rejected_version";
export const CHAT_SHARE_REJECTED_EVENT = "chat_share_rejected";
const SHARE_VERSION_KEY = "chat_share_rejected_version";
export const CHAT_SHARE_FORK_REJECTED_EVENT = "chat_share_fork_rejected";
const SHARE_FORK_VERSION_KEY = "chat_share_fork_rejected_version";
const VERSION = 1;

/**
 * The two messages:isUserMessagePersisted callers in chat.tsx: the lookup after
 * a failed message admission, and the retry handler's admission check.
 */
export type ChatPersistenceCheckCaller = "failed_admission" | "retry";

/**
 * The two sharedChats:shareChat callers in ShareDialog: the share started by
 * opening the dialog, and its "Try again" button.
 */
export type ChatShareCaller = "automatic" | "manual_retry";

// The closed callers of each event that has more than one.
const CALLERS: Readonly<Record<string, readonly unknown[] | undefined>> = {
  [VERSION_KEY]: ["failed_admission", "retry"],
  [SHARE_VERSION_KEY]: ["automatic", "manual_retry"],
};
const CONVEX_CLIENT_AUTH_STATES: readonly unknown[] = [
  "loading",
  "authenticated",
  "unauthenticated",
  "unavailable",
];
const REQUEST_ID = /^[a-f0-9]{16}$/;
const BUILD_COMMIT = /^[a-f0-9]{40}$/;

// The Convex browser SDK's plain server errors. Production redacts the
// backend's guards, so this cannot say which guard rejected; the request ID
// joins it to the backend's own record.
const QUERY_FAILURE_PREFIX =
  /^\[CONVEX Q\(messages:isUserMessagePersisted\)\] \[Request ID: ([a-f0-9]{16})\] Server Error(?:\n|$)/;

const EDIT_FAILURE_PREFIX =
  /^\[CONVEX M\(messages:regenerateWithNewContent\)\] \[Request ID: ([a-f0-9]{16})\] Server Error(?:\n|$)/;

const SHARE_FAILURE_PREFIX =
  /^\[CONVEX M\(sharedChats:shareChat\)\] \[Request ID: ([a-f0-9]{16})\] Server Error(?:\n|$)/;

const SHARE_FORK_FAILURE_PREFIX =
  /^\[CONVEX M\(sharedChats:forkSharedChat\)\] \[Request ID: ([a-f0-9]{16})\] Server Error(?:\n|$)/;

export function readChatShareForkRequestId(error: unknown): string | null {
  return readServerRequestId(error, SHARE_FORK_FAILURE_PREFIX);
}

export function readChatShareRequestId(error: unknown): string | null {
  return readServerRequestId(error, SHARE_FAILURE_PREFIX);
}

export function readChatEditSaveRequestId(error: unknown): string | null {
  return readServerRequestId(error, EDIT_FAILURE_PREFIX);
}

export function readChatPersistenceCheckRequestId(
  error: unknown,
): string | null {
  return readServerRequestId(error, QUERY_FAILURE_PREFIX);
}

function readServerRequestId(error: unknown, prefix: RegExp): string | null {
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
    return prefix.exec(message)?.[1] ?? null;
  } catch {
    // Proxies and exotic objects fail closed without affecting the caller.
    return null;
  }
}

type ReadField = (key: string) => unknown;

// Both capture and before_send project the same closed set of fields.
export function projectChatEditSaveRejected(read: ReadField) {
  return projectRejection(read, EDIT_VERSION_KEY);
}

export function projectChatPersistenceCheckRejected(read: ReadField) {
  return projectRejection(read, VERSION_KEY);
}

export function projectChatShareRejected(read: ReadField) {
  return projectRejection(read, SHARE_VERSION_KEY);
}

export function projectChatShareForkRejected(read: ReadField) {
  return projectRejection(read, SHARE_FORK_VERSION_KEY);
}

function projectRejection(
  read: ReadField,
  versionKey:
    | typeof VERSION_KEY
    | typeof EDIT_VERSION_KEY
    | typeof SHARE_VERSION_KEY
    | typeof SHARE_FORK_VERSION_KEY,
): Record<string, unknown> | null {
  const version = read(versionKey);
  const callers = CALLERS[versionKey];
  const caller = callers ? read("caller") : undefined;
  const requestId = read("convex_request_id");
  const requestAuth = read("request_convex_auth_state");
  const auth = read("convex_auth_state");
  const requestProvider = read("request_provider_state");
  const provider = read("provider_state");
  const buildCommit = read("hackerai_frontend_build_commit");

  if (version !== VERSION) return null;
  if (callers && !callers.includes(caller)) return null;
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
    [versionKey]: VERSION,
    ...(callers && { caller }),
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

export function sanitizeChatShareRejectedEvent<T extends object>(
  event: T | null,
  resolveExpected: () => FileActionAuthDiagnosticExpectation,
): T | null {
  return sanitizeOwnedAuthDiagnosticEvent(
    event,
    CHAT_SHARE_REJECTED_EVENT,
    projectChatShareRejected,
    resolveExpected,
  );
}

export function sanitizeChatShareForkRejectedEvent<T extends object>(
  event: T | null,
  resolveExpected: () => FileActionAuthDiagnosticExpectation,
): T | null {
  return sanitizeOwnedAuthDiagnosticEvent(
    event,
    CHAT_SHARE_FORK_REJECTED_EVENT,
    projectChatShareForkRejected,
    resolveExpected,
  );
}

export function sanitizeChatEditSaveRejectedEvent<T extends object>(
  event: T | null,
  resolveExpected: () => FileActionAuthDiagnosticExpectation,
): T | null {
  return sanitizeOwnedAuthDiagnosticEvent(
    event,
    CHAT_EDIT_SAVE_REJECTED_EVENT,
    projectChatEditSaveRejected,
    resolveExpected,
  );
}
