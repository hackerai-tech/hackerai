"use client";

import {
  memo,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { recordDesktopAction } from "../contexts/DesktopWorkflow";
import {
  extractMessageText,
  stripInlineMarkdown,
} from "@/lib/utils/message-utils";
import {
  hasOpenShortcutOverlay,
  isShortcutTargetBlocked,
  matchesShortcut,
} from "@/lib/keyboard-shortcuts";
import type { ChatMessage } from "@/types";

type CachedMessageSearchText = {
  partTexts: string[];
  text: string;
  lower: string;
  localeLower?: string;
  /** Without inline formatting marks, as the reply reads on screen. */
  visibleLower?: string;
};

const messageSearchTextCache = new WeakMap<
  ChatMessage["parts"],
  CachedMessageSearchText
>();

function collectTextPartStrings(parts: ChatMessage["parts"]): string[] {
  const texts: string[] = [];
  if (!Array.isArray(parts)) return texts;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part && part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    }
  }
  return texts;
}

function matchesCachedPartTexts(
  parts: ChatMessage["parts"],
  cachedTexts: string[],
): boolean {
  if (!Array.isArray(parts)) return cachedTexts.length === 0;
  let textIndex = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part && part.type === "text" && typeof part.text === "string") {
      if (
        textIndex >= cachedTexts.length ||
        cachedTexts[textIndex] !== part.text
      ) {
        return false;
      }
      textIndex++;
    }
  }
  return textIndex === cachedTexts.length;
}

function getMessageSearchText(
  parts: ChatMessage["parts"],
): CachedMessageSearchText {
  let cached = messageSearchTextCache.get(parts);
  if (!cached || !matchesCachedPartTexts(parts, cached.partTexts)) {
    const text = extractMessageText(parts);
    cached = {
      partTexts: collectTextPartStrings(parts),
      text,
      lower: text.toLowerCase(),
    };
    messageSearchTextCache.set(parts, cached);
  }
  return cached;
}

interface TaskFindProps {
  messages: ChatMessage[];
  reveal: (id: string) => boolean;
  highlight: (id: string | null) => void;
  paginationStatus?:
    "LoadingFirstPage" | "CanLoadMore" | "LoadingMore" | "Exhausted";
  loadMore?: (count: number) => void;
}

// The timeline is virtualized. Search message data, including rows outside the
// DOM, and ask the existing timeline navigator to mount the selected result.
export const TaskFind = memo(function TaskFind({
  messages,
  reveal,
  highlight,
  paginationStatus,
  loadMore,
}: TaskFindProps) {
  const [query, setQuery] = useState<string | null>(null);
  const [selection, setSelection] = useState<string | undefined>(undefined);
  const [navigation, setNavigation] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const restore = useRef<HTMLElement | null>(null);
  const lastShown = useRef<string | undefined>(undefined);
  const term = query?.trim();
  const results = useMemo(() => {
    if (!term) return [];
    const termLower = term.toLowerCase();
    const termLocaleLower = term.toLocaleLowerCase();
    const matched: string[] = [];
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      const entry = getMessageSearchText(message.parts);
      if (entry.lower.includes(termLower)) {
        matched.push(message.id);
        continue;
      }
      if (entry.localeLower === undefined) {
        entry.localeLower = entry.text.toLocaleLowerCase();
      }
      if (entry.localeLower.includes(termLocaleLower)) {
        matched.push(message.id);
        continue;
      }
      if (entry.visibleLower === undefined) {
        entry.visibleLower = stripInlineMarkdown(entry.text).toLowerCase();
      }
      if (entry.visibleLower.includes(termLower)) {
        matched.push(message.id);
      }
    }
    return matched;
  }, [messages, term]);
  const selectionIndex = selection ? results.indexOf(selection) : -1;
  const index = selectionIndex >= 0 ? selectionIndex : results.length - 1;
  const selected = index >= 0 ? results[index] : undefined;

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
        !matchesShortcut(event, "find") ||
        isShortcutTargetBlocked(event) ||
        hasOpenShortcutOverlay()
      )
        return;
      event.preventDefault();
      if (input.current) {
        input.current.select();
        return;
      }
      restore.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setQuery("");
      recordDesktopAction("find");
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const revealKey = selected ? `${selected}:${navigation}` : undefined;
    if (revealKey === lastShown.current) return;
    if (selected && !reveal(selected)) return;
    lastShown.current = revealKey;
    highlight(selected ?? null);
  }, [selected, navigation, reveal, highlight]);
  useEffect(() => () => highlight(null), [highlight]);

  const select = (step: number) => {
    if (!results.length) return;
    setNavigation((value) => value + 1);
    setSelection(results[(index + step + results.length) % results.length]);
  };
  const isOpen = query !== null;
  const onStepKey = useEffectEvent((event: KeyboardEvent) => {
    const step = matchesShortcut(event, "findNext")
      ? 1
      : matchesShortcut(event, "findPrevious")
        ? -1
        : 0;
    if (
      !step ||
      isShortcutTargetBlocked(event) ||
      hasOpenShortcutOverlay() ||
      // The open sidebar covers the task.
      document.querySelector('[data-shortcuts-scope="navigation"]')
    )
      return;
    event.preventDefault();
    // Focus stays where it is, so reading or typing elsewhere continues.
    select(step);
  });
  useEffect(() => {
    if (!isOpen) return;
    window.addEventListener("keydown", onStepKey);
    return () => window.removeEventListener("keydown", onStepKey);
  }, [isOpen]);

  if (query === null) return null;
  const close = () => {
    setQuery(null);
    setSelection(undefined);
    restore.current?.focus({ preventScroll: true });
  };
  const move = (step: number) => {
    if (!results.length) return;
    select(step);
    input.current?.focus();
  };
  return (
    <div
      role="search"
      aria-label="Find in task"
      className="absolute end-3 top-2 z-30 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center gap-1 rounded-xl border bg-popover p-1.5 text-sm text-popover-foreground shadow-lg"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
        } else if (event.key === "Enter" && event.target === input.current) {
          event.preventDefault();
          move(event.shiftKey ? -1 : 1);
        }
      }}
    >
      <Search className="ms-1.5 size-4 text-muted-foreground" aria-hidden />
      <input
        autoFocus
        ref={input}
        type="text"
        aria-label="Find in task"
        placeholder="Find in task"
        className="h-7 w-40 min-w-0 flex-1 bg-transparent px-1 outline-none focus-visible:ring-1 focus-visible:ring-ring rounded-sm"
        value={query}
        onChange={(event) => {
          setSelection(undefined);
          setNavigation((value) => value + 1);
          setQuery(event.target.value);
        }}
      />
      <span
        role="status"
        className="px-1 text-xs tabular-nums text-muted-foreground"
      >
        {term &&
          (results.length ? `${index + 1} of ${results.length}` : "No matches")}
      </span>
      {term &&
        loadMore &&
        (paginationStatus === "CanLoadMore" ||
          paginationStatus === "LoadingMore") && (
          <button
            type="button"
            className="rounded px-1.5 py-1 text-xs hover:bg-accent"
            disabled={paginationStatus === "LoadingMore"}
            onClick={() => loadMore(28)}
          >
            {paginationStatus === "LoadingMore" ? "Loading…" : "Search older"}
          </button>
        )}
      <button
        type="button"
        aria-label="Previous match"
        disabled={!results.length}
        className="rounded p-1.5 hover:bg-accent disabled:opacity-40"
        onClick={() => move(-1)}
      >
        <ChevronUp className="size-4" />
      </button>
      <button
        type="button"
        aria-label="Next match"
        disabled={!results.length}
        className="rounded p-1.5 hover:bg-accent disabled:opacity-40"
        onClick={() => move(1)}
      >
        <ChevronDown className="size-4" />
      </button>
      <button
        type="button"
        aria-label="Close find"
        className="rounded p-1.5 hover:bg-accent"
        onClick={close}
      >
        <X className="size-4" />
      </button>
    </div>
  );
});
