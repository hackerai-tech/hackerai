import React, { memo, useMemo } from "react";
import { Globe } from "lucide-react";
import ToolBlock from "@/components/ui/tool-block";
import { isUserStoppedToolError } from "@/lib/chat/tool-abort-utils";
import {
  buildBrowserHandoffSidebarContent,
  buildProtectedBrowserSidebarContent,
  getBrowserHandoffDisplay,
  getProtectedBrowserDisplay,
  type BrowserToolPartLike,
} from "@/lib/utils/protected-browser-display";
import { isSidebarTerminal, type ChatStatus } from "@/types/chat";
import { useToolSidebar } from "../../hooks/useToolSidebar";
import { getTerminalExecutionPhase } from "./shell-tool-utils";

interface BrowserToolHandlerProps {
  part: BrowserToolPartLike;
  status: ChatStatus;
}

export const BrowserToolHandler = memo(function BrowserToolHandler({
  part,
  status,
}: BrowserToolHandlerProps) {
  const { toolCallId = "", state, errorText } = part;
  const isHandoff = part.type === "tool-browser_handoff";
  const isRunActive = status === "streaming" || status === "submitted";
  const executionPhase = getTerminalExecutionPhase({
    toolState: state,
    errorText,
    isRunActive,
  });
  const isExecuting = executionPhase === "executing";

  const sidebarContent = useMemo(
    () =>
      isHandoff
        ? buildBrowserHandoffSidebarContent(part, isRunActive)
        : buildProtectedBrowserSidebarContent(part, isRunActive),
    [isHandoff, part, isRunActive],
  );

  const { handleOpenInSidebar, handleKeyDown } = useToolSidebar({
    toolCallId,
    content: sidebarContent,
    typeGuard: isSidebarTerminal,
  });

  const icon = <Globe aria-hidden="true" />;

  if (state === "input-streaming") {
    if (status !== "streaming") return null;
    return (
      <ToolBlock
        key={toolCallId}
        icon={icon}
        action={isHandoff ? "Preparing browser handoff" : "Using browser"}
        isShimmer
      />
    );
  }

  if (state === "output-error") {
    const stopped = isUserStoppedToolError(errorText);
    const display = isHandoff
      ? getBrowserHandoffDisplay(part, false)
      : getProtectedBrowserDisplay(part, false);
    return (
      <ToolBlock
        key={toolCallId}
        icon={icon}
        action={
          isHandoff
            ? stopped
              ? "Browser handoff stopped"
              : "Browser handoff failed"
            : stopped
              ? "Browser action stopped"
              : "Browser action failed"
        }
        target={display.target}
        isClickable={!!sidebarContent}
        onClick={handleOpenInSidebar}
        onKeyDown={handleKeyDown}
      />
    );
  }

  if (state === "input-available") {
    const display = isHandoff
      ? getBrowserHandoffDisplay(part, isExecuting)
      : getProtectedBrowserDisplay(part, isExecuting);
    return (
      <ToolBlock
        key={toolCallId}
        icon={icon}
        action={
          executionPhase === "interrupted"
            ? isHandoff
              ? "Browser handoff interrupted"
              : "Browser action interrupted"
            : display.action
        }
        target={display.target}
        isShimmer={executionPhase !== "interrupted" && isRunActive}
        isClickable={!!sidebarContent}
        onClick={handleOpenInSidebar}
        onKeyDown={handleKeyDown}
      />
    );
  }

  if (state === "output-available") {
    const display = isHandoff
      ? getBrowserHandoffDisplay(part, false)
      : getProtectedBrowserDisplay(part, false);
    return (
      <ToolBlock
        key={toolCallId}
        icon={icon}
        action={display.action}
        target={display.target}
        isClickable={!!sidebarContent}
        onClick={handleOpenInSidebar}
        onKeyDown={handleKeyDown}
      />
    );
  }

  return null;
});
