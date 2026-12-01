import type { GrokBedrockWireObservation } from "@/lib/ai/grok-bedrock-prompt-cap-diagnostic";

export type BedrockStreamRejection = Readonly<{
  parameter: "absent" | "image" | "tool_pairing" | "context_limit" | "other";
  rawFormat: "absent" | "text" | "object" | "unsupported";
  marker: "unavailable" | "tool_pairing" | "media" | "context_limit" | "other";
  /** Exact Grok 4.6 prompt-over-window rejection; counts only. */
  promptContextLimit?: Readonly<{ promptTokens: number; maxTokens: number }>;
}>;

/**
 * Whether the same call forwarded any SDK part other than `stream-start` or
 * `response-metadata` before its exact DeepSeek 1017 downloaded-image 413
 * error part. Unknown parts and earlier error parts count as `nonmetadata`.
 */
export type DeepSeekImageDownloadPriorParts = "metadata_only" | "nonmetadata";

export type OpenRouterStreamErrorContext = Readonly<{
  version: 1;
  source: "sdk_error_part";
  headers: "present" | "absent" | "unreadable" | "unattributable";
  association: "same_call" | "ambiguous";
  generationId?: string;
  requestId?: string;
  bedrockRejection?: BedrockStreamRejection;
}>;

const contexts = new WeakMap<
  object,
  {
    call: object | null;
    context: OpenRouterStreamErrorContext;
    /** Kept beside, not in, the context so error details stay unchanged. */
    wire?: GrokBedrockWireObservation;
    deepSeekImageDownloadPriorParts?: DeepSeekImageDownloadPriorParts;
  }
>();

/**
 * A Grok 4.6 prompt-context rejection recorded by the Bedrock-only wrapper for
 * this exact error object and call. Reuse across calls is ambiguous and
 * declines, as does any error the wrapper did not observe.
 */
export function getSameCallGrokBedrockPromptContextLimit(error: unknown) {
  const context = getOpenRouterStreamErrorContext(error);
  return context?.association === "same_call"
    ? context.bedrockRejection?.promptContextLimit
    : undefined;
}

/**
 * What the same call's selected outbound fetch observed for its exact Grok
 * 4.6 prompt-context rejection. Counts and closed states only; read-only.
 */
export function getSameCallGrokBedrockWireObservation(
  error: unknown,
): GrokBedrockWireObservation | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const entry = contexts.get(error);
  return entry?.context.association === "same_call" &&
    entry.context.bedrockRejection?.promptContextLimit
    ? entry.wire
    : undefined;
}

/**
 * Prior-part evidence for this exact DeepSeek 1017 downloaded-image error
 * object and call. Reuse across calls is ambiguous and declines.
 */
export function getSameCallDeepSeekImageDownloadPriorParts(
  error: unknown,
): DeepSeekImageDownloadPriorParts | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const entry = contexts.get(error);
  return entry?.context.association === "same_call"
    ? entry.deepSeekImageDownloadPriorParts
    : undefined;
}

/** Read only context associated with this exact emitted error object. */
export function getOpenRouterStreamErrorContext(
  error: unknown,
): OpenRouterStreamErrorContext | undefined {
  return error !== null && typeof error === "object"
    ? contexts.get(error)?.context
    : undefined;
}

/** Associate one immutable snapshot; reused objects cannot identify their owning call. */
export function recordOpenRouterStreamErrorContext(
  error: unknown,
  call: object,
  context: OpenRouterStreamErrorContext,
  wire?: GrokBedrockWireObservation,
  deepSeekImageDownloadPriorParts?: DeepSeekImageDownloadPriorParts,
): void {
  if (error === null || typeof error !== "object") return;
  const previous = contexts.get(error);
  contexts.set(
    error,
    previous && previous.call !== call
      ? {
          call: null,
          context: Object.freeze({
            version: 1,
            source: "sdk_error_part",
            headers: "unattributable",
            association: "ambiguous",
          }),
        }
      : {
          call,
          context: Object.freeze(context),
          ...(wire && { wire }),
          ...(deepSeekImageDownloadPriorParts && {
            deepSeekImageDownloadPriorParts,
          }),
        },
  );
}

export type OpenRouterBodyFailurePhase =
  "read_body" | "finish_stream" | "observe_chunk" | "forward_chunk";

type BodyFailureContext = Readonly<{
  association: "same_response" | "ambiguous";
  status?: number;
  phase?: OpenRouterBodyFailurePhase;
}>;

// Independent from SDK call ownership: a Response body can reject without an
// SDK error part. Do not retain a Response, headers, or body contents here.
const bodyFailures = new WeakMap<
  object,
  { response: object | null; context: BodyFailureContext }
>();

/** Bind observations to one response token; reuse across responses stays ambiguous. */
export function recordOpenRouterBodyFailureContext(
  error: object,
  response: object,
  status: number,
  phase: OpenRouterBodyFailurePhase,
): void {
  const previous = bodyFailures.get(error);
  bodyFailures.set(error, {
    response: previous && previous.response !== response ? null : response,
    context: Object.freeze(
      previous && previous.response !== response
        ? { association: "ambiguous" }
        : {
            association: "same_response",
            ...(Number.isInteger(status) && status >= 100 && status <= 599
              ? { status }
              : {}),
            phase,
          },
    ),
  });
}

/** Read at serialization time so later reuse cannot leave a stale snapshot. */
export function getOpenRouterBodyFailureContext(
  error: unknown,
): BodyFailureContext | undefined {
  return error !== null && typeof error === "object"
    ? bodyFailures.get(error)?.context
    : undefined;
}
