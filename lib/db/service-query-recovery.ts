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
 * access check. `browser_handoff_edge_dns`: only in an agent-long run scope.
 */
export type ServiceQueryRecoveryAdmission =
  "unmeasured_suspension_read" | "browser_handoff_edge_dns";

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
): ServiceQueryRecoveryAttempt | undefined {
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
  // A request timeout before any response is admitted only for the signed goal
  // read. Timed-out response bodies and "terminated" timeouts stay excluded.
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

const PRODUCTION_ORIGIN = "https://convex.haiusercontent.com";
const EDGE_DNS_TITLE =
  "DNS resolution error | convex.haiusercontent.com | Cloudflare";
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
 * Cloudflare's own Error 1001 page for the Production domain: one exact title
 * plus its "Error 1001" heading or its `errorCode: 1001` script property.
 * Cloudflare documents 1001 as HTTP 409. Contrary headers, when present, veto.
 */
const isEdgeDnsErrorPage = (
  status: number,
  headers: Headers,
  text: string,
): boolean => {
  if (
    status !== 409 ||
    text.length > MAX_EDGE_PAGE_LENGTH ||
    !/^\s*(?:<!doctype html\s*>|<html(?:\s|>))/i.test(text)
  )
    return false;
  const contentType = headers.get("content-type");
  const server = headers.get("server");
  const errorType = headers.get("cf-error-type");
  if (contentType !== null && !/^text\/html(?:;|$)/i.test(contentType))
    return false;
  if (server !== null && server.toLowerCase() !== "cloudflare") return false;
  if (errorType !== null && errorType !== "1001") return false;
  const titles = elementBodies(text, "title", 2);
  if (titles.length !== 1 || titles[0].trim() !== EDGE_DNS_TITLE) return false;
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
 * A signed Browser handoff read on Production that Cloudflare's edge answered
 * with its DNS resolution error (1001) instead of reaching Convex. Only an
 * agent-long run scope accepts this admission; every other response is kept.
 */
export function reserveEdgeDnsResponseRecovery(
  url: URL,
  deployment: string,
  functionName: string | undefined,
  signed: boolean,
  response: { status: number; headers: Headers },
  text: string,
): ServiceQueryRecoveryAttempt | undefined {
  if (
    !signed ||
    url.origin !== PRODUCTION_ORIGIN ||
    new URL(deployment).origin !== PRODUCTION_ORIGIN ||
    url.pathname !== "/api/query" ||
    (functionName !== "browserHandoffs:getForBackend" &&
      functionName !== "browserHandoffs:getExitNotesForBackend") ||
    !isEdgeDnsErrorPage(response.status, response.headers, text)
  )
    return;
  return serviceQueryRecoveryRuntime[serviceQueryRecoveryKey]?.(
    "browser_handoff_edge_dns",
  );
}
