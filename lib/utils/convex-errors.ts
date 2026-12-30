/**
 * Detects Convex deploy-skew errors when the web/worker runtime invokes a
 * newly-added Convex function before the Convex backend deployment finishes.
 */
export function isMissingConvexFunctionError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    const message =
      current instanceof Error
        ? current.message
        : typeof current === "string"
          ? current
          : "";
    if (/Could not find public function/i.test(message)) {
      return true;
    }
    current =
      typeof current === "object"
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}
