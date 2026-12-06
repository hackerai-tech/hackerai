/**
 * Numeric wire evidence for a Bedrock Grok 4.6 prompt-cap rejection. The
 * shape is snapshotted from the exact body of one outbound fetch, before the
 * response arrives, so no request body is retained while the stream is read.
 * Only counts and lengths are reported; never content, names, IDs, or URLs.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  AMAZON_BEDROCK_ONLY_ROUTING,
  OPENROUTER_US_BASE_URL,
} from "./grok-bedrock";
import type { OpenRouterWireObserverEvent } from "./openrouter-stream-completion";
import { describeBedrockStreamRejection } from "./openrouter-tool-pairing-diagnostic";

const GROK_4_6_SLUG = "x-ai/grok-4.6";
const CHAT_COMPLETIONS_URL = new URL(
  `${OPENROUTER_US_BASE_URL}/chat/completions`,
);
/** Bound the traversal of messages, content parts, and tool calls. */
const MAX_NODES = 16_384;

export type GrokBedrockRequestShape = Readonly<{
  /** "limited" when traversal stopped at its node cap; counts are then lower bounds. */
  evidence: "complete" | "limited";
  request_bytes: number;
  message_count: number;
  tool_declaration_count: number;
  string_content_count: number;
  string_content_chars: number;
  text_part_count: number;
  text_part_chars: number;
  image_part_count: number;
  image_part_chars: number;
  file_part_count: number;
  file_part_chars: number;
  other_part_count: number;
  tool_call_count: number;
  tool_call_argument_chars: number;
}>;

type Body = Record<string, unknown>;

const isRecord = (value: unknown): value is Body =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringLength = (value: unknown): number =>
  typeof value === "string" ? value.length : 0;

/** Exact US chat-completions stream pinned to Bedrock only, for Grok 4.6 only. */
function isBedrockOnlyGrokStream(url: URL, body: Body): boolean {
  if (url.href !== CHAT_COMPLETIONS_URL.href) return false;
  if (body.model !== GROK_4_6_SLUG || body.models !== undefined) return false;
  if (body.stream !== true) return false;
  const provider = body.provider;
  if (!isRecord(provider)) return false;
  const only = provider.only;
  return (
    provider.allow_fallbacks === AMAZON_BEDROCK_ONLY_ROUTING.allow_fallbacks &&
    Array.isArray(only) &&
    only.length === AMAZON_BEDROCK_ONLY_ROUTING.only.length &&
    only.every(
      (slug, index) => slug === AMAZON_BEDROCK_ONLY_ROUTING.only[index],
    )
  );
}

/**
 * Describe the object serialized into one fetch's body, whose UTF-8 length
 * the caller measured. Returns undefined for any other route or an uncertain
 * shape; never throws.
 */
export function describeGrokBedrockRequest(
  url: URL,
  body: unknown,
  requestBytes: number | undefined,
): GrokBedrockRequestShape | undefined {
  try {
    if (
      typeof requestBytes !== "number" ||
      !Number.isSafeInteger(requestBytes) ||
      !isRecord(body) ||
      !isBedrockOnlyGrokStream(url, body) ||
      !Array.isArray(body.messages) ||
      (body.tools !== undefined && !Array.isArray(body.tools))
    ) {
      return undefined;
    }
    const shape = {
      evidence: "complete" as GrokBedrockRequestShape["evidence"],
      request_bytes: requestBytes,
      message_count: body.messages.length,
      tool_declaration_count: Array.isArray(body.tools) ? body.tools.length : 0,
      string_content_count: 0,
      string_content_chars: 0,
      text_part_count: 0,
      text_part_chars: 0,
      image_part_count: 0,
      image_part_chars: 0,
      file_part_count: 0,
      file_part_chars: 0,
      other_part_count: 0,
      tool_call_count: 0,
      tool_call_argument_chars: 0,
    };
    let nodes = MAX_NODES;
    const visit = () => --nodes >= 0;
    traverse: for (const message of body.messages) {
      if (!visit()) break;
      if (!isRecord(message)) continue;
      const content = message.content;
      if (typeof content === "string") {
        shape.string_content_count++;
        shape.string_content_chars += content.length;
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (!visit()) break traverse;
          const type = isRecord(part) ? part.type : undefined;
          if (type === "text" && isRecord(part)) {
            shape.text_part_count++;
            shape.text_part_chars += stringLength(part.text);
          } else if (type === "image_url" && isRecord(part)) {
            shape.image_part_count++;
            const image = part.image_url;
            shape.image_part_chars += stringLength(
              isRecord(image) ? image.url : image,
            );
          } else if (type === "file" && isRecord(part)) {
            shape.file_part_count++;
            const file = part.file;
            if (isRecord(file))
              shape.file_part_chars += stringLength(file.file_data);
          } else {
            shape.other_part_count++;
          }
        }
      }
      const calls = message.tool_calls;
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        if (!visit()) break traverse;
        shape.tool_call_count++;
        const fn = isRecord(call) ? call.function : undefined;
        if (isRecord(fn))
          shape.tool_call_argument_chars += stringLength(fn.arguments);
      }
    }
    if (nodes < 0) shape.evidence = "limited";
    return Object.freeze(shape);
  } catch {
    return undefined;
  }
}

/**
 * Report the snapshot of the exact request whose stream ended with the strict
 * Grok 4.6 prompt-cap rejection. Returns whether it reported; never throws.
 */
export function reportGrokBedrockPromptCapRejection(
  shape: GrokBedrockRequestShape,
  error: unknown,
): boolean {
  try {
    const limit = describeBedrockStreamRejection(error)?.promptContextLimit;
    if (!limit) return false;
    console.warn(
      JSON.stringify({
        event: "openrouter_grok_bedrock_prompt_cap_diagnostic",
        diagnostic_version: 1,
        source: "wire_error_terminal",
        prompt_tokens: limit.promptTokens,
        max_tokens: limit.maxTokens,
        ...shape,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/** Whether the selected fetch had a request shape, or the bounded reason it had none. */
export type GrokBedrockWireRequest =
  | "described"
  | "size_guard_rejection"
  | "unmeasured_body"
  | "unparsed_body"
  | "not_matched";

/** The observer's first terminal; a later frame is never inspected. */
export type GrokBedrockWireTerminal =
  | "none"
  | "finish"
  | "error_suppressed"
  | "error_reported"
  | "error_not_reported";

/**
 * What the selected outbound fetch of one opted-in SDK stream call observed,
 * read when that call emits its error part. A call whose fetch could not be
 * bound to it, or that bound more than one fetch, has no observations.
 */
export type GrokBedrockWireObservation =
  | Readonly<{ version: 1; association: "unavailable" | "ambiguous" }>
  | (Readonly<{
      version: 1;
      association: "same_call";
      request: GrokBedrockWireRequest;
      observer: "attached" | "unattached";
      terminal: GrokBedrockWireTerminal;
    }> &
      Partial<GrokBedrockRequestShape>);

type WireAttempt = {
  request?: GrokBedrockWireRequest;
  shape?: GrokBedrockRequestShape;
  observer: "attached" | "unattached";
  terminal: GrokBedrockWireTerminal;
};
type WireCall = { claims: number; attempt?: WireAttempt };

// Never shared across calls: each opted-in doStream runs in its own store.
const wireCalls = new AsyncLocalStorage<WireCall>();

/**
 * Scope one opted-in SDK stream call so the outbound fetch it makes can bind
 * its selected attempt to it. Reading the snapshot never changes the call.
 */
export function createGrokBedrockWireCall() {
  const call: WireCall = { claims: 0 };
  return {
    run: <T>(operation: () => PromiseLike<T>): Promise<T> =>
      wireCalls.run(call, async () => operation()),
    snapshot: (): GrokBedrockWireObservation => {
      if (call.claims > 1)
        return Object.freeze({ version: 1, association: "ambiguous" });
      const attempt = call.attempt;
      if (!attempt?.request)
        return Object.freeze({ version: 1, association: "unavailable" });
      return Object.freeze({
        version: 1,
        association: "same_call",
        request: attempt.request,
        observer: attempt.observer,
        terminal: attempt.terminal,
        ...attempt.shape,
      });
    },
  };
}

/**
 * Claim one patched fetch for the enclosing opted-in call. Call synchronously
 * at fetch entry. Direct calls have no scope; a second claim is ambiguous.
 */
export function claimGrokBedrockWireAttempt(): WireAttempt | undefined {
  const call = wireCalls.getStore();
  if (!call) return undefined;
  call.claims++;
  if (call.claims > 1) return undefined;
  call.attempt = { observer: "unattached", terminal: "none" };
  return call.attempt;
}

/**
 * Observer hooks for the selected response of one fetch. Keeps the v1 wire
 * event as it was and records only closed states on the claimed attempt.
 */
export function grokBedrockWireHooks(
  attempt: WireAttempt | undefined,
  request: GrokBedrockWireRequest,
  shape: GrokBedrockRequestShape | undefined,
): {
  onErrorTerminal?: (error: unknown) => void;
  onObserverEvent?: (event: OpenRouterWireObserverEvent) => void;
} {
  let reported = false;
  if (attempt) {
    attempt.request = request;
    attempt.shape = shape;
  }
  return {
    ...(shape && {
      onErrorTerminal: (error: unknown) => {
        reported = reportGrokBedrockPromptCapRejection(shape, error);
      },
    }),
    ...(attempt && {
      onObserverEvent: (event: OpenRouterWireObserverEvent) => {
        if (event === "attached") attempt.observer = "attached";
        else if (event === "finish") attempt.terminal = "finish";
        else if (event === "error_suppressed")
          attempt.terminal = "error_suppressed";
        else
          attempt.terminal = reported ? "error_reported" : "error_not_reported";
      },
    }),
  };
}
