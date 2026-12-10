"use client";

import { useEffect } from "react";
import { useIsVisuallyActive } from "@/lib/utils/visual-activity";

/**
 * Reflects app visual activity onto `<html data-app-hidden="true">` so CSS
 * animations and transitions pause while the window or tab is hidden/occluded.
 */
export function VisualActivityController() {
  const isActive = useIsVisuallyActive();

  useEffect(() => {
    const root = document.documentElement;
    if (isActive) {
      delete root.dataset.appHidden;
    } else {
      root.dataset.appHidden = "true";
    }
    return () => {
      delete root.dataset.appHidden;
    };
  }, [isActive]);

  return null;
}
