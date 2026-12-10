"use client";

import { cn } from "@/lib/utils";
import {
  type CSSProperties,
  type ElementType,
  createElement,
  memo,
} from "react";

export interface TextShimmerProps {
  children: string;
  as?: ElementType;
  className?: string;
  duration?: number;
  spread?: number;
}

const ShimmerComponent = ({
  children,
  as: Component = "p",
  className,
  duration = 2,
}: TextShimmerProps) => {
  return createElement(
    Component,
    {
      className: cn(
        "relative inline-block text-muted-foreground animate-text-shimmer",
        className,
      ),
      style: {
        animationDuration: `${duration}s`,
      } as CSSProperties,
    },
    children,
  );
};

export const Shimmer = memo(ShimmerComponent);
