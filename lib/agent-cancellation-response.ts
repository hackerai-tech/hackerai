import { AGENT_CANCEL_ENDPOINT } from "@/lib/api/agent-endpoints";
import { isPlatformRequestId as isRequestId } from "@/lib/platform-request-id";

/**
 * Bounded identity of the HTTP response behind a terminal Agent cancellation
 * rejection. Every field is a closed class or a strictly validated value; the
 * response URL, body and other headers are never retained. A claimed origin or
 * request ID is not verified platform identity; join it with platform logs.
 */
const RESPONSE_TYPES = [
  "basic",
  "cors",
  "default",
  "error",
  "opaque",
  "opaqueredirect",
] as const;
const TYPE_STATES = [...RESPONSE_TYPES, "unavailable", "unreadable"] as const;
const REDIRECTED_STATES = [
  "true",
  "false",
  "unavailable",
  "unreadable",
] as const;
const URL_ORIGINS = [
  "hackerai_production",
  "signin_production",
  "vercel_deployment",
  "other",
  "absent",
  "unreadable",
] as const;
const ENDPOINTS = ["agent_cancel", "other", "absent", "unreadable"] as const;
const REQUEST_ID_STATES = ["valid", "absent", "invalid", "unreadable"] as const;

export type CancellationResponseReceipt = {
  cancellation_response_diagnostic_version: 1;
  cancellation_response_http_status?: number;
  cancellation_response_type: (typeof TYPE_STATES)[number];
  cancellation_response_redirected: (typeof REDIRECTED_STATES)[number];
  cancellation_response_url_origin: (typeof URL_ORIGINS)[number];
  cancellation_response_endpoint: (typeof ENDPOINTS)[number];
  cancellation_response_platform_request_id_state: (typeof REQUEST_ID_STATES)[number];
  cancellation_response_platform_request_id?: string;
};

// Keyed by the unchanged thrown error, so callers never read error properties.
const receipts = new WeakMap<object, CancellationResponseReceipt>();

const VERCEL_DEPLOYMENT_HOST =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/;

function isHttpStatus(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    (value === 0 || (value >= 100 && value <= 599))
  );
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return (values as readonly unknown[]).includes(value);
}

const UNREADABLE = Symbol("unreadable");

function read<T>(getter: () => T): T | typeof UNREADABLE {
  try {
    return getter();
  } catch {
    return UNREADABLE;
  }
}

function classifyUrl(
  response: Response,
): Pick<
  CancellationResponseReceipt,
  "cancellation_response_url_origin" | "cancellation_response_endpoint"
> {
  const value = read(() => response.url);
  if (value === UNREADABLE)
    return {
      cancellation_response_url_origin: "unreadable",
      cancellation_response_endpoint: "unreadable",
    };
  if (typeof value !== "string" || value === "")
    return {
      cancellation_response_url_origin: "absent",
      cancellation_response_endpoint: "absent",
    };
  if (value.length > 8192)
    return {
      cancellation_response_url_origin: "unreadable",
      cancellation_response_endpoint: "unreadable",
    };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return {
      cancellation_response_url_origin: "unreadable",
      cancellation_response_endpoint: "unreadable",
    };
  }
  const canonical =
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "";
  return {
    cancellation_response_url_origin: !canonical
      ? "other"
      : url.hostname === "hackerai.co"
        ? "hackerai_production"
        : url.hostname === "signin.hackerai.co"
          ? "signin_production"
          : VERCEL_DEPLOYMENT_HOST.test(url.hostname)
            ? "vercel_deployment"
            : "other",
    cancellation_response_endpoint:
      url.pathname === AGENT_CANCEL_ENDPOINT ? "agent_cancel" : "other",
  };
}

function readRequestId(
  response: Response,
): Pick<
  CancellationResponseReceipt,
  | "cancellation_response_platform_request_id_state"
  | "cancellation_response_platform_request_id"
> {
  const value = read(() => response.headers.get("x-vercel-id"));
  if (value === UNREADABLE)
    return { cancellation_response_platform_request_id_state: "unreadable" };
  if (value === null)
    return { cancellation_response_platform_request_id_state: "absent" };
  if (!isRequestId(value))
    return { cancellation_response_platform_request_id_state: "invalid" };
  return {
    cancellation_response_platform_request_id_state: "valid",
    cancellation_response_platform_request_id: value,
  };
}

function snapshot(response: Response): CancellationResponseReceipt {
  const status = read(() => response.status);
  const type = read(() => response.type);
  const redirected = read(() => response.redirected);
  return {
    cancellation_response_diagnostic_version: 1,
    ...(isHttpStatus(status) && { cancellation_response_http_status: status }),
    cancellation_response_type:
      type === UNREADABLE
        ? "unreadable"
        : isOneOf(RESPONSE_TYPES, type)
          ? type
          : "unavailable",
    cancellation_response_redirected:
      redirected === UNREADABLE
        ? "unreadable"
        : typeof redirected === "boolean"
          ? redirected
            ? "true"
            : "false"
          : "unavailable",
    ...classifyUrl(response),
    ...readRequestId(response),
  };
}

/** Attach a receipt to a terminal rejection without reading the response body. */
export function recordCancellationResponse(
  error: object,
  response: Response,
): void {
  try {
    receipts.set(error, Object.freeze(snapshot(response)));
  } catch {
    // Diagnostics must never replace the rejection or its retry decision.
  }
}

/** Look up a receipt by identity; never reads properties of `error`. */
export function getCancellationResponseReceipt(
  error: unknown,
): CancellationResponseReceipt | undefined {
  return receipts.get(error as object);
}

const DELIVERY_ENDS = ["sign_out", "retry_window_expired"] as const;
const DELIVERY_PHASES = [
  "not_started",
  "in_flight",
  "waiting_offline",
  "waiting_backoff",
] as const;
const DELIVERY_OUTCOMES = [
  "none",
  "timeout",
  "network_error",
  "http_408",
  "http_429",
  "http_5xx",
] as const;
const MAX_REPORTED_REQUESTS = 100;

/** What one client delivery has observed so far, shared by coalesced callers. */
export type CancellationDeliveryProgress = {
  phase: (typeof DELIVERY_PHASES)[number];
  lastOutcome: (typeof DELIVERY_OUTCOMES)[number];
  requestCount: number;
  coalesced: boolean;
};

/**
 * Client-side delivery state when an Agent cancellation gave up without a
 * terminal response. `in_flight` depends on how the delivery ended:
 * - `sign_out`: a request was still pending when it was aborted, and
 *   `last_outcome` describes the request before it, if any.
 * - `retry_window_expired`: the final request ran through the deadline, and
 *   `last_outcome` includes that request's own observed failure.
 *
 * None of this says whether the server received or applied the cancellation.
 */
export type CancellationDeliveryReceipt = {
  cancellation_delivery_diagnostic_version: 1;
  cancellation_delivery_end: (typeof DELIVERY_ENDS)[number];
  cancellation_delivery_phase: CancellationDeliveryProgress["phase"];
  cancellation_delivery_last_outcome: CancellationDeliveryProgress["lastOutcome"];
  /** Requests started, saturating at 100. */
  cancellation_delivery_request_count: number;
  /** Whether more than one caller shared this delivery. */
  cancellation_delivery_coalesced: boolean;
};

const deliveryReceipts = new WeakMap<object, CancellationDeliveryReceipt>();

/** Snapshot delivery progress onto the error that ends the delivery. */
export function recordCancellationDelivery(
  error: object,
  end: CancellationDeliveryReceipt["cancellation_delivery_end"],
  progress: Readonly<CancellationDeliveryProgress>,
): void {
  try {
    deliveryReceipts.set(
      error,
      Object.freeze({
        cancellation_delivery_diagnostic_version: 1,
        cancellation_delivery_end: end,
        cancellation_delivery_phase: progress.phase,
        cancellation_delivery_last_outcome: progress.lastOutcome,
        cancellation_delivery_request_count: Math.min(
          progress.requestCount,
          MAX_REPORTED_REQUESTS,
        ),
        cancellation_delivery_coalesced: progress.coalesced,
      }),
    );
  } catch {
    // Diagnostics must never replace the delivery error.
  }
}

/** Look up a delivery receipt by identity; never reads properties of `error`. */
export function getCancellationDeliveryReceipt(
  error: unknown,
): CancellationDeliveryReceipt | undefined {
  return deliveryReceipts.get(error as object);
}

const MISSING = Symbol("missing");

/** Read an own data property without invoking accessors. */
function readOwn(properties: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(properties, key);
  if (!descriptor) return MISSING;
  if (!("value" in descriptor)) throw new Error("accessor");
  return descriptor.value;
}

/** Re-validate a serialized v1 delivery receipt; all fields or nothing. */
export function projectCancellationDeliveryReceipt(
  properties: object,
): CancellationDeliveryReceipt | undefined {
  try {
    const own = (key: keyof CancellationDeliveryReceipt) =>
      readOwn(properties, key);
    const version = own("cancellation_delivery_diagnostic_version");
    const end = own("cancellation_delivery_end");
    const phase = own("cancellation_delivery_phase");
    const lastOutcome = own("cancellation_delivery_last_outcome");
    const requestCount = own("cancellation_delivery_request_count");
    const coalesced = own("cancellation_delivery_coalesced");
    if (
      version !== 1 ||
      !isOneOf(DELIVERY_ENDS, end) ||
      !isOneOf(DELIVERY_PHASES, phase) ||
      !isOneOf(DELIVERY_OUTCOMES, lastOutcome) ||
      typeof requestCount !== "number" ||
      !Number.isInteger(requestCount) ||
      requestCount < 0 ||
      requestCount > MAX_REPORTED_REQUESTS ||
      typeof coalesced !== "boolean"
    )
      return undefined;
    return {
      cancellation_delivery_diagnostic_version: 1,
      cancellation_delivery_end: end,
      cancellation_delivery_phase: phase,
      cancellation_delivery_last_outcome: lastOutcome,
      cancellation_delivery_request_count: requestCount,
      cancellation_delivery_coalesced: coalesced,
    };
  } catch {
    return undefined;
  }
}

/**
 * Re-validate a serialized v1 receipt from outbound event properties. Reads
 * only own data properties for the receipt keys, never invokes accessors, and
 * returns nothing unless the whole receipt is valid.
 */
export function projectCancellationResponseReceipt(
  properties: object,
): CancellationResponseReceipt | undefined {
  try {
    const own = (key: keyof CancellationResponseReceipt) =>
      readOwn(properties, key);
    const version = own("cancellation_response_diagnostic_version");
    const status = own("cancellation_response_http_status");
    const type = own("cancellation_response_type");
    const redirected = own("cancellation_response_redirected");
    const origin = own("cancellation_response_url_origin");
    const endpoint = own("cancellation_response_endpoint");
    const idState = own("cancellation_response_platform_request_id_state");
    const id = own("cancellation_response_platform_request_id");
    if (
      version !== 1 ||
      (status !== MISSING && !isHttpStatus(status)) ||
      !isOneOf(TYPE_STATES, type) ||
      !isOneOf(REDIRECTED_STATES, redirected) ||
      !isOneOf(URL_ORIGINS, origin) ||
      !isOneOf(ENDPOINTS, endpoint) ||
      !isOneOf(REQUEST_ID_STATES, idState) ||
      (idState === "valid" ? !isRequestId(id) : id !== MISSING)
    )
      return undefined;
    return {
      cancellation_response_diagnostic_version: 1,
      ...(status !== MISSING && {
        cancellation_response_http_status: status as number,
      }),
      cancellation_response_type: type,
      cancellation_response_redirected: redirected,
      cancellation_response_url_origin: origin,
      cancellation_response_endpoint: endpoint,
      cancellation_response_platform_request_id_state: idState,
      ...(idState === "valid" && {
        cancellation_response_platform_request_id: id as string,
      }),
    };
  } catch {
    return undefined;
  }
}
