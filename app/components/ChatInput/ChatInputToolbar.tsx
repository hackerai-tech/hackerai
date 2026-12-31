"use client";

import {
  AttachmentButton,
  type AttachmentButtonProps,
} from "@/app/components/AttachmentButton";
import { Button } from "@/components/ui/button";
import { SandboxSelector } from "@/app/components/SandboxSelector";
import { ChatModeSelector } from "./ChatModeSelector";
import { ModelSelector } from "@/app/components/ModelSelector";
import { AgentPermissionSelector } from "@/app/components/AgentPermissionSelector";
import {
  SubmitStopButton,
  type SubmitStopButtonProps,
} from "./SubmitStopButton";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import { FreeAskComputerActivation } from "./FreeAskComputerActivation";
import {
  ChatContextDetails,
  type ContextMeterData,
} from "@/app/components/ChatContextDetails";

export interface ChatInputToolbarProps extends SubmitStopButtonProps {
  /** This existing Agent chat's context; shown only when opted in. */
  contextMeter?: ContextMeterData;
  attachmentsDisabled?: boolean;
  replyBack?: { onClick: () => void; disabled: boolean };
  goalControl?: React.ReactNode;
  savedLoginControl?: React.ReactNode;
  taskNetworkControl?: React.ReactNode;
  goalMenu?: AttachmentButtonProps["goalMenu"];
  taskNetwork?: AttachmentButtonProps["taskNetwork"];
  onAttachClick: AttachmentButtonProps["onAttachClick"];
  /** The environment is chosen only before a chat's first message. */
  showSandboxSelector?: boolean;
}

export function ChatInputToolbar({
  contextMeter,
  goalControl,
  savedLoginControl,
  taskNetworkControl,
  replyBack,
  goalMenu,
  taskNetwork,
  onAttachClick,
  attachmentsDisabled = false,
  showSandboxSelector = false,
  chatMode,
  isOnline = true,
  ...submitStopProps
}: ChatInputToolbarProps) {
  const {
    chatModeAccessResolved,
    freeDesktopAgentOnlyActive,
    hasLocalSandbox,
    paidAgentOnlyActive,
    sandboxPreference,
    selectedModel,
    setSandboxPreference,
    setSelectedModel,
    subscription,
  } = useGlobalStateCoreCompat();
  const { user } = useAuth();
  const showContextMeter = Boolean(
    contextMeter &&
    user &&
    isAgentMode(chatMode) &&
    !submitStopProps.isReplyingToAgent,
  );
  const showChatModeSelector = Boolean(
    user &&
    chatModeAccessResolved &&
    !paidAgentOnlyActive &&
    !freeDesktopAgentOnlyActive,
  );
  const showFreeAskComputerActivation = Boolean(
    chatModeAccessResolved &&
    user &&
    subscription === "free" &&
    chatMode === "ask" &&
    !hasLocalSandbox,
  );

  return (
    <div className="flex min-w-0 shrink-0 items-center gap-1 px-3 min-[360px]:gap-2">
      <div
        className="@container/toolbar-controls flex min-w-0 flex-1 items-center gap-1 overflow-hidden min-[360px]:gap-2 md:flex-wrap"
        data-testid="chat-input-toolbar-controls"
      >
        {submitStopProps.isReplyingToAgent ? (
          replyBack && (
            <Button
              type="button"
              variant="ghost"
              className="h-11 rounded-full px-3 text-sm sm:h-8"
              {...replyBack}
            >
              Back
            </Button>
          )
        ) : (
          <>
            <div className="shrink-0">
              <AttachmentButton
                goalMenu={goalMenu}
                taskNetwork={taskNetwork}
                onAttachClick={onAttachClick}
                disabled={!isOnline || attachmentsDisabled}
              />
            </div>
            {user && isAgentMode(chatMode) ? (
              <div
                className="shrink-0 md:hidden"
                data-testid="chat-input-mobile-permission"
              >
                <AgentPermissionSelector
                  analyticsSurface="chat_input"
                  iconOnly
                />
              </div>
            ) : null}
            {showChatModeSelector ? (
              <ChatModeSelector className="shrink-0" />
            ) : null}
            {showFreeAskComputerActivation ? (
              <FreeAskComputerActivation />
            ) : null}
            {user && isAgentMode(chatMode) ? (
              <>
                <div
                  className="hidden min-w-20 max-w-max flex-1 md:block"
                  data-testid="chat-input-desktop-permission"
                >
                  <AgentPermissionSelector analyticsSurface="chat_input" />
                </div>
                {showSandboxSelector ? (
                  <div
                    className="hidden min-w-16 max-w-max flex-1 md:block"
                    data-testid="chat-input-desktop-sandbox"
                  >
                    <SandboxSelector
                      value={sandboxPreference}
                      onChange={setSandboxPreference}
                      size="toolbar"
                    />
                  </div>
                ) : null}
              </>
            ) : null}
            {savedLoginControl}
            {taskNetworkControl}
            {goalControl}
          </>
        )}
      </div>
      <div
        className="flex shrink-0 items-center gap-1 min-[360px]:gap-2.5"
        data-testid="chat-input-primary-actions"
      >
        {showContextMeter && contextMeter ? (
          <ChatContextDetails
            // A different chat never inherits an open popover or hint.
            key={contextMeter.chatId}
            snapshot={contextMeter.snapshot}
            completedCompactions={contextMeter.completedCompactions}
          />
        ) : null}
        {user && !submitStopProps.isReplyingToAgent ? (
          <ModelSelector
            value={selectedModel}
            onChange={setSelectedModel}
            mode={chatMode}
          />
        ) : null}
        <SubmitStopButton
          {...submitStopProps}
          chatMode={chatMode}
          isPaid={subscription !== "free"}
          useNeutralAgentStyle={freeDesktopAgentOnlyActive}
          isOnline={isOnline}
        />
      </div>
    </div>
  );
}
