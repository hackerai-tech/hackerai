type PresenceClientInfo = {
  connInfo?: unknown;
  conn_info?: unknown;
  info?: unknown;
};

type PresenceResultLike = {
  clients?: Record<string, unknown>;
  presence?: Record<string, unknown>;
};

// Clients refresh this timestamp independently from Centrifugo token refreshes
// so a brief relay outage remains recoverable. The grace window tolerates four
// missed heartbeats before backend cleanup can make the connection terminal.
export const LOCAL_SANDBOX_HEARTBEAT_INTERVAL_MS = 30_000;
export const LOCAL_SANDBOX_PRESENCE_GRACE_MS = 120_000;
/**
 * How long an Agent run waits for a Desktop host that proved its native
 * session to return on the same connection. It matches the presence grace.
 * Most relay outages that outlast a few seconds end within it.
 */
export const LOCAL_RUN_HOST_RECOVERY_MS = LOCAL_SANDBOX_PRESENCE_GRACE_MS;
/**
 * How late a run can notice that its host went silent: the relay detects a
 * dead socket only after its ping and pong timeouts (25 s and 8 s by default),
 * then publishes the leave. Rounded up for delivery delays.
 */
export const LOCAL_HOST_DEPARTURE_DETECTION_MS = 60_000;
/**
 * How long a Desktop bridge keeps its connection after its own outage begins
 * while a run may be waiting for it, instead of registering a new one. A run's
 * recovery window starts only when it notices the departure, so the bridge
 * holds the connection until that window has surely ended.
 */
export const LOCAL_RUN_HOST_HOLD_MS =
  LOCAL_RUN_HOST_RECOVERY_MS + LOCAL_HOST_DEPARTURE_DETECTION_MS;
/**
 * How long after its last heartbeat a silent connection may be retired. That
 * heartbeat can precede the outage by one interval, and the bridge then holds
 * the connection for LOCAL_RUN_HOST_HOLD_MS. One more interval absorbs a late
 * heartbeat. Retiring it sooner ends a run's recovery early: the run, and the
 * bridge's return, both find it gone.
 */
export const LOCAL_SANDBOX_RETIRE_AFTER_MS =
  2 * LOCAL_SANDBOX_HEARTBEAT_INTERVAL_MS + LOCAL_RUN_HOST_HOLD_MS;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;

const getPresenceClients = (
  presence: PresenceResultLike,
): Record<string, unknown> => presence.clients ?? presence.presence ?? {};

const getConnectionIdFromInfo = (info: unknown): string | null => {
  const record = asRecord(info);
  const connectionId = record?.connectionId;
  return typeof connectionId === "string" ? connectionId : null;
};

export const getConnectionIdFromPresenceClient = (
  clientInfo: unknown,
): string | null => {
  const client = asRecord(clientInfo) as PresenceClientInfo | null;
  if (!client) return null;

  return (
    getConnectionIdFromInfo(client.connInfo) ??
    getConnectionIdFromInfo(client.conn_info) ??
    getConnectionIdFromInfo(client.info)
  );
};

export const presenceHasConnectionId = (
  presence: PresenceResultLike,
  connectionId: string,
): boolean =>
  Object.values(getPresenceClients(presence)).some(
    (clientInfo) =>
      getConnectionIdFromPresenceClient(clientInfo) === connectionId,
  );
