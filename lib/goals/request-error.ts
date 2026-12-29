/**
 * Text for a goal request that failed. Messages from the server or this app are
 * shown as written. A dropped connection, a timeout or an error page that is
 * not JSON carries browser or parser text instead, so the fallback is shown.
 */
export function goalRequestErrorMessage(
  cause: unknown,
  fallback: string,
): string {
  return cause instanceof Error &&
    !["TypeError", "SyntaxError", "TimeoutError"].includes(cause.name) &&
    cause.message
    ? cause.message
    : fallback;
}
