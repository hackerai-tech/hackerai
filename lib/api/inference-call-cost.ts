import { isProviderCallTag } from "@/lib/ai/provider-call-tag";

/** Inference.net's `x-request-id`, which its inference records use as `id`. */
export const isInferenceRequestId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

const MCP_URL = "https://mcp.inference.net/mcp";
const MAX_RESPONSE_BYTES = 512 * 1024;
// A retried or fallback request is sent after the adapter call starts.
const WINDOW_BEFORE_MS = 5_000;
const WINDOW_AFTER_MS = 20_000;

/**
 * Which record to read: the request ID the provider returned, or, for a call
 * canceled before any response headers, the call tag we sent as its task ID.
 */
export type InferenceCallMatch = { requestId: string } | { callTag: string };

export type InferenceCallCost =
  | { status: "found"; cost?: number }
  | { status: "missing" }
  | { status: "unavailable" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The tool's UTC `YYYY-MM-DD HH:MM:SS` bounds.
const utc = (ms: number) =>
  new Date(ms).toISOString().slice(0, 19).replace("T", " ");

async function readBounded(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** The JSON-RPC reply, sent as plain JSON or as one SSE `message` event. */
function parseReply(text: string): unknown {
  const parse = (json: string) => {
    try {
      return JSON.parse(json) as unknown;
    } catch {
      return undefined;
    }
  };
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("event:") && !trimmed.startsWith("data:"))
    return parse(text);
  const replies = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => parse(line.slice(5).trim()))
    .filter((reply) => isRecord(reply) && "id" in reply);
  return replies.length === 1 ? replies[0] : undefined;
}

/**
 * The cost Inference.net recorded for exactly one request, matched by its
 * request ID (or its own task ID) inside a narrow window around when it was
 * sent. Only `id`, `taskId`, `sentAt`, `status`, `isError` and `totalCost`
 * are read; no request or response bodies are requested, and nothing from the
 * provider is logged. A record matches only by its own field, never by the
 * window alone. A duplicate, a truncated page or any malformed field is
 * `unavailable`.
 */
export async function fetchInferenceCallCost(
  match: InferenceCallMatch,
  sentAt: number,
  options: {
    apiKey?: string;
    fetch?: typeof globalThis.fetch;
    timeoutMs?: number;
  } = {},
): Promise<InferenceCallCost> {
  const apiKey = options.apiKey ?? process.env.INFERENCE_API_KEY?.trim();
  const [field, value, valid] =
    "requestId" in match
      ? ([
          "id",
          match.requestId,
          isInferenceRequestId(match.requestId),
        ] as const)
      : (["taskId", match.callTag, isProviderCallTag(match.callTag)] as const);
  if (!apiKey || !valid || !Number.isFinite(sentAt))
    return { status: "unavailable" };
  const from = Math.floor((sentAt - WINDOW_BEFORE_MS) / 1000) * 1000;
  const to = Math.ceil((sentAt + WINDOW_AFTER_MS) / 1000) * 1000;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 5_000,
  );
  let reply: unknown;
  try {
    const response = await (options.fetch ?? globalThis.fetch)(MCP_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "list_inferences",
          arguments: {
            start_date: utc(from),
            end_date: utc(to),
            stream: true,
            limit: 100,
          },
        },
      }),
      // Never forward the bearer token to a redirect target.
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: "missing" };
    }
    const text = await readBounded(response);
    if (text === undefined) return { status: "unavailable" };
    reply = parseReply(text);
  } catch {
    // A network failure or timeout may clear on a later attempt.
    return { status: "missing" };
  } finally {
    clearTimeout(timeout);
  }

  const result = isRecord(reply) ? reply.result : undefined;
  const content =
    isRecord(reply) &&
    reply.jsonrpc === "2.0" &&
    reply.id === 1 &&
    reply.error === undefined &&
    isRecord(result) &&
    result.isError !== true &&
    Array.isArray(result.content)
      ? result.content[0]
      : undefined;
  let page: unknown;
  try {
    page =
      isRecord(content) && typeof content.text === "string"
        ? JSON.parse(content.text)
        : undefined;
  } catch {
    page = undefined;
  }
  if (!isRecord(page) || !Array.isArray(page.items) || page.hasMore !== false)
    return { status: "unavailable" };
  const found = page.items.filter(
    (item) => isRecord(item) && item[field] === value,
  );
  if (found.length === 0) return { status: "missing" };
  const [item] = found;
  if (
    found.length > 1 ||
    !isRecord(item) ||
    typeof item.sentAt !== "number" ||
    item.sentAt < from ||
    item.sentAt > to ||
    (item.status !== 200 && item.status !== 499) ||
    item.isError !== false ||
    typeof item.totalCost !== "number" ||
    !Number.isFinite(item.totalCost) ||
    item.totalCost < 0
  )
    return { status: "unavailable" };
  return {
    status: "found",
    ...(item.totalCost > 0 && { cost: item.totalCost }),
  };
}
