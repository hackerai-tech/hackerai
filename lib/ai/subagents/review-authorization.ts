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
 * created, then follow-ups the user has sent to the parent run since. The child
 * itself never receives those follow-ups. Incomplete when they cannot be read.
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
    const savedTexts = new Set(saved.text.split(USER_INSTRUCTION_SEPARATOR));
    const later = open.filter(
      ({ text, createdAt }) =>
        // One sent during the save may have missed it, even if its text repeats
        // an earlier message. Adding one twice keeps the newest word last.
        !savedTexts.has(text.trim()) ||
        createdAt === undefined ||
        createdAt >= row.created_at - SAVE_WINDOW_MS,
    );
    if (later.length === 0) return saved;
    return extractAgentAutoReviewAuthorizationContext([], {
      historyTruncated: !saved.complete,
      followUps: [saved.text, ...later.map(({ text }) => text)],
    });
  } catch {
    return { ...saved, complete: false };
  }
};
