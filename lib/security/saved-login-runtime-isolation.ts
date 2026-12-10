/**
 * Saved credentials require a browser runtime isolated from arbitrary Agent
 * commands. The current shared sandbox cannot enforce that boundary.
 */
export function hasSavedLoginRuntimeIsolation(): boolean {
  return false;
}
