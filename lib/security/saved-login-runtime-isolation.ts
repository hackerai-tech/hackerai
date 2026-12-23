/**
 * Saved credentials require a browser runtime isolated from arbitrary Agent
 * commands. Ephemeral isolated browser sandboxes enforce that boundary.
 */
export function hasSavedLoginRuntimeIsolation(): boolean {
  return true;
}
