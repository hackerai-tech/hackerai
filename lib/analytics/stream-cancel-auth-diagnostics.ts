import type { FileActionAuthDiagnosticExpectation } from "@/lib/analytics/file-auth-diagnostics";
import { defineMutationAuthDiagnostic } from "@/lib/analytics/mutation-auth-diagnostics";

/**
 * The guard chatStreams.cancelStreamFromClient and markMessageUserStopped each
 * apply. Their ACCESS_DENIED rejections never match. The event name alone says
 * which write was refused and, for a cancel, whether a snapshot was dispatched.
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

/** The transcript marker written after a Stop was already acknowledged. */
export const STREAM_STOP_MARKER_AUTH_DIAGNOSTIC = defineMutationAuthDiagnostic({
  event: "stream_stop_marker_auth_diagnostic",
  versionKey: "stream_stop_marker_auth_diagnostic_version",
  guardMessage,
});

/** before_send for all three; each leaves every other event unchanged. */
export const sanitizeStreamCancelAuthDiagnosticEvent = <T extends object>(
  event: T | null,
  resolveExpected: () => FileActionAuthDiagnosticExpectation,
): T | null =>
  [
    STREAM_CANCEL_WITH_SNAPSHOT_AUTH_DIAGNOSTIC,
    STREAM_CANCEL_WITHOUT_SNAPSHOT_AUTH_DIAGNOSTIC,
    STREAM_STOP_MARKER_AUTH_DIAGNOSTIC,
  ].reduce<T | null>(
    (current, diagnostic) => diagnostic.sanitize(current, resolveExpected),
    event,
  );
