import {
  projectCancellationDeliveryReceipt,
  projectCancellationResponseReceipt,
} from "@/lib/agent-cancellation-response";
import {
  isProviderState,
  type ConvexClientAuthState,
} from "@/lib/analytics/file-auth-diagnostics";

// Applied after SDK enrichment, so registered properties and URLs cannot leak.
const ALLOWED_PROPERTIES = new Set([
  "token",
  "distinct_id",
  "$session_id",
  "$window_id",
  "$is_identified",
  "$process_person_profile",
  "$lib",
  "$lib_version",
  "schemaVersion",
  "cancellationId",
  "chatId",
  "triggerRunId",
  "action",
  "reason",
  "outcome",
  "durationMs",
  "hackerai_frontend_build_commit",
]);

const STOP_SNAPSHOT_PROPERTIES = new Set([
  "token",
  "distinct_id",
  "$session_id",
  "$window_id",
  "$is_identified",
  "$process_person_profile",
  "$lib",
  "$lib_version",
  "diagnostic_version",
  "preparation_outcome",
  "before_size_bytes",
  "after_size_bytes",
  "part_count",
  "pruned_count",
  "save_outcome",
  "save_error_code",
  "convex_request_id",
  "frontend_build_commit",
]);

const CONVEX_CLIENT_AUTH_STATES: readonly ConvexClientAuthState[] = [
  "loading",
  "authenticated",
  "unauthenticated",
  "unavailable",
];
const isConvexClientAuthState = (value: unknown) =>
  CONVEX_CLIENT_AUTH_STATES.some((known) => known === value);

// The versioned Stop save auth group: committed Convex client and provider
// states when the save was dispatched and when its rejection was observed.
const STOP_SAVE_AUTH_FIELDS: readonly [string, (value: unknown) => boolean][] =
  [
    ["save_auth_v1_request_convex_auth_state", isConvexClientAuthState],
    ["save_auth_v1_convex_auth_state", isConvexClientAuthState],
    ["save_auth_v1_request_provider_state", isProviderState],
    ["save_auth_v1_provider_state", isProviderState],
  ];

function readDataProperty(
  properties: Record<string, unknown>,
  key: string,
): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(properties, key);
    if (descriptor?.enumerable && "value" in descriptor)
      return descriptor.value;
  } catch {
    // Unreadable SDK property.
  }
  return undefined;
}

// Read the allowlist once, without enumerating SDK additions or invoking
// getters. A bad descriptor omits just that property from the baseline event.
function projectAllowed(
  properties: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  for (const key of allowed) {
    const value = readDataProperty(properties, key);
    if (value !== undefined) base[key] = value;
  }
  return base;
}

function projectStopSnapshot(
  properties: Record<string, unknown>,
  resolveOwner?: () => string | null,
): Record<string, unknown> {
  const base = projectAllowed(properties, STOP_SNAPSHOT_PROPERTIES);
  if (
    base.save_outcome !== "rejected" ||
    typeof base.convex_request_id !== "string" ||
    !/^[a-f0-9]{16}$/.test(base.convex_request_id)
  )
    return base;

  // Only export the complete group, still bound to the committed owner.
  const group: Record<string, unknown> = {};
  for (const [key, isKnown] of STOP_SAVE_AUTH_FIELDS) {
    const value = readDataProperty(properties, key);
    if (!isKnown(value)) return base;
    group[key] = value;
  }
  try {
    const owner = resolveOwner?.();
    if (owner && base.distinct_id === owner) return { ...base, ...group };
  } catch {
    // Losing ownership evidence must not discard the original Stop outcome.
  }
  return base;
}

/** Strip SDK-enriched private context from cancellation and Stop diagnostics. */
export function sanitizeAgentCancellationEvent<
  T extends {
    event?: string;
    properties?: Record<string, unknown>;
    $set?: unknown;
    $set_once?: unknown;
  },
>(event: T, resolveOwner?: () => string | null): T {
  if (event.event === "chat_stop_snapshot_save_outcome") {
    if (event.properties)
      event.properties = projectStopSnapshot(event.properties, resolveOwner);
  } else if (
    event.event === "agent_run_cancellation_requested" ||
    event.event === "agent_run_cancellation_settled"
  ) {
    if (event.properties) {
      const base = projectAllowed(event.properties, ALLOWED_PROPERTIES);
      const receipts =
        event.event === "agent_run_cancellation_settled" &&
        base.outcome === "error"
          ? {
              ...projectCancellationResponseReceipt(event.properties),
              ...projectCancellationDeliveryReceipt(event.properties),
            }
          : undefined;
      event.properties = { ...base, ...receipts };
    }
  } else return event;
  delete event.$set;
  delete event.$set_once;
  return event;
}
