import type { UIMessageChunk } from "ai";

/**
 * The last chunk of an Agent run's UI stream. The worker still saves the
 * response and writes metadata after `finish`, and Trigger keeps the stream
 * open once the run is done, so nothing else tells the browser it has
 * everything. Consumed by the transport; never part of a message.
 */
export const AGENT_UI_STREAM_END_PART_TYPE = "data-agent-stream-end" as const;

export const withAgentUiStreamEnd = (
  stream: ReadableStream<UIMessageChunk>,
): ReadableStream<UIMessageChunk> =>
  stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      flush(controller) {
        controller.enqueue({
          type: AGENT_UI_STREAM_END_PART_TYPE,
          data: {},
          // Tabs loaded before this chunk existed pass it to useChat, which
          // must not add it to the message.
          transient: true,
        });
      },
    }),
  );
