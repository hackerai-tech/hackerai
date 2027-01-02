"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export type MenuPoint = { x: number; y: number };

/**
 * True when the event started in the element's own DOM. React bubbles events
 * from portaled menus and dialogs through their owner, and those must never
 * reopen a menu, start a rename or start a drag.
 */
export function isOwnDomEvent(event: React.SyntheticEvent): boolean {
  return (
    event.target instanceof Node &&
    event.currentTarget instanceof Node &&
    event.currentTarget.contains(event.target)
  );
}

/** Keyboard context-menu events carry no pointer position; anchor those at the element. */
export function contextMenuPoint(
  event: Pick<React.MouseEvent, "clientX" | "clientY" | "currentTarget">,
): MenuPoint {
  if (event.clientX !== 0 || event.clientY !== 0) {
    return { x: event.clientX, y: event.clientY };
  }
  const rect = (event.currentTarget as Element).getBoundingClientRect();
  return { x: rect.left + 8, y: rect.bottom };
}

/** Shift+F10 and the ContextMenu key, for rows that handle their own keydown. */
export function isContextMenuKey(event: React.KeyboardEvent): boolean {
  return event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
}

/**
 * The app's dropdown menu, opened at a pointer position instead of a trigger.
 * Callers render the same items they pass to their ellipsis menu, so both
 * menus keep identical actions, submenus and dialogs.
 */
export function PointMenu({
  point,
  onClose,
  returnFocusRef,
  className,
  children,
  label,
}: {
  point: MenuPoint | null;
  onClose: () => void;
  /** Receives focus when the menu closes, since the anchor is not focusable. */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  className?: string;
  children: React.ReactNode;
  label?: string;
}) {
  if (!point || typeof document === "undefined") return null;
  return (
    <DropdownMenu
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {createPortal(
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden="true"
            tabIndex={-1}
            data-slot="point-menu-anchor"
            style={{
              position: "fixed",
              left: point.x,
              top: point.y,
              width: 0,
              height: 0,
              pointerEvents: "none",
            }}
          />
        </DropdownMenuTrigger>,
        document.body,
      )}
      <DropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={2}
        collisionPadding={8}
        aria-label={label}
        // The hidden anchor has no text, so it must not name the menu.
        aria-labelledby={undefined}
        className={className}
        onClick={(event) => event.stopPropagation()}
        // Windows asks for a menu when the menu key is released. By then focus
        // is in this menu, and the system menu would open on top of it.
        onContextMenu={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = returnFocusRef?.current;
          if (target?.isConnected) target.focus({ preventScroll: true });
        }}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
