import type { UIMessage, UIMessagePart } from "ai";
import {
  isBackendUiOnlyPart,
  stripBackendUiOnlyParts,
} from "@/lib/chat/backend-message-part-sanitizer";
import { isAgentSteerPart } from "@/lib/chat/agent-steer";
import { CONTEXT_USAGE_PART_TYPE } from "@/lib/chat/context-pressure";
import { safeCountTokens } from "@/lib/token-utils";
import {
  SUMMARY_PROMPT_VERSION,
  getSummarizationThresholdTokens,
} from "./constants";
import {
  persistSummary,
  persistSummaryTranscript,
  wasResponseSaved,
  type SummaryPersistenceMetadata,
} from "./helpers";
import {
  RETAINED_TAIL_STRATEGY,
  getRetainedTailBudgetTokens,
  type RetainedTailMetadata,
} from "./retained-tail";

/**
 * Builds the instructional notice appended to summaryText pointing the agent
 * to the saved transcript file on the sandbox filesystem.
 */
export const buildTranscriptNotice = (path: string): string => `

Transcript location:
   This is the full JSON transcript of your past conversation with the user (pre- and post-summary): ${path}

   If anything about the task or current state is unclear (missing context, ambiguous requirements, uncertain decisions, exact wording, IDs/paths, errors/logs, tool inputs/outputs), you should consult this transcript rather than guessing.

   How to use it:
   - Search first for relevant keywords (task name, filenames, IDs, errors, tool names).
   - Then read a small window around the matching lines to reconstruct intent and state.
   - Avoid reading the entire file; it can be very large.

   Format:
   - JSON array of messages, each with "role" and "parts" (or "content" for model messages)
   - Tool calls: parts with type "tool-<name>" containing "input" and "output" fields
   - Tool results (model format): separate role "tool" messages with "tool-result" content
   - Text: parts with type "text"
   - Reasoning: parts with type "reasoning"`;

export interface InRunCompactionCheckpoint {
  /** Base checkpoint text before any optional sandbox transcript notice. */
  checkpointText: string;
  /** Full summary text used during the run (including settled transcript notice). */
  summaryText: string;
  /** ID of the `data-summarization` badge inserted at this compaction step. */
  summarizationMarkerId: string;
  /** Zero-based step count when this compaction ran. */
  atStep: number;
  /**
   * For prepared-compaction adoption, tool call IDs and assistant-step count
   * appended after preparation started (not covered by `checkpointText`) so
   * `retained_tail` starts early enough to preserve them on reload.
   */
  uncoveredToolCallIds?: string[];
  uncoveredStepCount?: number;
  /** Settled sandbox transcript path if available at compaction time. */
  transcriptPath?: string | null;
  /** Background sandbox transcript write promise if still in flight. */
  transcriptSavePromise?: Promise<string | null>;
  model?: string;
  reason?: SummaryPersistenceMetadata["reason"];
  /** When the run read the chat: it knows no message stored later. */
  historyReadAt?: number;
  /** The unsaved responses that reached it, if a later one carries it. */
  continuedFrom?: { messageIds: string[]; userId: string };
}

/**
 * For a recovery that continues from a response without saving it: the next
 * response keeps the checkpoint. Its steps all come after the checkpoint, so
 * nothing marks a place inside it and all of it is retained.
 */
export const carryCheckpointToNextResponse = (
  checkpoint: InRunCompactionCheckpoint | undefined,
  unsaved: { messageId: string; userId: string },
): InRunCompactionCheckpoint | undefined =>
  checkpoint && {
    ...checkpoint,
    continuedFrom: {
      messageIds: [
        ...(checkpoint.continuedFrom?.messageIds ?? []),
        unsaved.messageId,
      ],
      userId: unsaved.userId,
    },
    summarizationMarkerId: "",
    uncoveredToolCallIds: undefined,
    uncoveredStepCount: undefined,
  };

const NON_USEFUL_TAIL_TYPES = new Set([
  "step-start",
  "reasoning",
  "redacted-reasoning",
  CONTEXT_USAGE_PART_TYPE,
  "data-summarization",
]);

const isUsefulPartForTail = (part: unknown): boolean => {
  if (!part || typeof part !== "object") return false;
  if (isAgentSteerPart(part)) return true;
  const type = (part as { type?: unknown }).type;
  if (typeof type !== "string") return true;
  if (NON_USEFUL_TAIL_TYPES.has(type)) return false;
  if (type.startsWith("data-")) return false;
  return true;
};

const getPartToolCallId = (part: unknown): string | undefined => {
  if (!part || typeof part !== "object") return undefined;
  const id = (part as { toolCallId?: unknown }).toolCallId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
};

const isMarkerPart = (part: unknown, markerId: string): boolean =>
  Boolean(
    part &&
    typeof part === "object" &&
    (part as { type?: unknown }).type === "data-summarization" &&
    (part as { id?: unknown }).id === markerId,
  );

const estimateTailPartTokens = (part: unknown): number => {
  if (!isUsefulPartForTail(part)) return 0;
  if (
    part &&
    typeof part === "object" &&
    (part as { type?: unknown }).type === "text" &&
    typeof (part as { text?: unknown }).text === "string"
  ) {
    return safeCountTokens((part as { text: string }).text);
  }
  try {
    return safeCountTokens(JSON.stringify(part));
  } catch {
    return safeCountTokens(String(part));
  }
};

/**
 * Computes reload-space `retained_tail` metadata for an assistant message that
 * underwent in-run compaction before being persisted (and possibly compacted
 * for Convex's 850 KB storage cap).
 *
 * The returned `start_part_index` aligns with `stripBackendUiOnlyParts("assistant", savedParts)`
 * so `projectRetainedTailFromMessages` resumes right after the latest accepted
 * in-run compaction without dropping post-compaction steps or final text.
 */
const walkBackToStepBoundary = (
  reloadParts: readonly unknown[],
  index: number,
): number => {
  let start = index;
  for (let i = index - 1; i >= 0; i--) {
    const part = reloadParts[i];
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "step-start"
    ) {
      return i;
    }
    if (getPartToolCallId(part) !== undefined) {
      return i + 1;
    }
    start = i;
  }
  return start;
};

const findNthStepStartFromEnd = (
  reloadParts: readonly unknown[],
  endExclusive: number,
  stepCount: number,
): number => {
  if (stepCount <= 0) return endExclusive;
  let remaining = stepCount;
  for (let i = Math.min(endExclusive, reloadParts.length) - 1; i >= 0; i--) {
    const part = reloadParts[i];
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "step-start"
    ) {
      remaining -= 1;
      if (remaining === 0) return i;
    }
  }
  return 0;
};

export function computeInRunRetainedTail({
  messageId,
  rawParts,
  savedParts,
  markerId,
  budgetTokens,
  uncoveredToolCallIds,
  uncoveredStepCount,
}: {
  messageId: string;
  rawParts: readonly UIMessagePart<any, any>[];
  savedParts: readonly UIMessagePart<any, any>[];
  markerId: string;
  budgetTokens: number;
  uncoveredToolCallIds?: readonly string[];
  uncoveredStepCount?: number;
}): RetainedTailMetadata | undefined {
  const reloadParts = stripBackendUiOnlyParts("assistant", [...savedParts]);
  if (reloadParts.length === 0) return undefined;

  let reloadStartPartIndex = 0;
  const savedMarkerIndex = savedParts.findIndex((part) =>
    isMarkerPart(part, markerId),
  );

  if (savedMarkerIndex >= 0) {
    // Exact mapping: count how many parts before the marker survive reload
    // sanitization (`stripBackendUiOnlyParts`).
    let countBeforeMarker = 0;
    for (let i = 0; i < savedMarkerIndex; i++) {
      if (!isBackendUiOnlyPart(savedParts[i])) {
        countBeforeMarker += 1;
      }
    }
    reloadStartPartIndex = countBeforeMarker;
  } else {
    // Storage compaction stripped `data-summarization` or dropped front parts.
    const rawMarkerIndex = rawParts.findIndex((part) =>
      isMarkerPart(part, markerId),
    );
    if (rawMarkerIndex >= 0) {
      const postRawParts = rawParts.slice(rawMarkerIndex + 1);
      let firstPostToolCallId: string | undefined;
      let stepsAfterMarker = 0;
      let hasUsefulPostPart = false;

      for (const part of postRawParts) {
        if (part?.type === "step-start") {
          stepsAfterMarker += 1;
        }
        if (isUsefulPartForTail(part)) {
          hasUsefulPostPart = true;
        }
        if (!firstPostToolCallId) {
          firstPostToolCallId = getPartToolCallId(part);
        }
      }

      if (!hasUsefulPostPart) {
        reloadStartPartIndex = reloadParts.length;
      } else {
        let stepBoundaryIndex: number | undefined;
        if (stepsAfterMarker > 0) {
          // `compactMessageForStorage` preserves `step-start` boundaries and
          // only drops parts from the front, so counting `stepsAfterMarker`
          // from the end finds the exact post-compaction boundary including
          // any text/steer emitted before the first post-compaction tool.
          stepBoundaryIndex = findNthStepStartFromEnd(
            reloadParts,
            reloadParts.length,
            stepsAfterMarker,
          );
        }

        let toolBoundaryIndex: number | undefined;
        if (firstPostToolCallId) {
          const toolIdx = reloadParts.findIndex(
            (part) => getPartToolCallId(part) === firstPostToolCallId,
          );
          toolBoundaryIndex =
            toolIdx >= 0 ? walkBackToStepBoundary(reloadParts, toolIdx) : 0;
        }

        if (
          stepBoundaryIndex !== undefined &&
          toolBoundaryIndex !== undefined
        ) {
          reloadStartPartIndex = Math.min(stepBoundaryIndex, toolBoundaryIndex);
        } else if (stepBoundaryIndex !== undefined) {
          reloadStartPartIndex = stepBoundaryIndex;
        } else if (toolBoundaryIndex !== undefined) {
          reloadStartPartIndex = toolBoundaryIndex;
        } else {
          // Post-compaction content had no tool calls or step-start markers
          // (for example, a direct final text answer after compaction).
          const preReloadCount = rawParts
            .slice(0, rawMarkerIndex)
            .filter((part) => !isBackendUiOnlyPart(part)).length;
          reloadStartPartIndex =
            preReloadCount < reloadParts.length ? preReloadCount : 0;
        }
      }
    }
  }

  // If this checkpoint was adopted from a prepared summary, back up the
  // retained-tail boundary (relative to the adoption marker boundary) to cover
  // any steps/tool calls appended while preparation was running.
  const markerStartIndex = reloadStartPartIndex;
  if (uncoveredToolCallIds && uncoveredToolCallIds.length > 0) {
    const uncoveredSet = new Set(uncoveredToolCallIds);
    const earliestUncoveredIdx = reloadParts.findIndex((part) => {
      const id = getPartToolCallId(part);
      return id !== undefined && uncoveredSet.has(id);
    });
    if (earliestUncoveredIdx >= 0) {
      reloadStartPartIndex = Math.min(
        reloadStartPartIndex,
        walkBackToStepBoundary(reloadParts, earliestUncoveredIdx),
      );
    }
  }
  if (uncoveredStepCount && uncoveredStepCount > 0 && markerStartIndex > 0) {
    reloadStartPartIndex = Math.min(
      reloadStartPartIndex,
      findNthStepStartFromEnd(
        reloadParts,
        markerStartIndex,
        uncoveredStepCount,
      ),
    );
  }

  const tailParts = reloadParts.slice(reloadStartPartIndex);
  let retainedPartCount = 0;
  let retainedTokens = 0;
  for (const part of tailParts) {
    if (!isUsefulPartForTail(part)) continue;
    retainedPartCount += 1;
    retainedTokens += estimateTailPartTokens(part);
  }

  if (retainedPartCount === 0) {
    return undefined;
  }

  return {
    start_message_id: messageId,
    start_part_index: reloadStartPartIndex,
    budget_tokens: Math.max(0, Math.floor(budgetTokens)),
    retained_tokens: retainedTokens,
    retained_message_count: 1,
    retained_part_count: retainedPartCount,
    projected_part_count: 0,
    strategy: RETAINED_TAIL_STRATEGY,
  };
}

/**
 * Persists the run's latest accepted in-run compaction checkpoint into
 * `chat_summaries` right after the assistant message is stored in Convex.
 *
 * When Convex storage compaction strips tool outputs or drops early parts to
 * stay under 850 KB, this durable checkpoint and its sandbox transcript link
 * preserve early-phase discoveries across subsequent turns and auto-continues
 * while `retained_tail` keeps all post-compaction steps and the final answer.
 */
export async function persistLatestInRunCompactionAfterSave({
  chatId,
  savedMessageId,
  rawParts,
  savedParts,
  checkpoint,
  maxTokens,
  registerBackgroundWork,
}: {
  chatId: string | null;
  savedMessageId: string;
  rawParts: readonly UIMessagePart<any, any>[];
  savedParts: readonly UIMessagePart<any, any>[];
  checkpoint: InRunCompactionCheckpoint;
  maxTokens: number;
  registerBackgroundWork?: (work: Promise<void>) => void;
}): Promise<void> {
  if (!chatId || !savedMessageId || !checkpoint.checkpointText.trim()) {
    return;
  }
  // Stop can save that response from the browser. The chat then holds all of
  // its steps, and this checkpoint would hide the ones it does not cover.
  if (
    checkpoint.continuedFrom &&
    (await wasResponseSaved(chatId, checkpoint.continuedFrom))
  ) {
    return;
  }

  let resolvedTranscriptPath: string | null | undefined =
    checkpoint.transcriptPath;
  if (
    resolvedTranscriptPath === undefined &&
    checkpoint.transcriptSavePromise
  ) {
    // Race the original promise directly before attaching `.catch` so an
    // already-fulfilled transcript promise settles in the first microtask and
    // is included in the initial `saveChatSummary` write.
    resolvedTranscriptPath = await Promise.race([
      checkpoint.transcriptSavePromise,
      Promise.resolve(undefined),
    ]).catch(() => null);
  }

  const finalSummaryText =
    typeof resolvedTranscriptPath === "string" &&
    resolvedTranscriptPath.length > 0
      ? `${checkpoint.checkpointText}${buildTranscriptNotice(resolvedTranscriptPath)}`
      : checkpoint.checkpointText;

  const retainedTail = computeInRunRetainedTail({
    messageId: savedMessageId,
    rawParts,
    savedParts,
    markerId: checkpoint.summarizationMarkerId,
    budgetTokens: getRetainedTailBudgetTokens(
      getSummarizationThresholdTokens(maxTokens),
    ),
    uncoveredToolCallIds: checkpoint.uncoveredToolCallIds,
    uncoveredStepCount: checkpoint.uncoveredStepCount,
  });

  await persistSummary(chatId, finalSummaryText, savedMessageId, {
    reason: checkpoint.reason ?? "token_threshold",
    promptVersion: SUMMARY_PROMPT_VERSION,
    model: checkpoint.model,
    status: "completed",
    transcriptPath:
      typeof resolvedTranscriptPath === "string"
        ? resolvedTranscriptPath
        : undefined,
    retainedTail,
    historyReadAt: checkpoint.historyReadAt,
  });

  if (
    resolvedTranscriptPath === undefined &&
    checkpoint.transcriptSavePromise
  ) {
    const attachWork = checkpoint.transcriptSavePromise
      .then(async (path) => {
        if (!path) return;
        await persistSummaryTranscript(
          chatId,
          `${checkpoint.checkpointText}${buildTranscriptNotice(path)}`,
          savedMessageId,
          path,
        );
      })
      .catch(() => {});
    registerBackgroundWork?.(attachWork);
  }
}

export type PersistedAssistantSaveSnapshot = {
  messageId: string;
  rawParts: UIMessage["parts"];
  savedParts: UIMessage["parts"];
};
