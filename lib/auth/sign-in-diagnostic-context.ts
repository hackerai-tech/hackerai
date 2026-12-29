export const VERCEL_REQUEST_ID_PATTERN =
  /^(?:[a-z]{3}\d::){0,3}[a-z0-9]{3,16}-\d{13}-[a-f0-9]{8,64}$/;
export const WEB_BUILD_COMMIT_PATTERN = /^[a-f0-9]{40}$/i;

const FETCH_MODE_PATTERN =
  /^(?:cors|navigate|no-cors|same-origin|websocket|webtransport)$/;
const FETCH_DEST_PATTERN =
  /^(?:audio|audioworklet|document|embed|empty|fencedframe|font|frame|iframe|image|json|manifest|object|paintworklet|report|script|serviceworker|sharedworker|style|text|track|video|webidentity|worker|xslt)$/;

/**
 * Coarse, client-controlled metadata: never evidence that a request is genuine.
 * Repeated headers arrive comma-joined, so they fail the exact patterns.
 */
function classifyFetchMetadata(headers: Headers) {
  try {
    const mode = headers.get("sec-fetch-mode");
    const dest = headers.get("sec-fetch-dest");
    if (mode === null && dest === null) return "absent";
    if (mode === "navigate" && dest === "document")
      return "document_navigation";
    return FETCH_MODE_PATTERN.test(mode ?? "") &&
      FETCH_DEST_PATTERN.test(dest ?? "")
      ? "other"
      : "partial_or_unknown";
  } catch {
    // Omit only this field; the entry event is still recorded.
    return undefined;
  }
}

export function recordDesktopSignInCallbackEntry(headers: Headers): void {
  try {
    const requestId = headers.get("x-vercel-id");
    if (!requestId || !VERCEL_REQUEST_ID_PATTERN.test(requestId)) return;

    const build = process.env.VERCEL_GIT_COMMIT_SHA;
    console.info(
      JSON.stringify({
        event: "desktop_sign_in_callback_entry",
        diagnostic_version: 1,
        boundary: "handler",
        route_kind: "desktop_oauth_callback",
        vercel_request_id: requestId,
        fetch_metadata_v1: classifyFetchMetadata(headers),
        ...(build && WEB_BUILD_COMMIT_PATTERN.test(build)
          ? { web_build_commit: build.toLowerCase() }
          : {}),
      }),
    );
  } catch {
    // Logging must not change the sign-in result.
  }
}
