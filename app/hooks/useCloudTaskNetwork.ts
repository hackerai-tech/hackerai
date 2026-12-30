"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import {
  CLOUD_TASK_NETWORK_FLAG,
  CLOUD_TASK_NETWORK_LIMITATIONS_COPY,
  DEFAULT_TASK_NETWORK_POLICY,
  type CloudTaskNetworkMode,
  type TaskDestinationKind,
  type TaskNetworkPolicy,
} from "@/lib/cloud-network/task-types";
import type { ChatMode } from "@/types";

export type PendingTaskNetworkApprovalView = {
  requestId: string;
  chatId: string;
  destination: string;
  destinationKind: TaskDestinationKind;
  reason: string;
  status: "pending" | "approved" | "denied" | "timed_out" | "canceled";
  createdAtMs: number;
  expiresAtMs: number;
};

type TaskNetworkApiResponse =
  | { enabled: false }
  | {
      enabled: true;
      workspacePolicy: {
        mode: "unrestricted" | "restricted" | "offline";
        allowCount: number;
      };
      allowedModes: CloudTaskNetworkMode[];
      cappedByWorkspace: boolean;
      cappedByManagedEgress: boolean;
      limitationsCopy: string;
      taskPolicy: {
        policy: TaskNetworkPolicy;
        locked: boolean;
        verified: boolean;
        explicitSelection: boolean;
        approvedDestinations: string[];
        deniedDestinations: string[];
        taskKey: string | null;
        helpfulnessSampled: boolean;
      };
      pendingApproval: PendingTaskNetworkApprovalView | null;
    };

export type CloudTaskNetworkController = {
  available: boolean;
  loading: boolean;
  saving: boolean;
  error: string | null;
  policy: TaskNetworkPolicy;
  locked: boolean;
  verified: boolean;
  approvedDestinations: string[];
  deniedDestinations: string[];
  workspacePolicy: {
    mode: "unrestricted" | "restricted" | "offline";
    allowCount: number;
  };
  allowedModes: CloudTaskNetworkMode[];
  cappedByWorkspace: boolean;
  cappedByManagedEgress: boolean;
  limitationsCopy: string;
  taskKey: string | null;
  pendingApproval: PendingTaskNetworkApprovalView | null;
  submittingDecision: boolean;
  decisionError: string | null;
  helpfulnessEligible: boolean;
  helpfulnessSubmitted: boolean;
  selectPolicy: (next: TaskNetworkPolicy) => Promise<boolean>;
  submitApprovalDecision: (
    requestId: string,
    decision: "approve" | "deny",
  ) => Promise<boolean>;
  submitHelpfulness: (helpful: "yes" | "no") => Promise<void>;
  dismissHelpfulness: () => void;
  refresh: () => Promise<void>;
  /** Inject a live approval received over the Agent UI stream. */
  receiveStreamApproval: (approval: PendingTaskNetworkApprovalView) => void;
};

const BASE_POLL_INTERVAL_MS = 4_000;
const MAX_POLL_BACKOFF_MS = 30_000;

function utcDayKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Manages per-task network permissions for isolated Cloud Agent tasks (HAC-361):
 * - Fetches effective workspace/account limits and rehydrates locked task policy
 *   + any pending `Ask before connecting` approval on page load or reconnect.
 * - Fires `cloud_task_network_exposed` once per user/day ONLY when the selector
 *   is actually rendered for an eligible paid Cloud Agent user.
 * - Keeps task network approvals strictly separate from tool approvals.
 */
export function useCloudTaskNetwork(args: {
  chatId: string | null | undefined;
  chatMode: ChatMode;
  isGenerating: boolean;
  hasMessages: boolean;
}): CloudTaskNetworkController {
  const { chatId, chatMode, isGenerating, hasMessages } = args;
  const { sandboxPreference, subscription } = useGlobalStateCoreCompat();

  const isPaidCloudAgent =
    isAgentMode(chatMode) &&
    Boolean(subscription) &&
    subscription !== "free" &&
    (!sandboxPreference ||
      sandboxPreference === "e2b" ||
      sandboxPreference === "cloud");

  const [enabled, setEnabled] = useState(false);
  const [chatLoaded, setChatLoaded] = useState(false);
  const [transientLoadError, setTransientLoadError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [policy, setPolicy] = useState<TaskNetworkPolicy>(
    DEFAULT_TASK_NETWORK_POLICY,
  );
  const [locked, setLocked] = useState(false);
  const [verified, setVerified] = useState(false);
  const [approvedDestinations, setApprovedDestinations] = useState<string[]>(
    [],
  );
  const [deniedDestinations, setDeniedDestinations] = useState<string[]>([]);
  const [workspacePolicy, setWorkspacePolicy] = useState<{
    mode: "unrestricted" | "restricted" | "offline";
    allowCount: number;
  }>({ mode: "unrestricted", allowCount: 0 });
  const [allowedModes, setAllowedModes] = useState<CloudTaskNetworkMode[]>([
    "workspace_default",
    "internet",
    "restricted",
    "offline",
    "ask_before_connecting",
  ]);
  const [cappedByWorkspace, setCappedByWorkspace] = useState(false);
  const [cappedByManagedEgress, setCappedByManagedEgress] = useState(false);
  const [limitationsCopy, setLimitationsCopy] = useState(
    CLOUD_TASK_NETWORK_LIMITATIONS_COPY,
  );
  const [taskKey, setTaskKey] = useState<string | null>(null);
  const [pendingApproval, setPendingApproval] =
    useState<PendingTaskNetworkApprovalView | null>(null);
  const [submittingDecision, setSubmittingDecision] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [helpfulnessSampled, setHelpfulnessSampled] = useState(false);
  const [helpfulnessSubmitted, setHelpfulnessSubmitted] = useState(false);
  const [helpfulnessDismissed, setHelpfulnessDismissed] = useState(false);

  const exposedDayRef = useRef<string | null>(null);
  const activeChatIdRef = useRef<string | null | undefined>(chatId);
  const chatScopeSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const selectSeqRef = useRef(0);
  const decisionSeqRef = useRef(0);
  const transientErrorCountRef = useRef(0);

  const resetChatOwnedState = useCallback(() => {
    setPolicy(DEFAULT_TASK_NETWORK_POLICY);
    setLocked(false);
    setVerified(false);
    setApprovedDestinations([]);
    setDeniedDestinations([]);
    setTaskKey(null);
    setPendingApproval(null);
    setError(null);
    setDecisionError(null);
    setSaving(false);
    setSubmittingDecision(false);
    setHelpfulnessSampled(false);
    setHelpfulnessSubmitted(false);
    setHelpfulnessDismissed(false);
    setChatLoaded(false);
    setTransientLoadError(false);
    transientErrorCountRef.current = 0;
  }, []);

  const refresh = useCallback(async () => {
    if (!isPaidCloudAgent) return;
    const reqChatId = chatId;
    const reqScope = chatScopeSeqRef.current;
    const reqSeq = ++refreshSeqRef.current;
    const isStale = () =>
      activeChatIdRef.current !== reqChatId ||
      chatScopeSeqRef.current !== reqScope ||
      refreshSeqRef.current !== reqSeq;

    setLoading(true);
    try {
      const url = reqChatId
        ? `/api/agent/task-network?chatId=${encodeURIComponent(reqChatId)}`
        : "/api/agent/task-network";
      const res = await fetch(url, {
        method: "GET",
        cache: "no-store",
      });
      if (isStale()) return;
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          transientErrorCountRef.current = 0;
          setTransientLoadError(false);
          setEnabled(false);
        } else {
          // Transient availability failure (5xx / 429): keep current `enabled`
          // state and retry with bounded backoff (including initial load).
          transientErrorCountRef.current += 1;
          setTransientLoadError(true);
        }
        return;
      }
      transientErrorCountRef.current = 0;
      setTransientLoadError(false);
      const data = (await res.json()) as Partial<TaskNetworkApiResponse> | null;
      if (isStale()) return;
      setChatLoaded(true);
      if (
        !data ||
        data.enabled !== true ||
        !data.workspacePolicy?.mode ||
        !Array.isArray(data.allowedModes) ||
        !data.taskPolicy?.policy?.mode
      ) {
        setEnabled(false);
        return;
      }
      setEnabled(true);
      setError(null);
      setWorkspacePolicy(data.workspacePolicy);
      setAllowedModes(data.allowedModes);
      setCappedByWorkspace(Boolean(data.cappedByWorkspace));
      setCappedByManagedEgress(Boolean(data.cappedByManagedEgress));
      setLimitationsCopy(
        typeof data.limitationsCopy === "string"
          ? data.limitationsCopy
          : CLOUD_TASK_NETWORK_LIMITATIONS_COPY,
      );
      setPolicy(data.taskPolicy.policy);
      setLocked(Boolean(data.taskPolicy.locked));
      setVerified(Boolean(data.taskPolicy.verified));
      setApprovedDestinations(
        Array.isArray(data.taskPolicy.approvedDestinations)
          ? data.taskPolicy.approvedDestinations
          : [],
      );
      setDeniedDestinations(
        Array.isArray(data.taskPolicy.deniedDestinations)
          ? data.taskPolicy.deniedDestinations
          : [],
      );
      setTaskKey(data.taskPolicy.taskKey ?? null);
      setHelpfulnessSampled(Boolean(data.taskPolicy.helpfulnessSampled));
      setPendingApproval(
        data.pendingApproval && data.pendingApproval.chatId === reqChatId
          ? data.pendingApproval
          : null,
      );
    } catch {
      if (!isStale()) {
        // Transient network error: preserve `enabled` and retry with backoff.
        transientErrorCountRef.current += 1;
        setTransientLoadError(true);
      }
    } finally {
      if (!isStale()) {
        setLoading(false);
      }
    }
  }, [isPaidCloudAgent, chatId]);

  useEffect(() => {
    activeChatIdRef.current = chatId;
    chatScopeSeqRef.current += 1;
    refreshSeqRef.current += 1;
    selectSeqRef.current += 1;
    decisionSeqRef.current += 1;
    resetChatOwnedState();
    if (!isPaidCloudAgent) {
      setEnabled(false);
      setLoading(false);
      return;
    }
    void refresh();
  }, [isPaidCloudAgent, chatId, refresh, resetChatOwnedState]);

  // Poll for pending `Ask before connecting` approvals while an isolated
  // Ask-mode run is actively executing, and also retry transient initial-load
  // failures with bounded exponential backoff so reload outages recover cleanly.
  const shouldPollApprovals = Boolean(
    isPaidCloudAgent &&
    enabled &&
    chatId &&
    isGenerating &&
    policy.mode === "ask_before_connecting",
  );
  const shouldRetryInitialLoad = Boolean(
    isPaidCloudAgent && !chatLoaded && transientLoadError,
  );
  useEffect(() => {
    if (!shouldPollApprovals && !shouldRetryInitialLoad) {
      return;
    }
    // Reset backoff when entering active Ask-mode polling for a new run.
    if (shouldPollApprovals && !transientLoadError) {
      transientErrorCountRef.current = 0;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      const failures = transientErrorCountRef.current;
      const delayMs =
        failures === 0
          ? BASE_POLL_INTERVAL_MS
          : Math.min(
              MAX_POLL_BACKOFF_MS,
              BASE_POLL_INTERVAL_MS * 2 ** Math.min(failures, 4),
            );
      timer = setTimeout(async () => {
        if (cancelled) return;
        await refresh();
        scheduleNext();
      }, delayMs);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    shouldPollApprovals,
    shouldRetryInitialLoad,
    transientLoadError,
    refresh,
  ]);

  // Log visible exposure ONCE per user per UTC day ONLY when actually shown.
  useEffect(() => {
    if (!isPaidCloudAgent || !enabled) return;
    const today = utcDayKey();
    if (exposedDayRef.current === today) return;
    exposedDayRef.current = today;
    captureQueuedAuthenticatedEvent({
      event: "cloud_task_network_exposed",
      properties: {
        flag_key: CLOUD_TASK_NETWORK_FLAG,
        surface: "chat_composer",
        workspace_mode: workspacePolicy.mode,
        capped_by_workspace: cappedByWorkspace,
        event_version: 1,
      },
      dedupeKey: `${CLOUD_TASK_NETWORK_FLAG}:exposed:${today}`,
    });
  }, [isPaidCloudAgent, enabled, workspacePolicy.mode, cappedByWorkspace]);

  const selectPolicy = useCallback(
    async (next: TaskNetworkPolicy): Promise<boolean> => {
      if (!isPaidCloudAgent || !enabled || locked) return false;
      const reqChatId = chatId;
      const reqScope = chatScopeSeqRef.current;
      const reqSeq = ++selectSeqRef.current;
      const isStale = () =>
        activeChatIdRef.current !== reqChatId ||
        chatScopeSeqRef.current !== reqScope ||
        selectSeqRef.current !== reqSeq;

      setSaving(true);
      setError(null);
      try {
        if (!reqChatId) {
          setPolicy(next);
          return true;
        }
        const res = await fetch("/api/agent/task-network", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chatId: reqChatId, policy: next }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          policy?: TaskNetworkPolicy;
          taskKey?: string;
          error?: string;
        };
        if (isStale()) return false;
        if (!res.ok) {
          setError(data.error ?? "Could not update task network policy.");
          return false;
        }
        // Invalidate any older in-flight refresh so it cannot overwrite the saved policy.
        refreshSeqRef.current += 1;
        setPolicy(data.policy ?? next);
        if (data.taskKey) setTaskKey(data.taskKey);
        return true;
      } catch {
        if (!isStale()) {
          setError("Could not update task network policy.");
        }
        return false;
      } finally {
        if (!isStale()) {
          setSaving(false);
        }
      }
    },
    [isPaidCloudAgent, enabled, locked, chatId],
  );

  const submitApprovalDecision = useCallback(
    async (
      requestId: string,
      decision: "approve" | "deny",
    ): Promise<boolean> => {
      if (!chatId) return false;
      const reqChatId = chatId;
      const reqScope = chatScopeSeqRef.current;
      const reqSeq = ++decisionSeqRef.current;
      const isStale = () =>
        activeChatIdRef.current !== reqChatId ||
        chatScopeSeqRef.current !== reqScope ||
        decisionSeqRef.current !== reqSeq;

      setSubmittingDecision(true);
      setDecisionError(null);
      try {
        const res = await fetch("/api/agent/task-network/decision", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chatId: reqChatId, requestId, decision }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          destination?: string;
          error?: string;
        };
        if (isStale()) return false;
        if (!res.ok) {
          setDecisionError(
            data.error ?? "Could not submit network access decision.",
          );
          await refresh();
          return false;
        }
        // Invalidate any older in-flight refresh so it cannot resurrect the decided prompt.
        refreshSeqRef.current += 1;
        setPendingApproval(null);
        if (decision === "approve" && data.destination) {
          setApprovedDestinations((prev) =>
            prev.includes(data.destination!)
              ? prev
              : [...prev, data.destination!].sort(),
          );
        } else if (decision === "deny" && data.destination) {
          setDeniedDestinations((prev) =>
            prev.includes(data.destination!)
              ? prev
              : [...prev, data.destination!].sort(),
          );
        }
        return true;
      } catch {
        if (!isStale()) {
          setDecisionError("Could not submit network access decision.");
        }
        return false;
      } finally {
        if (!isStale()) {
          setSubmittingDecision(false);
        }
      }
    },
    [chatId, refresh],
  );

  const submitHelpfulness = useCallback(
    async (helpful: "yes" | "no") => {
      if (!taskKey) return;
      setHelpfulnessSubmitted(true);
      await fetch("/api/agent/task-network/helpfulness", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskKey, mode: policy.mode, helpful }),
      }).catch(() => undefined);
    },
    [taskKey, policy.mode],
  );

  const dismissHelpfulness = useCallback(() => {
    setHelpfulnessDismissed(true);
  }, []);

  const receiveStreamApproval = useCallback(
    (approval: PendingTaskNetworkApprovalView) => {
      if (approval.chatId !== activeChatIdRef.current) return;
      setPendingApproval(approval);
      setDecisionError(null);
    },
    [],
  );

  const helpfulnessEligible = Boolean(
    isPaidCloudAgent &&
    enabled &&
    hasMessages &&
    !isGenerating &&
    policy.mode !== "workspace_default" &&
    taskKey &&
    helpfulnessSampled &&
    !helpfulnessSubmitted &&
    !helpfulnessDismissed,
  );

  return {
    available: isPaidCloudAgent && enabled,
    loading,
    saving,
    error,
    policy,
    locked: locked || hasMessages,
    verified,
    approvedDestinations,
    deniedDestinations,
    workspacePolicy,
    allowedModes,
    cappedByWorkspace,
    cappedByManagedEgress,
    limitationsCopy,
    taskKey,
    pendingApproval,
    submittingDecision,
    decisionError,
    helpfulnessEligible,
    helpfulnessSubmitted,
    selectPolicy,
    submitApprovalDecision,
    submitHelpfulness,
    dismissHelpfulness,
    refresh,
    receiveStreamApproval,
  };
}
