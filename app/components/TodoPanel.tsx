"use client";

import { useEffect } from "react";
import { ChevronUp } from "lucide-react";
import type { ChatStatus } from "@/types";
import {
  useGlobalStateCoreCompat,
  useSidebarVisibilityCompat,
} from "@/app/contexts/sidebar-selectors";
import {
  SharedTodoItem,
  getStatusIcon,
} from "@/components/ui/shared-todo-item";
import { getTodoPanelViewState } from "@/lib/utils/todo-utils";

interface TodoPanelProps {
  status?: ChatStatus;
  placement?: "chat" | "sidebar";
}

export const TodoPanel = ({ status, placement = "chat" }: TodoPanelProps) => {
  const {
    todos,
    isTodoPanelExpanded: isExpanded,
    setIsTodoPanelExpanded,
  } = useGlobalStateCoreCompat();
  const { sidebarOpen } = useSidebarVisibilityCompat();

  const viewState = getTodoPanelViewState(todos, status);
  const {
    todos: uniqueTodos,
    stats,
    hasTodos,
    hasActiveTodos,
    currentTodoIndex,
    currentTodo,
    isPaused,
    currentTodoDisplayStatus,
  } = viewState;

  // If panel is not visible, ensure global state is reset
  useEffect(() => {
    if (!hasTodos || !hasActiveTodos) {
      setIsTodoPanelExpanded(false);
    }
  }, [hasTodos, hasActiveTodos, setIsTodoPanelExpanded]);

  if (!hasTodos) {
    return null;
  }

  if (!hasActiveTodos) {
    return null;
  }

  if (placement === "chat" && sidebarOpen) {
    return null;
  }

  if (placement === "sidebar" && !sidebarOpen) {
    return null;
  }

  const handleToggleExpand = () => {
    setIsTodoPanelExpanded(!isExpanded);
  };

  const headerText = isExpanded
    ? "Task progress"
    : currentTodo
      ? currentTodo.content
      : stats.done === 0
        ? `${stats.total} To-dos`
        : `${stats.done} of ${stats.total} To-dos`;

  const headerCounter = currentTodo
    ? `${currentTodoIndex + 1} / ${stats.total}`
    : null;

  const panelClassName =
    placement === "sidebar"
      ? "rounded-[16px] shadow-[0px_4px_32px_0px_rgba(0,0,0,0.04)] border border-black/8 dark:border-border bg-input-chat overflow-hidden"
      : "mx-0 rounded-[22px_22px_0px_0px] shadow-[0px_12px_32px_0px_rgba(0,0,0,0.02)] border border-black/8 dark:border-border border-b-0 bg-input-chat md:mx-4";

  const listMaxHeightClass =
    placement === "sidebar"
      ? "max-h-[min(calc(100vh-360px),400px)]"
      : "max-h-[200px]";

  const panel = (
    <div className={panelClassName}>
      {/* Header */}
      <button
        onClick={handleToggleExpand}
        className="flex items-center w-full gap-2 rounded-[inherit] pl-3 pr-4 py-2 hover:opacity-80 transition-opacity cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        aria-label={isExpanded ? "Collapse todos" : "Expand todos"}
      >
        {!isExpanded && currentTodo && currentTodoDisplayStatus ? (
          <span className="flex-shrink-0">
            {getStatusIcon(currentTodoDisplayStatus)}
          </span>
        ) : null}
        <h3
          dir="auto"
          className="text-muted-foreground text-sm font-medium truncate text-left flex-1 min-w-0"
          title={headerText}
        >
          {headerText}
        </h3>
        {headerCounter && (
          <span className="text-xs text-muted-foreground flex-shrink-0">
            {headerCounter}
          </span>
        )}
        <ChevronUp
          className={`w-4 h-4 text-muted-foreground flex-shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none ${
            isExpanded ? "rotate-180" : ""
          }`}
          aria-hidden="true"
        />
      </button>

      {/* Todo List - Collapsible */}
      {isExpanded && (
        <div
          className={`border-t border-border px-4 py-3 space-y-2 overflow-y-auto animate-in fade-in-0 slide-in-from-bottom-1 duration-150 motion-reduce:animate-none ${listMaxHeightClass}`}
        >
          {uniqueTodos.map((todo) => (
            <SharedTodoItem key={todo.id} todo={todo} isPaused={isPaused} />
          ))}
        </div>
      )}
    </div>
  );

  // In the computer sidebar, anchor the panel to the bottom of a fixed-height
  // placeholder so the expanded list overlays the timeline above it instead of
  // pushing the timeline up.
  if (placement === "sidebar") {
    return (
      <div className="relative z-50 mt-3 min-h-[40px]">
        <div className="absolute bottom-0 left-0 right-0">{panel}</div>
      </div>
    );
  }

  return panel;
};
