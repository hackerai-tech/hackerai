"use client";

import { memo, useMemo, type ComponentType } from "react";
import {
  Asterisk,
  Atom,
  Bot,
  ChevronDown,
  Flower2,
  Hexagon,
  Orbit,
  Sparkles,
  type LucideProps,
} from "lucide-react";
import type { UIMessage } from "@ai-sdk/react";

import { Shimmer } from "@/components/ai-elements/shimmer";
import ToolBlock from "@/components/ui/tool-block";
import type { ChatStatus, SidebarSubagents } from "@/types/chat";
import { isSidebarSubagents } from "@/types/chat";
import { useToolSidebar } from "@/app/hooks/useToolSidebar";
import { formatSubagentCountSummary } from "@/lib/ai/subagents/status-summary";
import { ReasoningHandler } from "@/app/components/ReasoningHandler";

type LifecyclePart = {
  type: "data-subagent-lifecycle";
  data?: {
    subagent_id?: string;
    parent_message_id?: string;
    parent_tool_call_id?: string;
    agent_name?: string;
    status?: string;
  };
};

type SubagentPresentation = {
  action: string;
  agentId?: string;
  agentName: string;
  canOpenSidebar: boolean;
  parentMessageId: string;
  showAsChip: boolean;
  sidebarContent: SidebarSubagents;
  suffix?: string;
  toolCallId: string;
  visualSeed: string;
  waiting: boolean;
};

type SubagentVisual = {
  Icon: ComponentType<LucideProps>;
  iconClassName: string;
  iconSurfaceClassName: string;
};

const SUBAGENT_VISUALS: readonly SubagentVisual[] = [
  {
    Icon: Flower2,
    iconClassName: "text-pink-400",
    iconSurfaceClassName: "bg-pink-500/15",
  },
  {
    Icon: Orbit,
    iconClassName: "text-cyan-400",
    iconSurfaceClassName: "bg-cyan-500/15",
  },
  {
    Icon: Sparkles,
    iconClassName: "text-amber-400",
    iconSurfaceClassName: "bg-amber-500/15",
  },
  {
    Icon: Atom,
    iconClassName: "text-violet-400",
    iconSurfaceClassName: "bg-violet-500/15",
  },
  {
    Icon: Asterisk,
    iconClassName: "text-emerald-400",
    iconSurfaceClassName: "bg-emerald-500/15",
  },
  {
    Icon: Hexagon,
    iconClassName: "text-orange-400",
    iconSurfaceClassName: "bg-orange-500/15",
  },
] as const;

type SubagentMessageIndex = {
  length: number;
  lastPart: unknown;
  lifecycleByParentToolCallId: Map<string, LifecyclePart>;
  nameByAgentId: Map<string, string>;
  creationToolCallIdByAgentId: Map<string, string>;
  uniqueCreationToolCallIdByName: Map<string, string | null>;
  partIndexByPart: Map<unknown, number>;
};

const subagentMessageIndexCache = new WeakMap<
  UIMessage["parts"],
  SubagentMessageIndex
>();

const getSubagentMessageIndex = (
  parts: UIMessage["parts"],
): SubagentMessageIndex => {
  const len = parts.length;
  const lastPart = len > 0 ? parts[len - 1] : undefined;
  const cached = subagentMessageIndexCache.get(parts);
  if (cached && cached.length === len && cached.lastPart === lastPart) {
    return cached;
  }

  const lifecycleByParentToolCallId = new Map<string, LifecyclePart>();
  const nameByAgentId = new Map<string, string>();
  const creationToolCallIdByAgentId = new Map<string, string>();
  const uniqueCreationToolCallIdByName = new Map<string, string | null>();
  const partIndexByPart = new Map<unknown, number>();
  const creationParts: AgentCreationIdentity[] = [];
  const lifecycleAgentIdsByToolCallId = new Map<string, Set<string>>();

  for (let i = 0; i < len; i++) {
    const candidate = (parts as any[])[i];
    if (!candidate) continue;
    if (!partIndexByPart.has(candidate)) {
      partIndexByPart.set(candidate, i);
    }

    if (candidate.type === "data-subagent-lifecycle") {
      const parentToolCallId = candidate.data?.parent_tool_call_id;
      if (
        typeof parentToolCallId === "string" &&
        !lifecycleByParentToolCallId.has(parentToolCallId)
      ) {
        lifecycleByParentToolCallId.set(
          parentToolCallId,
          candidate as LifecyclePart,
        );
      }
      const subagentId = candidate.data?.subagent_id;
      const agentName = candidate.data?.agent_name;
      if (
        typeof subagentId === "string" &&
        agentName &&
        !nameByAgentId.has(subagentId)
      ) {
        nameByAgentId.set(subagentId, agentName);
      }
      if (
        typeof subagentId === "string" &&
        typeof parentToolCallId === "string"
      ) {
        let linked = lifecycleAgentIdsByToolCallId.get(parentToolCallId);
        if (!linked) {
          linked = new Set<string>();
          lifecycleAgentIdsByToolCallId.set(parentToolCallId, linked);
        }
        linked.add(subagentId);
      }
      continue;
    }

    if (
      candidate.type === "tool-create_agent" ||
      candidate.type === "tool-delegate_task"
    ) {
      if (
        typeof candidate.output?.agent_id === "string" &&
        candidate.output?.name &&
        !nameByAgentId.has(candidate.output.agent_id)
      ) {
        nameByAgentId.set(candidate.output.agent_id, candidate.output.name);
      }
      const identity = creationIdentityForPart(candidate);
      if (identity) {
        creationParts.push(identity);
        if (identity.agentName !== undefined) {
          if (uniqueCreationToolCallIdByName.has(identity.agentName)) {
            uniqueCreationToolCallIdByName.set(identity.agentName, null);
          } else {
            uniqueCreationToolCallIdByName.set(
              identity.agentName,
              identity.toolCallId,
            );
          }
        }
      }
    }
  }

  // Resolve agentId -> creation toolCallId preserving the exact priority order
  // of scanning `creationParts` sequentially (direct output.agent_id or lifecycle link).
  for (let i = 0; i < creationParts.length; i++) {
    const candidate = creationParts[i];
    if (
      candidate.agentId &&
      !creationToolCallIdByAgentId.has(candidate.agentId)
    ) {
      creationToolCallIdByAgentId.set(candidate.agentId, candidate.toolCallId);
    }
    const linked = lifecycleAgentIdsByToolCallId.get(candidate.toolCallId);
    if (linked) {
      for (const linkedAgentId of linked) {
        if (!creationToolCallIdByAgentId.has(linkedAgentId)) {
          creationToolCallIdByAgentId.set(linkedAgentId, candidate.toolCallId);
        }
      }
    }
  }

  const index: SubagentMessageIndex = {
    length: len,
    lastPart,
    lifecycleByParentToolCallId,
    nameByAgentId,
    creationToolCallIdByAgentId,
    uniqueCreationToolCallIdByName,
    partIndexByPart,
  };
  subagentMessageIndexCache.set(parts, index);
  return index;
};

type AgentCreationIdentity = {
  agentId?: string;
  agentName?: string;
  toolCallId: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const creationIdentityForPart = (
  candidate: unknown,
): AgentCreationIdentity | undefined => {
  if (!isRecord(candidate)) return undefined;
  if (
    candidate.type !== "tool-create_agent" &&
    candidate.type !== "tool-delegate_task"
  ) {
    return undefined;
  }
  if (typeof candidate.toolCallId !== "string") return undefined;

  const output = isRecord(candidate.output) ? candidate.output : undefined;
  const input = isRecord(candidate.input) ? candidate.input : undefined;
  const profileInput = isRecord(input?.profile_input)
    ? input.profile_input
    : undefined;
  const profileCandidate = isRecord(profileInput?.candidate)
    ? profileInput.candidate
    : undefined;
  const agentId =
    typeof output?.agent_id === "string" ? output.agent_id : undefined;
  const agentName =
    typeof output?.name === "string"
      ? output.name
      : typeof input?.name === "string"
        ? input.name
        : typeof profileCandidate?.title === "string"
          ? profileCandidate.title
          : undefined;

  return { agentId, agentName, toolCallId: candidate.toolCallId };
};

const creationToolCallIdForAgent = (
  index: SubagentMessageIndex,
  agentId: string | undefined,
  agentName: string,
): string | undefined => {
  if (agentId) {
    const byId = index.creationToolCallIdByAgentId.get(agentId);
    if (byId) return byId;
  }
  const byName = index.uniqueCreationToolCallIdByName.get(agentName);
  return byName ?? undefined;
};

const hashString = (value: string) => {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
};

const assignVisualIndexes = (presentations: SubagentPresentation[]) => {
  const occupied = new Set<number>();
  return presentations.map(({ visualSeed }) => {
    const preferredIndex = hashString(visualSeed) % SUBAGENT_VISUALS.length;
    for (let offset = 0; offset < SUBAGENT_VISUALS.length; offset += 1) {
      const visualIndex = (preferredIndex + offset) % SUBAGENT_VISUALS.length;
      if (occupied.has(visualIndex)) continue;
      occupied.add(visualIndex);
      return visualIndex;
    }
    return preferredIndex;
  });
};

const useStableSubagentSidebarContent = (
  content: SidebarSubagents,
): SidebarSubagents => {
  const { parentMessageId, selectedSubagentId, toolCallId } = content;
  return useMemo(
    () => ({
      kind: "subagents",
      parentMessageId,
      toolCallId,
      ...(selectedSubagentId ? { selectedSubagentId } : {}),
    }),
    [parentMessageId, selectedSubagentId, toolCallId],
  );
};

const presentationForPart = (
  message: UIMessage,
  part: any,
  status: ChatStatus,
  index: SubagentMessageIndex = getSubagentMessageIndex(message.parts),
): SubagentPresentation => {
  const { toolCallId, state, input, output, errorText, type } = part;
  const targetAgentIds = Array.isArray(input?.target_agent_ids)
    ? input.target_agent_ids.filter(
        (candidate: unknown): candidate is string =>
          typeof candidate === "string" && candidate.length > 0,
      )
    : [];
  const singleTargetAgentId =
    targetAgentIds.length === 1 ? targetAgentIds[0] : undefined;
  const lifecycle =
    typeof toolCallId === "string"
      ? index.lifecycleByParentToolCallId.get(toolCallId)
      : undefined;
  const agentId =
    lifecycle?.data?.subagent_id ??
    output?.agent_id ??
    output?.target_agent_id ??
    input?.target_agent_id ??
    singleTargetAgentId;
  const legacyTitle =
    input?.profile_input?.candidate?.title ??
    input?.objective ??
    "Delegated task";
  const agentName =
    lifecycle?.data?.agent_name ??
    output?.name ??
    output?.target_agent_name ??
    output?.agent_name ??
    input?.name ??
    (agentId ? index.nameByAgentId.get(agentId) : undefined) ??
    (type === "tool-cancel_agent" ? agentId : undefined) ??
    (type === "tool-delegate_task"
      ? legacyTitle
      : type === "tool-list_agents"
        ? "Subagents"
        : "Subagent");
  const parentMessageId = lifecycle?.data?.parent_message_id ?? message.id;
  const isLegacy =
    type === "tool-delegate_task" && input?.profile_input !== undefined;
  const isCreate =
    type === "tool-create_agent" ||
    (type === "tool-delegate_task" && !isLegacy);
  const isContinue = type === "tool-continue_agent";
  const isList = type === "tool-list_agents";
  const isSend = type === "tool-send_message_to_agent";
  const isWait = type === "tool-wait_for_agents";
  const isCancel = type === "tool-cancel_agent";
  const visualSeed = isCreate
    ? toolCallId
    : (creationToolCallIdForAgent(index, agentId, agentName) ??
      agentId ??
      toolCallId);
  const hasChildLifecycle = Boolean(lifecycle?.data?.subagent_id);
  const failed = Boolean(errorText) || output?.success === false;
  const legacyCanOpen =
    !errorText && (output?.status !== "failed" || hasChildLifecycle);
  const canOpenSidebar =
    state !== "input-streaming" &&
    (isLegacy
      ? legacyCanOpen
      : hasChildLifecycle ||
        (isCreate && output?.success === true) ||
        (isList && output?.success === true) ||
        ((isSend || isWait || isCancel || isContinue) &&
          output?.success === true &&
          agentId));
  const waiting =
    state === "input-streaming" ||
    (state === "input-available" && status === "streaming");

  let action: string;
  let suffix: string | undefined;
  let showAsChip = false;
  if (isCreate) {
    suffix = failed
      ? "failed to start"
      : waiting
        ? "starting"
        : "started working";
    action = `${agentName} ${suffix}`;
    showAsChip = true;
  } else if (isContinue) {
    suffix = failed ? "resume failed" : waiting ? "resuming" : "resumed";
    action = `${agentName} ${suffix}`;
    showAsChip = true;
  } else if (isList) {
    action = waiting
      ? "Checking subagents"
      : failed
        ? "Could not list subagents"
        : formatSubagentCountSummary(output?.agents);
  } else if (isSend) {
    suffix = failed ? "update failed" : waiting ? "updating" : "updated";
    action = `${agentName} ${suffix}`;
    showAsChip = true;
  } else if (isWait) {
    const terminalStatus = output?.result?.status ?? lifecycle?.data?.status;
    if (waiting) {
      const singleTargetAgentName = singleTargetAgentId
        ? index.nameByAgentId.get(singleTargetAgentId)
        : undefined;
      action = singleTargetAgentName
        ? `Waiting for ${singleTargetAgentName}`
        : singleTargetAgentId
          ? "Waiting for subagent"
          : "Waiting for subagents";
    } else if (output?.wait_outcome === "progress") {
      action = "Subagent progress received";
    } else if (output?.wait_outcome === "targets_not_found") {
      action = "Subagent targets not found";
    } else if (output?.wait_outcome === "timeout") {
      action = "Subagents still working";
    } else if (output?.wait_outcome === "no_active_agents") {
      action = "No active subagents";
    } else if (failed) {
      action = "Could not wait for subagents";
    } else if (state === "input-available" || state === "input-streaming") {
      action = "Subagent wait interrupted";
    } else {
      suffix =
        terminalStatus && terminalStatus !== "completed"
          ? terminalStatus.replaceAll("_", " ")
          : "finished";
      action = `${agentName} ${suffix}`;
      showAsChip = Boolean(agentId);
    }
  } else if (isCancel) {
    suffix = failed ? "cancel failed" : waiting ? "canceling" : "canceled";
    action = `${agentName} ${suffix}`;
    showAsChip = true;
  } else {
    action =
      output?.status && output.status !== "completed"
        ? `${agentName} failed`
        : output?.status === "completed"
          ? `${agentName} completed`
          : waiting
            ? `${agentName} working`
            : errorText
              ? `${agentName} failed`
              : agentName;
  }

  return {
    action,
    agentId,
    agentName,
    canOpenSidebar,
    parentMessageId,
    showAsChip,
    sidebarContent: {
      kind: "subagents",
      parentMessageId,
      toolCallId,
      ...(!isLegacy && !isList && agentId
        ? { selectedSubagentId: agentId }
        : {}),
    },
    suffix,
    toolCallId,
    visualSeed,
    waiting,
  };
};

const SubagentChip = ({
  presentation,
  visualIndex,
}: {
  presentation: SubagentPresentation;
  visualIndex: number;
}) => {
  const { agentName, canOpenSidebar, toolCallId, waiting } = presentation;
  const sidebarContent = useStableSubagentSidebarContent(
    presentation.sidebarContent,
  );
  const { handleOpenInSidebar, handleKeyDown } = useToolSidebar({
    toolCallId,
    content: sidebarContent,
    typeGuard: isSidebarSubagents,
  });
  const visual = SUBAGENT_VISUALS[visualIndex];
  const label = waiting ? <Shimmer>{agentName}</Shimmer> : agentName;
  const className =
    "not-prose inline-flex h-9 min-w-0 max-w-64 items-center gap-2 rounded-full border border-border bg-muted/20 px-3 text-[13px] font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";
  const content = (
    <>
      <span
        className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full ${visual.iconSurfaceClassName}`}
        aria-hidden="true"
      >
        <visual.Icon className={`size-3.5 ${visual.iconClassName}`} />
      </span>
      <span className="min-w-0 truncate">{label}</span>
    </>
  );

  if (!canOpenSidebar) {
    return (
      <span
        className={className}
        data-subagent-visual={visualIndex}
        title={agentName}
      >
        {content}
      </span>
    );
  }

  return (
    <button
      type="button"
      className={`${className} cursor-pointer hover:bg-muted/40`}
      data-subagent-visual={visualIndex}
      onClick={handleOpenInSidebar}
      onKeyDown={handleKeyDown}
      aria-label={`Open ${agentName} in sidebar`}
      title={agentName}
    >
      {content}
    </button>
  );
};

const SubagentFallback = ({
  presentation,
}: {
  presentation: SubagentPresentation;
}) => {
  const sidebarContent = useStableSubagentSidebarContent(
    presentation.sidebarContent,
  );
  const { handleOpenInSidebar, handleKeyDown } = useToolSidebar({
    toolCallId: presentation.toolCallId,
    content: sidebarContent,
    typeGuard: isSidebarSubagents,
  });

  return (
    <ToolBlock
      icon={<Bot aria-hidden="true" />}
      action={presentation.action}
      isShimmer={presentation.waiting}
      isClickable={Boolean(presentation.canOpenSidebar)}
      onClick={handleOpenInSidebar}
      onKeyDown={handleKeyDown}
      accessibleLabel={
        presentation.canOpenSidebar
          ? `Open ${presentation.agentName} in sidebar`
          : presentation.action
      }
    />
  );
};

export const SubagentToolGroup = memo(function SubagentToolGroup({
  message,
  parts,
  status,
}: {
  message: UIMessage;
  parts: any[];
  status: ChatStatus;
}) {
  if (parts[0]?.type === "tool-wait_for_agents") {
    const waits = parts.filter((part) => part.type === "tool-wait_for_agents");
    const isWaitingSequence = waits.every(
      (part) =>
        part.state === "input-available" ||
        (part.state === "output-available" &&
          part.output?.success === true &&
          part.output.wait_outcome === "timeout"),
    );
    if (isWaitingSequence) {
      const presentation = presentationForPart(
        message,
        waits[waits.length - 1],
        status,
      );
      const reasoningParts = parts.filter((part) => part.type === "reasoning");
      if (reasoningParts.length === 0) {
        return <SubagentFallback presentation={presentation} />;
      }
      return (
        <details className="group/subagent-wait not-prose min-w-0">
          <summary className="inline-flex h-9 max-w-full cursor-pointer list-none items-center gap-1 rounded-[15px] border border-border bg-muted/20 px-2.5 text-[13px] text-muted-foreground hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <Bot
              className="mr-1 size-4 shrink-0 text-foreground"
              aria-hidden="true"
            />
            <span className="truncate">
              {presentation.waiting ? (
                <Shimmer>{presentation.action}</Shimmer>
              ) : (
                presentation.action
              )}
            </span>
            <ChevronDown
              className="ml-1 size-3.5 shrink-0 transition-transform group-open/subagent-wait:rotate-180"
              aria-hidden="true"
            />
          </summary>
          <div className="mt-2 space-y-2 border-l border-border pl-3">
            {reasoningParts.map((part) => {
              const partIndex =
                getSubagentMessageIndex(message.parts).partIndexByPart.get(
                  part,
                ) ?? -1;
              return partIndex < 0 ? null : (
                <ReasoningHandler
                  key={partIndex}
                  message={message}
                  partIndex={partIndex}
                  status={status}
                  suppressAutoOpenDuringStreaming
                />
              );
            })}
          </div>
        </details>
      );
    }
  }
  const messageIndex = getSubagentMessageIndex(message.parts);
  const presentations = parts.map((part) =>
    presentationForPart(message, part, status, messageIndex),
  );
  const sharedSuffix = presentations[0]?.suffix;
  const canShareRow =
    presentations.length > 0 &&
    Boolean(sharedSuffix) &&
    presentations.every(
      (presentation) =>
        presentation.showAsChip && presentation.suffix === sharedSuffix,
    );

  if (!canShareRow) {
    return (
      <div className="space-y-3">
        {parts.map((part) => (
          <SubagentToolHandler
            key={part.toolCallId}
            message={message}
            part={part}
            status={status}
          />
        ))}
      </div>
    );
  }

  return (
    <SubagentChipRow
      presentations={presentations}
      sharedSuffix={sharedSuffix!}
    />
  );
});

const SubagentChipRow = ({
  presentations,
  sharedSuffix,
}: {
  presentations: SubagentPresentation[];
  sharedSuffix: string;
}) => {
  const visualIndexes = assignVisualIndexes(presentations);
  return (
    <div
      className="not-prose flex min-w-0 flex-wrap items-center gap-2"
      role="group"
      aria-label={`${presentations.map(({ agentName }) => agentName).join(", ")} ${sharedSuffix}`}
    >
      {presentations.map((presentation, index) => (
        <SubagentChip
          key={presentation.toolCallId}
          presentation={presentation}
          visualIndex={visualIndexes[index]}
        />
      ))}
      <span className="text-[13px] text-muted-foreground">{sharedSuffix}</span>
    </div>
  );
};

export const SubagentToolHandler = memo(function SubagentToolHandler({
  message,
  part,
  status,
}: {
  message: UIMessage;
  part: any;
  status: ChatStatus;
}) {
  const presentation = presentationForPart(message, part, status);
  if (presentation.showAsChip && presentation.suffix) {
    return (
      <SubagentChipRow
        presentations={[presentation]}
        sharedSuffix={presentation.suffix}
      />
    );
  }
  return <SubagentFallback presentation={presentation} />;
});
