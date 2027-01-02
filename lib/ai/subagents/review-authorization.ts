import {
  extractAgentAutoReviewAuthorizationContext,
  USER_INSTRUCTION_SEPARATOR,
  type AgentAutoReviewAuthorizationContext,
} from "@/lib/chat/agent-auto-review";
import { readRunUserWords } from "@/lib/chat/agent-steer-backend";
import type { PersistedSubagent } from "@/lib/db/subagents";

/**
 * The user's words for a child's approval review: those saved when it was
 * created, then what the user has told the parent run since. The child itself
 * may never receive those. Incomplete when they cannot be read, when the
 * backend that created the child did not record them, or when their place among
 * the saved words is unclear.
 */
export const readSubagentAuthorizationContext = async (
  row: Pick<
    PersistedSubagent,
    | "user_id"
    | "chat_id"
    | "parent_trigger_run_id"
    | "created_at"
    | "auto_review_authorization_context"
    | "user_words_recorded"
  >,
): Promise<AgentAutoReviewAuthorizationContext> => {
  const saved = row.auto_review_authorization_context ?? {
    text: "",
    complete: false,
  };
  try {
    const said = await readRunUserWords({
      userId: row.user_id,
      chatId: row.chat_id,
      runId: row.parent_trigger_run_id,
    });
    const words = said.words.map((word) => ({
      ...word,
      text: word.text.trim(),
    }));
    const atCreation = words.filter(
      ({ createdAt }) => createdAt <= row.created_at,
    );
    // The saved words end with what the run had been told by then. Replace that
    // part with the full list, so each of the user's words keeps its place.
    const earlier = saved.text.split(USER_INSTRUCTION_SEPARATOR);
    const unsaved = [...atCreation].reverse().filter(({ text }) => {
      if (earlier.at(-1) !== text) return true;
      earlier.pop();
      return false;
    });
    const unclear =
      unsaved.some(({ text }) => earlier.includes(text)) ||
      // The saved words may hold the text from before the edit.
      atCreation.some(({ editedAt = 0 }) => editedAt > row.created_at);
    return extractAgentAutoReviewAuthorizationContext([], {
      historyTruncated:
        !saved.complete ||
        !said.complete ||
        !row.user_words_recorded ||
        unclear,
      followUps: [
        ...earlier,
        ...words.filter((word) => !word.withdrawn).map(({ text }) => text),
      ],
    });
  } catch {
    return { ...saved, complete: false };
  }
};
