import {
  assertChatHistoryOwner,
  createChatHistoryAccess,
  ensureChatHistoryAccess,
} from "./lib/chatHistoryAccess";
import { retireSavedSteers, withoutWithdrawnSteers } from "./lib/agentSteers";
import { retireQueuedMessage } from "./lib/queuedMessages";
import { LOCAL_CONNECTION_LOST_FINISH_REASON } from "../lib/chat/local-connection-stop";
import { defaultGoalCriterion, validGoalStart } from "../lib/goals/contracts";
import { extractPreviewFileIdsFromParts } from "../lib/utils/file-preview-ids";
import {
  getAbliterationHistoryEntry,
  stripClientAbliterationRouting,
} from "../lib/experiments/abliteration-history";
import { internal } from "./_generated/api";
import { query, mutation } from "./lib/serviceFunctions";
import type { MutationCtx, QueryCtx } from "./lib/serviceFunctions";
import {
  v,
  ConvexError,
  getConvexSize,
  getDocumentSize,
  type Infer,
  type Value,
} from "convex/values";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import {
  paginationOptsValidator,
  type GenericDatabaseReader,
  type PaginationOptions,
} from "convex/server";
import { validateServiceKey, copyChatSummary } from "./lib/utils";
import {
  getConvexErrorCode,
  getConvexErrorData,
  getErrorMessage,
  getErrorName,
} from "../lib/utils/convex-error-helpers";
import { fileCountAggregate } from "./fileAggregate";
import { convexLogger } from "./lib/logger";
import type { RetainedTailDoc } from "./lib/retainedTail";
import {
  assertUserCanAccessChatHistory,
  isUserBlockedFromChatHistory,
} from "./lib/suspensionGuards";
import { nextActionsStateValidator } from "./lib/nextActionsState";
import { buildPredictionSources } from "../lib/chat/next-actions/sources";
import { stripBackendUiOnlyParts } from "../lib/chat/backend-message-part-sanitizer";
import {
  getVisibleSharedChatByShareId,
  listVisibleSharedMessages,
  sharedMessageValidator,
} from "./lib/sharedChatSnapshot";
import { stripProviderMetadataFromParts } from "../lib/chat/provider-metadata-sanitizer";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import { invalidateModelHistory } from "./lib/modelHistoryHelpers";
import { scheduleUntrackedFileObjectDeletion } from "./lib/fileDeletion";
import {
  createLegacyFileRefScanBudget,
  filterUnreferencedMessageFileIds,
  recordMessageFileRefs,
  reparentBranchedChildrenOnDelete,
  type LegacyFileRefScanBudget,
} from "./lib/messageFileReferences";
import { preserveBeforeOverwrite } from "./lib/evidenceHolds";
import { deleteLoadedDocument } from "./lib/contentDeletionGuard";
import {
  buildMessageSearchSnippet,
  MAX_MESSAGE_SEARCH_QUERY_LENGTH,
  MIN_MESSAGE_SEARCH_QUERY_LENGTH,
} from "../lib/utils/message-search";
import { includesIgnoringCase } from "../lib/utils/text-match";

/**
 * Extract text content from message parts for search and display
 */
const extractTextFromParts = (parts: any[]): string => {
  return parts
    .filter((part) => part.type === "text")
    .map((part) => part.text || "")
    .join(" ")
    .trim();
};

const extractFileIdsFromParts = (parts: any[]): Id<"files">[] =>
  parts
    .filter(
      (part) =>
        part &&
        typeof part === "object" &&
        part.type === "file" &&
        typeof part.fileId === "string",
    )
    .map((part) => part.fileId as Id<"files">);

const MESSAGE_PAGE_MAX_BYTES = 4 * 1024 * 1024;

const withMessagePageReadLimit = (
  paginationOpts: PaginationOptions,
): PaginationOptions => ({
  ...paginationOpts,
  maximumBytesRead: Math.min(
    paginationOpts.maximumBytesRead ?? MESSAGE_PAGE_MAX_BYTES,
    MESSAGE_PAGE_MAX_BYTES,
  ),
});

// Hidden restart signals can fill many pages without a single saved turn.
// Filter before pagination, bounding both scanned rows and bytes even when
// there are no matching messages. Keep tighter caller limits intact.
const MAX_HISTORY_ROWS_READ = 2048;
const historyPageLimits = (options: PaginationOptions): PaginationOptions => ({
  ...withMessagePageReadLimit(options),
  maximumRowsRead: Math.min(
    options.maximumRowsRead ?? MAX_HISTORY_ROWS_READ,
    MAX_HISTORY_ROWS_READ,
  ),
});

/** Saved downloads have their own cursor: reopening Files must not depend on
 * which conversation pages the user has scrolled into view. Only persisted
 * file references are returned; resolving bytes never requires a workspace. */
export const getSavedFilesByChatId = query({
  args: { chatId: v.string(), paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(
      v.object({
        id: v.string(),
        role: v.literal("assistant"),
        fileDetails: v.array(
          v.object({
            fileId: v.id("files"),
            name: v.string(),
            mediaType: v.optional(v.string()),
            sizeBytes: v.optional(v.number()),
          }),
        ),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.string(),
    pageStatus: v.optional(v.union(v.string(), v.null())),
    splitCursor: v.optional(v.union(v.string(), v.null())),
  }),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return { page: [], isDone: true, continueCursor: "" };
    await assertUserCanAccessChatHistory(ctx, identity.subject);
    try {
      await assertChatHistoryOwner(ctx, args.chatId, identity.subject);
    } catch (error) {
      if (
        !(error instanceof ConvexError) ||
        error.data?.code !== "CHAT_NOT_FOUND"
      ) {
        throw error;
      }
      // A live Files subscription can outlast its chat. Finish pagination
      // without reading messages or files if neither owner record exists.
      convexLogger.info("saved_files_chat_missing", {
        page_kind:
          args.paginationOpts.cursor === null ? "initial" : "continuation",
      });
      return { page: [], isDone: true, continueCursor: "" };
    }
    const result = await ctx.db
      .query("messages")
      .withIndex("by_chat_id", (q) => q.eq("chat_id", args.chatId))
      .order("desc")
      .filter((q) =>
        q.and(
          q.eq(q.field("role"), "assistant"),
          q.eq(q.field("user_id"), identity.subject),
          q.neq(q.field("is_hidden"), true),
          q.neq(q.field("file_ids"), undefined),
        ),
      )
      .paginate(
        historyPageLimits({
          ...args.paginationOpts,
          numItems: Math.min(args.paginationOpts.numItems, 14),
        }),
      );
    // A present file_ids field can still be an empty array.
    const messages = result.page.filter(
      (message) => (message.file_ids?.length ?? 0) > 0,
    );
    const fileIds = [...new Set(messages.flatMap((m) => m.file_ids ?? []))];
    const files = await Promise.all(fileIds.map((id) => ctx.db.get(id)));
    const ownedFiles = new Map(
      files.flatMap((file) =>
        file !== null && file.user_id === identity.subject
          ? [[file._id, file] as const]
          : [],
      ),
    );
    return {
      ...result,
      page: messages.map((message) => ({
        id: message.id,
        role: "assistant" as const,
        fileDetails: [...new Set(message.file_ids ?? [])].flatMap((fileId) => {
          const file = ownedFiles.get(fileId);
          return file
            ? [
                {
                  fileId,
                  name: file.name,
                  mediaType: file.media_type,
                  sizeBytes: file.size,
                },
              ]
            : [];
        }),
      })),
    };
  },
});

const getOwnedFileInfo = async (
  ctx: { db: GenericDatabaseReader<DataModel> },
  fileIds: Id<"files">[],
  userId: string,
): Promise<{
  ownedFileIds: Set<string>;
  fileTokens: Array<{ fileId: Id<"files">; tokenSize: number }>;
}> => {
  const uniqueFileIds = Array.from(new Set(fileIds));
  if (uniqueFileIds.length === 0) {
    return { ownedFileIds: new Set(), fileTokens: [] };
  }

  const files = await Promise.all(
    uniqueFileIds.map((fileId) =>
      ctx.db.get(fileId).catch((error) => {
        console.warn(
          "Failed to read file while checking ownership:",
          fileId,
          error,
        );
        return null;
      }),
    ),
  );

  const ownedFiles = files.flatMap((file, index) =>
    file && file.user_id === userId
      ? [{ file, fileId: uniqueFileIds[index] }]
      : [],
  );

  return {
    ownedFileIds: new Set(ownedFiles.map(({ fileId }) => fileId)),
    fileTokens: ownedFiles.map(({ file, fileId }) => ({
      fileId,
      tokenSize: file.file_token_size,
    })),
  };
};

const stripUnownedFileParts = (
  parts: any[],
  ownedFileIds: Set<string>,
): any[] =>
  parts.filter((part) => {
    if (
      !part ||
      typeof part !== "object" ||
      part.type !== "file" ||
      typeof part.fileId !== "string"
    ) {
      return true;
    }

    return ownedFileIds.has(part.fileId);
  });

const getJsonSize = (value: unknown): number => {
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
};

const CONVEX_DOCUMENT_MAX_BYTES = 1024 * 1024;
const MESSAGE_DOCUMENT_TARGET_BYTES = 960 * 1024;
const MIN_SEARCH_CONTENT_CHARS = 256;
// Exact byte overhead added by inserting a top-level `content` field into a
// Convex document that does not already define `content` (`"content"` key +
// terminator, derived lazily from convex/values so tests mocking only `v` can
// still import this module).
let cachedContentFieldOverheadBytes: number | undefined;
const getContentFieldOverheadBytes = (): number => {
  if (cachedContentFieldOverheadBytes === undefined) {
    cachedContentFieldOverheadBytes =
      getConvexSize({ content: "" }) - getConvexSize({}) - getConvexSize("");
  }
  return cachedContentFieldOverheadBytes;
};

const getMessageDocumentSize = (document: Record<string, unknown>): number =>
  getDocumentSize(document as Record<string, Value>);

const getClientPartSizeDiagnostics = (parts: Value[]) => {
  const categories = {
    text: { count: 0, sizeBytes: 0 },
    reasoning: { count: 0, sizeBytes: 0 },
    file: { count: 0, sizeBytes: 0 },
    tool: { count: 0, sizeBytes: 0 },
    data: { count: 0, sizeBytes: 0 },
    "step-start": { count: 0, sizeBytes: 0 },
    other: { count: 0, sizeBytes: 0 },
  };
  type Category = keyof typeof categories;
  let largestPartCategory: Category | "none" = "none";
  let largestPartSizeBytes = 0;
  let partsSizeBytes = 2; // Convex array marker and terminator.
  for (const part of parts) {
    const type =
      part && typeof part === "object" && "type" in part
        ? part.type
        : undefined;
    // Never emit client-supplied type, tool or data names as telemetry keys.
    const category: Category =
      type === "text" ||
      type === "reasoning" ||
      type === "file" ||
      type === "step-start"
        ? type
        : typeof type === "string" &&
            (type.startsWith("tool-") || type === "dynamic-tool")
          ? "tool"
          : typeof type === "string" && type.startsWith("data-")
            ? "data"
            : "other";
    const sizeBytes = getConvexSize(part);
    categories[category].count++;
    categories[category].sizeBytes += sizeBytes;
    partsSizeBytes += sizeBytes;
    if (sizeBytes > largestPartSizeBytes) {
      largestPartSizeBytes = sizeBytes;
      largestPartCategory = category;
    }
  }
  return {
    partsSizeBytes,
    largestPartSizeBytes,
    largestPartCategory,
    categories,
  };
};

const sliceValidUnicodePrefix = (value: string, end: number): string => {
  const sliced = value.slice(0, end);
  const lastCodeUnit = sliced.charCodeAt(sliced.length - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    return sliced.slice(0, -1);
  }
  return sliced;
};

export const fitSearchContentToDocument = (
  baseDocument: Record<string, unknown>,
  content: string,
  baseSizeBytes?: number,
): { content?: string; fullSizeBytes: number; indexedSizeBytes?: number } => {
  // Convex document size is strictly additive over top-level fields. Reuse
  // the caller's already-computed base document size when `baseDocument` has
  // no `content` field instead of re-walking and UTF-8-encoding `parts` again.
  const resolvedBaseSizeBytes =
    baseSizeBytes !== undefined && baseDocument.content === undefined
      ? baseSizeBytes
      : getMessageDocumentSize({ ...baseDocument, content: undefined });
  const contentFieldOverheadBytes = getContentFieldOverheadBytes();
  const sizeWithContent = (candidate: string) =>
    resolvedBaseSizeBytes +
    contentFieldOverheadBytes +
    getConvexSize(candidate);

  const fullSizeBytes = sizeWithContent(content);
  if (fullSizeBytes <= MESSAGE_DOCUMENT_TARGET_BYTES) {
    return { content, fullSizeBytes, indexedSizeBytes: fullSizeBytes };
  }

  let low = 0;
  let high = content.length;
  let best = "";
  let bestSize: number | undefined;

  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    const candidate = sliceValidUnicodePrefix(content, midpoint);
    const candidateSize = sizeWithContent(candidate);

    if (candidateSize <= MESSAGE_DOCUMENT_TARGET_BYTES) {
      best = candidate;
      bestSize = candidateSize;
      low = midpoint + 1;
    } else {
      high = midpoint - 1;
    }
  }

  if (best.length < MIN_SEARCH_CONTENT_CHARS) {
    return { fullSizeBytes };
  }

  return {
    content: best,
    fullSizeBytes,
    indexedSizeBytes: bestSize,
  };
};

const getMessageSaveDiagnostics = (parts: any[]) => {
  const partTypes: Record<string, number> = {};
  let largestPartType = "unknown";
  let largestPartSize = 0;
  let textChars = 0;
  let reasoningChars = 0;
  let toolPartCount = 0;
  let dataPartCount = 0;

  for (const part of parts) {
    const type = typeof part?.type === "string" ? part.type : "unknown";
    partTypes[type] = (partTypes[type] ?? 0) + 1;

    const partSize = getJsonSize(part);
    if (partSize > largestPartSize) {
      largestPartType = type;
      largestPartSize = partSize;
    }

    if (type === "text" && typeof part.text === "string") {
      textChars += part.text.length;
    }
    if (type === "reasoning" && typeof part.text === "string") {
      reasoningChars += part.text.length;
    }
    if (type.startsWith("tool-") || type === "dynamic-tool") toolPartCount++;
    if (type.startsWith("data-")) dataPartCount++;
  }

  return {
    part_count: parts.length,
    parts_json_chars: getJsonSize(parts),
    part_types: partTypes,
    largest_part_type: largestPartType,
    largest_part_json_chars: largestPartSize,
    text_chars: textChars,
    reasoning_chars: reasoningChars,
    tool_part_count: toolPartCount,
    data_part_count: dataPartCount,
  };
};

type MessageFileValidationReason =
  "file_missing" | "file_lookup_failed" | "file_not_owned";

// Keep the existing public error while distinguishing failed reads from absent rows.
class MessageFileValidationError extends Error {
  constructor(readonly reason: MessageFileValidationReason) {
    super(
      reason === "file_not_owned"
        ? "File does not belong to user"
        : "File not found",
    );
  }
}

type MissingFileScope = "partial" | "all";

// Only classifies unambiguous results: several distinct files, every read
// succeeded, and each surviving row belongs to the caller.
const getMissingFileScope = (
  fileIds: Id<"files">[],
  files: (Doc<"files"> | null)[],
  hasFailedReads: boolean,
  userId: string,
): MissingFileScope | undefined => {
  if (hasFailedReads || new Set(fileIds).size < 2) return undefined;
  const survivingFiles = files.filter((file) => file !== null);
  if (survivingFiles.some((file) => file.user_id !== userId)) return undefined;
  return survivingFiles.length > 0 ? "partial" : "all";
};

/**
 * Helper function to check if deleted messages invalidate the chat summary
 * Clears latest_summary_id if the summary's cutoff message was deleted
 */
const tryFallbackSummary = async (
  ctx: MutationCtx,
  summaryId: Id<"chat_summaries">,
  previousSummaries: {
    summary_text: string;
    summary_up_to_message_id: string;
    summary_up_to_message_creation_time?: number;
    retained_tail?: RetainedTailDoc;
  }[],
  earliestDeletedTime: number,
): Promise<boolean> => {
  // Batch-fetch all cutoff messages in one pass
  const cutoffMessages = await Promise.all(
    previousSummaries.map((s) =>
      ctx.db
        .query("messages")
        .withIndex("by_message_id", (q) =>
          q.eq("id", s.summary_up_to_message_id),
        )
        .first(),
    ),
  );

  // Find the first candidate whose cutoff message still exists and predates the deletion
  for (let i = 0; i < previousSummaries.length; i++) {
    const cutoffMsg = cutoffMessages[i];
    const retainedTailStartId =
      previousSummaries[i].retained_tail?.start_message_id;
    const retainedTailStartMsg =
      !retainedTailStartId ||
      retainedTailStartId === previousSummaries[i].summary_up_to_message_id
        ? cutoffMsg
        : await ctx.db
            .query("messages")
            .withIndex("by_message_id", (q) => q.eq("id", retainedTailStartId))
            .first();
    const retainedTailPredatesDeletion =
      !retainedTailStartId ||
      (retainedTailStartMsg !== null &&
        retainedTailStartMsg._creationTime < earliestDeletedTime);

    if (
      cutoffMsg &&
      retainedTailPredatesDeletion &&
      cutoffMsg._creationTime < earliestDeletedTime
    ) {
      await ctx.db.patch(summaryId, {
        summary_text: previousSummaries[i].summary_text,
        summary_up_to_message_id: previousSummaries[i].summary_up_to_message_id,
        summary_up_to_message_creation_time: cutoffMsg._creationTime,
        retained_tail: previousSummaries[i].retained_tail,
        previous_summaries: previousSummaries.slice(i + 1),
      });
      return true;
    }
  }
  return false;
};

const checkAndInvalidateSummary = async (
  ctx: MutationCtx,
  chatId: string,
  deletedMessages: { id: string; creationTime: number }[],
) => {
  if (deletedMessages.length === 0) return;

  try {
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", chatId))
      .first();

    if (!chat || !chat.latest_summary_id) return;

    const summary = await ctx.db.get(chat.latest_summary_id);
    if (!summary) return;

    const previousSummaries: {
      summary_text: string;
      summary_up_to_message_id: string;
      summary_up_to_message_creation_time?: number;
      retained_tail?: RetainedTailDoc;
    }[] = summary.previous_summaries ?? [];

    const earliestDeletedTime = Math.min(
      ...deletedMessages.map((m) => m.creationTime),
    );

    const cutoffMessage = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) =>
        q.eq("id", summary.summary_up_to_message_id),
      )
      .first();

    if (!cutoffMessage) {
      const found = await tryFallbackSummary(
        ctx,
        chat.latest_summary_id,
        previousSummaries,
        earliestDeletedTime,
      );
      if (found) return;

      await ctx.db.patch(chat._id, {
        latest_summary_id: undefined,
      });
      try {
        await ctx.db.delete(chat.latest_summary_id);
      } catch (error) {
        console.error("[Messages] Failed to delete orphaned summary:", error);
      }
      return;
    }

    const retainedTailStartMessageId = summary.retained_tail?.start_message_id;
    const retainedTailStartMessage =
      retainedTailStartMessageId &&
      retainedTailStartMessageId !== summary.summary_up_to_message_id
        ? await ctx.db
            .query("messages")
            .withIndex("by_message_id", (q) =>
              q.eq("id", retainedTailStartMessageId),
            )
            .first()
        : retainedTailStartMessageId === summary.summary_up_to_message_id
          ? cutoffMessage
          : null;

    if (retainedTailStartMessageId && !retainedTailStartMessage) {
      const found = await tryFallbackSummary(
        ctx,
        chat.latest_summary_id,
        previousSummaries,
        earliestDeletedTime,
      );
      if (found) return;

      await ctx.db.patch(chat._id, {
        latest_summary_id: undefined,
      });
      try {
        await ctx.db.delete(chat.latest_summary_id);
      } catch (error) {
        console.error("[Messages] Failed to delete stale summary:", error);
      }
      return;
    }

    const preservedBlockStart = summary.summary_text.indexOf(
      "<preserved_user_message>",
    );
    const preservedBlock =
      preservedBlockStart >= 0
        ? summary.summary_text.slice(preservedBlockStart)
        : "";
    const shouldInvalidate = deletedMessages.some(
      (msg) =>
        msg.creationTime <= cutoffMessage._creationTime ||
        (retainedTailStartMessageId != null &&
          msg.id === retainedTailStartMessageId) ||
        (preservedBlock.length > 0 &&
          preservedBlock.includes(`"messageId":${JSON.stringify(msg.id)}`)),
    );

    if (shouldInvalidate) {
      const found = await tryFallbackSummary(
        ctx,
        chat.latest_summary_id,
        previousSummaries,
        earliestDeletedTime,
      );
      if (found) return;

      await ctx.db.patch(chat._id, {
        latest_summary_id: undefined,
      });
      try {
        await ctx.db.delete(chat.latest_summary_id);
      } catch (error) {
        console.error("[Messages] Failed to delete stale summary:", error);
      }
    }
  } catch (error) {
    console.error("[Messages] Failed to check/invalidate summary:", error);
  }
};

const clearChatSummaries = async (ctx: any, chatId: string) => {
  const chat = await ctx.db
    .query("chats")
    .withIndex("by_chat_id", (q: any) => q.eq("id", chatId))
    .first();

  if (chat?.latest_summary_id) {
    await ctx.db.patch(chat._id, {
      latest_summary_id: undefined,
    });
  }

  const summaries = await ctx.db
    .query("chat_summaries")
    .withIndex("by_chat_id", (q: any) => q.eq("chat_id", chatId))
    .collect();

  for (const summary of summaries) {
    try {
      await ctx.db.delete(summary._id);
    } catch (error) {
      console.error(`Failed to delete summary ${summary._id}:`, error);
    }
  }
};

async function findOwnedChat(
  ctx: { db: GenericDatabaseReader<DataModel> },
  chatId: string,
  userId: string,
): Promise<Doc<"chats"> | null> {
  const chat = await ctx.db
    .query("chats")
    .withIndex("by_chat_id", (q) => q.eq("id", chatId))
    .first();

  if (!chat || chat.user_id !== userId) {
    return null;
  }

  return chat;
}

async function loadOwnedChat(
  ctx: { db: GenericDatabaseReader<DataModel> },
  chatId: string,
  userId: string,
): Promise<Doc<"chats">> {
  const chat = await ctx.db
    .query("chats")
    .withIndex("by_chat_id", (q) => q.eq("id", chatId))
    .first();

  if (!chat) {
    throw new ConvexError({
      code: "CHAT_NOT_FOUND",
      message: "This chat doesn't exist",
    });
  }

  if (chat.user_id !== userId) {
    throw new ConvexError({
      code: "CHAT_UNAUTHORIZED",
      message: "You don't have permission to access this chat",
    });
  }

  return chat;
}

async function ensureChatWritableForMessageInsert(
  ctx: MutationCtx,
  chatId: string,
  userId: string,
  role: "user" | "assistant" | "system",
): Promise<Doc<"chats">> {
  const chat = await loadOwnedChat(ctx, chatId, userId);

  if (chat.canceled_at !== undefined) {
    if (role === "user") {
      await ctx.db.patch(chat._id, {
        canceled_at: undefined,
      });
      return chat;
    }

    throw new ConvexError({
      code: "CHAT_CANCELED",
      message: "This chat is no longer accepting new messages",
    });
  }

  return chat;
}

/**
 * Save a single message to a chat
 */
export const saveMessage = mutation({
  args: {
    serviceKey: v.string(),
    id: v.string(),
    chatId: v.string(),
    userId: v.string(),
    role: v.union(
      v.literal("user"),
      v.literal("assistant"),
      v.literal("system"),
    ),
    parts: v.array(v.any()),
    fileIds: v.optional(v.array(v.id("files"))),
    previewFileIds: v.optional(v.array(v.string())),
    model: v.optional(v.string()),
    mode: v.optional(v.union(v.literal("agent"), v.literal("ask"))),
    generationStartedAt: v.optional(v.number()),
    generationTimeMs: v.optional(v.number()),
    finishReason: v.optional(v.string()),
    triggerRunId: v.optional(v.string()),
    expectedActiveTriggerRunId: v.optional(v.string()),
    clientSnapshot: v.optional(v.boolean()),
    /**
     * Ignored. Agent workers built before the egress review was retired still
     * send it; in-flight runs keep their worker, so their saves must validate.
     */
    terminalEvidenceState: v.optional(
      v.union(v.literal("complete"), v.literal("incomplete")),
    ),
    usage: v.optional(v.any()),
    updateOnly: v.optional(v.boolean()),
    isHidden: v.optional(v.boolean()),
  },
  returns: v.union(v.null(), v.literal("stale_run")),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    // Recovery may only write while this exact crashed run still owns the chat.
    // This check shares the message transaction, so a concurrent new run wins.
    if (args.expectedActiveTriggerRunId !== undefined) {
      if (
        args.triggerRunId !== args.expectedActiveTriggerRunId ||
        args.role !== "assistant"
      )
        throw new Error("Invalid Agent recovery correlation");
      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
        .first();
      if (
        !chat ||
        chat.user_id !== args.userId ||
        chat.active_trigger_run_id !== args.expectedActiveTriggerRunId ||
        chat.canceled_at !== undefined ||
        chat.deletion_started_at !== undefined ||
        (await isUserDeletionFenced(ctx.db, args.userId))
      )
        return "stale_run" as const;
    }
    let failureStage = "start";
    let missingFileScope: MissingFileScope | undefined;
    let messageOwnershipMismatch: "chat" | "user" | "chat_and_user" | undefined;
    let chatForInsert: Doc<"chats"> | null = null;

    try {
      const ensureOwnedFiles = async (
        fileIds: Id<"files">[] | undefined,
      ): Promise<Doc<"files">[]> => {
        if (!fileIds || fileIds.length === 0) return [];

        const failedReads = new Set<number>();
        const files = await Promise.all(
          fileIds.map((fileId, index) =>
            ctx.db.get(fileId).catch((error) => {
              failedReads.add(index);
              console.error(
                `Failed to read file ${fileId} while validating ownership:`,
                error,
              );
              return null;
            }),
          ),
        );

        for (let i = 0; i < fileIds.length; i++) {
          const file = files[i];
          if (!file) {
            if (
              args.role === "user" &&
              failureStage === "validate_new_message_file_ownership"
            ) {
              missingFileScope = getMissingFileScope(
                fileIds,
                files,
                failedReads.size > 0,
                args.userId,
              );
            }
            throw new MessageFileValidationError(
              failedReads.has(i) ? "file_lookup_failed" : "file_missing",
            );
          }
          if (file.user_id !== args.userId) {
            throw new MessageFileValidationError("file_not_owned");
          }
        }

        return files as Doc<"files">[];
      };
      const explicitFileIds = new Set(args.fileIds ?? []);
      const partOnlyFileIds = Array.from(
        new Set(
          extractFileIdsFromParts(args.parts).filter(
            (fileId) => !explicitFileIds.has(fileId),
          ),
        ),
      );
      if (partOnlyFileIds.length > 0) {
        failureStage = "verify_file_part_ownership";
        await ensureOwnedFiles(partOnlyFileIds);
      }
      // Older tool outputs can point to previews already removed by unattached
      // cleanup. Keep those messages saveable, but retain every surviving owned
      // preview with the same attachment lifecycle as ordinary message files.
      failureStage = "verify_preview_file_ownership";
      const previewFiles: Doc<"files">[] = [];
      for (const previewId of new Set([
        ...(args.previewFileIds ?? []),
        ...extractPreviewFileIdsFromParts(args.parts),
      ])) {
        const fileId = ctx.db.normalizeId("files", previewId);
        if (!fileId) continue;
        const file = await ctx.db.get(fileId);
        if (!file) continue;
        if (file.user_id !== args.userId) {
          throw new Error("File does not belong to user");
        }
        previewFiles.push(file);
      }
      const fileIdsForSave =
        previewFiles.length > 0
          ? Array.from(
              new Set([
                ...(args.fileIds ?? []),
                ...previewFiles.map((file) => file._id),
              ]),
            )
          : args.fileIds;
      const partsForSave =
        args.role === "assistant"
          ? await withoutWithdrawnSteers(ctx, {
              chatId: args.chatId,
              userId: args.userId,
              parts: args.parts,
            })
          : args.parts;

      failureStage = "find_existing_message";
      const existingMessage = await ctx.db
        .query("messages")
        .withIndex("by_message_id", (q) => q.eq("id", args.id))
        .first();

      if (existingMessage) {
        if (
          existingMessage.chat_id !== args.chatId ||
          existingMessage.user_id !== args.userId
        ) {
          // Server-only scope, never the existing owner's identifiers or response data.
          messageOwnershipMismatch =
            existingMessage.chat_id === args.chatId
              ? "user"
              : existingMessage.user_id === args.userId
                ? "chat"
                : "chat_and_user";
          failureStage = "verify_existing_message_ownership";
          throw new ConvexError({
            code: "MESSAGE_UNAUTHORIZED",
            message: "You don't have permission to update this message",
          });
        }

        // Build patch for fields that need updating
        const patch: Record<string, unknown> = {};

        // Repair an older preview that is already referenced but still marked
        // unattached. The mutation commits this together with message changes.
        for (const file of previewFiles) {
          if (
            existingMessage.file_ids?.includes(file._id) &&
            !file.is_attached
          ) {
            failureStage = "patch_existing_message_file_attachment";
            await ctx.db.patch(file._id, { is_attached: true });
          }
        }

        // Add new fileIds if provided
        if (fileIdsForSave && fileIdsForSave.length > 0) {
          const currentFileIds = existingMessage.file_ids || [];
          const newFileIds = fileIdsForSave.filter(
            (id) => !currentFileIds.includes(id),
          );

          if (newFileIds.length > 0) {
            failureStage = "validate_existing_message_file_ownership";
            const files = await ensureOwnedFiles(newFileIds);
            patch.file_ids = [...currentFileIds, ...newFileIds];

            // Batch-read files in parallel, then only patch those that still
            // need the attached flag set. Skipping no-op patches avoids
            // invalidating the `by_is_attached` index for already-attached
            // files that just got referenced from another message.
            for (const file of files) {
              if (!file.is_attached) {
                failureStage = "patch_existing_message_file_attachment";
                await ctx.db.patch(file._id, {
                  is_attached: true,
                });
              }
            }
            await recordMessageFileRefs(ctx, {
              userId: args.userId,
              chatId: args.chatId,
              messageId: args.id,
              fileIds: newFileIds,
            });
          }
        }

        // The retained server stream is authoritative over an earlier browser
        // snapshot of this same interrupted run. Never replace a final answer.
        const replacesPartialAnswer =
          existingMessage.role === "assistant" &&
          args.triggerRunId &&
          existingMessage.trigger_run_id === args.triggerRunId &&
          !args.clientSnapshot &&
          (!existingMessage.finish_reason ||
            existingMessage.finish_reason === "trigger_crashed_client_saved");
        if (replacesPartialAnswer) {
          const base = {
            ...existingMessage,
            ...patch,
            parts: partsForSave,
            content: undefined,
          };
          const baseDocumentSizeBytes = getMessageDocumentSize(base);
          if (baseDocumentSizeBytes > MESSAGE_DOCUMENT_TARGET_BYTES)
            throw new Error("Recovered Agent message is too large to save");
          patch.parts = partsForSave;
          patch.content = fitSearchContentToDocument(
            base,
            extractTextFromParts(partsForSave),
            baseDocumentSizeBytes,
          ).content;
        }

        // Update usage if provided and not already set (e.g., on abort)
        if (args.usage && !existingMessage.usage) {
          patch.usage = args.usage;
        } else if (args.usage?.abliterationRouting) {
          // A client stop-save may precede server completion. Only this
          // service-key mutation can add or replace routing provenance.
          patch.usage = {
            ...existingMessage.usage,
            abliterationRouting: args.usage.abliterationRouting,
          };
        }

        // Fill missing metrics. When the server replaces a partial answer,
        // its timing also supersedes the browser's estimate for that run.
        if (args.model && !existingMessage.model) {
          patch.model = args.model;
        }
        if (args.mode && !existingMessage.mode) {
          patch.mode = args.mode;
        }
        if (
          typeof args.generationStartedAt === "number" &&
          (replacesPartialAnswer ||
            typeof existingMessage.generation_started_at !== "number")
        ) {
          patch.generation_started_at = args.generationStartedAt;
        }
        if (
          typeof args.generationTimeMs === "number" &&
          (replacesPartialAnswer ||
            typeof existingMessage.generation_time_ms !== "number")
        ) {
          patch.generation_time_ms = args.generationTimeMs;
        }
        if (
          args.finishReason &&
          (!existingMessage.finish_reason ||
            (!args.clientSnapshot &&
              args.triggerRunId === existingMessage.trigger_run_id &&
              existingMessage.finish_reason === "trigger_crashed_client_saved"))
        ) {
          patch.finish_reason = args.finishReason;
        }
        if (
          args.triggerRunId &&
          existingMessage.trigger_run_id &&
          existingMessage.trigger_run_id !== args.triggerRunId
        ) {
          failureStage = "verify_existing_message_trigger_run";
          throw new ConvexError({
            code: "MESSAGE_TRIGGER_RUN_MISMATCH",
            message: "Message is already associated with another Agent run",
          });
        }
        if (args.triggerRunId && !existingMessage.trigger_run_id) {
          patch.trigger_run_id = args.triggerRunId;
        }
        if (args.isHidden !== undefined) {
          patch.is_hidden = args.isHidden;
        }

        // Apply patch if there are changes
        if (Object.keys(patch).length > 0) {
          if (existingMessage.role !== "assistant" && patch.parts) {
            await invalidateModelHistory(ctx, args.chatId);
          }
          patch.update_time = Date.now();
          failureStage = "patch_existing_message";
          await ctx.db.patch(existingMessage._id, patch);
          if (patch.parts && args.role === "assistant")
            await retireSavedSteers(ctx, {
              chatId: args.chatId,
              userId: args.userId,
              parts: patch.parts as unknown[],
            });
        }

        // A queued message is sent with its queue ID as the user message ID.
        // Its user message exists, so no tab or device may send it again.
        if (existingMessage.role === "user")
          await retireQueuedMessage(ctx, {
            id: args.id,
            chatId: args.chatId,
            userId: args.userId,
            text: extractTextFromParts(partsForSave),
          });
        return null;
      } else {
        // updateOnly: only patch existing messages, don't create new ones.
        // Safety net for aborted streams when Redis skipSave signal was missed.
        if (args.updateOnly) {
          return null;
        }

        failureStage = "verify_chat_writable_for_insert";
        chatForInsert = await ensureChatWritableForMessageInsert(
          ctx,
          args.chatId,
          args.userId,
          args.role,
        );
      }

      let newMessageFiles: Doc<"files">[] = [];
      if (fileIdsForSave && fileIdsForSave.length > 0) {
        failureStage = "validate_new_message_file_ownership";
        newMessageFiles = await ensureOwnedFiles(fileIdsForSave);
      }

      failureStage = "extract_content";
      const content = extractTextFromParts(partsForSave);

      const now = Date.now();
      const messageDocumentBase = {
        id: args.id,
        chat_id: args.chatId,
        user_id: args.userId,
        role: args.role,
        parts: partsForSave,
        file_ids: fileIdsForSave,
        update_time: now,
        model: args.model,
        mode: args.mode,
        generation_started_at: args.generationStartedAt,
        generation_time_ms: args.generationTimeMs,
        finish_reason: args.finishReason,
        trigger_run_id: args.triggerRunId,
        usage: args.usage,
        is_hidden: args.isHidden,
      };
      failureStage = "prepare_insert_message";
      const baseDocumentSizeBytes = getMessageDocumentSize(messageDocumentBase);
      if (baseDocumentSizeBytes > MESSAGE_DOCUMENT_TARGET_BYTES) {
        throw new ConvexError({
          code: "MESSAGE_TOO_LARGE",
          message: "Message is too large to save",
          failureStage: "prepare_insert_message",
          baseDocumentSizeBytes,
          maxDocumentSizeBytes: CONVEX_DOCUMENT_MAX_BYTES,
          targetDocumentSizeBytes: MESSAGE_DOCUMENT_TARGET_BYTES,
          operation: "messages.saveMessage",
          chatId: args.chatId,
          messageId: args.id,
          role: args.role,
          fileCount: args.fileIds?.length ?? 0,
          ...getMessageSaveDiagnostics(args.parts),
        });
      }

      const indexedContent =
        content.length > 0
          ? fitSearchContentToDocument(
              messageDocumentBase,
              content,
              baseDocumentSizeBytes,
            )
          : null;

      if (
        indexedContent &&
        indexedContent.content !== undefined &&
        indexedContent.content.length < content.length
      ) {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "message_search_content_truncated_for_storage",
            service: "convex",
            timestamp: new Date().toISOString(),
            db_operation: "messages.saveMessage",
            chat_id: args.chatId,
            user_id: args.userId,
            message_id: args.id,
            message_role: args.role,
            full_content_chars: content.length,
            indexed_content_chars: indexedContent.content.length,
            base_document_size_bytes: baseDocumentSizeBytes,
            full_document_size_bytes: indexedContent.fullSizeBytes,
            indexed_document_size_bytes: indexedContent.indexedSizeBytes,
          }),
        );
      } else if (indexedContent && indexedContent.content === undefined) {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "message_search_content_omitted_for_storage",
            service: "convex",
            timestamp: new Date().toISOString(),
            db_operation: "messages.saveMessage",
            chat_id: args.chatId,
            user_id: args.userId,
            message_id: args.id,
            message_role: args.role,
            full_content_chars: content.length,
            base_document_size_bytes: baseDocumentSizeBytes,
            full_document_size_bytes: indexedContent.fullSizeBytes,
          }),
        );
      }

      failureStage = "insert_message";
      await ctx.db.insert("messages", {
        ...messageDocumentBase,
        content: indexedContent?.content,
      });
      if (args.role === "assistant")
        await retireSavedSteers(ctx, {
          chatId: args.chatId,
          userId: args.userId,
          parts: partsForSave,
        });
      // Retired with the insert that saves its user message (see above).
      if (args.role === "user")
        await retireQueuedMessage(ctx, {
          id: args.id,
          chatId: args.chatId,
          userId: args.userId,
          text: content,
        });

      // Give an admitted legacy chat stable history ownership so its history
      // pages stop depending on chat status writes. Deleting chats are skipped;
      // their final batch removes the record together with the chat.
      if (
        args.role === "user" &&
        chatForInsert &&
        chatForInsert.deletion_started_at === undefined
      ) {
        failureStage = "ensure_chat_history_access";
        await ensureChatHistoryAccess(ctx, chatForInsert);
      }

      // Move the chat to the top of the sidebar as soon as the user submits a
      // visible message. Existing-message retries return above, so they do not
      // create artificial activity. Hidden user messages are automatic Agent
      // continuations rather than new user activity.
      if (args.role === "user" && args.isHidden !== true && chatForInsert) {
        failureStage = "update_chat_activity";
        await ctx.db.patch(chatForInsert._id, { update_time: now });
      }

      // Mark attached files as linked so purge won't remove them.
      // Batch-read in parallel, skip no-op patches when already attached.
      for (const file of newMessageFiles) {
        if (!file.is_attached) {
          failureStage = "patch_new_message_file_attachment";
          await ctx.db.patch(file._id, {
            is_attached: true,
          });
        }
      }
      if (fileIdsForSave && fileIdsForSave.length > 0) {
        await recordMessageFileRefs(ctx, {
          userId: args.userId,
          chatId: args.chatId,
          messageId: args.id,
          fileIds: fileIdsForSave,
        });
      }

      return null;
    } catch (error) {
      const causeData = getConvexErrorData(error);
      if (getConvexErrorCode(causeData) === "MESSAGE_TOO_LARGE") {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "convex_message_save_rejected_too_large",
            service: "convex",
            timestamp: new Date().toISOString(),
            db_operation: "messages.saveMessage",
            failure_stage: failureStage,
            chat_id: args.chatId,
            user_id: args.userId,
            message_id: args.id,
            message_role: args.role,
            mode: args.mode,
            update_only: args.updateOnly === true,
            hidden: args.isHidden === true,
            file_count: args.fileIds?.length ?? 0,
            convex_error_data: causeData,
            ...getMessageSaveDiagnostics(args.parts),
          }),
        );
        throw error;
      }

      if (
        failureStage === "verify_chat_writable_for_insert" &&
        args.role === "assistant" &&
        (getConvexErrorCode(causeData) === "CHAT_NOT_FOUND" ||
          getConvexErrorCode(causeData) === "CHAT_CANCELED")
      ) {
        const convexErrorCode = getConvexErrorCode(causeData);
        console.warn(
          JSON.stringify({
            level: "warn",
            event:
              convexErrorCode === "CHAT_CANCELED"
                ? "convex_message_save_skipped_chat_canceled"
                : "convex_message_save_skipped_chat_not_found",
            service: "convex",
            timestamp: new Date().toISOString(),
            db_operation: "messages.saveMessage",
            failure_stage: failureStage,
            chat_id: args.chatId,
            user_id: args.userId,
            message_id: args.id,
            message_role: args.role,
            mode: args.mode,
            model: args.model,
            finish_reason: args.finishReason,
            update_only: args.updateOnly === true,
            hidden: args.isHidden === true,
            file_count: args.fileIds?.length ?? 0,
            convex_error_code: convexErrorCode,
            ...getMessageSaveDiagnostics(args.parts),
          }),
        );
        return null;
      }

      const fileValidationReason =
        error instanceof MessageFileValidationError ? error.reason : undefined;
      console.error(
        JSON.stringify({
          level: "error",
          event: "convex_message_save_failed",
          ...(messageOwnershipMismatch && {
            message_ownership_mismatch: messageOwnershipMismatch,
            message_ownership_diagnostic_version: 1,
          }),
          ...(fileValidationReason && {
            file_validation_reason: fileValidationReason,
          }),
          // Keep the scope out of the public error below.
          ...(missingFileScope && {
            missing_file_scope_v1: missingFileScope,
          }),
          service: "convex",
          timestamp: new Date().toISOString(),
          db_operation: "messages.saveMessage",
          failure_stage: failureStage,
          chat_id: args.chatId,
          user_id: args.userId,
          message_id: args.id,
          message_role: args.role,
          mode: args.mode,
          model: args.model,
          finish_reason: args.finishReason,
          update_only: args.updateOnly === true,
          hidden: args.isHidden === true,
          file_count: args.fileIds?.length ?? 0,
          error_name: getErrorName(error),
          error_message: getErrorMessage(error),
          convex_error_data: causeData,
          ...getMessageSaveDiagnostics(args.parts),
        }),
      );
      throw new ConvexError({
        code: "MESSAGE_SAVE_FAILED",
        message: "Failed to save message",
        failureStage,
        ...(fileValidationReason && { fileValidationReason }),
        causeName: getErrorName(error),
        causeMessage: getErrorMessage(error),
        causeData,
        operation: "messages.saveMessage",
        chatId: args.chatId,
        messageId: args.id,
        role: args.role,
        mode: args.mode,
        finishReason: args.finishReason,
        updateOnly: args.updateOnly === true,
        hidden: args.isHidden === true,
        fileCount: args.fileIds?.length ?? 0,
        ...getMessageSaveDiagnostics(args.parts),
      });
    }
  },
});

/** Check retry admission independently of the client's loaded history pages. */
export const isUserMessagePersisted = query({
  args: { chatId: v.string(), messageId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) throw new Error("Unauthorized: User not authenticated");
    await assertUserCanAccessChatHistory(ctx, user.subject);

    const message = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("id", args.messageId))
      .first();
    // A rejected first admission may not have created the chat yet.
    if (!message) return false;
    if (message.user_id !== user.subject || message.chat_id !== args.chatId) {
      throw new Error("Unauthorized: Message does not belong to this chat");
    }
    await loadOwnedChat(ctx, args.chatId, user.subject);
    return message.role === "user";
  },
});

/**
 * Get messages for a chat with pagination
 */
export const getMessagesByChatId = query({
  args: {
    chatId: v.string(),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(
      v.object({
        id: v.string(),
        chat_id: v.string(),
        role: v.union(
          v.literal("user"),
          v.literal("assistant"),
          v.literal("system"),
        ),
        parts: v.array(v.any()),
        created_at: v.number(),
        source_message_id: v.optional(v.string()),
        feedback: v.union(
          v.object({
            feedbackType: v.union(v.literal("positive"), v.literal("negative")),
          }),
          v.null(),
        ),
        goal: v.optional(
          v.object({
            sent: v.optional(v.boolean()),
            achievedElapsedMs: v.optional(v.number()),
          }),
        ),
        generation_time_ms: v.optional(v.number()),
        generation_started_at: v.optional(v.number()),
        mode: v.optional(v.union(v.literal("agent"), v.literal("ask"))),
        user_stopped: v.optional(v.boolean()),
        trigger_run_id: v.optional(v.string()),
        local_continuation_run_id: v.optional(v.string()),
        fileDetails: v.optional(
          v.array(
            v.object({
              fileId: v.id("files"),
              name: v.string(),
              mediaType: v.optional(v.string()),
              url: v.optional(v.union(v.string(), v.null())),
              s3Key: v.optional(v.string()),
              sizeBytes: v.optional(v.number()),
            }),
          ),
        ),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.union(v.string(), v.null()),
    pageStatus: v.optional(v.union(v.string(), v.null())),
    splitCursor: v.optional(v.union(v.string(), v.null())),
  }),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user) {
      return {
        page: [],
        isDone: true,
        continueCursor: "",
      };
    }
    await assertUserCanAccessChatHistory(ctx, user.subject);

    try {
      await assertChatHistoryOwner(ctx, args.chatId, user.subject);

      const result = await ctx.db
        .query("messages")
        .withIndex("by_chat_id", (q) => q.eq("chat_id", args.chatId))
        .order("desc")
        .filter((q) => q.neq(q.field("is_hidden"), true))
        .paginate(historyPageLimits(args.paginationOpts));

      const visiblePage = result.page;

      // OPTIMIZATION: Batch fetch all files and URLs upfront to avoid N+1 queries

      // Step 1: Collect all unique file IDs from all messages
      const allFileIds = new Set<Id<"files">>();
      for (const message of visiblePage) {
        if (
          message.role !== "user" &&
          message.file_ids &&
          message.file_ids.length > 0
        ) {
          message.file_ids.forEach((id) => allFileIds.add(id));
        }
      }

      const allFeedbackIds = new Set<Id<"feedback">>();
      for (const message of visiblePage) {
        if (message.role === "assistant" && message.feedback_id) {
          allFeedbackIds.add(message.feedback_id);
        }
      }

      // Step 2: Batch fetch assistant-generated file metadata and feedback in
      // parallel. User attachment metadata already lives in the persisted
      // file part and the UI intentionally ignores message.fileDetails for
      // user messages, so reading those potentially large file rows is waste.
      const fileIdArray = Array.from(allFileIds);
      const feedbackIdArray = Array.from(allFeedbackIds);
      // Keep the relationship after the active run detaches. Only connection
      // stops need an indexed read, including those at a page boundary.
      const stoppedRunIds = new Set(
        visiblePage.flatMap((message) =>
          message.role === "assistant" &&
          message.finish_reason === LOCAL_CONNECTION_LOST_FINISH_REASON &&
          message.trigger_run_id
            ? [message.trigger_run_id]
            : [],
        ),
      );
      const [files, feedbackDocs, continuations] = await Promise.all([
        Promise.all(fileIdArray.map((fileId) => ctx.db.get(fileId))),
        Promise.all(
          feedbackIdArray.map((feedbackId) => ctx.db.get(feedbackId)),
        ),
        Promise.all(
          Array.from(stoppedRunIds, (id) =>
            ctx.db
              .query("agent_local_auto_continues")
              .withIndex("by_stopped_run_id", (q) => q.eq("stopped_run_id", id))
              .unique(),
          ),
        ),
      ]);
      const successorByRun = new Map<string, string>();
      for (const row of continuations) {
        // Cancellation can race a successful start. settleStart retains the
        // actual run ID even if the subsequent Stop never reached the worker.
        if (
          (row?.state === "started" || row?.state === "cancelled") &&
          row.user_id === user.subject &&
          row.chat_id === args.chatId &&
          row.continued_run_id
        ) {
          successorByRun.set(row.stopped_run_id, row.continued_run_id);
        }
      }

      // Step 3: Build file details lookup map for O(1) access
      // DON'T generate URLs here - they expire and get cached with the query!
      // Frontend will fetch URLs on-demand via actions (avoids stale cached URLs)
      // V8-SAFE: This query does NOT call generateS3DownloadUrl or any Node.js built-ins.
      // Only file metadata (fileId, name, mediaType, s3Key) is returned.
      const fileDetailsMap = new Map();
      files.forEach((file, index) => {
        if (file && file.user_id === user.subject) {
          fileDetailsMap.set(fileIdArray[index], {
            fileId: fileIdArray[index],
            name: file.name,
            mediaType: file.media_type,
            // url: removed - generate on-demand to avoid caching expired URLs
            s3Key: file.s3_key,
            sizeBytes: file.size,
          });
        }
      });
      const feedbackDetailsMap = new Map<
        Id<"feedback">,
        { feedbackType: "positive" | "negative" }
      >();
      feedbackDocs.forEach((feedbackDoc, index) => {
        if (feedbackDoc) {
          feedbackDetailsMap.set(feedbackIdArray[index], {
            feedbackType: feedbackDoc.feedback_type,
          });
        }
      });

      // Step 5: Build enhanced messages using the lookup map
      const enhancedMessages = [];
      for (const message of visiblePage) {
        const feedback = message.feedback_id
          ? (feedbackDetailsMap.get(message.feedback_id) ?? null)
          : null;

        // Get file details using O(1) lookup
        let fileDetails = undefined;
        if (
          message.role !== "user" &&
          message.file_ids &&
          message.file_ids.length > 0
        ) {
          fileDetails = message.file_ids
            .map((fileId) => fileDetailsMap.get(fileId))
            .filter((detail) => detail !== undefined);
        }

        const runId =
          message.role === "assistant" ? message.trigger_run_id : undefined;
        const successor =
          runId && message.finish_reason === LOCAL_CONNECTION_LOST_FINISH_REASON
            ? successorByRun.get(runId)
            : undefined;
        enhancedMessages.push({
          ...(runId && runId !== message.id ? { trigger_run_id: runId } : {}),
          ...(successor ? { local_continuation_run_id: successor } : {}),
          id: message.id,
          chat_id: message.chat_id,
          role: message.role,
          parts: stripProviderMetadataFromParts(message.parts),
          created_at: message._creationTime,
          source_message_id: message.source_message_id,
          feedback,
          mode: message.mode,
          generation_started_at: message.generation_started_at,
          goal: message.goal,
          generation_time_ms: message.generation_time_ms,
          ...(endedByUserStop(message) ? { user_stopped: true } : {}),
          fileDetails,
        });
      }

      return {
        ...result,
        page: enhancedMessages,
      };
    } catch (error) {
      // Handle chat access errors gracefully - return empty results without logging
      if (
        error instanceof ConvexError &&
        (error.data?.code === "CHAT_NOT_FOUND" ||
          error.data?.code === "CHAT_UNAUTHORIZED")
      ) {
        return {
          page: [],
          isDone: true,
          continueCursor: "",
        };
      }

      // Log unexpected errors only
      console.error("Failed to get messages:", error);

      // Re-throw other ConvexErrors for frontend handling
      if (error instanceof ConvexError) {
        throw error;
      }

      // For other errors, return empty page
      return {
        page: [],
        isDone: true,
        continueCursor: "",
      };
    }
  },
});

/**
 * Save a message from the client (with authentication)
 */
export const saveAssistantMessage = mutation({
  args: {
    id: v.string(),
    chatId: v.string(),
    role: v.union(
      v.literal("user"),
      v.literal("assistant"),
      v.literal("system"),
    ),
    parts: v.array(v.any()),
    model: v.optional(v.string()),
    mode: v.optional(v.union(v.literal("agent"), v.literal("ask"))),
    generationStartedAt: v.optional(v.number()),
    generationTimeMs: v.optional(v.number()),
    finishReason: v.optional(v.string()),
    usage: v.optional(v.any()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user) {
      throw new Error("Unauthorized: User not authenticated");
    }
    await assertUserCanAccessChatHistory(ctx, user.subject);

    try {
      // Deduplicate by message id to avoid duplicates when stop is clicked multiple times
      const existing = await ctx.db
        .query("messages")
        .withIndex("by_message_id", (q) => q.eq("id", args.id))
        .first();
      if (existing) {
        return null;
      }

      // Verify chat ownership in the same transaction without a nested runQuery
      await loadOwnedChat(ctx, args.chatId, user.subject);

      // Save parts as-is - fixing happens at read time in chat-processor.ts,
      // except a steer the client already withdrew back to its queue.
      const parts = await withoutWithdrawnSteers(ctx, {
        chatId: args.chatId,
        userId: user.subject,
        parts: args.parts,
      });
      const content = extractTextFromParts(parts);

      const messageDocumentBase = {
        id: args.id,
        chat_id: args.chatId,
        user_id: user.subject,
        role: args.role,
        parts,
        update_time: Date.now(),
        model: args.model,
        mode: args.mode,
        generation_started_at: args.generationStartedAt,
        generation_time_ms: args.generationTimeMs,
        finish_reason: args.finishReason,
        usage: stripClientAbliterationRouting(args.usage),
      };
      const baseDocumentSizeBytes = getMessageDocumentSize(messageDocumentBase);
      if (baseDocumentSizeBytes > MESSAGE_DOCUMENT_TARGET_BYTES) {
        throw new ConvexError({
          code: "MESSAGE_TOO_LARGE",
          message: "Message is too large to save",
          failureStage: "prepare_insert_message",
          operation: "messages.saveAssistantMessage",
          baseDocumentSizeBytes,
          maxDocumentSizeBytes: CONVEX_DOCUMENT_MAX_BYTES,
          targetDocumentSizeBytes: MESSAGE_DOCUMENT_TARGET_BYTES,
          partCount: args.parts.length,
          partDiagnostics: getClientPartSizeDiagnostics(args.parts),
        });
      }
      // Match backend saves: canonical parts remain intact while the duplicated
      // search text uses only the space left in the complete document.
      const indexedContent = content
        ? fitSearchContentToDocument(
            messageDocumentBase,
            content,
            baseDocumentSizeBytes,
          )
        : null;
      await ctx.db.insert("messages", {
        ...messageDocumentBase,
        content: indexedContent?.content,
      });
      if (args.role === "assistant")
        await retireSavedSteers(ctx, {
          chatId: args.chatId,
          userId: user.subject,
          parts,
        });

      return null;
    } catch (error) {
      console.error("Failed to save message from client:", error);
      throw error;
    }
  },
});

const regenerateTodosValidator = v.optional(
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
);

type RegenerateTodos = NonNullable<Infer<typeof regenerateTodosValidator>>;

// Matched by lib/db/actions.ts to refuse a raced regeneration.
const REGENERATE_CHAIN_MISMATCH_CODE = "REGENERATE_CHAIN_MISMATCH";
const MAX_EXPECTED_REGENERATE_IDS = 256;
const MAX_EXPECTED_REGENERATE_ID_LENGTH = 128;
// Service-path tail walk bound (assistant + hidden continuation records).
const MAX_REGENERATE_TAIL_RECORDS = 1024;

/**
 * Walk backwards from the newest message and collect the entire trailing
 * chain: assistant messages + hidden (auto-continue) user messages. Stop at
 * the first non-hidden user message so regenerate targets the original
 * request. Do not load the rest of a long conversation for its tail.
 */
type MessageReaderCtx = { db: GenericDatabaseReader<DataModel> };

function readTrailingResponseChain(
  ctx: MessageReaderCtx,
  chatId: string,
): Promise<Doc<"messages">[]>;
function readTrailingResponseChain(
  ctx: MessageReaderCtx,
  chatId: string,
  maxRecords: number,
): Promise<Doc<"messages">[] | "over_bound">;
async function readTrailingResponseChain(
  ctx: MessageReaderCtx,
  chatId: string,
  maxRecords = Number.POSITIVE_INFINITY,
): Promise<Doc<"messages">[] | "over_bound"> {
  const trailingMessages = ctx.db
    .query("messages")
    .withIndex("by_chat_id", (q) => q.eq("chat_id", chatId))
    .order("desc");
  const chain: Doc<"messages">[] = [];
  for await (const msg of trailingMessages) {
    if (msg.role === "assistant") {
      chain.push(msg);
    } else if (msg.role === "user" && msg.is_hidden) {
      chain.push(msg);
    } else {
      break;
    }
    if (chain.length > maxRecords) return "over_bound";
  }
  return chain;
}

/**
 * Delete files a message no longer uses once no other surviving message in the
 * same branch family still references them.
 */
async function deleteMessageFiles(
  ctx: MutationCtx,
  message: Doc<"messages">,
  fileIds: Id<"files">[] = message.file_ids ?? [],
  scanBudget?: LegacyFileRefScanBudget,
  options?: { deletingMessage?: boolean; reparentIncomplete?: boolean },
): Promise<void> {
  const unreferencedFileIds = await filterUnreferencedMessageFileIds(
    ctx,
    message,
    fileIds,
    scanBudget,
    options,
  );
  for (const fileId of unreferencedFileIds) {
    try {
      const file = await ctx.db.get(fileId);
      if (file) {
        await scheduleUntrackedFileObjectDeletion(ctx, file);
        await fileCountAggregate.deleteIfExists(ctx, file);
        await ctx.db.delete(file._id);
      }
    } catch (error) {
      console.error(`Failed to delete file ${fileId}:`, error);
    }
  }
}

async function reparentBeforeInlineMessageDelete(
  ctx: MutationCtx,
  msg: Doc<"messages">,
  scanBudget: LegacyFileRefScanBudget,
): Promise<boolean> {
  if (!msg.source_message_id) return false;
  const reparent = await reparentBranchedChildrenOnDelete(ctx, msg, scanBudget);
  if (reparent.hasMore) {
    await ctx.scheduler.runAfter(
      0,
      internal.chats.reparentDetachedBranchChildrenBatch,
      {
        userId: msg.user_id,
        oldParentMessageId: msg.id,
        newParentMessageId: msg.source_message_id,
      },
    );
    return true;
  }
  return false;
}

/**
 * Shared deletion for a verified trailing chain: model-history and summary
 * invalidation, then file, feedback and message cleanup.
 */
async function deleteTrailingResponseChain(
  ctx: MutationCtx,
  chatId: string,
  messagesToDelete: Doc<"messages">[],
  resetSummary: boolean | undefined,
  /** Files still referenced by a kept message; never deleted here. */
  protectedFileIds: ReadonlySet<string> = new Set(),
): Promise<void> {
  await invalidateModelHistory(ctx, chatId);
  if (resetSummary) {
    await clearChatSummaries(ctx, chatId);
  } else {
    // Check summary invalidation for all messages being deleted
    await checkAndInvalidateSummary(
      ctx,
      chatId,
      messagesToDelete.map((m) => ({
        id: m.id,
        creationTime: m._creationTime,
      })),
    );
  }

  // Delete files and messages
  const scanBudget = createLegacyFileRefScanBudget();
  for (const msg of messagesToDelete) {
    const reparentIncomplete = await reparentBeforeInlineMessageDelete(
      ctx,
      msg,
      scanBudget,
    );
    await deleteMessageFiles(
      ctx,
      msg,
      msg.file_ids?.filter((fileId) => !protectedFileIds.has(fileId)),
      scanBudget,
      reparentIncomplete ? { reparentIncomplete: true } : undefined,
    );
    if (msg.feedback_id) {
      try {
        await ctx.db.delete(msg.feedback_id);
      } catch (error) {
        console.error(`Failed to delete feedback ${msg.feedback_id}:`, error);
      }
    }
    await deleteLoadedDocument(ctx.db, "messages", msg);
  }
}

/** Update todos in the same transaction, only for the chat's owner. */
async function patchOwnedChatTodos(
  ctx: MutationCtx,
  chatId: string,
  userId: string,
  todos: RegenerateTodos,
): Promise<void> {
  const chat = await ctx.db
    .query("chats")
    .withIndex("by_chat_id", (q) => q.eq("id", chatId))
    .first();

  if (chat && chat.user_id === userId) {
    await ctx.db.patch(chat._id, {
      todos,
    });
  }
}

/**
 * Delete the last assistant message from a chat
 */
export const deleteLastAssistantMessage = mutation({
  args: {
    chatId: v.string(),
    resetSummary: v.optional(v.boolean()),
    todos: regenerateTodosValidator,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user) {
      throw new Error("Unauthorized: User not authenticated");
    }
    await assertUserCanAccessChatHistory(ctx, user.subject);

    try {
      // The legacy client path keeps its walk to the first visible user turn.
      const messagesToDelete = await readTrailingResponseChain(
        ctx,
        args.chatId,
      );

      if (messagesToDelete.length > 0) {
        const firstMsg = messagesToDelete[0];
        if (firstMsg.user_id && firstMsg.user_id !== user.subject) {
          throw new Error(
            "Unauthorized: User not allowed to delete this message",
          );
        } else {
          // Verify chat ownership in the same transaction without a nested runQuery
          await loadOwnedChat(ctx, args.chatId, user.subject);
        }

        await deleteTrailingResponseChain(
          ctx,
          args.chatId,
          messagesToDelete,
          args.resetSummary,
        );
      }

      if (args.todos !== undefined) {
        await patchOwnedChatTodos(ctx, args.chatId, user.subject, args.todos);
      }

      return null;
    } catch (error) {
      console.error("Failed to delete last assistant message:", error);
      throw error;
    }
  },
});

const regenerateChainMismatch = (message: string) =>
  new ConvexError({ code: REGENERATE_CHAIN_MISMATCH_CODE, message });

const isValidRegenerateId = (id: string) =>
  id.trim().length > 0 && id.length <= MAX_EXPECTED_REGENERATE_ID_LENGTH;

/** Bounded, unique, non-empty expected old assistant IDs. */
function expectedRegenerateIds(ids: string[]): Set<string> {
  const expected = new Set(ids);
  if (
    ids.length === 0 ||
    ids.length > MAX_EXPECTED_REGENERATE_IDS ||
    expected.size !== ids.length ||
    !ids.every(isValidRegenerateId)
  ) {
    throw regenerateChainMismatch("Invalid regeneration chain");
  }
  return expected;
}

/** Same ownership, deletion and history-access fences for both phases. */
async function assertRegenerateChainAccess(
  ctx: QueryCtx | MutationCtx,
  chatId: string,
  userId: string,
) {
  const chat = await loadOwnedChat(ctx, chatId, userId);
  if (
    chat.deletion_started_at !== undefined ||
    (await isUserDeletionFenced(ctx.db, userId))
  ) {
    throw new ConvexError({
      code: "CHAT_NOT_FOUND",
      message: "This chat doesn't exist",
    });
  }
  await assertUserCanAccessChatHistory(ctx, userId);
  return chat;
}

/**
 * The old chain is exactly the expected assistants, all owned by the user.
 * `supersededId` is the same request's own earlier attempt, which may
 * (but need not) also be present.
 */
function oldChainMatches(
  chain: Doc<"messages">[],
  expected: Set<string>,
  userId: string,
  supersededId?: string,
): boolean {
  const assistantIds = chain
    .filter((msg) => msg.role === "assistant" && msg.id !== supersededId)
    .map((msg) => msg.id);
  return (
    chain.every((msg) => msg.user_id === undefined || msg.user_id === userId) &&
    assistantIds.length === expected.size &&
    assistantIds.every((id) => expected.has(id))
  );
}

/**
 * Deferred free Ask regeneration, phase 1 (read-only). Before the provider
 * starts, confirm the trailing chain is exactly the one the client is
 * replacing. Nothing is deleted or changed here: the saved answer survives
 * every setup, provider, cancellation and persistence failure.
 */
export const validateRegenerateChainForBackend = query({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    userId: v.string(),
    expectedAssistantIds: v.array(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const expected = expectedRegenerateIds(args.expectedAssistantIds);
    await assertRegenerateChainAccess(ctx, args.chatId, args.userId);
    const chain = await readTrailingResponseChain(
      ctx,
      args.chatId,
      MAX_REGENERATE_TAIL_RECORDS,
    );
    if (chain === "over_bound") {
      throw regenerateChainMismatch(
        "This conversation's latest answer is too long to replace",
      );
    }
    if (!oldChainMatches(chain, expected, args.userId)) {
      throw regenerateChainMismatch(
        "This conversation changed before the answer was replaced",
      );
    }
    return null;
  },
});

/**
 * Deferred free Ask regeneration, phase 2 (commit). Runs only after the
 * replacement reply was durably saved. Requires that replacement to be the
 * newest saved assistant in this user's chat, followed by exactly the
 * expected old chain plus, optionally, `supersededAssistantId` (the same
 * request's own primary attempt, supplied only by the server after a
 * successful provider retry). Deletes only that chain and its hidden
 * continuations, never the replacement, its files, or newer/unrelated work.
 * Any mismatch preserves everything. Repeating a completed commit is a no-op.
 */
export const deleteRegenerateChainForBackend = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    userId: v.string(),
    expectedAssistantIds: v.array(v.string()),
    replacementAssistantId: v.string(),
    supersededAssistantId: v.optional(v.string()),
    resetSummary: v.optional(v.boolean()),
    todos: regenerateTodosValidator,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const expected = expectedRegenerateIds(args.expectedAssistantIds);
    if (
      !isValidRegenerateId(args.replacementAssistantId) ||
      expected.has(args.replacementAssistantId)
    ) {
      throw regenerateChainMismatch("Invalid replacement answer");
    }
    const superseded = args.supersededAssistantId;
    if (
      superseded !== undefined &&
      (!isValidRegenerateId(superseded) ||
        superseded === args.replacementAssistantId ||
        expected.has(superseded))
    ) {
      throw regenerateChainMismatch("Invalid superseded attempt");
    }
    await assertRegenerateChainAccess(ctx, args.chatId, args.userId);

    // One extra record for the replacement at the head of the chain.
    const chain = await readTrailingResponseChain(
      ctx,
      args.chatId,
      MAX_REGENERATE_TAIL_RECORDS + 1,
    );
    if (chain === "over_bound") {
      throw regenerateChainMismatch(
        "This conversation's latest answer is too long to replace",
      );
    }
    const [replacement, ...oldChain] = chain;
    if (
      !replacement ||
      replacement.role !== "assistant" ||
      replacement.id !== args.replacementAssistantId ||
      replacement.user_id !== args.userId
    ) {
      throw regenerateChainMismatch(
        "The replacement answer is not the latest saved answer",
      );
    }

    if (
      !oldChain.some((msg) => msg.role === "assistant" && msg.id !== superseded)
    ) {
      // Already committed: the old IDs must be gone everywhere, not merely
      // outside the trailing chain. A superseded attempt left behind without
      // its old chain is not a state this commit produces; preserve it.
      if (oldChain.some((msg) => msg.role === "assistant")) {
        throw regenerateChainMismatch(
          "This conversation changed before the answer was replaced",
        );
      }
      for (const id of expected) {
        const stillSaved = await ctx.db
          .query("messages")
          .withIndex("by_message_id", (q) => q.eq("id", id))
          .first();
        if (stillSaved) {
          throw regenerateChainMismatch(
            "This conversation changed before the answer was replaced",
          );
        }
      }
      return null;
    }
    if (!oldChainMatches(oldChain, expected, args.userId, superseded)) {
      throw regenerateChainMismatch(
        "This conversation changed before the answer was replaced",
      );
    }

    // Attempts in one request can share artifact files; the replacement's
    // files stay even when an old or superseded row also references them.
    await deleteTrailingResponseChain(
      ctx,
      args.chatId,
      oldChain,
      args.resetSummary,
      new Set<string>(replacement.file_ids ?? []),
    );
    if (args.todos !== undefined) {
      await patchOwnedChatTodos(ctx, args.chatId, args.userId, args.todos);
    }
    return null;
  },
});

/**
 * Get only the most recent assistant message for stream replay
 */
export const getLastAssistantMessage = query({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    userId: v.string(),
  },
  returns: v.union(
    v.object({
      id: v.string(),
      role: v.literal("assistant"),
      parts: v.array(v.any()),
      metadata: v.optional(
        v.object({
          generationStartedAt: v.optional(v.number()),
          goal: v.optional(
            v.object({
              sent: v.optional(v.boolean()),
              achievedElapsedMs: v.optional(v.number()),
            }),
          ),
          generationTimeMs: v.optional(v.number()),
          mode: v.optional(v.union(v.literal("agent"), v.literal("ask"))),
        }),
      ),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    try {
      const ownedChat = await findOwnedChat(ctx, args.chatId, args.userId);
      if (!ownedChat) return null;

      const message = await ctx.db
        .query("messages")
        .withIndex("by_chat_id", (q) => q.eq("chat_id", args.chatId))
        .order("desc")
        .first();

      if (!message || message.role !== "assistant") {
        return null;
      }

      return {
        id: message.id,
        role: message.role,
        parts: message.parts,
        metadata:
          message.goal ||
          message.mode ||
          typeof message.generation_started_at === "number" ||
          typeof message.generation_time_ms === "number"
            ? {
                ...(message.goal ? { goal: message.goal } : {}),
                ...(message.mode ? { mode: message.mode } : {}),
                ...(typeof message.generation_started_at === "number"
                  ? { generationStartedAt: message.generation_started_at }
                  : {}),
                ...(typeof message.generation_time_ms === "number"
                  ? { generationTimeMs: message.generation_time_ms }
                  : {}),
              }
            : undefined,
      };
    } catch (error) {
      console.error("Failed to get last assistant message:", error);
      return null;
    }
  },
});

/** A saved finish reason means the reply ended on its own, not by this Stop. */
const endedByUserStop = (message: {
  role: string;
  finish_reason?: string;
  user_stopped?: boolean;
}): boolean =>
  message.user_stopped === true &&
  (message.role !== "assistant" || !message.finish_reason);

const isBackendVisibleMessage = (message: {
  is_hidden?: boolean;
  is_browser_handoff?: boolean;
}): boolean =>
  message.is_hidden !== true || message.is_browser_handoff === true;

/**
 * Projected context query for POST /api/chat/next-actions.
 *
 * Replaces up to 5 separate backend queries (prediction preference, full chat
 * document, 6 full messages, full last-assistant message, and saved next
 * actions) with one projected read. Computes bounded prediction sources (<=12k
 * chars) inside Convex and skips reading older messages completely on
 * restoreOnly / saved-hit / expired / control-arm requests.
 */
export const getNextActionsContextForBackend = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    messageId: v.string(),
    restoreOnly: v.optional(v.boolean()),
    includeSaved: v.optional(v.boolean()),
    includeSources: v.optional(v.boolean()),
    minFinishedAt: v.optional(v.number()),
  },
  returns: v.object({
    preferenceEnabled: v.boolean(),
    chat: v.union(
      v.object({
        finish_reason: v.optional(v.string()),
        last_run_finished_at: v.optional(v.number()),
        active_stream_id: v.optional(v.string()),
        active_trigger_run_id: v.optional(v.string()),
        active_agent_approval_pending: v.optional(v.boolean()),
        has_active_agent_user_wait: v.boolean(),
        canceled_at: v.optional(v.number()),
        default_model_slug: v.optional(
          v.union(
            v.literal("ask"),
            v.literal("agent"),
            v.literal("agent-long"),
          ),
        ),
      }),
      v.null(),
    ),
    latestMessage: v.union(
      v.object({
        id: v.string(),
        role: v.union(
          v.literal("user"),
          v.literal("assistant"),
          v.literal("system"),
        ),
        goalAchieved: v.boolean(),
      }),
      v.null(),
    ),
    hasLatestSourceContext: v.boolean(),
    saved: v.union(nextActionsStateValidator, v.null()),
    sources: v.array(
      v.object({
        id: v.string(),
        role: v.union(v.literal("user"), v.literal("assistant")),
        text: v.string(),
        latestUserReplyStopped: v.optional(v.boolean()),
      }),
    ),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const preference = await ctx.db
      .query("user_customization")
      .withIndex("by_user_id", (q) => q.eq("user_id", args.userId))
      .first();
    if (preference?.predictions_enabled === false) {
      return {
        preferenceEnabled: false,
        chat: null,
        latestMessage: null,
        hasLatestSourceContext: false,
        saved: null,
        sources: [],
      };
    }

    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    if (
      !chat ||
      chat.user_id !== args.userId ||
      chat.deletion_started_at !== undefined
    ) {
      return {
        preferenceEnabled: true,
        chat: null,
        latestMessage: null,
        hasLatestSourceContext: false,
        saved: null,
        sources: [],
      };
    }

    const chatSummary = {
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
      ...(chat.active_agent_approval_pending !== undefined
        ? { active_agent_approval_pending: chat.active_agent_approval_pending }
        : {}),
      has_active_agent_user_wait: chat.active_agent_user_wait !== undefined,
      ...(chat.canceled_at !== undefined
        ? { canceled_at: chat.canceled_at }
        : {}),
      ...(chat.default_model_slug !== undefined
        ? { default_model_slug: chat.default_model_slug }
        : {}),
    };

    const completed =
      chat.finish_reason === "stop" &&
      !chat.active_stream_id &&
      !chat.active_trigger_run_id &&
      !chat.active_agent_approval_pending &&
      !chat.active_agent_user_wait &&
      !chat.canceled_at;
    if (!completed) {
      return {
        preferenceEnabled: true,
        chat: chatSummary,
        latestMessage: null,
        hasLatestSourceContext: false,
        saved: null,
        sources: [],
      };
    }

    const newestRaw = await ctx.db
      .query("messages")
      .withIndex("by_chat_id", (q) => q.eq("chat_id", args.chatId))
      .order("desc")
      .take(1);
    const unfilteredLatest = newestRaw[0] ?? null;
    // Convex charges again for a document the query already read, and the newest
    // answer can be large, so start after it.
    const withFiveOlder = async (newest: Doc<"messages">) => [
      newest,
      ...(await ctx.db
        .query("messages")
        .withIndex("by_chat_id", (q) =>
          q
            .eq("chat_id", args.chatId)
            .lt("_creationTime", newest._creationTime),
        )
        .order("desc")
        .take(5)),
    ];
    let recentSixRaw: Doc<"messages">[] | null = null;
    let visibleLatest: Doc<"messages"> | null =
      unfilteredLatest && isBackendVisibleMessage(unfilteredLatest)
        ? unfilteredLatest
        : null;
    if (unfilteredLatest && !visibleLatest) {
      recentSixRaw = await withFiveOlder(unfilteredLatest);
      visibleLatest = recentSixRaw.find(isBackendVisibleMessage) ?? null;
    }

    const goalAchieved =
      unfilteredLatest?.id === args.messageId &&
      unfilteredLatest.role === "assistant" &&
      typeof unfilteredLatest.goal?.achievedElapsedMs === "number";

    if (!visibleLatest) {
      return {
        preferenceEnabled: true,
        chat: chatSummary,
        latestMessage: null,
        hasLatestSourceContext: false,
        saved: null,
        sources: [],
      };
    }

    const latestMessage = {
      id: visibleLatest.id,
      role: visibleLatest.role,
      goalAchieved,
    };

    if (
      visibleLatest.id !== args.messageId ||
      visibleLatest.role !== "assistant" ||
      goalAchieved
    ) {
      return {
        preferenceEnabled: true,
        chat: chatSummary,
        latestMessage,
        hasLatestSourceContext: false,
        saved: null,
        sources: [],
      };
    }

    const latestOnlySources = buildPredictionSources([
      {
        id: visibleLatest.id,
        role: visibleLatest.role,
        parts: visibleLatest.parts,
      },
    ]);
    const hasLatestSourceContext = latestOnlySources.some(
      (source) => source.id === args.messageId && source.text.trim().length > 0,
    );
    if (!hasLatestSourceContext) {
      return {
        preferenceEnabled: true,
        chat: chatSummary,
        latestMessage,
        hasLatestSourceContext: false,
        saved: null,
        sources: [],
      };
    }

    let saved: Infer<typeof nextActionsStateValidator> | null = null;
    if (
      args.includeSaved &&
      chat.last_run_finished_at !== undefined &&
      unfilteredLatest?.user_id === args.userId &&
      unfilteredLatest.id === args.messageId &&
      unfilteredLatest.role === "assistant" &&
      chat.next_actions?.messageId === args.messageId
    ) {
      const blocked =
        (await isUserBlockedFromChatHistory(ctx, args.userId)) ||
        (await isUserDeletionFenced(ctx.db, args.userId));
      if (!blocked) {
        const candidate = chat.next_actions;
        const mode = chat.default_model_slug === "ask" ? "ask" : "agent";
        if (candidate.consumed) {
          saved = candidate;
        } else if (
          candidate.finishedAt === chat.last_run_finished_at &&
          (!candidate.batch || candidate.batch.mode === mode)
        ) {
          saved = candidate;
        }
      }
    }

    const isExpired =
      !chat.last_run_finished_at ||
      (args.minFinishedAt !== undefined &&
        chat.last_run_finished_at < args.minFinishedAt);

    if (
      args.restoreOnly ||
      saved !== null ||
      args.includeSources === false ||
      isExpired
    ) {
      return {
        preferenceEnabled: true,
        chat: chatSummary,
        latestMessage,
        hasLatestSourceContext: true,
        saved,
        sources: [],
      };
    }

    const recentRaw = recentSixRaw ?? (await withFiveOlder(visibleLatest));
    const visibleRecent = recentRaw.filter(isBackendVisibleMessage);
    const sources = buildPredictionSources(
      visibleRecent.map((message) => ({
        id: message.id,
        role: message.role,
        parts: message.parts,
      })),
    );

    return {
      preferenceEnabled: true,
      chat: chatSummary,
      latestMessage,
      hasLatestSourceContext: sources.some(
        (source) =>
          source.id === args.messageId && source.text.trim().length > 0,
      ),
      saved: null,
      sources,
    };
  },
});

/**
 * Lightweight finalize check for POST /api/chat/next-actions.
 *
 * Replaces the post-generation re-reads of full `getChatById`,
 * `getMessagesPageForBackend({ numItems: 1 })`, and `getLastAssistantMessage`
 * with a ~100-byte boolean/ID status response.
 */
export const isLatestAssistantGoalAchievedForBackend = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    messageId: v.string(),
    expectedLastRunFinishedAt: v.number(),
  },
  returns: v.object({
    chatMatches: v.boolean(),
    latestMessageId: v.union(v.string(), v.null()),
    latestMessageRole: v.union(
      v.literal("user"),
      v.literal("assistant"),
      v.literal("system"),
      v.null(),
    ),
    goalAchieved: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
      .first();
    const chatMatches =
      !!chat &&
      chat.user_id === args.userId &&
      chat.deletion_started_at === undefined &&
      chat.canceled_at === undefined &&
      !chat.active_stream_id &&
      !chat.active_trigger_run_id &&
      chat.finish_reason === "stop" &&
      chat.last_run_finished_at === args.expectedLastRunFinishedAt;
    if (!chatMatches) {
      return {
        chatMatches: false,
        latestMessageId: null,
        latestMessageRole: null,
        goalAchieved: false,
      };
    }

    const latestRaw = await ctx.db
      .query("messages")
      .withIndex("by_chat_id", (q) => q.eq("chat_id", args.chatId))
      .order("desc")
      .first();
    const latestVisible =
      latestRaw && isBackendVisibleMessage(latestRaw) ? latestRaw : null;
    const goalAchieved =
      latestRaw?.id === args.messageId &&
      latestRaw.role === "assistant" &&
      typeof latestRaw.goal?.achievedElapsedMs === "number";

    return {
      chatMatches: true,
      latestMessageId: latestVisible?.id ?? null,
      latestMessageRole: latestVisible?.role ?? null,
      goalAchieved,
    };
  },
});

/**
 * Get a page of messages for backend processing (adaptive backfill)
 */
export const getMessagesPageForBackend = query({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    userId: v.string(),
    paginationOpts: paginationOptsValidator,
    stopAtMessageId: v.optional(v.string()),
  },
  returns: v.object({
    page: v.array(
      v.object({
        id: v.string(),
        role: v.union(
          v.literal("user"),
          v.literal("assistant"),
          v.literal("system"),
        ),
        parts: v.array(v.any()),
        user_stopped: v.optional(v.boolean()),
      }),
    ),
    abliterationHistory: v.array(
      v.object({
        id: v.string(),
        completed: v.boolean(),
        independent: v.boolean(),
      }),
    ),
    fileTokens: v.array(
      v.object({
        fileId: v.id("files"),
        tokenSize: v.number(),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);

    // Keep ownership and history in one query snapshot, without scheduling a
    // nested query for every history page during periods of high concurrency.
    await loadOwnedChat(ctx, args.chatId, args.userId);

    // Optional summary/retained-tail cutoff: if the anchor message still exists
    // in this chat, bound the indexed scan to `_creationTime >= anchor` so
    // pre-compaction messages are neither read nor transferred. If the anchor
    // was deleted (e.g., regenerate/branch), fall back cleanly to full backfill.
    let minCreationTime: number | undefined;
    if (args.stopAtMessageId) {
      const stopMessage = await ctx.db
        .query("messages")
        .withIndex("by_message_id", (q) => q.eq("id", args.stopAtMessageId!))
        .first();
      if (
        stopMessage &&
        stopMessage.chat_id === args.chatId &&
        isBackendVisibleMessage(stopMessage)
      ) {
        minCreationTime = stopMessage._creationTime;
      }
    }

    const result = await ctx.db
      .query("messages")
      .withIndex("by_chat_id", (q) =>
        minCreationTime !== undefined
          ? q.eq("chat_id", args.chatId).gte("_creationTime", minCreationTime)
          : q.eq("chat_id", args.chatId),
      )
      .order("desc")
      // Only model history can include private browser takeover notes.
      .filter((q) =>
        q.or(
          q.neq(q.field("is_hidden"), true),
          q.eq(q.field("is_browser_handoff"), true),
        ),
      )
      .paginate(historyPageLimits(args.paginationOpts));

    const allVisiblePage = result.page;
    let visiblePage = allVisiblePage;
    let stoppedAtCutoff = false;
    if (args.stopAtMessageId) {
      const stopIndex = allVisiblePage.findIndex(
        (message) => message.id === args.stopAtMessageId,
      );
      if (stopIndex >= 0) {
        visiblePage = allVisiblePage.slice(0, stopIndex + 1);
        stoppedAtCutoff = true;
      }
    }

    const fileIds = new Set<Id<"files">>();
    for (const message of visiblePage) {
      extractFileIdsFromParts(message.parts).forEach((fileId) =>
        fileIds.add(fileId),
      );
    }
    const { ownedFileIds, fileTokens } = await getOwnedFileInfo(
      ctx,
      Array.from(fileIds),
      args.userId,
    );

    return {
      page: visiblePage.map((message) => ({
        id: message.id,
        role: message.role,
        parts: stripBackendUiOnlyParts(
          message.role,
          stripUnownedFileParts(message.parts, ownedFileIds),
        ),
        ...(endedByUserStop(message) ? { user_stopped: true } : {}),
      })),
      abliterationHistory: allVisiblePage
        .filter((message) => message.role === "assistant")
        .map(getAbliterationHistoryEntry),
      fileTokens,
      isDone: result.isDone || stoppedAtCutoff,
      continueCursor: stoppedAtCutoff ? null : result.continueCursor,
    };
  },
});

/**
 * Search messages by content and chat titles with full text search
 */
export const searchMessages = query({
  args: {
    searchQuery: v.string(),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(
      v.object({
        id: v.string(),
        chat_id: v.string(),
        content: v.string(),
        created_at: v.number(),
        updated_at: v.optional(v.number()),
        chat_title: v.optional(v.string()),
        match_type: v.union(
          v.literal("message"),
          v.literal("title"),
          v.literal("both"),
        ),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user) {
      throw new Error("Unauthorized: User not authenticated");
    }
    await assertUserCanAccessChatHistory(ctx, user.subject);

    const searchQuery = args.searchQuery
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, MAX_MESSAGE_SEARCH_QUERY_LENGTH);

    if (!searchQuery || searchQuery.length < MIN_MESSAGE_SEARCH_QUERY_LENGTH) {
      return {
        page: [],
        isDone: true,
        continueCursor: "",
      };
    }

    try {
      // Cap raw result sets to keep bandwidth predictable. Search relevance
      // ordering means the top results per index cover the visible pages while
      // avoiding broad-query Convex search timeouts.
      const SEARCH_RESULT_CAP = 75;
      const SEARCH_CHAT_METADATA_CAP = 50;

      const searchStartedAt = Date.now();
      const [messageSearch, chatSearch] = await Promise.allSettled([
        ctx.db
          .query("messages")
          .withSearchIndex("search_content", (q) =>
            q.search("content", searchQuery).eq("user_id", user.subject),
          )
          .take(SEARCH_RESULT_CAP),
        ctx.db
          .query("chats")
          .withSearchIndex("search_title", (q) =>
            q.search("title", searchQuery).eq("user_id", user.subject),
          )
          .take(SEARCH_RESULT_CAP),
      ]);

      const failedIndexes: Array<{ index: string; error: string }> = [];
      if (messageSearch.status === "rejected") {
        failedIndexes.push({
          index: "messages.search_content",
          error: getErrorMessage(messageSearch.reason),
        });
      }
      if (chatSearch.status === "rejected") {
        failedIndexes.push({
          index: "chats.search_title",
          error: getErrorMessage(chatSearch.reason),
        });
      }

      if (failedIndexes.length > 0) {
        convexLogger.warn("message_search_index_failed", {
          user_id: user.subject,
          query_length: searchQuery.length,
          failed_indexes: failedIndexes,
          duration_ms: Date.now() - searchStartedAt,
        });
      }

      const messageResults =
        messageSearch.status === "fulfilled" ? messageSearch.value : [];
      const chatResults =
        chatSearch.status === "fulfilled" ? chatSearch.value : [];

      // Filter out hidden messages from search results
      const visibleMessageResults = messageResults.filter(
        (msg) => msg.is_hidden !== true,
      );

      if (visibleMessageResults.length === 0 && chatResults.length === 0) {
        // An empty page tells the user that nothing matches, which is unknown
        // when an index could not be searched.
        if (failedIndexes.length > 0) {
          throw new Error("Message search did not complete");
        }
        return {
          page: [],
          isDone: true,
          continueCursor: "",
        };
      }

      // Create a map to track which chats have message matches
      const messageChatIds = new Set(
        visibleMessageResults.map((msg) => msg.chat_id),
      );

      // Resolve chat metadata for every unique chat referenced by a message
      // match in a single batch, replacing N+1 per-message lookups.
      const chatById = new Map<string, { title: string; update_time: number }>(
        chatResults.map((c) => [
          c.id,
          { title: c.title, update_time: c.update_time },
        ]),
      );
      const missingChatIds = [...messageChatIds].filter(
        (id) => !chatById.has(id),
      );
      if (missingChatIds.length > 0) {
        if (missingChatIds.length > SEARCH_CHAT_METADATA_CAP) {
          convexLogger.warn("message_search_metadata_cap_reached", {
            user_id: user.subject,
            query_length: searchQuery.length,
            missing_chat_count: missingChatIds.length,
            metadata_cap: SEARCH_CHAT_METADATA_CAP,
          });
        }

        const fetched = await Promise.allSettled(
          missingChatIds.slice(0, SEARCH_CHAT_METADATA_CAP).map((id) =>
            ctx.db
              .query("chats")
              .withIndex("by_chat_id", (q) => q.eq("id", id))
              .first(),
          ),
        );
        const metadataFailures = fetched.filter(
          (result) => result.status === "rejected",
        );
        if (metadataFailures.length > 0) {
          convexLogger.warn("message_search_metadata_fetch_failed", {
            user_id: user.subject,
            query_length: searchQuery.length,
            failed_count: metadataFailures.length,
            requested_count: fetched.length,
          });
        }

        for (const result of fetched) {
          if (result.status === "fulfilled" && result.value) {
            chatById.set(result.value.id, {
              title: result.value.title,
              update_time: result.value.update_time,
            });
          }
        }
      }

      // Combine and deduplicate results
      const combinedResults: Array<{
        id: string;
        chat_id: string;
        content: string;
        created_at: number;
        updated_at: number;
        chat_title: string;
        match_type: "message" | "title" | "both";
        relevance_score: number;
      }> = [];

      // Add message results
      for (const msg of visibleMessageResults) {
        const chat = chatById.get(msg.chat_id);

        combinedResults.push({
          id: msg.id,
          chat_id: msg.chat_id,
          content: msg.content || "",
          created_at: msg._creationTime,
          updated_at: chat?.update_time || msg.update_time,
          chat_title: chat?.title || "",
          match_type: "message",
          relevance_score: 2, // Message content matches get high score
        });
      }

      // Someone who types a task's name wants that task before messages that
      // only mention it, so a title holding the whole query ranks first.
      const TITLE_HAS_QUERY_SCORE = 4;
      const titleHasQuery = (title: string) =>
        includesIgnoringCase(title.replace(/\s+/g, " "), searchQuery);

      // Add chat title results (only if not already added via message).
      // We skip the "recent message preview" lookup to avoid an N+1 per
      // title-only match — clients render the chat title itself in that row.
      for (const chat of chatResults) {
        const hasMessageMatch = messageChatIds.has(chat.id);

        if (hasMessageMatch) {
          // Update existing result to "both"
          const existingResult = combinedResults.find(
            (r) => r.chat_id === chat.id,
          );
          if (existingResult) {
            existingResult.match_type = "both";
            existingResult.relevance_score = titleHasQuery(chat.title)
              ? TITLE_HAS_QUERY_SCORE
              : 3; // Both matches rank above a message match alone
            existingResult.updated_at = chat.update_time; // Use chat's update time
          }
        } else {
          combinedResults.push({
            id: `title-${chat.id}`,
            chat_id: chat.id,
            content: "",
            created_at: chat._creationTime,
            updated_at: chat.update_time,
            chat_title: chat.title,
            match_type: "title",
            // A title sharing only some of the words ranks last
            relevance_score: titleHasQuery(chat.title)
              ? TITLE_HAS_QUERY_SCORE
              : 1,
          });
        }
      }

      // Sort by relevance score (highest first), then by recency
      combinedResults.sort((a, b) => {
        if (a.relevance_score !== b.relevance_score) {
          return b.relevance_score - a.relevance_score;
        }
        return b.updated_at - a.updated_at;
      });

      // Apply pagination manually
      const parsedOffset = args.paginationOpts.cursor
        ? parseInt(args.paginationOpts.cursor, 10) || 0
        : 0;
      const startIndex = parsedOffset;
      const numItems = args.paginationOpts.numItems;
      const paginatedResults = combinedResults.slice(
        startIndex,
        startIndex + numItems,
      );

      const hasMoreItems = startIndex + numItems < combinedResults.length;
      const nextOffset = hasMoreItems ? startIndex + numItems : 0;

      return {
        page: paginatedResults.map((result) => ({
          id: result.id,
          chat_id: result.chat_id,
          content: result.content
            ? buildMessageSearchSnippet(result.content, searchQuery)
            : "",
          created_at: result.created_at,
          updated_at: result.updated_at,
          chat_title: result.chat_title,
          match_type: result.match_type,
        })),
        isDone: startIndex + numItems >= combinedResults.length,
        continueCursor: hasMoreItems ? nextOffset.toString() : "",
      };
    } catch (error) {
      convexLogger.error("message_search_failed", {
        user_id: user.subject,
        query_length: searchQuery.length,
        requested_page_size: args.paginationOpts.numItems,
        has_cursor: Boolean(args.paginationOpts.cursor),
        error:
          error instanceof Error
            ? { name: error.name, message: error.message }
            : String(error),
      });
      throw error;
    }
  },
});

/**
 * Branch chat from a specific message - creates a new chat with messages up to and including the specified message
 */
export const branchChat = mutation({
  args: {
    messageId: v.string(),
  },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user) {
      throw new Error("Unauthorized: User not authenticated");
    }
    await assertUserCanAccessChatHistory(ctx, user.subject);

    try {
      const message = await ctx.db
        .query("messages")
        .withIndex("by_message_id", (q) => q.eq("id", args.messageId))
        .first();

      if (!message) {
        convexLogger.warn("branch_chat_message_missing", {
          user_id: user.subject,
          message_id: args.messageId,
        });
        return null;
      }

      if (message.user_id !== user.subject) {
        convexLogger.warn("branch_chat_message_access_denied", {
          user_id: user.subject,
          message_id: args.messageId,
        });
        return null;
      }

      const originalChat = await findOwnedChat(
        ctx,
        message.chat_id,
        user.subject,
      );

      if (!originalChat) {
        convexLogger.warn("branch_chat_chat_missing_or_denied", {
          user_id: user.subject,
          message_id: args.messageId,
          chat_id: message.chat_id,
        });
        return null;
      }

      // Branching is one atomic transaction. Bound the entire history read,
      // leaving room for ownership reads, pagination lookahead and the summary.
      // Never continue pages here: that would restore the transaction-wide
      // byte overflow, and copying only the first page would lose history.
      const branchPage = await ctx.db
        .query("messages")
        .withIndex("by_chat_id", (q) =>
          q
            .eq("chat_id", message.chat_id)
            .lte("_creationTime", message._creationTime),
        )
        .order("asc")
        .paginate({
          cursor: null,
          numItems: 1000,
          maximumRowsRead: 1001,
          maximumBytesRead: MESSAGE_PAGE_MAX_BYTES,
        });

      const messagesToCopy = branchPage.page;
      const historyBytes = messagesToCopy.reduce(
        (bytes, msg) => bytes + getMessageDocumentSize(msg),
        0,
      );
      if (
        !branchPage.isDone ||
        branchPage.pageStatus === "SplitRequired" ||
        historyBytes > MESSAGE_PAGE_MAX_BYTES
      ) {
        convexLogger.warn("branch_chat_history_limit", {
          reason: "atomic_history_budget",
          message_count: messagesToCopy.length,
          history_bytes: historyBytes,
          max_history_bytes: MESSAGE_PAGE_MAX_BYTES,
        });
        throw new ConvexError({
          code: "BRANCH_HISTORY_TOO_LARGE",
          message:
            "This task is too large to branch at this message. Try branching from an earlier message. Your original task is unchanged.",
        });
      }

      // Create new chat with same title as original
      const newChatId = crypto.randomUUID();

      const newChatDocId = await ctx.db.insert("chats", {
        id: newChatId,
        title: originalChat.title,
        user_id: user.subject,
        branched_from_chat_id: message.chat_id,
        project_id: originalChat.project_id,
        update_time: Date.now(),
      });

      await createChatHistoryAccess(ctx, newChatId, user.subject);

      // Copy messages to new chat, tracking old→new ID mapping for summary remapping
      const messageIdMap = new Map<string, string>();
      for (const msg of messagesToCopy) {
        const newMessageId = crypto.randomUUID();
        messageIdMap.set(msg.id, newMessageId);
        await ctx.db.insert("messages", {
          id: newMessageId,
          chat_id: newChatId,
          user_id: user.subject,
          role: msg.role,
          parts: msg.parts,
          content: msg.content,
          file_ids: msg.file_ids,
          source_message_id: msg.source_message_id ?? msg.id,
          is_hidden: msg.is_hidden,
          is_browser_handoff: msg.is_browser_handoff,
          update_time: Date.now(),
          model: msg.model,
          mode: msg.mode,
          generation_started_at: msg.generation_started_at,
          generation_time_ms: msg.generation_time_ms,
          finish_reason: msg.finish_reason,
          user_stopped: msg.user_stopped,
          trigger_run_id: msg.trigger_run_id,
          usage: msg.usage,
        });
        if (msg.file_ids?.length) {
          await recordMessageFileRefs(ctx, {
            userId: user.subject,
            chatId: newChatId,
            messageId: newMessageId,
            fileIds: msg.file_ids,
          });
        }
      }

      // Copy summary from original chat if it covers the copied messages
      if (originalChat.latest_summary_id) {
        await copyChatSummary(ctx.db, {
          sourceSummaryId: originalChat.latest_summary_id,
          targetChatDocId: newChatDocId,
          targetChatId: newChatId,
          messageIdMap,
        });
      }

      return newChatId;
    } catch (error) {
      console.error("Failed to branch chat:", error);
      throw error;
    }
  },
});

/** Update the question and discard only its checked response in one transaction. */
async function replaceEditedQuestion(
  ctx: MutationCtx,
  ownedChat: Doc<"chats">,
  message: Doc<"messages">,
  messages: Doc<"messages">[],
  args: { newContent: string; fileIds?: string[]; todos?: RegenerateTodos },
) {
  // Determine which files to keep
  const currentFileIds = message.file_ids || [];
  let newFileIds: Id<"files">[] | undefined = undefined;
  let filesToDelete: Id<"files">[] = [];

  if (args.fileIds !== undefined) {
    // Keep only the specified files
    const keepSet = new Set(args.fileIds);
    newFileIds = currentFileIds.filter((id) => keepSet.has(id as string));
    filesToDelete = currentFileIds.filter((id) => !keepSet.has(id as string));
  } else {
    // Remove all files (existing behavior)
    filesToDelete = currentFileIds;
  }

  const scanBudget = createLegacyFileRefScanBudget();
  await deleteMessageFiles(ctx, message, filesToDelete, scanBudget, {
    deletingMessage: false,
  });

  // Build new parts: text + remaining file parts
  const newParts: any[] = [];
  if (args.newContent.trim()) {
    newParts.push({ type: "text", text: args.newContent });
  }

  // Keep file parts for remaining files
  if (newFileIds && newFileIds.length > 0) {
    const existingFileParts = message.parts.filter(
      (part: any) =>
        part.type === "file" &&
        part.fileId &&
        newFileIds!.some((id) => id === part.fileId),
    );
    newParts.push(...existingFileParts);
  }

  await invalidateModelHistory(ctx, message.chat_id);
  await preserveBeforeOverwrite(
    ctx.db,
    "messages",
    message,
    "messages:regenerateWithNewContent",
  );
  await ctx.db.patch(message._id, {
    parts:
      newParts.length > 0
        ? newParts
        : [{ type: "text", text: args.newContent }],
    content: args.newContent.trim() || undefined,
    file_ids: newFileIds && newFileIds.length > 0 ? newFileIds : undefined,
    user_stopped: undefined,
    update_time: Date.now(),
  });

  // Check summary invalidation before deleting messages
  await checkAndInvalidateSummary(ctx, message.chat_id, [
    { id: message.id, creationTime: message._creationTime },
    ...messages.map((m) => ({ id: m.id, creationTime: m._creationTime })),
  ]);

  for (const msg of messages) {
    const reparentIncomplete = await reparentBeforeInlineMessageDelete(
      ctx,
      msg,
      scanBudget,
    );
    await deleteMessageFiles(
      ctx,
      msg,
      msg.file_ids ?? [],
      scanBudget,
      reparentIncomplete ? { reparentIncomplete: true } : undefined,
    );

    if (msg.feedback_id) {
      try {
        await ctx.db.delete(msg.feedback_id);
      } catch (error) {
        console.error(`Failed to delete feedback ${msg.feedback_id}:`, error);
      }
    }

    await deleteLoadedDocument(ctx.db, "messages", msg);
  }

  // Keep the persisted todo snapshot consistent with the messages removed
  // above. In particular, stopping an Agent run persists its todos before
  // an edit discards that response; without this write, the reactive chat
  // query can restore those stale todos in the UI.
  if (args.todos !== undefined) {
    await ctx.db.patch(ownedChat._id, {
      todos: args.todos,
      update_time: Date.now(),
    });
  }
}

/**
 * Every saved reply is one the user asked to replace. A listed reply may be
 * missing: an answer stopped by the edit itself is discarded, never saved.
 */
const holdsOnlyListedReplies = (
  chain: Doc<"messages">[],
  listed: Set<string>,
  userId: string,
): boolean =>
  chain.every(
    (msg) =>
      (msg.user_id === undefined || msg.user_id === userId) &&
      (msg.role !== "assistant" || listed.has(msg.id)),
  );

/** The Ask handler has admitted this edit. Recheck the owner and the saved
 * turn here so a delayed request cannot erase an answer the user has not seen. */
export const editFreeAskForBackend = mutation({
  args: {
    serviceKey: v.string(),
    chatId: v.string(),
    userId: v.string(),
    requestStartedAt: v.number(),
    messageId: v.string(),
    newContent: v.string(),
    fileIds: v.array(v.string()),
    expectedAssistantIds: v.array(v.string()),
    todos: regenerateTodosValidator,
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const ownedChat = await assertRegenerateChainAccess(
      ctx,
      args.chatId,
      args.userId,
    );
    // The subscriber may still be reading the Stop. Check in the same
    // transaction as the replacement so a concurrent Stop wins on retry.
    if (
      ownedChat.canceled_at !== undefined &&
      ownedChat.canceled_at >= args.requestStartedAt
    )
      return false;
    const expected = args.expectedAssistantIds.length
      ? expectedRegenerateIds(args.expectedAssistantIds)
      : new Set<string>();
    const chain: Doc<"messages">[] = [];
    for await (const msg of ctx.db
      .query("messages")
      .withIndex("by_chat_id", (q) => q.eq("chat_id", args.chatId))
      .order("desc")) {
      if (msg.role === "user" && !msg.is_hidden) {
        if (
          msg.id !== args.messageId ||
          msg.goal?.sent ||
          (msg.user_id && msg.user_id !== args.userId) ||
          !holdsOnlyListedReplies(chain, expected, args.userId) ||
          !args.fileIds.every((id) =>
            msg.file_ids?.some((fileId) => fileId === id),
          )
        )
          break;
        await replaceEditedQuestion(ctx, ownedChat, msg, chain.reverse(), args);
        return true;
      }
      if (
        chain.length >= MAX_REGENERATE_TAIL_RECORDS ||
        (msg.role !== "assistant" && msg.role !== "user")
      )
        break;
      chain.push(msg);
    }
    throw regenerateChainMismatch(
      "This conversation changed before the edit was saved",
    );
  },
});

/**
 * Regenerate with new content by updating a message and deleting subsequent messages
 * Optionally keep specified files (pass fileIds to keep, undefined to remove all)
 */
export const regenerateWithNewContent = mutation({
  args: {
    messageId: v.string(),
    newContent: v.string(),
    goalGeneration: v.optional(v.number()),
    fileIds: v.optional(v.array(v.string())),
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
  },
  returns: v.union(v.null(), v.object({ goalGeneration: v.number() })),
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();

    if (!user) {
      throw new Error("Unauthorized: User not authenticated");
    }
    await assertUserCanAccessChatHistory(ctx, user.subject);

    try {
      const message = await ctx.db
        .query("messages")
        .withIndex("by_message_id", (q) => q.eq("id", args.messageId))
        .first();

      if (!message) {
        // Silently no-op if the message no longer exists (edited/removed locally or race)
        // Avoid throwing/logging to prevent noisy errors on client
        return null;
      }
      if (message.user_id && message.user_id !== user.subject) {
        throw new Error(
          "Unauthorized: User not allowed to regenerate this message",
        );
      }

      // Verify chat ownership in the same transaction without a nested runQuery
      const ownedChat = await loadOwnedChat(ctx, message.chat_id, user.subject);

      if (message.role !== "user" || message.is_hidden) {
        throw new ConvexError({
          code: "MESSAGE_NOT_EDITABLE",
          message: "Only the latest user message can be edited",
        });
      }

      // Scan later messages once from newest to oldest so:
      // - rejecting an edit on an earlier turn stops as soon as a newer visible
      //   user message is seen (without scanning older turns in between), and
      // - an eligible edit reads each later message exactly once (avoiding
      //   double-counting the tail against Convex's 16 MiB transaction read limit).
      const messages: Array<Doc<"messages">> = [];
      for await (const laterMessage of ctx.db
        .query("messages")
        .withIndex("by_chat_id", (q) =>
          q
            .eq("chat_id", message.chat_id)
            .gt("_creationTime", message._creationTime),
        )
        .order("desc")) {
        if (laterMessage.role === "user" && !laterMessage.is_hidden) {
          throw new ConvexError({
            code: "MESSAGE_NOT_EDITABLE",
            message: "Only the latest user message can be edited",
          });
        }
        messages.push(laterMessage);
      }
      messages.reverse();

      // Update the saved objective in the same transaction as the message.
      // A stale/cleared goal or unfinished cancellation must not rewrite history.
      let editedGoalGeneration: number | undefined;
      if (message.goal?.sent) {
        const goal = await ctx.db
          .query("agent_goals")
          .withIndex("by_chatId", (q) => q.eq("chatId", message.chat_id))
          .unique();
        const chat = ownedChat;
        if (
          !goal ||
          goal.deletedAt ||
          goal.userId !== user.subject ||
          args.goalGeneration === undefined ||
          goal.generation !== args.goalGeneration
        ) {
          throw new ConvexError(
            "The goal changed or was cleared. Reopen it before editing.",
          );
        }
        if (
          goal.activeRunId ||
          chat?.active_trigger_run_id ||
          chat?.active_stream_id ||
          ["queued", "running", "waiting", "needs_approval"].includes(
            goal.state,
          )
        ) {
          throw new ConvexError(
            "Wait for the goal to stop before editing its message.",
          );
        }
        const objective = args.newContent.trim();
        const criteria =
          goal.criteria.length === 1 &&
          goal.criteria[0] === defaultGoalCriterion(goal.objective)
            ? [defaultGoalCriterion(objective)]
            : goal.criteria;
        if (!validGoalStart({ ...goal, objective, criteria })) {
          throw new ConvexError(
            "Invalid goal objective or completion criteria",
          );
        }
        editedGoalGeneration = goal.generation + 1;
        await ctx.db.replace(goal._id, {
          chatId: goal.chatId,
          userId: goal.userId,
          objective,
          criteria,
          verificationCommand: goal.verificationCommand,
          constraints: goal.constraints,
          boundaries: goal.boundaries,
          stopWhen: goal.stopWhen,
          sandboxPreference: goal.sandboxPreference,
          permissionMode: goal.permissionMode,
          selectedModel: goal.selectedModel,
          generation: editedGoalGeneration,
          state: "paused",
          runs: 0,
          noProgressRuns: 0,
          progress: "",
          evidence: [],
          elapsedMs: 0,
          startedAt: Date.now(),
          updatedAt: Date.now(),
          reason: "Goal message edited. Ready to restart.",
        });
      } else if (args.goalGeneration !== undefined) {
        throw new ConvexError("This message was not sent as a goal.");
      }

      await replaceEditedQuestion(ctx, ownedChat, message, messages, args);
      return editedGoalGeneration === undefined
        ? null
        : { goalGeneration: editedGoalGeneration };
    } catch (error) {
      // Only log unexpected errors. "Message not found" is treated as a benign no-op above.
      if (!(
        error instanceof Error &&
        (error.message.includes("Message not found") ||
          error.message.includes("CHAT_NOT_FOUND") ||
          error.message.includes("CHAT_UNAUTHORIZED") ||
          error.message.includes("Only the latest user message can be edited"))
      )) {
        console.error("Failed to regenerate with new content:", error);
      }
      // Do not surface benign errors to the client
      if (
        error instanceof Error &&
        error.message.includes("Message not found")
      ) {
        return null;
      }
      throw error;
    }
  },
});

/**
 * Get messages for a shared chat (PUBLIC - no auth required).
 *
 * SECURITY FEATURES:
 * 1. No authentication required - anyone with share link can access
 * 2. Only returns messages for chats that are shared (have share_id)
 * 3. FROZEN CONTENT: Only returns messages up to share_date
 * 4. Strips user_id from response (anonymity)
 * 5. Replaces file/image parts with placeholders (no file URLs exposed)
 *
 * This implements the "frozen share" concept: when a chat is shared,
 * the shared link only shows messages that existed at share time.
 * New messages added after sharing are NOT visible until user updates the share.
 *
 * @param shareId - The active public share ID
 * @returns Array of messages (up to share_date) with files/images as placeholders
 */
export const getSharedMessages = query({
  args: { shareId: v.string() },
  returns: v.array(sharedMessageValidator),
  handler: async (ctx, args) => {
    try {
      const chat = await getVisibleSharedChatByShareId(ctx, args.shareId);
      return chat ? await listVisibleSharedMessages(ctx, chat) : [];
    } catch (error) {
      console.error("Failed to get shared messages:", error);
      // Return empty array on error (fail secure)
      return [];
    }
  },
});

/**
 * Get first two messages (user and assistant) for share preview
 * Used to show a preview in the share dialog
 */
export const getPreviewMessages = query({
  args: { chatId: v.string() },
  returns: v.array(
    v.object({
      id: v.string(),
      role: v.union(
        v.literal("user"),
        v.literal("assistant"),
        v.literal("system"),
      ),
      content: v.optional(v.string()),
      parts: v.array(v.any()),
      fileDetails: v.optional(
        v.array(
          v.object({
            fileId: v.id("files"),
            name: v.string(),
            mediaType: v.optional(v.string()),
            s3Key: v.optional(v.string()),
            sizeBytes: v.optional(v.number()),
          }),
        ),
      ),
    }),
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return [];
    }
    await assertUserCanAccessChatHistory(ctx, identity.subject);

    try {
      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", args.chatId))
        .first();

      if (!chat || chat.user_id !== identity.subject) {
        return [];
      }

      const messages = await ctx.db
        .query("messages")
        .withIndex("by_chat_id", (q) => q.eq("chat_id", args.chatId))
        .order("asc")
        .take(10);

      // Get first 4 visible messages (user and assistant messages only)
      const visibleMessages = messages
        .filter(
          (m) =>
            m.is_hidden !== true &&
            (m.role === "user" || m.role === "assistant"),
        )
        .slice(0, 4);

      // Batch fetch file details for messages with file_ids
      const allFileIds = new Set<Id<"files">>();
      for (const message of visibleMessages) {
        if (message.file_ids && message.file_ids.length > 0) {
          message.file_ids.forEach((id) => allFileIds.add(id));
        }
      }

      const fileIdArray = Array.from(allFileIds);
      const files = await Promise.all(
        fileIdArray.map((fileId) => ctx.db.get(fileId)),
      );

      const fileDetailsMap = new Map();
      files.forEach((file, index) => {
        if (file && file.user_id === identity.subject) {
          fileDetailsMap.set(fileIdArray[index], {
            fileId: fileIdArray[index],
            name: file.name,
            mediaType: file.media_type,
            s3Key: file.s3_key,
            sizeBytes: file.size,
          });
        }
      });

      const result = visibleMessages.map((m) => {
        let fileDetails = undefined;
        if (m.file_ids && m.file_ids.length > 0) {
          fileDetails = m.file_ids
            .map((fileId) => fileDetailsMap.get(fileId))
            .filter((detail) => detail !== undefined);
        }

        const parts = stripProviderMetadataFromParts(m.parts);
        const hasTextPart = parts.some(
          (part: any) =>
            part?.type === "text" &&
            typeof part.text === "string" &&
            part.text.length > 0,
        );

        return {
          id: m.id,
          role: m.role,
          ...(hasTextPart ? {} : { content: m.content }),
          parts,
          fileDetails,
        };
      });

      return result;
    } catch (error) {
      console.error("Failed to get preview messages:", error);
      return [];
    }
  },
});
