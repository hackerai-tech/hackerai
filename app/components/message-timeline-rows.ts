import type { ChatMessage, ChatStatus } from "@/types";
import type { FileDetails } from "@/types/file";
import { isAgentSteerPart } from "@/lib/chat/agent-steer";
import { mayContainSandboxAttachmentLink } from "@/lib/chat/sandbox-attachment-links";
import {
  projectAgentWorkParts,
  projectAgentWorkTimelineItems,
  splitWorkedForParts,
  type AgentWorkActivity,
} from "./worked-for-parts";

type CachedSettledAgentWork = {
  split: ReturnType<typeof splitWorkedForParts>;
  projection: ReturnType<typeof projectAgentWorkParts>;
  settledTimelineItems?: ReturnType<typeof projectAgentWorkTimelineItems>;
};

const settledAgentWorkCache = new WeakMap<
  ChatMessage["parts"],
  CachedSettledAgentWork
>();

const IMMUTABLE_STREAM_PART_TYPES = new Set([
  "data-terminal",
  "step-start",
  "finish-step",
]);

type BaseTimelineRow = {
  id: string;
  message: ChatMessage;
  messageIndex: number;
};

export type MessageTimelineRow = BaseTimelineRow & {
  /**
   * Generated file cards to show when some of the message's stored files were
   * already shown earlier in the turn. Only card rendering uses this; inline
   * sandbox links keep resolving against the message's own fileDetails.
   */
  fileCards?: FileDetails[];
  scheduledResultRunId?: string;
  kind: "message";
  workPresentation: "inline" | "timeline-shell";
};

export type AgentWorkHeaderTimelineRow = BaseTimelineRow & {
  kind: "agent-work-header";
  canToggle: boolean;
  durationMs?: number;
  expanded: boolean;
  isTiming: boolean;
  startedAt?: number;
};

export type AgentActivityTimelineRow = BaseTimelineRow &
  AgentWorkActivity & {
    kind: "agent-activity";
    isLastMessage: boolean;
    keepLatestReasoningOpenDuringStreaming: boolean;
    suppressReasoningAutoOpen: boolean;
    deferReasoningCollapseUntilParent: boolean;
    terminalChunksByToolCallId: Map<string, readonly string[]>;
  };

export type AgentToolGroupTimelineRow = BaseTimelineRow & {
  kind: "agent-tool-group";
  activities: AgentWorkActivity[];
  isLastMessage: boolean;
  /** Restored streams settle without the live collapse delay. */
  restored: boolean;
  settled: boolean;
  summary: string;
  terminalChunksByToolCallId: Map<string, readonly string[]>;
};

export type ChatTimelineRow =
  | MessageTimelineRow
  | AgentWorkHeaderTimelineRow
  | AgentActivityTimelineRow
  | AgentToolGroupTimelineRow;

export type StableChatTimelineRowsState = {
  byId: ReadonlyMap<string, ChatTimelineRow>;
  snapshots?: ReadonlyMap<string, CommittedTimelineRowSnapshot>;
  result: ChatTimelineRow[];
};

type CommittedReasoningBlockSnapshot = {
  startIndex: number;
  isLatestVisible: boolean;
  isTrailing: boolean;
  parts: unknown[];
};

type CommittedActivitySnapshot = {
  part: unknown;
  groupedParts: Array<{ partIndex: number; part: unknown }> | null;
  reasoningBlocks: CommittedReasoningBlockSnapshot[] | null;
  fileDetails: ChatMessage["fileDetails"];
  subagentParts: unknown[] | null;
  toolCallId: string | undefined;
  terminalChunks: readonly string[] | undefined;
  diffPart: unknown;
  autoReviewCount: number;
  unkeyedAutoReviewCount: number;
};

type CommittedTimelineRowSnapshot =
  | {
      kind: "message";
      parts: unknown[];
      fileDetails: ChatMessage["fileDetails"];
    }
  | {
      kind: "agent-activity";
      activity: CommittedActivitySnapshot;
    }
  | {
      kind: "agent-tool-group";
      activities: CommittedActivitySnapshot[];
    };

export type DeriveChatTimelineRowsOptions = {
  messages: readonly ChatMessage[];
  status: ChatStatus;
  lastAssistantMessageIndex: number | undefined;
  expandedAgentMessageIds: ReadonlySet<string>;
  restoredAgentMessageIds?: ReadonlySet<string>;
};

const EMPTY_MESSAGE_IDS: ReadonlySet<string> = new Set();

/** The timeline row that holds a message's text, edit form and feedback form. */
export const getMessageTimelineRowId = (messageId: string): string =>
  `message:${messageId}`;

const REDACTED_REASONING_PATTERN = /^(\[REDACTED\])+$/;

const SUBAGENT_PART_TYPES = new Set([
  "tool-delegate_task",
  "tool-create_agent",
  "tool-continue_agent",
  "tool-list_agents",
  "tool-send_message_to_agent",
  "tool-wait_for_agents",
  "tool-cancel_agent",
]);

type MessagePartContext = {
  latestVisibleReasoningBlockStart: number;
  diffPartByToolCallId: Map<string, unknown> | null;
  autoReviewCountByToolCallId: Map<string, number> | null;
  unkeyedAutoReviewCount: number;
  subagentParts: unknown[] | null;
};

function getMessagePartContext(
  message: ChatMessage,
  cache: Map<ChatMessage, MessagePartContext>,
): MessagePartContext {
  const cached = cache.get(message);
  if (cached) return cached;

  const parts = Array.isArray(message.parts) ? message.parts : [];
  let latestVisibleReasoningBlockStart = -1;
  let diffPartByToolCallId: Map<string, unknown> | null = null;
  let autoReviewCountByToolCallId: Map<string, number> | null = null;
  let unkeyedAutoReviewCount = 0;
  let subagentParts: unknown[] | null = null;

  for (let index = 0; index < parts.length; index++) {
    const part = parts[index] as {
      type?: string;
      text?: string;
      data?: { toolCallId?: unknown };
    };
    const partType = part?.type;

    if (partType === "reasoning" && parts[index - 1]?.type !== "reasoning") {
      let end = index;
      let text = part.text ?? "";
      while (parts[end + 1]?.type === "reasoning") {
        end++;
        text += (parts[end] as { text?: string }).text ?? "";
      }
      const trimmed = text.trim();
      if (trimmed && !REDACTED_REASONING_PATTERN.test(trimmed)) {
        latestVisibleReasoningBlockStart = index;
      }
    } else if (partType === "data-diff") {
      const toolCallId = part.data?.toolCallId;
      if (typeof toolCallId === "string" && toolCallId.length > 0) {
        if (!diffPartByToolCallId) diffPartByToolCallId = new Map();
        diffPartByToolCallId.set(toolCallId, part);
      }
    } else if (
      typeof partType === "string" &&
      (partType === "data-agent-auto-review" ||
        partType.startsWith("data-agent-auto-review-"))
    ) {
      const toolCallId = part.data?.toolCallId;
      if (typeof toolCallId === "string" && toolCallId.length > 0) {
        if (!autoReviewCountByToolCallId)
          autoReviewCountByToolCallId = new Map();
        autoReviewCountByToolCallId.set(
          toolCallId,
          (autoReviewCountByToolCallId.get(toolCallId) ?? 0) + 1,
        );
      } else {
        unkeyedAutoReviewCount++;
      }
    } else if (
      partType === "data-subagent-lifecycle" ||
      partType === "tool-create_agent" ||
      partType === "tool-delegate_task"
    ) {
      if (!subagentParts) subagentParts = [];
      subagentParts.push(part);
    }
  }

  const context: MessagePartContext = {
    latestVisibleReasoningBlockStart,
    diffPartByToolCallId,
    autoReviewCountByToolCallId,
    unkeyedAutoReviewCount,
    subagentParts,
  };
  cache.set(message, context);
  return context;
}

function shallowClonePart(part: unknown): unknown {
  if (typeof part !== "object" || part === null) return part;
  if (Array.isArray(part)) return part.slice();
  return { ...(part as Record<string, unknown>) };
}

function snapshotReasoningBlock(
  parts: ChatMessage["parts"],
  startIndex: number,
  latestVisibleStart: number,
): CommittedReasoningBlockSnapshot {
  let end = startIndex;
  while (parts[end + 1]?.type === "reasoning") {
    end++;
  }
  const blockParts: unknown[] = [];
  for (let index = startIndex; index <= end; index++) {
    blockParts.push(shallowClonePart(parts[index]));
  }
  return {
    startIndex,
    isLatestVisible: startIndex === latestVisibleStart,
    isTrailing: end === parts.length - 1,
    parts: blockParts,
  };
}

function doesReasoningBlockMatchSnapshot(
  snapshot: CommittedReasoningBlockSnapshot,
  nextParts: ChatMessage["parts"],
  nextLatestVisibleStart: number,
): boolean {
  if (
    snapshot.isLatestVisible !==
    (snapshot.startIndex === nextLatestVisibleStart)
  ) {
    return false;
  }
  let nextEnd = snapshot.startIndex;
  while (nextParts[nextEnd + 1]?.type === "reasoning") {
    nextEnd++;
  }
  const nextLen = nextEnd - snapshot.startIndex + 1;
  if (nextLen !== snapshot.parts.length) return false;
  if (snapshot.isTrailing !== (nextEnd === nextParts.length - 1)) {
    return false;
  }
  for (let offset = 0; offset < nextLen; offset++) {
    if (
      !arePartsShallowEqual(
        snapshot.parts[offset],
        nextParts[snapshot.startIndex + offset],
      )
    ) {
      return false;
    }
  }
  return true;
}

function captureActivitySnapshot(
  message: ChatMessage,
  terminalChunksByToolCallId: Map<string, readonly string[]>,
  activity: AgentWorkActivity,
  contextCache: Map<ChatMessage, MessagePartContext>,
): CommittedActivitySnapshot {
  const part = activity.part as { type?: string };
  const partType = part?.type;
  const context = getMessagePartContext(message, contextCache);

  let reasoningBlocks: CommittedReasoningBlockSnapshot[] | null = null;
  if (partType === "reasoning") {
    reasoningBlocks = [
      snapshotReasoningBlock(
        message.parts,
        activity.partIndex,
        context.latestVisibleReasoningBlockStart,
      ),
    ];
  } else if (activity.groupedParts) {
    for (const grouped of activity.groupedParts) {
      if (grouped.part?.type === "reasoning") {
        if (!reasoningBlocks) reasoningBlocks = [];
        reasoningBlocks.push(
          snapshotReasoningBlock(
            message.parts,
            grouped.partIndex,
            context.latestVisibleReasoningBlockStart,
          ),
        );
      }
    }
  }

  const tracksSubagents =
    Boolean(activity.groupedParts) ||
    (typeof partType === "string" && SUBAGENT_PART_TYPES.has(partType));
  const toolCallId = getPartToolCallId(part);
  const rawChunks = toolCallId
    ? terminalChunksByToolCallId.get(toolCallId)
    : undefined;

  return {
    part: shallowClonePart(activity.part),
    groupedParts: activity.groupedParts
      ? activity.groupedParts.map((grouped) => ({
          partIndex: grouped.partIndex,
          part: shallowClonePart(grouped.part),
        }))
      : null,
    reasoningBlocks,
    fileDetails: message.fileDetails,
    subagentParts:
      tracksSubagents && context.subagentParts
        ? context.subagentParts.map(shallowClonePart)
        : null,
    toolCallId,
    terminalChunks: rawChunks ? rawChunks.slice() : undefined,
    diffPart: toolCallId
      ? shallowClonePart(context.diffPartByToolCallId?.get(toolCallId))
      : undefined,
    autoReviewCount: toolCallId
      ? (context.autoReviewCountByToolCallId?.get(toolCallId) ?? 0)
      : 0,
    unkeyedAutoReviewCount: context.unkeyedAutoReviewCount,
  };
}

function captureRowSnapshot(
  row: ChatTimelineRow,
  isLastRow: boolean,
  contextCache: Map<ChatMessage, MessagePartContext>,
): CommittedTimelineRowSnapshot | undefined {
  if (row.kind === "message") {
    if (!isLastRow || row.message.role !== "assistant") return undefined;
    const parts = Array.isArray(row.message.parts) ? row.message.parts : [];
    return {
      kind: "message",
      parts: parts.map((part) => {
        const partType = (part as { type?: unknown } | null)?.type;
        if (
          typeof partType === "string" &&
          IMMUTABLE_STREAM_PART_TYPES.has(partType)
        ) {
          return part;
        }
        return shallowClonePart(part);
      }),
      fileDetails: row.message.fileDetails,
    };
  }
  if (row.kind === "agent-activity") {
    if (!row.isLastMessage) return undefined;
    return {
      kind: "agent-activity",
      activity: captureActivitySnapshot(
        row.message,
        row.terminalChunksByToolCallId,
        row,
        contextCache,
      ),
    };
  }
  if (row.kind === "agent-tool-group") {
    if (!row.isLastMessage) return undefined;
    return {
      kind: "agent-tool-group",
      activities: row.activities.map((activity) =>
        captureActivitySnapshot(
          row.message,
          row.terminalChunksByToolCallId,
          activity,
          contextCache,
        ),
      ),
    };
  }
  return undefined;
}

function getPartToolCallId(part: unknown): string | undefined {
  const candidate = part as {
    toolCallId?: unknown;
    data?: { toolCallId?: unknown };
  };
  const id = candidate?.data?.toolCallId ?? candidate?.toolCallId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function areChunkArraysEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return (left?.length ?? 0) === (right?.length ?? 0);
  if (left.length !== right.length) return false;
  for (let index = left.length - 1; index >= 0; index--) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function arePartsShallowEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    typeof left !== "object" ||
    left === null ||
    typeof right !== "object" ||
    right === null
  ) {
    return false;
  }
  // @ai-sdk/react snapshots shallow-clone every part via `{ ...part }` on each
  // streaming chunk while preserving nested field object references.
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index++) {
    const key = leftKeys[index];
    if (
      !Object.hasOwn(rightRecord, key) ||
      !Object.is(leftRecord[key], rightRecord[key])
    ) {
      return false;
    }
  }
  return true;
}

function areSubagentPartsEqual(
  left: unknown[] | null,
  right: unknown[] | null,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (!arePartsShallowEqual(left[index], right[index])) return false;
  }
  return true;
}

function areGroupedPartsMatchingSnapshot(
  snapshot: Array<{ partIndex: number; part: unknown }> | null,
  next: AgentWorkActivity["groupedParts"],
): boolean {
  if (!snapshot && !next) return true;
  if (!snapshot || !next || snapshot.length !== next.length) return false;
  for (let index = 0; index < snapshot.length; index++) {
    if (
      snapshot[index].partIndex !== next[index].partIndex ||
      !arePartsShallowEqual(snapshot[index].part, next[index].part)
    ) {
      return false;
    }
  }
  return true;
}

function isActivityUnchangedAgainstSnapshot(
  snapshot: CommittedActivitySnapshot,
  nextMessage: ChatMessage,
  nextTerminalChunks: Map<string, readonly string[]>,
  nextActivity: AgentWorkActivity,
  contextCache: Map<ChatMessage, MessagePartContext>,
): boolean {
  if (
    !arePartsShallowEqual(snapshot.part, nextActivity.part) ||
    !areGroupedPartsMatchingSnapshot(
      snapshot.groupedParts,
      nextActivity.groupedParts,
    )
  ) {
    return false;
  }

  const part = nextActivity.part as { type?: string; state?: string };
  const partType = part?.type;

  // Text parts in work rows can contain sandbox links resolved from message.parts.
  if (partType === "text") {
    if (mayContainSandboxAttachmentLink((part as { text?: unknown }).text)) {
      return false;
    }
    return true;
  }
  // Active approval requests react to streaming auto-review metadata.
  if (part?.state === "approval-requested") return false;

  if (
    partType === "tool-get_terminal_files" &&
    snapshot.fileDetails !== nextMessage.fileDetails
  ) {
    return false;
  }

  const nextContext = getMessagePartContext(nextMessage, contextCache);

  if (partType === "reasoning") {
    const blockSnapshot = snapshot.reasoningBlocks?.[0];
    if (!blockSnapshot || blockSnapshot.startIndex !== nextActivity.partIndex) {
      return false;
    }
    return doesReasoningBlockMatchSnapshot(
      blockSnapshot,
      nextMessage.parts,
      nextContext.latestVisibleReasoningBlockStart,
    );
  }

  if (
    nextActivity.groupedParts ||
    (typeof partType === "string" && SUBAGENT_PART_TYPES.has(partType))
  ) {
    if (
      !areSubagentPartsEqual(snapshot.subagentParts, nextContext.subagentParts)
    ) {
      return false;
    }
    if (nextActivity.groupedParts) {
      let reasoningIndex = 0;
      for (const grouped of nextActivity.groupedParts) {
        if (grouped.part?.type === "reasoning") {
          const blockSnapshot = snapshot.reasoningBlocks?.[reasoningIndex++];
          if (
            !blockSnapshot ||
            blockSnapshot.startIndex !== grouped.partIndex ||
            !doesReasoningBlockMatchSnapshot(
              blockSnapshot,
              nextMessage.parts,
              nextContext.latestVisibleReasoningBlockStart,
            )
          ) {
            return false;
          }
        }
      }
      if (reasoningIndex !== (snapshot.reasoningBlocks?.length ?? 0)) {
        return false;
      }
    }
  }

  const toolCallId = getPartToolCallId(part);
  if (toolCallId !== snapshot.toolCallId) return false;
  if (toolCallId) {
    if (
      !areChunkArraysEqual(
        snapshot.terminalChunks,
        nextTerminalChunks.get(toolCallId),
      )
    ) {
      return false;
    }
    if (
      !arePartsShallowEqual(
        snapshot.diffPart,
        nextContext.diffPartByToolCallId?.get(toolCallId),
      )
    ) {
      return false;
    }
    if (
      snapshot.autoReviewCount !==
        (nextContext.autoReviewCountByToolCallId?.get(toolCallId) ?? 0) ||
      snapshot.unkeyedAutoReviewCount !== nextContext.unkeyedAutoReviewCount
    ) {
      return false;
    }
  }

  return true;
}

type FileCardProjection = { keptKey: string; fileCards: FileDetails[] };

// Reusing the projected cards while their source and kept files are unchanged
// keeps row identity stable, so settled rows are not re-rendered per derive.
const fileCardProjections = new WeakMap<FileDetails[], FileCardProjection>();

/**
 * Saved Agent checkpoints and the response that resumes them can both store
 * the same generated file. Shows each stored file ID once per user turn by
 * dropping repeats from later message cards. Returns undefined when every
 * stored file is still shown. Only the cards change: the message keeps its
 * own fileDetails, which authorize its inline sandbox links.
 */
function projectGeneratedFileCards(
  fileDetails: ChatMessage["fileDetails"],
  shownFileIds: Set<string>,
): FileDetails[] | undefined {
  if (!fileDetails || fileDetails.length === 0) return undefined;

  const keptIndexes: number[] = [];
  fileDetails.forEach((file, index) => {
    if (shownFileIds.has(file.fileId)) return;
    shownFileIds.add(file.fileId);
    keptIndexes.push(index);
  });
  if (keptIndexes.length === fileDetails.length) return undefined;

  const keptKey = keptIndexes.join(",");
  const cached = fileCardProjections.get(fileDetails);
  if (cached?.keptKey === keptKey) return cached.fileCards;

  // An empty array is intentional: MessageItem treats a missing value as a
  // cue to use the message's or temporary file details, restoring the duplicate.
  const fileCards = keptIndexes.map((index) => fileDetails[index]);
  fileCardProjections.set(fileDetails, { keptKey, fileCards });
  return fileCards;
}

type MessageParts = ChatMessage["parts"];

function joinText(parts: MessageParts): string {
  return parts
    .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
    .join("");
}

/**
 * A stopped Agent run continued on Desktop can repeat its final answer in the
 * continuation's message. Only the continuation it names, directly after it,
 * with exactly the same nonempty answer counts as a repeat.
 */
function isAnswerRepeatedByContinuation(
  message: ChatMessage,
  trailingTextParts: MessageParts,
  successor: ChatMessage | undefined,
): boolean {
  const continuationRunId = message.metadata?.localContinuationRunId;
  if (
    !continuationRunId ||
    successor?.role !== "assistant" ||
    successor.metadata?.mode !== "agent" ||
    (successor.metadata?.triggerRunId ?? successor.id) !== continuationRunId
  ) {
    return false;
  }
  const answer = joinText(trailingTextParts);
  return (
    answer.trim().length > 0 &&
    answer === joinText(splitWorkedForParts(successor.parts).trailingTextParts)
  );
}

// Cached per stored message so the projected card keeps its row identity.
const answerlessCards = new WeakMap<ChatMessage, ChatMessage>();

/** The card without its final answer; the stored message is unchanged. */
function withoutTrailingAnswer(
  message: ChatMessage,
  trailingTextParts: MessageParts,
): ChatMessage {
  const cached = answerlessCards.get(message);
  if (cached) return cached;
  const answerParts = new Set(trailingTextParts);
  const projected: ChatMessage = {
    ...message,
    parts: message.parts.filter((part) => !answerParts.has(part)),
  };
  answerlessCards.set(message, projected);
  return projected;
}

export function findLatestTimelineAnchorMessageId(
  messages: readonly ChatMessage[],
): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === "user" && !message.metadata?.isAutoContinue) {
      return message.id;
    }
  }

  return null;
}

export function findActiveTimelineAnchorMessageId(
  messages: readonly ChatMessage[],
  status: ChatStatus,
): string | null {
  // Settled histories rely on initialScrollAtEnd. Retaining the turn anchor
  // lets delayed row measurements overwrite that completed-chat position.
  if (status !== "submitted" && status !== "streaming") {
    return null;
  }

  return findLatestTimelineAnchorMessageId(messages);
}

export function findMessageTimelineAnchorIndex(
  rows: readonly ChatTimelineRow[],
  messageId: string | null,
): number | undefined {
  if (!messageId) return undefined;

  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row?.kind === "message" && row.message.id === messageId) {
      return index;
    }
  }

  return undefined;
}

export function deriveChatTimelineRows({
  messages,
  status,
  lastAssistantMessageIndex,
  expandedAgentMessageIds,
  restoredAgentMessageIds = EMPTY_MESSAGE_IDS,
}: DeriveChatTimelineRowsOptions): ChatTimelineRow[] {
  const rows: ChatTimelineRow[] = [];
  // Generated file IDs already shown since the latest explicit user turn.
  // Hidden auto-continue prompts belong to the same uninterrupted response.
  let shownFileIds = new Set<string>();

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex];
    const isAgentAssistant =
      message.role === "assistant" && message.metadata?.mode === "agent";

    if (message.role === "user" && !message.metadata?.isAutoContinue) {
      shownFileIds = new Set();
    }

    if (!isAgentAssistant) {
      rows.push({
        kind: "message",
        id: getMessageTimelineRowId(message.id),
        message,
        messageIndex,
        workPresentation: "inline",
      });
      continue;
    }

    const isSettledHistoricalMessage =
      messageIndex < messages.length - 1 &&
      messageIndex !== lastAssistantMessageIndex;
    let cachedWork = isSettledHistoricalMessage
      ? settledAgentWorkCache.get(message.parts)
      : undefined;
    if (!cachedWork) {
      const split = splitWorkedForParts(message.parts);
      const projection = projectAgentWorkParts(
        message.parts,
        split.workPartIndexes,
      );
      cachedWork = { split, projection };
      if (isSettledHistoricalMessage) {
        settledAgentWorkCache.set(message.parts, cachedWork);
      }
    }
    const { fileParts, trailingTextParts, workPartIndexes, savedResults } =
      cachedWork.split;
    const { projection } = cachedWork;
    const isPendingEmptyAgentMessage =
      messageIndex === lastAssistantMessageIndex &&
      (status === "submitted" || status === "streaming") &&
      fileParts.length === 0 &&
      projection.activities.length === 0 &&
      !trailingTextParts.some(
        (part) =>
          part.type === "text" &&
          typeof part.text === "string" &&
          part.text.trim().length > 0,
      );

    // The loading indicator already represents this state in the fixed-height
    // timeline footer. Keeping an empty virtualized row here adds its own
    // spacing before any Trigger activity arrives, visibly moving the loader.
    if (isPendingEmptyAgentMessage) continue;

    // Only the message card renders generated file cards and the answer.
    // Activity rows and the header keep the stored message, so work, in-place
    // file links and the collapsed state are the same as before the repeat.
    const answerRepeated = isAnswerRepeatedByContinuation(
      message,
      trailingTextParts,
      messages[messageIndex + 1],
    );
    const cardMessage = answerRepeated
      ? withoutTrailingAnswer(message, trailingTextParts)
      : message;
    const fileCards = projectGeneratedFileCards(
      message.fileDetails,
      shownFileIds,
    );

    const omitCard =
      answerRepeated &&
      fileParts.length === 0 &&
      savedResults.length === 0 &&
      !(fileCards ?? message.fileDetails)?.length;
    // The dispatcher supplies the user message ID (scheduledRunMessageId).
    // Only the immediately following saved Agent answer belongs to that run.
    // Never derive analytics identifiers from message text or tool output.
    const previous = messages[messageIndex - 1];
    const scheduledResultRunId =
      previous?.role === "user" &&
      /^schedule-[a-z0-9]+-\d+$/.test(previous.id) &&
      /^run_[a-z0-9]{20,64}$/.test(message.id) &&
      typeof message.metadata?.generationTimeMs === "number" &&
      !message.metadata.userStopped &&
      trailingTextParts.some(
        (part) =>
          part.type === "text" &&
          typeof part.text === "string" &&
          part.text.trim().length > 0,
      )
        ? message.id
        : undefined;

    if (projection.activities.length === 0) {
      if (omitCard) continue;
      rows.push({
        kind: "message",
        id: getMessageTimelineRowId(message.id),
        message: cardMessage,
        ...(fileCards && { fileCards }),
        ...(scheduledResultRunId && { scheduledResultRunId }),
        messageIndex,
        workPresentation: "inline",
      });
      continue;
    }

    const isLastAssistantMessage =
      lastAssistantMessageIndex !== undefined &&
      messageIndex === lastAssistantMessageIndex;
    const isTiming = status === "streaming" && isLastAssistantMessage;
    const isRestored = restoredAgentMessageIds.has(message.id);
    const hasFinalAnswer = trailingTextParts.length > 0;
    const canToggle = !isTiming && hasFinalAnswer;
    const expanded =
      isTiming || !hasFinalAnswer || expandedAgentMessageIds.has(message.id);

    // A finished run whose only activity is a steer has no work to collapse,
    // so its steer shows without an empty Worked for header.
    const onlySteers = projection.activities.every(({ part }) =>
      isAgentSteerPart(part),
    );
    if (isTiming || !onlySteers) {
      rows.push({
        kind: "agent-work-header",
        id: `work-header:${message.id}`,
        message,
        messageIndex,
        canToggle,
        durationMs:
          typeof message.metadata?.generationTimeMs === "number"
            ? message.metadata.generationTimeMs
            : undefined,
        expanded,
        isTiming,
        startedAt:
          typeof message.metadata?.generationStartedAt === "number"
            ? message.metadata.generationStartedAt
            : undefined,
      });
    }

    // Steers are the user's own words, so they stay visible after a finished
    // run collapses its work, between Worked for and the answer.
    // When collapsed, skip tool-group summarization completely since only
    // steer activities are rendered.
    let visibleItems: ReturnType<typeof projectAgentWorkTimelineItems>;
    if (!expanded) {
      visibleItems = projection.activities
        .filter((activity) => isAgentSteerPart(activity.part))
        .map((activity) => ({ kind: "activity" as const, ...activity }));
    } else if (isSettledHistoricalMessage && !isTiming) {
      cachedWork.settledTimelineItems ??= projectAgentWorkTimelineItems({
        activities: projection.activities,
        messageSettled: true,
        parts: message.parts,
        workPartIndexes,
      });
      visibleItems = cachedWork.settledTimelineItems;
    } else {
      visibleItems = projectAgentWorkTimelineItems({
        activities: projection.activities,
        messageSettled: !isTiming,
        parts: message.parts,
        workPartIndexes,
      });
    }
    for (const item of visibleItems) {
      if (item.kind === "tool-group") {
        rows.push({
          kind: "agent-tool-group",
          id: `work:${message.id}:${item.id}`,
          message,
          messageIndex,
          activities: item.activities,
          isLastMessage: messageIndex === messages.length - 1,
          restored: isRestored,
          settled: item.settled,
          summary: item.summary,
          terminalChunksByToolCallId: projection.terminalChunksByToolCallId,
        });
        continue;
      }

      const { kind: _kind, ...activity } = item;
      rows.push({
        kind: "agent-activity",
        message,
        messageIndex,
        ...activity,
        id: `work:${message.id}:${activity.id}`,
        isLastMessage: messageIndex === messages.length - 1,
        keepLatestReasoningOpenDuringStreaming: true,
        suppressReasoningAutoOpen: isRestored,
        deferReasoningCollapseUntilParent: hasFinalAnswer,
        terminalChunksByToolCallId: projection.terminalChunksByToolCallId,
      });
    }

    if (omitCard) continue;
    rows.push({
      kind: "message",
      id: getMessageTimelineRowId(message.id),
      message: cardMessage,
      ...(fileCards && { fileCards }),
      ...(scheduledResultRunId && { scheduledResultRunId }),
      messageIndex,
      workPresentation: "timeline-shell",
    });
  }

  return rows;
}

export function createStableChatTimelineRowsState(): StableChatTimelineRowsState {
  return { byId: new Map(), snapshots: new Map(), result: [] };
}

/**
 * Reuses row objects whose rendered inputs did not change. LegendList can then
 * skip settled rows while the active assistant message continues streaming.
 *
 * `@ai-sdk/react`'s `pushMessage` stores the live mutable message reference on
 * chunk 1 without shallow-cloning, so active rows compare against detached
 * committed snapshots rather than live references on `previousRow`.
 */
export function stabilizeChatTimelineRows(
  rows: ChatTimelineRow[],
  previous: StableChatTimelineRowsState,
): StableChatTimelineRowsState {
  const byId = new Map<string, ChatTimelineRow>();
  const snapshots = new Map<string, CommittedTimelineRowSnapshot>();
  const contextCache = new Map<ChatMessage, MessagePartContext>();
  let anyChanged = rows.length !== previous.result.length;

  const result = rows.map((row, index) => {
    const previousRow = previous.byId.get(row.id);
    const previousSnapshot = previous.snapshots?.get(row.id);
    const isLastRow = index === rows.length - 1;
    const unchanged =
      previousRow !== undefined &&
      isChatTimelineRowUnchanged(
        previousRow,
        previousSnapshot,
        row,
        isLastRow,
        contextCache,
      );
    const stableRow = unchanged ? previousRow : row;

    byId.set(row.id, stableRow);
    const nextSnapshot = unchanged
      ? previousSnapshot
      : captureRowSnapshot(row, isLastRow, contextCache);
    if (nextSnapshot) {
      snapshots.set(row.id, nextSnapshot);
    }

    if (!anyChanged && previous.result[index] !== stableRow) {
      anyChanged = true;
    }
    return stableRow;
  });

  return anyChanged ? { byId, snapshots, result } : previous;
}

function isChatTimelineRowUnchanged(
  previous: ChatTimelineRow,
  previousSnapshot: CommittedTimelineRowSnapshot | undefined,
  next: ChatTimelineRow,
  isLastRow: boolean,
  contextCache: Map<ChatMessage, MessagePartContext>,
): boolean {
  if (
    previous.kind !== next.kind ||
    previous.id !== next.id ||
    previous.messageIndex !== next.messageIndex
  ) {
    return false;
  }

  if (previous.kind === "message" && next.kind === "message") {
    if (
      previous.message !== next.message ||
      previous.fileCards !== next.fileCards ||
      previous.scheduledResultRunId !== next.scheduledResultRunId ||
      previous.workPresentation !== next.workPresentation
    ) {
      return false;
    }
    // Live first-chunk `pushMessage` references can mutate `parts` in place
    // before `replaceMessage` clones them; verify committed part snapshots on
    // the trailing assistant message row.
    if (isLastRow && next.message.role === "assistant") {
      if (previousSnapshot?.kind !== "message") return false;
      const nextParts = Array.isArray(next.message.parts)
        ? next.message.parts
        : [];
      if (
        previousSnapshot.fileDetails !== next.message.fileDetails ||
        previousSnapshot.parts.length !== nextParts.length
      ) {
        return false;
      }
      for (let index = 0; index < nextParts.length; index++) {
        if (
          !arePartsShallowEqual(previousSnapshot.parts[index], nextParts[index])
        ) {
          return false;
        }
      }
    }
    return true;
  }

  if (
    previous.kind === "agent-work-header" &&
    next.kind === "agent-work-header"
  ) {
    return (
      previous.message.id === next.message.id &&
      previous.canToggle === next.canToggle &&
      previous.durationMs === next.durationMs &&
      previous.expanded === next.expanded &&
      previous.isTiming === next.isTiming &&
      previous.startedAt === next.startedAt
    );
  }

  if (previous.kind === "agent-activity" && next.kind === "agent-activity") {
    if (
      previous.message.id !== next.message.id ||
      previous.partIndex !== next.partIndex ||
      previous.isLastMessage !== next.isLastMessage ||
      previous.keepLatestReasoningOpenDuringStreaming !==
        next.keepLatestReasoningOpenDuringStreaming ||
      previous.suppressReasoningAutoOpen !== next.suppressReasoningAutoOpen ||
      previous.deferReasoningCollapseUntilParent !==
        next.deferReasoningCollapseUntilParent
    ) {
      return false;
    }

    if (
      !previous.isLastMessage &&
      !next.isLastMessage &&
      previous.message === next.message
    ) {
      return true;
    }

    if (previousSnapshot?.kind !== "agent-activity") {
      return false;
    }

    return isActivityUnchangedAgainstSnapshot(
      previousSnapshot.activity,
      next.message,
      next.terminalChunksByToolCallId,
      next,
      contextCache,
    );
  }

  if (
    previous.kind === "agent-tool-group" &&
    next.kind === "agent-tool-group"
  ) {
    if (
      previous.message.id !== next.message.id ||
      previous.isLastMessage !== next.isLastMessage ||
      previous.restored !== next.restored ||
      previous.settled !== next.settled ||
      previous.summary !== next.summary ||
      previous.activities.length !== next.activities.length ||
      !previous.activities.every((activity, index) => {
        const nextActivity = next.activities[index];
        return (
          activity.id === nextActivity?.id &&
          activity.partIndex === nextActivity.partIndex
        );
      })
    ) {
      return false;
    }

    if (
      !previous.isLastMessage &&
      !next.isLastMessage &&
      previous.message === next.message
    ) {
      return true;
    }

    if (
      previousSnapshot?.kind !== "agent-tool-group" ||
      previousSnapshot.activities.length !== next.activities.length
    ) {
      return false;
    }

    return next.activities.every((activity, index) =>
      isActivityUnchangedAgainstSnapshot(
        previousSnapshot.activities[index],
        next.message,
        next.terminalChunksByToolCallId,
        activity,
        contextCache,
      ),
    );
  }

  return false;
}

export function getChatTimelineRowType(row: ChatTimelineRow) {
  if (row.kind === "message") {
    return `message:${row.message.role}`;
  }
  return row.kind;
}
