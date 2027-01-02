import type { Sandbox } from "@e2b/code-interpreter";
import type { UIMessageStreamWriter } from "ai";
import type { Geo } from "@vercel/functions";
import type { TodoManager } from "@/lib/ai/tools/utils/todo-manager";
import type { FileAccumulator } from "@/lib/ai/tools/utils/file-accumulator";
import type { BackgroundProcessTracker } from "@/lib/ai/tools/utils/background-process-tracker";
import type { PtySessionManager } from "@/lib/ai/tools/utils/pty-session-manager";
import type { PtyParserLogBudget } from "@/lib/ai/tools/utils/pty-output-formatter";
import type { AgentPermissionMode, ChatMode, SubscriptionTier } from "./chat";
import type { CentrifugoSandbox } from "@/lib/ai/tools/utils/centrifugo-sandbox";
import type {
  HostCommandRiskCategory,
  HostRiskReason,
} from "@/lib/ai/tools/utils/host-command-guard";
import type { SandboxFallbackInfo } from "@/lib/ai/tools/utils/hybrid-sandbox-manager";
import type { CloudSandboxProvider } from "@/lib/ai/tools/utils/cloud-sandbox-provider";
import type { S3StorageRegion } from "@/lib/constants/s3";
import type {
  LocalConnectionLostError,
  LocalRunRecoverySummary,
} from "@/lib/chat/local-connection-stop";

// Union type for cloud providers and local CentrifugoSandbox.
export type AnySandbox = Sandbox | CentrifugoSandbox;

// Type guard to check if sandbox is E2B
export type IsE2BSandboxFn = (s: AnySandbox | null) => s is Sandbox;

/** Execution environment category used in runtime logs and analytics. */
export type SandboxType = "cloud" | "desktop" | "remote-connection";

export interface SandboxInfo {
  type: SandboxType;
  name?: string;
  /** Concrete cloud backend. Omitted for user-owned execution hosts. */
  provider?: CloudSandboxProvider;
  /** Image generation from the attached E2B workspace, never the current default. */
  sandboxVersion?: string;
}

/** Opaque ordering snapshot for one sandbox health check. */
export type SandboxHealthCheckToken = {
  readonly epoch: number;
  readonly generation: number;
};

/** Record saves still open on the user's computer when a run's outcome is set. */
export type LateLocalSaves = {
  settled: Promise<void>;
  /** The computer was lost meanwhile. This no longer changes the outcome. */
  onLost: () => void;
};

export interface SandboxManager {
  /**
   * End this run when its local connection is lost; a successor requires a new
   * run. Call the returned function once the run's outcome is set: a loss no
   * longer changes it, and nothing more is sent to the computer once the
   * `lateSaves`, if any, have settled.
   */
  stopOnLocalDisconnect?(
    onLost: (error: LocalConnectionLostError) => void,
  ): (lateSaves?: LateLocalSaves) => void;
  /**
   * Before a run completes, freshly verify its watched local connection.
   * Resolves when no connection is watched; rejects with the run's
   * LocalConnectionLostError on loss, or with the signal's reason.
   */
  confirmLocalConnection?(signal?: AbortSignal): Promise<void>;
  /** Content-free summary of the watched local host's recovered outages. */
  getLocalRecoverySummary?(): LocalRunRecoverySummary | undefined;
  getSandbox(): Promise<{ sandbox: AnySandbox }>;
  /** Start the run's cloud connect before a tool needs it; at most once. */
  connectEarly?(): void;
  /** At run end, let the workspace pause if no tool took the early connect. */
  releaseEarlyConnection?(): Promise<void>;
  setSandbox(sandbox: AnySandbox): void;
  resetSandbox?(reason?: string): Promise<void>;
  /** Quarantine an unresponsive local connection and keep retry acquisition bound to that explicit selection. */
  quarantineLocalConnection?(
    connectionId: string,
    reason: "command_unresponsive",
  ): Promise<void>;
  /** Replace a stale relay connection with a live successor for the same machine. */
  recoverLocalConnection?(
    connectionId: string,
    reason: "command_relay_unsubscribed",
  ): Promise<{ sandbox: AnySandbox }>;
  getSandboxType(toolName: string): SandboxType | undefined;
  getSandboxInfo(): SandboxInfo | null;
  // Optional: only HybridSandboxManager implements this
  peekFallbackInfo?(): SandboxFallbackInfo | null;
  consumeFallbackInfo?(): SandboxFallbackInfo | null;
  clearFallbackInfo?(): void;
  /** Get the effective sandbox preference after any fallbacks (e.g. "e2b" or connectionId). */
  getEffectivePreference(): string;
  /** Track consecutive sandbox health failures across all tools. Returns true if the limit has been exceeded. */
  recordHealthFailure(): boolean;
  /** Snapshot taken before a health check wait; pass it to `resetHealthFailures`. */
  beginHealthCheck?(): SandboxHealthCheckToken;
  /**
   * Reset the health failure counter (call on successful health check). With a
   * token, a stale success cannot erase failures or a cooldown recorded since.
   */
  resetHealthFailures(token?: SandboxHealthCheckToken): void;
  /** Whether sandbox tools must not run now: a cloud cooldown, a cloud failure that disables this run, or a lost local sandbox. */
  isSandboxUnavailable(): boolean;
  /** Model-facing cloud reason while unavailable, including when tools will retry. Undefined for local sandboxes. */
  getSandboxUnavailableMessage?(): string | undefined;
  /** Whether the effective sandbox can create interactive PTY sessions. */
  supportsInteractivePty?(): Promise<boolean>;
}

export interface SandboxBootInfo {
  path:
    | "reuse_existing"
    | "create_fresh"
    | "create_after_version_mismatch"
    | "create_after_expired"
    | "create_after_broken";
  duration_ms: number;
  create_attempts: number;
  region?: string;
  trigger_region?: string;
  requested_region?: string;
  placement_reason?: string;
  release_id?: string;
  image_version?: string;
  failover_from_region?: string;
  failover_error_name?: string;
  failover_duration_ms?: number;
}

export interface SandboxResourceMetrics {
  cpuPct: number;
  memPct: number;
  diskPct: number;
  /** Provider timestamp age (possibly a bucket start) at return; negative means clock skew. */
  sampleAgeMs?: number;
}

export type SandboxReadinessFailureReason =
  | "sandbox_not_running"
  | "sandbox_not_found"
  | "permission_denied"
  | "authentication"
  | "template"
  | "invalid_argument"
  | "rate_limit"
  | "disk_space"
  | "command_exit"
  | "operation_timeout"
  | "connection_error"
  | "placement_failure"
  | "unknown";

export type SandboxReadinessStage = "initial" | "reconnect";

export type SandboxLifecycleState =
  "running_not_ready" | "not_running" | "missing" | "unknown";

export type TerminalTimeoutOutcome =
  "command_terminated" | "session_resumable" | "wait_expired_untracked";

export type TerminalTimeoutRecoveryOutcome =
  "completed_success" | "completed_nonzero" | "execution_failed";

export type SandboxRecoveryOutcome =
  | "reconnected"
  | "failed_retryable"
  | "failed_unavailable"
  | "skipped_unavailable";

export type SandboxResourceObservation =
  | {
      kind: "health_sample";
      source: "pre_command_health_check";
      metrics: SandboxResourceMetrics;
    }
  | {
      kind: "failure";
      source: "readiness_check_failure" | "terminal_command_timeout";
      failureType: "readiness_check_failed" | "terminal_command_timed_out";
      metrics: SandboxResourceMetrics | null;
      failureReason?: SandboxReadinessFailureReason;
      readinessStage?: SandboxReadinessStage;
      lifecycleState?: SandboxLifecycleState;
      timeoutSeconds?: number;
      terminalTimeoutOutcome?: TerminalTimeoutOutcome;
      terminationAttempted?: boolean;
      terminationSucceeded?: boolean;
      sessionReturned?: boolean;
      isBackground?: boolean;
    }
  | {
      kind: "recovery";
      source: "readiness_reconnect";
      outcome: SandboxRecoveryOutcome;
      initialFailureReason: SandboxReadinessFailureReason;
      finalFailureReason?: SandboxReadinessFailureReason;
    }
  | {
      kind: "timeout_recovery";
      source: "terminal_command_timeout";
      outcome: TerminalTimeoutRecoveryOutcome;
    };

export type SandboxResourceMetricsObserver = (
  observation: SandboxResourceObservation,
) => void;

export interface SandboxContext {
  userID: string;
  setSandbox: (sandbox: AnySandbox) => void;
  /** Called once when ensureSandboxConnection actually does work (creates or reconnects). */
  onBoot?: (info: SandboxBootInfo) => void;
}

/** Optional: when set, terminal chunks are awaited so the run yields and stream delivery can happen in real time. */
export type AppendMetadataStreamFn = (event: {
  type: "data-terminal";
  data: { terminal: string; toolCallId: string };
}) => Promise<void>;

/** Provider/tool-scoped failure data. Host runtimes attach request/user context separately. */
export type ToolFailureLogEvent = {
  event: string;
  tool_name: string;
  provider: string;
  status?: number;
  status_text?: string;
  retryable?: boolean;
  attempts?: number;
  duration_ms?: number;
  error_code?: string;
  error_name?: string;
  error_message?: string;
  url_hostname?: string;
  body_summary?: string;
};

export type ToolFailureLogger = (
  event: ToolFailureLogEvent,
) => void | Promise<void>;

/**
 * Reports one Jina Reader request that was actually sent. `usageTokens` is the
 * provider's `x-usage-tokens` count, or undefined when it was missing,
 * unusable, or the request failed in transport. Measurement only; never billing.
 */
export type ReaderUsageReporter = (usage: {
  usageTokens: number | undefined;
}) => void;

export type AgentToolApprovalGrant = "full_access" | "target_prefix";
export type AgentToolApprovalGrantKind =
  "terminal_command" | "terminal_interaction" | "file_change";

export type AgentApprovalSandboxIdentity = "e2b" | `connection:${string}`;

const AGENT_APPROVAL_SANDBOX_SCOPE_VERSION =
  "agent-approval-sandbox-scope-v1" as const;
const AGENT_APPROVAL_EXECUTION_SCOPE_VERSION =
  "agent-approval-execution-scope-v2" as const;

export const getAgentApprovalConnectionSandboxIdentity = (
  connectionId: string,
): AgentApprovalSandboxIdentity => {
  if (!connectionId || /[\u0000-\u001f]/.test(connectionId)) {
    throw new Error("Invalid sandbox connection ID");
  }
  return `connection:${connectionId}`;
};

const isAgentApprovalSandboxIdentity = (
  value: unknown,
): value is AgentApprovalSandboxIdentity =>
  value === "e2b" ||
  (typeof value === "string" &&
    value.startsWith("connection:") &&
    value.length > "connection:".length &&
    !/[\u0000-\u001f]/.test(value));

export const serializeSandboxScopedAgentApprovalTargetPrefix = ({
  sandboxIdentity,
  workingDirectory,
  targetPrefix,
}: {
  sandboxIdentity: AgentApprovalSandboxIdentity;
  workingDirectory?: string;
  targetPrefix: string;
}): string =>
  JSON.stringify([
    AGENT_APPROVAL_EXECUTION_SCOPE_VERSION,
    sandboxIdentity,
    workingDirectory ?? null,
    targetPrefix,
  ]);

export const parseSandboxScopedAgentApprovalTargetPrefix = (
  value: string,
): {
  sandboxIdentity: AgentApprovalSandboxIdentity;
  workingDirectory?: string;
  targetPrefix: string;
  version: 1 | 2;
} | null => {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed[0] === AGENT_APPROVAL_SANDBOX_SCOPE_VERSION &&
      isAgentApprovalSandboxIdentity(parsed[1]) &&
      typeof parsed[2] === "string"
    ) {
      return {
        sandboxIdentity: parsed[1],
        targetPrefix: parsed[2],
        version: 1,
      };
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 4 ||
      parsed[0] !== AGENT_APPROVAL_EXECUTION_SCOPE_VERSION ||
      !isAgentApprovalSandboxIdentity(parsed[1]) ||
      !(
        parsed[2] === null ||
        (typeof parsed[2] === "string" &&
          parsed[2].length > 0 &&
          !/[\u0000-\u001f]/.test(parsed[2]))
      ) ||
      typeof parsed[3] !== "string"
    ) {
      return null;
    }
    return {
      sandboxIdentity: parsed[1],
      ...(parsed[2] === null ? {} : { workingDirectory: parsed[2] }),
      targetPrefix: parsed[3],
      version: 2,
    };
  } catch {
    return null;
  }
};

export const getAgentApprovalTargetPrefixForSandbox = ({
  persistedTargetPrefix,
  sandboxIdentity,
  workingDirectory,
}: {
  persistedTargetPrefix: string;
  sandboxIdentity: AgentApprovalSandboxIdentity;
  workingDirectory?: string;
}): string | null => {
  const scoped = parseSandboxScopedAgentApprovalTargetPrefix(
    persistedTargetPrefix,
  );
  if (!scoped || scoped.sandboxIdentity !== sandboxIdentity) return null;

  // Version 1 grants predate working-directory scoping. They remain safe for
  // contexts without an active project folder, but must not cross into one.
  if (scoped.version === 1) {
    return workingDirectory === undefined ? scoped.targetPrefix : null;
  }

  return scoped.workingDirectory === workingDirectory
    ? scoped.targetPrefix
    : null;
};

export type AgentToolApprovalDecision = "approve" | "deny";

export type AgentAutoReviewVerdict = "approve" | "ask_user" | "deny";
export type AgentAutoReviewRiskCategory =
  | "routine"
  | "destructive"
  | "credential_access"
  | "data_egress"
  | "security_weakening"
  | "scope_expansion"
  | "prompt_injection"
  | "unknown";
export type AgentAutoReviewFailureClass =
  | "timeout"
  | "provider_error"
  | "parse_error"
  | "missing_context"
  | "context_truncated";
export type AgentAutoReviewRolloutPhase = "shadow" | "enforce";

export type AgentAutoReviewTerminalInspectionReason =
  | "dynamic_command"
  | "unsupported_platform"
  | "missing_working_directory"
  | "outside_scope"
  | "sensitive_target"
  | "too_broad"
  | "too_large"
  | "binary_content"
  | "missing_target"
  | "missing_package_task"
  | "nested_indirection"
  | "inspection_failed";

export type AgentAutoReviewTerminalInspection = {
  kind: "filesystem_delete" | "script" | "package_task";
  status: "resolved" | "unresolved";
  /** Stable digest used to detect action-context changes before execution. */
  fingerprint?: string;
  reason?: AgentAutoReviewTerminalInspectionReason;
  workingDirectory?: string;
  targets?: Array<{
    path: string;
    scope: "workspace" | "temporary" | "outside";
    state: "missing" | "file" | "directory" | "symlink" | "other";
    sizeBytes?: number;
    entryCount?: number;
  }>;
  scripts?: Array<{
    source: "file" | "package_script";
    path?: string;
    name?: string;
    command?: string;
    content?: string;
  }>;
};

export type AgentAutoReviewActionContext =
  | {
      type: "terminal_command";
      command: string;
      /** Bounded, read-only, untrusted evidence for resolving indirection. */
      inspection?: AgentAutoReviewTerminalInspection;
    }
  | {
      type: "terminal_interaction";
      interaction: string;
      action: "send" | "kill";
      sessionId: string;
      input?: string;
      translatedInput?: string;
      originalCommand: string;
      workingDirectory?: string;
      recentOutput: string;
      outputComplete: boolean;
    }
  | {
      type: "file_change";
      action: "write" | "append" | "edit";
      path: string;
      text?: string;
      edits?: Array<{ find: string; replace: string; all?: boolean }>;
      complete: boolean;
    };

export type AgentAutoReviewSummary = {
  verdict: AgentAutoReviewVerdict;
  riskCategory: AgentAutoReviewRiskCategory;
  rationale: string;
  rolloutPhase: AgentAutoReviewRolloutPhase;
  failureClass?: AgentAutoReviewFailureClass;
};

export type AgentAutoReviewLifecycleStatus =
  "reviewing" | "approved" | "needs_approval" | "dismissed";

export type AgentAutoReviewLifecycle = {
  approvalId: string;
  toolCallId: string;
  status: AgentAutoReviewLifecycleStatus;
  startedAt: number;
  completedAt?: number;
};

const AGENT_AUTO_REVIEW_LIFECYCLE_STATUSES = [
  "reviewing",
  "approved",
  "needs_approval",
  "dismissed",
] as const satisfies readonly AgentAutoReviewLifecycleStatus[];

export const parseAgentAutoReviewLifecycle = (
  value: unknown,
): AgentAutoReviewLifecycle | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const status = AGENT_AUTO_REVIEW_LIFECYCLE_STATUSES.find(
    (candidate) => candidate === record.status,
  );
  if (
    !status ||
    typeof record.approvalId !== "string" ||
    !record.approvalId ||
    typeof record.toolCallId !== "string" ||
    !record.toolCallId ||
    typeof record.startedAt !== "number" ||
    !Number.isFinite(record.startedAt) ||
    (record.completedAt !== undefined &&
      (typeof record.completedAt !== "number" ||
        !Number.isFinite(record.completedAt)))
  ) {
    return undefined;
  }
  return {
    approvalId: record.approvalId,
    toolCallId: record.toolCallId,
    status,
    startedAt: record.startedAt,
    ...(typeof record.completedAt === "number"
      ? { completedAt: record.completedAt }
      : {}),
  };
};

const AGENT_AUTO_REVIEW_VERDICTS = [
  "approve",
  "ask_user",
  "deny",
] as const satisfies readonly AgentAutoReviewVerdict[];
const AGENT_AUTO_REVIEW_RISK_CATEGORIES = [
  "routine",
  "destructive",
  "credential_access",
  "data_egress",
  "security_weakening",
  "scope_expansion",
  "prompt_injection",
  "unknown",
] as const satisfies readonly AgentAutoReviewRiskCategory[];
const AGENT_AUTO_REVIEW_FAILURE_CLASSES = [
  "timeout",
  "provider_error",
  "parse_error",
  "missing_context",
  "context_truncated",
] as const satisfies readonly AgentAutoReviewFailureClass[];
const AGENT_AUTO_REVIEW_ROLLOUT_PHASES = [
  "shadow",
  "enforce",
] as const satisfies readonly AgentAutoReviewRolloutPhase[];

export const parseAgentAutoReviewSummary = (
  value: unknown,
): AgentAutoReviewSummary | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const verdict = AGENT_AUTO_REVIEW_VERDICTS.find(
    (candidate) => candidate === record.verdict,
  );
  const riskCategory = AGENT_AUTO_REVIEW_RISK_CATEGORIES.find(
    (candidate) => candidate === record.riskCategory,
  );
  const rolloutPhase = AGENT_AUTO_REVIEW_ROLLOUT_PHASES.find(
    (candidate) => candidate === record.rolloutPhase,
  );
  if (
    !verdict ||
    !riskCategory ||
    !rolloutPhase ||
    typeof record.rationale !== "string" ||
    !record.rationale.trim() ||
    record.rationale.length > 240
  ) {
    return undefined;
  }
  const failureClass = AGENT_AUTO_REVIEW_FAILURE_CLASSES.find(
    (candidate) => candidate === record.failureClass,
  );
  if (record.failureClass !== undefined && !failureClass) return undefined;
  return {
    verdict,
    riskCategory,
    rolloutPhase,
    rationale: record.rationale,
    ...(failureClass ? { failureClass } : {}),
  };
};

export type AgentToolApprovalOperation =
  | "terminal_execute"
  | "terminal_interact"
  | "file_write"
  | "file_append"
  | "file_edit"
  | "file_read";

const AGENT_TOOL_APPROVAL_OPERATIONS = [
  "terminal_execute",
  "terminal_interact",
  "file_write",
  "file_append",
  "file_edit",
  "file_read",
] as const satisfies readonly AgentToolApprovalOperation[];

export type AgentToolApprovalPromptKind = "terminal" | "file";

export const isAgentToolApprovalOperation = (
  value: unknown,
): value is AgentToolApprovalOperation =>
  typeof value === "string" &&
  (AGENT_TOOL_APPROVAL_OPERATIONS as readonly string[]).includes(value);

export const getAgentToolApprovalPromptKind = (
  operation: AgentToolApprovalOperation | undefined,
): AgentToolApprovalPromptKind | undefined => {
  if (!operation) return undefined;
  if (operation === "terminal_execute" || operation === "terminal_interact") {
    return "terminal";
  }
  return "file";
};

export const getAgentToolApprovalPromptTitle = ({
  operation,
  fallback,
}: {
  operation: AgentToolApprovalOperation | undefined;
  fallback?: string;
}): string | undefined => {
  if (operation === "terminal_execute") {
    return "Allow HackerAI to run this terminal command?";
  }
  if (operation === "terminal_interact") {
    return "Allow HackerAI to interact with this terminal session?";
  }
  if (operation === "file_write") {
    return "Allow HackerAI to create this file?";
  }
  if (operation === "file_append") {
    return "Allow HackerAI to append to this file?";
  }
  if (operation === "file_edit") {
    return "Allow HackerAI to edit this file?";
  }
  if (operation === "file_read") {
    return "Allow HackerAI to read this file?";
  }
  return fallback;
};

export const getAgentToolApprovalPromptDetail = ({
  operation,
  fallback,
}: {
  operation: AgentToolApprovalOperation | undefined;
  fallback?: string;
}): string | undefined => {
  if (operation === "file_read") {
    return "Approve to continue, or deny to stop this file read.";
  }
  const kind = getAgentToolApprovalPromptKind(operation);
  if (kind === "terminal") {
    return "Approve to continue, or deny to stop this command.";
  }
  if (kind === "file") {
    return "Approve to continue, or deny to stop this file change.";
  }
  return fallback;
};

export type AgentToolApprovalRequest = {
  toolCallId: string;
  toolName: string;
  operation: AgentToolApprovalOperation;
  target: string;
  brief?: string;
  justification?: string;
  prefixRule?: string[];
  /** Exact in-memory action context for the separate Auto review call. */
  autoReviewContext?: AgentAutoReviewActionContext;
  /**
   * Set when the host command guard flagged this action on a user's machine.
   * The reason is shown to the user; saved grants and Auto review are skipped
   * so only a person can approve it.
   */
  hostCommandGuard?: string;
  /** The guard's category for `hostCommandGuard`; used only for measurement. */
  hostRiskCategory?: HostCommandRiskCategory;
  /** Narrows `hostRiskCategory` for measured rules; never affects approval. */
  hostRiskReason?: HostRiskReason;
};

export type AgentToolApprovalPendingRequest = {
  approvalId: string;
  toolCallId: string;
  sourceRunId?: string;
  sourceAgentId?: string;
  sourceAgentName?: string;
  operation?: AgentToolApprovalOperation;
  target?: string;
  justification?: string;
  prefixRule?: string[];
  title?: string;
  detail?: string;
  kind?: AgentToolApprovalPromptKind;
  createdAt?: number;
  autoReview?: AgentAutoReviewSummary;
  /**
   * The mode the requesting run started with. It cannot change mid-run, so the
   * composer's selector (which applies to the next message) may differ.
   * Absent on approvals saved before this field existed.
   */
  runPermissionMode?: AgentPermissionMode;
  /** A mandatory host check requires a fresh decision in every mode. */
  isHostSafetyCheck?: boolean;
};

export type AgentToolApprovalPromptRequest = AgentToolApprovalPendingRequest & {
  title: string;
};

export type AgentToolApprovalResult =
  | {
      approved: true;
      approvalId: string;
      sandboxIdentity: AgentApprovalSandboxIdentity;
      /** Present only when a separate reviewer approved this exact action. */
      approvalSource?: "auto_review";
    }
  | {
      approved: false;
      approvalId?: string;
      reason: string;
    };

export type AgentToolApprovalRequester = (
  request: AgentToolApprovalRequest,
) => Promise<AgentToolApprovalResult>;

export type AgentActiveTimeCategory = "terminal_wait" | "sandbox_recovery";

export type AgentActiveTimeMeasurer = <T>(
  category: AgentActiveTimeCategory,
  operation: () => Promise<T>,
) => Promise<T>;

export const AGENT_TOOL_APPROVAL_PROTOCOL_VERSION = 2 as const;

export type AgentToolApprovalAuthorization = {
  issuedAt: number;
  userId: string;
  chatId: string;
  runId: string;
  approvalSessionId: string;
  subscription: SubscriptionTier;
  organizationId?: string;
  signature: string;
};

export type AgentToolApprovalInputRecord = {
  type: "agent-tool-approval";
  protocolVersion?: typeof AGENT_TOOL_APPROVAL_PROTOCOL_VERSION;
  approvalId: string;
  toolCallId: string;
  decision: AgentToolApprovalDecision;
  grant: AgentToolApprovalGrant;
  targetPrefix?: string;
  targetKind?: AgentToolApprovalGrantKind;
  message?: string;
  at?: number;
  authorization?: AgentToolApprovalAuthorization;
};

export type UnsignedAgentToolApprovalInputRecord = Omit<
  AgentToolApprovalInputRecord,
  "authorization" | "protocolVersion"
> & {
  protocolVersion: typeof AGENT_TOOL_APPROVAL_PROTOCOL_VERSION;
  authorization: Omit<AgentToolApprovalAuthorization, "signature">;
};

export interface ToolContext {
  browserSessions?: import("@/lib/ai/tools/utils/browser-sessions").BrowserSessions;
  sandboxManager: SandboxManager;
  /**
   * Resolves once no wait for the user is pending, during which the cloud
   * sandbox is left to pause. Rejects once the run has ended. Background work
   * awaits it before contacting the sandbox, which would wake it.
   */
  whenNoHumanWait?: () => Promise<void>;
  writer: UIMessageStreamWriter;
  userLocation: Geo;
  todoManager: TodoManager;
  userID: string;
  chatId: string;
  /** Isolates child-agent PTYs without changing chat ownership/billing scope. */
  ptyScopeId?: string;
  assistantMessageId?: string;
  /** finding_project_occurrences_v1 decision for this run: findings are
   * compared and read across the chat's project instead of the chat alone. */
  projectFindingsEnabled?: boolean;
  /** Trigger.dev run ID when tools execute inside a durable Agent task. */
  triggerRunId?: string;
  /** Trigger.dev placement region, reused for generated-file storage. */
  triggerRegion?: S3StorageRegion;
  fileAccumulator: FileAccumulator;
  backgroundProcessTracker: BackgroundProcessTracker;
  /** Manages interactive PTY sessions for `run_terminal_cmd` interactive actions. */
  ptySessionManager: PtySessionManager;
  /** Caps aggregated xterm diagnostics across this request or durable task run. */
  ptyParserLogBudget?: PtyParserLogBudget;
  /** Redacts active saved-login values before PTY formatting can wrap or truncate them. */
  redactSavedLoginText?: (text: string) => string;
  mode: ChatMode;
  /** Configured model key for this request, used for model-aware tool capabilities. */
  modelName?: string;
  /** Returns the currently active stream model, including provider fallback legs. */
  getCurrentModelName?: () => string | undefined;
  subscription?: SubscriptionTier;
  isE2BSandbox: IsE2BSandboxFn;
  /** When set, run_terminal_cmd awaits this for each terminal chunk so the run yields and metadata delivery can happen in real time. */
  appendMetadataStream?: AppendMetadataStreamFn;
  /** Callback to report additional tool costs (in dollars) that should be added to the request's total cost. */
  onToolCost?: (costDollars: number) => void;
  /** Callback to report handled provider/tool failures to the request's host runtime. */
  onToolFailure?: ToolFailureLogger;
  /** Measurement-only hook for each Jina Reader request actually sent. */
  onReaderUsage?: ReaderUsageReporter;
  /** Optional approval gate for mutating or command-executing agent tools. */
  requestToolApproval?: AgentToolApprovalRequester;
  /**
   * Human approval for host commands the guard flags. Present in every
   * permission mode when the run has an approval session.
   */
  requestHostCommandApproval?: AgentToolApprovalRequester;
  /** Collect bounded read-only evidence for the separate automatic reviewer. */
  autoReviewEvidenceEnabled?: boolean;
  /** Aggregates active wall time for cost attribution in Trigger-hosted Agent runs. */
  measureAgentActiveTime?: AgentActiveTimeMeasurer;
  /** Observes resource metrics already fetched by E2B health checks. */
  onSandboxResourceMetrics?: SandboxResourceMetricsObserver;
  /** Optional Hermes-style image descriptor for text-only active models. */
  auxiliaryVision?: {
    /** Returns false after the request has failed over to direct vision. */
    isEnabled?: () => boolean;
    /** Distinguishes a user stop from a descriptor timeout/provider failure. */
    isAborted?: () => boolean;
    describeImage: (args: {
      image: string;
      mediaType: string;
      filename?: string;
      source: "file_view";
    }) => Promise<{ description: string }>;
  };
}
