/**
 * The oldest native Desktop build that can prove its session after a
 * disconnect (desktop-v0.0.82). Older builds stop every local run on any
 * connection drop and can never continue it automatically, so the web app
 * requires them to update before they can be used.
 */
export const MINIMUM_DESKTOP_NATIVE_VERSION = "0.0.82";

const MINIMUM = MINIMUM_DESKTOP_NATIVE_VERSION.split(".").map(Number);

/**
 * True only for a published native build older than the minimum. A missing,
 * malformed or 0.0.0 development version is never treated as outdated, so a
 * failed lookup cannot lock anyone out.
 */
export function isUnsupportedDesktopNativeVersion(version: unknown): boolean {
  if (typeof version !== "string") return false;
  const match = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(version);
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  if (parts.every((part) => part === 0)) return false;
  for (let index = 0; index < MINIMUM.length; index += 1) {
    if (parts[index] !== MINIMUM[index]) return parts[index] < MINIMUM[index];
  }
  return false;
}
