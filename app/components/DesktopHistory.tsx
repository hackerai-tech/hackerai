"use client";

import { useEffect, useRef } from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  hasOpenShortcutOverlay,
  isShortcutTargetBlocked,
  matchesShortcut,
} from "@/lib/keyboard-shortcuts";
import { useGlobalStateActions } from "../contexts/GlobalState";
import { recordDesktopAction } from "../contexts/DesktopWorkflow";
import { getRouteChatIdFromPathname } from "./chat-route";

// Keep this window's task history separate from sign-in, checkout and dialog
// history. A new selection after going back discards only the forward branch.
export function DesktopHistory() {
  const id = getRouteChatIdFromPathname(usePathname());
  const router = useRouter();
  const { initializeChat, setOptimisticChatId } = useGlobalStateActions();
  const history = useRef({ items: [] as string[], cursor: -1 });
  const requestedId = useRef<string | null>(null);

  // Record only route changes, so a pending Previous/Next keeps its cursor.
  useEffect(() => {
    const stack = history.current;
    if (id && stack.items[stack.cursor] !== id) {
      stack.items.splice(stack.cursor + 1);
      stack.items.push(id);
      if (stack.items.length > 100) stack.items.shift();
      stack.cursor = stack.items.length - 1;
    }
    requestedId.current = id;
  }, [id]);

  useEffect(() => {
    const stack = history.current;
    const navigate = (event: KeyboardEvent) => {
      const step = matchesShortcut(event, "previousTask")
        ? -1
        : matchesShortcut(event, "nextTask")
          ? 1
          : 0;
      if (!step || isShortcutTargetBlocked(event) || hasOpenShortcutOverlay())
        return;
      event.preventDefault();
      // The cursor marks the shown or pending task. A task can appear more
      // than once, so searching the stack for its id could pick another visit.
      const currentId = requestedId.current ?? id;
      const index =
        !currentId && step === -1 ? stack.cursor : stack.cursor + step;
      const target = stack.items[index];
      if (!target || (target === id && currentId === id)) return;
      stack.cursor = index;
      requestedId.current = target;
      setOptimisticChatId(target);
      initializeChat(target);
      router.push("/c/" + encodeURIComponent(target));
      recordDesktopAction("history");
    };
    window.addEventListener("keydown", navigate);
    return () => window.removeEventListener("keydown", navigate);
  }, [id, initializeChat, router, setOptimisticChatId]);
  return null;
}
