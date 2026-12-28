"use client";

import { memo, useMemo, useState } from "react";
import { UIMessage } from "@ai-sdk/react";
import type { ChatStatus } from "@/types";
import { MemoizedMarkdown } from "./MemoizedMarkdown";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";

type ReasoningHandlerProps = {
  message: UIMessage;
  partIndex: number;
  status: ChatStatus;
  isLastMessage?: boolean;
  keepLatestOpenDuringStreaming?: boolean;
  suppressAutoOpenDuringStreaming?: boolean;
  deferCollapseUntilParent?: boolean;
};

const LONG_REASONING_THRESHOLD = 12_000;
const LONG_REASONING_TAIL_LENGTH = 6_000;
// Start the preview at a line boundary only when the lines after it still
// fill this much of the tail; otherwise one long paragraph would collapse it.
const MIN_LINE_ALIGNED_TAIL_LENGTH = LONG_REASONING_TAIL_LENGTH / 2;

const getReasoningTail = (content: string): string => {
  // Drop a leading low surrogate so the cut never leaves half an emoji.
  const tail = content
    .slice(-LONG_REASONING_TAIL_LENGTH)
    .replace(/^[\uDC00-\uDFFF]/, "");
  const firstNewline = tail.indexOf("\n");
  if (firstNewline < 0) return tail;

  const lineAlignedTail = tail.slice(firstNewline + 1);
  return lineAlignedTail.length >= MIN_LINE_ALIGNED_TAIL_LENGTH
    ? lineAlignedTail
    : tail;
};

const ReasoningBody = memo(function ReasoningBody({
  content,
  isStreamingMessage,
}: {
  content: string;
  isStreamingMessage: boolean;
}) {
  const [showFullReasoning, setShowFullReasoning] = useState(false);
  const isLongReasoning = content.length > LONG_REASONING_THRESHOLD;
  const showBoundedPreview =
    isLongReasoning && (isStreamingMessage || !showFullReasoning);

  if (!showBoundedPreview) {
    return <MemoizedMarkdown content={content} />;
  }

  return (
    <div className="space-y-2" data-testid="long-reasoning-preview">
      <p className="text-xs text-muted-foreground/80">
        {isStreamingMessage
          ? "Showing the latest reasoning while it runs to keep the chat responsive."
          : "Showing the latest section of this long reasoning to keep the chat responsive."}
      </p>
      <div
        className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
        data-testid="long-reasoning-preview-body"
      >
        {getReasoningTail(content)}
      </div>
      {!isStreamingMessage && (
        <button
          type="button"
          className="text-xs text-foreground/80 underline-offset-4 hover:text-foreground hover:underline"
          onClick={() => setShowFullReasoning(true)}
        >
          Show full reasoning
        </button>
      )}
    </div>
  );
});

const collectReasoningText = (
  parts: UIMessage["parts"],
  startIndex: number,
): string => {
  const first = parts[startIndex];
  if (first?.type !== "reasoning") return "";
  if (parts[startIndex + 1]?.type !== "reasoning") {
    return first.text ?? "";
  }
  const collected: string[] = [first.text ?? ""];
  for (let i = startIndex + 1; i < parts.length; i++) {
    const part = parts[i];
    if (part?.type === "reasoning") {
      collected.push(part.text ?? "");
    } else {
      break;
    }
  }
  return collected.join("");
};

const findReasoningBlockEnd = (
  parts: UIMessage["parts"],
  startIndex: number,
): number => {
  let endIndex = startIndex;
  while (parts[endIndex + 1]?.type === "reasoning") {
    endIndex++;
  }
  return endIndex;
};

const isReasoningBlockAtMessageTail = (
  parts: UIMessage["parts"],
  startIndex: number,
): boolean => findReasoningBlockEnd(parts, startIndex) === parts.length - 1;

// Hoist regex outside component to avoid recreation
const REDACTED_PATTERN = /^(\[REDACTED\])+$/;

const isVisibleReasoningText = (text: string): boolean => {
  const trimmed = text.trim();
  return (
    trimmed.length > 0 &&
    (trimmed.charCodeAt(0) !== 91 /* '[' */ || !REDACTED_PATTERN.test(trimmed))
  );
};

type CachedLatestReasoningEntry = {
  length: number;
  lastPart: unknown;
  lastText: unknown;
  latestBlockStart: number;
};

const latestVisibleReasoningCache = new WeakMap<
  UIMessage["parts"],
  CachedLatestReasoningEntry
>();

export const findLatestVisibleReasoningBlockStart = (
  parts: UIMessage["parts"],
): number => {
  const len = parts.length;
  if (len === 0) return -1;
  const lastPart = parts[len - 1];
  const lastText = lastPart?.type === "reasoning" ? lastPart.text : undefined;
  const cached = latestVisibleReasoningCache.get(parts);
  if (
    cached &&
    cached.length === len &&
    cached.lastPart === lastPart &&
    cached.lastText === lastText
  ) {
    return cached.latestBlockStart;
  }

  let latestBlockStart = -1;
  for (let index = len - 1; index >= 0; index--) {
    if (parts[index]?.type !== "reasoning") continue;
    let blockStart = index;
    while (blockStart > 0 && parts[blockStart - 1]?.type === "reasoning") {
      blockStart--;
    }
    if (isVisibleReasoningText(collectReasoningText(parts, blockStart))) {
      latestBlockStart = blockStart;
      break;
    }
    index = blockStart;
  }

  latestVisibleReasoningCache.set(parts, {
    length: len,
    lastPart,
    lastText,
    latestBlockStart,
  });
  return latestBlockStart;
};

// Custom comparison for reasoning handler
function areReasoningPropsEqual(
  prev: ReasoningHandlerProps,
  next: ReasoningHandlerProps,
): boolean {
  if (prev.status !== next.status) return false;
  if (prev.isLastMessage !== next.isLastMessage) return false;
  if (prev.keepLatestOpenDuringStreaming !== next.keepLatestOpenDuringStreaming)
    return false;
  if (
    prev.suppressAutoOpenDuringStreaming !==
    next.suppressAutoOpenDuringStreaming
  )
    return false;
  if (prev.deferCollapseUntilParent !== next.deferCollapseUntilParent)
    return false;
  if (prev.partIndex !== next.partIndex) return false;
  // Compare parts length and relevant reasoning content
  if (prev.message.parts.length !== next.message.parts.length) return false;
  // Compare the reasoning part text directly
  const prevPart = prev.message.parts[prev.partIndex];
  const nextPart = next.message.parts[next.partIndex];
  if (prevPart?.type !== nextPart?.type) return false;
  if (prevPart?.type === "reasoning" && nextPart?.type === "reasoning") {
    return (
      collectReasoningText(prev.message.parts, prev.partIndex) ===
        collectReasoningText(next.message.parts, next.partIndex) &&
      findLatestVisibleReasoningBlockStart(prev.message.parts) ===
        findLatestVisibleReasoningBlockStart(next.message.parts) &&
      isReasoningBlockAtMessageTail(prev.message.parts, prev.partIndex) ===
        isReasoningBlockAtMessageTail(next.message.parts, next.partIndex)
    );
  }
  return true;
}

export const ReasoningHandler = memo(function ReasoningHandler({
  message,
  partIndex,
  status,
  isLastMessage,
  keepLatestOpenDuringStreaming = false,
  suppressAutoOpenDuringStreaming = false,
  deferCollapseUntilParent = false,
}: ReasoningHandlerProps) {
  // Memoize parts array reference to avoid recreation
  const parts = useMemo(
    () => (Array.isArray(message.parts) ? message.parts : []),
    [message.parts],
  );
  const currentPart = parts[partIndex];
  const previousPart = parts[partIndex - 1];
  const isPreviousReasoning = previousPart?.type === "reasoning";

  // Memoize combined text collection - only recompute when parts or index changes
  const combined = useMemo(() => {
    if (currentPart?.type !== "reasoning") return "";
    if (isPreviousReasoning) return "";
    return collectReasoningText(parts, partIndex);
  }, [parts, partIndex, currentPart?.type, isPreviousReasoning]);

  // Early return for non-reasoning parts
  if (currentPart?.type !== "reasoning") return null;

  // Skip if previous part is also reasoning (avoid duplicate renders)
  if (isPreviousReasoning) return null;

  // Don't show reasoning if empty or only contains redacted provider-private reasoning.
  if (!combined || REDACTED_PATTERN.test(combined.trim())) return null;

  const isStreamingMessage = status === "streaming" && Boolean(isLastMessage);
  const isLatestVisibleReasoningBlock =
    partIndex === findLatestVisibleReasoningBlockStart(parts);
  const isReasoningBlockAtTail = isReasoningBlockAtMessageTail(
    parts,
    partIndex,
  );
  const isActivelyReasoning =
    isStreamingMessage &&
    isLatestVisibleReasoningBlock &&
    isReasoningBlockAtTail;
  const autoOpen =
    !suppressAutoOpenDuringStreaming &&
    isStreamingMessage &&
    (keepLatestOpenDuringStreaming
      ? isLatestVisibleReasoningBlock
      : isReasoningBlockAtTail);
  const collapseWhenInactive = isStreamingMessage || !deferCollapseUntilParent;

  return (
    <Reasoning
      className="w-full"
      isStreaming={autoOpen}
      isActive={isActivelyReasoning}
      collapseWhenInactive={collapseWhenInactive}
    >
      <ReasoningTrigger />
      {combined && (
        <ReasoningContent>
          <ReasoningBody
            content={combined}
            isStreamingMessage={isStreamingMessage}
          />
        </ReasoningContent>
      )}
    </Reasoning>
  );
}, areReasoningPropsEqual);
