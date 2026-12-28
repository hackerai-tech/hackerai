import { defineMutationAuthDiagnostic } from "@/lib/analytics/mutation-auth-diagnostics";

/** createProject's own guard: `{ code: "UNAUTHORIZED", message: "Not authenticated" }`. */
export const PROJECT_CREATE_AUTH_DIAGNOSTIC = defineMutationAuthDiagnostic({
  event: "project_create_auth_diagnostic",
  versionKey: "project_create_auth_diagnostic_version",
  guardMessage: "Not authenticated",
});

export const isProjectCreateUnauthorizedRejection =
  PROJECT_CREATE_AUTH_DIAGNOSTIC.isRejection;
export const sanitizeProjectCreateAuthDiagnosticEvent =
  PROJECT_CREATE_AUTH_DIAGNOSTIC.sanitize;
