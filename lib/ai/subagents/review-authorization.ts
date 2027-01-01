import {
  extractAgentAutoReviewAuthorizationContext,
  USER_INSTRUCTION_SEPARATOR,
  type AgentAutoReviewAuthorizationContext,
} from "@/lib/chat/agent-auto-review";
import { readOpenRunSteers } from "@/lib/chat/agent-steer-backend";
import type { PersistedSubagent } from "@/lib/db/subagents";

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
        // One sent just before the row was created may have missed the save.
        !savedTexts.has(text.trim()) ||
        createdAt === undefined ||
        createdAt >= row.created_at,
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
