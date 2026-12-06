import { createParser } from "eventsource-parser";

/**
 * Diagnostic-only states of one response's terminal observer. Only the first
 * terminal is observed; a later frame is never inspected.
 */
export type OpenRouterWireObserverEvent =
  "attached" | "finish" | "error" | "error_suppressed";

/** Observe wire terminals before the provider adapter can synthesize a finish on EOF. */
export function createOpenRouterCompletionObserver(
  options: {
    /** Called at most once, with the wire error of an error terminal. */
    onErrorTerminal?: (error: unknown) => void;
    /** Called at most once, when a finish reason is the first terminal. */
    onFinishTerminal?: () => void;
  } = {},
) {
  const decoder = new TextDecoder();
  let terminalObserved = false;
  const parser = createParser({
    onEvent({ data }) {
      if (terminalObserved || data === "[DONE]") return;
      let value: unknown;
      try {
        value = JSON.parse(data);
      } catch {
        // Leave malformed payload errors to the provider adapter; never log data.
        return;
      }
      if (!value || typeof value !== "object") return;
      if ("error" in value && value.error != null) {
        // Preserve the adapter's original provider error, including its status.
        terminalObserved = true;
        try {
          options.onErrorTerminal?.(value.error);
        } catch {
          // Diagnostics must not change terminal detection or the stream.
        }
        return;
      }
      if (!("choices" in value) || !Array.isArray(value.choices)) return;
      const reason = value.choices[0]?.finish_reason;
      terminalObserved = typeof reason === "string" && reason.trim().length > 0;
      if (terminalObserved) {
        try {
          options.onFinishTerminal?.();
        } catch {
          // Diagnostics must not change terminal detection or the stream.
        }
      }
    },
  });
  return {
    feed(chunk: Uint8Array) {
      if (terminalObserved) return;
      parser.feed(decoder.decode(chunk, { stream: true }));
      if (terminalObserved) parser.reset();
    },
    finish() {
      // An unterminated SSE event is not a terminal event. Do not flush it.
      parser.reset();
      if (!terminalObserved) {
        throw new Error(
          "OpenRouter stream terminated before a completion finish reason.",
        );
      }
    },
    reset() {
      parser.reset();
    },
  };
}
