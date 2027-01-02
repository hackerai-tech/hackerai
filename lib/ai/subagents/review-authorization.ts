import {
  extractAgentAutoReviewAuthorizationContext,
  USER_INSTRUCTION_SEPARATOR,
  type AgentAutoReviewAuthorizationContext,
} from "@/lib/chat/agent-auto-review";
import { readOpenRunSteers } from "@/lib/chat/agent-steer-backend";
import type { PersistedSubagent } from "@/lib/db/subagents";

/** Longer than the save takes from reading the user's words to the new row. */
const SAVE_WINDOW_MS = 5_000;

/**
 * The user's words for a child's approval review: those saved when it was
 * created, then the parent run's open follow-ups sent since. The child itself
 * never receives those follow-ups. Incomplete when they cannot be read, or
 * when their place among the saved words is unclear.
 */
export const readSubagentAuthorizationContext = async (
  row: Pick<
    PersistedSubagent,
    | "user_id"
    | "chat_id"
    | "parent_trigger_run_id"
    | "created_at"
    | "auto_review_authorization_context"
  >,
): Promise<AgentAutoReviewAuthorizationContext> => {
  const saved = row.auto_review_authorization_context ?? {
    text: "",
    complete: false,
  };
  try {
    const open = await readOpenRunSteers({
      userId: row.user_id,
      chatId: row.chat_id,
      runId: row.parent_trigger_run_id,
    });
    const savedTexts = saved.text.split(USER_INSTRUCTION_SEPARATOR);
    // Everything from the first follow-up the save missed is newer than it.
    const firstMissed = open.findIndex(
      ({ text }) => !savedTexts.includes(text.trim()),
    );
    const later = firstMissed < 0 ? [] : open.slice(firstMissed);
    // One sent during the save was either saved or only repeats older words.
    // If it was saved last, both mean the same. Otherwise its place is unclear.
    const sentDuringSave = open
      .slice(0, firstMissed < 0 ? open.length : firstMissed)
      .filter(
        ({ createdAt }) =>
          createdAt === undefined ||
          createdAt >= row.created_at - SAVE_WINDOW_MS,
      )
      .map(({ text }) => USER_INSTRUCTION_SEPARATOR + text.trim())
      .join("");
    const complete =
      saved.complete &&
      (USER_INSTRUCTION_SEPARATOR + saved.text).endsWith(sentDuringSave);
    if (later.length === 0) return { ...saved, complete };
    return extractAgentAutoReviewAuthorizationContext([], {
      historyTruncated: !complete,
      followUps: [saved.text, ...later.map(({ text }) => text)],
    });
  } catch {
    return { ...saved, complete: false };
  }
};
