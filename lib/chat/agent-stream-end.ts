import type { UIMessageChunk } from "ai";

export const AGENT_STREAM_END_PART_TYPE = "data-agent-stream-end" as const;

/**
 * Append one transient marker after the last chunk of an Agent run's UI
 * stream. Trigger keeps a finished stream open for readers, so without it the
 * browser can only infer the end from silence.
 *
 * Apply this last, outside every other transform: the browser stops reading at
 * the marker, so anything written after it is lost. A stream that errors never
 * emits it.
 */
export const withAgentStreamEnd = (
  stream: ReadableStream<UIMessageChunk>,
): ReadableStream<UIMessageChunk> =>
  stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      flush(controller) {
        controller.enqueue({
          type: AGENT_STREAM_END_PART_TYPE,
          data: {},
          transient: true,
        });
      },
    }),
  );
