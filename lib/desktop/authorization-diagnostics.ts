/**
 * Correlates a redeemed native Desktop authorization with its dispatched
 * command. This measures only the server decision after a valid request body
 * and Redis lookup; it cannot observe response delivery, native execution, or
 * requests that never reach a decision. Separate content-free events report
 * well-formed requests whose lookup yields no usable grant and the Redis stage
 * that threw during redemption. Nothing here may affect approval.
 */

const DIAGNOSTIC_VERSION = 1;
const SLOW_DECISION_MS = 5000;
const MAX_REPORTED_MS = 600_000;
const COMMAND_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type AuthorizationDiagnostic = {
  version: typeof DIAGNOSTIC_VERSION;
  commandId: string;
  issuedAtMs: number;
};

export type DesktopAuthorizationDecision = "approved" | "mismatch";

/**
 * Why a well-formed operation id resolved to no grant. `empty_lookup` covers
 * expired, never-issued and already-consumed ids alike: atomic GETDEL leaves
 * nothing that could distinguish them without extra Redis state.
 */
export type DesktopAuthorizationLookupUnavailableReason =
  "no_redis_client" | "empty_lookup" | "invalid_record";

const LOOKUP_UNAVAILABLE_DIAGNOSTIC_VERSION = 1;
const LOOKUP_UNAVAILABLE_WINDOW_MS = 60_000;
const lookupUnavailableReportedAt = new Map<
  DesktopAuthorizationLookupUnavailableReason,
  number
>();

/**
 * Where redemption threw: `redis_client` is client construction and `getdel`
 * is the single SDK GETDEL call, including its transport and response parsing.
 * Validating the returned JSON record cannot throw and is not a stage.
 */
export type DesktopAuthorizationRedemptionStage = "redis_client" | "getdel";

const REDEMPTION_FAILED_DIAGNOSTIC_VERSION = 1;
const REDEMPTION_FAILED_WINDOW_MS = 60_000;
const redemptionFailedReportedAt = new Map<
  DesktopAuthorizationRedemptionStage,
  number
>();

/** Reads a plain data property without invoking getters or inherited values. */
function ownDataValue(object: unknown, key: string): unknown {
  if (object === null || typeof object !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function isCommandId(value: unknown): value is string {
  return typeof value === "string" && COMMAND_ID_PATTERN.test(value);
}

/** Only commands carrying a server-generated UUID gain correlation metadata. */
export function createAuthorizationDiagnostic(
  payload: Record<string, unknown>,
): AuthorizationDiagnostic | undefined {
  try {
    const commandId = ownDataValue(payload, "commandId");
    if (!isCommandId(commandId)) return undefined;
    return { version: DIAGNOSTIC_VERSION, commandId, issuedAtMs: Date.now() };
  } catch {
    return undefined;
  }
}

/** Legacy, unknown-version, or malformed metadata is ignored, never rejected. */
export function readAuthorizationDiagnostic(
  record: unknown,
): AuthorizationDiagnostic | undefined {
  try {
    const value = ownDataValue(record, "diagnostic");
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return undefined;
    }
    if (Reflect.ownKeys(value).length !== 3) return undefined;
    const version = ownDataValue(value, "version");
    const commandId = ownDataValue(value, "commandId");
    const issuedAtMs = ownDataValue(value, "issuedAtMs");
    if (
      version !== DIAGNOSTIC_VERSION ||
      !isCommandId(commandId) ||
      typeof issuedAtMs !== "number" ||
      !Number.isSafeInteger(issuedAtMs) ||
      issuedAtMs <= 0
    ) {
      return undefined;
    }
    return { version: DIAGNOSTIC_VERSION, commandId, issuedAtMs };
  } catch {
    return undefined;
  }
}

function boundedMs(value: number): { ms: number; clamped: boolean } {
  if (!Number.isFinite(value) || value < 0) return { ms: 0, clamped: true };
  if (value > MAX_REPORTED_MS) return { ms: MAX_REPORTED_MS, clamped: true };
  return { ms: Math.round(value), clamped: false };
}

/**
 * Emits at most one fixed-field event: every digest mismatch, slow issuance or
 * handling, and a stable 1/16 sample of command UUIDs. `performance.now()`
 * values bound the handler and lookup; operation age compares wall clocks
 * across the issuing and redeeming servers. Negative or out-of-range values
 * are clamped; otherwise bounded values do not establish clock synchronization.
 */
export function recordDesktopAuthorizationDecision(
  diagnostic: AuthorizationDiagnostic | undefined,
  decision: DesktopAuthorizationDecision,
  timing: { handlerStartedAt: number; lookupStartedAt: number },
): void {
  try {
    if (!diagnostic || !isCommandId(diagnostic.commandId)) return;
    const decidedAt = performance.now();
    const operationAge = boundedMs(Date.now() - diagnostic.issuedAtMs);
    const handlerElapsed = boundedMs(decidedAt - timing.handlerStartedAt);
    const lookupElapsed = boundedMs(decidedAt - timing.lookupStartedAt);
    const sampleReason =
      decision === "mismatch"
        ? "mismatch"
        : operationAge.ms >= SLOW_DECISION_MS ||
            handlerElapsed.ms >= SLOW_DECISION_MS
          ? "slow"
          : diagnostic.commandId.startsWith("0")
            ? "sampled"
            : undefined;
    if (!sampleReason) return;
    console.info(
      JSON.stringify({
        event: "desktop_authorization_decision",
        desktop_authorization_decision_diagnostic_version: DIAGNOSTIC_VERSION,
        command_id: diagnostic.commandId,
        decision: decision === "mismatch" ? "mismatch" : "approved",
        sample_reason: sampleReason,
        operation_age_ms: operationAge.ms,
        handler_elapsed_ms: handlerElapsed.ms,
        lookup_elapsed_ms: lookupElapsed.ms,
        timing_status:
          operationAge.clamped ||
          handlerElapsed.clamped ||
          lookupElapsed.clamped
            ? "clamped"
            : "within_bounds",
      }),
    );
  } catch {
    // Diagnostics must never change an authorization decision or response.
  }
}

/**
 * Emits the first unavailable lookup per reason per minute in this process.
 * The window uses the monotonic clock, so wall-clock changes cannot reopen or
 * extend it. Only fixed fields are logged; ids, keys, digests and stored
 * records never reach this function.
 */
export function recordDesktopAuthorizationLookupUnavailable(
  reason: DesktopAuthorizationLookupUnavailableReason,
): void {
  try {
    const now = performance.now();
    const reportedAt = lookupUnavailableReportedAt.get(reason);
    if (
      reportedAt !== undefined &&
      now - reportedAt < LOOKUP_UNAVAILABLE_WINDOW_MS
    ) {
      return;
    }
    lookupUnavailableReportedAt.set(reason, now);
    console.info(
      JSON.stringify({
        event: "desktop_authorization_lookup_unavailable",
        desktop_authorization_lookup_unavailable_diagnostic_version:
          LOOKUP_UNAVAILABLE_DIAGNOSTIC_VERSION,
        reason,
      }),
    );
  } catch {
    // Diagnostics must never change an authorization decision or response.
  }
}

/**
 * Emits the first thrown redemption per stage per minute in this process,
 * with monotonic elapsed time since redemption began. The thrown value is
 * never passed here, so its class, message and properties cannot be logged;
 * neither can ids, keys, digests or stored records.
 */
export function recordDesktopAuthorizationRedemptionFailed(
  stage: DesktopAuthorizationRedemptionStage,
  redemptionStartedAt: number,
): void {
  try {
    const now = performance.now();
    const reportedAt = redemptionFailedReportedAt.get(stage);
    if (
      reportedAt !== undefined &&
      now - reportedAt < REDEMPTION_FAILED_WINDOW_MS
    ) {
      return;
    }
    redemptionFailedReportedAt.set(stage, now);
    const elapsed = boundedMs(now - redemptionStartedAt);
    console.info(
      JSON.stringify({
        event: "desktop_authorization_redemption_failed",
        desktop_authorization_redemption_failed_diagnostic_version:
          REDEMPTION_FAILED_DIAGNOSTIC_VERSION,
        stage,
        redemption_elapsed_ms: elapsed.ms,
        timing_status: elapsed.clamped ? "clamped" : "within_bounds",
      }),
    );
  } catch {
    // Diagnostics must never change an authorization decision or response.
  }
}
