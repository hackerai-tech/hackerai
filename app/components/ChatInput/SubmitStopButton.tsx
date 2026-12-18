"use client";

import { Button } from "@/components/ui/button";
import { TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { ArrowUp, CornerUpRight, ListPlus, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { isAlternateSubmit } from "@/lib/chat/follow-up-behavior";
import { useShortcutPlatform } from "@/hooks/use-shortcut-platform";
import {
  formatShortcut,
  hasOpenShortcutOverlay,
  isShortcutTargetBlocked,
  matchesShortcut,
} from "@/lib/keyboard-shortcuts";
import type { ChatStatus } from "@/types";
import type { ChatMode, QueueBehavior } from "@/types/chat";
import type { UploadedFileState } from "@/types/file";

const BASE_BUTTON_CLASSES = "rounded-full p-0 w-8 h-8 min-w-0";

const FOLLOW_UP_ACTIONS: Record<
  QueueBehavior,
  { label: string; verb: string; Icon: typeof ArrowUp }
> = {
  steer: { label: "Steer message", verb: "steer", Icon: CornerUpRight },
  queue: { label: "Queue message", verb: "queue", Icon: ListPlus },
  "stop-and-send": {
    label: "Stop and send message",
    verb: "stop and send",
    Icon: ArrowUp,
  },
};

const FREE_STOP_BUTTON_VARIANT_CLASSES: Record<ChatMode, string> = {
  agent:
    "bg-red-500/10 hover:bg-red-500/20 text-red-700 dark:bg-red-400/10 dark:hover:bg-red-400/20 dark:text-red-400 focus-visible:ring-red-500",
  ask: "bg-muted hover:bg-muted/70 text-foreground",
};

const PAID_STOP_BUTTON_VARIANT_CLASSES: Record<ChatMode, string> = {
  agent: "bg-muted hover:bg-muted/70 text-foreground",
  ask: "bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:bg-emerald-400/10 dark:hover:bg-emerald-400/20 dark:text-emerald-400 focus-visible:ring-emerald-500",
};

function getStopButtonVariantClasses(
  mode: ChatMode,
  isPaid: boolean,
  useNeutralAgentStyle: boolean,
): string {
  const modeVariantClasses =
    isPaid || (mode === "agent" && useNeutralAgentStyle)
      ? PAID_STOP_BUTTON_VARIANT_CLASSES
      : FREE_STOP_BUTTON_VARIANT_CLASSES;
  return modeVariantClasses[mode] ?? modeVariantClasses.ask;
}

function getSubmitButtonVariantClasses(
  mode: ChatMode,
  isPaid: boolean,
  useNeutralAgentStyle: boolean,
): string {
  if (!isPaid && mode === "agent" && !useNeutralAgentStyle) {
    return "bg-red-500/10 hover:bg-red-500/20 text-red-700 dark:bg-red-400/10 dark:hover:bg-red-400/20 dark:text-red-400 focus-visible:ring-red-500";
  }
  if (isPaid && mode === "ask") {
    return "bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:bg-emerald-400/10 dark:hover:bg-emerald-400/20 dark:text-emerald-400 focus-visible:ring-emerald-500";
  }
  return "";
}

function getSendButtonTooltip(
  isOnline: boolean,
  hasFileErrors: boolean,
  isUploading: boolean,
  sendDisabledReason?: string,
  pausesGoal = false,
): string {
  if (sendDisabledReason) return sendDisabledReason;
  if (!isOnline) return "Reconnect to send";
  if (hasFileErrors) return "Remove failed files to send";
  if (isUploading) return "File upload pending";
  return pausesGoal ? "Send message and pause goal (⏎)" : "Send (⏎)";
}

export interface SubmitStopButtonProps {
  isGenerating: boolean;
  allowSendWhileGenerating?: boolean;
  pausesGoal?: boolean;
  hideStop: boolean;
  onStop: () => void;
  onSubmit: (e: React.FormEvent) => void | Promise<void>;
  status: ChatStatus;
  isUploadingFiles: boolean;
  input: string;
  uploadedFiles: UploadedFileState[];
  chatMode: ChatMode;
  isPaid?: boolean;
  useNeutralAgentStyle?: boolean;
  isOnline?: boolean;
  sendDisabledReason?: string;
  isReplyingToAgent?: boolean;
  replyActionLabel?: string;
  followUp?: { primary: QueueBehavior; alternate: QueueBehavior };
}

export function SubmitStopButton({
  isGenerating,
  allowSendWhileGenerating = false,
  pausesGoal = false,
  hideStop,
  onStop,
  onSubmit,
  status,
  isUploadingFiles,
  input,
  uploadedFiles,
  chatMode,
  isPaid = false,
  useNeutralAgentStyle = false,
  isOnline = true,
  sendDisabledReason,
  isReplyingToAgent = false,
  replyActionLabel = "Submit answer",
  followUp,
}: SubmitStopButtonProps) {
  const isMac = useShortcutPlatform();
  const hasDraft = input.trim().length > 0 || uploadedFiles.length > 0;
  // A blocked draft keeps Stop reachable instead of a dead button.
  const showFollowUp =
    followUp &&
    hasDraft &&
    !sendDisabledReason &&
    isOnline &&
    !isUploadingFiles;

  const canAlternate = followUp?.primary !== followUp?.alternate;
  const [alternateHeld, setAlternateHeld] = useState(false);
  useEffect(() => {
    if (!canAlternate) return;
    const update = (event: KeyboardEvent) =>
      setAlternateHeld(isAlternateSubmit(event));
    const release = () => setAlternateHeld(false);
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", update);
      window.removeEventListener("keyup", update);
      window.removeEventListener("blur", release);
      release();
    };
  }, [canAlternate]);

  useEffect(() => {
    if ((!isGenerating && !isReplyingToAgent) || hideStop) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        matchesShortcut(event, "stop", isMac) &&
        !isShortcutTargetBlocked(event) &&
        !hasOpenShortcutOverlay() &&
        !(
          isReplyingToAgent &&
          (window.getSelection()?.toString() ||
            (event.target instanceof Element &&
              event.target.closest("input, textarea, [contenteditable=true]")))
        ) &&
        !document.querySelector('[data-shortcuts-scope="navigation"]')
      ) {
        event.preventDefault();
        onStop();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isGenerating, isReplyingToAgent, hideStop, isMac, onStop]);

  const containerClass = "flex gap-2 shrink-0 items-center ml-auto";

  if (showFollowUp) {
    const primaryAction = FOLLOW_UP_ACTIONS[followUp.primary];
    const alternateAction = FOLLOW_UP_ACTIONS[followUp.alternate];
    const shownAction = alternateHeld ? alternateAction : primaryAction;
    const modifier = isMac ? "⌘" : "Ctrl";
    // The modifier may have been pressed while another window had focus.
    const syncModifier = (event: React.MouseEvent) =>
      setAlternateHeld(isAlternateSubmit(event));

    return (
      <div className={containerClass}>
        <TooltipPrimitive.Root>
          <TooltipTrigger asChild>
            <Button
              type="button"
              onMouseEnter={syncModifier}
              onMouseDown={syncModifier}
              // The click event carries ⌘/Ctrl to the same handler as Enter.
              onClick={(event) => void onSubmit(event)}
              variant="default"
              className={`${BASE_BUTTON_CLASSES} ${getSubmitButtonVariantClasses(chatMode, isPaid, useNeutralAgentStyle)}`}
              aria-label={shownAction.label}
            >
              <shownAction.Icon size={15} strokeWidth={3} aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            <p>
              {canAlternate
                ? `Click to ${primaryAction.verb}, ${modifier}-click or ${modifier}+Enter to ${alternateAction.verb}`
                : `${primaryAction.label} (⏎)`}
            </p>
          </TooltipContent>
        </TooltipPrimitive.Root>
      </div>
    );
  }

  const showStop = isGenerating && !hideStop;
  const showSend = !showStop || (allowSendWhileGenerating && hasDraft);

  return (
    <div className={containerClass}>
      {showStop && (
        <TooltipPrimitive.Root>
          <TooltipTrigger asChild>
            <Button
              type="button"
              onClick={onStop}
              variant="ghost"
              className={`${BASE_BUTTON_CLASSES} ${getStopButtonVariantClasses(chatMode, isPaid, useNeutralAgentStyle)}`}
              aria-label="Stop generation"
            >
              <Square className="w-[15px] h-[15px]" fill="currentColor" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            <p>Stop ({formatShortcut("stop", isMac)})</p>
          </TooltipContent>
        </TooltipPrimitive.Root>
      )}
      {showSend && (
        <form onSubmit={onSubmit}>
          <TooltipPrimitive.Root>
            <TooltipTrigger asChild>
              <div className="inline-block">
                <Button
                  type="submit"
                  disabled={
                    !!sendDisabledReason ||
                    !isOnline ||
                    (status !== "ready" &&
                      !isReplyingToAgent &&
                      !(allowSendWhileGenerating && status === "streaming")) ||
                    isUploadingFiles ||
                    (isReplyingToAgent
                      ? !input.trim() || uploadedFiles.length > 0
                      : !input.trim() && uploadedFiles.length === 0)
                  }
                  variant="default"
                  className={`${isReplyingToAgent ? "h-11 min-w-0 rounded-full px-4 text-sm sm:h-8" : BASE_BUTTON_CLASSES} ${getSubmitButtonVariantClasses(chatMode, isPaid, useNeutralAgentStyle)}`}
                  aria-label={
                    isReplyingToAgent
                      ? replyActionLabel
                      : pausesGoal
                        ? "Send message and pause goal"
                        : "Send message"
                  }
                  data-testid="send-button"
                >
                  {isReplyingToAgent ? (
                    replyActionLabel
                  ) : (
                    <ArrowUp size={15} strokeWidth={3} />
                  )}
                </Button>
              </div>
            </TooltipTrigger>
            <TooltipContent>
              <p>
                {isReplyingToAgent && !sendDisabledReason
                  ? replyActionLabel === "Next"
                    ? "Next question (⏎)"
                    : "Reply and resume (⏎)"
                  : getSendButtonTooltip(
                      isOnline,
                      uploadedFiles.some((f) => f.error),
                      isUploadingFiles,
                      sendDisabledReason,
                      pausesGoal,
                    )}
              </p>
            </TooltipContent>
          </TooltipPrimitive.Root>
        </form>
      )}
    </div>
  );
}
