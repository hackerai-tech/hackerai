"use client";

import { useEffect, useState } from "react";

// Matches DialogContent's duration-200 close animation with small headroom so
// Radix overlay/content exit transitions complete before subscribed content unmounts.
export const DIALOG_CLOSE_ANIMATION_MS = 250;

/**
 * Defers unmounting a dialog's subscribed inner tree until its close animation
 * completes, while keeping closed-by-default dialogs unmounted (0 subscriptions).
 */
export function useKeepMountedWhileClosing(
  open: boolean,
  closeDelayMs: number = DIALOG_CLOSE_ANIMATION_MS,
): boolean {
  const [prevOpen, setPrevOpen] = useState(open);
  const [closing, setClosing] = useState(false);

  if (open !== prevOpen) {
    setPrevOpen(open);
    setClosing(!open);
  }

  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => {
      setClosing(false);
    }, closeDelayMs);
    return () => clearTimeout(timer);
  }, [closing, closeDelayMs]);

  return open || closing;
}
