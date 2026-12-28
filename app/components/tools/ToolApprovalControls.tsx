"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  useAgentApproval,
  type AgentApprovalSendState,
} from "@/app/contexts/AgentApprovalContext";
import {
  parseAgentAutoReviewLifecycle,
  parseAgentAutoReviewSummary,
  type AgentAutoReviewLifecycle,
  type AgentAutoReviewSummary,
  type AgentToolApprovalOperation,
} from "@/types";

type ToolApprovalControlsProps = {
  canRequestApproval?: boolean;
  approvalId?: string;
  toolCallId: string;
  title: string;
  target?: string;
  justification?: string;
  prefixRule?: string[];
  detail?: string;
  kind?: "terminal" | "file";
  operation?: AgentToolApprovalOperation;
  autoReview?: AgentAutoReviewSummary;
  children?: (sendState: AgentApprovalSendState) => ReactNode;
};

type AgentAutoReviewLifecycleDataPart = {
  type?: unknown;
  data?: unknown;
};

export const AGENT_AUTO_REVIEW_DISPLAY_DELAY_MS = 450;

export type AgentAutoReviewLifecycleDisplay = "reviewing" | "needs_approval";

type CachedLifecycleIndex = {
  length: number;
  lastPart: unknown;
  byToolCallId: Map<string, AgentAutoReviewLifecycle>;
};

const lifecycleIndexCache = new WeakMap<
  readonly unknown[],
  CachedLifecycleIndex
>();

const getLifecycleIndex = (
  parts: readonly unknown[],
): Map<string, AgentAutoReviewLifecycle> => {
  const len = parts.length;
  const lastPart = len > 0 ? parts[len - 1] : undefined;
  const cached = lifecycleIndexCache.get(parts);
  if (cached && cached.length === len && cached.lastPart === lastPart) {
    return cached.byToolCallId;
  }
  const byToolCallId = new Map<string, AgentAutoReviewLifecycle>();
  for (let index = len - 1; index >= 0; index -= 1) {
    const part = parts[index] as AgentAutoReviewLifecycleDataPart;
    if (part?.type !== "data-agent-auto-review-lifecycle") continue;
    const lifecycle = parseAgentAutoReviewLifecycle(part.data);
    if (lifecycle && !byToolCallId.has(lifecycle.toolCallId)) {
      byToolCallId.set(lifecycle.toolCallId, lifecycle);
    }
  }
  lifecycleIndexCache.set(parts, { length: len, lastPart, byToolCallId });
  return byToolCallId;
};

export const getStreamedAgentAutoReviewLifecycle = ({
  parts,
  toolCallId,
}: {
  parts: readonly unknown[];
  toolCallId: string;
}): AgentAutoReviewLifecycle | undefined => {
  if (parts.length === 0) return undefined;
  return getLifecycleIndex(parts).get(toolCallId);
};

export const useAgentAutoReviewLifecycleDisplay = ({
  parts,
  toolCallId,
  enabled = true,
  lifecycle: providedLifecycle,
}: {
  parts: readonly unknown[];
  toolCallId: string;
  enabled?: boolean;
  lifecycle?: AgentAutoReviewLifecycle | undefined;
}): AgentAutoReviewLifecycleDisplay | undefined => {
  const lifecycle = !enabled
    ? undefined
    : providedLifecycle !== undefined
      ? providedLifecycle
      : getStreamedAgentAutoReviewLifecycle({ parts, toolCallId });
  const lifecycleApprovalId = lifecycle?.approvalId;
  const lifecycleStartedAt = lifecycle?.startedAt;
  const lifecycleStatus = lifecycle?.status;
  const [display, setDisplay] = useState<{
    approvalId: string;
    status: AgentAutoReviewLifecycleDisplay;
  }>();
  const activeApprovalIdRef = useRef<string | undefined>(undefined);
  const reviewWasVisibleRef = useRef(false);

  useEffect(() => {
    if (
      !lifecycleApprovalId ||
      lifecycleStartedAt === undefined ||
      !lifecycleStatus
    ) {
      activeApprovalIdRef.current = undefined;
      reviewWasVisibleRef.current = false;
      return;
    }

    if (activeApprovalIdRef.current !== lifecycleApprovalId) {
      activeApprovalIdRef.current = lifecycleApprovalId;
      reviewWasVisibleRef.current = false;
    }

    if (lifecycleStatus === "reviewing") {
      const timeout = setTimeout(() => {
        reviewWasVisibleRef.current = true;
        setDisplay({
          approvalId: lifecycleApprovalId,
          status: "reviewing",
        });
      }, AGENT_AUTO_REVIEW_DISPLAY_DELAY_MS);
      return () => clearTimeout(timeout);
    }

    if (lifecycleStatus === "approved" || lifecycleStatus === "dismissed") {
      return;
    }

    if (!reviewWasVisibleRef.current) {
      return;
    }

    const showTimeout = setTimeout(() => {
      setDisplay({
        approvalId: lifecycleApprovalId,
        status: lifecycleStatus,
      });
    }, 0);
    return () => clearTimeout(showTimeout);
  }, [lifecycleApprovalId, lifecycleStartedAt, lifecycleStatus]);

  return lifecycle &&
    lifecycle.status !== "dismissed" &&
    display?.approvalId === lifecycle.approvalId &&
    display.status === lifecycle.status
    ? display.status
    : undefined;
};

export const getAgentAutoReviewDisplayState = (
  display: AgentAutoReviewLifecycle["status"] | undefined,
): { action: string; isShimmer: boolean } | undefined => {
  switch (display) {
    case "reviewing":
      return { action: "Reviewing", isShimmer: false };
    case "needs_approval":
      return { action: "Needs your approval", isShimmer: false };
    default:
      return undefined;
  }
};

type AgentAutoReviewDataPart = {
  type?: unknown;
  data?: {
    approvalId?: unknown;
    toolCallId?: unknown;
    autoReview?: unknown;
  };
};

type CachedSummaryIndex = {
  length: number;
  lastPart: unknown;
  byKey: Map<string, AgentAutoReviewSummary | undefined>;
};

const summaryIndexCache = new WeakMap<readonly unknown[], CachedSummaryIndex>();

const getSummaryIndex = (
  parts: readonly unknown[],
): Map<string, AgentAutoReviewSummary | undefined> => {
  const len = parts.length;
  const lastPart = len > 0 ? parts[len - 1] : undefined;
  const cached = summaryIndexCache.get(parts);
  if (cached && cached.length === len && cached.lastPart === lastPart) {
    return cached.byKey;
  }
  const byKey = new Map<string, AgentAutoReviewSummary | undefined>();
  for (let index = len - 1; index >= 0; index -= 1) {
    const part = parts[index] as AgentAutoReviewDataPart;
    if (
      part?.type !== "data-agent-auto-review" ||
      typeof part.data?.approvalId !== "string" ||
      typeof part.data?.toolCallId !== "string"
    ) {
      continue;
    }
    const key = `${part.data.approvalId}\0${part.data.toolCallId}`;
    if (!byKey.has(key)) {
      byKey.set(key, parseAgentAutoReviewSummary(part.data.autoReview));
    }
  }
  summaryIndexCache.set(parts, { length: len, lastPart, byKey });
  return byKey;
};

export const getStreamedAgentAutoReviewSummary = ({
  parts,
  approvalId,
  toolCallId,
}: {
  parts: readonly unknown[];
  approvalId?: string;
  toolCallId: string;
}): AgentAutoReviewSummary | undefined => {
  if (!approvalId || parts.length === 0) return undefined;
  return getSummaryIndex(parts).get(`${approvalId}\0${toolCallId}`);
};

export function getToolApprovalDisplayState({
  sendState,
  approvedAction,
  deniedAction,
}: {
  sendState: AgentApprovalSendState;
  approvedAction: string;
  deniedAction: string;
}) {
  switch (sendState) {
    case "sending":
      return { action: "Approving", isShimmer: true };
    case "approved":
      return { action: approvedAction, isShimmer: true };
    case "denied":
      return { action: deniedAction, isShimmer: false };
    default:
      return { action: "Awaiting approval", isShimmer: false };
  }
}

export function getToolApprovalDisplayTarget({
  target,
}: {
  sendState: AgentApprovalSendState;
  target?: string;
}): string | undefined {
  return target;
}

export function ToolApprovalControls({
  canRequestApproval = true,
  approvalId,
  toolCallId,
  title,
  target,
  justification,
  prefixRule,
  detail,
  kind,
  operation,
  autoReview,
  children,
}: ToolApprovalControlsProps) {
  const {
    setActiveToolApprovalRequest,
    clearActiveToolApprovalRequest,
    settleActiveToolApprovalRequest,
    toolApprovalSendStates,
  } = useAgentApproval();
  const sendState = approvalId
    ? (toolApprovalSendStates[approvalId] ?? "idle")
    : "idle";
  const isSettled = sendState === "approved" || sendState === "denied";
  const isSettledRef = useRef(isSettled);

  useEffect(() => {
    isSettledRef.current = isSettled;
  }, [isSettled]);

  useEffect(() => {
    if (!approvalId || !canRequestApproval) {
      clearActiveToolApprovalRequest({ approvalId, toolCallId });
      return;
    }
    if (isSettled) {
      return;
    }

    setActiveToolApprovalRequest({
      approvalId,
      toolCallId,
      title,
      target,
      justification,
      prefixRule,
      detail,
      kind,
      operation,
      autoReview,
    });
  }, [
    approvalId,
    canRequestApproval,
    autoReview,
    clearActiveToolApprovalRequest,
    detail,
    isSettled,
    justification,
    kind,
    operation,
    prefixRule,
    setActiveToolApprovalRequest,
    target,
    title,
    toolCallId,
  ]);

  useEffect(() => {
    if (!approvalId || !isSettled) return;
    settleActiveToolApprovalRequest({ approvalId, toolCallId });
  }, [approvalId, isSettled, settleActiveToolApprovalRequest, toolCallId]);

  useEffect(
    () => () => {
      if (approvalId && isSettledRef.current) {
        settleActiveToolApprovalRequest({ approvalId, toolCallId });
        return;
      }
      clearActiveToolApprovalRequest({ approvalId, toolCallId });
    },
    [
      approvalId,
      clearActiveToolApprovalRequest,
      settleActiveToolApprovalRequest,
      toolCallId,
    ],
  );

  return children?.(sendState) ?? null;
}
