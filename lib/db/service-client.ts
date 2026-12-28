import {
  CONVEX_INTERNAL_ERROR_REPLY,
  getSuspensionReadCaller,
  reportQueryDnsError,
  reportUnrecoveredQuery520,
  reserveEdgeResponseRecovery,
  reserveServiceQueryRecovery,
  type ServiceQueryRecoveryReason,
  type ServiceQueryRecoveryAttempt,
} from "./service-query-recovery";
import { abortableDelay } from "../utils/abortable-delay";
import { ConvexHttpClient } from "convex/browser";
import { getFunctionName } from "convex/server";
import { convexToJson, jsonToConvex, type Value } from "convex/values";
import { signServiceArgs, type ServiceScope } from "./service-proof";
import { redactSensitiveErrorMessage } from "../utils/error-redaction";
import { observeServiceTransport } from "./service-transport-observation";
import { emitPostHogLog } from "../posthog/logs";
import {
  classifyPublicBackendError,
  observeServiceError,
} from "./service-error-observation";

const safeFunctionName = (name: unknown, secrets: string[]) =>
  typeof name === "string" &&
  name.length <= 128 &&
  /^[a-zA-Z0-9_/.-]+:[a-zA-Z0-9_$]+$/.test(name) &&
  !secrets.some((secret) => name.includes(secret))
    ? name
    : undefined;

const SUBAGENT_LIST_QUERY = "subagents:listForParentBackend";
const PROOF_TIMING_CAP_MS = 300_000;
const BACKEND_REQUEST_ID = /^\[Request ID: ([a-f0-9]{16})\]/;
const elapsedMs = (from: number, to: number) =>
  Math.min(PROOF_TIMING_CAP_MS, Math.max(0, Math.round(to - from)));

type SampledRead = "status" | "state" | "notes";

function sampledReadKind(name: string | undefined): SampledRead | undefined {
  switch (name) {
    case "chats:getChatStatusForBackend":
      return "status";
    case "browserHandoffs:getForBackend":
      return "state";
    case "browserHandoffs:getExitNotesForBackend":
      return "notes";
  }
}

// Compare the slow tail against a 1/256 client sample without logging IDs.
// Prior service use is observable on some sockets only. Missing is not false.
function reportReadSuccess(
  kind: SampledRead,
  headersMs: number,
  clientId: string | undefined,
  observation: ReturnType<typeof observeServiceTransport>,
) {
  const slow = headersMs >= 2_500;
  if (!slow && !clientId?.startsWith("00")) return;
  try {
    const {
      socket_prior_service_use_observed: prior,
      socket_connection_age_ms: age,
      socket_previous_dispatch_age_ms: idle,
    } = observation.snapshot();
    const duration = (value: unknown) =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0
        ? value
        : undefined;
    console.info(
      JSON.stringify({
        ...(kind === "status"
          ? { event: "convex_status_read_success_sampled" }
          : {
              event: "convex_browser_handoff_read_success_sampled",
              read_kind: kind,
            }),
        sample_reason: slow ? "slow" : "baseline",
        headers_ms: headersMs,
        socket_prior_service_use_observed:
          typeof prior === "boolean" ? prior : undefined,
        socket_connection_age_ms: duration(age),
        socket_previous_dispatch_age_ms: duration(idle),
      }),
    );
  } catch {
    // A missing observation or failed log must not change the SDK response.
  }
}

/** Bounded status supplied to an opted-in, caller-scoped signed query. */
export type ServiceQueryResponseObserver = (response: {
  status: number;
  hasRetryAfter: boolean;
}) => void;

// Record only the presence of guidance or mitigation. Return neither value
// when headers are unreadable so missing evidence never looks like "false".
function edgeHeaderPresence(response: Response) {
  try {
    const headers = response.headers;
    const retryAfter = headers.has("retry-after");
    const mitigated = headers.has("cf-mitigated");
    if (typeof retryAfter !== "boolean" || typeof mitigated !== "boolean")
      return;
    return { retryAfter, mitigated };
  } catch {
    return;
  }
}

function query503Fields(response: Response) {
  const presence = edgeHeaderPresence(response);
  return presence
    ? {
        query_503_retry_after_v1: presence.retryAfter,
        query_503_cf_mitigated_v1: presence.mitigated,
      }
    : {};
}

/** Reduce the declared content type to a closed label; the body is not read. */
function declaredResponseType(response: Response) {
  try {
    const type = response.headers.get("content-type");
    if (!type) return "unknown";
    if (/^\s*text\/html\s*(?:;|$)/i.test(type)) return "html";
    if (/^\s*application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i.test(type))
      return "json";
    return "other";
  } catch {
    return "unknown";
  }
}

/** Which labeled agent-long check got a 502. Other callers add nothing. */
function suspension502Fields(response: Response) {
  const caller = getSuspensionReadCaller();
  if (!caller) return;
  const presence = edgeHeaderPresence(response);
  return {
    suspension_502_caller_v1: caller,
    suspension_502_response_type_v1: declaredResponseType(response),
    suspension_502_retry_after_v1: presence?.retryAfter,
    suspension_502_cf_mitigated_v1: presence?.mitigated,
  };
}

/** Bounded evidence for a Browser handoff read that receives HTTP 502. */
function browserHandoff502Fields(response: Response) {
  const presence = edgeHeaderPresence(response);
  return {
    browser_handoff_502_response_type_v1: declaredResponseType(response),
    browser_handoff_502_retry_after_v1: presence?.retryAfter,
    browser_handoff_502_cf_mitigated_v1: presence?.mitigated,
  };
}

/**
 * Classify HTTP 500 for opted-in list and history reads, including GET Schedules.
 * Only signed, observed reads reach this helper. It cannot authorize a retry.
 */
function reportSchedulesRead500(
  url: URL,
  functionName: string | undefined,
  { response, text }: { response: Response; text: string },
) {
  if (
    url.pathname !== "/api/query" ||
    (functionName !== "userSuspensions:getActiveChatAccessBlockByUser" &&
      functionName !== "findingReports:list")
  )
    return;
  try {
    const presence = edgeHeaderPresence(response);
    console.info(
      JSON.stringify({
        event: "convex_service_query_500_observed",
        diagnostic_version: 1,
        function_name: functionName,
        response_kind:
          text === CONVEX_INTERNAL_ERROR_REPLY
            ? "convex_internal_error"
            : "other",
        retry_after: presence?.retryAfter,
        cf_mitigated: presence?.mitigated,
      }),
    );
  } catch {
    // A failed log must not change the error delivered to the SDK.
  }
}

/** Wrap SDK RPCs with scoped service proofs, error redaction and bounded diagnostics. */
export function createServiceFetch(
  deployment: string,
  transport: typeof fetch = globalThis.fetch,
  clientInstanceId?: string,
  clientSignal?: AbortSignal,
  onServiceQueryResponse?: ServiceQueryResponseObserver,
): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const endpoint = url.pathname.split("/").pop();
    const type = endpoint === "query_at_ts" ? "query" : endpoint;
    if (!["query", "mutation", "action"].includes(type ?? "")) {
      // Never silently send credentials through a new/unsupported RPC format.
      if (
        typeof init?.body === "string" &&
        init.body.includes('"serviceKey"')
      ) {
        throw new Error("Unsupported service RPC transport");
      }
      return transport(input, init);
    }
    if (
      url.origin !== new URL(deployment).origin ||
      typeof init?.body !== "string"
    ) {
      throw new Error("Invalid service RPC destination");
    }
    const body = JSON.parse(init.body);
    if (
      body.format !== "convex_encoded_json" ||
      !Array.isArray(body.args) ||
      body.args.length !== 1
    ) {
      throw new Error("Unsupported service RPC format");
    }
    const args = jsonToConvex(body.args[0]) as Record<string, unknown>;
    const secret =
      typeof args.serviceKey === "string" ? args.serviceKey : undefined;
    const functionName = safeFunctionName(body.path, secret ? [secret] : []);
    // Browser safety reads also report rejections the SDK only surfaces as a
    // generic Error, including errors without the native receipt used below.
    const readKind =
      type === "query" ? sampledReadKind(functionName) : undefined;
    const browserHandoffRead = readKind === "state" || readKind === "notes";
    // Monotonic marks only; the proof keeps its wall-clock Date.now timestamp.
    let proofTiming:
      | { capturedAt: number; dispatchedAt?: number; headersAt?: number }
      | undefined;
    if ("serviceKey" in args) {
      const scope = {
        deployment,
        name: body.path,
        type: type as ServiceScope["type"],
      };
      let signed;
      // Distinguish time spent before dispatch from the wait for headers
      // when Convex rejects a proof. Keep retries out of this measurement.
      if (
        (type === "query" && functionName === SUBAGENT_LIST_QUERY) ||
        (init.method === "POST" &&
          url.pathname === "/api/query" &&
          (browserHandoffRead ||
            functionName === "subagents:getForBackend" ||
            functionName === "subagents:getAuthSnapshotForBackend" ||
            functionName === "projects:getProjectForBackend"))
      ) {
        const issuedAt = Date.now();
        proofTiming = { capturedAt: performance.now() };
        signed = await signServiceArgs(scope, args, issuedAt);
      } else signed = await signServiceArgs(scope, args);
      body.args = [convexToJson(signed as Value)];
    }
    const clientId =
      clientInstanceId &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientInstanceId) &&
      (!secret || !clientInstanceId.includes(secret))
        ? clientInstanceId
        : undefined;
    const startedAt = Date.now();
    // A sent body is a local milestone, not evidence of delivery to Convex.
    let statusBodySentAt: number | undefined;
    const observation = observeServiceTransport(
      url,
      readKind === "status" &&
        clientSignal &&
        secret &&
        init.method === "POST" &&
        url.pathname === "/api/query"
        ? {
            onBodySent: () => {
              statusBodySentAt ??= performance.now();
            },
          }
        : undefined,
    );
    let stage: "request" | "response_body" = "request";
    let statusCode: number | undefined;
    let cfRay: string | undefined;
    let query503: ReturnType<typeof query503Fields> | undefined;
    let suspension502: ReturnType<typeof suspension502Fields>;
    let browserHandoff502: ReturnType<typeof browserHandoff502Fields>;
    let reported = false;
    /** Emit one bounded failure receipt per RPC without replacing its result. */
    const reportFailure = (
      reason: "http_4xx" | "http_5xx" | "application_error" | "transport_error",
      error?: unknown,
      applicationError?: { errorMessage?: unknown; errorData?: unknown },
    ) => {
      if (reported) return;
      reported = true;
      // At most one failure diagnostic attempt per RPC. Never include arguments,
      // raw headers, URLs, response bodies or arbitrary error messages/codes.
      // Reporting must not replace the original transport result or error.
      try {
        const code =
          error instanceof Error && error.cause instanceof Error
            ? (error.cause as NodeJS.ErrnoException).code
            : (error as NodeJS.ErrnoException | undefined)?.code;
        const syscall =
          error instanceof Error && error.cause instanceof Error
            ? (error.cause as NodeJS.ErrnoException).syscall
            : (error as NodeJS.ErrnoException | undefined)?.syscall;
        // Only Convex's public receipt prefix; the remaining message can carry
        // application content.
        const requestId =
          typeof applicationError?.errorMessage === "string"
            ? BACKEND_REQUEST_ID.exec(
                applicationError.errorMessage.slice(0, 256),
              )?.[1]
            : undefined;
        const snapshot = observation.snapshot();
        // The SDK proxy wraps non-Error rejections and may redact an Error.
        // Compare before that boundary. A concurrent stop alone is not a match.
        let lookupAbort:
          | "active"
          | "different"
          | "matched_error"
          | "matched_non_error"
          | undefined;
        if (
          reason === "transport_error" &&
          stage === "request" &&
          init.method === "POST" &&
          url.pathname === "/api/query" &&
          secret &&
          clientSignal &&
          (functionName === "localSandbox:listConnectionsForBackend" ||
            functionName ===
              "localSandbox:resolveEnvironmentPreferenceForBackend")
        ) {
          try {
            if (!clientSignal.aborted) lookupAbort = "active";
            else if (error !== clientSignal.reason) lookupAbort = "different";
            else
              lookupAbort =
                error instanceof Error ? "matched_error" : "matched_non_error";
          } catch {
            // An unreadable reason must not suppress the failure receipt.
          }
        }
        let statusWaitMs: number | undefined;
        if (
          reason === "transport_error" &&
          stage === "request" &&
          statusBodySentAt !== undefined &&
          snapshot.transport_request_count === 1 &&
          snapshot.transport_observation === "request_body_sent"
        ) {
          try {
            const now = performance.now();
            if (
              Number.isFinite(now) &&
              Number.isFinite(statusBodySentAt) &&
              now >= statusBodySentAt
            )
              statusWaitMs = elapsedMs(statusBodySentAt, now);
          } catch {
            // Keep the existing failure receipt even if timing is unavailable.
          }
        }
        console.warn(
          JSON.stringify({
            event: "convex_service_rpc_failed",
            ...(browserHandoffRead
              ? { browser_handoff_read_diagnostic_version: 1 }
              : {}),
            ...(clientId ? { client_instance_id: clientId } : {}),
            rpc_kind: type,
            ...(functionName ? { function_name: functionName } : {}),
            stage,
            reason,
            ...snapshot,
            local_lookup_transport_abort_v1: lookupAbort,
            status_body_sent_wait_ms_v1: statusWaitMs,
            ...query503,
            ...suspension502,
            ...browserHandoff502,
            ...(cfRay ? { cf_ray: cfRay } : {}),
            ...(["connect", "read", "write", "shutdown"].includes(syscall ?? "")
              ? { transport_syscall: syscall }
              : {}),
            ...(statusCode !== undefined ? { status_code: statusCode } : {}),
            ...([
              "ECONNRESET",
              "ECONNREFUSED",
              "ETIMEDOUT",
              "ENOTFOUND",
              "EAI_AGAIN",
              "UND_ERR_CONNECT_TIMEOUT",
              "UND_ERR_HEADERS_TIMEOUT",
              "UND_ERR_BODY_TIMEOUT",
              "UND_ERR_SOCKET",
            ].includes(code ?? "")
              ? { transport_code: code }
              : {}),
            ...(requestId && (!secret || !requestId.includes(secret))
              ? { backend_request_id: requestId }
              : {}),
            ...(applicationError
              ? {
                  error_data_present: applicationError.errorData !== undefined,
                  ...observeServiceError(applicationError),
                }
              : {}),
            transport_elapsed_ms: Math.max(0, Date.now() - startedAt),
          }),
        );
      } catch {
        // Diagnostics are best effort, including when logging itself fails.
      }
    };
    // A platform timeout can kill the request before transport rejects. Record
    // which await is still pending once, without aborting or retrying the RPC.
    const pendingWarning = setTimeout(() => {
      try {
        console.warn(
          JSON.stringify({
            event: "convex_service_rpc_pending",
            ...(clientId ? { client_instance_id: clientId } : {}),
            rpc_kind: type,
            ...(functionName ? { function_name: functionName } : {}),
            stage,
            // The platform can end the request before reportFailure runs.
            ...observation.snapshot(),
            ...(statusCode !== undefined ? { status_code: statusCode } : {}),
            transport_elapsed_ms: Math.max(0, Date.now() - startedAt),
          }),
        );
      } catch {
        // A diagnostic must not interrupt the pending RPC.
      }
    }, 10_000);
    pendingWarning.unref?.();
    const send = async (retrySignal?: AbortSignal) => {
      retrySignal?.throwIfAborted();
      stage = "request";
      statusCode = undefined;
      cfRay = undefined;
      const response = await observation.run(() => {
        const sendInit = {
          ...init,
          body: JSON.stringify(body),
          ...(retrySignal
            ? {
                signal: init?.signal
                  ? AbortSignal.any([init.signal, retrySignal])
                  : retrySignal,
              }
            : {}),
        };
        if (proofTiming) proofTiming.dispatchedAt = performance.now();
        return transport(input, sendInit);
      });
      if (proofTiming) proofTiming.headersAt = performance.now();
      // Measure the same post-signing interval as failure receipts, excluding
      // body consumption. A second send cannot represent a first-try control.
      const readHeadersMs =
        !retrySignal &&
        clientSignal &&
        secret &&
        init.method === "POST" &&
        url.pathname === "/api/query" &&
        readKind !== undefined
          ? elapsedMs(startedAt, Date.now())
          : undefined;
      statusCode = response.status;
      if (onServiceQueryResponse && type === "query" && secret) {
        try {
          onServiceQueryResponse({
            status: statusCode,
            hasRetryAfter: response.headers.has("retry-after"),
          });
        } catch {
          // Optional observation must not change the query result or receipt.
        }
      }
      // Only the bounded Cloudflare correlation ID is permitted. Never copy
      // arbitrary response headers into logs or the reconstructed SDK response.
      try {
        const ray = response.headers.get("cf-ray");
        if (
          ray &&
          /^[a-f0-9]{16}-[A-Z]{3}$/i.test(ray) &&
          (!secret || !ray.includes(secret))
        )
          cfRay = ray;
      } catch {
        /* Optional diagnostics must not interrupt body consumption. */
      }
      if (
        !reported &&
        statusCode === 503 &&
        init.method === "POST" &&
        url.pathname === "/api/query" &&
        secret
      ) {
        query503 = query503Fields(response);
      }
      if (
        !reported &&
        statusCode === 502 &&
        init.method === "POST" &&
        url.pathname === "/api/query" &&
        functionName === "userSuspensions:getActiveByUser" &&
        secret
      ) {
        suspension502 = suspension502Fields(response);
      }
      if (
        !reported &&
        statusCode === 502 &&
        init.method === "POST" &&
        url.pathname === "/api/query" &&
        browserHandoffRead &&
        secret
      ) {
        browserHandoff502 = browserHandoff502Fields(response);
      }
      if (statusCode >= 500 && statusCode <= 599) reportFailure("http_5xx");
      else if (browserHandoffRead && statusCode >= 400 && statusCode <= 499)
        reportFailure("http_4xx");
      stage = "response_body";
      const text = await response.text();
      return { response, text, readHeadersMs };
    };
    const reportRecovery = (
      outcome:
        | "scheduled"
        | "response_received"
        | "exhausted"
        | "canceled_or_deadline",
      remaining: number,
      reason?: ServiceQueryRecoveryReason,
    ) => {
      try {
        console.info(
          JSON.stringify({
            event: "convex_service_query_recovery",
            function_name: functionName,
            outcome,
            ...(reason ? { reason } : {}),
            remaining_scope_retries: remaining,
            max_scope_retries: 2,
            retry_deadline_ms: 1500,
          }),
        );
      } catch {
        // Logging cannot change the original read or its recovery decision.
      }
    };
    /** The RPC's one extra physical attempt, from a reserved scope retry. */
    const retry = async (
      recovery: ServiceQueryRecoveryAttempt,
      reason?: ServiceQueryRecoveryReason,
    ) => {
      const retrySignal = AbortSignal.any([
        recovery.signal,
        ...(clientSignal ? [clientSignal] : []),
        ...(init?.signal ? [init.signal] : []),
      ]);
      reportRecovery("scheduled", recovery.remaining, reason);
      // A retry signs a new proof; first-attempt timings no longer apply.
      proofTiming = undefined;
      try {
        await abortableDelay(100, retrySignal);
        retrySignal.throwIfAborted();
        // Sign the original arguments, never a previously signed credential.
        // A long first attempt may have used the original proof's lifetime.
        if ("serviceKey" in args) {
          body.args = [
            convexToJson(
              (await signServiceArgs(
                { deployment, name: body.path, type: "query" },
                args,
              )) as Value,
            ),
          ];
        }
        const retried = await send(retrySignal);
        if (reason) retrySignal.throwIfAborted();
        // Full body received, not proof of application access or user recovery.
        reportRecovery("response_received", recovery.remaining, reason);
        return retried;
      } catch (retryError) {
        reportRecovery(
          retrySignal.aborted ? "canceled_or_deadline" : "exhausted",
          recovery.remaining,
          reason,
        );
        throw retryError;
      }
    };
    let received: Awaited<ReturnType<typeof send>>;
    try {
      let firstResponse = false;
      try {
        received = await send();
        firstResponse = true;
      } catch (error) {
        reportFailure("transport_error", error);
        if (clientSignal?.aborted || init?.signal?.aborted) throw error;
        const recovery = reserveServiceQueryRecovery(
          url,
          functionName,
          error,
          statusCode,
          "serviceKey" in args,
          init.method,
        );
        if (!recovery) throw error;
        received = await retry(recovery, recovery.reason);
      }
      if (
        firstResponse &&
        init?.method === "POST" &&
        !clientSignal?.aborted &&
        !init.signal?.aborted
      ) {
        // Only the first response; without a retry it reaches the SDK as is.
        const recovery = reserveEdgeResponseRecovery(
          url,
          deployment,
          functionName,
          "serviceKey" in args,
          received.response,
          received.text,
        );
        if (recovery) received = await retry(recovery.attempt, recovery.reason);
        else if (statusCode === 520 && secret)
          reportUnrecoveredQuery520(url, functionName, received);
        else if (statusCode === 500 && secret && onServiceQueryResponse)
          reportSchedulesRead500(url, functionName, received);
        // Browser reads already emit a named 4xx receipt at headers.
        else if (statusCode === 409 && secret && !browserHandoffRead)
          reportQueryDnsError(url, functionName, received);
      }
    } finally {
      clearTimeout(pendingWarning);
      observation.finish();
    }
    const { response, text } = received;
    // Scrub errors and SDK log lines before the SDK can print or rethrow them.
    // Successful result values are preserved byte-for-byte.
    let result;
    try {
      result = JSON.parse(text);
    } catch {
      return new Response(
        redactSensitiveErrorMessage(
          secret ? text.split(secret).join("[Redacted]") : text,
        ),
        {
          status: response.status,
        },
      );
    }
    if (
      readKind !== undefined &&
      received.readHeadersMs !== undefined &&
      response.status === 200 &&
      result?.status === "success" &&
      Object.hasOwn(result, "value") &&
      !clientSignal?.aborted &&
      !init.signal?.aborted
    ) {
      reportReadSuccess(
        readKind,
        received.readHeadersMs,
        clientId,
        observation,
      );
    }
    if (result?.status === "error" || result?.logLines?.length) {
      const scrub = (value: unknown): unknown => {
        if (typeof value === "string") {
          return redactSensitiveErrorMessage(
            secret ? value.split(secret).join("[Redacted]") : value,
          );
        }
        if (Array.isArray(value)) return value.map(scrub);
        if (value && typeof value === "object") {
          return Object.fromEntries(
            Object.entries(value).map(([key, child]) => [
              key,
              /^(serviceKey|service_key|authorization)$/i.test(key)
                ? "[Redacted]"
                : scrub(child),
            ]),
          );
        }
        return value;
      };
      if (result.status === "error") {
        const backendErrorKind =
          response.status === 200
            ? classifyPublicBackendError(result)
            : undefined;
        // Any RPC's native backend error (SDK request receipt, no ConvexError
        // data) also gets this one receipt, read from its unscrubbed body
        // before the SDK sees the copy. An HTTP 560 keeps its earlier 5xx one.
        if (response.status === 200 && (browserHandoffRead || backendErrorKind))
          reportFailure("application_error", undefined, result);
        // Separate best-effort OTLP receipt for the timed read, joinable to the
        // redacted Convex exception by its native request ID alone.
        try {
          const timing = proofTiming;
          const requestId =
            timing && backendErrorKind && backendErrorKind !== "read_byte_limit"
              ? BACKEND_REQUEST_ID.exec(result.errorMessage.slice(0, 256))?.[1]
              : undefined;
          if (
            requestId &&
            (!secret || !requestId.includes(secret)) &&
            timing?.dispatchedAt !== undefined &&
            timing.headersAt !== undefined
          ) {
            emitPostHogLog({
              level: "warn",
              event: "convex_service_query_proof_timing",
              body: "convex_service_query_proof_timing",
              attributes: {
                function_name: functionName,
                backend_request_id: requestId,
                timestamp_to_dispatch_ms: elapsedMs(
                  timing.capturedAt,
                  timing.dispatchedAt,
                ),
                dispatch_to_headers_ms: elapsedMs(
                  timing.dispatchedAt,
                  timing.headersAt,
                ),
              },
            });
          }
        } catch {
          // Telemetry must not replace the console receipt or RPC result.
        }
        result = scrub(result);
      } else result.logLines = scrub(result.logLines);
      return new Response(JSON.stringify(result), { status: response.status });
    }
    return new Response(text, { status: response.status });
  };
}

export function createServiceConvexClient(
  url: string,
  options?: {
    signal?: AbortSignal;
    onServiceQueryResponse?: ServiceQueryResponseObserver;
  },
): ConvexHttpClient {
  let clientInstanceId: string | undefined;
  try {
    clientInstanceId = globalThis.crypto?.randomUUID();
  } catch {
    // Correlation is optional; it must not prevent creating the client.
  }
  let pendingMutations = 0;
  let mutationSequence = 0;
  let oldestPending:
    { id: number; startedAt: number; functionName?: string } | undefined;
  let warningTimes: number[] = [];
  const observeMutation = (reference: unknown, secrets: string[]) => {
    const startedAt = Date.now();
    let warningAttempted = false;
    const callId = ++mutationSequence;
    const pendingAtStart = pendingMutations++;
    const clientId =
      clientInstanceId &&
      !secrets.some((secret) => clientInstanceId.includes(secret))
        ? clientInstanceId
        : undefined;
    let functionName: string | undefined;
    try {
      functionName = safeFunctionName(
        getFunctionName(reference as Parameters<typeof getFunctionName>[0]),
        secrets,
      );
    } catch {
      // Preserve the SDK's own validation result for unsupported references.
    }
    if (pendingAtStart === 0) {
      oldestPending = { id: callId, startedAt, functionName };
    }
    const timer = setTimeout(() => {
      const now = Date.now();
      warningTimes = warningTimes.filter((time) => now - time < 60_000);
      if (warningTimes.length >= 2) return;
      warningTimes.push(now);
      warningAttempted = true;
      try {
        console.warn(
          JSON.stringify({
            event: "convex_service_mutation_wait_pending",
            ...(clientId ? { client_instance_id: clientId } : {}),
            sdk_call_id: callId,
            ...(functionName ? { function_name: functionName } : {}),
            sdk_elapsed_ms: Math.max(0, now - startedAt),
            pending_mutations_at_start: pendingAtStart,
            pending_mutations_now: pendingMutations,
            ...(oldestPending
              ? {
                  oldest_pending_call_id: oldestPending.id,
                  oldest_pending_function_name: safeFunctionName(
                    oldestPending.functionName,
                    secrets,
                  ),
                  oldest_pending_elapsed_ms: Math.max(
                    0,
                    now - oldestPending.startedAt,
                  ),
                }
              : {}),
          }),
        );
      } catch {
        // Sample at most twice per client per minute, even if logging fails.
      }
    }, 10_000);
    timer.unref?.();
    return (outcome: "fulfilled" | "rejected") => {
      clearTimeout(timer);
      pendingMutations--;
      // Do not guess the oldest remaining call after the tracked one settles.
      if (oldestPending?.id === callId) oldestPending = undefined;
      if (!warningAttempted) return;
      try {
        console.info(
          JSON.stringify({
            event: "convex_service_mutation_wait_settled",
            ...(clientId ? { client_instance_id: clientId } : {}),
            sdk_call_id: callId,
            ...(functionName ? { function_name: functionName } : {}),
            sdk_elapsed_ms: Math.max(0, Date.now() - startedAt),
            outcome,
            pending_mutations_now: pendingMutations,
          }),
        );
      } catch {
        // Diagnostics must not replace the SDK's result or rejection.
      }
    };
  };
  const signal = options?.signal;
  const transport: typeof fetch = signal
    ? (input, init) => {
        signal.throwIfAborted();
        return globalThis.fetch(input, {
          ...init,
          signal: init?.signal
            ? AbortSignal.any([init.signal, signal])
            : signal,
        });
      }
    : globalThis.fetch;
  const client = new ConvexHttpClient(url, {
    fetch: createServiceFetch(
      url,
      transport,
      clientInstanceId,
      signal,
      options?.onServiceQueryResponse,
    ),
  });
  // SDK serialization happens before fetch and can echo the original arguments.
  return new Proxy(client, {
    get(target, property) {
      const method = Reflect.get(target, property, target);
      if (typeof method !== "function") return method;
      if (
        ![
          "query",
          "consistentQuery",
          "mutation",
          "action",
          "function",
        ].includes(String(property))
      ) {
        return method.bind(target);
      }
      return async (...parameters: unknown[]) => {
        const secrets = parameters.flatMap((value) => {
          if (!value || typeof value !== "object") return [];
          const key = (value as Record<string, unknown>).serviceKey;
          return typeof key === "string" && key ? [key] : [];
        });
        const finishObservation =
          property === "mutation"
            ? observeMutation(parameters[0], secrets)
            : undefined;
        let outcome: "fulfilled" | "rejected" = "rejected";
        try {
          const result = await method.apply(target, parameters);
          outcome = "fulfilled";
          return result;
        } catch (error) {
          let message = error instanceof Error ? error.message : String(error);
          for (const secret of secrets)
            message = message.split(secret).join("[Redacted]");
          const clean = redactSensitiveErrorMessage(message);
          if (error instanceof Error && clean === error.message) throw error;
          throw new Error(clean);
        } finally {
          finishObservation?.(outcome);
        }
      };
    },
  });
}
