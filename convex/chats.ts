import {
  createChatHistoryAccess,
  deleteChatHistoryAccess,
} from "./lib/chatHistoryAccess";
import { userInputQuestionsValidator } from "./lib/userInputQuestions";
import { userInputQuestionsSchema } from "../lib/chat/user-input-questions";
import { syncGoalInputTiming } from "./lib/goalInputTiming";
import {
  deleteAgentSteersForChat,
  recordRunUserWords,
} from "./lib/agentSteers";
import { deleteActiveRunStep } from "./lib/activeRunSteps";
import { deleteQueuedMessagesForChat } from "./lib/queuedMessages";
import { goalTimingForState } from "../lib/goals/timing";
import { scheduleFileDeletion } from "./lib/fileDeletion";
import {
  createLegacyFileRefScanBudget,
  filterUnreferencedMessageFileIds,
  reparentBranchedChildrenByParentId,
  reparentBranchedChildrenOnDelete,
  type LegacyFileRefScanBudget,
} from "./lib/messageFileReferences";
import { deleteModelHistory } from "./lib/modelHistoryHelpers";
import { deleteLoadedDocument } from "./lib/contentDeletionGuard";
import { deleteFindingRetestsForChatBatch } from "./findingRetests";
import { deleteFindingAgentRetestsForChatBatch } from "./findingAgentRetests";
import { deleteFindingHuntsForChatBatch } from "./findingHunts";
import { deleteFindingChecksForChatBatch } from "./findingIndependentChecks";
import { deleteFindingBountyReportsForChatBatch } from "./findingBountyReports";
import { deleteFindingOccurrencesForChatBatch } from "./findings";
import { query, mutation, internalMutation } from "./lib/serviceFunctions";
import type { MutationCtx } from "./lib/serviceFunctions";
import type { Doc, Id } from "./_generated/dataModel";
import { v, ConvexError } from "convex/values";
import {
  getConvexErrorCode,
  getConvexErrorData,
  getErrorMessage,
  getErrorName,
} from "../lib/utils/convex-error-helpers";
import { paginationOptsValidator } from "convex/server";
import { internal } from "./_generated/api";
import { fileCountAggregate } from "./fileAggregate";
import { MAX_PREVIOUS_SUMMARIES } from "./constants";
import { validateServiceKey } from "./lib/utils";
import {
  retainedTailValidator,
  type RetainedTailDoc,
} from "./lib/retainedTail";
import {
  coerceSelectedModel,
  normalizeSelectedModelForSubscription,
} from "../types/chat";
import {
  parseEntitlements,
  resolveSubscriptionTier,
  selfHostedPlan,
} from "../lib/auth/entitlements";
import { parseSandboxScopedAgentApprovalTargetPrefix } from "../types/agent";
import { convexLogger } from "./lib/logger";
import {
  CHAT_ACCESS_SUSPENDED_CODE,
  assertUserCanAccessChatHistory,
  isUserBlockedFromChatHistory,
} from "./lib/suspensionGuards";
import { resolveBranchedFromTitle } from "./lib/branchedChatTitle";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import {
  getSidebarChatAttention,
  projectSidebarChat,
  sidebarChatsPageValidator,
} from "./lib/sidebarChatAttention";
import { deleteScopeBatch } from "./lib/legacyEngagementScope";

// Keep take(batch + 1) plus deletion reads under Convex's 16 MiB read limit
// even when messages approach the 1 MiB document ceiling.
const DELETE_ALL_CHATS_MESSAGE_BATCH_SIZE = 7;
const DELETE_ALL_CHATS_SUMMARY_BATCH_SIZE = 25;
const DELETE_ALL_CHATS_FINDING_BATCH_SIZE = 25;
const DELETE_CHAT_SUBAGENT_BATCH_SIZE = 10;
const CHAT_DELETION_FENCE_BATCH_SIZE = 100;
const MAX_ACTIVE_TRIGGER_RUNS_TO_RETURN = 100;
const activeAgentUserWaitValidator = v.object({
  questions: v.optional(userInputQuestionsValidator),
  runId: v.string(),
  toolCallId: v.string(),
  tokenId: v.string(),
  status: v.union(v.literal("waiting"), v.literal("submitting")),
  replyId: v.optional(v.string()),
  replyHash: v.optional(v.string()),
});
const clientAgentUserWaitValidator = v.object({
  questions: v.optional(userInputQuestionsValidator),
  runId: v.string(),
  toolCallId: v.string(),
  status: v.union(v.literal("waiting"), v.literal("submitting")),
});
const CHAT_SUMMARY_TELEMETRY_CLEANUP_DEFAULT_BATCH_SIZE = 500;
const CHAT_SUMMARY_TELEMETRY_CLEANUP_MAX_BATCH_SIZE = 1000;
const CHAT_SUMMARY_TELEMETRY_FIELDS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "cost",
  "estimated_compacted_input_tokens",
] as const;

const activeAgentApprovalRequestValidator = v.object({
  approvalId: v.string(),
  toolCallId: v.string(),
  sourceRunId: v.optional(v.string()),
  sourceAgentId: v.optional(v.string()),
  sourceAgentName: v.optional(v.string()),
  operation: v.optional(
    v.union(
      v.literal("terminal_execute"),
      v.literal("terminal_interact"),
      v.literal("file_write"),
      v.literal("file_append"),
      v.literal("file_read"),
      v.literal("file_edit"),
    ),
  ),
  target: v.optional(v.string()),
  justification: v.optional(v.string()),
  prefixRule: v.optional(v.array(v.string())),
  title: v.optional(v.string()),
  detail: v.optional(v.string()),
  kind: v.optional(v.union(v.literal("terminal"), v.literal("file"))),
  createdAt: v.optional(v.number()),
  autoReview: v.optional(
    v.object({
      verdict: v.union(
        v.literal("approve"),
        v.literal("ask_user"),
        v.literal("deny"),
      ),
      riskCategory: v.union(
        v.literal("routine"),
        v.literal("destructive"),
        v.literal("credential_access"),
        v.literal("data_egress"),
        v.literal("security_weakening"),
        v.literal("scope_expansion"),
        v.literal("prompt_injection"),
        v.literal("unknown"),
      ),
      rationale: v.string(),
      rolloutPhase: v.union(v.literal("shadow"), v.literal("enforce")),
      failureClass: v.optional(
        v.union(
          v.literal("timeout"),
          v.literal("provider_error"),
          v.literal("parse_error"),
          v.literal("missing_context"),
          v.literal("context_truncated"),
        ),
      ),
    }),
  ),
  runPermissionMode: v.optional(
    v.union(
      v.literal("ask_approval"),
      v.literal("auto_review"),
      v.literal("full_access"),
    ),
  ),
  isHostSafetyCheck: v.optional(v.boolean()),
});

const agentApprovalTargetGrantValidator = v.union(
  v.object({
    kind: v.literal("terminal_command"),
    targetPrefix: v.string(),
    executable: v.string(),
    argv: v.array(v.string()),
  }),
  v.object({
    kind: v.literal("file_change"),
    targetPrefix: v.string(),
    path: v.string(),
    pathFlavor: v.union(v.literal("posix"), v.literal("windows")),
  }),
);

const activeAgentResourceValidator = v.object({
  chatId: v.string(),
  triggerRunId: v.optional(v.string()),
  approvalSessionId: v.optional(v.string()),
});

const MAX_AGENT_APPROVAL_GRANTS_PER_CHAT = 100;

function normalizeTelemetryCleanupBatchSize(batchSize?: number): number {
  if (!Number.isFinite(batchSize) || !batchSize) {
    return CHAT_SUMMARY_TELEMETRY_CLEANUP_DEFAULT_BATCH_SIZE;
  }
  return Math.min(
    CHAT_SUMMARY_TELEMETRY_CLEANUP_MAX_BATCH_SIZE,
    Math.max(1, Math.floor(batchSize)),
  );
}

function hasChatSummaryTelemetry(
  summary: Partial<
    Record<(typeof CHAT_SUMMARY_TELEMETRY_FIELDS)[number], unknown>
  >,
): boolean {
  return CHAT_SUMMARY_TELEMETRY_FIELDS.some(
    (field) => summary[field] !== undefined,
  );
}

const CHAT_SUMMARY_TELEMETRY_CLEAR_PATCH = {
  input_tokens: undefined,
  output_tokens: undefined,
  cache_read_tokens: undefined,
  cache_write_tokens: undefined,
  cost: undefined,
  estimated_compacted_input_tokens: undefined,
};

const emptyChatsPage = () => ({
  page: [],
  isDone: true,
  continueCursor: "",
});

async function getMessageCreationTimeById(
  ctx: MutationCtx,
  messageId: string,
  expectedChatId?: string,
): Promise<number | null> {
  const message = await ctx.db
    .query("messages")
    .withIndex("by_message_id", (q) => q.eq("id", messageId))
    .first();

  if (!message) return null;
  if (
    expectedChatId !== undefined &&
    typeof message.chat_id === "string" &&
    message.chat_id !== expectedChatId
  ) {
    return null;
  }
  return message._creationTime;
}

const SUBAGENT_SETTLE_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000] as const;
const MAX_DEFERRED_DELETE_ALL_CHATS = 50;

function getSubagentSettleDelayMs(waitAttempt: number): number {
  const index = Math.min(
    Math.max(0, Math.floor(waitAttempt)),
    SUBAGENT_SETTLE_BACKOFF_MS.length - 1,
  );
  return SUBAGENT_SETTLE_BACKOFF_MS[index];
}

async function scheduleDeleteAllChatsBatch(
  ctx: MutationCtx,
  userId: string,
  options: {
    delayMs?: number;
    skipChatIds?: string[];
    subagentWaitAttempt?: number;
    attachedFileSweepCursor?: string | null;
  } = {},
) {
  await ctx.scheduler.runAfter(
    options.delayMs ?? 0,
    internal.chats.deleteAllChatsBatch,
    {
      userId,
      ...(options.skipChatIds && options.skipChatIds.length > 0
        ? { skipChatIds: options.skipChatIds }
        : {}),
      ...(options.subagentWaitAttempt
        ? { subagentWaitAttempt: options.subagentWaitAttempt }
        : {}),
      ...(options.attachedFileSweepCursor !== undefined
        ? { attachedFileSweepCursor: options.attachedFileSweepCursor }
        : {}),
    },
  );
}

async function scheduleDeleteChatDocumentBatch(
  ctx: MutationCtx,
  chatId: string,
  userId: string,
  options: {
    delayMs?: number;
    subagentWaitAttempt?: number;
    resumeDeleteAllSweep?: boolean;
  } = {},
) {
  await ctx.scheduler.runAfter(
    options.delayMs ?? 0,
    internal.chats.deleteChatForBackendBatch,
    {
      chatId,
      userId,
      ...(options.subagentWaitAttempt
        ? { subagentWaitAttempt: options.subagentWaitAttempt }
        : {}),
      ...(options.resumeDeleteAllSweep ? { resumeDeleteAllSweep: true } : {}),
    },
  );
}

async function publishDeletionCancellation(ctx: MutationCtx, chatId: string) {
  try {
    await ctx.scheduler.runAfter(0, internal.redisPubsub.publishCancellation, {
      chatId,
      skipSave: true,
    });
  } catch (error) {
    console.error(
      `Failed to publish cancellation for deleted chat ${chatId}:`,
      error,
    );
  }
}

async function prepareChatForDeletion(ctx: MutationCtx, chat: Doc<"chats">) {
  if (
    chat.active_stream_id === undefined &&
    chat.active_trigger_run_id === undefined &&
    chat.active_agent_approval_pending === undefined &&
    chat.active_agent_approval_request === undefined &&
    chat.canceled_at !== undefined
  ) {
    // A stopped chat is fenced too, before any pass can end the transaction.
    if (chat.deletion_started_at === undefined)
      await ctx.db.patch(chat._id, { deletion_started_at: Date.now() });
    return;
  }

  // Publish even when active_stream_id is not set yet; fast deletes can race
  // stream registration, and a no-listener cancellation message is harmless.
  await publishDeletionCancellation(ctx, chat.id);

  await ctx.db.patch(chat._id, {
    active_stream_id: undefined,
    active_trigger_run_id: undefined,
    active_agent_approval_session_id: undefined,
    active_agent_approval_pending: undefined,
    active_agent_approval_request: undefined,
    canceled_at: Date.now(),
    deletion_started_at: chat.deletion_started_at ?? Date.now(),
    finish_reason: undefined,
  });
}

async function deleteMessageForChatDeletion(
  ctx: MutationCtx,
  message: Doc<"messages">,
  scanBudget?: LegacyFileRefScanBudget,
): Promise<"deleted" | "more_work"> {
  if (message.source_message_id) {
    const reparent = await reparentBranchedChildrenOnDelete(
      ctx,
      message,
      scanBudget,
    );
    if (reparent.hasMore) {
      return "more_work";
    }
  }
  const fileIdsToDelete = message.file_ids?.length
    ? await filterUnreferencedMessageFileIds(
        ctx,
        message,
        message.file_ids,
        scanBudget,
      )
    : [];
  const [files, feedback] = await Promise.all([
    fileIdsToDelete.length > 0
      ? Promise.all(fileIdsToDelete.map((fileId) => ctx.db.get(fileId)))
      : Promise.resolve([]),
    message.feedback_id
      ? ctx.db.get(message.feedback_id)
      : Promise.resolve(null),
  ]);

  for (const file of files) {
    if (file) {
      await scheduleFileDeletion(ctx, file, message.chat_id);
      await fileCountAggregate.deleteIfExists(ctx, file);
      await ctx.db.delete(file._id);
    }
  }
  if (message.feedback_id && feedback) {
    await ctx.db.delete(message.feedback_id);
  }

  await deleteLoadedDocument(ctx.db, "messages", message);
  return "deleted";
}

/**
 * Once `deleteAllChats` has removed every chat and every message for a user,
 * sweep any attached files (for example legacy files retained when a giant
 * branch tree exceeded the per-mutation scan budget) and leftover reference
 * rows. Unattached uploads (`is_attached: false`) are never touched.
 */
async function sweepOrphanedAttachedFilesAfterDeleteAll(
  ctx: MutationCtx,
  userId: string,
  cursor: string | null,
): Promise<{ hasMore: boolean; continueCursor?: string }> {
  const anyMessage = await ctx.db
    .query("messages")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .first();
  if (anyMessage) {
    return { hasMore: false };
  }

  const staleRefs = await ctx.db
    .query("message_file_refs")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .take(DELETE_ALL_CHATS_MESSAGE_BATCH_SIZE + 1);
  for (const ref of staleRefs.slice(0, DELETE_ALL_CHATS_MESSAGE_BATCH_SIZE)) {
    await ctx.db.delete(ref._id);
  }
  if (staleRefs.length > DELETE_ALL_CHATS_MESSAGE_BATCH_SIZE) {
    return { hasMore: true, continueCursor: cursor ?? undefined };
  }

  if (cursor === null) {
    const anyFile = await ctx.db
      .query("files")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .first();
    if (!anyFile) {
      return { hasMore: false };
    }
  }

  const page: {
    page: Doc<"files">[];
    isDone: boolean;
    continueCursor: string;
  } = await (
    ctx.db
      .query("files")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId)) as any
  ).paginate({
    cursor,
    numItems: DELETE_ALL_CHATS_MESSAGE_BATCH_SIZE,
    maximumRowsRead: DELETE_ALL_CHATS_MESSAGE_BATCH_SIZE,
    maximumBytesRead: 2 * 1024 * 1024,
  });

  for (const file of page.page) {
    if (!file.is_attached) continue;
    await scheduleFileDeletion(ctx, file);
    await fileCountAggregate.deleteIfExists(ctx, file);
    await ctx.db.delete(file._id);
  }

  if (!page.isDone) {
    return { hasMore: true, continueCursor: page.continueCursor };
  }
  return { hasMore: false };
}

async function deleteFindingsForChatBatch(
  ctx: MutationCtx,
  chat: Doc<"chats">,
): Promise<boolean> {
  const findings = await ctx.db
    .query("findings")
    .withIndex("by_user_chat_created", (q) =>
      q.eq("user_id", chat.user_id).eq("chat_id", chat.id),
    )
    .take(DELETE_ALL_CHATS_FINDING_BATCH_SIZE + 1);

  for (const finding of findings.slice(
    0,
    DELETE_ALL_CHATS_FINDING_BATCH_SIZE,
  )) {
    const aliases = await ctx.db
      .query("finding_dedupe_aliases")
      .withIndex("by_finding_id", (q) => q.eq("finding_id", finding.finding_id))
      .take(20);
    for (const alias of aliases) {
      if (alias.user_id === chat.user_id) await ctx.db.delete(alias._id);
    }
    await ctx.db.delete(finding._id);
  }

  return findings.length > DELETE_ALL_CHATS_FINDING_BATCH_SIZE;
}

async function deleteFindingSourceForChat(
  ctx: MutationCtx,
  chat: Doc<"chats">,
) {
  const source = await ctx.db
    .query("finding_sources")
    .withIndex("by_user_chat", (q) =>
      q.eq("user_id", chat.user_id).eq("chat_id", chat.id),
    )
    .unique();
  if (source) await ctx.db.delete(source._id);
}

async function syncFindingSourceChatTitle(
  ctx: MutationCtx,
  userId: string,
  chatId: string,
  title: string,
) {
  const source = await ctx.db
    .query("finding_sources")
    .withIndex("by_user_chat", (q) =>
      q.eq("user_id", userId).eq("chat_id", chatId),
    )
    .unique();
  if (source && source.chat_title !== title) {
    await ctx.db.patch(source._id, { chat_title: title });
  }
}

type SubagentDeletionResult = "done" | "more_work" | "waiting_on_active";

async function deleteSubagentDataForChat(
  ctx: MutationCtx,
  chatId: string,
): Promise<SubagentDeletionResult> {
  const children = await ctx.db
    .query("subagent_runs")
    .withIndex("by_chat_id", (q) => q.eq("chat_id", chatId))
    .take(DELETE_CHAT_SUBAGENT_BATCH_SIZE + 1);

  let deletedAny = false;
  let sawActive = false;

  for (const child of children.slice(0, DELETE_CHAT_SUBAGENT_BATCH_SIZE)) {
    if (
      child.status === "queued" ||
      child.status === "running" ||
      child.status === "finalizing"
    ) {
      sawActive = true;
      continue;
    }
    const transcript = await ctx.db
      .query("subagent_messages")
      .withIndex("by_subagent_and_sequence", (q) =>
        q.eq("subagent_id", child.subagent_id),
      )
      .take(DELETE_CHAT_SUBAGENT_BATCH_SIZE + 1);
    for (const message of transcript.slice(
      0,
      DELETE_CHAT_SUBAGENT_BATCH_SIZE,
    )) {
      await ctx.db.delete(message._id);
      deletedAny = true;
    }
    if (transcript.length > DELETE_CHAT_SUBAGENT_BATCH_SIZE) return "more_work";

    const events = await ctx.db
      .query("subagent_events")
      .withIndex("by_subagent", (q) => q.eq("subagent_id", child.subagent_id))
      .take(DELETE_CHAT_SUBAGENT_BATCH_SIZE + 1);
    for (const event of events.slice(0, DELETE_CHAT_SUBAGENT_BATCH_SIZE)) {
      await ctx.db.delete(event._id);
      deletedAny = true;
    }
    if (events.length > DELETE_CHAT_SUBAGENT_BATCH_SIZE) return "more_work";

    const workItems = await ctx.db
      .query("subagent_work_items")
      .withIndex("by_subagent", (q) => q.eq("subagent_id", child.subagent_id))
      .take(DELETE_CHAT_SUBAGENT_BATCH_SIZE + 1);
    for (const workItem of workItems.slice(
      0,
      DELETE_CHAT_SUBAGENT_BATCH_SIZE,
    )) {
      await ctx.db.delete(workItem._id);
      deletedAny = true;
    }
    if (workItems.length > DELETE_CHAT_SUBAGENT_BATCH_SIZE) return "more_work";

    await ctx.db.delete(child._id);
    deletedAny = true;
  }
  if (children.length > DELETE_CHAT_SUBAGENT_BATCH_SIZE && deletedAny) {
    return "more_work";
  }
  if (sawActive) {
    return deletedAny ? "more_work" : "waiting_on_active";
  }
  if (children.length > DELETE_CHAT_SUBAGENT_BATCH_SIZE) return "more_work";
  return "done";
}

/**
 * Delete the chat's own state rows: model history, goal, run step, steers and
 * queued messages. True when it deleted any row. The caller then ends the
 * transaction, so the finding batches that follow, bug bounty reports first
 * (rows can be near 1 MiB), always start in a transaction that has deleted
 * nothing yet.
 */
async function deleteChatStateBatch(ctx: MutationCtx, chatId: string) {
  const deletedHistory = await deleteModelHistory(ctx, chatId);
  const goal = await ctx.db
    .query("agent_goals")
    .withIndex("by_chatId", (q) => q.eq("chatId", chatId))
    .unique();
  if (goal) await ctx.db.delete(goal._id);
  const deletedStep = await deleteActiveRunStep(ctx, chatId);
  return (
    (await deleteAgentSteersForChat(ctx, chatId)) ||
    (await deleteQueuedMessagesForChat(ctx, chatId)) ||
    deletedHistory ||
    deletedStep ||
    goal !== null
  );
}

async function deleteChatDocument(
  ctx: MutationCtx,
  chat: Doc<"chats">,
  subagentWaitAttempt = 0,
  resumeDeleteAllSweep = false,
) {
  const continuationOpts = resumeDeleteAllSweep
    ? { resumeDeleteAllSweep: true }
    : undefined;
  await prepareChatForDeletion(ctx, chat);
  if (await deleteChatStateBatch(ctx, chat.id)) {
    await scheduleDeleteChatDocumentBatch(
      ctx,
      chat.id,
      chat.user_id,
      continuationOpts,
    );
    return;
  }

  if (
    // Remove occurrences and reattach surviving canonical findings before
    // child-table batches run in their own transactions.
    (await deleteFindingOccurrencesForChatBatch(ctx, chat)) ||
    // First, in a transaction that has deleted nothing else.
    (await deleteFindingBountyReportsForChatBatch(
      ctx,
      chat.user_id,
      chat.id,
    )) ||
    (await deleteFindingHuntsForChatBatch(ctx, chat.user_id, chat.id)) ||
    (await deleteFindingAgentRetestsForChatBatch(ctx, chat.user_id, chat.id)) ||
    (await deleteFindingChecksForChatBatch(ctx, chat.user_id, chat.id)) ||
    (await deleteFindingRetestsForChatBatch(ctx, chat.user_id, chat.id)) ||
    (await deleteFindingsForChatBatch(ctx, chat))
  ) {
    await scheduleDeleteChatDocumentBatch(
      ctx,
      chat.id,
      chat.user_id,
      continuationOpts,
    );
    return;
  }

  await deleteFindingSourceForChat(ctx, chat);

  const messages = await ctx.db
    .query("messages")
    .withIndex("by_chat_id", (q) => q.eq("chat_id", chat.id))
    .take(DELETE_ALL_CHATS_MESSAGE_BATCH_SIZE + 1);

  if (messages.length > 0) {
    const scanBudget = createLegacyFileRefScanBudget();
    for (const message of messages.slice(
      0,
      DELETE_ALL_CHATS_MESSAGE_BATCH_SIZE,
    )) {
      const result = await deleteMessageForChatDeletion(
        ctx,
        message,
        scanBudget,
      );
      if (result === "more_work") {
        await scheduleDeleteChatDocumentBatch(
          ctx,
          chat.id,
          chat.user_id,
          continuationOpts,
        );
        return;
      }
    }

    if (messages.length > DELETE_ALL_CHATS_MESSAGE_BATCH_SIZE) {
      await scheduleDeleteChatDocumentBatch(
        ctx,
        chat.id,
        chat.user_id,
        continuationOpts,
      );
      return;
    }
  }

  const subagentResult = await deleteSubagentDataForChat(ctx, chat.id);
  if (subagentResult === "more_work") {
    await scheduleDeleteChatDocumentBatch(
      ctx,
      chat.id,
      chat.user_id,
      continuationOpts,
    );
    return;
  }
  if (subagentResult === "waiting_on_active") {
    await scheduleDeleteChatDocumentBatch(ctx, chat.id, chat.user_id, {
      delayMs: getSubagentSettleDelayMs(subagentWaitAttempt),
      subagentWaitAttempt: subagentWaitAttempt + 1,
      ...(resumeDeleteAllSweep ? { resumeDeleteAllSweep: true } : {}),
    });
    return;
  }

  if (chat.latest_summary_id) {
    if (await ctx.db.get(chat.latest_summary_id)) {
      await ctx.db.delete(chat.latest_summary_id);
    }
    await ctx.db.patch(chat._id, { latest_summary_id: undefined });
  }

  // Delete all historical summaries for this chat
  const summaries = await ctx.db
    .query("chat_summaries")
    .withIndex("by_chat_id", (q) => q.eq("chat_id", chat.id))
    .take(DELETE_ALL_CHATS_SUMMARY_BATCH_SIZE + 1);

  for (const summary of summaries.slice(
    0,
    DELETE_ALL_CHATS_SUMMARY_BATCH_SIZE,
  )) {
    await ctx.db.delete(summary._id);
  }

  if (summaries.length > DELETE_ALL_CHATS_SUMMARY_BATCH_SIZE) {
    await scheduleDeleteChatDocumentBatch(
      ctx,
      chat.id,
      chat.user_id,
      continuationOpts,
    );
    return;
  }

  if (await deleteScopeBatch(ctx, chat.id)) {
    await scheduleDeleteChatDocumentBatch(
      ctx,
      chat.id,
      chat.user_id,
      continuationOpts,
    );
    return;
  }

  // Delete the chat itself
  await deleteChatHistoryAccess(ctx, chat.id);
  await ctx.db.delete(chat._id);

  // When this chat was deferred from Delete all chats (due to an active
  // subagent), resume the final orphan sweep once no chats remain.
  if (resumeDeleteAllSweep) {
    const remainingChat = await ctx.db
      .query("chats")
      .withIndex("by_user_and_updated", (q) => q.eq("user_id", chat.user_id))
      .first();
    if (!remainingChat) {
      const hasRemainingRef = await ctx.db
        .query("message_file_refs")
        .withIndex("by_user_id", (q) => q.eq("user_id", chat.user_id))
        .first();
      const hasRemainingFile = hasRemainingRef
        ? null
        : await ctx.db
            .query("files")
            .withIndex("by_user_id", (q) => q.eq("user_id", chat.user_id))
            .first();
      if (hasRemainingRef || hasRemainingFile) {
        await scheduleDeleteAllChatsBatch(ctx, chat.user_id, {
          attachedFileSweepCursor: null,
        });
      }
    }
  }
}

async function deleteNextUserChatBatch(
  ctx: MutationCtx,
  userId: string,
  options: {
    skipChatIds?: string[];
    subagentWaitAttempt?: number;
    /** Set (null to start) once only the final file sweep is left. */
    attachedFileSweepCursor?: string | null;
  } = {},
) {
  const skipChatIds = options.skipChatIds ?? [];
  const skipSet = new Set(skipChatIds);
  // The sweep only runs after every chat is gone, so a chat that exists by then
  // is one the user started since. Never pick it up here.
  const candidates =
    options.attachedFileSweepCursor !== undefined
      ? []
      : await ctx.db
          .query("chats")
          .withIndex("by_user_and_updated", (q) => q.eq("user_id", userId))
          .take(skipSet.size + 1);
  const chat = candidates.find((candidate) => !skipSet.has(candidate.id));

  if (!chat) {
    // A deferred chat is still here. It resumes the sweep when it finishes.
    if (candidates.length > 0) {
      return false;
    }
    const swept = await sweepOrphanedAttachedFilesAfterDeleteAll(
      ctx,
      userId,
      options.attachedFileSweepCursor ?? null,
    );
    if (swept.hasMore) {
      await scheduleDeleteAllChatsBatch(ctx, userId, {
        attachedFileSweepCursor: swept.continueCursor ?? null,
      });
      return true;
    }
    return false;
  }

  const nextOptions = skipChatIds.length > 0 ? { skipChatIds } : undefined;

  await prepareChatForDeletion(ctx, chat);
  if (await deleteChatStateBatch(ctx, chat.id)) {
    await scheduleDeleteAllChatsBatch(ctx, userId, nextOptions);
    return true;
  }

  if (
    // Remove occurrences and reattach surviving canonical findings before
    // child-table batches run in their own transactions.
    (await deleteFindingOccurrencesForChatBatch(ctx, chat)) ||
    // First, in a transaction that has deleted nothing else.
    (await deleteFindingBountyReportsForChatBatch(
      ctx,
      chat.user_id,
      chat.id,
    )) ||
    (await deleteFindingHuntsForChatBatch(ctx, chat.user_id, chat.id)) ||
    (await deleteFindingAgentRetestsForChatBatch(ctx, chat.user_id, chat.id)) ||
    (await deleteFindingChecksForChatBatch(ctx, chat.user_id, chat.id)) ||
    (await deleteFindingRetestsForChatBatch(ctx, chat.user_id, chat.id)) ||
    (await deleteFindingsForChatBatch(ctx, chat))
  ) {
    await scheduleDeleteAllChatsBatch(ctx, userId, nextOptions);
    return true;
  }

  await deleteFindingSourceForChat(ctx, chat);

  const messages = await ctx.db
    .query("messages")
    .withIndex("by_chat_id", (q) => q.eq("chat_id", chat.id))
    .take(DELETE_ALL_CHATS_MESSAGE_BATCH_SIZE);

  if (messages.length > 0) {
    const scanBudget = createLegacyFileRefScanBudget();
    for (const message of messages) {
      const result = await deleteMessageForChatDeletion(
        ctx,
        message,
        scanBudget,
      );
      if (result === "more_work") {
        break;
      }
    }

    await scheduleDeleteAllChatsBatch(ctx, userId, nextOptions);
    return true;
  }

  const summaries = await ctx.db
    .query("chat_summaries")
    .withIndex("by_chat_id", (q) => q.eq("chat_id", chat.id))
    .take(DELETE_ALL_CHATS_SUMMARY_BATCH_SIZE);

  if (summaries.length > 0) {
    for (const summary of summaries) {
      await ctx.db.delete(summary._id);
    }

    await scheduleDeleteAllChatsBatch(ctx, userId, nextOptions);
    return true;
  }

  const subagentResult = await deleteSubagentDataForChat(ctx, chat.id);
  if (subagentResult === "more_work") {
    await scheduleDeleteAllChatsBatch(ctx, userId, nextOptions);
    return true;
  }
  if (subagentResult === "waiting_on_active") {
    // Hand off the waiting chat to its own backed-off cleanup loop so
    // deleteAllChats can keep deleting the user's remaining chats.
    if (skipChatIds.length < MAX_DEFERRED_DELETE_ALL_CHATS) {
      await scheduleDeleteChatDocumentBatch(ctx, chat.id, userId, {
        delayMs: getSubagentSettleDelayMs(0),
        subagentWaitAttempt: 1,
        resumeDeleteAllSweep: true,
      });
      await scheduleDeleteAllChatsBatch(ctx, userId, {
        skipChatIds: [...skipChatIds, chat.id],
      });
      return true;
    }
    const waitAttempt = options.subagentWaitAttempt ?? 0;
    await scheduleDeleteAllChatsBatch(ctx, userId, {
      delayMs: getSubagentSettleDelayMs(waitAttempt),
      skipChatIds,
      subagentWaitAttempt: waitAttempt + 1,
    });
    return true;
  }

  if (await deleteScopeBatch(ctx, chat.id)) {
    await scheduleDeleteAllChatsBatch(ctx, userId, nextOptions);
    return true;
  }

  await deleteChatHistoryAccess(ctx, chat.id);
  await ctx.db.delete(chat._id);
  await scheduleDeleteAllChatsBatch(ctx, userId, nextOptions);
  return true;
}

/**
 * Get a chat by its ID
 */
export const getChatByIdFromClient = query({
  args: { id: v.string() },
  returns: v.union(
    v.object({
      _id: v.id("chats"),
      _creationTime: v.number(),
      id: v.string(),
      title: v.string(),
      title_manually_edited: v.optional(v.boolean()),
      user_id: v.string(),
      engagement_scope_expected: v.optional(v.boolean()),
      finish_reason: v.optional(v.string()),
      last_run_finished_at: v.optional(v.number()),
      active_stream_id: v.optional(v.string()),
      canceled_at: v.optional(v.number()),
      deletion_started_at: v.optional(v.number()),
      default_model_slug: v.optional(
        v.union(v.literal("ask"), v.literal("agent"), v.literal("agent-long")),
      ),
      todos: v.optional(
        v.array(
          v.object({
            id: v.string(),
            content: v.string(),
            status: v.union(
              v.literal("pending"),
              v.literal("in_progress"),
              v.literal("completed"),
              v.literal("cancelled"),
            ),
            sourceMessageId: v.optional(v.string()),
          }),
        ),
      ),
      branched_from_chat_id: v.optional(v.string()),
      branched_from_title: v.optional(v.string()),
      latest_summary_id: v.optional(v.id("chat_summaries")),
      share_id: v.optional(v.string()),
      share_date: v.optional(v.number()),
      update_time: v.number(),
      pinned_at: v.optional(v.number()),
      active_trigger_run_id: v.optional(v.string()),
      active_agent_approval_session_id: v.optional(v.string()),
      active_agent_approval_pending: v.optional(v.boolean()),
      active_agent_approval_request: v.optional(
        activeAgentApprovalRequestValidator,
      ),
      active_agent_user_wait: v.optional(clientAgentUserWaitValidator),
      // Absent when this chat's Agent compactions were never tracked.
      agent_compaction_count: v.optional(v.number()),
      sandbox_type: v.optional(v.string()),
      selected_model: v.optional(v.string()),
      project_id: v.optional(v.id("projects")),
      saved_login_ids: v.optional(v.array(v.id("saved_logins"))),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    try {
      // Enforce ownership: only return the chat for the authenticated owner
      const identity = await ctx.auth.getUserIdentity();
      if (!identity) {
        return null;
      }
      await assertUserCanAccessChatHistory(ctx, identity.subject);

      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", args.id))
        .first();

      if (!chat) {
        return null;
      }

      if (chat.user_id !== identity.subject) {
        return null;
      }

      // Drop legacy codex_thread_id from the response — preserved on the row
      // for old data but not exposed to clients.
      const {
        codex_thread_id: _legacy,
        agent_approval_grants: _privateApprovalGrants,
        objective_checkpoint: _privateObjectiveCheckpoint,
        active_agent_user_wait: activeUserWait,
        next_actions: _privateNextActions,
        agent_compaction_tally: compactionTally,

        ...chatPublic
      } = chat;
      const clientChat = {
        ...chatPublic,
        ...(compactionTally
          ? { agent_compaction_count: compactionTally.total }
          : {}),
        ...(activeUserWait
          ? {
              active_agent_user_wait: {
                runId: activeUserWait.runId,
                toolCallId: activeUserWait.toolCallId,
                status: activeUserWait.status,
                ...(activeUserWait.questions
                  ? { questions: activeUserWait.questions }
                  : {}),
              },
            }
          : {}),
      };

      // Fetch branched_from_title if this chat is branched from another chat
      if (clientChat.branched_from_chat_id) {
        const branchedFromChat = await ctx.db
          .query("chats")
          .withIndex("by_chat_id", (q) =>
            q.eq("id", clientChat.branched_from_chat_id!),
          )
          .first();

        return {
          ...clientChat,
          branched_from_title: resolveBranchedFromTitle(
            clientChat,
            branchedFromChat,
            identity.subject,
          ),
        };
      }

      return clientChat;
    } catch (error) {
      console.error("Failed to get chat by id:", error);
      throw error;
    }
  },
});

/**
 * Backend: Get a chat by its ID using service key (no ctx.auth).
 * Used by server-side actions that already enforce ownership separately.
 */
export const getChatById = query({
  args: { serviceKey: v.string(), id: v.string() },
  returns: v.union(
    v.object({
      _id: v.id("chats"),
      _creationTime: v.number(),
      id: v.string(),
      title: v.string(),
      title_manually_edited: v.optional(v.boolean()),
      user_id: v.string(),
      engagement_scope_expected: v.optional(v.boolean()),
      finish_reason: v.optional(v.string()),
      last_run_finished_at: v.optional(v.number()),
      active_stream_id: v.optional(v.string()),
      canceled_at: v.optional(v.number()),
      deletion_started_at: v.optional(v.number()),
      default_model_slug: v.optional(
        v.union(v.literal("ask"), v.literal("agent"), v.literal("agent-long")),
      ),
      todos: v.optional(
        v.array(
          v.object({
            id: v.string(),
            content: v.string(),
            status: v.union(
              v.literal("pending"),
              v.literal("in_progress"),
              v.literal("completed"),
              v.literal("cancelled"),
            ),
            sourceMessageId: v.optional(v.string()),
          }),
        ),
      ),
      branched_from_chat_id: v.optional(v.string()),
      branched_from_title: v.optional(v.string()),
      latest_summary_id: v.optional(v.id("chat_summaries")),
      share_id: v.optional(v.string()),
      share_date: v.optional(v.number()),
      update_time: v.number(),
      pinned_at: v.optional(v.number()),
      active_trigger_run_id: v.optional(v.string()),
      active_agent_approval_session_id: v.optional(v.string()),
      active_agent_approval_pending: v.optional(v.boolean()),
      active_agent_approval_request: v.optional(
        activeAgentApprovalRequestValidator,
      ),
      active_agent_user_wait: v.optional(activeAgentUserWaitValidator),
      agent_approval_grants: v.optional(
        v.array(agentApprovalTargetGrantValidator),
      ),
      sandbox_type: v.optional(v.string()),
      selected_model: v.optional(v.string()),
      project_id: v.optional(v.id("projects")),
      saved_login_ids: v.optional(v.array(v.id("saved_logins"))),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    // Verify service role key
    validateServiceKey(args.serviceKey);

    try {
      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", args.id))
        .first();

      if (!chat) return null;

      // Drop legacy codex_thread_id from the response — preserved on the row
      // for old data but not exposed to callers.
      const {
        codex_thread_id: _legacy,
        objective_checkpoint: _privateObjectiveCheckpoint,
        next_actions: _privateNextActions,
        agent_compaction_tally: _privateCompactionTally,
        ...chatPublic
      } = chat;
      return chatPublic;
    } catch (error) {
      console.error("Failed to get chat by id (backend):", error);
      return null;
    }
  },
});

/**
 * Backend: Lightweight chat status/ownership projection (~300-450 B vs 12-25 KB
 * for full `getChatById`). Omits `todos`, `agent_approval_grants`, full approval
 * command/rationale details, user-wait question arrays, `objective_checkpoint`,
 * `next_actions`, and sidebar/UI metadata.
 */
export const getChatStatusForBackend = query({
  args: { serviceKey: v.string(), id: v.string() },
  returns: v.union(
    v.object({
      id: v.string(),
      user_id: v.string(),
      finish_reason: v.optional(v.string()),
      last_run_finished_at: v.optional(v.number()),
      active_stream_id: v.optional(v.string()),
      active_trigger_run_id: v.optional(v.string()),
      active_agent_approval_session_id: v.optional(v.string()),
      active_agent_approval_pending: v.optional(v.boolean()),
      active_agent_approval_request: v.optional(
        v.object({
          approvalId: v.string(),
          toolCallId: v.string(),
          sourceRunId: v.optional(v.string()),
          sourceAgentId: v.optional(v.string()),
        }),
      ),
      active_agent_user_wait: v.optional(
        v.object({
          runId: v.string(),
          toolCallId: v.string(),
          tokenId: v.string(),
          status: v.union(v.literal("waiting"), v.literal("submitting")),
        }),
      ),
      canceled_at: v.optional(v.number()),
      deletion_started_at: v.optional(v.number()),
      default_model_slug: v.optional(
        v.union(v.literal("ask"), v.literal("agent"), v.literal("agent-long")),
      ),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    try {
      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", args.id))
        .first();

      if (!chat) return null;

      return {
        id: chat.id,
        user_id: chat.user_id,
        ...(chat.finish_reason !== undefined
          ? { finish_reason: chat.finish_reason }
          : {}),
        ...(chat.last_run_finished_at !== undefined
          ? { last_run_finished_at: chat.last_run_finished_at }
          : {}),
        ...(chat.active_stream_id !== undefined
          ? { active_stream_id: chat.active_stream_id }
          : {}),
        ...(chat.active_trigger_run_id !== undefined
          ? { active_trigger_run_id: chat.active_trigger_run_id }
          : {}),
        ...(chat.active_agent_approval_session_id !== undefined
          ? {
              active_agent_approval_session_id:
                chat.active_agent_approval_session_id,
            }
          : {}),
        ...(chat.active_agent_approval_pending !== undefined
          ? {
              active_agent_approval_pending: chat.active_agent_approval_pending,
            }
          : {}),
        ...(chat.active_agent_approval_request
          ? {
              active_agent_approval_request: {
                approvalId: chat.active_agent_approval_request.approvalId,
                toolCallId: chat.active_agent_approval_request.toolCallId,
                ...(chat.active_agent_approval_request.sourceRunId !== undefined
                  ? {
                      sourceRunId:
                        chat.active_agent_approval_request.sourceRunId,
                    }
                  : {}),
                ...(chat.active_agent_approval_request.sourceAgentId !==
                undefined
                  ? {
                      sourceAgentId:
                        chat.active_agent_approval_request.sourceAgentId,
                    }
                  : {}),
              },
            }
          : {}),
        ...(chat.active_agent_user_wait
          ? {
              active_agent_user_wait: {
                runId: chat.active_agent_user_wait.runId,
                toolCallId: chat.active_agent_user_wait.toolCallId,
                tokenId: chat.active_agent_user_wait.tokenId,
                status: chat.active_agent_user_wait.status,
              },
            }
          : {}),
        ...(chat.canceled_at !== undefined
          ? { canceled_at: chat.canceled_at }
          : {}),
        ...(chat.deletion_started_at !== undefined
          ? { deletion_started_at: chat.deletion_started_at }
          : {}),
        ...(chat.default_model_slug !== undefined
          ? { default_model_slug: chat.default_model_slug }
          : {}),
      };
    } catch (error) {
      console.error("Failed to get chat status by id (backend):", error);
      return null;
    }
  },
});

/**
 * Save a new chat
 */
export const saveChat = mutation({
  args: {
    serviceKey: v.string(),
    id: v.string(),
    userId: v.string(),
    title: v.string(),
    projectId: v.optional(v.string()),
    sandboxType: v.optional(v.string()),
  },
  returns: v.string(),
  handler: async (ctx, args) => {
    // Verify service role key
    validateServiceKey(args.serviceKey);
    let failureStage = "start";

    try {
      failureStage = "check_user_deletion_fence";
      if (await isUserDeletionFenced(ctx.db, args.userId)) {
        throw new ConvexError({
          code: "ACCOUNT_DELETION_IN_PROGRESS",
          message: "Account deletion is in progress",
          operation: "chats.saveChat",
        });
      }

      failureStage = "find_existing_chat";
      const existingChat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", args.id))
        .unique();

      if (existingChat) {
        if (existingChat.user_id !== args.userId) {
          throw new ConvexError({
            code: "CHAT_UNAUTHORIZED",
            message: "Chat id belongs to another user",
            operation: "chats.saveChat",
            chatId: args.id,
          });
        }

        return existingChat._id;
      }

      failureStage = "insert_chat";
      let projectId: Id<"projects"> | undefined;
      if (args.projectId) {
        failureStage = "validate_project";
        const normalizedProjectId = ctx.db.normalizeId(
          "projects",
          args.projectId,
        );
        if (!normalizedProjectId) {
          throw new ConvexError({
            code: "PROJECT_NOT_FOUND",
            message: "Project not found",
            operation: "chats.saveChat",
          });
        }
        projectId = normalizedProjectId;
        const project = await ctx.db.get(projectId);
        if (
          !project ||
          project.user_id !== args.userId ||
          project.deletion_started_at !== undefined
        ) {
          throw new ConvexError({
            code: "PROJECT_ACCESS_DENIED",
            message: "Project does not belong to user",
            operation: "chats.saveChat",
          });
        }
      }

      const chatId = await ctx.db.insert("chats", {
        id: args.id,
        title: args.title,
        user_id: args.userId,
        project_id: projectId,
        ...(args.sandboxType ? { sandbox_type: args.sandboxType } : {}),
        update_time: Date.now(),
      });

      await createChatHistoryAccess(ctx, args.id, args.userId);

      if (projectId) {
        await ctx.db.patch(projectId, { updated_at: Date.now() });
      }

      return chatId;
    } catch (error) {
      const causeData = getConvexErrorData(error);
      if (
        getConvexErrorCode(causeData) === "CHAT_UNAUTHORIZED" ||
        getConvexErrorCode(causeData) === "ACCOUNT_DELETION_IN_PROGRESS" ||
        getConvexErrorCode(causeData) === "PROJECT_NOT_FOUND" ||
        getConvexErrorCode(causeData) === "PROJECT_ACCESS_DENIED"
      ) {
        throw error;
      }

      console.error(
        JSON.stringify({
          level: "error",
          event: "convex_chat_save_failed",
          service: "convex",
          timestamp: new Date().toISOString(),
          db_operation: "chats.saveChat",
          failure_stage: failureStage,
          chat_id: args.id,
          user_id: args.userId,
          title_length: args.title.length,
          error_name: getErrorName(error),
          error_message: getErrorMessage(error),
          convex_error_data: causeData,
        }),
      );
      throw new ConvexError({
        code: "CHAT_SAVE_FAILED",
        message: "Failed to save chat",
        failureStage,
        causeName: getErrorName(error),
        causeMessage: getErrorMessage(error),
        causeData,
        operation: "chats.saveChat",
        chatId: args.id,
        titleLength: args.title.length,
      });
    }
  },
});

/**
 * Persist per-chat picker preferences (selected model + mode) when the user
 * toggles them in the UI, before sending. Client-callable, ownership-checked.
 *
 * Intentionally does NOT bump `update_time` (would reorder the sidebar) or
 * touch stream state. A visible user-message insert records new activity in
 * `messages.saveMessage`; end-of-stream chat fields are handled by `updateChat`.
 */
export const updateChatPreferences = mutation({
  args: {
    id: v.string(),
    selectedModel: v.optional(v.string()),
    mode: v.optional(
      v.union(v.literal("ask"), v.literal("agent"), v.literal("agent-long")),
    ),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Not authenticated",
      });
    }

    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.id))
      .first();

    // No-op for chats that haven't been created server-side yet — the backend
    // will write these fields on first send via `updateChat`.
    if (!chat) return null;

    if (chat.user_id !== user.subject) {
      throw new ConvexError({ code: "FORBIDDEN", message: "Not your chat" });
    }

    const patch: Record<string, unknown> = {};
    if (args.selectedModel !== undefined) {
      // Coerce legacy / unknown ids before writing so the row never ends up
      // with a value the load path will silently rewrite later. Unknown ids
      // are dropped (skipped) rather than written verbatim.
      const coerced = coerceSelectedModel(args.selectedModel);
      const tokenTier = resolveSubscriptionTier(
        parseEntitlements(user.entitlements),
      );
      const subscription =
        tokenTier === "free" ? (selfHostedPlan() ?? tokenTier) : tokenTier;
      if (coerced !== null || subscription === "free") {
        patch.selected_model = normalizeSelectedModelForSubscription(
          coerced,
          subscription,
        );
      }
    }
    if (args.mode !== undefined) {
      patch.default_model_slug = args.mode;
    }
    if (Object.keys(patch).length === 0) return null;

    await ctx.db.patch(chat._id, patch);
    return null;
  },
});

/**
 * Persist a generated title while the response is still streaming.
 * Intentionally does not touch active stream state.
 */
export const updateChatTitle = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    title: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const title = args.title.trim();
    if (!title || title.length > 100) {
      throw new ConvexError({
        code: "VALIDATION_ERROR",
        message: !title
          ? "Chat title cannot be empty"
          : "Chat title cannot exceed 100 characters",
      });
    }

    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();

    if (!chat) {
      // Benign race: the user deleted the chat while its title was generating.
      return null;
    }
    // The user renamed the chat while its title was generating.
    if (chat.title_manually_edited) return null;

    await ctx.db.patch(chat._id, {
      title,
      update_time: Date.now(),
    });
    await syncFindingSourceChatTitle(ctx, chat.user_id, chat.id, title);

    return null;
  },
});

/**
 * Update an existing chat with title and finish reason
 * Automatically clears active_stream_id and canceled_at for stream cleanup.
 * If a stream was active, records its finish time in the same write.
 */
export const updateChat = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    title: v.optional(v.string()),
    finishReason: v.optional(v.string()),
    expectedActiveTriggerRunId: v.optional(v.string()),
    defaultModelSlug: v.optional(
      v.union(v.literal("ask"), v.literal("agent"), v.literal("agent-long")),
    ),
    todos: v.optional(
      v.array(
        v.object({
          id: v.string(),
          content: v.string(),
          status: v.union(
            v.literal("pending"),
            v.literal("in_progress"),
            v.literal("completed"),
            v.literal("cancelled"),
          ),
          sourceMessageId: v.optional(v.string()),
        }),
      ),
    ),
    sandboxType: v.optional(v.string()),
    selectedModel: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    // Verify service role key
    validateServiceKey(args.serviceKey);

    try {
      // Find the chat by chatId
      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
        .first();

      if (!chat) {
        // Benign race: chat was deleted before this server-internal update
        // arrived (e.g., user deleted mid-stream). Nothing to update.
        return null;
      }

      // A delayed browser snapshot must not finish a replacement run.
      if (
        args.expectedActiveTriggerRunId !== undefined &&
        (chat.active_trigger_run_id !== args.expectedActiveTriggerRunId ||
          chat.canceled_at !== undefined ||
          chat.deletion_started_at !== undefined)
      )
        return null;

      // Prepare update object with only provided fields.
      // update_time is only bumped when the sidebar-visible title changes so
      // background writes (todos, stream-state cleanup, finish_reason) and
      // repeated model/sandbox metadata don't invalidate the sidebar's
      // by_user_project_and_updated query on every agent turn.
      const updateData: {
        title?: string;
        finish_reason?: string;
        last_run_finished_at?: number;
        default_model_slug?: "ask" | "agent" | "agent-long";
        todos?: Array<{
          id: string;
          content: string;
          status: "pending" | "in_progress" | "completed" | "cancelled";
          sourceMessageId?: string;
        }>;
        sandbox_type?: string;
        selected_model?: string;
        active_stream_id?: undefined;
        canceled_at?: undefined;
        update_time?: number;
      } = {};

      if (chat.active_stream_id !== undefined) {
        updateData.active_stream_id = undefined;
        updateData.last_run_finished_at = Date.now();
      }
      if (chat.canceled_at !== undefined) {
        updateData.canceled_at = undefined;
      }

      // A generated title never replaces the owner's rename.
      const title = chat.title_manually_edited ? undefined : args.title;
      const titleChanged = title !== undefined && title !== chat.title;
      if (titleChanged) {
        updateData.title = title;
        await syncFindingSourceChatTitle(ctx, chat.user_id, chat.id, title);
      }

      if (args.finishReason !== undefined) {
        updateData.finish_reason = args.finishReason;
      }

      if (
        args.defaultModelSlug !== undefined &&
        args.defaultModelSlug !== chat.default_model_slug
      ) {
        updateData.default_model_slug = args.defaultModelSlug;
      }

      if (args.todos !== undefined) {
        updateData.todos = args.todos;
      }

      if (
        args.sandboxType !== undefined &&
        args.sandboxType !== chat.sandbox_type
      ) {
        updateData.sandbox_type = args.sandboxType;
      }

      if (
        args.selectedModel !== undefined &&
        args.selectedModel !== chat.selected_model
      ) {
        updateData.selected_model = args.selectedModel;
      }

      // Bump update_time only when the sidebar-visible title actually changed.
      // Model/sandbox preferences are not shown in the sidebar (and message
      // saves already advance update_time on conversation activity), so
      // passing unchanged preferences on every turn must not churn update_time.
      if (titleChanged) {
        updateData.update_time = Date.now();
      }

      // Skip no-op patches to avoid unnecessary hot-row writes and reactive
      // invalidations on chats:getUserChats / chats:getChatByIdFromClient.
      if (Object.keys(updateData).length > 0) {
        await ctx.db.patch(chat._id, updateData);
      }

      return null;
    } catch (error) {
      console.error("Failed to update chat:", error);
      throw error;
    }
  },
});

/**
 * Get user's latest chats with pagination. Pinned chats appear first in pin order.
 */
export const getUserChats = query({
  args: {
    paginationOpts: paginationOptsValidator,
  },
  returns: sidebarChatsPageValidator,
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return emptyChatsPage();
    }

    try {
      await assertUserCanAccessChatHistory(ctx, identity.subject);
    } catch (error) {
      if (
        getConvexErrorCode(getConvexErrorData(error)) ===
        CHAT_ACCESS_SUSPENDED_CODE
      ) {
        return emptyChatsPage();
      }

      throw error;
    }

    try {
      const MAX_PINNED_CHATS = 100;

      const isFirstPage =
        args.paginationOpts.cursor == null || args.paginationOpts.cursor === "";

      // Step 1: Fetch pinned chats only for the first page. Later pages can
      // filter pinned rows directly from their own page payload, which avoids
      // rereading every pinned chat on each pagination request.
      const pinnedChats = isFirstPage
        ? await ctx.db
            .query("chats")
            .withIndex("by_user_and_pinned", (q) =>
              q.eq("user_id", identity.subject).gt("pinned_at", 0),
            )
            .order("asc")
            .take(MAX_PINNED_CHATS)
        : [];

      if (isFirstPage && pinnedChats.length === MAX_PINNED_CHATS) {
        convexLogger.warn("chat_sidebar_pinned_cap_reached", {
          user_id: identity.subject,
          pinned_cap: MAX_PINNED_CHATS,
          requested_page_size: args.paginationOpts.numItems,
          has_cursor: false,
        });
      }

      // Step 2: Fetch one page (no over-fetch: slicing would lose items permanently
      // because the cursor advances past all fetched items)
      const result = await ctx.db
        .query("chats")
        .withIndex("by_user_project_and_updated", (q) =>
          q.eq("user_id", identity.subject).eq("project_id", undefined),
        )
        .order("desc")
        .paginate(args.paginationOpts);

      const unpinnedPage = result.page.filter((c) => c.pinned_at == null);
      const combinedPage = isFirstPage
        ? [...pinnedChats, ...unpinnedPage]
        : unpinnedPage;

      // Step 3: Enhance all chats (pinned + unpinned) with branched_from_title
      // Step 3a: Collect unique branched_from_chat_ids
      const branchedIds = [
        ...new Set(
          combinedPage
            .map((chat) => chat.branched_from_chat_id)
            .filter((id): id is string => id != null),
        ),
      ];

      // Step 3b: Batch fetch all branched chats in parallel
      const branchedChats = await Promise.all(
        branchedIds.map((id) =>
          ctx.db
            .query("chats")
            .withIndex("by_chat_id", (q) => q.eq("id", id))
            .first(),
        ),
      );

      // Step 3c: Build lookup map for O(1) access
      const branchedChatMap = new Map(
        branchedChats
          .filter((chat): chat is NonNullable<typeof chat> => chat != null)
          .map((chat) => [chat.id, chat]),
      );

      // Step 4: Project only sidebar-rendered fields using the map
      const attention = await getSidebarChatAttention(ctx, combinedPage);
      const enhancedChats = combinedPage.map((chat, index) => {
        const branchedFromTitle = chat.branched_from_chat_id
          ? resolveBranchedFromTitle(
              chat,
              branchedChatMap.get(chat.branched_from_chat_id),
              identity.subject,
            )
          : undefined;
        return projectSidebarChat(chat, attention[index], branchedFromTitle);
      });

      return {
        ...result,
        page: enhancedChats,
      };
    } catch (error) {
      convexLogger.error("chat_sidebar_query_failed", {
        user_id: identity.subject,
        requested_page_size: args.paginationOpts.numItems,
        has_cursor: Boolean(args.paginationOpts.cursor),
        error:
          error instanceof Error
            ? { name: error.name, message: error.message }
            : String(error),
      });
      // A failed query is not an empty account. Let the client offer recovery.
      throw error;
    }
  },
});

/**
 * Pin a chat. Pinned chats appear at the top of the list.
 */
export const pinChat = mutation({
  args: {
    chatId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }
    await assertUserCanAccessChatHistory(ctx, identity.subject);

    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();

    if (!chat) {
      throw new ConvexError({
        code: "NOT_FOUND",
        message: "Chat not found",
      });
    }
    if (chat.user_id !== identity.subject) {
      throw new ConvexError({
        code: "ACCESS_DENIED",
        message: "Unauthorized: Chat does not belong to user",
      });
    }
    if (chat.pinned_at != null) {
      return null; // Already pinned
    }

    await ctx.db.patch(chat._id, { pinned_at: Date.now() });
    return null;
  },
});

/**
 * Unpin a chat without changing its activity time, so it returns to its
 * chronological position in the unpinned list.
 */
export const unpinChat = mutation({
  args: {
    chatId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }
    await assertUserCanAccessChatHistory(ctx, identity.subject);

    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();

    if (!chat) {
      throw new ConvexError({
        code: "NOT_FOUND",
        message: "Chat not found",
      });
    }
    if (chat.user_id !== identity.subject) {
      throw new ConvexError({
        code: "ACCESS_DENIED",
        message: "Unauthorized: Chat does not belong to user",
      });
    }
    if (chat.pinned_at == null) {
      return null; // Already unpinned
    }

    await ctx.db.patch(chat._id, {
      pinned_at: undefined,
    });
    return null;
  },
});

/**
 * Delete a chat and all its messages
 */
export const deleteChat = mutation({
  args: {
    chatId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }
    await assertUserCanAccessChatHistory(ctx, user.subject);

    try {
      // Find the chat
      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
        .first();

      if (!chat) {
        return null;
      } else if (chat.user_id !== user.subject) {
        throw new ConvexError({
          code: "ACCESS_DENIED",
          message: "Unauthorized: Chat does not belong to user",
        });
      }

      await deleteChatDocument(ctx, chat);

      return null;
    } catch (error) {
      console.error("Failed to delete chat:", error);
      // Avoid surfacing errors to the client; treat as a no-op
      return null;
    }
  },
});

/**
 * Delete a chat from a trusted server route after ownership is verified.
 */
export const deleteChatForBackend = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    userId: v.string(),
    expectedTriggerRunId: v.union(v.string(), v.null()),
    expectedApprovalSessionId: v.union(v.string(), v.null()),
  },
  returns: v.union(
    v.literal("deleted"),
    v.literal("not_found"),
    v.literal("stale"),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    // The purge continues in internal batches the delete guard cannot see.
    await assertUserCanAccessChatHistory(ctx, args.userId);

    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();

    if (!chat) {
      return "not_found" as const;
    }

    if (chat.user_id !== args.userId) {
      throw new ConvexError({
        code: "ACCESS_DENIED",
        message: "Unauthorized: Chat does not belong to user",
      });
    }

    if (
      (chat.active_trigger_run_id ?? null) !== args.expectedTriggerRunId ||
      (chat.active_agent_approval_session_id ?? null) !==
        args.expectedApprovalSessionId
    ) {
      return "stale" as const;
    }

    await deleteChatDocument(ctx, chat);
    return "deleted" as const;
  },
});

export const deleteChatForBackendBatch = internalMutation({
  args: {
    chatId: v.string(),
    userId: v.string(),
    subagentWaitAttempt: v.optional(v.number()),
    resumeDeleteAllSweep: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();

    if (!chat) {
      return null;
    }

    // A ban stops a deletion already in progress; the rest is kept.
    if (await isUserBlockedFromChatHistory(ctx, args.userId)) return null;

    if (chat.user_id !== args.userId) {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "delete_chat_batch_user_mismatch",
          service: "convex",
          timestamp: new Date().toISOString(),
          db_operation: "chats.deleteChatForBackendBatch",
          chat_id: args.chatId,
          expected_user_id: args.userId,
          actual_user_id: chat.user_id,
        }),
      );
      return null;
    }

    await deleteChatDocument(
      ctx,
      chat,
      args.subagentWaitAttempt ?? 0,
      args.resumeDeleteAllSweep ?? false,
    );
    return null;
  },
});

/**
 * Move a chat into a project.
 */
export const moveChatToProject = mutation({
  args: {
    chatId: v.string(),
    projectId: v.union(v.id("projects"), v.null()),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }
    await assertUserCanAccessChatHistory(ctx, user.subject);

    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();

    if (!chat) {
      throw new ConvexError({
        code: "CHAT_NOT_FOUND",
        message: "Chat not found",
      });
    }
    if (chat.user_id !== user.subject) {
      throw new ConvexError({
        code: "ACCESS_DENIED",
        message: "Unauthorized: Chat does not belong to user",
      });
    }

    if (args.projectId === null) {
      if (chat.project_id === undefined) return false;
      await ctx.scheduler.runAfter(
        0,
        internal.findings.syncChatFindingProject,
        { chatId: args.chatId, userId: user.subject, cursor: null },
      );
      await ctx.db.patch(chat._id, {
        project_id: undefined,
        agent_approval_grants: undefined,
        // Project logins in the selection belong to the old project.
        saved_login_ids: undefined,
        update_time: Date.now(),
      });
      return true;
    }

    const project = await ctx.db.get(args.projectId);
    if (
      !project ||
      project.user_id !== user.subject ||
      project.deletion_started_at !== undefined
    ) {
      throw new ConvexError({
        code: "PROJECT_ACCESS_DENIED",
        message: "Project does not belong to user",
      });
    }
    if (chat.project_id === args.projectId) return false;
    await ctx.scheduler.runAfter(0, internal.findings.syncChatFindingProject, {
      chatId: args.chatId,
      userId: user.subject,
      cursor: null,
    });

    const now = Date.now();
    await Promise.all([
      ctx.db.patch(chat._id, {
        project_id: args.projectId,
        agent_approval_grants: undefined,
        // Project logins in the selection belong to the old project.
        saved_login_ids: undefined,
        update_time: now,
      }),
      ctx.db.patch(args.projectId, { updated_at: now }),
    ]);
    return true;
  },
});

/**
 * Rename a chat
 */
export const renameChat = mutation({
  args: {
    chatId: v.string(),
    newTitle: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }
    await assertUserCanAccessChatHistory(ctx, user.subject);

    try {
      // Find the chat
      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
        .first();

      if (!chat) {
        throw new ConvexError({
          code: "CHAT_NOT_FOUND",
          message: "Chat not found",
        });
      } else if (chat.user_id !== user.subject) {
        throw new ConvexError({
          code: "ACCESS_DENIED",
          message: "Unauthorized: Chat does not belong to user",
        });
      }

      // Validate the new title
      const trimmedTitle = args.newTitle.trim();
      if (!trimmedTitle) {
        throw new ConvexError({
          code: "VALIDATION_ERROR",
          message: "Chat title cannot be empty",
        });
      }

      if (trimmedTitle.length > 100) {
        throw new ConvexError({
          code: "VALIDATION_ERROR",
          message: "Chat title cannot exceed 100 characters",
        });
      }

      // Update the chat title
      await ctx.db.patch(chat._id, {
        title: trimmedTitle,
        title_manually_edited: true,
        update_time: Date.now(),
      });
      await syncFindingSourceChatTitle(
        ctx,
        chat.user_id,
        chat.id,
        trimmedTitle,
      );

      return null;
    } catch (error) {
      console.error("Failed to rename chat:", error);
      // Re-throw ConvexError as-is, wrap others
      if (error instanceof ConvexError) {
        throw error;
      }
      throw new ConvexError({
        code: "CHAT_RENAME_FAILED",
        message:
          error instanceof Error ? error.message : "Failed to rename chat",
      });
    }
  },
});

/**
 * Delete all chats for the authenticated user
 */
export const deleteAllChats = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }
    await assertUserCanAccessChatHistory(ctx, user.subject);

    try {
      await deleteNextUserChatBatch(ctx, user.subject);

      return null;
    } catch (error) {
      console.error("Failed to delete all chats:", error);
      throw error;
    }
  },
});

export const reparentDetachedBranchChildrenBatch = internalMutation({
  args: {
    userId: v.string(),
    oldParentMessageId: v.string(),
    newParentMessageId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const result = await reparentBranchedChildrenByParentId(ctx, args);
    if (result.hasMore) {
      await ctx.scheduler.runAfter(
        0,
        internal.chats.reparentDetachedBranchChildrenBatch,
        args,
      );
    }
    return null;
  },
});

export const deleteAllChatsBatch = internalMutation({
  args: {
    userId: v.string(),
    skipChatIds: v.optional(v.array(v.string())),
    subagentWaitAttempt: v.optional(v.number()),
    attachedFileSweepCursor: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    // A ban stops a deletion already in progress; the rest is kept.
    if (await isUserBlockedFromChatHistory(ctx, args.userId)) return null;
    try {
      await deleteNextUserChatBatch(ctx, args.userId, {
        skipChatIds: args.skipChatIds,
        subagentWaitAttempt: args.subagentWaitAttempt,
        attachedFileSweepCursor: args.attachedFileSweepCursor,
      });
      return null;
    } catch (error) {
      console.error("Failed to delete all chats batch:", error);
      throw error;
    }
  },
});

/**
 * Fence existing chats in bounded batches before their active agent resources
 * are enumerated. The dedicated marker cannot be cleared by normal stream
 * cleanup, so late run associations remain blocked throughout deletion.
 */
export const fenceChatsForDeletion = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({
    fencedChats: v.number(),
    isDone: v.boolean(),
    continueCursor: v.string(),
    resources: v.array(activeAgentResourceValidator),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    // Fenced chats are hidden and then purged; a banned account keeps them.
    await assertUserCanAccessChatHistory(ctx, args.userId);

    const page = await ctx.db
      .query("chats")
      .withIndex("by_user_and_updated", (q) => q.eq("user_id", args.userId))
      .paginate({
        cursor: args.cursor,
        numItems: CHAT_DELETION_FENCE_BATCH_SIZE,
      });
    const now = Date.now();
    let fencedChats = 0;

    for (const chat of page.page) {
      if (chat.deletion_started_at === undefined) {
        await ctx.db.patch(chat._id, { deletion_started_at: now });
        fencedChats++;
      }
    }

    return {
      fencedChats,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
      resources: page.page.flatMap((chat) =>
        chat.active_trigger_run_id || chat.active_agent_approval_session_id
          ? [
              {
                chatId: chat.id,
                ...(chat.active_trigger_run_id
                  ? { triggerRunId: chat.active_trigger_run_id }
                  : {}),
                ...(chat.active_agent_approval_session_id
                  ? {
                      approvalSessionId: chat.active_agent_approval_session_id,
                    }
                  : {}),
              },
            ]
          : [],
      ),
    };
  },
});

/**
 * Set the active trigger.dev run id for a chat (used by /api/agent when
 * kicking off a long-running task). Stored on the chat row so the cancel
 * endpoint and reconnect flow can find the in-flight run by chatId.
 */
export const replaceActiveTriggerRun = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    triggerRunId: v.string(),
    expectedRunId: v.union(v.string(), v.null()),
    expectedApprovalSessionId: v.optional(v.union(v.string(), v.null())),
    approvalSessionId: v.union(v.string(), v.null()),
  },
  returns: v.union(
    v.literal("stale"),
    v.literal("not_found"),
    v.literal("deleting"),
    v.object({
      previousRunId: v.union(v.string(), v.null()),
      previousApprovalSessionId: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    if (!chat) return "not_found" as const;
    await assertUserCanAccessChatHistory(ctx, chat.user_id);
    if (
      chat.deletion_started_at !== undefined ||
      (await isUserDeletionFenced(ctx.db, chat.user_id))
    )
      return "deleting" as const;
    const currentRunId = chat.active_trigger_run_id ?? null;
    if (
      currentRunId !== null &&
      currentRunId !== args.triggerRunId &&
      currentRunId !== args.expectedRunId
    )
      return "stale" as const;
    const currentApprovalSessionId =
      chat.active_agent_approval_session_id ?? null;
    // Cleanup may have cleared the old owner while the caller was awaiting it.
    // A different retained session must not be overwritten without cleanup.
    if (
      args.expectedApprovalSessionId !== undefined &&
      currentApprovalSessionId !== null &&
      currentApprovalSessionId !== args.approvalSessionId &&
      currentApprovalSessionId !== args.expectedApprovalSessionId
    )
      return "stale" as const;
    const previous = {
      previousRunId: chat.active_trigger_run_id ?? null,
      previousApprovalSessionId: chat.active_agent_approval_session_id ?? null,
    };
    await ctx.db.patch(chat._id, {
      active_trigger_run_id: args.triggerRunId,
      active_agent_approval_session_id: args.approvalSessionId ?? undefined,
      active_agent_approval_pending: undefined,
      active_agent_approval_request: undefined,
      ...(currentRunId !== args.triggerRunId
        ? { active_agent_user_wait: undefined }
        : {}),
      canceled_at: undefined,
    });
    return previous;
  },
});

export const setActiveTriggerRun = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    triggerRunId: v.union(v.string(), v.null()),
    approvalSessionId: v.optional(v.union(v.string(), v.null())),
    expectedRunId: v.optional(v.string()),
    expectedApprovalSessionId: v.optional(v.string()),
    clearApprovalPending: v.optional(v.boolean()),
    recoveredCrash: v.optional(v.boolean()),
  },
  returns: v.union(
    v.literal("updated"),
    v.literal("not_found"),
    v.literal("stale"),
    v.literal("deleting"),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    if (!chat) return "not_found" as const;
    // Cleanup may detach a stopped run, but suspended users cannot attach or retry work.
    if (args.triggerRunId !== null)
      await assertUserCanAccessChatHistory(ctx, chat.user_id);
    if (
      args.triggerRunId !== null &&
      (await isUserDeletionFenced(ctx.db, chat.user_id))
    ) {
      return "deleting" as const;
    }
    if (chat.deletion_started_at !== undefined && args.triggerRunId !== null) {
      return "deleting" as const;
    }
    if (
      args.expectedRunId !== undefined &&
      chat.active_trigger_run_id !== args.expectedRunId
    ) {
      return "stale" as const;
    }
    if (
      args.expectedApprovalSessionId !== undefined &&
      chat.active_agent_approval_session_id !== args.expectedApprovalSessionId
    ) {
      return "stale" as const;
    }
    if (
      args.recoveredCrash &&
      (args.triggerRunId !== null || !args.expectedRunId)
    )
      throw new Error("Crash recovery requires a conditional detach");
    if (
      args.recoveredCrash &&
      (chat.canceled_at !== undefined ||
        chat.deletion_started_at !== undefined ||
        (await isUserDeletionFenced(ctx.db, chat.user_id)))
    )
      return "stale" as const;
    const shouldClearApprovalPending =
      args.clearApprovalPending === true || args.triggerRunId !== null;
    const finishedActiveRun =
      args.triggerRunId === null && chat.active_trigger_run_id !== undefined;

    await ctx.db.patch(chat._id, {
      active_trigger_run_id: args.triggerRunId ?? undefined,
      ...(args.recoveredCrash &&
      !chat.finish_reason &&
      chat.canceled_at === undefined
        ? { finish_reason: "trigger_crashed_client_saved" }
        : {}),
      ...(finishedActiveRun ? { last_run_finished_at: Date.now() } : {}),
      ...(args.triggerRunId !== null ? { canceled_at: undefined } : {}),
      ...(args.approvalSessionId !== undefined
        ? {
            active_agent_approval_session_id:
              args.approvalSessionId ?? undefined,
          }
        : {}),
      ...(shouldClearApprovalPending
        ? {
            active_agent_approval_pending: undefined,
            active_agent_approval_request: undefined,
          }
        : {}),
      // A same-run retry keeps its wait; a different or terminal run cannot.
      ...(args.triggerRunId === null ||
      chat.active_trigger_run_id !== args.triggerRunId
        ? { active_agent_user_wait: undefined }
        : {}),
    });
    if (finishedActiveRun) await deleteActiveRunStep(ctx, chat.id);
    return "updated" as const;
  },
});

/**
 * Records an Agent run's absolute count of completed compactions. Only the
 * chat's active run may write. A repeated or older snapshot of that run is a
 * no-op, and a new run adds only its own count, so delivery order and retries
 * cannot double count. Does not touch `update_time`.
 */
export const recordAgentCompactionTally = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    runId: v.string(),
    completedCount: v.number(),
  },
  returns: v.union(
    v.literal("recorded"),
    v.literal("unchanged"),
    v.literal("stale"),
    v.literal("not_found"),
    v.literal("deleting"),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (!Number.isSafeInteger(args.completedCount) || args.completedCount < 0)
      throw new Error("Invalid completed compaction count");
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    if (!chat) return "not_found" as const;
    await assertUserCanAccessChatHistory(ctx, chat.user_id);
    if (
      chat.deletion_started_at !== undefined ||
      (await isUserDeletionFenced(ctx.db, chat.user_id))
    )
      return "deleting" as const;
    if (chat.active_trigger_run_id !== args.runId) return "stale" as const;

    const tally = chat.agent_compaction_tally;
    const sameRun = tally?.runId === args.runId;
    const delta = args.completedCount - (sameRun ? tally.runCount : 0);
    if (delta < 0) return "stale" as const;
    if (delta === 0 && sameRun) return "unchanged" as const;
    await ctx.db.patch(chat._id, {
      agent_compaction_tally: {
        total: (tally?.total ?? 0) + delta,
        runId: args.runId,
        runCount: args.completedCount,
      },
    });
    return "recorded" as const;
  },
});

/** Only the current Trigger run may expose a reply wait in this chat. */
export const setActiveAgentUserWait = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    userId: v.string(),
    runId: v.string(),
    toolCallId: v.string(),
    tokenId: v.optional(v.string()),
    questions: v.optional(userInputQuestionsValidator),
  },
  returns: v.union(
    v.literal("acquired"),
    v.literal("released"),
    v.literal("busy"),
    v.literal("stale"),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    if (
      !chat ||
      chat.user_id !== args.userId ||
      chat.active_trigger_run_id !== args.runId ||
      chat.deletion_started_at !== undefined
    ) {
      return "stale" as const;
    }
    const active = chat.active_agent_user_wait;
    if (args.tokenId) {
      const questions =
        args.questions === undefined
          ? undefined
          : userInputQuestionsSchema.parse(args.questions);
      if (active) {
        return active.toolCallId === args.toolCallId &&
          active.tokenId === args.tokenId
          ? ("acquired" as const)
          : ("busy" as const);
      }
      await ctx.db.patch(chat._id, {
        active_agent_user_wait: {
          runId: args.runId,
          toolCallId: args.toolCallId,
          tokenId: args.tokenId,
          ...(questions ? { questions } : {}),
          status: "waiting" as const,
        },
      });
      await syncGoalInputTiming(ctx, args);
      return "acquired" as const;
    }
    if (!active || active.toolCallId !== args.toolCallId) {
      return "stale" as const;
    }
    await ctx.db.patch(chat._id, { active_agent_user_wait: undefined });
    await syncGoalInputTiming(ctx, args);
    return "released" as const;
  },
});

/** Compare-and-set prevents two replies from completing one waitpoint. */
export const claimAgentUserWaitReply = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    userId: v.string(),
    runId: v.string(),
    toolCallId: v.string(),
    replyId: v.string(),
    replyHash: v.string(),
    /** Absent from a web server older than this field. */
    text: v.optional(v.string()),
  },
  returns: v.union(
    v.literal("claimed"),
    v.literal("duplicate"),
    v.literal("busy"),
    v.literal("stale"),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    const active = chat?.active_agent_user_wait;
    if (
      !chat ||
      chat.user_id !== args.userId ||
      chat.active_trigger_run_id !== args.runId ||
      chat.deletion_started_at !== undefined ||
      !active ||
      active.runId !== args.runId ||
      active.toolCallId !== args.toolCallId
    ) {
      return "stale" as const;
    }
    if (active.status === "submitting") {
      return active.replyId === args.replyId &&
        active.replyHash === args.replyHash
        ? ("duplicate" as const)
        : ("busy" as const);
    }
    await ctx.db.patch(chat._id, {
      active_agent_user_wait: {
        ...active,
        status: "submitting" as const,
        replyId: args.replyId,
        replyHash: args.replyHash,
      },
    });
    // With the claim, so helpers see the reply before this run resumes.
    await recordRunUserWords(ctx, {
      ...args,
      id: args.replyId,
      text: args.text ?? "",
    });
    return "claimed" as const;
  },
});

export const setActiveAgentApprovalPending = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    pending: v.boolean(),
    request: v.optional(activeAgentApprovalRequestValidator),
    expectedRunId: v.optional(v.string()),
    expectedApprovalSessionId: v.optional(v.string()),
    expectedApprovalId: v.optional(v.string()),
  },
  returns: v.union(
    v.literal("acquired"),
    v.literal("released"),
    v.literal("busy"),
    v.literal("stale"),
    v.literal("not_found"),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    if (!chat) return "not_found" as const;
    if (
      args.expectedRunId !== undefined &&
      chat.active_trigger_run_id !== args.expectedRunId
    ) {
      return "stale" as const;
    }
    if (
      args.expectedApprovalSessionId !== undefined &&
      chat.active_agent_approval_session_id !== args.expectedApprovalSessionId
    ) {
      return "stale" as const;
    }
    if (args.pending) {
      if (!args.request) return "stale" as const;
      const activeApprovalId = chat.active_agent_approval_request?.approvalId;
      if (
        chat.active_agent_approval_pending === true &&
        activeApprovalId !== args.request.approvalId
      ) {
        return "busy" as const;
      }
      await ctx.db.patch(chat._id, {
        active_agent_approval_pending: true,
        active_agent_approval_request: args.request,
      });
      const goal = await ctx.db
        .query("agent_goals")
        .withIndex("by_chatId", (q) => q.eq("chatId", args.chatId))
        .unique();
      if (
        goal?.activeRunId === chat.active_trigger_run_id &&
        goal?.state === "running"
      )
        await ctx.db.patch(goal._id, {
          ...goalTimingForState(goal, "needs_approval", Date.now()),
          state: "needs_approval",
          reason: "Waiting for existing tool approval",
          updatedAt: Date.now(),
        });
      return "acquired" as const;
    }
    if (
      args.expectedApprovalId !== undefined &&
      chat.active_agent_approval_request?.approvalId !== args.expectedApprovalId
    ) {
      return "stale" as const;
    }
    await ctx.db.patch(chat._id, {
      active_agent_approval_pending: undefined,
      active_agent_approval_request: undefined,
    });
    const goal = await ctx.db
      .query("agent_goals")
      .withIndex("by_chatId", (q) => q.eq("chatId", args.chatId))
      .unique();
    if (
      goal?.activeRunId === chat.active_trigger_run_id &&
      goal?.state === "needs_approval"
    ) {
      await ctx.db.patch(goal._id, {
        ...goalTimingForState(goal, "running", Date.now()),
        state: "running",
        updatedAt: Date.now(),
      });
      await syncGoalInputTiming(ctx, {
        chatId: args.chatId,
        userId: chat.user_id,
        runId: chat.active_trigger_run_id!,
      });
    }
    return "released" as const;
  },
});

export const persistAgentApprovalGrant = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    userId: v.string(),
    grant: agentApprovalTargetGrantValidator,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    if (!chat || chat.user_id !== args.userId) return null;

    // Reusable grants must be bound to the actual sandbox that approved them.
    // Legacy unscoped grants remain readable for migration but are not stored
    // or reused by current workers.
    if (!parseSandboxScopedAgentApprovalTargetPrefix(args.grant.targetPrefix)) {
      return null;
    }

    const current = chat.agent_approval_grants ?? [];
    const alreadyStored = current.some(
      (grant) =>
        grant.kind === args.grant.kind &&
        grant.targetPrefix === args.grant.targetPrefix,
    );
    if (alreadyStored) return null;

    await ctx.db.patch(chat._id, {
      agent_approval_grants: [...current, args.grant].slice(
        -MAX_AGENT_APPROVAL_GRANTS_PER_CHAT,
      ),
    });
    return null;
  },
});

/**
 * Get the active trigger.dev run id for a chat. Used by the cancel endpoint
 * (client doesn't know the runId; only the server-stored row does).
 */
export const getActiveTriggerRun = query({
  args: { serviceKey: v.string(), chatId: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    return chat?.active_trigger_run_id ?? null;
  },
});

export const getActiveTriggerRunsForUser = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    limit: v.optional(v.number()),
  },
  returns: v.object({
    runs: v.array(
      v.object({
        chatId: v.string(),
        triggerRunId: v.string(),
        approvalSessionId: v.optional(v.string()),
      }),
    ),
    hasMore: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const requestedLimit = Math.floor(
      args.limit ?? MAX_ACTIVE_TRIGGER_RUNS_TO_RETURN,
    );
    const limit = Math.min(
      Math.max(Number.isFinite(requestedLimit) ? requestedLimit : 1, 1),
      MAX_ACTIVE_TRIGGER_RUNS_TO_RETURN,
    );

    const chats = await ctx.db
      .query("chats")
      .withIndex("by_user_and_active_trigger_run", (q) =>
        q.eq("user_id", args.userId).gt("active_trigger_run_id", ""),
      )
      .take(limit + 1);

    return {
      runs: chats.slice(0, limit).flatMap((chat) =>
        chat.active_trigger_run_id
          ? [
              {
                chatId: chat.id,
                triggerRunId: chat.active_trigger_run_id,
                ...(chat.active_agent_approval_session_id
                  ? {
                      approvalSessionId: chat.active_agent_approval_session_id,
                    }
                  : {}),
              },
            ]
          : [],
      ),
      hasMore: chats.length > limit,
    };
  },
});

/**
 * Stable IDs for saved waits only. Notifications are generic, so this never
 * exposes wait tokens, questions, approval targets, titles, or user IDs.
 */
function pendingAgentInputRequestIds(chat: Doc<"chats">): string[] {
  const runId = chat.active_trigger_run_id;
  if (
    !runId ||
    chat.canceled_at !== undefined ||
    chat.deletion_started_at !== undefined
  ) {
    return [];
  }
  const requestIds: string[] = [];
  const wait = chat.active_agent_user_wait;
  // A submitting wait already has a reply; a different run's wait is stale.
  if (wait?.status === "waiting" && wait.runId === runId) {
    requestIds.push(JSON.stringify(["question", runId, wait.toolCallId]));
  }
  // Child-agent approvals keep their own sourceRunId but surface on this run.
  const approvalId = chat.active_agent_approval_request?.approvalId;
  if (chat.active_agent_approval_pending === true && approvalId) {
    requestIds.push(JSON.stringify(["approval", runId, approvalId]));
  }
  return requestIds;
}

export const getPendingAgentInputNotifications = query({
  args: {},
  returns: v.array(v.object({ chatId: v.string(), requestId: v.string() })),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    try {
      await assertUserCanAccessChatHistory(ctx, identity.subject);
    } catch (error) {
      if (
        getConvexErrorCode(getConvexErrorData(error)) ===
        CHAT_ACCESS_SUSPENDED_CODE
      ) {
        return [];
      }
      throw error;
    }
    if (await isUserDeletionFenced(ctx.db, identity.subject)) return [];

    // Includes project chats: this index is keyed only by owner and run.
    const chats = await ctx.db
      .query("chats")
      .withIndex("by_user_and_active_trigger_run", (q) =>
        q.eq("user_id", identity.subject).gt("active_trigger_run_id", ""),
      )
      .take(MAX_ACTIVE_TRIGGER_RUNS_TO_RETURN);

    return chats.flatMap((chat) =>
      chat.user_id === identity.subject
        ? pendingAgentInputRequestIds(chat).map((requestId) => ({
            chatId: chat.id,
            requestId,
          }))
        : [],
    );
  },
});

/**
 * Delete all chats for the authenticated backend user using the same bounded
 * batch deleter as the client mutation.
 */
export const deleteAllChatsForBackend = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    await assertUserCanAccessChatHistory(ctx, args.userId);
    await deleteNextUserChatBatch(ctx, args.userId);
    return null;
  },
});

/**
 * Delete all chats for a given user (service key only).
 * Used by scripts for test hygiene (e.g. after e2e runs).
 */
export const deleteAllChatsForUser = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    await assertUserCanAccessChatHistory(ctx, args.userId);
    await deleteNextUserChatBatch(ctx, args.userId);
    return null;
  },
});

async function isSameCutoffRetainedTailAdvance(
  ctx: MutationCtx,
  chatId: string,
  summaryUpToMessageId: string,
  cutoffCreationTime: number,
  previousTail: RetainedTailDoc | undefined,
  incomingTail: RetainedTailDoc | undefined,
): Promise<boolean> {
  if (!previousTail || previousTail.start_message_id !== summaryUpToMessageId) {
    return false;
  }

  if (!incomingTail) {
    return true;
  }

  if (incomingTail.start_message_id === summaryUpToMessageId) {
    return (
      Number.isFinite(incomingTail.start_part_index) &&
      Number.isFinite(previousTail.start_part_index) &&
      incomingTail.start_part_index > previousTail.start_part_index
    );
  }

  const incomingTailCreationTime = await getMessageCreationTimeById(
    ctx,
    incomingTail.start_message_id,
    chatId,
  );
  return (
    incomingTailCreationTime !== null &&
    incomingTailCreationTime >= cutoffCreationTime
  );
}

/**
 * A run's checkpoint covers only what the run read. A message the user sent
 * while it ran can be stored before its answer, and the next turn, which
 * reloads from the answer on, would then never see it.
 */
async function hidesUnreadUserMessage(
  ctx: MutationCtx,
  cutoff: Doc<"messages">,
  historyReadAt: number,
): Promise<boolean> {
  const unread = await ctx.db
    .query("messages")
    .withIndex("by_chat_id", (q) =>
      q
        .eq("chat_id", cutoff.chat_id)
        .gt("_creationTime", historyReadAt)
        .lt("_creationTime", cutoff._creationTime),
    )
    .filter((q) =>
      q.and(q.eq(q.field("role"), "user"), q.neq(q.field("is_hidden"), true)),
    )
    .first();
  return unread !== null;
}

/**
 * Save conversation summary for a chat (backend only, agent mode)
 * Optimized: stores summary in separate table and references ID in chat
 */
export const saveLatestSummary = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    summaryText: v.string(),
    summaryUpToMessageId: v.string(),
    metadata: v.optional(
      v.object({
        reason: v.optional(
          v.union(
            v.literal("token_threshold"),
            v.literal("provider_input_threshold"),
            v.literal("provider_pressure"),
          ),
        ),
        promptVersion: v.optional(v.string()),
        model: v.optional(v.string()),
        status: v.optional(v.string()),
        error: v.optional(v.string()),
        // Accepted for deploy-skew compatibility with older workers, but no
        // longer persisted on chat_summaries.
        inputTokens: v.optional(v.number()),
        outputTokens: v.optional(v.number()),
        cacheReadTokens: v.optional(v.number()),
        cacheWriteTokens: v.optional(v.number()),
        cost: v.optional(v.number()),
        estimatedCompactedInputTokens: v.optional(v.number()),
        transcriptPath: v.optional(v.string()),
        retainedTail: v.optional(retainedTailValidator),
        // Only for a run's own checkpoint: when the run read the chat.
        historyReadAt: v.optional(v.number()),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    // Verify service role key
    validateServiceKey(args.serviceKey);

    try {
      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
        .first();

      if (!chat) {
        // Benign race: chat was deleted before the summary write landed.
        return null;
      }

      const cutoffMessage = await ctx.db
        .query("messages")
        .withIndex("by_message_id", (q) =>
          q.eq("id", args.summaryUpToMessageId),
        )
        .first();

      if (!cutoffMessage) {
        convexLogger.warn("chat_summary_cutoff_missing", {
          service: "convex",
          environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
          chat_id: args.chatId,
          summary_up_to_message_id: args.summaryUpToMessageId,
        });
        return null;
      }
      const incomingCutoffCreationTime = cutoffMessage._creationTime;

      const historyReadAt = args.metadata?.historyReadAt;
      if (
        historyReadAt !== undefined &&
        (await hidesUnreadUserMessage(ctx, cutoffMessage, historyReadAt))
      ) {
        convexLogger.info("chat_summary_unread_message_save_skipped", {
          service: "convex",
          environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
          chat_id: args.chatId,
          summary_up_to_message_id: args.summaryUpToMessageId,
        });
        return null;
      }

      // Log sizes to help diagnose document limit issues
      const summaryTextSizeKB = Math.round(
        new TextEncoder().encode(args.summaryText).length / 1024,
      );
      convexLogger.info("chat_summary_save_started", {
        service: "convex",
        environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
        chat_id: args.chatId,
        summary_up_to_message_id: args.summaryUpToMessageId,
        summary_up_to_message_creation_time: incomingCutoffCreationTime,
        summary_text_size_kb: summaryTextSizeKB,
        has_previous_summary: !!chat.latest_summary_id,
        previous_summary_id: chat.latest_summary_id,
      });

      let previousSummaries: {
        summary_text: string;
        summary_up_to_message_id: string;
        summary_up_to_message_creation_time?: number;
        retained_tail?: RetainedTailDoc;
      }[] = [];

      const previousSummaryId = chat.latest_summary_id;
      let shouldDeletePreviousSummary = false;

      if (previousSummaryId) {
        const oldSummary = await ctx.db.get(previousSummaryId);
        if (oldSummary) {
          shouldDeletePreviousSummary = true;
          const oldSummaryWithCreationTime = oldSummary as typeof oldSummary & {
            summary_up_to_message_creation_time?: number;
          };
          const previousSummaryCutoffCreationTime =
            oldSummaryWithCreationTime.summary_up_to_message_creation_time ??
            (await getMessageCreationTimeById(
              ctx,
              oldSummary.summary_up_to_message_id,
            ));

          const isSameCutoffMessage =
            previousSummaryCutoffCreationTime !== null &&
            incomingCutoffCreationTime === previousSummaryCutoffCreationTime &&
            args.summaryUpToMessageId === oldSummary.summary_up_to_message_id;
          const isSameCutoffAdvance =
            isSameCutoffMessage &&
            (await isSameCutoffRetainedTailAdvance(
              ctx,
              args.chatId,
              args.summaryUpToMessageId,
              incomingCutoffCreationTime,
              oldSummary.retained_tail,
              args.metadata?.retainedTail,
            ));

          const isStaleSummary =
            previousSummaryCutoffCreationTime !== null &&
            (incomingCutoffCreationTime < previousSummaryCutoffCreationTime ||
              (isSameCutoffMessage && !isSameCutoffAdvance));

          if (isStaleSummary) {
            convexLogger.info("chat_summary_stale_save_skipped", {
              service: "convex",
              environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
              chat_id: args.chatId,
              incoming_summary_up_to_message_id: args.summaryUpToMessageId,
              incoming_summary_up_to_message_creation_time:
                incomingCutoffCreationTime,
              current_summary_id: previousSummaryId,
              current_summary_up_to_message_id:
                oldSummary.summary_up_to_message_id,
              current_summary_up_to_message_creation_time:
                previousSummaryCutoffCreationTime,
            });
            return null;
          }

          previousSummaries = [
            {
              summary_text: oldSummary.summary_text,
              summary_up_to_message_id: oldSummary.summary_up_to_message_id,
              retained_tail: oldSummary.retained_tail,
              ...(previousSummaryCutoffCreationTime !== null
                ? {
                    summary_up_to_message_creation_time:
                      previousSummaryCutoffCreationTime,
                  }
                : undefined),
            },
            ...(oldSummary.previous_summaries ?? []),
          ].slice(0, MAX_PREVIOUS_SUMMARIES);
        } else {
          convexLogger.warn("chat_summary_latest_missing", {
            service: "convex",
            environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
            chat_id: args.chatId,
            latest_summary_id: previousSummaryId,
          });
        }
      }

      // Log total document size before insert
      const previousSummariesTotalSizeKB = Math.round(
        previousSummaries.reduce(
          (acc, s) => acc + new TextEncoder().encode(s.summary_text).length,
          0,
        ) / 1024,
      );
      convexLogger.info("chat_summary_document_sized", {
        service: "convex",
        environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
        chat_id: args.chatId,
        summary_up_to_message_id: args.summaryUpToMessageId,
        summary_text_size_kb: summaryTextSizeKB,
        previous_summaries_count: previousSummaries.length,
        previous_summaries_total_size_kb: previousSummariesTotalSizeKB,
        estimated_total_size_kb:
          summaryTextSizeKB + previousSummariesTotalSizeKB,
      });

      const summaryMetadata = Object.fromEntries(
        Object.entries({
          reason: args.metadata?.reason,
          prompt_version: args.metadata?.promptVersion,
          model: args.metadata?.model,
          status: args.metadata?.status ?? "completed",
          error: args.metadata?.error,
          transcript_path: args.metadata?.transcriptPath,
          retained_tail: args.metadata?.retainedTail,
        }).filter(([, value]) => value !== undefined),
      );

      const summaryId = await ctx.db.insert("chat_summaries", {
        chat_id: args.chatId,
        summary_text: args.summaryText,
        summary_up_to_message_id: args.summaryUpToMessageId,
        summary_up_to_message_creation_time: incomingCutoffCreationTime,
        ...summaryMetadata,
        previous_summaries: previousSummaries,
      });

      // Update chat to reference the latest summary (fast ID lookup).
      // Not a sidebar-visible change, so don't bump update_time.
      await ctx.db.patch(chat._id, {
        latest_summary_id: summaryId,
      });

      let deletedPreviousSummary = false;
      if (
        shouldDeletePreviousSummary &&
        previousSummaryId &&
        previousSummaryId !== summaryId
      ) {
        try {
          await ctx.db.delete(previousSummaryId);
          deletedPreviousSummary = true;
        } catch (error) {
          convexLogger.warn("chat_summary_previous_cleanup_failed", {
            service: "convex",
            environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
            chat_id: args.chatId,
            previous_summary_id: previousSummaryId,
            new_summary_id: summaryId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      convexLogger.info("chat_summary_saved", {
        service: "convex",
        environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
        chat_id: args.chatId,
        summary_id: summaryId,
        summary_up_to_message_id: args.summaryUpToMessageId,
        summary_up_to_message_creation_time: incomingCutoffCreationTime,
        previous_summary_id: previousSummaryId,
        previous_summaries_count: previousSummaries.length,
        deleted_previous_summary: deletedPreviousSummary,
      });

      return null;
    } catch (error) {
      convexLogger.error("chat_summary_save_failed", {
        service: "convex",
        environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
        chat_id: args.chatId,
        summary_up_to_message_id: args.summaryUpToMessageId,
        summary_text_length: args.summaryText.length,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  },
});

/**
 * Attach a transcript sidecar to the current summary after the sandbox write
 * completes. The cutoff guard prevents a late background save from replacing
 * a newer compaction checkpoint.
 */
export const attachLatestSummaryTranscript = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    summaryUpToMessageId: v.string(),
    summaryText: v.string(),
    transcriptPath: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    if (!chat?.latest_summary_id) return false;

    const summary = await ctx.db.get(chat.latest_summary_id);
    if (
      !summary ||
      summary.summary_up_to_message_id !== args.summaryUpToMessageId ||
      summary.transcript_path !== undefined ||
      summary.summary_text.length === 0 ||
      !args.summaryText.startsWith(summary.summary_text)
    ) {
      return false;
    }

    await ctx.db.patch(summary._id, {
      summary_text: args.summaryText,
      transcript_path: args.transcriptPath,
    });
    return true;
  },
});

/**
 * Batch cleanup for legacy summary telemetry fields.
 *
 * Run repeatedly in production with the returned cursor until isDone is true,
 * then the optional telemetry columns can be removed from the schema in a
 * follow-up deploy.
 */
export const cleanupChatSummaryTelemetry = mutation({
  args: {
    serviceKey: v.string(),
    paginationOpts: paginationOptsValidator,
    dryRun: v.optional(v.boolean()),
  },
  returns: v.object({
    scanned: v.number(),
    matched: v.number(),
    patched: v.number(),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const result = await ctx.db
      .query("chat_summaries")
      .order("asc")
      .paginate(args.paginationOpts);

    let matched = 0;
    let patched = 0;
    for (const summary of result.page) {
      if (!hasChatSummaryTelemetry(summary)) continue;

      matched++;
      if (args.dryRun === true) continue;

      await ctx.db.patch(summary._id, CHAT_SUMMARY_TELEMETRY_CLEAR_PATCH);
      patched++;
    }

    return {
      scanned: result.page.length,
      matched,
      patched,
      isDone: result.isDone,
      continueCursor: result.continueCursor,
    };
  },
});

/**
 * Starts an async cleanup job for large production datasets.
 *
 * This schedules internal batches so a 250k-row cleanup does not require
 * hundreds of manual cursor calls.
 */
export const startChatSummaryTelemetryCleanup = mutation({
  args: {
    serviceKey: v.string(),
    batchSize: v.optional(v.number()),
    dryRun: v.optional(v.boolean()),
  },
  returns: v.object({
    scheduled: v.boolean(),
    batchSize: v.number(),
    dryRun: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const batchSize = normalizeTelemetryCleanupBatchSize(args.batchSize);
    const dryRun = args.dryRun === true;
    await ctx.scheduler.runAfter(
      0,
      internal.chats.cleanupChatSummaryTelemetryBatch,
      {
        cursor: null,
        batchSize,
        dryRun,
        scannedSoFar: 0,
        matchedSoFar: 0,
        patchedSoFar: 0,
        batchCount: 0,
        startedAt: Date.now(),
      },
    );

    return { scheduled: true, batchSize, dryRun };
  },
});

export const cleanupChatSummaryTelemetryBatch = internalMutation({
  args: {
    cursor: v.union(v.string(), v.null()),
    batchSize: v.number(),
    dryRun: v.optional(v.boolean()),
    scannedSoFar: v.optional(v.number()),
    matchedSoFar: v.optional(v.number()),
    patchedSoFar: v.optional(v.number()),
    batchCount: v.optional(v.number()),
    startedAt: v.optional(v.number()),
  },
  returns: v.object({
    scanned: v.number(),
    matched: v.number(),
    patched: v.number(),
    totalScanned: v.number(),
    totalMatched: v.number(),
    totalPatched: v.number(),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    const batchSize = normalizeTelemetryCleanupBatchSize(args.batchSize);
    const result = await ctx.db
      .query("chat_summaries")
      .order("asc")
      .paginate({ numItems: batchSize, cursor: args.cursor });

    let matched = 0;
    let patched = 0;
    for (const summary of result.page) {
      if (!hasChatSummaryTelemetry(summary)) continue;

      matched++;
      if (args.dryRun === true) continue;

      await ctx.db.patch(summary._id, CHAT_SUMMARY_TELEMETRY_CLEAR_PATCH);
      patched++;
    }

    const totalScanned = (args.scannedSoFar ?? 0) + result.page.length;
    const totalMatched = (args.matchedSoFar ?? 0) + matched;
    const totalPatched = (args.patchedSoFar ?? 0) + patched;
    const batchCount = (args.batchCount ?? 0) + 1;
    const startedAt = args.startedAt ?? Date.now();

    if (result.isDone) {
      convexLogger.info("chat_summary_telemetry_cleanup_completed", {
        service: "convex",
        environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
        dry_run: args.dryRun === true,
        batch_size: batchSize,
        batch_count: batchCount,
        scanned: totalScanned,
        matched: totalMatched,
        patched: totalPatched,
        duration_ms: Date.now() - startedAt,
      });
    } else {
      if (batchCount % 25 === 0) {
        convexLogger.info("chat_summary_telemetry_cleanup_progress", {
          service: "convex",
          environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
          dry_run: args.dryRun === true,
          batch_size: batchSize,
          batch_count: batchCount,
          scanned: totalScanned,
          matched: totalMatched,
          patched: totalPatched,
        });
      }

      await ctx.scheduler.runAfter(
        0,
        internal.chats.cleanupChatSummaryTelemetryBatch,
        {
          cursor: result.continueCursor,
          batchSize,
          dryRun: args.dryRun === true,
          scannedSoFar: totalScanned,
          matchedSoFar: totalMatched,
          patchedSoFar: totalPatched,
          batchCount,
          startedAt,
        },
      );
    }

    return {
      scanned: result.page.length,
      matched,
      patched,
      totalScanned,
      totalMatched,
      totalPatched,
      isDone: result.isDone,
      continueCursor: result.continueCursor,
    };
  },
});

/**
 * Get latest summary for a chat (backend only)
 * Optimized: 1 indexed query + 1 ID lookup (2 fast DB operations)
 */
export const getLatestSummaryForBackend = query({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
  },
  returns: v.union(
    v.object({
      summary_text: v.string(),
      summary_up_to_message_id: v.string(),
      retained_tail: v.optional(retainedTailValidator),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    // Verify service role key
    validateServiceKey(args.serviceKey);

    try {
      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
        .first();

      if (!chat || !chat.latest_summary_id) {
        return null;
      }

      // Fast ID lookup (single document read)
      const summary = await ctx.db.get(chat.latest_summary_id);

      if (!summary) {
        return null;
      }

      return {
        summary_text: summary.summary_text,
        summary_up_to_message_id: summary.summary_up_to_message_id,
        retained_tail: summary.retained_tail,
      };
    } catch (error) {
      console.error("Failed to get latest summary:", error);
      return null;
    }
  },
});
