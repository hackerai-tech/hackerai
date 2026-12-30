import { phLogger } from "@/lib/posthog/server";
import {
  CLOUD_TASK_NETWORK_FLAG,
  type CloudTaskNetworkExperimentArm,
} from "./task-flag";
import {
  toCountBucket,
  type CloudTaskNetworkMode,
  type TaskDestinationKind,
} from "./task-policy";

/**
 * Privacy-safe PostHog telemetry for HAC-361 (Per-Task Network Permissions).
 *
 * Hard privacy invariant: NEVER emit destinations, URLs, hostnames, IP
 * addresses, prompts, commands, approval reasons, tokens, or user content.
 * Only bounded mode/status/reason enums, durations, opaque `task_key`, and
 * count buckets are allowed.
 */

export const CLOUD_TASK_NETWORK_EVENT_VERSION = 1;

export function trackTaskNetworkAssigned(args: {
  userId: string;
  arm: CloudTaskNetworkExperimentArm;
  subscription?: string;
}): void {
  phLogger.event("cloud_task_network_assigned", {
    userId: args.userId,
    flag_key: CLOUD_TASK_NETWORK_FLAG,
    experiment_arm: args.arm,
    ...(args.subscription ? { subscription_tier: args.subscription } : {}),
    event_version: CLOUD_TASK_NETWORK_EVENT_VERSION,
  });
}

export function trackTaskNetworkSelected(args: {
  userId: string;
  taskKey: string;
  mode: CloudTaskNetworkMode;
  previousMode: CloudTaskNetworkMode;
  destinationCount: number;
  subscription?: string;
}): void {
  const isNonDefault = args.mode !== "workspace_default";
  const revertedToDefault =
    args.previousMode !== "workspace_default" &&
    args.mode === "workspace_default";
  phLogger.event("cloud_task_network_selected", {
    userId: args.userId,
    flag_key: CLOUD_TASK_NETWORK_FLAG,
    task_key: args.taskKey,
    mode: args.mode,
    previous_mode: args.previousMode,
    is_non_default: isNonDefault,
    reverted_to_default: revertedToDefault,
    destination_count_bucket: toCountBucket(args.destinationCount),
    ...(args.subscription ? { subscription_tier: args.subscription } : {}),
    event_version: CLOUD_TASK_NETWORK_EVENT_VERSION,
  });
}

export type TaskNetworkApplyStage =
  | "create"
  | "reconnect"
  | "update"
  | "readback"
  | "policy_rejected"
  | "browser_create"
  | "browser_update";

export type TaskNetworkApplyFailureReason =
  | "none"
  | "policy_invalid"
  | "outside_limits"
  | "readback_mismatch"
  | "provider_error"
  | "provider_timeout"
  | "managed_egress_unavailable"
  | "offline_blocked";

export function trackTaskNetworkApplied(args: {
  userId: string;
  taskKey: string;
  mode: CloudTaskNetworkMode;
  status: "verified" | "failed";
  stage: TaskNetworkApplyStage;
  failureReason: TaskNetworkApplyFailureReason;
  destinationCount: number;
  latencyMs: number;
  utcDay: string;
  subscription?: string;
}): void {
  phLogger.event("cloud_task_network_applied", {
    userId: args.userId,
    flag_key: CLOUD_TASK_NETWORK_FLAG,
    task_key: args.taskKey,
    mode: args.mode,
    is_non_default: args.mode !== "workspace_default",
    status: args.status,
    stage: args.stage,
    failure_reason: args.failureReason,
    destination_count_bucket: toCountBucket(args.destinationCount),
    latency_ms: Math.max(0, Math.round(args.latencyMs)),
    utc_day: args.utcDay,
    ...(args.subscription ? { subscription_tier: args.subscription } : {}),
    event_version: CLOUD_TASK_NETWORK_EVENT_VERSION,
  });
}

export function trackTaskNetworkApprovalRequested(args: {
  userId: string;
  taskKey: string;
  destinationKind: TaskDestinationKind;
  shortCircuit:
    "none" | "already_approved" | "already_denied" | "blocked_by_policy";
}): void {
  phLogger.event("cloud_task_network_approval_requested", {
    userId: args.userId,
    flag_key: CLOUD_TASK_NETWORK_FLAG,
    task_key: args.taskKey,
    mode: "ask_before_connecting",
    destination_kind: args.destinationKind,
    short_circuit: args.shortCircuit,
    event_version: CLOUD_TASK_NETWORK_EVENT_VERSION,
  });
}

export function trackTaskNetworkApprovalDecided(args: {
  userId: string;
  taskKey: string;
  decision: "approved" | "denied" | "timed_out" | "canceled" | "abandoned";
  timeToDecisionMs: number;
  updateVerified: boolean;
}): void {
  phLogger.event("cloud_task_network_approval_decided", {
    userId: args.userId,
    flag_key: CLOUD_TASK_NETWORK_FLAG,
    task_key: args.taskKey,
    mode: "ask_before_connecting",
    decision: args.decision,
    time_to_decision_ms: Math.max(0, Math.round(args.timeToDecisionMs)),
    update_verified: args.updateVerified,
    event_version: CLOUD_TASK_NETWORK_EVENT_VERSION,
  });
}

/**
 * Symmetric terminal task outcome logged for BOTH treatment and control arms
 * by original assignment so causal comparison (completion, cancellation, p95
 * startup time, acquisition failures, sandbox cost per completed task) stays
 * unbiased and separate from adoption analysis.
 */
export function trackTaskNetworkTaskCompleted(args: {
  userId: string;
  arm: CloudTaskNetworkExperimentArm;
  taskKey: string;
  mode: CloudTaskNetworkMode;
  policyVerified: boolean;
  explicitSelection: boolean;
  outcome: "completed" | "canceled" | "failed";
  deniedAccessCount: number;
  infraErrorCount: number;
  approvalRequestedCount: number;
  approvalApprovedCount: number;
  approvalDeniedCount: number;
  startupDurationMs?: number;
  sandboxCostDollars?: number;
  utcDay: string;
  subscription?: string;
}): void {
  phLogger.event("cloud_task_network_task_completed", {
    userId: args.userId,
    flag_key: CLOUD_TASK_NETWORK_FLAG,
    experiment_arm: args.arm,
    task_key: args.taskKey,
    mode: args.mode,
    is_non_default: args.mode !== "workspace_default",
    policy_verified: args.policyVerified,
    explicit_selection: args.explicitSelection,
    outcome: args.outcome,
    denied_access_count_bucket: toCountBucket(args.deniedAccessCount),
    infra_error_count_bucket: toCountBucket(args.infraErrorCount),
    approval_requested_count_bucket: toCountBucket(args.approvalRequestedCount),
    approval_approved_count_bucket: toCountBucket(args.approvalApprovedCount),
    approval_denied_count_bucket: toCountBucket(args.approvalDeniedCount),
    ...(typeof args.startupDurationMs === "number" &&
    Number.isFinite(args.startupDurationMs)
      ? { startup_duration_ms: Math.max(0, Math.round(args.startupDurationMs)) }
      : {}),
    ...(typeof args.sandboxCostDollars === "number" &&
    Number.isFinite(args.sandboxCostDollars)
      ? {
          sandbox_cost_dollars:
            Math.round(Math.max(0, args.sandboxCostDollars) * 100_000) /
            100_000,
        }
      : {}),
    utc_day: args.utcDay,
    ...(args.subscription ? { subscription_tier: args.subscription } : {}),
    event_version: CLOUD_TASK_NETWORK_EVENT_VERSION,
  });
}

export function trackTaskNetworkHelpfulness(args: {
  userId: string;
  taskKey: string;
  mode: CloudTaskNetworkMode;
  helpful: "yes" | "no";
}): void {
  phLogger.event("cloud_task_network_helpfulness_responded", {
    userId: args.userId,
    flag_key: CLOUD_TASK_NETWORK_FLAG,
    task_key: args.taskKey,
    mode: args.mode,
    helpful: args.helpful,
    event_version: CLOUD_TASK_NETWORK_EVENT_VERSION,
  });
}
