import type { ChatMessage } from "@/types";
import type { FilePart } from "@/types/file";
import { AGENT_STEER_PART_TYPE } from "@/lib/chat/agent-steer";
import { scheduleTaskCardTarget } from "@/lib/schedules/task-card";

type MessagePart = ChatMessage["parts"][number];

const TRAILING_METADATA_PART_TYPES = new Set([
  "data-agent-heartbeat",
  "data-agent-auto-review",
  "data-agent-auto-review-lifecycle",
  "data-appendMessage",
  "data-auto-continue",
  "data-context-usage",
  "data-diff",
  "data-file-metadata",
  "data-rate-limit-warning",
  "data-sandbox-fallback",
  "data-title",
  "data-upload-status",
  "finish-step",
  "step-start",
]);

const EXPANDABLE_WORK_PART_TYPES = new Set(["data-terminal"]);

export type IndexedMessagePart = { part: MessagePart; partIndex: number };

export type WorkedForParts = {
  fileParts: FilePart[];
  nonFileParts: MessagePart[];
  /** Work shown in Worked for; excludes saved results. */
  workParts: MessagePart[];
  workPartIndexes: number[];
  trailingTextParts: MessagePart[];
  /** Index of the first trailing text part among non-file parts. */
  trailingTextOffset: number;
  /** Saved hunt results, read reports and scheduled tasks, with their indexes. */
  savedResults: IndexedMessagePart[];
};

export type AgentWorkActivity = {
  id: string;
  part: MessagePart;
  partIndex: number;
  groupedParts?: AgentWorkActivityPart[];
};

export type AgentWorkActivityPart = {
  part: MessagePart;
  partIndex: number;
};

export type AgentWorkTimelineItem =
  | ({ kind: "activity" } & AgentWorkActivity)
  | {
      kind: "tool-group";
      id: string;
      activities: AgentWorkActivity[];
      /**
       * True once every tool in the run is terminal and the run is closed by a
       * later step boundary or the settled message. A settled multi-tool run
       * collapses into its summary; an unsettled run stays expanded in place.
       */
      settled: boolean;
      summary: string;
    };

export type AgentWorkProjection = {
  activities: AgentWorkActivity[];
  hasExpandableWork: boolean;
  terminalChunksByToolCallId: Map<string, readonly string[]>;
};

const isTrailingMetadataPart = (part: MessagePart) => {
  const type = (part as { type?: string }).type;
  return !!type && TRAILING_METADATA_PART_TYPES.has(type);
};

export const isExpandableWorkedForPart = (part: MessagePart) => {
  const type = (part as { type?: string }).type;
  return (
    !!type && (type.startsWith("tool-") || EXPANDABLE_WORK_PART_TYPES.has(type))
  );
};

const shouldProjectWorkPart = (part: MessagePart) => {
  const type = (part as { type?: string }).type;
  return (
    type === "text" ||
    type === "reasoning" ||
    type === "data-summarization" ||
    // A follow-up the Agent read mid-run, shown where it read it.
    type === AGENT_STEER_PART_TYPE ||
    Boolean(type?.startsWith("tool-"))
  );
};

const getToolCallId = (part: MessagePart) => {
  const toolCallId = (part as { toolCallId?: unknown }).toolCallId;
  return typeof toolCallId === "string" && toolCallId.length > 0
    ? toolCallId
    : null;
};

const getSubagentWaitKey = (part: MessagePart): string | null => {
  const candidate = part as {
    type?: string;
    state?: string;
    errorText?: string;
    input?: { target_agent_ids?: unknown };
    output?: { success?: boolean; wait_outcome?: string };
  };
  if (
    candidate.type !== "tool-wait_for_agents" ||
    candidate.errorText ||
    !(
      candidate.state === "input-available" ||
      (candidate.state === "output-available" &&
        candidate.output?.success === true &&
        candidate.output.wait_outcome === "timeout")
    )
  ) {
    return null;
  }
  const targets = candidate.input?.target_agent_ids;
  if (targets == null) return "all";
  if (
    !Array.isArray(targets) ||
    !targets.every((id) => typeof id === "string")
  ) {
    return null;
  }
  return JSON.stringify([...new Set(targets)].sort());
};

/** Keep repeated waits in one stable row, retaining intervening reasoning. */
const groupRepeatedSubagentWaits = (
  activities: AgentWorkActivity[],
): AgentWorkActivity[] => {
  const grouped: AgentWorkActivity[] = [];
  for (let index = 0; index < activities.length; index += 1) {
    const first = activities[index];
    const key = getSubagentWaitKey(first.part);
    if (key === null) {
      grouped.push(first);
      continue;
    }

    let lastWaitIndex = index;
    for (let cursor = index + 1; cursor < activities.length; cursor += 1) {
      // Only a completed timeout can be followed by another wait. Concurrent
      // in-flight calls must keep their own status rows.
      if (
        (activities[lastWaitIndex].part as { state?: string }).state !==
        "output-available"
      )
        break;
      const next = activities[cursor];
      if (next.part.type === "reasoning") continue;
      if (getSubagentWaitKey(next.part) !== key) break;
      lastWaitIndex = cursor;
    }

    grouped.push({
      ...first,
      // Even the first wait uses a group so streaming retries keep the same
      // component and row identity. Trailing reasoning remains outside until
      // another matching wait confirms it belongs to this waiting sequence.
      groupedParts: activities
        .slice(index, lastWaitIndex + 1)
        .map(({ part, partIndex }) => ({ part, partIndex })),
    });
    index = lastWaitIndex;
  }
  return grouped;
};

const getSubagentLifecycleGroupKey = (part: MessagePart) => {
  const candidate = part as {
    type?: string;
    state?: string;
    output?: {
      success?: boolean;
      wait_outcome?: string;
      result?: { status?: string };
    };
  };

  if (
    candidate.state !== "output-available" ||
    candidate.output?.success !== true
  ) {
    return null;
  }

  if (
    candidate.type === "tool-create_agent" ||
    candidate.type === "tool-delegate_task" ||
    candidate.type === "tool-continue_agent"
  ) {
    return "subagent:started";
  }
  if (candidate.type === "tool-send_message_to_agent") {
    return "subagent:updated";
  }
  if (
    candidate.type === "tool-wait_for_agents" &&
    candidate.output.wait_outcome === "agent_finished"
  ) {
    return `subagent:finished:${candidate.output.result?.status ?? "completed"}`;
  }

  return null;
};

/**
 * Combines adjacent successful child lifecycle events into one visual row.
 * Each part remains independently clickable and keeps its original tool-call
 * identity; only the presentation row is shared.
 */
const groupAdjacentSubagentActivities = (
  activities: AgentWorkActivity[],
): AgentWorkActivity[] => {
  const grouped: AgentWorkActivity[] = [];

  for (let index = 0; index < activities.length;) {
    const first = activities[index];
    const groupKey = getSubagentLifecycleGroupKey(first.part);
    if (!groupKey) {
      grouped.push(first);
      index += 1;
      continue;
    }

    const groupedParts: AgentWorkActivityPart[] = [
      { part: first.part, partIndex: first.partIndex },
    ];
    let nextIndex = index + 1;
    while (
      nextIndex < activities.length &&
      getSubagentLifecycleGroupKey(activities[nextIndex].part) === groupKey
    ) {
      groupedParts.push({
        part: activities[nextIndex].part,
        partIndex: activities[nextIndex].partIndex,
      });
      nextIndex += 1;
    }

    grouped.push({ ...first, groupedParts });
    index = nextIndex;
  }

  return grouped;
};

const getPartType = (part: MessagePart) => (part as { type?: string }).type;

const isToolPart = (part: MessagePart) =>
  getPartType(part)?.startsWith("tool-") ?? false;

export const toolPartHasKnownFailure = (part: MessagePart) => {
  const candidate = part as {
    errorText?: unknown;
    output?: unknown;
    state?: unknown;
  };

  if (
    candidate.state === "output-error" ||
    candidate.state === "output-denied"
  ) {
    return true;
  }
  if (typeof candidate.errorText === "string" && candidate.errorText.trim()) {
    return true;
  }
  if (!candidate.output || typeof candidate.output !== "object") {
    return false;
  }

  const output = candidate.output as Record<string, unknown>;
  const result =
    output.result && typeof output.result === "object"
      ? (output.result as Record<string, unknown>)
      : undefined;
  const exitCode =
    typeof output.exitCode === "number"
      ? output.exitCode
      : typeof result?.exitCode === "number"
        ? result.exitCode
        : undefined;
  const hasFailedFiles =
    Array.isArray(output.failedFiles) && output.failedFiles.length > 0;
  const hasFailedResult =
    Array.isArray(output.results) &&
    output.results.some(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        ((entry as Record<string, unknown>).success === false ||
          (entry as Record<string, unknown>).failed === true ||
          Boolean((entry as Record<string, unknown>).error)),
    );
  return (
    output.success === false ||
    output.failed === true ||
    Boolean(output.error) ||
    Boolean(result?.error) ||
    (exitCode !== undefined && exitCode !== 0) ||
    hasFailedFiles ||
    hasFailedResult
  );
};

const isTerminalToolPart = (part: MessagePart) => {
  const state = (part as { state?: unknown }).state;
  return (
    state === "output-available" ||
    state === "output-error" ||
    state === "output-denied"
  );
};

export type CompletedToolSummaryCategory =
  | "browse"
  | "command"
  | "delete"
  | "download"
  | "edit"
  | "finding-create"
  | "finding-update"
  | "report-list"
  | "report-read"
  | "notes"
  | "proxy"
  | "read"
  | "request"
  | "search"
  | "tasks"
  | "tool"
  | "view";

export type CompletedToolSummaryIconCategory =
  CompletedToolSummaryCategory | "mixed";

const toolSummaryCategory = (
  part: MessagePart,
): CompletedToolSummaryCategory => {
  switch (getPartType(part)) {
    case "tool-shell":
    case "tool-run_terminal_cmd":
    case "tool-interact_terminal_session":
      return "command";
    case "tool-create_vulnerability_report":
      return "finding-create";
    case "tool-update_vulnerability_report":
      return "finding-update";
    case "tool-list_reports":
      return "report-list";
    case "tool-get_report":
      return "report-read";
    case "tool-read_file":
      return "read";
    case "tool-file": {
      const action = (part as { input?: { action?: unknown } }).input?.action;
      if (action === "view") return "view";
      if (action === "read") return "read";
      if (action === "write" || action === "append" || action === "edit") {
        return "edit";
      }
      return "tool";
    }
    case "tool-file_write":
    case "tool-file_edit":
    case "tool-write_file":
    case "tool-search_replace":
    case "tool-multi_edit":
      return "edit";
    case "tool-delete_file":
      return "delete";
    case "tool-get_terminal_files":
      return "download";
    case "tool-web_search":
    case "tool-web":
      return "search";
    case "tool-open_url":
    case "tool-protected_browser":
    case "tool-browser_handoff":
      return "browse";
    case "tool-http_request":
    case "tool-send_request":
      return "request";
    case "tool-todo_write":
      return "tasks";
    case "tool-create_note":
    case "tool-list_notes":
    case "tool-update_note":
    case "tool-delete_note":
    case "tool-get_note":
      return "notes";
    case "tool-list_requests":
    case "tool-view_request":
    case "tool-scope_rules":
    case "tool-list_sitemap":
    case "tool-view_sitemap_entry":
      return "proxy";
    default:
      return "tool";
  }
};

const isReportCategory = (category: CompletedToolSummaryCategory) =>
  category === "finding-create" ||
  category === "finding-update" ||
  category === "report-list" ||
  category === "report-read";

const reportToolSucceeded = (part: MessagePart) => {
  const candidate = part as { state?: unknown; output?: unknown };
  if (candidate.state !== "output-available" || toolPartHasKnownFailure(part))
    return false;
  if (!candidate.output || typeof candidate.output !== "object") return false;
  const output = candidate.output as Record<string, unknown>;
  const result =
    output.result && typeof output.result === "object"
      ? (output.result as Record<string, unknown>)
      : output;
  if (result.success !== true) return false;
  if (getPartType(part) === "tool-list_reports")
    return Array.isArray(result.reports);
  const report =
    getPartType(part) === "tool-get_report" ? result.report : result;
  if (!report || typeof report !== "object") return false;
  const receipt = report as Record<string, unknown>;
  return (
    ["finding_id", "title", "target", "severity"].every(
      (key) => typeof receipt[key] === "string" && Boolean(receipt[key]),
    ) && typeof receipt.cvss_score === "number"
  );
};

/** A refused command never ran. One that ran and exited with an error did. */
const commandWasRefused = (part: MessagePart) => {
  const { state, output } = part as {
    state?: unknown;
    output?: { result?: { approvalDenied?: unknown } | null } | null;
  };
  return state === "output-denied" || output?.result?.approvalDenied === true;
};

/** Whether the completed wording would claim something that did not happen. */
const toolWasOnlyAttempted = (
  category: CompletedToolSummaryCategory,
  part: MessagePart,
) => {
  if (isReportCategory(category)) return !reportToolSucceeded(part);
  if (category === "edit") return toolPartHasKnownFailure(part);
  return category === "command" && commandWasRefused(part);
};

const toolSummaryPhrase = (
  category: CompletedToolSummaryCategory,
  count: number,
  succeeded = true,
) => {
  const plural = count > 1;
  switch (category) {
    case "finding-create":
      return succeeded
        ? plural
          ? "created findings"
          : "created a finding"
        : plural
          ? "attempted to create findings"
          : "attempted to create a finding";
    case "finding-update":
      return succeeded
        ? plural
          ? "updated findings"
          : "updated a finding"
        : plural
          ? "attempted to update findings"
          : "attempted to update a finding";
    case "report-list":
      return succeeded ? "listed reports" : "attempted to list reports";
    case "report-read":
      return succeeded
        ? plural
          ? "read reports"
          : "read a report"
        : plural
          ? "attempted to read reports"
          : "attempted to read a report";
    case "browse":
      return plural ? "opened pages" : "opened a page";
    case "command":
      return succeeded
        ? plural
          ? "ran commands"
          : "ran a command"
        : plural
          ? "attempted to run commands"
          : "attempted to run a command";
    case "delete":
      return plural ? "deleted files" : "deleted a file";
    case "download":
      return "downloaded files";
    case "read":
      return plural ? "read files" : "read a file";
    case "edit":
      return succeeded
        ? plural
          ? "edited files"
          : "edited a file"
        : plural
          ? "attempted to edit files"
          : "attempted to edit a file";
    case "search":
      return "searched the web";
    case "request":
      return plural ? "sent requests" : "sent a request";
    case "tasks":
      return "updated tasks";
    case "notes":
      return "updated notes";
    case "proxy":
      return "inspected proxy data";
    case "tool":
      return plural ? "used tools" : "used a tool";
    case "view":
      return plural ? "viewed files" : "viewed a file";
  }
};

const joinSummaryPhrases = (phrases: readonly string[]) => {
  if (phrases.length === 1) return phrases[0] ?? "used tools";
  return phrases.join(", ");
};

/** Selects the category icon for a homogeneous group or the tool icon for a mix. */
export function getCompletedToolSummaryIconCategory(
  activities: readonly AgentWorkActivity[],
): CompletedToolSummaryIconCategory {
  let firstCategory: CompletedToolSummaryCategory | undefined;
  for (const activity of activities) {
    const category = toolSummaryCategory(activity.part);
    if (firstCategory === undefined) {
      firstCategory = category;
    } else if (category !== firstCategory) {
      return "mixed";
    }
  }
  return firstCategory ?? "tool";
}

/** Builds the compact, deterministic label shown for a completed tool step. */
export function summarizeCompletedToolActivities(
  activities: readonly AgentWorkActivity[],
): string {
  const counts = new Map<
    CompletedToolSummaryCategory,
    { completed: number; attempted: number }
  >();
  for (const activity of activities) {
    const category = toolSummaryCategory(activity.part);
    const count = counts.get(category) ?? { completed: 0, attempted: 0 };
    if (toolWasOnlyAttempted(category, activity.part)) count.attempted += 1;
    else count.completed += 1;
    counts.set(category, count);
  }

  const summary = joinSummaryPhrases(
    [...counts].flatMap(([category, count]) => [
      ...(count.completed
        ? [toolSummaryPhrase(category, count.completed)]
        : []),
      ...(count.attempted
        ? [toolSummaryPhrase(category, count.attempted, false)]
        : []),
    ]),
  );
  return summary.charAt(0).toUpperCase() + summary.slice(1);
}

function firstSeenExplicitStepByActivityId(
  parts: ChatMessage["parts"],
  workPartIndexes: readonly number[],
) {
  const stepByActivityId = new Map<string, number>();
  let currentStep = -1;
  let highestStep = -1;

  for (const partIndex of workPartIndexes) {
    const part = parts[partIndex];
    if (!part) continue;

    if (getPartType(part) === "step-start") {
      currentStep += 1;
      highestStep = currentStep;
      continue;
    }
    if (!isToolPart(part) || currentStep < 0) continue;

    const toolCallId = getToolCallId(part);
    const activityId = toolCallId ? `tool:${toolCallId}` : `part:${partIndex}`;
    if (!stepByActivityId.has(activityId)) {
      stepByActivityId.set(activityId, currentStep);
    }
  }

  return { highestStep, stepByActivityId };
}

type CachedSplitWorkedForParts = {
  length: number;
  lastPart: unknown;
  lastPartType: unknown;
  result: WorkedForParts;
};

type CachedAgentWorkProjection = {
  length: number;
  lastPart: unknown;
  lastPartType: unknown;
  result: AgentWorkProjection;
};

type CachedTimelineItemsEntry = {
  parts: ChatMessage["parts"];
  workPartIndexes: readonly number[];
  partsLength: number;
  lastPart: unknown;
  result: AgentWorkTimelineItem[];
};

const splitWorkedForPartsCache = new WeakMap<
  ChatMessage["parts"],
  CachedSplitWorkedForParts
>();
const agentWorkProjectionCache = new WeakMap<
  ChatMessage["parts"],
  WeakMap<readonly number[], CachedAgentWorkProjection>
>();
const agentWorkTimelineItemsCache = new WeakMap<
  readonly AgentWorkActivity[],
  {
    settled?: CachedTimelineItemsEntry;
    unsettled?: CachedTimelineItemsEntry;
  }
>();

const hasUnsettledToolPart = (parts: ChatMessage["parts"]): boolean => {
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (isToolPart(part) && !isTerminalToolPart(part)) {
      return true;
    }
  }
  return false;
};

/**
 * Projects each run of consecutive tool calls in a step into one stable
 * `tool-group` item from the first tool call onward. The item id derives from
 * the step and the first tool, so the same timeline row survives while more
 * tools stream into the run and when the run later settles; the collapse is an
 * in-place transition instead of a row swap. Failed, denied, and stopped
 * details remain available inside the group. `step-start` is the preferred
 * boundary; consecutive tools are the compatibility fallback for older
 * messages without step markers.
 */
export function projectAgentWorkTimelineItems({
  activities,
  messageSettled,
  parts,
  workPartIndexes,
}: {
  activities: readonly AgentWorkActivity[];
  messageSettled: boolean;
  parts: ChatMessage["parts"];
  workPartIndexes: readonly number[];
}): AgentWorkTimelineItem[] {
  const lastPart = parts.length > 0 ? parts[parts.length - 1] : undefined;
  const bucket = agentWorkTimelineItemsCache.get(activities);
  const cached = messageSettled ? bucket?.settled : bucket?.unsettled;
  if (
    cached &&
    cached.parts === parts &&
    cached.workPartIndexes === workPartIndexes &&
    cached.partsLength === parts.length &&
    cached.lastPart === lastPart
  ) {
    return cached.result;
  }

  const { highestStep, stepByActivityId } = firstSeenExplicitStepByActivityId(
    parts,
    workPartIndexes,
  );
  const items: AgentWorkTimelineItem[] = [];

  for (let index = 0; index < activities.length; index += 1) {
    const first = activities[index];
    if (!first || !isToolPart(first.part) || first.groupedParts) {
      if (first) items.push({ kind: "activity", ...first });
      continue;
    }

    const explicitStep = stepByActivityId.get(first.id);
    const run = [first];
    let cursor = index + 1;
    while (cursor < activities.length) {
      const next = activities[cursor];
      if (!next || !isToolPart(next.part) || next.groupedParts) break;

      const nextExplicitStep = stepByActivityId.get(next.id);
      if (explicitStep !== undefined && nextExplicitStep !== explicitStep) {
        break;
      }
      if (explicitStep === undefined && nextExplicitStep !== undefined) {
        break;
      }

      run.push(next);
      cursor += 1;
    }

    const hasLaterBoundary =
      cursor < activities.length ||
      (explicitStep !== undefined && explicitStep < highestStep);
    const settled =
      (messageSettled || hasLaterBoundary) &&
      run.every(({ part }) => isTerminalToolPart(part));

    items.push({
      kind: "tool-group",
      id: `tool-group:${explicitStep ?? "legacy"}:${first.id}`,
      activities: run,
      settled,
      summary: summarizeCompletedToolActivities(run),
    });

    index = cursor - 1;
  }

  if (messageSettled || !hasUnsettledToolPart(parts)) {
    const entry: CachedTimelineItemsEntry = {
      parts,
      workPartIndexes,
      partsLength: parts.length,
      lastPart,
      result: items,
    };
    const nextBucket = bucket ?? {};
    if (messageSettled) nextBucket.settled = entry;
    else nextBucket.unsettled = entry;
    agentWorkTimelineItemsCache.set(activities, nextBucket);
  }

  return items;
}

/**
 * Builds the lightweight rows used by the Agent activity timeline.
 *
 * Terminal stream chunks remain available to their owning tool row without
 * becoming hundreds of independent UI rows. Repeated lifecycle snapshots for
 * the same tool call also keep one stable row and use the newest snapshot.
 */
export function projectAgentWorkParts(
  parts: ChatMessage["parts"],
  workPartIndexes: readonly number[],
): AgentWorkProjection {
  const lastPart = parts.length > 0 ? parts[parts.length - 1] : undefined;
  const lastPartType = (lastPart as { type?: unknown } | undefined)?.type;
  const byIndexes = agentWorkProjectionCache.get(parts);
  const cached = byIndexes?.get(workPartIndexes);
  if (
    cached &&
    cached.length === parts.length &&
    cached.lastPart === lastPart &&
    cached.lastPartType === lastPartType
  ) {
    return cached.result;
  }

  const activities: AgentWorkActivity[] = [];
  const activityIndexByToolCallId = new Map<string, number>();
  const terminalChunksByToolCallId = new Map<string, string[]>();
  let previousProjectedType: string | undefined;
  let unsettledToolSeen = false;

  for (const partIndex of workPartIndexes) {
    const part = parts[partIndex];
    if (!part) continue;
    if (isToolPart(part) && !isTerminalToolPart(part)) {
      unsettledToolSeen = true;
    }

    const type = (part as { type?: string }).type;
    if (type === "step-start") {
      previousProjectedType = undefined;
      continue;
    }
    if (type === "data-terminal") {
      const data = (
        part as {
          data?: { terminal?: unknown; toolCallId?: unknown };
        }
      ).data;
      if (
        typeof data?.toolCallId === "string" &&
        typeof data.terminal === "string"
      ) {
        const existing = terminalChunksByToolCallId.get(data.toolCallId);
        if (existing) {
          existing.push(data.terminal);
        } else {
          terminalChunksByToolCallId.set(data.toolCallId, [data.terminal]);
        }
      }
      continue;
    }

    if (!shouldProjectWorkPart(part)) continue;

    // A contiguous reasoning block is rendered as one logical activity. The
    // ReasoningHandler reads the remaining fragments from the source message.
    if (type === "reasoning" && previousProjectedType === "reasoning") {
      continue;
    }

    const toolCallId = getToolCallId(part);
    if (toolCallId) {
      const existingIndex = activityIndexByToolCallId.get(toolCallId);
      if (existingIndex !== undefined) {
        activities[existingIndex] = {
          id: `tool:${toolCallId}`,
          part,
          partIndex,
        };
        previousProjectedType = type;
        continue;
      }
      activityIndexByToolCallId.set(toolCallId, activities.length);
    }

    activities.push({
      id: toolCallId ? `tool:${toolCallId}` : `part:${partIndex}`,
      part,
      partIndex,
    });
    previousProjectedType = type;
  }

  const groupedActivities = groupAdjacentSubagentActivities(
    groupRepeatedSubagentWaits(activities),
  );

  const result: AgentWorkProjection = {
    activities: groupedActivities,
    hasExpandableWork: groupedActivities.some(({ part }) =>
      isExpandableWorkedForPart(part),
    ),
    terminalChunksByToolCallId,
  };

  if (!unsettledToolSeen) {
    let targetMap = byIndexes;
    if (!targetMap) {
      targetMap = new WeakMap<readonly number[], CachedAgentWorkProjection>();
      agentWorkProjectionCache.set(parts, targetMap);
    }
    targetMap.set(workPartIndexes, {
      length: parts.length,
      lastPart,
      lastPartType,
      result,
    });
  }

  return result;
}

/**
 * A hunt completion the backend confirmed as saved. Its result card is a
 * receipt the user checks against the Agent's prose, so it renders outside
 * collapsed work. Pending and failed completions stay in the work as usual.
 */
export const isSavedHuntResultPart = (part: MessagePart) => {
  const candidate = part as {
    type?: string;
    state?: string;
    output?: { success?: unknown; result?: { success?: unknown } };
  };
  if (
    candidate.type !== "tool-complete_finding_hunt" ||
    candidate.state !== "output-available"
  )
    return false;
  const result = candidate.output?.result ?? candidate.output;
  return result?.success === true && !toolPartHasKnownFailure(part);
};

/**
 * Saved receipts shown outside collapsed work: confirmed hunt results, a
 * successfully read report, whose card carries the Download PDF action the
 * Agent points to, and a scheduled Agent task waiting for the user to
 * activate it. Created, updated and listed reports keep their place.
 */
export const isSavedResultPart = (part: MessagePart) =>
  isSavedHuntResultPart(part) ||
  (getPartType(part) === "tool-get_report" && reportToolSucceeded(part)) ||
  scheduleTaskCardTarget(part) !== undefined;

export function splitWorkedForParts(
  parts: ChatMessage["parts"],
): WorkedForParts {
  const lastPart = parts.length > 0 ? parts[parts.length - 1] : undefined;
  const lastPartType = (lastPart as { type?: unknown } | undefined)?.type;
  const cached = splitWorkedForPartsCache.get(parts);
  if (
    cached &&
    cached.length === parts.length &&
    cached.lastPart === lastPart &&
    cached.lastPartType === lastPartType
  ) {
    return cached.result;
  }

  const fileParts: FilePart[] = [];
  const indexedNonFileParts: Array<{ part: MessagePart; partIndex: number }> =
    [];
  let unsettledToolSeen = false;

  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    const part = parts[partIndex];
    if (isToolPart(part) && !isTerminalToolPart(part)) {
      unsettledToolSeen = true;
    }
    if (part.type === "file") {
      fileParts.push(part as FilePart);
    } else {
      indexedNonFileParts.push({ part, partIndex });
    }
  }

  const nonFileParts = indexedNonFileParts.map(({ part }) => part);

  let trailingEnd = nonFileParts.length;
  while (
    trailingEnd > 0 &&
    isTrailingMetadataPart(nonFileParts[trailingEnd - 1])
  ) {
    trailingEnd -= 1;
  }

  let trailingStart = trailingEnd;
  for (let i = trailingEnd - 1; i >= 0; i--) {
    if ((nonFileParts[i] as { type?: string }).type === "text") {
      trailingStart = i;
    } else {
      break;
    }
  }

  const work: IndexedMessagePart[] = [];
  const savedResults: IndexedMessagePart[] = [];
  for (const indexed of indexedNonFileParts.slice(0, trailingStart)) {
    (isSavedResultPart(indexed.part) ? savedResults : work).push(indexed);
  }

  const result: WorkedForParts = {
    fileParts,
    nonFileParts,
    workParts: work.map(({ part }) => part),
    workPartIndexes: work.map(({ partIndex }) => partIndex),
    trailingTextParts: nonFileParts.slice(trailingStart, trailingEnd),
    trailingTextOffset: trailingStart,
    savedResults,
  };

  if (!unsettledToolSeen) {
    splitWorkedForPartsCache.set(parts, {
      length: parts.length,
      lastPart,
      lastPartType,
      result,
    });
  }

  return result;
}
