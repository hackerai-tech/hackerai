/**
 * Web tools return a failure as text for the model to read, so the call itself
 * still completes. Reports how it ended without exposing that text.
 */
export function getWebToolFailure(
  output: unknown,
): "failed" | "stopped" | undefined {
  if (typeof output !== "string") return undefined;
  if (output.startsWith("Error: Operation aborted")) return "stopped";
  return /^Error (?:performing web search|opening URL):/.test(output)
    ? "failed"
    : undefined;
}
