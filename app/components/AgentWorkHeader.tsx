"use client";

import { memo, useState } from "react";
import type {
  KeyboardEventHandler,
  MouseEventHandler,
  PointerEventHandler,
  TouchEventHandler,
} from "react";
import { ChevronRightIcon } from "lucide-react";
import { formatDuration } from "@/components/ai-elements/worked-for";
import { useVisibleSecondTick } from "@/lib/utils/visual-activity";

type AgentWorkHeaderProps = {
  canToggle: boolean;
  durationMs?: number;
  expanded: boolean;
  isTiming: boolean;
  messageId: string;
  onCaptureScroll: (target: EventTarget | null) => void;
  onToggle: (messageId: string, nextExpanded: boolean) => void;
  startedAt?: number;
};

export const AgentWorkHeader = memo(function AgentWorkHeader({
  canToggle,
  durationMs,
  expanded,
  isTiming,
  messageId,
  onCaptureScroll,
  onToggle,
  startedAt,
}: AgentWorkHeaderProps) {
  const now = useVisibleSecondTick(isTiming);
  const hasValidStartedAt =
    typeof startedAt === "number" && Number.isFinite(startedAt);
  const [fallbackStartedAt, setFallbackStartedAt] = useState<number | null>(
    () => (isTiming && !hasValidStartedAt ? Date.now() : null),
  );
  if (isTiming && !hasValidStartedAt && fallbackStartedAt === null) {
    setFallbackStartedAt(() => Date.now());
  } else if ((!isTiming || hasValidStartedAt) && fallbackStartedAt !== null) {
    setFallbackStartedAt(null);
  }
  const effectiveStartedAt = hasValidStartedAt
    ? startedAt
    : (fallbackStartedAt ?? now);
  const elapsedMs = isTiming ? Math.max(0, now - effectiveStartedAt) : 0;

  const label = isTiming
    ? `Working for ${formatDuration(elapsedMs)}`
    : typeof durationMs === "number" && durationMs > 0
      ? `Worked for ${formatDuration(durationMs)}`
      : "Worked";
  const handlePointerDown: PointerEventHandler<HTMLButtonElement> = (event) => {
    if (canToggle && !event.defaultPrevented) {
      onCaptureScroll(event.currentTarget);
    }
  };
  const handleTouchStart: TouchEventHandler<HTMLButtonElement> = (event) => {
    if (canToggle && !event.defaultPrevented) {
      onCaptureScroll(event.currentTarget);
    }
  };
  const handleKeyDown: KeyboardEventHandler<HTMLButtonElement> = (event) => {
    if (
      canToggle &&
      !event.defaultPrevented &&
      (event.key === "Enter" || event.key === " ")
    ) {
      onCaptureScroll(event.currentTarget);
    }
  };
  const handleClick: MouseEventHandler<HTMLButtonElement> = (event) => {
    if (!canToggle || event.defaultPrevented) return;

    onCaptureScroll(event.currentTarget);
    onToggle(messageId, !expanded);
  };

  return (
    <button
      type="button"
      disabled={!canToggle}
      aria-expanded={canToggle ? expanded : undefined}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      onPointerDown={handlePointerDown}
      onTouchStart={handleTouchStart}
      className={`flex w-full items-center gap-2 border-b border-border pb-3 text-left text-sm text-muted-foreground transition-colors ${
        canToggle ? "hover:text-foreground" : "cursor-default"
      }`}
    >
      <span>{label}</span>
      {canToggle && (
        <ChevronRightIcon
          className={`size-4 transition-transform duration-150 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none ${
            expanded ? "rotate-90" : ""
          }`}
          aria-hidden="true"
        />
      )}
    </button>
  );
});
