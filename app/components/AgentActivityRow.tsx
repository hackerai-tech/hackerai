"use client";

import { memo, useMemo } from "react";
import { MessagePartHandler } from "./MessagePartHandler";
import { SubagentToolGroup } from "./tools/SubagentToolHandler";
import type { AgentWorkActivityPart } from "./worked-for-parts";
import type { ChatMessage, ChatStatus } from "@/types";
import type { FileDetails } from "@/types/file";

type AgentActivityRowProps = {
  deferReasoningCollapseUntilParent: boolean;
  isLastMessage: boolean;
  keepLatestReasoningOpenDuringStreaming: boolean;
  suppressReasoningAutoOpen: boolean;
  message: ChatMessage;
  part: ChatMessage["parts"][number];
  partIndex: number;
  groupedParts?: AgentWorkActivityPart[];
  sharedFileDetails?: FileDetails[];
  status: ChatStatus;
  terminalChunksByToolCallId: Map<string, readonly string[]>;
};

const EMPTY_TERMINAL_OUTPUT_MAP = new Map<string, string>();
const TERMINAL_OUTPUT_PART_TYPES = new Set([
  "data-terminal",
  "tool-shell",
  "tool-run_terminal_cmd",
  "tool-interact_terminal_session",
]);

export const AgentActivityRow = memo(function AgentActivityRow({
  deferReasoningCollapseUntilParent,
  isLastMessage,
  keepLatestReasoningOpenDuringStreaming,
  suppressReasoningAutoOpen,
  message,
  part,
  partIndex,
  groupedParts,
  sharedFileDetails,
  status,
  terminalChunksByToolCallId,
}: AgentActivityRowProps) {
  const terminalOutputByToolCallId = useMemo(() => {
    const partType = (part as { type?: unknown }).type;
    if (
      typeof partType !== "string" ||
      !TERMINAL_OUTPUT_PART_TYPES.has(partType)
    ) {
      return EMPTY_TERMINAL_OUTPUT_MAP;
    }
    const toolCallId =
      (part as { data?: { toolCallId?: unknown } }).data?.toolCallId ??
      (part as { toolCallId?: unknown }).toolCallId;
    if (typeof toolCallId !== "string") return EMPTY_TERMINAL_OUTPUT_MAP;
    const chunks = terminalChunksByToolCallId.get(toolCallId);
    if (!chunks || chunks.length === 0) return EMPTY_TERMINAL_OUTPUT_MAP;

    return new Map([[toolCallId, chunks.join("")]]);
  }, [part, terminalChunksByToolCallId]);

  const groupedPartValues = useMemo(
    () => groupedParts?.map(({ part: groupedPart }) => groupedPart),
    [groupedParts],
  );

  return (
    <div
      className="w-full min-w-0 overflow-hidden text-foreground"
      data-testid="agent-activity-row"
    >
      <div className="prose max-w-none min-w-0 overflow-hidden dark:prose-invert">
        {groupedPartValues ? (
          <SubagentToolGroup
            message={message}
            parts={groupedPartValues}
            status={status}
          />
        ) : (
          <MessagePartHandler
            message={message}
            part={part}
            partIndex={partIndex}
            status={status}
            isLastMessage={isLastMessage}
            keepLatestReasoningOpenDuringStreaming={
              keepLatestReasoningOpenDuringStreaming
            }
            suppressReasoningAutoOpen={suppressReasoningAutoOpen}
            deferReasoningCollapseUntilParent={
              deferReasoningCollapseUntilParent
            }
            terminalOutputByToolCallId={terminalOutputByToolCallId}
            sharedFileDetails={sharedFileDetails}
          />
        )}
      </div>
    </div>
  );
});
