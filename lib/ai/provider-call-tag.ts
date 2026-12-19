/**
 * An opaque, server-generated correlation for one actual provider HTTP
 * request. It is random, so it never encodes a user, chat or run ID, and it
 * never changes routing, session stickiness or user attribution.
 */
export const isProviderCallTag = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

/** OpenRouter Broadcast maps `trace_id` to `$ai_trace_id`. */
export const OPENROUTER_CALL_TAG_HEADERS = [
  "x-openrouter-trace-trace-id",
  "x-openrouter-trace-hacall",
] as const;
/**
 * Inference.net does not keep `x-inference-metadata-*` on direct API records;
 * it keeps the task header, so a record canceled before response headers can
 * still be matched to exactly one attempt. Each attempt is its own task.
 */
export const INFERENCE_CALL_TAG_HEADERS = ["x-inference-task-id"] as const;

export type ProviderCallTagObserver = (
  tag: string,
  state: "sent" | "rejected",
) => void;

// Installed by provider-call-tag.node.ts. Without it (a browser bundle, or
// outside a tracked call) requests are sent unchanged.
export const providerCallTagScopeKey = Symbol.for(
  "hackerai.providerCallTagScope.v1",
);
const runtime = globalThis as typeof globalThis & {
  [providerCallTagScopeKey]?: {
    getStore(): ProviderCallTagObserver | undefined;
  };
};

const notify = (
  observe: ProviderCallTagObserver,
  tag: string,
  state: "sent" | "rejected",
) => {
  try {
    observe(tag, state);
  } catch {
    // Telemetry must never affect the provider request.
  }
};

/**
 * Give each request sent inside a tagged scope its own call tag, so an SDK
 * retry, a revision fallback or a fetch-level recovery request is never
 * conflated with the call before it. A request the provider rejected, or that
 * failed without an abort, is reported as such: it served nothing. Requests
 * outside a scope are sent unchanged.
 */
export function withProviderCallTag(
  headerNames: readonly string[],
  fetchImplementation?: typeof fetch,
): typeof fetch {
  return async (input, init) => {
    const send = fetchImplementation ?? globalThis.fetch;
    const observe = runtime[providerCallTagScopeKey]?.getStore();
    if (!observe) return send(input, init);
    const tag = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const headers = new Headers(init?.headers);
    for (const name of headerNames) headers.set(name, tag);
    notify(observe, tag, "sent");
    let response: Response;
    try {
      response = await send(input, { ...init, headers });
    } catch (error) {
      // An abort can follow a request the provider already accepted.
      if (!init?.signal?.aborted) notify(observe, tag, "rejected");
      throw error;
    }
    if (!response.ok) notify(observe, tag, "rejected");
    return response;
  };
}
