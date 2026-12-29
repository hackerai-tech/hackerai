"use client";

import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  ReactNode,
} from "react";
import { useAccessToken, useAuth } from "@workos-inc/authkit-nextjs/components";
import {
  type ChatMode,
  type AgentPermissionMode,
  type SelectedModel,
  type SidebarContent,
  type QueuedMessage,
  type QueueBehavior,
  type SandboxPreference,
  isChatMode,
  isSidebarTerminal,
  normalizeSelectedModelForSubscription,
} from "@/types/chat";
import type { Todo } from "@/types";
import {
  mergeTodos as mergeTodosUtil,
  computeReplaceAssistantTodos,
  type TodoLike,
} from "@/lib/utils/todo-utils";
import type { UploadedFileState } from "@/types/file";
import type { FileMessagePart } from "@/types/file";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  clearSavedLoginReauth,
  getSavedLoginReauth,
} from "@/app/hooks/useSavedLogins";
import {
  useSandboxPreference,
  type SetSandboxPreference,
  type DesktopBridgeStatus,
} from "@/app/hooks/useSandboxPreference";
import {
  DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
  isTauriEnvironment,
} from "@/app/hooks/useTauri";
import { useFollowUpBehavior } from "@/app/hooks/useFollowUpBehavior";
import { useServerMessageQueue } from "@/app/hooks/useServerMessageQueue";
import {
  parseEntitlements,
  resolveSubscriptionTier,
} from "@/lib/auth/entitlements";
import { clearSharedToken, setSharedToken } from "@/lib/auth/shared-token";
import { chatSidebarStorage } from "@/lib/utils/sidebar-storage";
import { useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { isSubscriptionTier, type SubscriptionTier } from "@/types";
import { v4 as uuidv4 } from "uuid";
import { toast } from "sonner";
import {
  readChatMode,
  readAgentPermissionMode,
  writeChatMode,
  writeAgentPermissionMode,
  readSelectedModel,
  writeSelectedModel,
  cleanupExpiredDrafts,
  markHasAuthenticatedBefore,
} from "@/lib/utils/client-storage";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import {
  getAgentFirstDefaultDecision,
  normalizeAgentFirstSandboxType,
} from "@/lib/activation/agent-first-default";
import { resolveFreeDesktopSandboxPreference } from "@/lib/activation/free-desktop-sandbox";
import type { FreeAgentActivationStatus } from "@/lib/activation/free-agent-activation";
import {
  selectFreeAgentGateSandboxPreference,
  useFreeAgentActivationStatus,
} from "@/app/hooks/useFreeAgentActivation";
import { useDetectedPlatform } from "@/app/download/DownloadSection";
import {
  ComposerStateProvider,
  useComposerActions,
} from "@/app/contexts/ComposerState";

const ENTITLEMENT_REFRESH_TIMEOUT_MS = 5_000;
const ENTITLEMENT_REFRESH_RETRY_DELAYS_MS = [1_000, 3_000] as const;
const EMPTY_MESSAGE_QUEUE: QueuedMessage[] = [];
const DESKTOP_CHECKOUT_REFRESH_WINDOW_MS = 15 * 60_000;
const DESKTOP_CHECKOUT_FOCUS_THROTTLE_MS = 5_000;

const entitlementScopeKey = (userId: string, organizationId?: string | null) =>
  JSON.stringify([userId, organizationId ?? null]);

/**
 * The scope a /api/entitlements answer was requested in, and the scope the
 * server resolved it for. They differ when an unscoped session was resolved
 * through its only active organization.
 */
type EntitlementApiResolution = {
  requestScope: string;
  resolvedScope: string;
  /**
   * The AuthKit token tier when the answer was applied. Only a token that
   * differs from it is newer evidence than the server's answer.
   */
  tokenTier: SubscriptionTier | null;
};

const entitlementResolutionCovers = (
  resolution: EntitlementApiResolution | null,
  scope: string | null,
) =>
  scope !== null &&
  resolution !== null &&
  (resolution.requestScope === scope || resolution.resolvedScope === scope);

// A provisional Free answer (billing not verified) is rechecked at most this
// many times per scope, never before the delay the server names. A server
// delay beyond the maximum is honored by not rechecking automatically.
const MAX_PROVISIONAL_ENTITLEMENT_RECHECKS = 2;
const ENTITLEMENT_RECHECK_DELAY_BOUNDS_MS = [1_000, 600_000] as const;

/**
 * The minimum retry delay a retryable response names in `Retry-After`
 * (seconds or an HTTP date), or undefined when absent or invalid.
 */
function readRetryAfterMs(response: Response): number | undefined {
  const value = response.headers?.get?.("Retry-After")?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

// Transient /api/entitlements failures: the session may still be valid.
const isTransientEntitlementStatus = (status: number) =>
  status === 429 || status >= 500;

/** A /api/entitlements answer this scope may apply. */
type EntitlementAnswer = {
  /** The authorized tier, or null when the server named none. */
  subscription: SubscriptionTier | null;
  refreshedTokenTier: SubscriptionTier;
  /** The organization an unscoped session moves into. */
  adoptedOrganizationId?: string;
  /** Present when the answer is provisional Free and may be rechecked. */
  recheckAfterMs?: number;
};

/**
 * Validate an answer against the selected organization. The server answers
 * for the session cookie's organization, which can diverge from the selected
 * one during a switch. With an organization selected, only an answer naming
 * that organization applies: one naming another, or none (for example after a
 * failed session refresh), is rejected (null) so it neither applies a tier
 * nor resolves this scope. An unscoped session adopts the organization the
 * server resolved from its only active membership.
 */
function readEntitlementAnswer(
  data: Record<string, unknown>,
  selectedOrganizationId: string | undefined,
): EntitlementAnswer | null {
  const named = data.organizationId;
  let adoptedOrganizationId: string | undefined;
  if (selectedOrganizationId) {
    if (named !== selectedOrganizationId) return null;
  } else if (named !== undefined && named !== null) {
    if (typeof named !== "string" || !/^org_[0-9A-Za-z]+$/.test(named)) {
      return null;
    }
    adoptedOrganizationId = named;
  }
  const recheck = data.recheckAfterMs;
  const [minRecheck] = ENTITLEMENT_RECHECK_DELAY_BOUNDS_MS;
  return {
    subscription: isSubscriptionTier(data.subscription)
      ? data.subscription
      : null,
    refreshedTokenTier: resolveSubscriptionTier(
      parseEntitlements(data.entitlements),
    ),
    adoptedOrganizationId,
    recheckAfterMs:
      typeof recheck === "number" && Number.isFinite(recheck)
        ? Math.max(minRecheck, recheck)
        : undefined,
  };
}

/** A pending recheck of a provisional answer, valid only for its resolution. */
type EntitlementRecheck = {
  resolution: EntitlementApiResolution;
  count: number;
  delayMs: number;
  due: boolean;
};

/**
 * The earliest time a scope may ask /api/entitlements again: after a
 * transient failure (Retry-After), or after a provisional answer
 * (recheckAfterMs). `provisionalRechecks` marks the latter and carries the
 * recheck count, so returning to the scope before the deadline restores its
 * provisional Free answer instead of asking early.
 */
type EntitlementDeadline = { at: number; provisionalRechecks?: number };

/**
 * Record a scope's deadline; each scope keeps its own, and a new deadline
 * never shortens a later one the scope already has.
 */
function recordEntitlementDeadline(
  deadlines: Map<string, EntitlementDeadline>,
  scope: string,
  at: number,
  provisionalRechecks?: number,
): EntitlementDeadline {
  const now = Date.now();
  for (const [key, deadline] of deadlines) {
    if (deadline.at <= now) deadlines.delete(key);
  }
  const existing = deadlines.get(scope);
  const recorded = {
    at: Math.max(at, existing?.at ?? at),
    provisionalRechecks: provisionalRechecks ?? existing?.provisionalRechecks,
  };
  deadlines.set(scope, recorded);
  return recorded;
}

function pendingEntitlementDeadline(
  deadlines: Map<string, EntitlementDeadline>,
  scope: string,
): EntitlementDeadline | undefined {
  const deadline = deadlines.get(scope);
  return deadline && Date.now() < deadline.at ? deadline : undefined;
}

/** A paid-token checkout refresh to retry after a transient failure. */
type ExplicitEntitlementRetry = {
  scope: string;
  count: number;
  delayMs: number;
  phase: "waiting" | "due" | "running";
};

interface GlobalStateType {
  // File upload state
  uploadedFiles: UploadedFileState[];
  getUploadedFiles: () => UploadedFileState[];
  setUploadedFiles: (files: UploadedFileState[]) => void;
  addUploadedFile: (file: UploadedFileState) => void;
  removeUploadedFile: (target: number | UploadedFileState["file"]) => void;
  updateUploadedFile: (
    target: number | UploadedFileState["file"],
    updates: Partial<UploadedFileState>,
  ) => void;

  // Token tracking function
  getTotalTokens: () => number;

  // File upload status tracking
  isUploadingFiles: boolean;

  // Chat mode state
  chatMode: ChatMode;
  setChatMode: (mode: ChatMode) => void;
  chatModeAccessResolved: boolean;
  paidAgentOnlyActive: boolean;
  freeDesktopAgentOnlyActive: boolean;

  // Free web Agent activation experiment (HAC-246). The gate makes the
  // composer Agent-only after the introductory Ask replies are used.
  freeAgentActivationStatus: FreeAgentActivationStatus | null;
  freeAgentGateActive: boolean;
  /**
   * Free Ask sends must keep their draft until /api/chat admits them: the
   * user is in the test variant, or eligible with a status not yet known.
   */
  freeAskAwaitsAdmission: boolean;
  refreshFreeAgentActivation: () => void;

  // Computer sidebar state (right side)
  sidebarOpen: boolean;
  sidebarOpenRequest: number;
  sidebarExplicitCloseCount: number;
  setSidebarOpen: (open: boolean) => void;
  sidebarContent: SidebarContent | null;
  setSidebarContent: (content: SidebarContent | null) => void;

  // Chat sidebar state (left side)
  chatSidebarOpen: boolean;
  setChatSidebarOpen: (open: boolean) => void;
  optimisticChatId: string | null;
  setOptimisticChatId: (chatId: string | null) => void;
  activeProjectId: string | null;
  setActiveProjectId: React.Dispatch<React.SetStateAction<string | null>>;

  // Todos state
  todos: Todo[];
  setTodos: (todos: Todo[]) => void;
  mergeTodos: (todos: TodoLike[]) => void;
  replaceAssistantTodos: (todos: Todo[], sourceMessageId?: string) => void;

  // UI state
  isTodoPanelExpanded: boolean;
  setIsTodoPanelExpanded: (expanded: boolean) => void;

  // Subscription state
  subscription: SubscriptionTier;
  isCheckingProPlan: boolean;

  // Rate limit warning dismissal state
  hasUserDismissedRateLimitWarning: boolean;
  setHasUserDismissedRateLimitWarning: (dismissed: boolean) => void;

  // Message queue state (for Agent mode)
  messageQueue: QueuedMessage[];
  queueChatId: string | null;
  selectMessageQueue: (chatId: string) => void;
  queueMessage: (text: string, files?: FileMessagePart[]) => string | undefined;
  updateQueuedMessage: (id: string, text: string) => void;
  editingQueuedMessageId: string | null;
  setEditingQueuedMessageId: (messageId: string | null) => void;
  removeQueuedMessage: (id: string) => void;
  setQueuedMessageDelivery: (
    id: string,
    status: NonNullable<QueuedMessage["deliveryStatus"]>,
    firstAttemptAt: number,
  ) => void;
  clearQueue: () => void;

  // What sending does while an Agent run is working
  queueBehavior: QueueBehavior;
  setQueueBehavior: (behavior: QueueBehavior) => void;
  /** Mid-run steering rollout; off keeps queue and stop-and-send only. */
  agentSteeringEnabled: boolean;

  // Sandbox preference (for Agent mode)
  sandboxPreference: SandboxPreference;
  setSandboxPreference: SetSandboxPreference;
  resetSandboxPreference: () => void;

  // Agent tool approval behavior
  agentPermissionMode: AgentPermissionMode;
  setAgentPermissionMode: (mode: AgentPermissionMode) => void;

  // Desktop bridge active (Centrifugo-based desktop sandbox)
  desktopBridgeActive: boolean;
  desktopBridgeStatus: DesktopBridgeStatus;
  desktopEnvironmentId?: string;
  retryDesktopBridge: () => void;

  // Whether a local sandbox (desktop or remote) is available
  hasLocalSandbox: boolean;

  // Active local sandbox connections, shared to avoid duplicate Convex subscriptions
  localConnections: LocalSandboxConnection[] | undefined;

  // The embedded Desktop default for free Agent mode, when present.
  defaultLocalSandboxPreference: SandboxPreference | null;

  // Model selection
  selectedModel: SelectedModel;
  setSelectedModel: (model: SelectedModel) => void;

  // Utility methods
  getInput: () => string;
  clearInput: () => void;
  clearUploadedFiles: () => void;
  /** Explicit user open; Computer selects the matching tab. Background replacement uses setSidebarContent. */
  openSidebar: (content: SidebarContent) => void;
  /** Restore a chat's remembered Computer sidebar without counting as a fresh open request. */
  restoreSidebar: (content: SidebarContent | null) => void;
  updateSidebarContent: (updates: Partial<SidebarContent>) => void;
  consumeBrowserTakeoverRequest: (requestId: string) => void;
  closeSidebar: (options?: { preserveForChat?: boolean }) => void;
  toggleChatSidebar: () => void;
  initializeChat: (chatId: string, fromRoute?: boolean) => void;
  initializeNewChat: () => string | void;
  // Tracks chat navigation before its destination route commits.
  markChatNavigationStarted: () => void;
  getChatNavigationRevision: () => number;

  // Team pricing dialog state
  teamPricingDialogOpen: boolean;
  setTeamPricingDialogOpen: (open: boolean) => void;

  // Team welcome dialog state
  teamWelcomeDialogOpen: boolean;
  setTeamWelcomeDialogOpen: (open: boolean) => void;

  // PentestGPT migration confirm dialog state
  migrateFromPentestgptDialogOpen: boolean;
  setMigrateFromPentestgptDialogOpen: (open: boolean) => void;

  // Server-derived hint indicating whether the regional subscription-first gate
  // could apply to this request so non-regional Free users skip the loading flash.
  regionalSubscriptionFirstPossible: boolean;

  // Register a chat reset function that will be invoked on initializeNewChat
  setChatReset: (fn: (() => string | void) | null) => void;
  // Register stream cleanup that runs before navigating to another chat
  setChatNavigationHandler: (fn: ((nextChatId: string) => void) | null) => void;
}

export interface SidebarContentContextType {
  sidebarOpen: boolean;
  sidebarOpenRequest: number;
  sidebarExplicitCloseCount: number;
  setSidebarOpen: (open: boolean) => void;
  sidebarContent: SidebarContent | null;
  setSidebarContent: (content: SidebarContent | null) => void;
  openSidebar: (content: SidebarContent) => void;
  restoreSidebar: (content: SidebarContent | null) => void;
  updateSidebarContent: (updates: Partial<SidebarContent>) => void;
  consumeBrowserTakeoverRequest: (requestId: string) => void;
  closeSidebar: (options?: { preserveForChat?: boolean }) => void;
}

type GlobalStateBaseType = Omit<
  GlobalStateType,
  keyof SidebarContentContextType | "optimisticChatId"
>;

export type SidebarToolMatchSnapshot = {
  sidebarOpen: boolean;
  sidebarContent: SidebarContent | null;
};

type GlobalStateActionsType = Pick<
  GlobalStateType,
  | "closeSidebar"
  | "consumeBrowserTakeoverRequest"
  | "getChatNavigationRevision"
  | "initializeChat"
  | "initializeNewChat"
  | "markChatNavigationStarted"
  | "openSidebar"
  | "restoreSidebar"
  | "setActiveProjectId"
  | "setChatSidebarOpen"
  | "setOptimisticChatId"
  | "setSandboxPreference"
  | "setSidebarContent"
  | "setSidebarOpen"
  | "updateSidebarContent"
> & {
  getSidebarSnapshot: () => SidebarToolMatchSnapshot;
};

const GlobalStateContext = createContext<GlobalStateBaseType | undefined>(
  undefined,
);
const GlobalStateActionsContext = createContext<
  GlobalStateActionsType | undefined
>(undefined);
export interface SidebarVisibilityContextType {
  sidebarOpen: boolean;
  sidebarExplicitCloseCount: number;
  isGoalSidebar: boolean;
}

type SidebarToolMatchStore = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => SidebarToolMatchSnapshot;
};

const SidebarContentContext = createContext<
  SidebarContentContextType | undefined
>(undefined);
const SidebarVisibilityContext = createContext<
  SidebarVisibilityContextType | undefined
>(undefined);
const SidebarToolMatchStoreContext = createContext<
  SidebarToolMatchStore | undefined
>(undefined);
const OptimisticChatIdContext = createContext<string | null | undefined>(
  undefined,
);

interface GlobalStateProviderProps {
  children: ReactNode;
  hasPendingReferralAttribution?: boolean;
  regionalSubscriptionFirstPossible?: boolean;
}

interface LocalSandboxConnection {
  connectionId: string;
  environmentId?: string;
  createdAt?: number;
  name: string;
  osInfo?: {
    platform: string;
    arch: string;
    release: string;
    hostname: string;
  };
  isDesktop: boolean;
  capabilities: {
    commands: boolean;
    pty: boolean;
    files?: boolean;
  };
}

const GlobalStateProviderInner: React.FC<GlobalStateProviderProps> = ({
  children,
  hasPendingReferralAttribution = false,
  regionalSubscriptionFirstPossible = true,
}) => {
  const { clearInput, getInput } = useComposerActions();
  const {
    user,
    entitlements,
    loading: authLoading,
    organizationId,
    refreshAuth,
  } = useAuth();
  const { refresh: refreshAccessToken } = useAccessToken();
  const isMobile = useIsMobile();
  const prevIsMobile = useRef(isMobile);
  const shownReferralRewardNotificationsRef = useRef(new Set<string>());
  const initialSavedChatModeRef = useRef<ChatMode | null>(null);
  const hasUserSelectedModeThisSessionRef = useRef(false);
  const agentFirstDefaultAppliedRef = useRef(false);
  const [uploadedFiles, setUploadedFilesState] = useState<UploadedFileState[]>(
    [],
  );
  const uploadedFilesRef = useRef<UploadedFileState[]>([]);
  const getUploadedFiles = useCallback(() => uploadedFilesRef.current, []);
  // Admission and composer cleanup must observe attachment changes immediately,
  // before React publishes the corresponding render.
  const setUploadedFiles = useCallback(
    (
      update:
        | UploadedFileState[]
        | ((files: UploadedFileState[]) => UploadedFileState[]),
    ) => {
      const next =
        typeof update === "function"
          ? update(uploadedFilesRef.current)
          : update;
      uploadedFilesRef.current = next;
      setUploadedFilesState(next);
    },
    [],
  );
  const [chatMode, setChatModeState] = useState<ChatMode>(() => {
    const saved = readChatMode();
    if (!isChatMode(saved)) return "ask";
    initialSavedChatModeRef.current = saved;
    return saved;
  });
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarOpenRequest, setSidebarOpenRequest] = useState(0);
  const [sidebarExplicitCloseCount, setSidebarExplicitCloseCount] = useState(0);
  const [sidebarContent, setSidebarContent] = useState<SidebarContent | null>(
    null,
  );
  const [subscription, setSubscription] = useState<SubscriptionTier>("free");
  const setSubscriptionWithNormalize = useCallback((tier: SubscriptionTier) => {
    setSubscription(tier);
  }, []);
  const [isCheckingProPlan, setIsCheckingProPlan] = useState(false);
  // Entitlements belong to a user in one organization. Everything learned from
  // /api/entitlements is keyed by this scope so an organization switch cannot
  // keep another organization's tier or spend its request/retry budget.
  const entitlementScope = user
    ? entitlementScopeKey(user.id, organizationId)
    : null;
  // Async entitlement work compares against the committed scope to discard
  // results that a newer user or organization selection made obsolete.
  const currentEntitlementScopeRef = useRef(entitlementScope);
  useLayoutEffect(() => {
    currentEntitlementScopeRef.current = entitlementScope;
  }, [entitlementScope]);
  const [entitlementApiResolution, setEntitlementApiResolution] =
    useState<EntitlementApiResolution | null>(null);
  // Read by async failure handling, which must not act on a stale closure.
  const entitlementApiResolutionRef = useRef(entitlementApiResolution);
  useLayoutEffect(() => {
    entitlementApiResolutionRef.current = entitlementApiResolution;
  }, [entitlementApiResolution]);
  // Per scope, the earliest time it may ask /api/entitlements again, so no
  // retry or recheck precedes the server's Retry-After or recheckAfterMs and
  // activity in one organization cannot shorten another's wait.
  const entitlementDeadlinesRef = useRef(
    new Map<string, EntitlementDeadline>(),
  );
  const [entitlementRecheck, setEntitlementRecheck] =
    useState<EntitlementRecheck | null>(null);
  const entitlementRecheckRef = useRef(entitlementRecheck);
  useLayoutEffect(() => {
    entitlementRecheckRef.current = entitlementRecheck;
  }, [entitlementRecheck]);
  const [explicitEntitlementRetry, setExplicitEntitlementRetry] =
    useState<ExplicitEntitlementRetry | null>(null);
  // A same-user background AuthKit handoff started here. AuthKit reports
  // `loading` while it runs; that must not hide already-resolved access.
  const [entitlementAuthHandoff, setEntitlementAuthHandoff] = useState<{
    userId: string;
    scopes: readonly string[];
  } | null>(null);
  const [entitlementRefreshRetryNonce, setEntitlementRefreshRetryNonce] =
    useState(0);
  const subscriptionFromEntitlements = useMemo<SubscriptionTier | null>(() => {
    if (!Array.isArray(entitlements)) return null;
    return resolveSubscriptionTier(entitlements);
  }, [entitlements]);
  // Read by async entitlement work: a paid token is not rechecked
  // automatically, so a failed checkout refresh for it schedules its own
  // retry, and each API resolution records the token it was applied over.
  const entitlementTokenTierRef = useRef(subscriptionFromEntitlements);
  useLayoutEffect(() => {
    entitlementTokenTierRef.current = subscriptionFromEntitlements;
  }, [subscriptionFromEntitlements]);
  const paidEntitlementToken =
    subscriptionFromEntitlements !== null &&
    subscriptionFromEntitlements !== "free";
  const entitlementHandoffActive =
    entitlementAuthHandoff !== null &&
    user?.id === entitlementAuthHandoff.userId &&
    entitlementScope !== null &&
    entitlementAuthHandoff.scopes.includes(entitlementScope);
  // Initial authentication and user-initiated changes keep the loading guard.
  const entitlementAuthLoading = authLoading && !entitlementHandoffActive;

  /**
   * Sync AuthKit and the shared access token after /api/entitlements wrote a
   * refreshed session. `targetOrganizationId` moves an unscoped session into
   * the organization the server resolved, so the token Convex receives carries
   * it. `scopes` are the scopes the operation owns; once the user selects
   * another, the handoff stops and its token is discarded.
   */
  const handOffEntitlementSession = useCallback(
    async ({
      userId,
      targetOrganizationId,
      scopes,
      background,
    }: {
      userId: string;
      targetOrganizationId: string | undefined;
      scopes: readonly string[];
      background: boolean;
    }) => {
      const isCurrent = () => {
        const current = currentEntitlementScopeRef.current;
        return current !== null && scopes.includes(current);
      };
      if (!isCurrent()) return;
      const handoff = background ? { userId, scopes } : null;
      if (handoff) setEntitlementAuthHandoff(handoff);
      try {
        clearSharedToken();
        try {
          if (refreshAuth) {
            await refreshAuth(
              targetOrganizationId
                ? { organizationId: targetOrganizationId }
                : undefined,
            );
          }
        } catch {
          // Keep going: the access-token refresh below may still pick up the
          // sealed session written by /api/entitlements.
        }
        if (!isCurrent()) return;

        try {
          const token = await refreshAccessToken();
          if (token && isCurrent()) {
            setSharedToken(token);
          }
        } catch {
          // Non-fatal. The UI still reflects /api/entitlements, and AuthKit
          // will retry token refresh through its normal path.
        }
      } finally {
        if (handoff) {
          setEntitlementAuthHandoff((current) =>
            current === handoff ? null : current,
          );
        }
      }
    },
    [refreshAccessToken, refreshAuth],
  );

  // Persist chat mode preference to localStorage on change
  useEffect(() => {
    if (
      initialSavedChatModeRef.current === null &&
      !agentFirstDefaultAppliedRef.current &&
      !hasUserSelectedModeThisSessionRef.current
    ) {
      return;
    }

    writeChatMode(chatMode);
  }, [chatMode]);

  useEffect(() => {
    if (user) {
      markHasAuthenticatedBefore();
    }
  }, [user]);

  useEffect(() => {
    if (!user || !hasPendingReferralAttribution) return;

    fetch("/api/referrals/attribution", {
      method: "POST",
      credentials: "include",
    })
      .then(async (response) => {
        if (!response.ok) return;
        const body = (await response.json().catch(() => null)) as {
          status?: string;
          starterBonusUnitsAwarded?: boolean;
          starterBonusUnits?: number;
        } | null;
        const bonusUnits =
          typeof body?.starterBonusUnits === "number"
            ? body.starterBonusUnits
            : 0;

        if (
          body?.status === "attributed" &&
          body.starterBonusUnitsAwarded &&
          bonusUnits > 0
        ) {
          toast.success("Referral bonus added", {
            description: `You got ${bonusUnits} extra free request${bonusUnits === 1 ? "" : "s"}.`,
          });
        }
      })
      .catch(() => {
        // Referral attribution is best-effort and must never block app startup.
      });
  }, [user, hasPendingReferralAttribution]);

  const unreadReferralRewardNotifications = useQuery(
    api.referrals.getUnreadRewardNotifications,
    user ? {} : "skip",
  );
  const markReferralRewardNotificationsSeen = useMutation(
    api.referrals.markRewardNotificationsSeen,
  );

  useEffect(() => {
    if (!user || !unreadReferralRewardNotifications?.length) return;

    const notifications = unreadReferralRewardNotifications.filter(
      (notification) =>
        !shownReferralRewardNotificationsRef.current.has(notification.rewardId),
    );
    if (notifications.length === 0) return;

    for (const notification of notifications) {
      shownReferralRewardNotificationsRef.current.add(notification.rewardId);
    }

    const totalDollars = notifications.reduce(
      (sum, notification) => sum + notification.amountDollars,
      0,
    );
    const amountLabel = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: Number.isInteger(totalDollars) ? 0 : 2,
    }).format(totalDollars);
    const rewardIds = notifications.map(
      (notification) => notification.rewardId,
    );

    const description =
      subscription === "free"
        ? `You earned ${amountLabel} in usage credits. They apply after you upgrade.`
        : `You earned ${amountLabel} in extra usage credits.`;

    toast.success("Referral reward added", { description });
    void markReferralRewardNotificationsSeen({ rewardIds }).catch(() => {
      // The toast is non-critical; the next app load can retry marking it seen.
    });
  }, [
    markReferralRewardNotificationsSeen,
    subscription,
    unreadReferralRewardNotifications,
    user,
  ]);

  // Initialize chat sidebar state
  const [chatSidebarOpen, setChatSidebarOpen] = useState(() =>
    chatSidebarStorage.get(isMobile ?? false),
  );
  const [optimisticChatId, setOptimisticChatId] = useState<string | null>(null);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    return new URLSearchParams(window.location.search).get("project");
  });

  useEffect(() => {
    const syncActiveProjectFromUrl = () => {
      setActiveProjectId(
        new URLSearchParams(window.location.search).get("project"),
      );
    };

    window.addEventListener("popstate", syncActiveProjectFromUrl);
    return () => {
      window.removeEventListener("popstate", syncActiveProjectFromUrl);
    };
  }, []);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [isTodoPanelExpanded, setIsTodoPanelExpanded] = useState(false);
  const mergeTodos = useCallback((newTodos: TodoLike[]) => {
    setTodos((currentTodos) => mergeTodosUtil(currentTodos, newTodos));
  }, []);
  const replaceAssistantTodos = useCallback(
    (incoming: Todo[], sourceMessageId?: string) => {
      setTodos((current) =>
        computeReplaceAssistantTodos(current, incoming, sourceMessageId),
      );
    },
    [],
  );
  const chatResetRef = useRef<(() => string | void) | null>(null);
  const chatNavigationHandlerRef = useRef<
    ((nextChatId: string) => void) | null
  >(null);
  // Advanced synchronously by chat navigation entry points, before the
  // destination route commits, so async work can tell a newer navigation won.
  const chatNavigationRevisionRef = useRef(0);
  const entitlementRefreshScopeRef = useRef<string | null>(null);
  const entitlementCommitEpochRef = useRef(0);
  // The explicit (?refresh=entitlements) operation in flight and the scopes
  // it owns: its request scope, plus the organization it adopts.
  const explicitEntitlementOperationRef = useRef<{ scopes: string[] } | null>(
    null,
  );
  const subscriptionRef = useRef(subscription);
  useEffect(() => {
    subscriptionRef.current = subscription;
  }, [subscription]);
  const pendingDesktopCheckoutRefreshRef = useRef<{
    userId: string;
    initialSubscription: SubscriptionTier;
    expiresAt: number;
    lastTriggeredAt: number;
  } | null>(null);
  const [desktopCheckoutRefreshTick, setDesktopCheckoutRefreshTick] =
    useState(0);
  const desktopCheckoutRefreshTickRef = useRef(0);
  const handledDesktopCheckoutRefreshTickRef = useRef(0);
  const [desktopCheckoutRefreshWakeup, setDesktopCheckoutRefreshWakeup] =
    useState(0);
  const suppressedAutomaticEntitlementScopeRef = useRef<string | null>(null);
  const entitlementRefreshFailureRef = useRef<{
    scope: string;
    count: number;
  } | null>(null);
  const [entitlementRefreshFailure, setEntitlementRefreshFailure] = useState<{
    scope: string;
    count: number;
  } | null>(null);

  // Rate limit warning dismissal state (persists across chat switches)
  const [
    hasUserDismissedRateLimitWarning,
    setHasUserDismissedRateLimitWarning,
  ] = useState(false);

  // Keep held work with its account/chat across client-side navigation. This is
  // session memory, not durable delivery; callbacks retain their original key.
  const [queueChatId, setQueueChatId] = useState<string | null>(null);
  const queueKey = JSON.stringify([user?.id ?? null, queueChatId]);
  const queuesRef = useRef(new Map<string, QueuedMessage[]>());
  const [, refreshQueues] = useState(0);
  const localMessageQueue =
    queuesRef.current.get(queueKey) ?? EMPTY_MESSAGE_QUEUE;
  const setMessageQueue = useCallback(
    (
      update: QueuedMessage[] | ((queue: QueuedMessage[]) => QueuedMessage[]),
    ) => {
      const current = queuesRef.current.get(queueKey) ?? [];
      const next = typeof update === "function" ? update(current) : update;
      if (next.length) queuesRef.current.set(queueKey, next);
      else queuesRef.current.delete(queueKey);
      refreshQueues((version) => version + 1);
    },
    [queueKey],
  );
  const [editingQueuedMessageId, setEditingQueuedMessageId] = useState<
    string | null
  >(null);

  const selectMessageQueue = useCallback((chatId: string) => {
    setQueueChatId(chatId);
    setEditingQueuedMessageId(null);
  }, []);

  const { queueBehavior, setQueueBehavior, agentSteeringEnabled } =
    useFollowUpBehavior(user?.id);

  // The server queue uses the sandbox preference below. Read its latest
  // committed draft check when the user clicks Reconnect.
  const hasPendingServerDrafts = useRef<(() => boolean) | null>(null);
  const hasPendingComposerWork = useCallback(
    () =>
      getUploadedFiles().length > 0 ||
      queuesRef.current.size > 0 ||
      hasPendingServerDrafts.current?.() === true,
    [getUploadedFiles],
  );

  // Tauri detection + sandbox preference (co-located in a custom hook)
  const {
    sandboxPreference,
    setSandboxPreference,
    resetSandboxPreference,
    desktopBridgeActive,
    desktopBridgeStatus,
    desktopEnvironmentId,
    retryDesktopBridge,
  } = useSandboxPreference(!!user, user?.id, hasPendingComposerWork);

  const [agentPermissionMode, setAgentPermissionMode] =
    useState<AgentPermissionMode>(() => readAgentPermissionMode());

  useEffect(() => {
    writeAgentPermissionMode(agentPermissionMode);
  }, [agentPermissionMode]);

  // Check for available local sandbox connections
  const localConnections = useQuery(
    api.localSandbox.listConnectionDetails,
    user ? undefined : "skip",
  );
  const hasLocalSandbox = useMemo(
    () => desktopBridgeActive || (localConnections?.length ?? 0) > 0,
    [desktopBridgeActive, localConnections],
  );

  const defaultLocalSandboxPreference =
    useMemo<SandboxPreference | null>(() => {
      if (desktopBridgeActive)
        return desktopEnvironmentId
          ? `desktop-environment:${desktopEnvironmentId}`
          : "desktop";
      return null;
    }, [desktopBridgeActive, desktopEnvironmentId]);

  const entitlementRefreshRequested =
    typeof window !== "undefined" &&
    new URL(window.location.href).searchParams.get("refresh") ===
      "entitlements";
  // A Free token can be stale when WorkOS has not synced a paid Stripe
  // subscription, on Desktop and web alike. A session without a selected
  // organization also rechecks: the server recovers a single active membership
  // and refuses (409) to guess among several. Each scope asks once, with
  // bounded retries; the server bounds the billing lookups behind it.
  const automaticEntitlementRefreshNeeded =
    Boolean(user) &&
    !entitlementAuthLoading &&
    (subscriptionFromEntitlements === null ||
      subscriptionFromEntitlements === "free") &&
    !entitlementRefreshRequested;
  // An explicit Free web token without a selected organization is almost
  // always a genuinely Free user. Its recheck runs in the background: Free
  // access stays available meanwhile and a recovered paid tier upgrades in
  // place. Organization-scoped and Desktop rechecks still hold access.
  const backgroundEntitlementRecovery =
    subscriptionFromEntitlements === "free" &&
    !organizationId &&
    !isTauriEnvironment();
  const entitlementApiResolved = entitlementResolutionCovers(
    entitlementApiResolution,
    entitlementScope,
  );
  // A checkout retry owns its scope while its request runs, and while the
  // scope's token is paid (the only time it may run). While the token is Free
  // a waiting retry pauses, keeping its count and deadline, and the automatic
  // check (which never runs for a paid token) owns the scope instead.
  const explicitEntitlementRetryOwnsScope =
    explicitEntitlementRetry !== null &&
    explicitEntitlementRetry.scope === entitlementScope &&
    (explicitEntitlementRetry.phase === "running" || paidEntitlementToken);
  // A provisional answer's recheck has come due for the current resolution.
  const entitlementRecheckDue =
    entitlementApiResolved &&
    entitlementRecheck !== null &&
    entitlementRecheck.due &&
    entitlementRecheck.resolution === entitlementApiResolution;
  const automaticEntitlementRefreshPending =
    automaticEntitlementRefreshNeeded &&
    subscriptionFromEntitlements === null &&
    !entitlementApiResolved &&
    entitlementRefreshScopeRef.current !== entitlementScope;
  const subscriptionResolved =
    Boolean(user) &&
    !entitlementAuthLoading &&
    (subscriptionFromEntitlements !== null || entitlementApiResolved) &&
    !entitlementRefreshRequested &&
    !automaticEntitlementRefreshPending;
  const tokenFreeAutomaticRefreshExhausted =
    subscriptionFromEntitlements === "free" &&
    entitlementScope !== null &&
    entitlementRefreshFailure?.scope === entitlementScope &&
    entitlementRefreshFailure.count >
      ENTITLEMENT_REFRESH_RETRY_DELAYS_MS.length;
  const freeSubscriptionResolved =
    subscriptionResolved &&
    (!automaticEntitlementRefreshNeeded ||
      entitlementApiResolved ||
      tokenFreeAutomaticRefreshExhausted);

  // Paid Agent tier ids are resolved to providers server-side.
  const [selectedModel, setSelectedModelRaw] = useState<SelectedModel>(() => {
    const saved = readSelectedModel();
    return saved ?? "auto";
  });

  // Persist model preference to localStorage (single key, shared across modes).
  useEffect(() => {
    writeSelectedModel(selectedModel);
  }, [selectedModel]);

  useEffect(() => {
    if (!subscriptionResolved) return;
    if (subscription === "free" && !freeSubscriptionResolved) return;
    const normalizedModel = normalizeSelectedModelForSubscription(
      selectedModel,
      subscription,
    );
    if (normalizedModel !== selectedModel) {
      setSelectedModelRaw(normalizedModel);
    }
  }, [
    freeSubscriptionResolved,
    selectedModel,
    subscription,
    subscriptionResolved,
  ]);

  const setSelectedModelState = useCallback((model: SelectedModel) => {
    setSelectedModelRaw(model);
  }, []);

  const paidAgentSubscription =
    subscriptionFromEntitlements !== null &&
    subscriptionFromEntitlements !== "free"
      ? subscriptionFromEntitlements
      : subscription;
  const agentFirstSubscriptionResolved =
    paidAgentSubscription === "free"
      ? freeSubscriptionResolved
      : subscriptionResolved;

  useEffect(() => {
    if (agentFirstDefaultAppliedRef.current) return;

    const savedModePresent = initialSavedChatModeRef.current !== null;
    const userSelectedModeThisSession =
      hasUserSelectedModeThisSessionRef.current;
    const agentDefaultDecision = getAgentFirstDefaultDecision({
      chatMode,
      defaultLocalSandboxPreference,
      hasLocalSandbox,
      hasSavedChatMode: savedModePresent,
      hasUserSelectedModeThisSession: userSelectedModeThisSession,
      isCheckingProPlan,
      isMobile,
      subscription: paidAgentSubscription,
      subscriptionResolved: agentFirstSubscriptionResolved,
      userPresent: Boolean(user),
    });

    if (!agentDefaultDecision) {
      return;
    }

    const localSandboxPreference =
      agentDefaultDecision.useDefaultLocalSandbox && sandboxPreference === "e2b"
        ? defaultLocalSandboxPreference
        : null;

    if (
      agentDefaultDecision.useDefaultLocalSandbox &&
      sandboxPreference === "e2b" &&
      !localSandboxPreference
    ) {
      return;
    }

    const appliedSandboxPreference =
      localSandboxPreference ?? sandboxPreference;
    const sandboxType = normalizeAgentFirstSandboxType(
      appliedSandboxPreference ?? null,
    );

    agentFirstDefaultAppliedRef.current = true;
    setChatModeState("agent");
    if (localSandboxPreference) {
      setSandboxPreference(localSandboxPreference, { remember: false });
    }
    if (selectedModel !== "auto") {
      setSelectedModelRaw("auto");
    }

    const now = new Date().toISOString();
    const agentFirstProperties = {
      experiment_key: agentDefaultDecision.experimentKey,
      first_experience_event_version: 4,
      variant: "agent_first",
      assignment_type: "deterministic_eligibility",
      assignment_unit: "authenticated_user",
      randomized_assignment: false,
      control_variant_available: false,
      exposure_trigger: "default_applied",
      subscription: paidAgentSubscription,
      eligible_subscription_tier: agentDefaultDecision.eligibleSubscriptionTier,
      selected_subscription_tier: paidAgentSubscription,
      selection_reason: agentDefaultDecision.selectionReason,
      default_applied: true,
      has_local_sandbox: hasLocalSandbox,
      sandbox_type: sandboxType === "e2b" ? "cloud" : sandboxType,
      sandbox_preference: sandboxType,
      surface: "new_chat",
      previous_saved_mode: savedModePresent,
      saved_mode_present: savedModePresent,
      user_selected_mode_this_session: userSelectedModeThisSession,
      is_mobile: isMobile === true,
      current_mode_before: chatMode,
      $set_once: {
        first_experience_variant: "agent_first",
        first_experience_applied_at: now,
      },
    };
    captureAuthenticatedEvent(
      "agent_first_default_applied",
      agentFirstProperties,
    );
  }, [
    chatMode,
    agentFirstSubscriptionResolved,
    defaultLocalSandboxPreference,
    hasLocalSandbox,
    isCheckingProPlan,
    isMobile,
    paidAgentSubscription,
    sandboxPreference,
    selectedModel,
    setSandboxPreference,
    subscriptionResolved,
    user,
  ]);

  const chatModeAccessResolved =
    !entitlementAuthLoading &&
    (!user || (subscriptionResolved && !isCheckingProPlan));
  const paidAgentOnlyActive =
    Boolean(user) &&
    subscriptionResolved &&
    !isCheckingProPlan &&
    paidAgentSubscription !== "free";
  const freeDesktopAgentOnlyActive =
    Boolean(user) &&
    freeSubscriptionResolved &&
    !isCheckingProPlan &&
    paidAgentSubscription === "free" &&
    isTauriEnvironment();
  // Device class comes from the OS, not viewport width: narrow desktop
  // browser windows stay eligible while phones and tablets are excluded.
  const detectedPlatform = useDetectedPlatform();
  const freeAgentActivationEnabled =
    Boolean(user) &&
    freeSubscriptionResolved &&
    !isCheckingProPlan &&
    paidAgentSubscription === "free" &&
    // A Free account's organization is created at checkout, not by a team.
    !isTauriEnvironment() &&
    detectedPlatform !== null &&
    detectedPlatform.platform !== "ios" &&
    detectedPlatform.platform !== "android";
  const {
    status: freeAgentActivationStatus,
    statusKnown: freeAgentActivationStatusKnown,
    refresh: refreshFreeAgentActivation,
  } = useFreeAgentActivationStatus({
    userId: user?.id ?? null,
    enabled: freeAgentActivationEnabled,
  });
  const freeAgentGateActive =
    freeAgentActivationStatus?.variant === "test" &&
    freeAgentActivationStatus.requiresAgent;
  // An unknown status may still be gated server-side; never assume it is not.
  const freeAskAwaitsAdmission =
    freeAgentActivationEnabled &&
    (!freeAgentActivationStatusKnown ||
      freeAgentActivationStatus?.variant === "test");
  const agentOnlyActive =
    paidAgentOnlyActive || freeDesktopAgentOnlyActive || freeAgentGateActive;
  const accessibleChatMode: ChatMode = agentOnlyActive ? "agent" : chatMode;
  const freeDesktopSandboxPreference = useMemo(
    () =>
      freeDesktopAgentOnlyActive
        ? resolveFreeDesktopSandboxPreference({
            sandboxPreference,
            desktopBridgeActive,
            localConnections,
          })
        : null,
    [
      desktopBridgeActive,
      freeDesktopAgentOnlyActive,
      localConnections,
      sandboxPreference,
    ],
  );

  const setChatMode = useCallback(
    (mode: ChatMode) => {
      if (agentOnlyActive && mode !== "agent") return;
      hasUserSelectedModeThisSessionRef.current = true;
      setChatModeState(mode);
    },
    [agentOnlyActive],
  );

  useEffect(() => {
    if (!agentOnlyActive) return;
    if (
      freeDesktopSandboxPreference &&
      sandboxPreference !== freeDesktopSandboxPreference
    ) {
      setSandboxPreference(freeDesktopSandboxPreference, { remember: false });
    }
    if (freeDesktopAgentOnlyActive && selectedModel !== "auto") {
      setSelectedModelRaw("auto");
    }
  }, [
    agentOnlyActive,
    freeDesktopSandboxPreference,
    freeDesktopAgentOnlyActive,
    sandboxPreference,
    selectedModel,
    setSandboxPreference,
  ]);

  // Free Agent runs only on the user's own computer: select a connected
  // Desktop when nothing is selected. Other runners need an explicit choice.
  // Never sends anything; the draft stays put.
  useEffect(() => {
    if (!freeAgentGateActive) return;
    const nextPreference = selectFreeAgentGateSandboxPreference(
      sandboxPreference,
      localConnections,
    );
    if (nextPreference && nextPreference !== sandboxPreference) {
      setSandboxPreference(nextPreference, { remember: false });
    }
    if (selectedModel !== "auto") {
      setSelectedModelRaw("auto");
    }
  }, [
    freeAgentGateActive,
    localConnections,
    sandboxPreference,
    selectedModel,
    setSandboxPreference,
  ]);

  // Initialize team pricing dialog from URL hash
  const [teamPricingDialogOpen, setTeamPricingDialogOpen] = useState(() => {
    if (typeof window === "undefined") return false;
    return window.location.hash === "#team-pricing-seat-selection";
  });

  // Initialize team welcome dialog from URL parameter
  const [teamWelcomeDialogOpen, setTeamWelcomeDialogOpen] = useState(() => {
    if (typeof window === "undefined") return false;
    const urlParams = new URLSearchParams(window.location.search);
    return urlParams.get("team-welcome") === "true";
  });

  // Initialize PentestGPT migration confirm dialog from URL parameter
  const [migrateFromPentestgptDialogOpen, setMigrateFromPentestgptDialogOpen] =
    useState(() => {
      if (typeof window === "undefined") return false;
      const urlParams = new URLSearchParams(window.location.search);
      return urlParams.get("confirm-migrate-pentestgpt") === "true";
    });

  useEffect(() => {
    // Save state on desktop
    chatSidebarStorage.save(chatSidebarOpen, isMobile ?? false);

    // Close sidebar when transitioning from desktop to mobile
    if (!prevIsMobile.current && isMobile && chatSidebarOpen) {
      setChatSidebarOpen(false);
    }

    prevIsMobile.current = isMobile;
  }, [chatSidebarOpen, isMobile]);

  // Cleanup expired drafts on app initialization (once per session)
  useEffect(() => {
    cleanupExpiredDrafts();
  }, []); // Empty dependency array = runs once on mount

  // Derive subscription tier from current token entitlements
  // When user is still loading, set subscription without normalizing chatMode (avoids resetting mode before auth resolves)
  useEffect(() => {
    if (!user) {
      setSubscription("free");
      entitlementRefreshScopeRef.current = null;
      entitlementRefreshFailureRef.current = null;
      setEntitlementRefreshFailure(null);
      setEntitlementApiResolution(null);
      setEntitlementRecheck(null);
      setExplicitEntitlementRetry(null);
      entitlementDeadlinesRef.current.clear();
      return;
    }

    // A newly published paid token applies immediately and supersedes any API
    // resolution, so a later Free token (for example after cancellation) is
    // checked again. Once /api/entitlements resolved this user and
    // organization, the token it was applied over is not newer evidence: the
    // server already weighed it against billing truth. That covers a Free or
    // missing token, and a stale paid token whose checkout refresh recovered a
    // higher tier before AuthKit published the refreshed token. Otherwise drop
    // any tier the API resolved for another scope, such as the previous
    // organization, and forget that resolution so returning to it asks the
    // server again.
    const resolved = entitlementResolutionCovers(
      entitlementApiResolution,
      entitlementScope,
    );
    const supersededByToken =
      resolved &&
      paidEntitlementToken &&
      subscriptionFromEntitlements !== entitlementApiResolution?.tokenTier;
    if (entitlementApiResolution !== null && (!resolved || supersededByToken)) {
      setEntitlementApiResolution(null);
      setEntitlementRecheck(null);
    }
    if (!resolved || supersededByToken) {
      setSubscriptionWithNormalize(subscriptionFromEntitlements ?? "free");
    }
  }, [
    user,
    subscriptionFromEntitlements,
    paidEntitlementToken,
    entitlementApiResolution,
    entitlementScope,
    setSubscriptionWithNormalize,
  ]);

  /**
   * Apply an accepted /api/entitlements answer to the scope that asked. A
   * provisional Free answer still resolves the scope, keeping Free access, and
   * schedules a bounded background recheck; verified answers are final.
   */
  const commitEntitlementAnswer = useCallback(
    (
      userId: string,
      requestScope: string,
      answer: EntitlementAnswer,
      tier: SubscriptionTier,
    ) => {
      const resolution: EntitlementApiResolution = {
        requestScope,
        resolvedScope: answer.adoptedOrganizationId
          ? entitlementScopeKey(userId, answer.adoptedOrganizationId)
          : requestScope,
        tokenTier: entitlementTokenTierRef.current,
      };
      entitlementCommitEpochRef.current += 1;
      setSubscriptionWithNormalize(tier);
      setEntitlementApiResolution(resolution);
      entitlementRefreshFailureRef.current = null;
      setEntitlementRefreshFailure(null);
      const scopes = new Set([requestScope, resolution.resolvedScope]);
      const deadlines = entitlementDeadlinesRef.current;
      const { recheckAfterMs } = answer;
      let recheck: EntitlementRecheck | null = null;
      if (
        recheckAfterMs !== undefined &&
        recheckAfterMs <= ENTITLEMENT_RECHECK_DELAY_BOUNDS_MS[1]
      ) {
        // A recheck continues the recovery it belongs to, including one that
        // moved an unscoped session into its adopted organization.
        const previous = entitlementRecheckRef.current;
        const count =
          previous &&
          entitlementResolutionCovers(previous.resolution, requestScope)
            ? previous.count + 1
            : 1;
        if (count <= MAX_PROVISIONAL_ENTITLEMENT_RECHECKS) {
          recheck = { resolution, count, delayMs: recheckAfterMs, due: false };
        }
        const at = Date.now() + recheckAfterMs;
        for (const scope of scopes) {
          recordEntitlementDeadline(deadlines, scope, at, count);
        }
      } else {
        for (const scope of scopes) deadlines.delete(scope);
      }
      entitlementRecheckRef.current = recheck;
      setEntitlementRecheck(recheck);
    },
    [setSubscriptionWithNormalize],
  );

  /**
   * Restore a scope's provisional Free answer when the user returns to it
   * before the answer's recheck deadline, keeping Free access without asking
   * the server early. Its recheck continues at the original deadline.
   */
  const restoreProvisionalEntitlement = useCallback(
    (scope: string, deadline: EntitlementDeadline) => {
      const resolution: EntitlementApiResolution = {
        requestScope: scope,
        resolvedScope: scope,
        tokenTier: entitlementTokenTierRef.current,
      };
      const count = deadline.provisionalRechecks ?? 0;
      const recheck: EntitlementRecheck | null =
        count >= 1 && count <= MAX_PROVISIONAL_ENTITLEMENT_RECHECKS
          ? {
              resolution,
              count,
              delayMs: Math.max(0, deadline.at - Date.now()),
              due: false,
            }
          : null;
      setSubscriptionWithNormalize("free");
      setEntitlementApiResolution(resolution);
      entitlementRecheckRef.current = recheck;
      setEntitlementRecheck(recheck);
    },
    [setSubscriptionWithNormalize],
  );

  // Mark a provisional answer's recheck due once its delay passes. Replacing
  // or forgetting the resolution invalidates the pending recheck.
  useEffect(() => {
    if (
      !entitlementRecheck ||
      entitlementRecheck.due ||
      entitlementRecheck.resolution !== entitlementApiResolution
    ) {
      return;
    }
    const pending = entitlementRecheck;
    const timer = setTimeout(
      () =>
        setEntitlementRecheck((current) =>
          current === pending ? { ...current, due: true } : current,
        ),
      pending.delayMs,
    );
    return () => clearTimeout(timer);
  }, [entitlementRecheck, entitlementApiResolution]);

  // AuthKit can omit entitlements on unscoped sessions, including web preview
  // sessions. Resolve those through the authoritative API before exposing mode
  // access. A Free or token-free state is rechecked once per user and
  // organization as described at automaticEntitlementRefreshNeeded; failures
  // retry a bounded number of times, and a provisional answer is rechecked in
  // the background when due. The effect run owns its request: any scope change
  // cancels it before it can commit.
  useEffect(() => {
    let cancelled = false;
    let requestSettled = false;
    let controller: AbortController | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let retryTimeoutId: ReturnType<typeof setTimeout> | null = null;
    const scope = entitlementScope;

    const refreshEntitlements = async () => {
      if (!user || scope === null || typeof window === "undefined") {
        suppressedAutomaticEntitlementScopeRef.current = null;
        setIsCheckingProPlan(false);
        return;
      }

      if (
        !automaticEntitlementRefreshNeeded ||
        (entitlementApiResolved && !entitlementRecheckDue)
      ) {
        if (suppressedAutomaticEntitlementScopeRef.current === scope) {
          suppressedAutomaticEntitlementScopeRef.current = null;
        }
        setIsCheckingProPlan(false);
        return;
      }

      if (entitlementRefreshScopeRef.current === scope) {
        return;
      }
      // A checkout refresh retry owns this scope until it settles; the two
      // never ask concurrently.
      if (explicitEntitlementRetryOwnsScope) return;
      // A pending or active desktop-return refresh also owns this scope;
      // remember the suppressed automatic check so release restarts recovery.
      if (
        desktopCheckoutRefreshTickRef.current >
          handledDesktopCheckoutRefreshTickRef.current ||
        explicitEntitlementOperationRef.current?.scopes.includes(scope)
      ) {
        suppressedAutomaticEntitlementScopeRef.current = scope;
        return;
      }
      if (suppressedAutomaticEntitlementScopeRef.current === scope) {
        suppressedAutomaticEntitlementScopeRef.current = null;
      }

      // The server asked this scope to wait (Retry-After or recheckAfterMs).
      // A return before a provisional answer's deadline restores that answer;
      // otherwise ask once the server allows.
      const deadline = pendingEntitlementDeadline(
        entitlementDeadlinesRef.current,
        scope,
      );
      if (deadline) {
        if (
          !entitlementApiResolved &&
          deadline.provisionalRechecks !== undefined
        ) {
          restoreProvisionalEntitlement(scope, deadline);
          setIsCheckingProPlan(false);
          return;
        }
        retryTimeoutId = setTimeout(
          () => setEntitlementRefreshRetryNonce((nonce) => nonce + 1),
          deadline.at - Date.now(),
        );
        return;
      }
      entitlementRefreshScopeRef.current = scope;
      const commitEpoch = entitlementCommitEpochRef.current;
      let committed = false;

      // The response belongs to the user and organization that asked, and
      // must not overwrite a newer commit (such as a Desktop checkout refresh).
      const owns = () =>
        !cancelled &&
        currentEntitlementScopeRef.current === scope &&
        entitlementCommitEpochRef.current === commitEpoch;
      let retryAfterMs: number | undefined;

      // A recheck of an already-resolved scope keeps its access meanwhile.
      setIsCheckingProPlan(
        !backgroundEntitlementRecovery && !entitlementRecheckDue,
      );
      controller = new AbortController();
      timeoutId = setTimeout(
        () => controller?.abort(),
        ENTITLEMENT_REFRESH_TIMEOUT_MS,
      );
      try {
        const response = await fetch("/api/entitlements", {
          credentials: "include",
          signal: controller.signal,
        });
        if (response.status === 409) {
          // organization_selection_required: several active memberships and no
          // selected organization. Retrying cannot change that, so this scope
          // settles on the Free token; selecting an organization opens a new
          // scope with its own request.
          if (!owns()) return;
          if (entitlementRefreshScopeRef.current === scope) {
            entitlementRefreshScopeRef.current = null;
          }
          commitEntitlementAnswer(
            user.id,
            scope,
            { subscription: "free", refreshedTokenTier: "free" },
            "free",
          );
          committed = true;
          return;
        }
        if (!response.ok) {
          if (isTransientEntitlementStatus(response.status)) {
            retryAfterMs = readRetryAfterMs(response);
          }
          throw new Error("Entitlement refresh failed");
        }

        const data = await response.json();
        if (!owns()) return;
        const answer = readEntitlementAnswer(data, organizationId);
        if (!answer) {
          // Answered for another organization: leave this scope unresolved.
          throw new Error("Entitlement answer for another organization");
        }
        // `subscription` is the tier server authorization applies, including
        // a billing-backed recovery the refreshed token does not carry.
        const tier = answer.subscription ?? answer.refreshedTokenTier;
        // The resolution record now prevents repeats in this scope. Release
        // the in-flight marker so a later return to this scope can ask again.
        if (entitlementRefreshScopeRef.current === scope) {
          entitlementRefreshScopeRef.current = null;
        }
        commitEntitlementAnswer(user.id, scope, answer, tier);
        committed = true;
        // The API response is authoritative for the UI. When the refreshed
        // session carries different claims, or the server resolved an unscoped
        // session into its organization, sync AuthKit and the shared access
        // token in the background so a slow token refresh cannot keep the
        // Ask/Agent selector hidden. Convex reads recovered tiers only for the
        // token's organization. Otherwise no extra refresh is needed.
        const { adoptedOrganizationId } = answer;
        if (
          adoptedOrganizationId ||
          answer.refreshedTokenTier !== subscriptionFromEntitlements
        ) {
          void handOffEntitlementSession({
            userId: user.id,
            targetOrganizationId: adoptedOrganizationId ?? organizationId,
            scopes: adoptedOrganizationId
              ? [scope, entitlementScopeKey(user.id, adoptedOrganizationId)]
              : [scope],
            background: true,
          });
        }
      } catch {
        // Keep access unresolved when AuthKit omitted entitlements. A token-free
        // desktop session can still safely fall back to its token-derived tier.
        if (owns()) {
          if (entitlementRefreshScopeRef.current === scope) {
            entitlementRefreshScopeRef.current = null;
          }
          // A server delay beyond the recheck bound ends this scope's
          // automatic retries rather than waiting that long.
          const serverDelayTooLong =
            retryAfterMs !== undefined &&
            retryAfterMs > ENTITLEMENT_RECHECK_DELAY_BOUNDS_MS[1];
          const previousFailureCount =
            entitlementRefreshFailureRef.current?.scope === scope
              ? entitlementRefreshFailureRef.current.count
              : 0;
          const failureCount = serverDelayTooLong
            ? Math.max(
                previousFailureCount + 1,
                ENTITLEMENT_REFRESH_RETRY_DELAYS_MS.length + 1,
              )
            : previousFailureCount + 1;
          const nextFailure = { scope, count: failureCount };
          entitlementRefreshFailureRef.current = nextFailure;
          setEntitlementRefreshFailure(nextFailure);
          if (retryAfterMs !== undefined) {
            recordEntitlementDeadline(
              entitlementDeadlinesRef.current,
              scope,
              Date.now() + retryAfterMs,
            );
          }
          const retryDelay =
            ENTITLEMENT_REFRESH_RETRY_DELAYS_MS[failureCount - 1];
          if (retryDelay !== undefined) {
            // Never earlier than the server allows.
            retryTimeoutId = setTimeout(
              () => setEntitlementRefreshRetryNonce((nonce) => nonce + 1),
              Math.max(retryDelay, retryAfterMs ?? 0),
            );
          } else if (entitlementRecheckDue) {
            // The recheck could not be answered; keep the provisional tier.
            setEntitlementRecheck(null);
          }
        }
      } finally {
        requestSettled = true;
        if (timeoutId !== null) clearTimeout(timeoutId);
        if (committed || owns()) {
          setIsCheckingProPlan(false);
        } else if (!cancelled && entitlementRefreshScopeRef.current === scope) {
          // The scope moved on before this run was cleaned up (which now sees
          // a settled request); release its marker so a return can ask again.
          entitlementRefreshScopeRef.current = null;
        }
      }
    };

    refreshEntitlements();

    return () => {
      cancelled = true;
      if (
        controller !== null &&
        !requestSettled &&
        entitlementRefreshScopeRef.current === scope
      ) {
        entitlementRefreshScopeRef.current = null;
      }
      controller?.abort();
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (retryTimeoutId !== null) clearTimeout(retryTimeoutId);
    };
  }, [
    user,
    entitlementAuthLoading,
    entitlementScope,
    entitlementRefreshRequested,
    automaticEntitlementRefreshNeeded,
    backgroundEntitlementRecovery,
    // The boolean, not the record: forgetting another scope's resolution must
    // not abort and repeat this scope's request.
    entitlementApiResolved,
    entitlementRecheckDue,
    entitlementRefreshRetryNonce,
    explicitEntitlementRetryOwnsScope,
    organizationId,
    commitEntitlementAnswer,
    restoreProvisionalEntitlement,
    handOffEntitlementSession,
    setSubscriptionWithNormalize,
    subscriptionFromEntitlements,
  ]);

  // Refresh entitlements only when explicitly requested via URL param. The
  // operation owns the scope it started in (plus an organization it adopts);
  // after the user selects another scope it commits nothing, leaving loading
  // state and URL cleanup to the operation for the new scope.
  // Mark a paid-token checkout refresh retry due once its delay passes.
  useEffect(() => {
    if (explicitEntitlementRetry?.phase !== "waiting") return;
    const pending = explicitEntitlementRetry;
    const timer = setTimeout(
      () =>
        setExplicitEntitlementRetry((current) =>
          current === pending ? { ...current, phase: "due" } : current,
        ),
      pending.delayMs,
    );
    return () => clearTimeout(timer);
  }, [explicitEntitlementRetry]);

  useEffect(() => {
    const pending = pendingDesktopCheckoutRefreshRef.current;
    if (!pending) return;
    if (
      !user?.id ||
      pending.userId !== user.id ||
      subscription !== pending.initialSubscription
    ) {
      pendingDesktopCheckoutRefreshRef.current = null;
      handledDesktopCheckoutRefreshTickRef.current =
        desktopCheckoutRefreshTickRef.current;
    }
  }, [user?.id, subscription]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const userId = user?.id;
    if (!userId) return;

    const onDesktopCheckoutOpened = () => {
      pendingDesktopCheckoutRefreshRef.current = {
        userId,
        initialSubscription: subscriptionRef.current,
        expiresAt: Date.now() + DESKTOP_CHECKOUT_REFRESH_WINDOW_MS,
        lastTriggeredAt: 0,
      };
    };

    const maybeTriggerDesktopRefresh = () => {
      const pending = pendingDesktopCheckoutRefreshRef.current;
      if (!pending || pending.userId !== userId) return;
      const now = Date.now();
      if (now > pending.expiresAt) {
        pendingDesktopCheckoutRefreshRef.current = null;
        return;
      }
      if (now - pending.lastTriggeredAt < DESKTOP_CHECKOUT_FOCUS_THROTTLE_MS) {
        return;
      }
      pending.lastTriggeredAt = now;
      desktopCheckoutRefreshTickRef.current += 1;
      setDesktopCheckoutRefreshTick(desktopCheckoutRefreshTickRef.current);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        maybeTriggerDesktopRefresh();
      }
    };

    window.addEventListener(
      DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
      onDesktopCheckoutOpened,
    );
    window.addEventListener("focus", maybeTriggerDesktopRefresh);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener(
        DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
        onDesktopCheckoutOpened,
      );
      window.removeEventListener("focus", maybeTriggerDesktopRefresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [user?.id]);

  useEffect(() => {
    let desktopReturnTimerId: ReturnType<typeof setTimeout> | null = null;

    const refreshFromUrl = async () => {
      if (!user) {
        pendingDesktopCheckoutRefreshRef.current = null;
        handledDesktopCheckoutRefreshTickRef.current =
          desktopCheckoutRefreshTickRef.current;
        setSubscriptionWithNormalize("free");
        setIsCheckingProPlan(false);
        return;
      }

      if (typeof window === "undefined") return;

      const scope = entitlementScopeKey(user.id, organizationId);
      const fromUrl =
        new URL(window.location.href).searchParams.get("refresh") ===
        "entitlements";
      const fromDesktopReturn =
        desktopCheckoutRefreshTick >
        handledDesktopCheckoutRefreshTickRef.current;
      // A due retry repeats a failed checkout refresh in the background,
      // keeping the current tier and access meanwhile.
      const retry =
        !fromUrl &&
        !fromDesktopReturn &&
        paidEntitlementToken &&
        explicitEntitlementRetry?.phase === "due" &&
        explicitEntitlementRetry.scope === scope
          ? explicitEntitlementRetry
          : null;
      if (!fromUrl && !fromDesktopReturn && !retry) return;

      // AuthKit republishes the user, and adoption changes the organization,
      // while the owning operation is still running. Leave a concurrent desktop
      // return unhandled so the active operation's release wakes it up.
      const active = explicitEntitlementOperationRef.current;
      if (active && active.scopes.includes(scope)) return;

      if (fromDesktopReturn && !fromUrl) {
        // Respect any recorded Retry-After / recheck deadline for this scope
        // instead of asking /api/entitlements before the server allows.
        const deadline = pendingEntitlementDeadline(
          entitlementDeadlinesRef.current,
          scope,
        );
        if (deadline) {
          desktopReturnTimerId = setTimeout(
            () => setDesktopCheckoutRefreshWakeup((n) => n + 1),
            Math.max(1, Math.ceil(deadline.at - Date.now())),
          );
          return;
        }
      }

      if (fromDesktopReturn) {
        handledDesktopCheckoutRefreshTickRef.current =
          desktopCheckoutRefreshTick;
      }
      if (retry) {
        // The scope may have been given a later deadline while the retry was
        // paused (for example the automatic check's Retry-After while the
        // token was Free). Wait for it without spending an attempt.
        const deadline = pendingEntitlementDeadline(
          entitlementDeadlinesRef.current,
          scope,
        );
        if (deadline) {
          const rearmed: ExplicitEntitlementRetry = {
            ...retry,
            delayMs: deadline.at - Date.now(),
            phase: "waiting",
          };
          setExplicitEntitlementRetry((current) =>
            current === retry ? rearmed : current,
          );
          return;
        }
      }
      // The exact retry instance this operation runs; only it is released or
      // replaced when the operation settles, never a newer same-scope retry.
      const running: ExplicitEntitlementRetry | null = retry
        ? { ...retry, phase: "running" }
        : null;
      if (running) {
        setExplicitEntitlementRetry((current) =>
          current === retry ? running : current,
        );
      }
      const operation = { scopes: [scope] };
      explicitEntitlementOperationRef.current = operation;
      const isCurrent = () => {
        const current = currentEntitlementScopeRef.current;
        return (
          explicitEntitlementOperationRef.current === operation &&
          current !== null &&
          operation.scopes.includes(current)
        );
      };

      // A transient failure (rate limit, 5xx, network or timeout, or an answer
      // for another organization) says nothing about the tier: keep the
      // current one and ask again later, never earlier than the server allows
      // and a bounded number of times. A paid token retries this refresh, since
      // the automatic check never runs for it, even when the scope is already
      // API-resolved. Otherwise a resolved scope is rechecked, and an
      // unresolved Free scope is retried by the automatic check, all under the
      // scope's own deadline.
      let rescheduled = false;
      const deferAfterTransientFailure = (retryAfterMs: number | undefined) => {
        const delayMs = Math.max(
          ENTITLEMENT_RECHECK_DELAY_BOUNDS_MS[0],
          retryAfterMs ?? 0,
        );
        const recordedDeadline = recordEntitlementDeadline(
          entitlementDeadlinesRef.current,
          scope,
          Date.now() + delayMs,
        );
        const effectiveDelayMs = Math.max(
          ENTITLEMENT_RECHECK_DELAY_BOUNDS_MS[0],
          recordedDeadline.at - Date.now(),
        );
        const withinBounds =
          effectiveDelayMs <= ENTITLEMENT_RECHECK_DELAY_BOUNDS_MS[1];
        const tokenTier = entitlementTokenTierRef.current;
        if (tokenTier !== null && tokenTier !== "free") {
          const count = retry ? retry.count + 1 : 1;
          if (withinBounds && count <= MAX_PROVISIONAL_ENTITLEMENT_RECHECKS) {
            rescheduled = true;
            const next: ExplicitEntitlementRetry = {
              scope,
              count,
              delayMs: effectiveDelayMs,
              phase: "waiting",
            };
            // Replace only this operation's own retry (or none), never a
            // retry a newer operation scheduled.
            setExplicitEntitlementRetry((current) =>
              current === null || current === running ? next : current,
            );
          }
          return;
        }
        const resolution = entitlementApiResolutionRef.current;
        if (resolution && entitlementResolutionCovers(resolution, scope)) {
          const previous = entitlementRecheckRef.current;
          const count =
            previous && previous.resolution === resolution
              ? previous.count + 1
              : 1;
          const recheck =
            withinBounds && count <= MAX_PROVISIONAL_ENTITLEMENT_RECHECKS
              ? { resolution, count, delayMs: effectiveDelayMs, due: false }
              : null;
          entitlementRecheckRef.current = recheck;
          setEntitlementRecheck(recheck);
        }
      };

      // A new checkout refresh supersedes a pending retry.
      if (fromUrl || fromDesktopReturn) setExplicitEntitlementRetry(null);
      if (fromUrl) setIsCheckingProPlan(true);
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);

        const response = await fetch("/api/entitlements", {
          credentials: "include",
          signal: controller.signal,
        });

        clearTimeout(timeoutId);
        if (!isCurrent()) return;

        if (response.ok) {
          const data = await response.json();
          if (!isCurrent()) return;
          const answer = readEntitlementAnswer(data, organizationId);
          // An answer for another organization (the session cookie can still
          // name it during a switch) is not this scope's answer: keep the
          // current tier and ask again, bounded like a transient failure.
          if (!answer) {
            deferAfterTransientFailure(undefined);
            return;
          }
          const { adoptedOrganizationId } = answer;
          if (adoptedOrganizationId) {
            operation.scopes.push(
              entitlementScopeKey(user.id, adoptedOrganizationId),
            );
          }
          // A user-initiated checkout refresh keeps AuthKit's loading guard; a
          // background retry keeps the access the user already has.
          await handOffEntitlementSession({
            userId: user.id,
            targetOrganizationId: adoptedOrganizationId ?? organizationId,
            scopes: operation.scopes,
            background: retry !== null || (fromDesktopReturn && !fromUrl),
          });
          if (!isCurrent()) return;
          commitEntitlementAnswer(
            user.id,
            scope,
            answer,
            answer.subscription ?? answer.refreshedTokenTier,
          );
        } else {
          // Multiple active memberships without a selected session org are
          // ambiguous. Keep the last trustworthy tier instead of displaying a
          // false downgrade while the user selects an organization.
          if (response.status === 409) return;

          if (isTransientEntitlementStatus(response.status)) {
            deferAfterTransientFailure(readRetryAfterMs(response));
            return;
          }

          if (response.status === 401) {
            if (typeof window !== "undefined") {
              const { clientLogout } = await import("@/lib/utils/logout");
              clientLogout();
              return;
            }
          }
          if (fromUrl || !fromDesktopReturn) {
            setSubscriptionWithNormalize("free");
          }
        }
      } catch {
        if (isCurrent()) deferAfterTransientFailure(undefined);
      } finally {
        // A retry that settled without scheduling another releases the scope,
        // including after the user moved on, so the automatic check can run.
        if (running && !rescheduled) {
          setExplicitEntitlementRetry((current) =>
            current === running ? null : current,
          );
        }
        if (isCurrent()) {
          if (fromUrl) {
            setIsCheckingProPlan(false);
            // Remove the refresh param to avoid repeated refreshes, keeping
            // any navigation that happened meanwhile.
            const url = new URL(window.location.href);
            url.searchParams.delete("refresh");
            window.history.replaceState({}, "", url.toString());
          }
        }
        if (explicitEntitlementOperationRef.current === operation) {
          explicitEntitlementOperationRef.current = null;
          if (
            desktopCheckoutRefreshTickRef.current >
            handledDesktopCheckoutRefreshTickRef.current
          ) {
            setDesktopCheckoutRefreshWakeup((n) => n + 1);
          } else if (
            suppressedAutomaticEntitlementScopeRef.current !== null &&
            operation.scopes.includes(
              suppressedAutomaticEntitlementScopeRef.current,
            )
          ) {
            suppressedAutomaticEntitlementScopeRef.current = null;
            setEntitlementRefreshRetryNonce((nonce) => nonce + 1);
          }
        }
      }
    };

    refreshFromUrl();
    return () => {
      if (desktopReturnTimerId !== null) clearTimeout(desktopReturnTimerId);
    };
  }, [
    user,
    organizationId,
    desktopCheckoutRefreshTick,
    desktopCheckoutRefreshWakeup,
    explicitEntitlementRetry,
    paidEntitlementToken,
    commitEntitlementAnswer,
    handOffEntitlementSession,
    setSubscriptionWithNormalize,
  ]);

  // Listen for hash changes to sync team pricing dialog state
  useEffect(() => {
    const handleHashChange = () => {
      if (typeof window === "undefined") return;
      const shouldOpen =
        window.location.hash === "#team-pricing-seat-selection";

      // Only update state if it differs to avoid infinite loops
      if (teamPricingDialogOpen !== shouldOpen) {
        setTeamPricingDialogOpen(shouldOpen);
      }
    };

    // Listen for hash changes
    window.addEventListener("hashchange", handleHashChange);
    window.addEventListener("popstate", handleHashChange);

    return () => {
      window.removeEventListener("hashchange", handleHashChange);
      window.removeEventListener("popstate", handleHashChange);
    };
  }, [teamPricingDialogOpen]);

  // Listen for URL changes to sync team welcome dialog state
  useEffect(() => {
    const handleUrlChange = () => {
      if (typeof window === "undefined") return;
      const urlParams = new URLSearchParams(window.location.search);
      const shouldOpen = urlParams.get("team-welcome") === "true";

      // Only update state if it differs to avoid infinite loops
      if (teamWelcomeDialogOpen !== shouldOpen) {
        setTeamWelcomeDialogOpen(shouldOpen);
      }
    };

    // Listen for popstate events (browser back/forward)
    window.addEventListener("popstate", handleUrlChange);

    return () => {
      window.removeEventListener("popstate", handleUrlChange);
    };
  }, [teamWelcomeDialogOpen]);

  // Listen for URL changes to sync PentestGPT migration confirm dialog state
  useEffect(() => {
    const handleUrlChange = () => {
      if (typeof window === "undefined") return;
      const urlParams = new URLSearchParams(window.location.search);
      const shouldOpen = urlParams.get("confirm-migrate-pentestgpt") === "true";

      if (migrateFromPentestgptDialogOpen !== shouldOpen) {
        setMigrateFromPentestgptDialogOpen(shouldOpen);
      }
    };

    window.addEventListener("popstate", handleUrlChange);

    return () => {
      window.removeEventListener("popstate", handleUrlChange);
    };
  }, [migrateFromPentestgptDialogOpen]);

  const clearUploadedFiles = useCallback(() => {
    setUploadedFiles([]);
  }, [setUploadedFiles]);

  // Calculate total tokens from all files that have tokens
  const getTotalTokens = useCallback((): number => {
    return uploadedFiles.reduce((total, file) => {
      return file.tokens ? total + file.tokens : total;
    }, 0);
  }, [uploadedFiles]);

  // Check if any files are currently uploading or have errors
  const isUploadingFiles = uploadedFiles.some(
    (file) => file.uploading || file.error,
  );

  const addUploadedFile = useCallback(
    (file: UploadedFileState) => {
      setUploadedFiles((prev) => [...prev, file]);
    },
    [setUploadedFiles],
  );

  const removeUploadedFile = useCallback(
    (target: number | UploadedFileState["file"]) => {
      setUploadedFiles((prev) =>
        prev.filter((file, i) =>
          typeof target === "number" ? i !== target : file.file !== target,
        ),
      );
    },
    [setUploadedFiles],
  );

  const updateUploadedFile = useCallback(
    (
      target: number | UploadedFileState["file"],
      updates: Partial<UploadedFileState>,
    ) => {
      setUploadedFiles((prev) =>
        prev.map((file, i) =>
          (typeof target === "number" ? i === target : file.file === target)
            ? { ...file, ...updates }
            : file,
        ),
      );
    },
    [setUploadedFiles],
  );

  // Message queue handlers
  const localQueueMessage = useCallback(
    (text: string, files?: FileMessagePart[]) => {
      if ((queuesRef.current.get(queueKey)?.length ?? 0) >= 10) {
        toast.error("Queue is full", {
          description:
            "Please wait for queued messages to send before adding more.",
        });
        return undefined;
      }
      const id = uuidv4();
      const newMessage: QueuedMessage = {
        id,
        text,
        files,
        timestamp: Date.now(),
      };
      setMessageQueue((prev) => [...prev, newMessage]);
      return id;
    },
    [queueKey, setMessageQueue],
  );

  const localRemoveQueuedMessage = useCallback(
    (id: string) => {
      setMessageQueue((prev) => prev.filter((msg) => msg.id !== id));
      setEditingQueuedMessageId((currentId) =>
        currentId === id ? null : currentId,
      );
    },
    [setMessageQueue],
  );

  const localSetQueuedMessageDelivery = useCallback(
    (
      id: string,
      deliveryStatus: NonNullable<QueuedMessage["deliveryStatus"]>,
      firstAttemptAt: number,
    ) => {
      setMessageQueue((prev) =>
        prev.map((message) =>
          message.id === id
            ? { ...message, deliveryStatus, firstAttemptAt }
            : message,
        ),
      );
    },
    [setMessageQueue],
  );

  const localUpdateQueuedMessage = useCallback(
    (id: string, text: string) => {
      setMessageQueue((prev) =>
        prev.map((message) =>
          message.id === id && !message.deliveryStatus
            ? { ...message, text }
            : message,
        ),
      );
    },
    [setMessageQueue],
  );

  const localClearQueue = useCallback(() => {
    setMessageQueue([]);
    setEditingQueuedMessageId(null);
  }, [setMessageQueue]);

  // With mid-run steering, the queue lives on the server so it survives a
  // reload and appears on every device; otherwise it stays in this session.
  // The settings a queued message would be sent with right now, matching
  // what chat.tsx sends: they travel with it so a server send uses them.
  const queueSettingsModel = normalizeSelectedModelForSubscription(
    selectedModel,
    subscription,
  );
  const queueSettings = useMemo(
    () => ({
      agentPermissionMode,
      sandboxPreference,
      ...(queueSettingsModel ? { selectedModel: queueSettingsModel } : {}),
    }),
    [agentPermissionMode, sandboxPreference, queueSettingsModel],
  );
  const serverQueue = useServerMessageQueue({
    userId: user?.id,
    chatId: queueChatId,
    enabled: agentSteeringEnabled,
    settings: queueSettings,
  });
  const hasPendingDrafts = serverQueue.hasPendingDrafts;
  useLayoutEffect(() => {
    hasPendingServerDrafts.current = hasPendingDrafts;
  }, [hasPendingDrafts]);
  // Messages queued while the rollout was still loading move to the server
  // queue once steering turns on, so none are dropped by the switch.
  const adoptLocalMessages = serverQueue.adoptLocalMessages;
  useEffect(() => {
    if (!agentSteeringEnabled || !user?.id) return;
    let moved = false;
    for (const [queueKey, queue] of queuesRef.current) {
      const [ownerId, chatId] = JSON.parse(queueKey) as [
        string | null,
        string | null,
      ];
      if (ownerId !== user.id || !chatId) continue;
      adoptLocalMessages(chatId, queue);
      queuesRef.current.delete(queueKey);
      moved = true;
    }
    if (moved) refreshQueues((version) => version + 1);
  }, [adoptLocalMessages, agentSteeringEnabled, user?.id]);
  const localQueue = {
    messageQueue: localMessageQueue,
    queueMessage: localQueueMessage,
    updateQueuedMessage: localUpdateQueuedMessage,
    removeQueuedMessage: localRemoveQueuedMessage,
    setQueuedMessageDelivery: localSetQueuedMessageDelivery,
    clearQueue: localClearQueue,
  };
  const useServerQueue = agentSteeringEnabled && queueChatId !== null;
  const {
    messageQueue,
    queueMessage,
    updateQueuedMessage,
    setQueuedMessageDelivery,
    clearQueue,
  } = useServerQueue ? serverQueue : localQueue;
  const removeFromServerQueue = serverQueue.removeQueuedMessage;
  const removeQueuedMessage = useCallback(
    (id: string) => {
      if (!useServerQueue) return localRemoveQueuedMessage(id);
      removeFromServerQueue(id);
      setEditingQueuedMessageId((currentId) =>
        currentId === id ? null : currentId,
      );
    },
    [useServerQueue, localRemoveQueuedMessage, removeFromServerQueue],
  );

  const markChatNavigationStarted = useCallback(() => {
    chatNavigationRevisionRef.current += 1;
  }, []);

  const initializeChat = useCallback(
    (chatId: string, _fromRoute?: boolean) => {
      markChatNavigationStarted();
      chatNavigationHandlerRef.current?.(chatId);
      // Drop any Sign in again target that does not belong to this chat so an
      // unrelated takeover cannot auto-check Save this login as an update.
      const reauth = getSavedLoginReauth();
      if (reauth && reauth.chatId !== chatId) {
        clearSavedLoginReauth();
      }
      // Let ChatInput restore the draft for the destination.
      setTodos([]);
      setIsTodoPanelExpanded(false);
      setActiveProjectId(null);
    },
    [markChatNavigationStarted],
  );

  const initializeNewChat = useCallback(() => {
    markChatNavigationStarted();
    clearSavedLoginReauth();
    // Allow chat component to reset its local state immediately
    let nextChatId: string | undefined;
    if (chatResetRef.current) {
      const created = chatResetRef.current();
      if (typeof created === "string" && created) {
        nextChatId = created;
      }
    }
    setTodos([]);
    setIsTodoPanelExpanded(false);
    setActiveProjectId(null);
    resetSandboxPreference();
    return nextChatId;
  }, [markChatNavigationStarted, resetSandboxPreference]);

  const getChatNavigationRevision = useCallback(
    () => chatNavigationRevisionRef.current,
    [],
  );

  const setChatReset = useCallback((fn: (() => string | void) | null) => {
    chatResetRef.current = fn;
  }, []);

  const setChatNavigationHandler = useCallback(
    (fn: ((nextChatId: string) => void) | null) => {
      chatNavigationHandlerRef.current = fn;
    },
    [],
  );

  const openSidebar = useCallback((content: SidebarContent) => {
    setSidebarOpenRequest((request) => request + 1);
    setSidebarContent(content);
    setSidebarOpen(true);
  }, []);

  const restoreSidebar = useCallback((content: SidebarContent | null) => {
    setSidebarContent(content);
    setSidebarOpen(true);
  }, []);

  const updateSidebarContent = useCallback(
    (updates: Partial<SidebarContent>) => {
      setSidebarContent((current) => {
        if (!current) return current;
        const keys = Object.keys(updates) as Array<keyof SidebarContent>;
        let changed = false;
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          if (!Object.is(current[key], updates[key])) {
            changed = true;
            break;
          }
        }
        if (!changed) return current;
        return { ...current, ...updates } as SidebarContent;
      });
    },
    [],
  );

  const consumeBrowserTakeoverRequest = useCallback((requestId: string) => {
    setSidebarContent((current) => {
      if (
        !current ||
        !isSidebarTerminal(current) ||
        current.browserTakeoverRequest?.requestId !== requestId
      )
        return current;
      return { ...current, browserTakeoverRequest: undefined };
    });
  }, []);

  const closeSidebar = useCallback(
    (options?: { preserveForChat?: boolean }) => {
      if (!options?.preserveForChat) {
        setSidebarExplicitCloseCount((count) => count + 1);
      }
      setSidebarOpen(false);
      setSidebarContent(null);
    },
    [],
  );

  const toggleChatSidebar = useCallback(() => {
    setChatSidebarOpen((prev: boolean) => !prev);
  }, []);

  // Custom setter for team welcome dialog that also updates URL
  const setTeamWelcomeDialogOpenWithUrl = useCallback((open: boolean) => {
    setTeamWelcomeDialogOpen(open);

    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (!open) {
        // Remove the param when dialog is closed
        url.searchParams.delete("team-welcome");
        window.history.replaceState({}, "", url.toString());
      }
    }
  }, []);

  // Custom setter for PentestGPT migration confirm dialog that also updates URL
  const setMigrateFromPentestgptDialogOpenWithUrl = useCallback(
    (open: boolean) => {
      setMigrateFromPentestgptDialogOpen(open);

      if (typeof window !== "undefined") {
        const url = new URL(window.location.href);
        if (open) {
          url.searchParams.set("confirm-migrate-pentestgpt", "true");
        } else {
          url.searchParams.delete("confirm-migrate-pentestgpt");
        }
        window.history.replaceState({}, "", url.toString());
      }
    },
    [],
  );

  const sidebarMatchSnapshotRef = useRef<SidebarToolMatchSnapshot>({
    sidebarOpen,
    sidebarContent,
  });
  const getSidebarSnapshot = useCallback(
    () => sidebarMatchSnapshotRef.current,
    [],
  );

  const actionsValue = useMemo<GlobalStateActionsType>(
    () => ({
      closeSidebar,
      consumeBrowserTakeoverRequest,
      getChatNavigationRevision,
      getSidebarSnapshot,
      initializeChat,
      initializeNewChat,
      markChatNavigationStarted,
      openSidebar,
      restoreSidebar,
      setActiveProjectId,
      setChatSidebarOpen,
      setOptimisticChatId,
      setSandboxPreference,
      setSidebarContent,
      setSidebarOpen,
      updateSidebarContent,
    }),
    [
      closeSidebar,
      consumeBrowserTakeoverRequest,
      getChatNavigationRevision,
      getSidebarSnapshot,
      initializeChat,
      initializeNewChat,
      markChatNavigationStarted,
      openSidebar,
      restoreSidebar,
      setActiveProjectId,
      setChatSidebarOpen,
      setOptimisticChatId,
      setSandboxPreference,
      setSidebarContent,
      setSidebarOpen,
      updateSidebarContent,
    ],
  );

  const isGoalSidebar = Boolean(
    sidebarContent &&
    "kind" in sidebarContent &&
    sidebarContent.kind === "goal",
  );

  const sidebarVisibilityValue = useMemo<SidebarVisibilityContextType>(
    () => ({
      sidebarOpen,
      sidebarExplicitCloseCount,
      isGoalSidebar,
    }),
    [sidebarOpen, sidebarExplicitCloseCount, isGoalSidebar],
  );

  const sidebarMatchListenersRef = useRef(new Set<() => void>());
  const sidebarToolMatchStore = useMemo<SidebarToolMatchStore>(
    () => ({
      subscribe: (listener: () => void) => {
        sidebarMatchListenersRef.current.add(listener);
        return () => {
          sidebarMatchListenersRef.current.delete(listener);
        };
      },
      getSnapshot: () => sidebarMatchSnapshotRef.current,
    }),
    [],
  );
  useLayoutEffect(() => {
    sidebarMatchSnapshotRef.current = { sidebarOpen, sidebarContent };
    for (const listener of sidebarMatchListenersRef.current) {
      listener();
    }
  }, [sidebarOpen, sidebarContent]);

  const sidebarContentValue = useMemo<SidebarContentContextType>(
    () => ({
      sidebarOpen,
      sidebarOpenRequest,
      sidebarExplicitCloseCount,
      setSidebarOpen,
      sidebarContent,
      setSidebarContent,
      openSidebar,
      restoreSidebar,
      updateSidebarContent,
      consumeBrowserTakeoverRequest,
      closeSidebar,
    }),
    [
      sidebarOpen,
      sidebarOpenRequest,
      sidebarExplicitCloseCount,
      sidebarContent,
      openSidebar,
      restoreSidebar,
      updateSidebarContent,
      consumeBrowserTakeoverRequest,
      closeSidebar,
    ],
  );

  const value = useMemo<GlobalStateBaseType>(
    () => ({
      uploadedFiles,
      getUploadedFiles,
      setUploadedFiles,
      addUploadedFile,
      removeUploadedFile,
      updateUploadedFile,
      getTotalTokens,
      isUploadingFiles,
      chatMode: accessibleChatMode,
      setChatMode,
      chatModeAccessResolved,
      paidAgentOnlyActive,
      freeDesktopAgentOnlyActive,
      freeAgentActivationStatus,
      freeAgentGateActive,
      freeAskAwaitsAdmission,
      refreshFreeAgentActivation,
      chatSidebarOpen,
      setChatSidebarOpen,
      setOptimisticChatId,
      activeProjectId,
      setActiveProjectId,
      todos,
      setTodos,
      mergeTodos,
      replaceAssistantTodos,

      isTodoPanelExpanded,
      setIsTodoPanelExpanded,

      subscription,
      isCheckingProPlan,

      getInput,
      clearInput,
      clearUploadedFiles,
      toggleChatSidebar,
      initializeChat,
      initializeNewChat,
      markChatNavigationStarted,
      getChatNavigationRevision,

      teamPricingDialogOpen,
      setTeamPricingDialogOpen,

      teamWelcomeDialogOpen,
      setTeamWelcomeDialogOpen: setTeamWelcomeDialogOpenWithUrl,

      migrateFromPentestgptDialogOpen,
      setMigrateFromPentestgptDialogOpen:
        setMigrateFromPentestgptDialogOpenWithUrl,

      setChatReset,
      setChatNavigationHandler,

      hasUserDismissedRateLimitWarning,
      setHasUserDismissedRateLimitWarning,

      messageQueue,
      queueChatId,
      selectMessageQueue,
      queueMessage,
      updateQueuedMessage,
      editingQueuedMessageId,
      setEditingQueuedMessageId,
      removeQueuedMessage,
      setQueuedMessageDelivery,
      clearQueue,

      queueBehavior,
      setQueueBehavior,
      agentSteeringEnabled,

      sandboxPreference,
      setSandboxPreference,
      resetSandboxPreference,
      agentPermissionMode,
      setAgentPermissionMode,
      desktopBridgeActive,
      desktopBridgeStatus,
      desktopEnvironmentId,
      retryDesktopBridge,
      hasLocalSandbox,
      localConnections,
      defaultLocalSandboxPreference,

      selectedModel,
      setSelectedModel: setSelectedModelState,
      regionalSubscriptionFirstPossible,
    }),
    [
      uploadedFiles,
      getUploadedFiles,
      setUploadedFiles,
      addUploadedFile,
      removeUploadedFile,
      updateUploadedFile,
      getTotalTokens,
      isUploadingFiles,
      accessibleChatMode,
      setChatMode,
      chatModeAccessResolved,
      paidAgentOnlyActive,
      freeDesktopAgentOnlyActive,
      freeAgentActivationStatus,
      freeAgentGateActive,
      freeAskAwaitsAdmission,
      refreshFreeAgentActivation,
      chatSidebarOpen,
      activeProjectId,
      todos,
      mergeTodos,
      replaceAssistantTodos,
      isTodoPanelExpanded,
      subscription,
      isCheckingProPlan,
      getInput,
      clearInput,
      clearUploadedFiles,
      toggleChatSidebar,
      initializeChat,
      initializeNewChat,
      markChatNavigationStarted,
      getChatNavigationRevision,
      teamPricingDialogOpen,
      teamWelcomeDialogOpen,
      setTeamWelcomeDialogOpenWithUrl,
      migrateFromPentestgptDialogOpen,
      setMigrateFromPentestgptDialogOpenWithUrl,
      setChatReset,
      setChatNavigationHandler,
      hasUserDismissedRateLimitWarning,
      messageQueue,
      queueChatId,
      selectMessageQueue,
      queueMessage,
      updateQueuedMessage,
      editingQueuedMessageId,
      removeQueuedMessage,
      setQueuedMessageDelivery,
      clearQueue,
      queueBehavior,
      setQueueBehavior,
      agentSteeringEnabled,
      sandboxPreference,
      setSandboxPreference,
      resetSandboxPreference,
      agentPermissionMode,
      desktopBridgeActive,
      desktopBridgeStatus,
      desktopEnvironmentId,
      retryDesktopBridge,
      hasLocalSandbox,
      localConnections,
      defaultLocalSandboxPreference,
      selectedModel,
      setSelectedModelState,
      regionalSubscriptionFirstPossible,
    ],
  );

  return (
    <GlobalStateActionsContext.Provider value={actionsValue}>
      <OptimisticChatIdContext.Provider value={optimisticChatId}>
        <SidebarToolMatchStoreContext.Provider value={sidebarToolMatchStore}>
          <SidebarVisibilityContext.Provider value={sidebarVisibilityValue}>
            <SidebarContentContext.Provider value={sidebarContentValue}>
              <GlobalStateContext.Provider value={value}>
                {children}
              </GlobalStateContext.Provider>
            </SidebarContentContext.Provider>
          </SidebarVisibilityContext.Provider>
        </SidebarToolMatchStoreContext.Provider>
      </OptimisticChatIdContext.Provider>
    </GlobalStateActionsContext.Provider>
  );
};

export const GlobalStateProvider: React.FC<GlobalStateProviderProps> = ({
  children,
  hasPendingReferralAttribution = false,
  regionalSubscriptionFirstPossible = true,
}) => (
  <ComposerStateProvider>
    <GlobalStateProviderInner
      hasPendingReferralAttribution={hasPendingReferralAttribution}
      regionalSubscriptionFirstPossible={regionalSubscriptionFirstPossible}
    >
      {children}
    </GlobalStateProviderInner>
  </ComposerStateProvider>
);

export const useSidebarContent = (): SidebarContentContextType => {
  const context = useContext(SidebarContentContext);
  if (context === undefined) {
    throw new Error(
      "useSidebarContent must be used within a GlobalStateProvider",
    );
  }
  return context;
};

export const useOptimisticChatId = (): string | null => {
  const context = useContext(OptimisticChatIdContext);
  if (context === undefined) {
    throw new Error(
      "useOptimisticChatId must be used within a GlobalStateProvider",
    );
  }
  return context;
};

export const useSidebarVisibility = (): SidebarVisibilityContextType => {
  const context = useContext(SidebarVisibilityContext);
  if (context === undefined) {
    throw new Error(
      "useSidebarVisibility must be used within a GlobalStateProvider",
    );
  }
  return context;
};

export const useIsSidebarToolActive = (
  toolCallId: string,
  typeGuard: (content: SidebarContent) => boolean,
  disabled = false,
): boolean => {
  const store = useContext(SidebarToolMatchStoreContext);
  if (store === undefined) {
    throw new Error(
      "useIsSidebarToolActive must be used within a GlobalStateProvider",
    );
  }
  const getSelection = useCallback(() => {
    if (disabled) return false;
    const { sidebarOpen, sidebarContent } = store.getSnapshot();
    return (
      sidebarOpen &&
      sidebarContent != null &&
      "toolCallId" in sidebarContent &&
      (sidebarContent as { toolCallId?: string }).toolCallId === toolCallId &&
      typeGuard(sidebarContent)
    );
  }, [disabled, store, toolCallId, typeGuard]);
  return useSyncExternalStore(store.subscribe, getSelection, () => false);
};

export type GlobalStateCoreType = GlobalStateBaseType & {
  optimisticChatId: string | null;
};

export const useGlobalStateCore = (): GlobalStateCoreType => {
  const base = useContext(GlobalStateContext);
  const optimisticChatId = useContext(OptimisticChatIdContext);
  if (base === undefined || optimisticChatId === undefined) {
    throw new Error(
      "useGlobalStateCore must be used within a GlobalStateProvider",
    );
  }
  return useMemo(
    () => ({
      ...base,
      optimisticChatId,
    }),
    [base, optimisticChatId],
  );
};

export const useGlobalState = (): GlobalStateType => {
  const base = useContext(GlobalStateContext);
  const sidebar = useContext(SidebarContentContext);
  const optimisticChatId = useContext(OptimisticChatIdContext);
  if (
    base === undefined ||
    sidebar === undefined ||
    optimisticChatId === undefined
  ) {
    throw new Error("useGlobalState must be used within a GlobalStateProvider");
  }
  return useMemo(
    () => ({
      ...base,
      ...sidebar,
      optimisticChatId,
    }),
    [base, sidebar, optimisticChatId],
  );
};

export const useGlobalStateActions = (): GlobalStateActionsType => {
  const context = useContext(GlobalStateActionsContext);
  if (context === undefined) {
    throw new Error(
      "useGlobalStateActions must be used within a GlobalStateProvider",
    );
  }
  return context;
};
