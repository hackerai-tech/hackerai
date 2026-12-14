// Close idle Chromium daemons after 6 minutes when no human handoff keepalive
// is running so unclosed browsers do not sit in RAM or bloat E2B pause snapshots.
// Human handoffs refresh the daemon every 2 minutes (HANDOFF_KEEPALIVE_INTERVAL_MS).
export const AGENT_BROWSER_IDLE_TIMEOUT_MS = 6 * 60 * 1000;
