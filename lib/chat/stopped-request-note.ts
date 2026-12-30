import type { UIMessage } from "ai";
import { hasVisibleAssistantContent } from "@/lib/chat/abort-persistence";
import { createAgentSteerPart, isAgentSteerPart } from "@/lib/chat/agent-steer";
import { fixIncompleteMessageParts } from "@/lib/chat/chat-processor";

export const STOPPED_REQUEST_NOTE =
  "<stopped_by_user>The user stopped this request before it finished. Keep it as context, but do not start or continue its work unless a later user message asks for it.</stopped_by_user>";

/** The note travels as a steer part, but the user did not write it. */
export const isStoppedRequestNotePart = (part: unknown): boolean =>
  isAgentSteerPart(part) && part.data.text === STOPPED_REQUEST_NOTE;

export type SavedHistoryMessage = UIMessage & { user_stopped?: boolean };

/** An empty or thinking-only reply is dropped before the model sees history. */
const reachesModel = (message: UIMessage): boolean =>
  message.role !== "assistant" ||
  message.parts.some(isAgentSteerPart) ||
  hasVisibleAssistantContent([
    { ...message, parts: fixIncompleteMessageParts(message.parts) },
  ]);

/**
 * Tell the model which earlier requests the user stopped. Without this, a
 * request stopped before any output looks unanswered, so the next run does it
 * together with the new message.
 *
 * Takes saved history in chronological order. A stopped turn that is still the
 * latest gets no note: the run is a regeneration or continuation of it. The
 * note goes on the last message of the turn that the model can see, so earlier
 * messages keep their prompt cache.
 */
export function noteStoppedRequests(
  messages: SavedHistoryMessage[],
  followedByNewMessage: boolean,
): UIMessage[] {
  if (!messages.some((message) => message.user_stopped)) return messages;

  const noted = new Set<number>();
  messages.forEach((message, index) => {
    if (!message.user_stopped) return;
    let next = index + 1;
    while (next < messages.length && !reachesModel(messages[next])) next++;
    const superseded =
      next < messages.length
        ? messages[next].role === "user"
        : followedByNewMessage;
    if (!superseded) return;
    let target = index;
    while (target >= 0 && !reachesModel(messages[target])) target--;
    if (target >= 0) noted.add(target);
  });

  return messages.map(({ user_stopped: _stopped, ...message }, index) => {
    if (!noted.has(index)) return message;
    return {
      ...message,
      parts:
        message.role === "assistant"
          ? [
              ...fixIncompleteMessageParts(message.parts),
              // Model history turns a steer part into a user message.
              createAgentSteerPart({
                id: `stopped-${message.id}`,
                text: STOPPED_REQUEST_NOTE,
              }),
            ]
          : [...message.parts, { type: "text", text: STOPPED_REQUEST_NOTE }],
    };
  });
}
