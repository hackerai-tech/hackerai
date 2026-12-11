"use client";

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

interface ComposerOverlayProps {
  active: boolean;
  children: ReactNode;
  onHeightChange: (height: number) => void;
}

const FLIP_DURATION_MS = 220;
const FLIP_EASING = "cubic-bezier(0.2, 0, 0, 1)";

const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function ComposerOverlay({
  active,
  children,
  onHeightChange,
}: ComposerOverlayProps) {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const [hasElement, setHasElement] = useState(false);
  const wasActiveRef = useRef(active);
  const lastTopRef = useRef<number | null>(null);

  const handleRef = useCallback((node: HTMLDivElement | null) => {
    elementRef.current = node;
    setHasElement(Boolean(node));
  }, []);

  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!hasElement || !element) {
      if (!active) onHeightChange(0);
      return;
    }

    const previousActive = wasActiveRef.current;
    const previousTop = lastTopRef.current;
    wasActiveRef.current = active;

    // Glide smoothly between centered (empty new task) and bottom-docked (active task).
    let cleanupFlip: (() => void) | undefined;
    let isAnimatingFlip = false;
    const recordTop = () => {
      // Only sample untransformed layout position for the next FLIP transition.
      if (!isAnimatingFlip) {
        lastTopRef.current = element.getBoundingClientRect().top;
      }
    };
    if (
      previousActive !== active &&
      previousTop !== null &&
      !prefersReducedMotion()
    ) {
      const nextTop = element.getBoundingClientRect().top;
      const deltaY = previousTop - nextTop;
      if (Math.abs(deltaY) > 4 && Math.abs(deltaY) < 900) {
        isAnimatingFlip = true;
        element.style.transition = "none";
        element.style.transform = `translate3d(0, ${deltaY}px, 0)`;
        void element.offsetHeight;
        element.style.transition = `transform ${FLIP_DURATION_MS}ms ${FLIP_EASING}`;
        element.style.transform = "";

        const clearStyles = () => {
          isAnimatingFlip = false;
          element.style.transition = "";
          element.style.transform = "";
          recordTop();
        };
        const handleTransitionEnd = (event: TransitionEvent) => {
          if (event.target === element && event.propertyName === "transform") {
            clearStyles();
          }
        };
        element.addEventListener("transitionend", handleTransitionEnd);
        const timer = window.setTimeout(clearStyles, FLIP_DURATION_MS + 60);
        cleanupFlip = () => {
          window.clearTimeout(timer);
          element.removeEventListener("transitionend", handleTransitionEnd);
          isAnimatingFlip = false;
          element.style.transition = "";
          element.style.transform = "";
        };
      }
    }

    recordTop();

    if (!active) {
      onHeightChange(0);
      window.addEventListener("resize", recordTop);
      return () => {
        window.removeEventListener("resize", recordTop);
        cleanupFlip?.();
      };
    }

    const updateHeight = () => {
      const nextHeight = Math.ceil(element.getBoundingClientRect().height);
      if (nextHeight > 0) {
        onHeightChange(nextHeight);
      }
      recordTop();
    };

    updateHeight();
    window.addEventListener("resize", recordTop);
    if (typeof ResizeObserver === "undefined") {
      return () => {
        window.removeEventListener("resize", recordTop);
        cleanupFlip?.();
      };
    }

    const observer = new ResizeObserver(updateHeight);
    observer.observe(element);
    return () => {
      window.removeEventListener("resize", recordTop);
      observer.disconnect();
      cleanupFlip?.();
    };
  }, [active, hasElement, onHeightChange]);

  return (
    <div
      ref={handleRef}
      data-chat-composer-overlay={active ? "true" : undefined}
      className={active ? "absolute inset-x-0 bottom-0 z-20" : "flex-shrink-0"}
    >
      {children}
    </div>
  );
}
