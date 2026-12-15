import { UIMessage } from "ai";
import { Id } from "@/convex/_generated/dataModel";
import type { FileDetails, FilePart } from "./file";

export type ChatMode = "agent" | "ask";

export const CHAT_MODES: readonly ChatMode[] = ["agent", "ask"];

export function isChatMode(value: string | null): value is ChatMode {
  return value !== null && (CHAT_MODES as readonly string[]).includes(value);
}

export type AgentPermissionMode =
  "full_access" | "auto_review" | "ask_approval";

export const AGENT_PERMISSION_MODES: readonly AgentPermissionMode[] = [
  "ask_approval",
  "auto_review",
  "full_access",
];

export const DEFAULT_AGENT_PERMISSION_MODE: AgentPermissionMode = "full_access";

export function isAgentPermissionMode(
  value: unknown,
): value is AgentPermissionMode {
  return (
    typeof value === "string" &&
    (AGENT_PERMISSION_MODES as readonly string[]).includes(value)
  );
}

export function coerceAgentPermissionMode(value: unknown): AgentPermissionMode {
  return isAgentPermissionMode(value) ? value : DEFAULT_AGENT_PERMISSION_MODE;
}

export type SelectedModel =
  "auto" | "hackerai-fast" | "hackerai-pro" | "hackerai-max";

export const SELECTABLE_MODELS: readonly SelectedModel[] = [
  "auto",
  "hackerai-fast",
  "hackerai-pro",
  "hackerai-max",
];

/**
 * Map of legacy ids to the current `SelectedModel` union. Covers two prior
 * shapes:
 *   1. Underlying-model ids from before the HackerAI tier rebrand.
 *   2. Earlier names of the entry tier: `hackerai-lite`, then
 *      `hackerai-standard` (high reasoning). The entry tier is now
 *      `hackerai-fast`, the same model at low reasoning.
 * Used by `coerceSelectedModel` to migrate values on read.
 */
export const LEGACY_MODEL_ID_MAP: Record<string, SelectedModel> = {
  // Migration only: the Sonnet provider is retired, so old browser state now
  // resolves to HackerAI Pro's current provider route.
  "sonnet-4.6": "hackerai-pro",
  "opus-4.6": "hackerai-max",
  "gemini-3-flash": "hackerai-fast",
  "kimi-k2.6": "hackerai-fast",
  // Grok was removed from the picker before the tier rebrand. These variants
  // were entry-level alternatives to the auto router,
  // so map them to the entry tier rather than dropping the user's preference.
  "grok-4.1": "hackerai-fast",
  "grok-4.3": "hackerai-fast",
  "grok-4.5": "hackerai-fast",
  "hackerai-lite": "hackerai-fast",
  // Stored selections, queued messages, goals and in-flight runs created
  // before the rename keep working on the entry tier.
  "hackerai-standard": "hackerai-fast",
};

/**
 * Coerce any stored selected-model string into the current `SelectedModel`
 * union. Returns `null` if the value isn't recognized (caller should fall
 * back to "auto").
 */
export function coerceSelectedModel(
  value: string | null,
): SelectedModel | null {
  if (value === null) return null;
  if ((SELECTABLE_MODELS as readonly string[]).includes(value)) {
    return value as SelectedModel;
  }
  // Use Object.hasOwn (not the `in` operator) to avoid matching inherited
  // properties like "toString" or "constructor" if a hostile/garbage value
  // ever reaches this function via localStorage or the request body.
  if (Object.hasOwn(LEGACY_MODEL_ID_MAP, value)) {
    return LEGACY_MODEL_ID_MAP[value];
  }
  return null;
}

export function isSelectedModel(value: string | null): value is SelectedModel {
  return (
    value !== null && (SELECTABLE_MODELS as readonly string[]).includes(value)
  );
}

export type LimitRescueRequest = {
  type: "paid_daily_free_allowance";
};

export function isLimitRescueRequest(
  value: unknown,
): value is LimitRescueRequest {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { type?: unknown }).type === "paid_daily_free_allowance"
  );
}

export type SubscriptionTier = "free" | "pro" | "pro-plus" | "ultra" | "team";

export const SUBSCRIPTION_TIERS: readonly SubscriptionTier[] = [
  "free",
  "pro",
  "pro-plus",
  "ultra",
  "team",
];

export const PAID_INDIVIDUAL_SUBSCRIPTION_TIERS = [
  "pro",
  "pro-plus",
  "ultra",
] as const satisfies readonly SubscriptionTier[];

export function isSubscriptionTier(value: unknown): value is SubscriptionTier {
  return (
    typeof value === "string" &&
    (SUBSCRIPTION_TIERS as readonly string[]).includes(value)
  );
}

export function isPaidIndividualSubscription(
  value: unknown,
): value is (typeof PAID_INDIVIDUAL_SUBSCRIPTION_TIERS)[number] {
  return (
    typeof value === "string" &&
    (PAID_INDIVIDUAL_SUBSCRIPTION_TIERS as readonly string[]).includes(value)
  );
}

export type ExtraUsageAvailability = Pick<
  ExtraUsageConfig,
  | "enabled"
  | "hasBalance"
  | "balanceDollars"
  | "monthlyRemainingDollars"
  | "autoReloadEnabled"
>;

export function canUseExtraUsage(
  extraUsageConfig: ExtraUsageAvailability | null | undefined,
): boolean {
  if (!extraUsageConfig?.enabled) return false;
  if (
    extraUsageConfig.monthlyRemainingDollars !== undefined &&
    extraUsageConfig.monthlyRemainingDollars <= 0
  ) {
    return false;
  }

  const hasBalance =
    extraUsageConfig.hasBalance ?? (extraUsageConfig.balanceDollars ?? 0) > 0;

  return Boolean(hasBalance || extraUsageConfig.autoReloadEnabled);
}

type MaxModelEntitlementOptions = {
  extraUsageAvailable?: boolean;
  extraUsageConfig?: ExtraUsageAvailability | null;
  /** Pro Plus `pro_plus_max_included_v1` test arm: Max uses included usage. */
  maxIncluded?: boolean;
};

const hasIncludedMax = (
  subscription: SubscriptionTier,
  maxIncluded: boolean | undefined,
): boolean =>
  subscription === "ultra" || (subscription === "pro-plus" && !!maxIncluded);

export function canUseMaxModel(
  subscription: SubscriptionTier,
  options: MaxModelEntitlementOptions = {},
): boolean {
  if (hasIncludedMax(subscription, options.maxIncluded)) return true;
  if (subscription === "free") return false;
  return (
    options.extraUsageAvailable ?? canUseExtraUsage(options.extraUsageConfig)
  );
}

export function withExtraUsageBillingForModel(
  extraUsageConfig: ExtraUsageConfig | undefined,
  model: SelectedModel | null | undefined,
  subscription: SubscriptionTier,
  options: { maxIncluded?: boolean } = {},
): ExtraUsageConfig | undefined {
  if (
    !extraUsageConfig ||
    model !== "hackerai-max" ||
    hasIncludedMax(subscription, options.maxIncluded)
  ) {
    return extraUsageConfig;
  }

  return {
    ...extraUsageConfig,
    chargeAllUsage: true,
  };
}

export const normalizeMaxModelForSubscription = (
  model: SelectedModel | null | undefined,
  subscription: SubscriptionTier,
  options: MaxModelEntitlementOptions = {},
): SelectedModel | null | undefined => {
  if (model === "hackerai-max" && !canUseMaxModel(subscription, options)) {
    return "hackerai-pro";
  }
  return model;
};

export function normalizeSelectedModelForSubscription(
  model: SelectedModel | null | undefined,
  subscription: SubscriptionTier,
): SelectedModel {
  if (subscription === "free") return "auto";
  return model ?? "auto";
}

export function normalizeSelectedModelOverrideForSubscription(
  model: SelectedModel | null | undefined,
  subscription: SubscriptionTier,
): SelectedModel | undefined {
  if (subscription === "free") return "auto";
  return model ?? undefined;
}

export interface SidebarFile {
  path: string;
  content: string;
  language?: string;
  range?: {
    start: number;
    end?: number;
  };
  action?:
    | "viewing"
    | "reading"
    | "creating"
    | "editing"
    | "writing"
    | "searching"
    | "appending";
  toolCallId?: string;
  /** Whether the file operation is currently executing */
  isExecuting?: boolean;
  /** Original content before edit (for diff view) */
  originalContent?: string;
  /** Modified content after edit (for diff view) */
  modifiedContent?: string;
  /** Error message if the operation failed */
  error?: string;
  /** Media type for viewed multimodal files */
  mediaType?: string;
  /** File size for viewed multimodal files */
  sizeBytes?: number;
  /** File kind for viewed multimodal files */
  kind?: "image" | "pdf";
  /** Display filename returned by the file tool */
  filename?: string;
  /** Preview images for viewed images/PDF pages */
  previewFiles?: Array<FilePart & { page?: number }>;
  /** PDF pages rendered for this view action */
  renderedPages?: number[];
  /** Maximum PDF pages rendered for this view action */
  renderedPageLimit?: number;
  /** Whether the PDF view was truncated to the render limit */
  truncatedPages?: boolean;
  /** Total PDF page count when known */
  pageCount?: number;
  /** Non-fatal preview upload/render error */
  previewError?: string;
}

/** Which tool input field a producer chose as `SidebarTerminal.command`. */
export type SidebarTerminalCommandSource =
  "command" | "brief" | "interactive_brief";

export interface SidebarTerminal {
  /** One explicit user click; discarded when the sidebar selection closes. */
  browserTakeoverRequest?: { requestId: string; sessionId: string };
  command: string;
  /**
   * Diagnostic provenance set by the producer that chose `command`; absent
   * for labels, formatted send input or older producers. Never affects UI.
   */
  commandSource?: SidebarTerminalCommandSource;
  output: string;
  isExecuting: boolean;
  /** Structured process exit code, available after command completion. */
  exitCode?: number | null;
  /** Distinguishes approval review from actual process execution. */
  executionPhase?:
    | "reviewing"
    | "awaiting_approval"
    | "executing"
    | "completed"
    | "failed"
    | "interrupted"
    | "stopped";
  isBackground?: boolean;
  /** Legacy run_terminal_cmd: input.interactive — true if PTY-backed session. */
  isInteractive?: boolean;
  /** E2B process ID (only for E2B sandboxes). */
  pid?: number | null;
  /** Local session identifier (only for local sandboxes). */
  session?: string | null;
  toolCallId: string;
  shellAction?: string;
  /** The raw input sent via the `send` action — string or array of tokens. */
  input?: string | string[];
  /** Raw PTY bytes for xterm.js rendering (preserves colors and cursor sequences). */
  rawBytes?: string;
}

export interface SidebarProxy {
  /** The proxy tool name, e.g. "list_requests", "send_request" */
  proxyAction: string;
  command: string;
  output: string;
  isExecuting: boolean;
  toolCallId: string;
}

export interface WebSearchResult {
  title: string;
  url: string;
  content: string;
  date: string | null;
  lastUpdated: string | null;
}

export interface SidebarWebSearch {
  query: string;
  results: WebSearchResult[];
  isSearching: boolean;
  toolCallId: string;
}

export const VALID_NOTE_CATEGORIES = [
  "general",
  "findings",
  "methodology",
  "questions",
  "plan",
] as const;

export type NoteCategory = (typeof VALID_NOTE_CATEGORIES)[number];

export interface SidebarNote {
  note_id: string;
  title: string;
  /** Full content, or a truncated preview when `preview_truncated` is set. */
  content: string;
  category: NoteCategory;
  tags: string[];
  updated_at: number;
  /** Present on legacy list outputs. */
  _creationTime?: number;
  /** Relevant-recall metadata; absent on legacy outputs. */
  target?: string;
  observed_at?: number;
  recheck?: "recheck_due" | "observation_date_unknown";
  preview_truncated?: boolean;
  /** get_note: this is one page of a longer note. */
  partial_content?: boolean;
}

export interface SidebarNotes {
  action: "create" | "list" | "update" | "delete" | "get";
  notes: SidebarNote[];
  totalCount: number;
  /** list: more matching notes exist beyond this bounded page. */
  hasMore?: boolean;
  isExecuting: boolean;
  /** The action ended in a failure; shown instead of an empty result. */
  error?: string;
  toolCallId: string;
  /** For create/update/delete - the affected note title */
  affectedTitle?: string;
  /** For create - the new note ID */
  newNoteId?: string;
  /** For update - original note data before update (for before/after comparison) */
  original?: {
    title: string;
    content: string;
    category: string;
    tags: string[];
  };
  /** For update - modified note data after update (for before/after comparison) */
  modified?: {
    title: string;
    content: string;
    category: string;
    tags: string[];
  };
}

export interface SidebarSharedFiles {
  files: Array<{
    name: string;
    mediaType?: string;
    fileId?: string;
    s3Key?: string;
    sizeBytes?: number;
  }>;
  requestedPaths: string[];
  isExecuting: boolean;
  toolCallId: string;
}

export interface SidebarFinding {
  findingId: string;
  title: string;
  target: string;
  endpoint?: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  cvssScore: number;
  isExecuting: boolean;
  toolCallId: string;
}

export interface SidebarToolError {
  kind: "tool-error";
  errorKind: "validation" | "execution" | "not_found";
  toolName: string;
  action: string;
  title: string;
  summary: string;
  nextStep: string;
  issues?: Array<{
    field: string;
    problem: string;
  }>;
  isExecuting: false;
  toolCallId: string;
}

export interface SidebarSubagents {
  kind: "subagents";
  parentMessageId: string;
  toolCallId: string;
  selectedSubagentId?: string;
}

export interface SidebarSubagentOrigin {
  kind: "subagent";
  subagentId: string;
  /** Latest sidebar-compatible child tool when the transcript was clicked. */
  liveToolCallId?: string;
  returnContent: SidebarSubagents;
}

export interface SidebarWorkspaceFiles {
  kind: "workspace-files";
  chatId: string;
  toolCallId: string;
}

export const isSidebarWorkspaceFiles = (
  content: SidebarContent,
): content is SidebarWorkspaceFiles =>
  "kind" in content && content.kind === "workspace-files";

export interface SidebarGoal {
  kind: "goal";
  chatId: string;
  toolCallId?: string;
}

type SidebarContentValue =
  | SidebarGoal
  | SidebarWorkspaceFiles
  | SidebarFile
  | SidebarTerminal
  | SidebarProxy
  | SidebarWebSearch
  | SidebarNotes
  | SidebarFinding
  | SidebarToolError
  | SidebarSharedFiles
  | SidebarSubagents;

export type SidebarContent = SidebarContentValue & {
  origin?: SidebarSubagentOrigin;
};

export const isSidebarSubagents = (
  content: SidebarContent,
): content is SidebarSubagents =>
  "kind" in content && content.kind === "subagents";

export const isSidebarFile = (
  content: SidebarContent,
): content is SidebarFile => {
  return "path" in content && !("requestedPaths" in content);
};

export const isSidebarTerminal = (
  content: SidebarContent,
): content is SidebarTerminal => {
  return "command" in content && !("proxyAction" in content);
};

export const isSidebarProxy = (
  content: SidebarContent,
): content is SidebarProxy => {
  return "proxyAction" in content;
};

export const isSidebarWebSearch = (
  content: SidebarContent,
): content is SidebarWebSearch => {
  return "results" in content && "query" in content;
};

export const isSidebarNotes = (
  content: SidebarContent,
): content is SidebarNotes => {
  return "notes" in content && "action" in content;
};

export const isSidebarFinding = (
  content: SidebarContent,
): content is SidebarFinding => {
  return "findingId" in content;
};

export const isSidebarToolError = (
  content: SidebarContent,
): content is SidebarToolError => {
  return "kind" in content && content.kind === "tool-error";
};

export const isSidebarSharedFiles = (
  content: SidebarContent,
): content is SidebarSharedFiles => {
  return "requestedPaths" in content;
};

export const TODO_STATUS_VALUES = [
  "pending",
  "in_progress",
  "completed",
  "cancelled",
] as const;

export type TodoStatus = (typeof TODO_STATUS_VALUES)[number];

export interface Todo {
  id: string;
  content: string;
  status: TodoStatus;
  sourceMessageId?: string;
}

export interface TodoBlockProps {
  todos: Todo[];
  inputTodos?: TodoWriteInput["todos"];
  blockId: string;
  messageId: string;
}

export interface TodoWriteInput {
  merge?: boolean;
  todos?: Array<{
    id: string;
    content?: string;
    status?: Todo["status"];
    sourceMessageId?: string;
  }>;
}

export type ChatStatus = "submitted" | "streaming" | "ready" | "error";

export type MessageMetadata = {
  goal?: { sent?: boolean; achievedElapsedMs?: number };
  feedbackType?: "positive" | "negative";
  isAutoContinue?: boolean;
  mode?: "agent" | "ask";
  createdAt?: number;
  generationStartedAt?: number;
  generationTimeMs?: number;
  recoverySourceMessageId?: string;
  /** SDK-generated message IDs can differ from the run that wrote them. */
  triggerRunId?: string;
  localContinuationRunId?: string;
  /** Saved after an explicit Stop ended this turn; never inferred locally. */
  userStopped?: boolean;
};

export type ChatMessage = UIMessage<MessageMetadata> & {
  createdAt?: number;
  fileDetails?: FileDetails[];
  sourceMessageId?: string;
};

/** Portion of an included deduction still held in its latest allowance cycle. */
export type IncludedUsageDebit = {
  cycleId: string;
  remainingPoints: number;
};

/** Unrefunded points held against an applied wallet debit. */
export type ExtraUsageDebit = {
  operationId: string;
  remainingPoints: number;
};

export type ExtraUsageRefundAllocation = ExtraUsageDebit & {
  amountPoints: number;
};

export type RateLimitInfo = {
  remaining: number;
  resetTime: Date;
  limit: number;
  // Monthly token bucket details for paid users
  monthly?: { remaining: number; limit: number; resetTime: Date };
  // Included-bucket points deducted for potential refund on error
  pointsDeducted?: number;
  includedUsageDebit?: IncludedUsageDebit;
  // Extra usage points deducted (only set when extra usage balance was used)
  extraUsagePointsDeducted?: number;
  extraUsageDebits?: readonly ExtraUsageDebit[];
  /** Durable operation identity of the initial wallet debit, if any. */
  extraUsageAdmissionOperationId?: string;
  // True when rate limiting was skipped (Redis not configured)
  rateLimitSkipped?: boolean;
};

export interface ExtraUsageConfig {
  enabled: boolean;
  /** Whether user has prepaid balance available */
  hasBalance?: boolean;
  /** Current balance in dollars (for UI display) */
  balanceDollars?: number;
  /** Optional monthly extra-usage spending cap in dollars */
  monthlyCapDollars?: number;
  /** Extra-usage spend already consumed in the current month */
  monthlySpentDollars?: number;
  /** Remaining extra-usage spend allowed by the monthly cap */
  monthlyRemainingDollars?: number;
  /** Whether auto-reload is enabled (can use extra usage even with $0 balance) */
  autoReloadEnabled?: boolean;
  /** Bypass included plan credits and bill the full request as Extra Usage */
  chargeAllUsage?: boolean;
}

export interface QueuedMessage {
  deliveryStatus?: "sending" | "failed" | "active";
  /** A steer the Agent never read, returned after its run ended. */
  fromSteer?: boolean;
  /** The server is sending it as the next turn after the run that finished. */
  dispatching?: boolean;
  /** Stored on the server, where a finished run can send it. */
  onServer?: boolean;
  /** Waits for the user to send it; automatic delivery stops at it. */
  held?: boolean;
  firstAttemptAt?: number;
  id: string;
  text: string;
  files?: import("@/types/file").FileMessagePart[];
  timestamp: number;
}

/** What sending does while an Agent run is working. */
export type QueueBehavior = "steer" | "queue" | "stop-and-send";

/**
 * Persisted sandbox selection: legacy `e2b` means any managed cloud sandbox,
 * `desktop` is the legacy Desktop alias; `environment:<uuid>` and
 * `desktop-environment:<uuid>` identify persistent installations.
 * Other strings are legacy connection IDs. Runtime
 * telemetry identifies the concrete cloud provider separately.
 */
export type SandboxPreference = "e2b" | "desktop" | (string & {});

/**
 * Preview message for share dialog (full message structure with parts)
 */
export interface PreviewMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content?: string;
  parts: any[];
  fileDetails?: FileDetails[];
}

/**
 * Shared chat entry returned by getUserSharedChats query
 */
export interface SharedChat {
  _id: Id<"chats">;
  id: string;
  title: string;
  share_id: string;
  share_date: number;
  update_time: number;
}
