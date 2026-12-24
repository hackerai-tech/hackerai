// Convex also analyzes service-client. Keep the Node request/run scope behind
// this bridge, as with service-transport-observation.
export const serviceQueryRecoveryKey = Symbol.for(
  "hackerai.serviceQueryRecovery.v1",
);

export interface ServiceQueryRecoveryAttempt {
  signal: AbortSignal;
  remaining: number;
}

/**
 * `unmeasured_suspension_read`: only inside the Agent worker's opted-in first
 * access check. `browser_handoff_edge` and `browser_state_read`:
 * only in an agent-long run scope, never its first check.
 * `suspension_read_http_520`: only in that check inside an agent-long run.
 */
export type ServiceQueryRecoveryAdmission =
  | "unmeasured_suspension_read"
  | "browser_handoff_edge"
  | "browser_state_read"
  | "suspension_read_http_520";

export const serviceQueryRecoveryRuntime = globalThis as typeof globalThis & {
  [serviceQueryRecoveryKey]?: (
    admission?: ServiceQueryRecoveryAdmission,
  ) => ServiceQueryRecoveryAttempt | undefined;
};

// Same AsyncLocalStorage the Node module installs; read without reserving.
const scopeKey = Symbol.for("hackerai.serviceQueryRecoveryScope.v1");
const scopeRuntime = globalThis as typeof globalThis & {
  [scopeKey]?: { getStore(): unknown };
};

/**
 * True inside a request/run recovery scope, even after its retries are spent
 * or its owner ended. That scope then owns response-termination retries, so
 * helpers must not add their own.
 */
export const hasServiceQueryRecoveryScope = (): boolean =>
  scopeRuntime[scopeKey]?.getStore() !== undefined;

/** Which agent-long check issued a suspension read. Fixed code labels only. */
const suspensionReadCallers = [
  "startup",
  "stream_setup",
  "approval",
  "user_wait",
  "auto_review",
] as const;
export type SuspensionReadCaller = (typeof suspensionReadCallers)[number];

// Separate from the recovery scope: a label never affects a retry decision.
export const suspensionReadCallerKey = Symbol.for(
  "hackerai.suspensionReadCaller.v1",
);
const callerRuntime = globalThis as typeof globalThis & {
  [suspensionReadCallerKey]?: { getStore(): unknown };
};

/** The labeled check this read runs in, or undefined for every other caller. */
export const getSuspensionReadCaller = (): SuspensionReadCaller | undefined => {
  const caller = callerRuntime[suspensionReadCallerKey]?.getStore();
  return suspensionReadCallers.find((label) => label === caller);
};

const recoverableQueries = new Set([
  "agentGoals:getForBackend",
  "chats:getChatById",
  "chats:getChatStatusForBackend",
  "localSandbox:listConnectionsForBackend",
  "localSandbox:resolveEnvironmentPreferenceForBackend",
  "browserHandoffs:getForBackend",
  "browserHandoffs:getExitNotesForBackend",
  "userSuspensions:getActiveByUser",
  "findingHunts:getHistoryForBackend",
  "findingAgentRetests:getHistoryForBackend",
]);

export function reserveServiceQueryRecovery(
  url: URL,
  functionName: string | undefined,
  error: unknown,
  statusCode: number | undefined,
  signed = false,
  method?: string,
):
  | (ServiceQueryRecoveryAttempt & { reason?: "browser_state_connect_timeout" })
  | undefined {
  // HTTP/application/auth errors and every mutation/action remain unchanged.
  // A body reset after HTTP 200 is eligible; a failed 4xx/5xx body is not.
  if (
    url.pathname !== "/api/query" ||
    !functionName ||
    !recoverableQueries.has(functionName) ||
    (statusCode !== undefined && statusCode !== 200) ||
    !(error instanceof TypeError) ||
    !["fetch failed", "terminated"].includes(error.message)
  )
    return;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  // The client checks the deployment origin before signing. Only a failed
  // connection before headers qualifies, never a response or an auth denial.
  if (
    code === "UND_ERR_CONNECT_TIMEOUT" &&
    error.message === "fetch failed" &&
    statusCode === undefined &&
    signed &&
    method === "POST" &&
    url.origin === PRODUCTION_ORIGIN &&
    functionName === "browserHandoffs:getForBackend"
  ) {
    const attempt =
      serviceQueryRecoveryRuntime[serviceQueryRecoveryKey]?.(
        "browser_state_read",
      );
    return attempt && { ...attempt, reason: "browser_state_connect_timeout" };
  }
  // ETIMEDOUT remains specific to the goal read.
  const goalRequestTimeout =
    code === "ETIMEDOUT" &&
    functionName === "agentGoals:getForBackend" &&
    statusCode === undefined &&
    error.message === "fetch failed";
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET" || goalRequestTimeout)
    return serviceQueryRecoveryRuntime[serviceQueryRecoveryKey]?.();
  // A pre-response "fetch failed" with no measured cause code, on the signed
  // suspension read. Only an opted-in startup scope accepts this admission.
  if (
    code === undefined &&
    signed &&
    functionName === "userSuspensions:getActiveByUser" &&
    statusCode === undefined &&
    error.message === "fetch failed"
  )
    return serviceQueryRecoveryRuntime[serviceQueryRecoveryKey]?.(
      "unmeasured_suspension_read",
    );
}

export const CONVEX_INTERNAL_ERROR_REPLY = `{"code":"InternalServerError","message":"Your request couldn't be completed. Try again later."}`;
const PRODUCTION_ORIGIN = "https://convex.haiusercontent.com";
const EDGE_DNS_TITLE =
  "DNS resolution error | convex.haiusercontent.com | Cloudflare";
const ORIGIN_520_TITLE =
  "haiusercontent.com | 520: Web server is returning an unknown error";
// Bound scanning of the buffered response body in UTF-16 code units.
const MAX_EDGE_PAGE_LENGTH = 64 * 1024;
const MAX_ELEMENTS = 16;

/**
 * Bodies of up to `limit` lowercase `<tag>` elements, as Cloudflare writes
 * them, found by index search so a hostile body cannot cause backtracking.
 */
const elementBodies = (html: string, tag: string, limit: number) => {
  const bodies: string[] = [];
  for (let at = 0; bodies.length < limit;) {
    const start = html.indexOf(`<${tag}`, at);
    if (start < 0) break;
    at = start + tag.length + 1;
    if (!/[\s>]/.test(html[at] ?? "")) continue;
    const open = html.indexOf(">", at);
    const close = open < 0 ? -1 : html.indexOf(`</${tag}>`, open);
    if (close < 0) break;
    bodies.push(html.slice(open + 1, close));
    at = close;
  }
  return bodies;
};

/**
 * True for a bounded HTML document with exactly one `title` equal to `title`.
 * Contrary headers, when present, veto: a non-HTML type, another server, or a
 * Cloudflare error type that disagrees with the expected code.
 */
const hasEdgePageTitle = (
  headers: Headers,
  text: string,
  title: string,
  errorType: "1001" | "520",
): boolean => {
  if (
    text.length > MAX_EDGE_PAGE_LENGTH ||
    !/^\s*(?:<!doctype html\s*>|<html(?:\s|>))/i.test(text)
  )
    return false;
  const contentType = headers.get("content-type");
  const server = headers.get("server");
  const cfErrorType = headers.get("cf-error-type");
  if (contentType !== null && !/^text\/html(?:;|$)/i.test(contentType))
    return false;
  if (server !== null && server.toLowerCase() !== "cloudflare") return false;
  if (cfErrorType !== null && cfErrorType !== errorType) return false;
  const titles = elementBodies(text, "title", 2);
  return titles.length === 1 && titles[0].trim() === title;
};

/**
 * Cloudflare's own Error 1001 page for the Production domain: one exact title
 * plus its "Error 1001" heading or its `errorCode: 1001` script property.
 * Cloudflare documents 1001 as HTTP 409.
 */
const isEdgeDnsErrorPage = (
  status: number,
  headers: Headers,
  text: string,
): boolean => {
  if (
    status !== 409 ||
    !hasEdgePageTitle(headers, text, EDGE_DNS_TITLE, "1001")
  )
    return false;
  const heading = elementBodies(text, "h1", MAX_ELEMENTS).some(
    (body) =>
      body.length <= 1024 &&
      body
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim() === "Error 1001",
  );
  return (
    heading ||
    elementBodies(text, "script", MAX_ELEMENTS).some((body) =>
      /(?:^|[{,])\s*errorCode:\s*1001\s*(?=[,}]|$)/.test(body),
    )
  );
};

/**
 * Identify the read when the SDK error is just an HTML page. Use the existing
 * closed list of read names without reserving any recovery budget.
 */
export function reportQueryDnsError(
  url: URL,
  functionName: string | undefined,
  { response, text }: { response: Response; text: string },
) {
  if (
    url.origin !== PRODUCTION_ORIGIN ||
    url.pathname !== "/api/query" ||
    !functionName ||
    !recoverableQueries.has(functionName)
  )
    return;
  try {
    if (!isEdgeDnsErrorPage(response.status, response.headers, text)) return;
    console.info(
      JSON.stringify({
        event: "convex_service_query_dns_error",
        diagnostic_version: 1,
        function_name: functionName,
      }),
    );
  } catch {
    // Header access and logging must never replace the SDK response.
  }
}

/** Cloudflare's own HTTP 520 page for the domain, with no Retry-After. */
const isOrigin520Page = (status: number, headers: Headers, text: string) =>
  status === 520 &&
  !headers.has("retry-after") &&
  hasEdgePageTitle(headers, text, ORIGIN_520_TITLE, "520") &&
  /^\s*<!doctype html\s*>/i.test(text);

/**
 * First signed 520 with no transport retry reserved. Schedules has its own
 * caller-side retry, so this observation says nothing about its final outcome.
 * Reuse the suspension page check only after the recovery decision is final.
 */
export function reportUnrecoveredQuery520(
  url: URL,
  functionName: string | undefined,
  { response, text }: { response: Response; text: string },
) {
  if (
    url.origin !== PRODUCTION_ORIGIN ||
    url.pathname !== "/api/query" ||
    (functionName !== "userSuspensions:getActiveByUser" &&
      functionName !== "findingReports:list")
  )
    return;
  try {
    const retryAfter = response.headers.has("retry-after");
    if (typeof retryAfter !== "boolean") return;
    console.info(
      JSON.stringify({
        event: "convex_service_query_520_observed",
        diagnostic_version: 1,
        function_name: functionName,
        retry_after: retryAfter,
        ...(functionName === "userSuspensions:getActiveByUser" && {
          suspension_page_matches: isOrigin520Page(
            response.status,
            response.headers,
            text,
          ),
        }),
      }),
    );
  } catch {
    // Missing evidence must not change the error delivered to the SDK.
  }
}

// Only the status and ray were retained for the 524. Match those without
// inspecting the body, and defer to any contrary headers or retry guidance.
const isEdgeTimeout = (status: number, headers: Headers) => {
  if (status !== 524) return false;
  const server = headers.get("server");
  const cfErrorType = headers.get("cf-error-type");
  return (
    /^[0-9a-f]{16}-[A-Z]{3}$/.test(headers.get("cf-ray") ?? "") &&
    !headers.has("retry-after") &&
    !headers.has("cf-mitigated") &&
    (server === null || server.toLowerCase() === "cloudflare") &&
    (cfErrorType === null || cfErrorType === "524")
  );
};

export type ServiceQueryRecoveryReason =
  EdgeResponseRecoveryReason | "browser_state_connect_timeout";

export type EdgeResponseRecoveryReason =
  | "cloudflare_1001_http_409"
  | "cloudflare_http_520"
  | "cloudflare_http_524"
  | "convex_internal_http_503"
  | "convex_internal_http_500";

/**
 * Signed Production reads in an agent-long run only. Browser handoff reads
 * admit Cloudflare DNS error 1001, HTTP 520 and the specific Convex 503 below.
 * Only state reads admit 524 and that same Convex body on HTTP 500. The
 * opted-in first suspension check admits only the Cloudflare 520 page.
 */
export function reserveEdgeResponseRecovery(
  url: URL,
  deployment: string,
  functionName: string | undefined,
  signed: boolean,
  response: { status: number; headers: Headers },
  text: string,
):
  | { attempt: ServiceQueryRecoveryAttempt; reason: EdgeResponseRecoveryReason }
  | undefined {
  if (
    !signed ||
    url.origin !== PRODUCTION_ORIGIN ||
    new URL(deployment).origin !== PRODUCTION_ORIGIN ||
    url.pathname !== "/api/query"
  )
    return;
  const reserve = serviceQueryRecoveryRuntime[serviceQueryRecoveryKey];
  if (!reserve) return;
  if (
    functionName === "userSuspensions:getActiveByUser" &&
    isOrigin520Page(response.status, response.headers, text)
  ) {
    const attempt = reserve("suspension_read_http_520");
    if (attempt) return { attempt, reason: "cloudflare_http_520" };
  }
  const stateRead = functionName === "browserHandoffs:getForBackend";
  if (stateRead || functionName === "browserHandoffs:getExitNotesForBackend") {
    // Compare the entire reply so other 5xxs and richer error bodies pass through.
    if (
      (response.status === 503 || (stateRead && response.status === 500)) &&
      text === CONVEX_INTERNAL_ERROR_REPLY
    ) {
      try {
        if (
          response.headers.has("retry-after") ||
          response.headers.has("cf-mitigated")
        )
          return;
      } catch {
        // Unreadable retry guidance must not authorize another request.
        return;
      }
      const attempt = reserve("browser_handoff_edge");
      if (attempt)
        return {
          attempt,
          reason:
            response.status === 500
              ? "convex_internal_http_500"
              : "convex_internal_http_503",
        };
      return;
    }
    if (isEdgeDnsErrorPage(response.status, response.headers, text)) {
      const attempt = reserve("browser_handoff_edge");
      if (attempt) return { attempt, reason: "cloudflare_1001_http_409" };
    }
    if (stateRead && isEdgeTimeout(response.status, response.headers)) {
      const attempt = reserve("browser_state_read");
      if (attempt) return { attempt, reason: "cloudflare_http_524" };
    }
    if (
      response.status === 520 &&
      !response.headers.has("cf-mitigated") &&
      isOrigin520Page(response.status, response.headers, text)
    ) {
      const attempt = reserve("browser_handoff_edge");
      if (attempt) return { attempt, reason: "cloudflare_http_520" };
    }
  }
}
