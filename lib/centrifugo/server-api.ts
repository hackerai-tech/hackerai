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
 * Error raised by Centrifugo HTTP Server API calls.
 * When a request exceeds its timeout, `code` is set to `1` so downstream
 * publish-uncertainty guards (`isCentrifugoPublishTimeout`) treat an HTTP
 * publish timeout identically to a Centrifuge SDK publish timeout.
 */
export class CentrifugoServerApiError extends Error {
  readonly status?: number;
  readonly apiCode?: number;
  readonly code?: number;
  readonly timedOut: boolean;

  constructor(
    message: string,
    options?: {
      status?: number;
      apiCode?: number;
      code?: number;
      timedOut?: boolean;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = "CentrifugoServerApiError";
    this.status = options?.status;
    this.apiCode = options?.apiCode;
    this.code = options?.code;
    this.timedOut = options?.timedOut ?? false;
  }
}

function getCentrifugoServerApiConfig(): CentrifugoServerApiConfig | null {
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
 * True when both `CENTRIFUGO_API_URL` (valid http/https URL) and
 * `CENTRIFUGO_API_KEY` are configured in the environment.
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
        { code: 1, timedOut: true, cause: error },
      );
    }
    throw new CentrifugoServerApiError(
      `Centrifugo server API ${path} request failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new CentrifugoServerApiError(
      `Centrifugo server API ${path} returned HTTP ${response.status}`,
      { status: response.status },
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
        { code: 1, timedOut: true, cause: error },
      );
    }
    throw new CentrifugoServerApiError(
      `Centrifugo server API ${path} returned invalid JSON`,
      { cause: error },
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
