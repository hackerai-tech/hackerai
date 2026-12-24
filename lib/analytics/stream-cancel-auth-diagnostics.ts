import type { FileActionAuthDiagnosticExpectation } from "@/lib/analytics/file-auth-diagnostics";
import { defineMutationAuthDiagnostic } from "@/lib/analytics/mutation-auth-diagnostics";

/**
 * chatStreams.cancelStreamFromClient's own guard. Its ACCESS_DENIED rejection
 * never matches. The event name alone says whether a snapshot was dispatched.
 */
const guardMessage = "Unauthorized: User not authenticated";

/** A cancel sent right after the same stop dispatched its snapshot save. */
export const STREAM_CANCEL_WITH_SNAPSHOT_AUTH_DIAGNOSTIC =
  defineMutationAuthDiagnostic({
    event: "stream_cancel_with_snapshot_auth_diagnostic",
    versionKey: "stream_cancel_with_snapshot_auth_diagnostic_version",
    guardMessage,
  });

/** A cancel whose stop had no snapshot to save, or skipped it. */
export const STREAM_CANCEL_WITHOUT_SNAPSHOT_AUTH_DIAGNOSTIC =
  defineMutationAuthDiagnostic({
    event: "stream_cancel_without_snapshot_auth_diagnostic",
    versionKey: "stream_cancel_without_snapshot_auth_diagnostic_version",
    guardMessage,
  });

/** before_send for both; each leaves every other event unchanged. */
export const sanitizeStreamCancelAuthDiagnosticEvent = <T extends object>(
  event: T | null,
  resolveExpected: () => FileActionAuthDiagnosticExpectation,
): T | null =>
  STREAM_CANCEL_WITHOUT_SNAPSHOT_AUTH_DIAGNOSTIC.sanitize(
    STREAM_CANCEL_WITH_SNAPSHOT_AUTH_DIAGNOSTIC.sanitize(
      event,
      resolveExpected,
    ),
    resolveExpected,
  );
