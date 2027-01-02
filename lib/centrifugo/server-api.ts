export const CENTRIFUGO_SERVER_API_DEFAULT_TIMEOUT_MS = 5_000;

export interface CentrifugoServerApiOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CentrifugoServerPresenceClient {
  user?: string;
  client?: string;
  conn_info?: unknown;
  chan_info?: unknown;
}

export interface CentrifugoServerPresenceResult {
  presence: Record<string, CentrifugoServerPresenceClient>;
}

interface CentrifugoApiErrorBody {
  code?: number;
  message?: string;
}

interface CentrifugoSingleApiResponse<T> {
  result?: T;
  error?: CentrifugoApiErrorBody;
}

interface CentrifugoBatchReplyItem {
  error?: CentrifugoApiErrorBody;
  presence?: {
    presence?: Record<string, CentrifugoServerPresenceClient>;
    result?: {
      presence?: Record<string, CentrifugoServerPresenceClient>;
    };
    error?: CentrifugoApiErrorBody;
  };
}

interface CentrifugoBatchApiResponse {
  replies?: CentrifugoBatchReplyItem[];
  error?: CentrifugoApiErrorBody;
}

interface CentrifugoServerApiConfig {
  apiUrl: string;
  apiKey: string;
}

/**
 * Where this server stopped learning a sent request's outcome. Diagnostics
 * only: no value says whether Centrifugo received or published the request.
 * - request_timeout: the deadline passed before response headers arrived.
 * - request_transport: fetch rejected without proof that nothing was sent.
 * - http_5xx: Centrifugo or a proxy in front of it answered with a 5xx.
 * - response_timeout: the deadline passed while reading a 2xx body.
 * - response_unreadable: a 2xx body could not be read or parsed as JSON.
 */
export type CentrifugoUncertainStage =
  | "request_timeout"
  | "request_transport"
  | "http_5xx"
  | "response_timeout"
  | "response_unreadable";

/**
 * Error raised by Centrifugo HTTP Server API calls.
 * When delivery outcome is uncertain (request timeout, post-send transport
 * failure, HTTP 5xx, or HTTP 200 body/JSON read failure), `code` is set to `1` so
 * downstream publish-uncertainty guards (`isCentrifugoPublishTimeout`) treat
 * the publication as uncertain and never replay commands or file writes.
 */
export class CentrifugoServerApiError extends Error {
  readonly status?: number;
  readonly apiCode?: number;
  readonly code?: number;
  readonly timedOut: boolean;
  /** Set only with `code: 1`; never a decision input. */
  readonly uncertainStage?: CentrifugoUncertainStage;

  constructor(
    message: string,
    options?: {
      status?: number;
      apiCode?: number;
      code?: number;
      timedOut?: boolean;
      uncertainStage?: CentrifugoUncertainStage;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = "CentrifugoServerApiError";
    this.status = options?.status;
    this.apiCode = options?.apiCode;
    this.code = options?.code;
    this.timedOut = options?.timedOut ?? false;
    this.uncertainStage = options?.uncertainStage;
  }
}

/**
 * Node/undici error codes that prove a fetch failed before any HTTP request
 * bytes could have been transmitted to Centrifugo (DNS, TCP connect, TLS
 * handshake, or invalid URL). All other transport rejections are treated as
 * uncertain delivery (`code: 1`).
 */
const DEFINITE_PRE_SEND_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NODATA",
  "EAI_NONAME",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETDOWN",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_INVALID_URL",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
]);

function isDefinitePreSendNetworkError(error: unknown, depth = 0): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (
    let step = depth;
    step < 6 && current && typeof current === "object";
    step += 1
  ) {
    if (seen.has(current)) break;
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") {
      if (
        DEFINITE_PRE_SEND_ERROR_CODES.has(code) ||
        code.startsWith("ERR_SSL_")
      ) {
        return true;
      }
    }
    const subErrors = (current as { errors?: unknown }).errors;
    if (Array.isArray(subErrors) && subErrors.length > 0) {
      if (
        subErrors.every((subError) =>
          isDefinitePreSendNetworkError(subError, step + 1),
        )
      ) {
        return true;
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function getCentrifugoServerApiConfig(): CentrifugoServerApiConfig | null {
  if (
    process.env.CENTRIFUGO_SERVER_API_ENABLED?.trim().toLowerCase() !== "true"
  ) {
    return null;
  }

  const rawUrl = process.env.CENTRIFUGO_API_URL?.trim();
  const apiKey = process.env.CENTRIFUGO_API_KEY?.trim();
  if (!rawUrl || !apiKey) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  const normalizedPath = parsed.pathname
    .replace(/\/+$/, "")
    .replace(/\/api$/, "");
  const apiUrl = `${parsed.origin}${normalizedPath}`;

  return { apiUrl, apiKey };
}

/**
 * True when operators explicitly enable the Centrifugo HTTP Server API via
 * `CENTRIFUGO_SERVER_API_ENABLED=true` AND provide both a valid http/https
 * `CENTRIFUGO_API_URL` and non-empty `CENTRIFUGO_API_KEY`.
 */
export function isCentrifugoServerApiConfigured(): boolean {
  return getCentrifugoServerApiConfig() !== null;
}

async function postCentrifugoServerApi<TResponse>(
  path: string,
  body: Record<string, unknown>,
  options?: CentrifugoServerApiOptions,
): Promise<TResponse> {
  const config = getCentrifugoServerApiConfig();
  if (!config) {
    throw new CentrifugoServerApiError(
      "Centrifugo HTTP Server API is not configured",
    );
  }

  options?.signal?.throwIfAborted();

  const timeoutMs =
    options?.timeoutMs ?? CENTRIFUGO_SERVER_API_DEFAULT_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options?.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  let response: Response;
  try {
    response = await fetch(`${config.apiUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": config.apiKey,
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (options?.signal?.aborted) {
      throw options.signal.reason ?? error;
    }
    if (
      timeoutSignal.aborted ||
      (error instanceof Error && error.name === "TimeoutError")
    ) {
      throw new CentrifugoServerApiError(
        `Centrifugo server API ${path} timed out after ${timeoutMs}ms`,
        {
          code: 1,
          timedOut: true,
          uncertainStage: "request_timeout",
          cause: error,
        },
      );
    }
    const definitePreSend = isDefinitePreSendNetworkError(error);
    throw new CentrifugoServerApiError(
      `Centrifugo server API ${path} request failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      {
        ...(definitePreSend
          ? {}
          : { code: 1, uncertainStage: "request_transport" }),
        cause: error,
      },
    );
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    // A 5xx follows a request that was sent: Centrifugo or a proxy in front of
    // it may have published before failing, so delivery is uncertain. A 4xx is
    // a refusal before publication and stays definite.
    throw new CentrifugoServerApiError(
      `Centrifugo server API ${path} returned HTTP ${response.status}`,
      {
        status: response.status,
        ...(response.status >= 500
          ? { code: 1, uncertainStage: "http_5xx" }
          : {}),
      },
    );
  }

  let payload: TResponse;
  try {
    payload = (await response.json()) as TResponse;
  } catch (error) {
    if (options?.signal?.aborted) {
      throw options.signal.reason ?? error;
    }
    if (
      timeoutSignal.aborted ||
      (error instanceof Error && error.name === "TimeoutError")
    ) {
      throw new CentrifugoServerApiError(
        `Centrifugo server API ${path} response timed out after ${timeoutMs}ms`,
        {
          code: 1,
          timedOut: true,
          uncertainStage: "response_timeout",
          cause: error,
        },
      );
    }
    throw new CentrifugoServerApiError(
      `Centrifugo server API ${path} returned invalid JSON`,
      { code: 1, uncertainStage: "response_unreadable", cause: error },
    );
  }

  return payload;
}

function throwIfApiError(
  path: string,
  error: CentrifugoApiErrorBody | undefined,
): void {
  if (!error) return;
  throw new CentrifugoServerApiError(
    `Centrifugo server API ${path} error ${error.code ?? "unknown"}: ${
      error.message ?? "unknown"
    }`,
    { apiCode: error.code },
  );
}

/**
 * Publish a payload to a Centrifugo channel via HTTP Server API (`POST /api/publish`),
 * avoiding temporary WebSocket subscriptions and 100% publisher self-echo.
 */
export async function publishViaCentrifugoServerApi(
  channel: string,
  data: Record<string, unknown>,
  options?: CentrifugoServerApiOptions,
): Promise<void> {
  const payload = await postCentrifugoServerApi<
    CentrifugoSingleApiResponse<Record<string, unknown>>
  >("/api/publish", { channel, data }, options);
  throwIfApiError("/api/publish", payload.error);
}

/**
 * Query presence for a single channel via Centrifugo HTTP Server API (`POST /api/presence`).
 */
export async function presenceViaCentrifugoServerApi(
  channel: string,
  options?: CentrifugoServerApiOptions,
): Promise<CentrifugoServerPresenceResult> {
  const payload = await postCentrifugoServerApi<
    CentrifugoSingleApiResponse<{
      presence?: Record<string, CentrifugoServerPresenceClient>;
    }>
  >("/api/presence", { channel }, options);
  throwIfApiError("/api/presence", payload.error);
  return {
    presence: payload.result?.presence ?? {},
  };
}

/**
 * Query presence for multiple channels in one HTTP round-trip via Centrifugo v5
 * batch API (`POST /api/batch` with `parallel: true`).
 */
export async function batchPresenceViaCentrifugoServerApi(
  channels: readonly string[],
  options?: CentrifugoServerApiOptions,
): Promise<Map<string, CentrifugoServerPresenceResult>> {
  const results = new Map<string, CentrifugoServerPresenceResult>();
  if (channels.length === 0) {
    return results;
  }

  const payload = await postCentrifugoServerApi<CentrifugoBatchApiResponse>(
    "/api/batch",
    {
      parallel: true,
      commands: channels.map((channel) => ({
        presence: { channel },
      })),
    },
    options,
  );
  throwIfApiError("/api/batch", payload.error);

  const replies = payload.replies;
  if (!Array.isArray(replies) || replies.length !== channels.length) {
    throw new CentrifugoServerApiError(
      `Centrifugo server API /api/batch returned ${
        Array.isArray(replies) ? replies.length : "invalid"
      } replies for ${channels.length} channels`,
    );
  }

  for (let i = 0; i < channels.length; i += 1) {
    const reply = replies[i];
    if (!reply || typeof reply !== "object") {
      throw new CentrifugoServerApiError(
        `Centrifugo server API /api/batch returned invalid reply at index ${i}`,
      );
    }
    throwIfApiError("/api/batch", reply.error ?? reply.presence?.error);
    const presence =
      reply.presence?.presence ?? reply.presence?.result?.presence ?? {};
    results.set(channels[i], { presence });
  }

  return results;
}
