export const VERCEL_REQUEST_ID_PATTERN =
  /^(?:[a-z]{3}\d::){0,3}[a-z0-9]{3,16}-\d{13}-[a-f0-9]{8,64}$/;
export const WEB_BUILD_COMMIT_PATTERN = /^[a-f0-9]{40}$/i;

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
        ...(build && WEB_BUILD_COMMIT_PATTERN.test(build)
          ? { web_build_commit: build.toLowerCase() }
          : {}),
      }),
    );
  } catch {
    // Logging must not change the sign-in result.
  }
}
