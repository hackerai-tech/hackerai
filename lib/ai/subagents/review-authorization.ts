import {
  extractAgentAutoReviewAuthorizationContext,
  USER_INSTRUCTION_SEPARATOR,
  type AgentAutoReviewAuthorizationContext,
} from "@/lib/chat/agent-auto-review";
import { readRunUserWords } from "@/lib/chat/agent-steer-backend";
import type { PersistedSubagent } from "@/lib/db/subagents";

/**
 * The user's words for a child's approval review: those from before the parent
 * run, then all they have told that run so far. The child itself may never
 * receive the latter. Incomplete when any of them may be missing.
 */
export const readSubagentAuthorizationContext = async (
  row: Pick<
    PersistedSubagent,
    | "user_id"
    | "chat_id"
    | "parent_trigger_run_id"
    | "auto_review_authorization_context"
    | "auto_review_history_chars"
  >,
): Promise<AgentAutoReviewAuthorizationContext> => {
  const saved = row.auto_review_authorization_context;
  const historyChars = row.auto_review_history_chars;
  if (!saved || historyChars === undefined)
    return { text: saved?.text ?? "", complete: false };
  try {
    const said = await readRunUserWords({
      userId: row.user_id,
      chatId: row.chat_id,
      runId: row.parent_trigger_run_id,
    });
    // What the child was created with must be in the list. An edit changed it,
    // or an older backend did not record it, if it is not.
    const listed = said.words.map(({ text }) => text.trim());
    const allListed = saved.text
      .slice(historyChars)
      .split(USER_INSTRUCTION_SEPARATOR)
      .filter(Boolean)
      .every((text) => {
        const index = listed.indexOf(text);
        if (index >= 0) listed.splice(index, 1);
        return index >= 0;
      });
    return extractAgentAutoReviewAuthorizationContext([], {
      historyTruncated: !saved.complete || !said.complete || !allListed,
      followUps: [
        saved.text.slice(0, historyChars),
        ...said.words.filter((word) => !word.withdrawn).map(({ text }) => text),
      ],
    });
  } catch {
    return { ...saved, complete: false };
  }
};
