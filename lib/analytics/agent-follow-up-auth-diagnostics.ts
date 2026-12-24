import type { FileActionAuthDiagnosticExpectation } from "@/lib/analytics/file-auth-diagnostics";
import { defineMutationAuthDiagnostic } from "@/lib/analytics/mutation-auth-diagnostics";

/**
 * requireUserId's own guard (convex/lib/ownedChat.ts), shared by
 * agentSteers.create and queuedMessages.enqueue. Their ACCESS_DENIED and
 * validation rejections never match. The event name is the only origin.
 */
const guardMessage = "Unauthorized: User not authenticated";

/** A follow-up steered straight from the composer. */
export const AGENT_STEER_CREATE_AUTH_DIAGNOSTIC = defineMutationAuthDiagnostic({
  event: "agent_steer_create_auth_diagnostic",
  versionKey: "agent_steer_create_auth_diagnostic_version",
  guardMessage,
});

/** A message already in the queue, moved into the running Agent. */
export const QUEUED_MESSAGE_STEER_AUTH_DIAGNOSTIC =
  defineMutationAuthDiagnostic({
    event: "queued_message_steer_auth_diagnostic",
    versionKey: "queued_message_steer_auth_diagnostic_version",
    guardMessage,
  });

/** A draft stored in the server queue. */
export const QUEUED_MESSAGE_ENQUEUE_AUTH_DIAGNOSTIC =
  defineMutationAuthDiagnostic({
    event: "queued_message_enqueue_auth_diagnostic",
    versionKey: "queued_message_enqueue_auth_diagnostic_version",
    guardMessage,
  });

/** before_send for all three; each leaves every other event unchanged. */
export const sanitizeAgentFollowUpAuthDiagnosticEvent = <T extends object>(
  event: T | null,
  resolveExpected: () => FileActionAuthDiagnosticExpectation,
): T | null =>
  [
    AGENT_STEER_CREATE_AUTH_DIAGNOSTIC,
    QUEUED_MESSAGE_STEER_AUTH_DIAGNOSTIC,
    QUEUED_MESSAGE_ENQUEUE_AUTH_DIAGNOSTIC,
  ].reduce<T | null>(
    (current, diagnostic) => diagnostic.sanitize(current, resolveExpected),
    event,
  );
