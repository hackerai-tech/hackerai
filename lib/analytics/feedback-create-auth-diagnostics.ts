import { defineMutationAuthDiagnostic } from "@/lib/analytics/mutation-auth-diagnostics";

/**
 * createFeedback's own guard:
 * `{ code: "UNAUTHORIZED", message: "Unauthorized: User not authenticated" }`.
 * Its ACCESS_DENIED rejection and every other error never match.
 */
export const FEEDBACK_CREATE_AUTH_DIAGNOSTIC = defineMutationAuthDiagnostic({
  event: "feedback_create_auth_diagnostic",
  versionKey: "feedback_create_auth_diagnostic_version",
  guardMessage: "Unauthorized: User not authenticated",
});

export const sanitizeFeedbackCreateAuthDiagnosticEvent =
  FEEDBACK_CREATE_AUTH_DIAGNOSTIC.sanitize;
