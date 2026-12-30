import { captureAuthenticatedEvent } from "@/lib/analytics/client";

export type DesktopEventCleanupOperation =
  "system_wake" | "notification_open" | "window_visibility";

/** Report fixed labels only; the native error text never leaves this function. */
function reportCleanupFailure(
  operation: DesktopEventCleanupOperation,
  error: unknown,
): void {
  try {
    // Tauri rejects commands with a plain string.
    const message = error instanceof Error ? error.message : error;
    captureAuthenticatedEvent("desktop_event_cleanup_failed", {
      operation,
      reason:
        typeof message === "string" && /\bnot allowed\b/i.test(message)
          ? "acl_denied"
          : "other",
    });
  } catch {
    // Diagnostics must not turn a contained failure into another rejection.
  }
}

/**
 * Calls a Tauri `listen` disposer now, without waiting for the native side.
 * `UnlistenFn` is typed as returning void but returns the native command's
 * promise, so a bare call leaves its rejection unhandled.
 */
export function disposeDesktopEventListener(
  unlisten: () => void | Promise<void>,
  operation: DesktopEventCleanupOperation,
): void {
  try {
    void Promise.resolve(unlisten()).catch((error: unknown) =>
      reportCleanupFailure(operation, error),
    );
  } catch (error) {
    reportCleanupFailure(operation, error);
  }
}
