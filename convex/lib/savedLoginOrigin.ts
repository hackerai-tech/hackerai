/**
 * The one rule for turning a site the user typed into a saved login origin,
 * shared by the save fields (browser) and the server's exact-origin check.
 *
 * - With "scheme://", the URL's origin; only http and https are web origins.
 * - Without it (a bare host or host:port), loopback hosts (localhost,
 *   *.localhost, 127.0.0.0/8, [::1]) use http and every other host https.
 *
 * Returns null for anything else. No imports, so the browser bundle can use it.
 */
const LOOPBACK_HOST =
  /^(?:localhost|.+\.localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

export function siteOrigin(site: string): string | null {
  const text = site.trim();
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
      const url = new URL(text);
      return url.protocol === "https:" || url.protocol === "http:"
        ? url.origin
        : null;
    }
    // A colon before any "//" is a port here, never a scheme. A bare form
    // with user info ("mailto:a@host" reads as user:password@host) is refused.
    const secure = new URL(`https://${text}`);
    if (secure.username || secure.password) return null;
    return LOOPBACK_HOST.test(secure.hostname)
      ? new URL(`http://${text}`).origin
      : secure.origin;
  } catch {
    return null;
  }
}
