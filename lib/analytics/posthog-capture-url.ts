/** Use the configured cloud region or the legacy US hostname the SDK maps. */
export function posthogCaptureUrl(apiHost: unknown): string | null {
  if (typeof apiHost !== "string") return null;
  const origin = apiHost.trim().replace(/\/$/, "").toLowerCase();
  switch (origin) {
    case "https://app.posthog.com":
    case "https://us.i.posthog.com":
      return "https://us.i.posthog.com/i/v0/e/";
    case "https://eu.i.posthog.com":
      return "https://eu.i.posthog.com/i/v0/e/";
    default:
      return null;
  }
}
