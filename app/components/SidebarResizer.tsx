"use client";

import { useEffect, useRef } from "react";
import {
  SIDEBAR_DEFAULT_WIDTH_PX,
  useSidebar,
  useSidebarWidth,
} from "@/components/ui/sidebar";
import {
  recordDesktopAction,
  useDesktopWorkflow,
} from "@/app/contexts/DesktopWorkflow";

export const SIDEBAR_WIDTH_STORAGE_KEY = "hackerai:sidebar:width:v1";
export const SIDEBAR_MIN_WIDTH_PX = 240;
export const SIDEBAR_MAX_WIDTH_PX = 480;
const KEYBOARD_STEP_PX = 16;

export const clampSidebarWidth = (width: number) =>
  Math.round(
    Math.min(SIDEBAR_MAX_WIDTH_PX, Math.max(SIDEBAR_MIN_WIDTH_PX, width)),
  );

function readStoredWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    const parsed = raw === null ? NaN : Number(raw);
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : null;
  } catch {
    return null;
  }
}

function storeWidth(width: number | null) {
  try {
    if (width === null)
      window.localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
    else window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  } catch {
    // The width still applies for this session.
  }
}

/**
 * Drag handle on the expanded desktop sidebar's edge. Arrow keys, Home and End
 * resize it from the keyboard; double-click restores the default width.
 */
export function SidebarResizer() {
  const { enabled } = useDesktopWorkflow();
  const {
    isMobile,
    state,
    width: legacyWidth,
    setWidth,
    setResizing,
  } = useSidebar();
  const widthFromContext = useSidebarWidth();
  const width = widthFromContext ?? legacyWidth ?? null;
  // Only the pointer that started a drag can move, finish or cancel it.
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
  } | null>(null);
  const active = enabled && !isMobile && state === "expanded";

  // Apply the saved width only while the feature is on; otherwise the
  // original fixed width stays.
  useEffect(() => {
    if (!active) return;
    setWidth(readStoredWidth());
    return () => {
      drag.current = null;
      setWidth(null);
      setResizing(false);
    };
  }, [active, setWidth, setResizing]);

  if (!active) return null;

  const current = width ?? SIDEBAR_DEFAULT_WIDTH_PX;
  const commit = (next: number) => {
    const clamped = clampSidebarWidth(next);
    setWidth(clamped);
    storeWidth(clamped);
    return clamped;
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuemin={SIDEBAR_MIN_WIDTH_PX}
      aria-valuemax={SIDEBAR_MAX_WIDTH_PX}
      aria-valuenow={current}
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      data-testid="sidebar-resizer"
      className="group/resizer absolute inset-y-0 right-0 z-30 flex w-2 translate-x-1/2 cursor-col-resize touch-none justify-center outline-none"
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        drag.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startWidth: current,
        };
        setResizing(true);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (!start || start.pointerId !== event.pointerId) return;
        setWidth(
          clampSidebarWidth(start.startWidth + event.clientX - start.startX),
        );
      }}
      onPointerUp={(event) => {
        const start = drag.current;
        if (!start || start.pointerId !== event.pointerId) return;
        drag.current = null;
        setResizing(false);
        const next = commit(start.startWidth + event.clientX - start.startX);
        if (next !== start.startWidth) recordDesktopAction("sidebar_resize");
      }}
      onPointerCancel={(event) => {
        const start = drag.current;
        if (!start || start.pointerId !== event.pointerId) return;
        drag.current = null;
        setResizing(false);
        setWidth(start.startWidth);
      }}
      onDoubleClick={() => {
        setWidth(null);
        storeWidth(null);
        recordDesktopAction("sidebar_resize");
      }}
      onKeyDown={(event) => {
        const next =
          event.key === "ArrowLeft"
            ? current - KEYBOARD_STEP_PX
            : event.key === "ArrowRight"
              ? current + KEYBOARD_STEP_PX
              : event.key === "Home"
                ? SIDEBAR_MIN_WIDTH_PX
                : event.key === "End"
                  ? SIDEBAR_MAX_WIDTH_PX
                  : null;
        if (next === null) return;
        event.preventDefault();
        if (commit(next) !== current) recordDesktopAction("sidebar_resize");
      }}
    >
      <span
        aria-hidden="true"
        className="h-full w-0.5 bg-transparent transition-colors group-hover/resizer:bg-sidebar-ring group-focus-visible/resizer:bg-sidebar-ring"
      />
    </div>
  );
}
