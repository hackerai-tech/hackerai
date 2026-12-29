import type { UIMessageChunk } from "ai";

/**
 * The last chunk of an Agent run's UI stream. The run keeps its chat for about
 * a second after `finish` while it cleans up, and Trigger keeps the stream open
 * once the run is done, so nothing else tells the browser that it has
 * everything and that a new run would no longer cancel this one. Consumed by
 * the transport; never part of a message.
 */
export const AGENT_UI_STREAM_END_PART_TYPE = "data-agent-stream-end" as const;

// The browser stops listening 2 seconds after `finish`, and the cleanup already
// used part of that, so a slower write is of no use to it.
const SEND_TIMEOUT_MS = 1_000;

/** Call once the run has released its chat. A failed write never fails the run. */
export const sendAgentUiStreamEnd = async (
  append: (chunk: UIMessageChunk) => Promise<unknown>,
): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    append({
      type: AGENT_UI_STREAM_END_PART_TYPE,
      data: {},
      // Tabs loaded before this chunk existed pass it to useChat, which must
      // not add it to the message.
      transient: true,
    }).catch(() => undefined),
    new Promise((resolve) => {
      timer = setTimeout(resolve, SEND_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
};
