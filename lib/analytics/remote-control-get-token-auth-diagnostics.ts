import { defineMutationAuthDiagnostic } from "@/lib/analytics/mutation-auth-diagnostics";

/**
 * localSandbox.getToken's own guard:
 * `{ code: "UNAUTHORIZED", message: "Unauthorized: User not authenticated" }`.
 * Its LOCAL_SANDBOX_ACCESS_REVOKED rejection and every other error never match.
 */
export const REMOTE_CONTROL_GET_TOKEN_AUTH_DIAGNOSTIC =
  defineMutationAuthDiagnostic({
    event: "remote_control_get_token_auth_diagnostic",
    versionKey: "remote_control_get_token_auth_diagnostic_version",
    guardMessage: "Unauthorized: User not authenticated",
  });

export const sanitizeRemoteControlGetTokenAuthDiagnosticEvent =
  REMOTE_CONTROL_GET_TOKEN_AUTH_DIAGNOSTIC.sanitize;
