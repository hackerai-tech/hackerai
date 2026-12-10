import type { ChatMessage } from "@/types";
import {
  getMessageNavigatorLengthBucket,
  recordMessageNavigatorNormalizationFailure,
  type MessageNavigatorNormalizationPhase,
} from "@/lib/posthog/message-navigator-diagnostics";
import type { ChatTimelineRow } from "./message-timeline-rows";

export const MESSAGE_NAVIGATOR_MIN_ITEMS = 2;
export const MESSAGE_NAVIGATOR_ITEM_SPACING = 11;
export const MESSAGE_NAVIGATOR_MAX_HEIGHT_CSS = "calc(100vh - 18rem)";
export const MESSAGE_NAVIGATOR_CONTENT_MAX_WIDTH = 768;
export const MESSAGE_NAVIGATOR_PERSISTENT_GUTTER = 48;
export const MESSAGE_NAVIGATOR_HIT_STRIP_LEFT = 12;
export const MESSAGE_NAVIGATOR_HIT_STRIP_MAX_WIDTH = 40;
export const MESSAGE_NAVIGATOR_MAX_PREVIEW_CHARS = 512;

export interface MessageNavigatorItem {
  id: string;
  rowIndex: number;
  userText: string | null;
  assistantText: string | null;
}

const previewCacheByParts = new WeakMap<ChatMessage["parts"], string | null>();

const findFirstNonWhitespaceIndex = (value: string): number => {
  for (let index = 0; index < value.length; index += 1) {
    if (!/\s/.test(value[index])) {
      return index;
    }
  }
  return -1;
};

const sliceSurrogateSafe = (
  value: string,
  start: number,
  maxLength: number,
): string => {
  let end = Math.min(value.length, start + maxLength);
  if (end < value.length && end > start) {
    const lastCodeUnit = value.charCodeAt(end - 1);
    if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(start, end);
};

const getTotalMessageTextLength = (parts: ChatMessage["parts"]): number => {
  let total = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part?.type === "text" && typeof part.text === "string") {
      total += part.text.length;
    }
  }
  return total;
};

const extractBoundedPreviewSource = (
  parts: ChatMessage["parts"],
): string | null => {
  let collected = "";
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part?.type !== "text" || !part.text) {
      continue;
    }
    const text = typeof part.text === "string" ? part.text : String(part.text);
    const remaining = MESSAGE_NAVIGATOR_MAX_PREVIEW_CHARS - collected.length;
    if (remaining <= 0) {
      break;
    }
    if (collected.length === 0) {
      const firstNonWhitespace = findFirstNonWhitespaceIndex(text);
      if (firstNonWhitespace === -1) {
        continue;
      }
      collected = sliceSurrogateSafe(text, firstNonWhitespace, remaining);
    } else {
      collected += sliceSurrogateSafe(text, 0, remaining);
    }
    if (collected.length >= MESSAGE_NAVIGATOR_MAX_PREVIEW_CHARS) {
      break;
    }
  }
  return collected.length > 0 ? collected : null;
};

const compactPreview = (
  text: string | null | undefined,
  getRawLength?: () => number,
) => {
  // Equivalent to `text?.replace(/\s+/g, " ").trim() ?? ""`, split only so a
  // failure can record which step threw.
  if (text === null || text === undefined) return null;
  let phase: MessageNavigatorNormalizationPhase = "replace_whitespace";
  try {
    const replaced = text.replace(/\s+/g, " ");
    phase = "trim_whitespace";
    const compact = replaced.trim() ?? "";
    return compact.length > 0 ? compact : null;
  } catch (error) {
    // Guarded here too: near a stack limit, even entering the recorder can
    // throw, and that must not replace the original error.
    try {
      const isString = typeof text === "string";
      const rawLength = isString
        ? (getRawLength?.() ?? text.length)
        : undefined;
      recordMessageNavigatorNormalizationFailure(
        phase,
        isString ? "string" : "other",
        rawLength !== undefined
          ? getMessageNavigatorLengthBucket(rawLength)
          : "unknown",
      );
    } catch {
      /* Rethrow the original below. */
    }
    throw error;
  }
};

const getMessagePreview = (parts: ChatMessage["parts"]): string | null => {
  if (!Array.isArray(parts) || parts.length === 0) {
    return null;
  }
  if (previewCacheByParts.has(parts)) {
    return previewCacheByParts.get(parts) ?? null;
  }
  const source = extractBoundedPreviewSource(parts);
  const preview = compactPreview(source, () =>
    getTotalMessageTextLength(parts),
  );
  previewCacheByParts.set(parts, preview);
  return preview;
};

export function deriveMessageNavigatorItems(
  messages: ReadonlyArray<ChatMessage>,
  timelineRows: ReadonlyArray<ChatTimelineRow>,
  previousItems?: ReadonlyArray<MessageNavigatorItem>,
): MessageNavigatorItem[] {
  const rowIndexByMessageId = new Map<string, number>();
  for (let index = 0; index < timelineRows.length; index += 1) {
    const row = timelineRows[index];
    if (row?.kind === "message") {
      rowIndexByMessageId.set(row.message.id, index);
    }
  }

  let previousById: Map<string, MessageNavigatorItem> | undefined;
  if (previousItems && previousItems.length > 0) {
    previousById = new Map();
    for (let index = 0; index < previousItems.length; index += 1) {
      const prevItem = previousItems[index];
      previousById.set(prevItem.id, prevItem);
    }
  }

  const items: MessageNavigatorItem[] = [];
  let allSameAsPrevious = Boolean(previousItems);

  for (
    let messageIndex = 0;
    messageIndex < messages.length;
    messageIndex += 1
  ) {
    const message = messages[messageIndex];
    if (message?.role !== "user") {
      continue;
    }

    const rowIndex = rowIndexByMessageId.get(message.id);
    if (rowIndex === undefined) {
      continue;
    }

    let lastAssistant: ChatMessage | undefined;
    for (
      let responseIndex = messageIndex + 1;
      responseIndex < messages.length;
      responseIndex += 1
    ) {
      const response = messages[responseIndex];
      if (!response || response.role === "user") {
        break;
      }
      if (response.role === "assistant") {
        lastAssistant = response;
      }
    }

    const userText = getMessagePreview(message.parts);
    const assistantText = lastAssistant
      ? getMessagePreview(lastAssistant.parts)
      : null;

    const prevItem = previousById?.get(message.id);
    const item =
      prevItem &&
      prevItem.rowIndex === rowIndex &&
      prevItem.userText === userText &&
      prevItem.assistantText === assistantText
        ? prevItem
        : {
            id: message.id,
            rowIndex,
            userText,
            assistantText,
          };

    if (
      allSameAsPrevious &&
      (!previousItems || previousItems[items.length] !== item)
    ) {
      allSameAsPrevious = false;
    }

    items.push(item);
  }

  if (
    allSameAsPrevious &&
    previousItems &&
    items.length === previousItems.length
  ) {
    return previousItems as MessageNavigatorItem[];
  }

  return items;
}

export function resolveMessageNavigatorHeightStyle(itemCount: number): string {
  const naturalHeight = Math.max(
    1,
    (itemCount - 1) * MESSAGE_NAVIGATOR_ITEM_SPACING,
  );
  return `min(${naturalHeight}px, ${MESSAGE_NAVIGATOR_MAX_HEIGHT_CSS})`;
}

export function resolveMessageNavigatorTopPercent(
  index: number,
  itemCount: number,
): number {
  if (itemCount <= 1) {
    return 0;
  }

  const boundedIndex = Math.max(0, Math.min(index, itemCount - 1));
  return (boundedIndex / (itemCount - 1)) * 100;
}

export function resolveMessageNavigatorIndexFromPointer(input: {
  itemCount: number;
  railTop: number;
  railHeight: number;
  pointerY: number;
}): number | null {
  if (input.itemCount <= 0 || input.railHeight <= 0) {
    return null;
  }
  if (input.itemCount === 1) {
    return 0;
  }

  const progress = Math.max(
    0,
    Math.min(1, (input.pointerY - input.railTop) / input.railHeight),
  );
  return Math.max(
    0,
    Math.min(input.itemCount - 1, Math.round(progress * (input.itemCount - 1))),
  );
}

export function resolveMessageNavigatorHasPersistentGutter(
  viewportWidth: number,
): boolean {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return false;
  }

  const contentWidth = Math.min(
    viewportWidth,
    MESSAGE_NAVIGATOR_CONTENT_MAX_WIDTH,
  );
  const sideGutter = Math.max(0, (viewportWidth - contentWidth) / 2);
  return sideGutter >= MESSAGE_NAVIGATOR_PERSISTENT_GUTTER;
}

export function resolveMessageNavigatorHitStripWidth(
  viewportWidth: number,
): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return 0;
  }

  const contentWidth = Math.min(
    viewportWidth,
    MESSAGE_NAVIGATOR_CONTENT_MAX_WIDTH,
  );
  const sideGutter = Math.max(0, (viewportWidth - contentWidth) / 2);
  return Math.max(
    0,
    Math.min(
      MESSAGE_NAVIGATOR_HIT_STRIP_MAX_WIDTH,
      Math.floor(sideGutter) - MESSAGE_NAVIGATOR_HIT_STRIP_LEFT,
    ),
  );
}
