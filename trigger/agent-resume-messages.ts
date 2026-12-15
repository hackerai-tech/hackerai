import type { UIMessage } from "ai";
import { localAutoContinueMessage } from "@/lib/chat/local-auto-continue";
import { LOCAL_CONNECTION_LOST_FINISH_REASON } from "@/lib/chat/local-connection-stop";
import { appendSystemReminderToLastUserMessage } from "@/lib/api/chat-stream-helpers";
import { getResumeSection } from "@/lib/system-prompt/resume";
import type { AgentLongPayload } from "./agent-long";

export function prepareAgentResumeMessages(
  messages: UIMessage[],
  payload: Pick<
    AgentLongPayload,
    | "regenerate"
    | "resumeFromFinishReason"
    | "resumeTrigger"
    | "localAutoContinueOfRunId"
    | "isAutoContinue"
  >,
  chatFinishReason?: string,
): UIMessage[] {
  if (payload.regenerate) return messages;
  // The start route binds the stopped run before the mutable chat is reloaded.
  // Backend history omits the hidden continuation. Restore it only in model
  // input so the reminder follows the interrupted work, even after compaction.
  if (payload.isAutoContinue && payload.localAutoContinueOfRunId) {
    const turn = localAutoContinueMessage(payload.localAutoContinueOfRunId);
    const existing = messages.findIndex((m) => m.id === turn.id);
    // A later user action supersedes this turn. Never attach its instructions
    // to a different request or duplicate the hidden turn on replay.
    if (existing !== -1 && existing !== messages.length - 1) return messages;
    const history = existing === -1 ? [...messages, turn] : messages;
    return appendSystemReminderToLastUserMessage(
      history,
      getResumeSection(LOCAL_CONNECTION_LOST_FINISH_REASON, "automatic"),
    );
  }

  const context = getResumeSection(
    payload.resumeFromFinishReason ?? chatFinishReason,
    payload.resumeTrigger,
  );
  return context
    ? appendSystemReminderToLastUserMessage(messages, context)
    : messages;
}
