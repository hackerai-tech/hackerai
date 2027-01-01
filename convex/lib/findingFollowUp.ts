import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "./serviceFunctions";
import { assertUserCanAccessChatHistory } from "./suspensionGuards";
import { isUserDeletionFenced } from "./userDeletionFence";

export const FINDING_FOLLOW_UP_MAX_ID_LENGTH = 128;
export const FINDING_FOLLOW_UP_MAX_ENVIRONMENT_NAME = 80;

export type FindingFollowUpReadCtx = Pick<QueryCtx, "db">;

export type FindingFollowUpRunRef =
  { trigger_run_id: string } | { stream_id: string };

export const findingFollowUpProvenanceArgs = {
  serviceKey: v.string(),
  userId: v.string(),
  chatId: v.string(),
  findingId: v.string(),
  assistantMessageId: v.string(),
  triggerRunId: v.optional(v.string()),
};

export const findingFollowUpFailure = <E extends string>(
  error: E,
  message: string,
) => ({
  success: false as const,
  error,
  message,
});

export function hasValidFindingFollowUpProvenance(args: {
  assistantMessageId: string;
  triggerRunId?: string;
}): boolean {
  return (
    Boolean(args.assistantMessageId) &&
    args.assistantMessageId.length <= FINDING_FOLLOW_UP_MAX_ID_LENGTH &&
    (args.triggerRunId?.length ?? 0) <= FINDING_FOLLOW_UP_MAX_ID_LENGTH
  );
}

export function isValidFindingFollowUpEnvironment(environment?: {
  name?: string;
}): boolean {
  return (
    (environment?.name?.length ?? 0) <= FINDING_FOLLOW_UP_MAX_ENVIRONMENT_NAME
  );
}

/**
 * Re-authorize the finding, its source chat and the user's history access on
 * every operation. A deleting chat or user is treated as unavailable.
 */
export async function authorizeFinding(
  ctx: FindingFollowUpReadCtx,
  userId: string,
  findingId: string,
  chatId?: string,
): Promise<{ finding: Doc<"findings">; chat: Doc<"chats"> } | null> {
  await assertUserCanAccessChatHistory(ctx as QueryCtx, userId);
  if (await isUserDeletionFenced(ctx.db, userId)) return null;
  const finding = await ctx.db
    .query("findings")
    .withIndex("by_finding_id", (q) => q.eq("finding_id", findingId))
    .unique();
  if (!finding || finding.user_id !== userId) return null;
  if (chatId !== undefined && finding.chat_id !== chatId) return null;
  const chat = await ctx.db
    .query("chats")
    .withIndex("by_chat_id", (q) => q.eq("id", finding.chat_id))
    .unique();
  if (
    !chat ||
    chat.user_id !== userId ||
    chat.deletion_started_at !== undefined
  )
    return null;
  return { finding, chat };
}

/** A follow-up run is live only while the exact Agent run that started it is still active. */
export function isFindingFollowUpRunLive(
  run: { trigger_run_id?: string; stream_id?: string },
  chat: Doc<"chats">,
): boolean {
  if (chat.canceled_at !== undefined) return false;
  if (run.trigger_run_id !== undefined)
    return chat.active_trigger_run_id === run.trigger_run_id;
  if (run.stream_id !== undefined)
    return chat.active_stream_id === run.stream_id;
  return false;
}

/**
 * Bind a follow-up record to the exact active Agent run so a stopped, crashed
 * or replaced run is shown as interrupted rather than still running.
 */
export function resolveActiveFindingFollowUpRunRef(
  chat: Doc<"chats">,
  triggerRunId?: string,
): FindingFollowUpRunRef | null {
  if (chat.canceled_at !== undefined) return null;
  if (triggerRunId !== undefined)
    return chat.active_trigger_run_id === triggerRunId
      ? { trigger_run_id: triggerRunId }
      : null;
  return chat.active_stream_id !== undefined
    ? { stream_id: chat.active_stream_id }
    : null;
}

export function isOwnedFindingFollowUpRun<
  T extends { user_id: string; chat_id: string; trigger_run_id?: string },
>(
  run: T | null,
  args: { userId: string; chatId: string; triggerRunId?: string },
): run is T {
  return (
    run !== null &&
    run.user_id === args.userId &&
    run.chat_id === args.chatId &&
    run.trigger_run_id === args.triggerRunId
  );
}

/** Batch-load unique origin chats referenced by moved follow-up history rows. */
export async function loadMovedFindingSourceChats(
  ctx: FindingFollowUpReadCtx,
  runs: ReadonlyArray<{ chat_id: string; source_chat_id?: string }>,
): Promise<Map<string, Doc<"chats"> | null>> {
  const movedSourceIds = Array.from(
    new Set(
      runs
        .map((run) =>
          run.source_chat_id && run.source_chat_id !== run.chat_id
            ? run.source_chat_id
            : null,
        )
        .filter((id): id is string => id !== null),
    ),
  );
  return new Map(
    await Promise.all(
      movedSourceIds.map(
        async (chatId) =>
          [
            chatId,
            await ctx.db
              .query("chats")
              .withIndex("by_chat_id", (q) => q.eq("id", chatId))
              .unique(),
          ] as const,
      ),
    ),
  );
}

/** Derive moved-source deletion and interruption status for a follow-up view. */
export function resolveFindingFollowUpViewState(
  run: {
    user_id: string;
    chat_id: string;
    source_chat_id?: string;
    status: "running" | "finished";
    interrupted?: boolean;
    trigger_run_id?: string;
    stream_id?: string;
  },
  chat: Doc<"chats">,
  sourceChat?: Doc<"chats"> | null,
): {
  movedSource: boolean;
  sourceDeleted: boolean;
  interrupted: boolean;
} {
  const movedSource =
    run.source_chat_id !== undefined && run.source_chat_id !== run.chat_id;
  const liveChat = movedSource ? sourceChat : chat;
  const sourceDeleted =
    movedSource &&
    (!liveChat ||
      liveChat.user_id !== run.user_id ||
      liveChat.deletion_started_at !== undefined);
  const interrupted =
    run.interrupted === true ||
    (run.status === "running" &&
      (!liveChat || !isFindingFollowUpRunLive(run, liveChat)));
  return { movedSource, sourceDeleted, interrupted };
}
