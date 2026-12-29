import {
  coerceAgentPermissionMode,
  coerceSelectedModel,
  isChatMode,
  type AgentPermissionMode,
  type ChatMode,
  type SelectedModel,
} from "@/types/chat";

export type ConversationDraft = {
  id: string;
  content: string;
  timestamp: number;
  attachments?: Array<ConversationDraftAttachment>;
  goalMode?: true;
};

export type ConversationDraftAttachment = {
  kind: "file" | "pasted-text";
  storage?: "s3" | "local-desktop";
  fileId?: string;
  name: string;
  mediaType: string;
  size: number;
  generatedSource?: "pasted-text";
  generatedTextAttachmentId?: string;
  tokens?: number;
  timestamp: number;
};

export type ConversationDraftStore = {
  drafts: Array<ConversationDraft>;
  userId?: string;
};

export const CONVERSATION_DRAFTS_STORAGE_KEY = "conversation_drafts";
export const NULL_THREAD_DRAFT_ID = "null_thread";
export const CHAT_MODE_STORAGE_KEY = "chat_mode";
export const SIDEBAR_OPEN_PROJECT_IDS_STORAGE_KEY =
  "hackerai:sidebar:open-projects:v1";
export const SIDEBAR_TASK_LAST_VISITED_AT_STORAGE_PREFIX =
  "hackerai:sidebar:task-last-visited-at:v1:";
/** A task the user marked unread; removed when the task is next opened. */
export const SIDEBAR_TASK_MANUAL_UNREAD_STORAGE_PREFIX =
  "hackerai:sidebar:task-manual-unread:v1:";
export const CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY =
  "hackerai:chat:computer-sidebar:v1";
const MAX_CHAT_COMPUTER_SIDEBAR_ENTRIES = 50;
const MAX_PERSISTED_COMPUTER_TABS = 20;
const DRAFT_ATTACHMENT_RESTORE_TTL_MS = 24 * 60 * 60 * 1000;
const HAS_AUTHENTICATED_BEFORE_STORAGE_KEY = "hackerai_has_authed_before";
const SELECTED_MODEL_STORAGE_KEY = "selected_model";
export const AGENT_PERMISSION_MODE_STORAGE_KEY = "agent_permission_mode";
const EMPTY_SIDEBAR_OPEN_PROJECT_IDS_SNAPSHOT = "[]";
const MAX_SIDEBAR_TASK_LAST_VISITED_AT_ENTRIES = 100;
const openSidebarProjectIdsListeners = new Set<() => void>();
let openSidebarProjectIdsMemorySnapshot =
  EMPTY_SIDEBAR_OPEN_PROJECT_IDS_SNAPSHOT;
const sidebarTaskLastVisitedAtListeners = new Map<string, Set<() => void>>();
let sidebarTaskLastVisitedAtMemory: Record<string, number> = {};
let sidebarTaskLastVisitedAtSubscriberCount = 0;
// Fallback when storage is unavailable; storage stays the source of truth.
let sidebarTaskManualUnreadMemory = new Set<string>();
let draftStoreMemory:
  { raw: string | null; store: ConversationDraftStore } | undefined;
let chatComputerSidebarStoreMemory:
  | { raw: string | null; store: ChatComputerSidebarStore; dirty: boolean }
  | undefined;

const isBrowser = (): boolean => typeof window !== "undefined";

export const parseOpenSidebarProjectIdsSnapshot = (raw: string): string[] => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    return Array.from(
      new Set(
        parsed.filter(
          (projectId): projectId is string =>
            typeof projectId === "string" && projectId.length > 0,
        ),
      ),
    );
  } catch {
    return [];
  }
};

export const getOpenSidebarProjectIdsSnapshot = (): string => {
  if (!isBrowser()) return EMPTY_SIDEBAR_OPEN_PROJECT_IDS_SNAPSHOT;
  try {
    return (
      window.localStorage.getItem(SIDEBAR_OPEN_PROJECT_IDS_STORAGE_KEY) ??
      EMPTY_SIDEBAR_OPEN_PROJECT_IDS_SNAPSHOT
    );
  } catch {
    return openSidebarProjectIdsMemorySnapshot;
  }
};

export const getServerOpenSidebarProjectIdsSnapshot = (): string =>
  EMPTY_SIDEBAR_OPEN_PROJECT_IDS_SNAPSHOT;

export const subscribeOpenSidebarProjectIds = (
  onStoreChange: () => void,
): (() => void) => {
  if (!isBrowser()) return () => undefined;

  const handleStorage = (event: StorageEvent) => {
    if (event.key === SIDEBAR_OPEN_PROJECT_IDS_STORAGE_KEY) onStoreChange();
  };

  openSidebarProjectIdsListeners.add(onStoreChange);
  window.addEventListener("storage", handleStorage);

  return () => {
    openSidebarProjectIdsListeners.delete(onStoreChange);
    window.removeEventListener("storage", handleStorage);
  };
};

export const readOpenSidebarProjectIds = (): string[] =>
  parseOpenSidebarProjectIdsSnapshot(getOpenSidebarProjectIdsSnapshot());

export const writeOpenSidebarProjectIds = (
  projectIds: Iterable<string>,
): void => {
  if (!isBrowser()) return;
  try {
    const uniqueProjectIds = Array.from(
      new Set(
        Array.from(projectIds).filter((projectId) => projectId.length > 0),
      ),
    );
    openSidebarProjectIdsMemorySnapshot = JSON.stringify(uniqueProjectIds);

    if (uniqueProjectIds.length === 0) {
      window.localStorage.removeItem(SIDEBAR_OPEN_PROJECT_IDS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        SIDEBAR_OPEN_PROJECT_IDS_STORAGE_KEY,
        openSidebarProjectIdsMemorySnapshot,
      );
    }
  } catch {
    // Browser storage can be disabled or unavailable.
  }

  openSidebarProjectIdsListeners.forEach((listener) => listener());
};

export const parseSidebarTaskLastVisitedAt = (
  raw: string | null,
): number | undefined => {
  if (raw === null || raw.trim().length === 0) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};

export const getSidebarTaskLastVisitedAtStorageKey = (taskId: string): string =>
  `${SIDEBAR_TASK_LAST_VISITED_AT_STORAGE_PREFIX}${encodeURIComponent(taskId)}`;

const getTaskIdFromStorageKey = (
  key: string,
  prefix: string,
): string | undefined => {
  if (!key.startsWith(prefix)) return undefined;

  try {
    const taskId = decodeURIComponent(key.slice(prefix.length));
    return taskId.length > 0 ? taskId : undefined;
  } catch {
    return undefined;
  }
};

const getTaskIdFromSidebarTaskLastVisitedAtStorageKey = (
  key: string,
): string | undefined =>
  getTaskIdFromStorageKey(key, SIDEBAR_TASK_LAST_VISITED_AT_STORAGE_PREFIX);

const getSidebarTaskManualUnreadStorageKey = (taskId: string): string =>
  `${SIDEBAR_TASK_MANUAL_UNREAD_STORAGE_PREFIX}${encodeURIComponent(taskId)}`;

const notifySidebarTaskLastVisitedAt = (taskId: string): void => {
  sidebarTaskLastVisitedAtListeners
    .get(taskId)
    ?.forEach((listener) => listener());
};

const pruneSidebarTaskLastVisitedAt = (): void => {
  const entries: Array<{ key: string; taskId: string; visitedAt: number }> = [];
  const invalidKeys: string[] = [];

  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index);
    if (!key?.startsWith(SIDEBAR_TASK_LAST_VISITED_AT_STORAGE_PREFIX)) {
      continue;
    }

    const taskId = getTaskIdFromSidebarTaskLastVisitedAtStorageKey(key);
    const visitedAt = parseSidebarTaskLastVisitedAt(
      window.localStorage.getItem(key),
    );
    if (!taskId || visitedAt === undefined) {
      invalidKeys.push(key);
      continue;
    }
    entries.push({ key, taskId, visitedAt });
  }

  const entriesToRemove = entries
    .sort((left, right) => right.visitedAt - left.visitedAt)
    .slice(MAX_SIDEBAR_TASK_LAST_VISITED_AT_ENTRIES);

  [...invalidKeys, ...entriesToRemove.map((entry) => entry.key)].forEach(
    (key) => {
      const taskId = getTaskIdFromSidebarTaskLastVisitedAtStorageKey(key);
      window.localStorage.removeItem(key);
      if (taskId) {
        delete sidebarTaskLastVisitedAtMemory[taskId];
        notifySidebarTaskLastVisitedAt(taskId);
      }
    },
  );
};

const handleSidebarTaskLastVisitedAtStorage = (event: StorageEvent): void => {
  if (event.storageArea !== window.localStorage) return;

  if (event.key === null) {
    const taskIds = new Set([
      ...Object.keys(sidebarTaskLastVisitedAtMemory),
      ...sidebarTaskManualUnreadMemory,
      ...sidebarTaskLastVisitedAtListeners.keys(),
    ]);
    sidebarTaskLastVisitedAtMemory = {};
    sidebarTaskManualUnreadMemory = new Set();
    taskIds.forEach(notifySidebarTaskLastVisitedAt);
    return;
  }

  if (event.key.startsWith(SIDEBAR_TASK_MANUAL_UNREAD_STORAGE_PREFIX)) {
    const manualTaskId = getTaskIdFromStorageKey(
      event.key,
      SIDEBAR_TASK_MANUAL_UNREAD_STORAGE_PREFIX,
    );
    if (!manualTaskId) return;
    let hasMarker = event.newValue !== null;
    try {
      // Storage events can be queued behind a visit in this window. Read the
      // current value so a stale event cannot restore an already-cleared dot.
      hasMarker = window.localStorage.getItem(event.key) !== null;
    } catch {
      // Keep the event value as the best available fallback when storage is
      // unavailable.
    }
    if (!hasMarker) sidebarTaskManualUnreadMemory.delete(manualTaskId);
    else sidebarTaskManualUnreadMemory.add(manualTaskId);
    notifySidebarTaskLastVisitedAt(manualTaskId);
    return;
  }

  const taskId = getTaskIdFromSidebarTaskLastVisitedAtStorageKey(event.key);
  if (!taskId) return;

  const previous = sidebarTaskLastVisitedAtMemory[taskId];
  const stored = parseSidebarTaskLastVisitedAt(event.newValue);
  const next =
    stored === undefined ? undefined : Math.max(previous ?? 0, stored);
  if (next === undefined) {
    delete sidebarTaskLastVisitedAtMemory[taskId];
  } else {
    sidebarTaskLastVisitedAtMemory[taskId] = next;
    if (next !== stored) {
      try {
        window.localStorage.setItem(event.key, String(next));
      } catch {
        // Keep the maximum timestamp in memory if storage is unavailable.
      }
    }
  }
  if (previous !== next) notifySidebarTaskLastVisitedAt(taskId);
};

export const readSidebarTaskLastVisitedAt = (
  taskId: string,
): number | undefined => {
  if (!isBrowser() || taskId.length === 0) return undefined;

  try {
    const memoryValue = sidebarTaskLastVisitedAtMemory[taskId];
    const stored = parseSidebarTaskLastVisitedAt(
      window.localStorage.getItem(
        getSidebarTaskLastVisitedAtStorageKey(taskId),
      ),
    );
    if (stored === undefined) {
      delete sidebarTaskLastVisitedAtMemory[taskId];
      return undefined;
    }

    const resolved = Math.max(memoryValue ?? 0, stored);
    sidebarTaskLastVisitedAtMemory[taskId] = resolved;
    if (resolved !== stored) {
      window.localStorage.setItem(
        getSidebarTaskLastVisitedAtStorageKey(taskId),
        String(resolved),
      );
    }
    return resolved;
  } catch {
    return sidebarTaskLastVisitedAtMemory[taskId];
  }
};

export const markSidebarTaskVisited = (
  taskId: string,
  visitedAt: number = Date.now(),
): void => {
  if (
    !isBrowser() ||
    taskId.length === 0 ||
    !Number.isFinite(visitedAt) ||
    visitedAt < 0
  ) {
    return;
  }

  const clearedManualUnread = clearSidebarTaskManualUnread(taskId);
  const current = readSidebarTaskLastVisitedAt(taskId);
  const nextVisitedAt = Math.max(current ?? 0, visitedAt);
  if (current === nextVisitedAt) {
    if (clearedManualUnread) notifySidebarTaskLastVisitedAt(taskId);
    return;
  }
  sidebarTaskLastVisitedAtMemory[taskId] = nextVisitedAt;

  try {
    window.localStorage.setItem(
      getSidebarTaskLastVisitedAtStorageKey(taskId),
      String(nextVisitedAt),
    );
    pruneSidebarTaskLastVisitedAt();
  } catch {
    // Browser storage can be disabled or unavailable; keep the in-memory state.
  }

  notifySidebarTaskLastVisitedAt(taskId);
};

export const getServerSidebarTaskLastVisitedAt = (): undefined => undefined;

export const readSidebarTaskManualUnread = (taskId: string): boolean => {
  if (!isBrowser() || taskId.length === 0) return false;
  try {
    return (
      window.localStorage.getItem(
        getSidebarTaskManualUnreadStorageKey(taskId),
      ) !== null || sidebarTaskManualUnreadMemory.has(taskId)
    );
  } catch {
    return sidebarTaskManualUnreadMemory.has(taskId);
  }
};

/** Shows the unread dot until the task is next opened, with or without a run. */
export const markSidebarTaskUnread = (taskId: string): void => {
  if (!isBrowser() || taskId.length === 0) return;
  sidebarTaskManualUnreadMemory.add(taskId);
  try {
    window.localStorage.setItem(
      getSidebarTaskManualUnreadStorageKey(taskId),
      String(Date.now()),
    );
    pruneSidebarTaskManualUnread();
  } catch {
    // Keep the in-memory marker when storage is unavailable.
  }
  notifySidebarTaskLastVisitedAt(taskId);
};

/** Returns whether a marker was removed; callers notify listeners. */
function clearSidebarTaskManualUnread(taskId: string): boolean {
  const hadMemory = sidebarTaskManualUnreadMemory.delete(taskId);
  try {
    const key = getSidebarTaskManualUnreadStorageKey(taskId);
    if (window.localStorage.getItem(key) === null) return hadMemory;
    window.localStorage.removeItem(key);
    return true;
  } catch {
    return hadMemory;
  }
}

/** Markers for deleted or never-reopened tasks must not accumulate. */
function pruneSidebarTaskManualUnread(): void {
  const entries: Array<{ key: string; markedAt: number }> = [];
  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index);
    if (!key?.startsWith(SIDEBAR_TASK_MANUAL_UNREAD_STORAGE_PREFIX)) continue;
    entries.push({
      key,
      markedAt: Number(window.localStorage.getItem(key)) || 0,
    });
  }
  entries
    .sort((left, right) => right.markedAt - left.markedAt)
    .slice(MAX_SIDEBAR_TASK_LAST_VISITED_AT_ENTRIES)
    .forEach(({ key }) => {
      window.localStorage.removeItem(key);
      const taskId = getTaskIdFromStorageKey(
        key,
        SIDEBAR_TASK_MANUAL_UNREAD_STORAGE_PREFIX,
      );
      if (taskId) {
        sidebarTaskManualUnreadMemory.delete(taskId);
        notifySidebarTaskLastVisitedAt(taskId);
      }
    });
}

export const subscribeSidebarTaskLastVisitedAt = (
  taskId: string,
  onStoreChange: () => void,
): (() => void) => {
  if (!isBrowser()) return () => undefined;

  const listeners = sidebarTaskLastVisitedAtListeners.get(taskId) ?? new Set();
  listeners.add(onStoreChange);
  sidebarTaskLastVisitedAtListeners.set(taskId, listeners);

  if (sidebarTaskLastVisitedAtSubscriberCount === 0) {
    window.addEventListener("storage", handleSidebarTaskLastVisitedAtStorage);
  }
  sidebarTaskLastVisitedAtSubscriberCount += 1;

  return () => {
    const currentListeners = sidebarTaskLastVisitedAtListeners.get(taskId);
    currentListeners?.delete(onStoreChange);
    if (currentListeners?.size === 0) {
      sidebarTaskLastVisitedAtListeners.delete(taskId);
    }

    sidebarTaskLastVisitedAtSubscriberCount = Math.max(
      0,
      sidebarTaskLastVisitedAtSubscriberCount - 1,
    );
    if (sidebarTaskLastVisitedAtSubscriberCount === 0) {
      window.removeEventListener(
        "storage",
        handleSidebarTaskLastVisitedAtStorage,
      );
    }
  };
};

export const clearSidebarTaskLastVisitedAt = (): void => {
  if (!isBrowser()) return;

  const taskIds = new Set([
    ...Object.keys(sidebarTaskLastVisitedAtMemory),
    ...sidebarTaskManualUnreadMemory,
    ...sidebarTaskLastVisitedAtListeners.keys(),
  ]);
  sidebarTaskLastVisitedAtMemory = {};
  sidebarTaskManualUnreadMemory = new Set();
  try {
    const keysToRemove: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      const prefix = [
        SIDEBAR_TASK_LAST_VISITED_AT_STORAGE_PREFIX,
        SIDEBAR_TASK_MANUAL_UNREAD_STORAGE_PREFIX,
      ].find((candidate) => key?.startsWith(candidate));
      if (!key || !prefix) continue;
      keysToRemove.push(key);
      const taskId = getTaskIdFromStorageKey(key, prefix);
      if (taskId) taskIds.add(taskId);
    }
    keysToRemove.forEach((key) => window.localStorage.removeItem(key));
  } catch {
    // Browser storage can be disabled or unavailable.
  }
  taskIds.forEach(notifySidebarTaskLastVisitedAt);
};

const parseDraftStore = (raw: string | null): ConversationDraftStore => {
  if (!raw) return { drafts: [] };

  try {
    const parsed = JSON.parse(raw);
    const drafts = Array.isArray(parsed?.drafts) ? parsed.drafts : [];
    const userId =
      typeof parsed?.userId === "string" ? parsed.userId : undefined;
    return { drafts, userId };
  } catch {
    return { drafts: [] };
  }
};

export const readDraftStore = (): ConversationDraftStore => {
  if (!isBrowser()) return { drafts: [] };

  try {
    const raw = window.localStorage.getItem(CONVERSATION_DRAFTS_STORAGE_KEY);
    // Reuse the parsed snapshot while still noticing replacements from another
    // tab or direct localStorage writes in this one.
    if (draftStoreMemory?.raw === raw) return draftStoreMemory.store;

    const store = parseDraftStore(raw);
    draftStoreMemory = { raw, store };
    return store;
  } catch {
    return draftStoreMemory?.store ?? { drafts: [] };
  }
};

export const writeDraftStore = (store: ConversationDraftStore): void => {
  if (!isBrowser()) return;

  try {
    const raw = JSON.stringify({ drafts: store.drafts, userId: store.userId });
    draftStoreMemory = { raw, store };
    window.localStorage.setItem(CONVERSATION_DRAFTS_STORAGE_KEY, raw);
  } catch {
    // ignore
  }
};

export const readChatMode = (): ChatMode | null => {
  if (!isBrowser()) return null;
  try {
    const raw = window.localStorage.getItem(CHAT_MODE_STORAGE_KEY);
    return isChatMode(raw) ? raw : null;
  } catch {
    return null;
  }
};

export const writeChatMode = (mode: ChatMode): void => {
  if (!isBrowser()) return;
  try {
    window.localStorage.setItem(CHAT_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore
  }
};

export const readAgentPermissionMode = (): AgentPermissionMode => {
  if (!isBrowser()) return "full_access";
  try {
    return coerceAgentPermissionMode(
      window.localStorage.getItem(AGENT_PERMISSION_MODE_STORAGE_KEY),
    );
  } catch {
    return "full_access";
  }
};

export const writeAgentPermissionMode = (mode: AgentPermissionMode): void => {
  if (!isBrowser()) return;
  try {
    window.localStorage.setItem(AGENT_PERMISSION_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore
  }
};

export const markHasAuthenticatedBefore = (): void => {
  if (!isBrowser()) return;
  try {
    window.localStorage.setItem(HAS_AUTHENTICATED_BEFORE_STORAGE_KEY, "true");
  } catch {
    // ignore
  }
};

export const hasAuthenticatedBefore = (): boolean => {
  if (!isBrowser()) return false;
  try {
    return (
      window.localStorage.getItem(HAS_AUTHENTICATED_BEFORE_STORAGE_KEY) ===
      "true"
    );
  } catch {
    return false;
  }
};

/**
 * Read the saved model preference (shared across ask + agent modes).
 * Migrates two flavors of legacy values when present:
 *   1. Per-mode keys from before the unified preference: `selected_model_ask`
 *      and `selected_model_agent`.
 *   2. Underlying-model ids from before the HackerAI tier rebrand
 *      (e.g. `"opus-4.6"` → `"hackerai-max"`) — handled by `coerceSelectedModel`.
 * Both kinds are rewritten to the unified key in their new form so the
 * migration is a one-shot.
 */
export const readSelectedModel = (): SelectedModel | null => {
  if (!isBrowser()) return null;
  try {
    const raw = window.localStorage.getItem(SELECTED_MODEL_STORAGE_KEY);
    const coerced = coerceSelectedModel(raw);
    if (coerced) {
      // If the stored value was a legacy underlying-model id, rewrite it.
      if (raw !== coerced) {
        try {
          window.localStorage.setItem(SELECTED_MODEL_STORAGE_KEY, coerced);
        } catch {
          // A full or blocked store must not drop the migrated selection.
        }
      }
      return coerced;
    }
    // Migrate from legacy per-mode keys (selected_model_ask / selected_model_agent).
    const legacyAsk = window.localStorage.getItem(
      `${SELECTED_MODEL_STORAGE_KEY}_ask`,
    );
    const legacyAgent = window.localStorage.getItem(
      `${SELECTED_MODEL_STORAGE_KEY}_agent`,
    );
    const legacy =
      coerceSelectedModel(legacyAsk) ?? coerceSelectedModel(legacyAgent);
    if (legacy) {
      window.localStorage.setItem(SELECTED_MODEL_STORAGE_KEY, legacy);
      window.localStorage.removeItem(`${SELECTED_MODEL_STORAGE_KEY}_ask`);
      window.localStorage.removeItem(`${SELECTED_MODEL_STORAGE_KEY}_agent`);
    }
    return legacy;
  } catch {
    return null;
  }
};

/** Save the model preference (shared across ask + agent modes). */
export const writeSelectedModel = (model: SelectedModel): void => {
  if (!isBrowser()) return;
  try {
    window.localStorage.setItem(SELECTED_MODEL_STORAGE_KEY, model);
  } catch {
    // ignore
  }
};

/** Remove the persisted model preference (and any legacy per-mode keys) — e.g. on logout. */
export const clearSelectedModelFromStorage = (): void => {
  if (!isBrowser()) return;
  try {
    window.localStorage.removeItem(SELECTED_MODEL_STORAGE_KEY);
    window.localStorage.removeItem(`${SELECTED_MODEL_STORAGE_KEY}_ask`);
    window.localStorage.removeItem(`${SELECTED_MODEL_STORAGE_KEY}_agent`);
  } catch {
    // ignore
  }
};

export const getDraftContentById = (id: string): string | null => {
  const store = readDraftStore();
  const entry = store.drafts.find((d) => d.id === id);
  return entry ? entry.content : null;
};

export const isDraftGoalModeById = (id: string): boolean =>
  readDraftStore().drafts.find((draft) => draft.id === id)?.goalMode === true;

export const setDraftGoalMode = (id: string, enabled: boolean): void => {
  const store = readDraftStore();
  const existing = store.drafts.find((draft) => draft.id === id);
  if (!enabled && existing?.goalMode !== true) return;
  const entry: ConversationDraft = {
    ...existing,
    id,
    content: existing?.content ?? "",
    timestamp: Date.now(),
  };
  if (enabled) entry.goalMode = true;
  else delete entry.goalMode;
  const drafts = store.drafts.filter((draft) => draft.id !== id);
  if (
    enabled ||
    entry.content.trim() ||
    normalizeDraftAttachments(entry.attachments).length > 0
  ) {
    drafts.push(entry);
  }
  writeDraftStore({ ...store, drafts });
};

const normalizeDraftAttachments = (
  attachments: unknown,
): ConversationDraftAttachment[] => {
  if (!Array.isArray(attachments)) return [];
  const cutoff = Date.now() - DRAFT_ATTACHMENT_RESTORE_TTL_MS;

  return attachments.flatMap((attachment) => {
    if (!attachment || typeof attachment !== "object") return [];
    const value = attachment as Partial<ConversationDraftAttachment>;
    const kind = value.kind;
    const validKind = kind === "file" || kind === "pasted-text";
    const storage = value.storage === "local-desktop" ? "local-desktop" : "s3";
    const hasFileId =
      typeof value.fileId === "string" && value.fileId.length > 0;
    const hasGeneratedTextAttachmentId =
      typeof value.generatedTextAttachmentId === "string" &&
      value.generatedTextAttachmentId.length > 0;

    if (
      !validKind ||
      (typeof value.generatedSource !== "undefined" &&
        value.generatedSource !== "pasted-text") ||
      (storage === "s3" && !hasFileId) ||
      (storage === "local-desktop" &&
        (kind !== "pasted-text" || !hasGeneratedTextAttachmentId)) ||
      typeof value.name !== "string" ||
      value.name.length === 0 ||
      typeof value.mediaType !== "string" ||
      typeof value.size !== "number" ||
      typeof value.timestamp !== "number" ||
      value.timestamp <= cutoff
    ) {
      return [];
    }

    const normalized: ConversationDraftAttachment = {
      kind,
      name: value.name,
      mediaType: value.mediaType,
      size: value.size,
      timestamp: value.timestamp,
    };

    if (storage === "local-desktop") {
      normalized.storage = "local-desktop";
    }

    if (hasFileId) {
      normalized.fileId = value.fileId;
    }

    if (typeof value.tokens === "number") {
      normalized.tokens = value.tokens;
    }

    if (value.generatedSource === "pasted-text") {
      normalized.generatedSource = "pasted-text";
    }

    if (kind === "pasted-text") {
      if (typeof value.generatedTextAttachmentId === "string") {
        normalized.generatedTextAttachmentId = value.generatedTextAttachmentId;
      }
    }

    return [normalized];
  });
};

export const getDraftAttachmentsById = (
  id: string,
): ConversationDraftAttachment[] => {
  const store = readDraftStore();
  const entry = store.drafts.find((d) => d.id === id);
  return normalizeDraftAttachments(entry?.attachments);
};

export const hasDraftAttachmentsById = (id: string): boolean =>
  getDraftAttachmentsById(id).length > 0;

export const upsertDraft = (
  id: string,
  content: string,
  timestamp?: number,
): void => {
  const store = readDraftStore();
  const idx = store.drafts.findIndex((d) => d.id === id);
  const existing = idx >= 0 ? store.drafts[idx] : undefined;
  const attachments = normalizeDraftAttachments(existing?.attachments);
  const entry: ConversationDraft = {
    id,
    content,
    ...(existing?.goalMode === true ? { goalMode: true } : {}),
    timestamp: typeof timestamp === "number" ? timestamp : Date.now(),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
  if (idx >= 0) {
    store.drafts[idx] = entry;
  } else {
    store.drafts.push(entry);
  }
  writeDraftStore(store);
};

export const upsertDraftAttachments = (
  id: string,
  attachments: ConversationDraftAttachment[],
  timestamp?: number,
): void => {
  const normalizedAttachments = normalizeDraftAttachments(attachments);
  const store = readDraftStore();
  const idx = store.drafts.findIndex((d) => d.id === id);
  const existing = idx >= 0 ? store.drafts[idx] : undefined;
  const entry: ConversationDraft = {
    id,
    content: existing?.content ?? "",
    ...(existing?.goalMode === true ? { goalMode: true } : {}),
    timestamp: typeof timestamp === "number" ? timestamp : Date.now(),
    ...(normalizedAttachments.length > 0
      ? { attachments: normalizedAttachments }
      : {}),
  };

  if (idx >= 0) {
    store.drafts[idx] = entry;
  } else if (
    entry.content.trim() ||
    normalizedAttachments.length > 0 ||
    entry.goalMode
  ) {
    store.drafts.push(entry);
  }
  writeDraftStore(store);
};

export const removeDraftAttachments = (id: string): void => {
  const store = readDraftStore();
  const idx = store.drafts.findIndex((d) => d.id === id);
  if (idx < 0) return;

  const existing = store.drafts[idx];
  if (existing.content.trim() || existing.goalMode === true) {
    store.drafts[idx] = {
      id: existing.id,
      content: existing.content,
      ...(existing.goalMode === true ? { goalMode: true } : {}),
      timestamp: Date.now(),
    };
  } else {
    store.drafts.splice(idx, 1);
  }

  writeDraftStore(store);
};

/** The parts of a draft one composer owns; fields are never mixed across tabs. */
export type ConversationDraftSnapshot = {
  content: string;
  attachments: ConversationDraftAttachment[];
  goalMode: boolean;
};

export const EMPTY_DRAFT_SNAPSHOT: ConversationDraftSnapshot = {
  content: "",
  attachments: [],
  goalMode: false,
};

export const createDraftSnapshot = (
  content: string,
  attachments: unknown,
  goalMode: boolean,
): ConversationDraftSnapshot => ({
  content,
  attachments: normalizeDraftAttachments(attachments),
  goalMode,
});

export const readConversationDraft = (id: string): ConversationDraft | null =>
  readDraftStore().drafts.find((draft) => draft.id === id) ?? null;

export const getDraftSnapshot = (
  draft: ConversationDraft | null,
): ConversationDraftSnapshot =>
  createDraftSnapshot(
    typeof draft?.content === "string" ? draft.content : "",
    draft?.attachments,
    draft?.goalMode === true,
  );

export const isEmptyDraftSnapshot = (
  snapshot: ConversationDraftSnapshot,
): boolean =>
  !snapshot.content.trim() &&
  snapshot.attachments.length === 0 &&
  !snapshot.goalMode;

// The stored file identifies an attachment. Its metadata can be refreshed
// after a restore without the draft changing.
const draftAttachmentKey = (attachment: ConversationDraftAttachment) =>
  attachment.storage === "local-desktop"
    ? `local-desktop:${attachment.generatedTextAttachmentId}`
    : `s3:${attachment.fileId}`;

export const draftAttachmentKeys = (
  snapshot: ConversationDraftSnapshot,
): string[] => snapshot.attachments.map(draftAttachmentKey);

export const areDraftSnapshotsEqual = (
  left: ConversationDraftSnapshot,
  right: ConversationDraftSnapshot,
): boolean =>
  left.content === right.content &&
  left.goalMode === right.goalMode &&
  left.attachments.length === right.attachments.length &&
  left.attachments.every(
    (file, index) =>
      draftAttachmentKey(file) === draftAttachmentKey(right.attachments[index]),
  );

/** Whether `left` is exactly the saved record `right`, including when it was saved. */
const isSameDraftRecord = (
  left: ConversationDraft | null,
  right: ConversationDraft | null,
): boolean =>
  left === null || right === null
    ? left === right
    : left.timestamp === right.timestamp &&
      areDraftSnapshotsEqual(getDraftSnapshot(left), getDraftSnapshot(right));

/**
 * Save one composer's whole draft, replacing every field of the chat's record,
 * or remove the record when the snapshot is empty. Returns the stored record.
 */
const saveDraft = (
  store: ConversationDraftStore,
  id: string,
  snapshot: ConversationDraftSnapshot,
): ConversationDraft | null => {
  const idx = store.drafts.findIndex((draft) => draft.id === id);
  if (isEmptyDraftSnapshot(snapshot)) {
    if (idx >= 0) {
      writeDraftStore({
        ...store,
        drafts: store.drafts.filter((draft) => draft.id !== id),
      });
    }
    return null;
  }
  const attachments = normalizeDraftAttachments(snapshot.attachments);
  const entry: ConversationDraft = {
    id,
    content: snapshot.content,
    ...(snapshot.goalMode ? { goalMode: true as const } : {}),
    timestamp: Date.now(),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
  const drafts = [...store.drafts];
  if (idx >= 0) drafts[idx] = entry;
  else drafts.push(entry);
  writeDraftStore({ ...store, drafts });
  return entry;
};

export const writeConversationDraft = (
  id: string,
  snapshot: ConversationDraftSnapshot,
) => saveDraft(readDraftStore(), id, snapshot);

/**
 * Replace or remove a draft only while it is still `expected`, so a late
 * clear or reset cannot erase a draft another tab saved since. Returns the
 * stored record, or undefined when the draft was left alone.
 */
export const replaceDraftIfCurrent = (
  id: string,
  expected: ConversationDraft | null,
  snapshot: ConversationDraftSnapshot,
): ConversationDraft | null | undefined => {
  const store = readDraftStore();
  const current = store.drafts.find((draft) => draft.id === id) ?? null;
  return isSameDraftRecord(current, expected)
    ? saveDraft(store, id, snapshot)
    : undefined;
};

// An accepted send in a sibling tab may remove the record we saw at submit.
// A newer edit takes priority, and logout removes the entire store.
export const restoreRefusedDraft = (
  id: string,
  atSubmit: ConversationDraft | null,
  snapshot: ConversationDraftSnapshot,
  userId: string | undefined,
) => {
  const store = readDraftStore();
  if (!draftStoreMemory?.raw || (store.userId && store.userId !== userId))
    return;
  const current = store.drafts.find((draft) => draft.id === id);
  if (current && !isSameDraftRecord(current, atSubmit)) return;
  return saveDraft(store, id, snapshot);
};

export const removeDraft = (id: string): void => {
  const store = readDraftStore();
  const nextDrafts = store.drafts.filter((d) => d.id !== id);
  writeDraftStore({ ...store, drafts: nextDrafts });
};

/** Drops the drafts of saved tasks and keeps the one for a task not started yet. */
export const removeSavedTaskDrafts = (): void => {
  const store = readDraftStore();
  const drafts = store.drafts.filter(
    ({ id }) => id === "new" || id === NULL_THREAD_DRAFT_ID,
  );
  if (drafts.length !== store.drafts.length) {
    writeDraftStore({ ...store, drafts });
  }
};

export const clearAllDrafts = (): void => {
  if (!isBrowser()) return;
  draftStoreMemory = { raw: null, store: { drafts: [] } };
  try {
    window.localStorage.removeItem(CONVERSATION_DRAFTS_STORAGE_KEY);
  } catch {
    // ignore
  }
};

/**
 * Removes drafts older than 7 days
 * Called on app initialization to prevent localStorage bloat
 */
export const cleanupExpiredDrafts = (): void => {
  if (!isBrowser()) return;

  try {
    const store = readDraftStore();
    const now = Date.now();
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

    // Filter out drafts older than 7 days
    const validDrafts = store.drafts.filter((draft) => {
      const age = now - draft.timestamp;
      return age < SEVEN_DAYS_MS;
    });

    // Only write if we actually removed drafts (avoid unnecessary writes)
    if (validDrafts.length !== store.drafts.length) {
      writeDraftStore({ ...store, drafts: validDrafts });
      console.log(
        `[Draft Cleanup] Removed ${store.drafts.length - validDrafts.length} expired drafts`,
      );
    }
  } catch (error) {
    // Silently fail - cleanup is not critical
    console.warn("[Draft Cleanup] Failed to cleanup expired drafts:", error);
  }
};

export type PersistedComputerCapturedTab = {
  capturedId: string;
  name: string;
};

export type PersistedComputerSubagentTab = {
  key: string;
  subagentId: string;
  parentMessageId: string;
  toolCallId: string;
  resolvedParentMessageId?: string;
};

export type PersistedChatComputerSidebarState = {
  open: true;
  updatedAt: number;
  activeTab: string;
  activityToolCallId?: string;
  activityIndex?: number;
  filesSource?: "chat" | "workspace";
  workspacePath?: string;
  workspaceTree?: boolean;
  workspaceGrid?: boolean;
  capturedTabs?: PersistedComputerCapturedTab[];
  subagentList?: {
    parentMessageId: string;
    toolCallId: string;
  };
  subagentListOwner?: string | null;
  subagentTabs?: PersistedComputerSubagentTab[];
  nestedView?: { kind: "goal" };
};

type ChatComputerSidebarStore = {
  userId?: string;
  entries: Record<string, PersistedChatComputerSidebarState>;
};

const parsePersistedChatComputerSidebarState = (
  value: unknown,
): PersistedChatComputerSidebarState | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.open !== true) return undefined;
  if (typeof record.activeTab !== "string" || record.activeTab.length === 0) {
    return undefined;
  }
  const updatedAt =
    typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : 0;

  const entry: PersistedChatComputerSidebarState = {
    open: true,
    updatedAt,
    activeTab: record.activeTab,
  };

  if (
    typeof record.activityToolCallId === "string" &&
    record.activityToolCallId.length > 0
  ) {
    entry.activityToolCallId = record.activityToolCallId;
  }
  if (
    typeof record.activityIndex === "number" &&
    Number.isInteger(record.activityIndex) &&
    record.activityIndex >= 0
  ) {
    entry.activityIndex = record.activityIndex;
  }
  if (record.filesSource === "chat" || record.filesSource === "workspace") {
    entry.filesSource = record.filesSource;
  }
  if (typeof record.workspacePath === "string") {
    entry.workspacePath = record.workspacePath;
  }
  if (typeof record.workspaceTree === "boolean") {
    entry.workspaceTree = record.workspaceTree;
  }
  if (typeof record.workspaceGrid === "boolean") {
    entry.workspaceGrid = record.workspaceGrid;
  }
  if (Array.isArray(record.capturedTabs)) {
    const capturedTabs: PersistedComputerCapturedTab[] = [];
    for (const item of record.capturedTabs) {
      if (capturedTabs.length >= MAX_PERSISTED_COMPUTER_TABS) break;
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).capturedId === "string" &&
        typeof (item as Record<string, unknown>).name === "string"
      ) {
        const { capturedId, name } = item as PersistedComputerCapturedTab;
        if (capturedId.length > 0) {
          capturedTabs.push({ capturedId, name });
        }
      }
    }
    if (capturedTabs.length > 0) entry.capturedTabs = capturedTabs;
  }
  if (record.subagentList && typeof record.subagentList === "object") {
    const list = record.subagentList as Record<string, unknown>;
    if (
      typeof list.parentMessageId === "string" &&
      list.parentMessageId.length > 0 &&
      typeof list.toolCallId === "string"
    ) {
      entry.subagentList = {
        parentMessageId: list.parentMessageId,
        toolCallId: list.toolCallId,
      };
    }
  }
  if (
    record.subagentListOwner === null ||
    typeof record.subagentListOwner === "string"
  ) {
    entry.subagentListOwner = record.subagentListOwner;
  }
  if (Array.isArray(record.subagentTabs)) {
    const subagentTabs: PersistedComputerSubagentTab[] = [];
    for (const item of record.subagentTabs) {
      if (subagentTabs.length >= MAX_PERSISTED_COMPUTER_TABS) break;
      if (!item || typeof item !== "object") continue;
      const tab = item as Record<string, unknown>;
      if (
        typeof tab.key === "string" &&
        tab.key.length > 0 &&
        typeof tab.subagentId === "string" &&
        tab.subagentId.length > 0 &&
        typeof tab.parentMessageId === "string" &&
        tab.parentMessageId.length > 0 &&
        typeof tab.toolCallId === "string"
      ) {
        subagentTabs.push({
          key: tab.key,
          subagentId: tab.subagentId,
          parentMessageId: tab.parentMessageId,
          toolCallId: tab.toolCallId,
          ...(typeof tab.resolvedParentMessageId === "string" &&
          tab.resolvedParentMessageId.length > 0
            ? { resolvedParentMessageId: tab.resolvedParentMessageId }
            : {}),
        });
      }
    }
    if (subagentTabs.length > 0) entry.subagentTabs = subagentTabs;
  }
  if (
    record.nestedView &&
    typeof record.nestedView === "object" &&
    (record.nestedView as Record<string, unknown>).kind === "goal"
  ) {
    entry.nestedView = { kind: "goal" };
  }

  return entry;
};

const parseChatComputerSidebarStore = (
  raw: string | null,
): ChatComputerSidebarStore => {
  const empty: ChatComputerSidebarStore = {
    entries: Object.create(null) as Record<
      string,
      PersistedChatComputerSidebarState
    >,
  };
  if (!raw) return empty;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return empty;
    const record = parsed as Record<string, unknown>;
    const userId =
      typeof record.userId === "string" && record.userId.length > 0
        ? record.userId
        : undefined;
    const rawEntries = record.entries;
    const entries: Record<string, PersistedChatComputerSidebarState> =
      Object.create(null);
    if (rawEntries && typeof rawEntries === "object") {
      for (const [chatId, rawValue] of Object.entries(
        rawEntries as Record<string, unknown>,
      )) {
        if (!chatId) continue;
        const parsedEntry = parsePersistedChatComputerSidebarState(rawValue);
        if (parsedEntry) {
          entries[chatId] = parsedEntry;
        }
      }
    }
    return { ...(userId ? { userId } : {}), entries };
  } catch {
    return empty;
  }
};

const readChatComputerSidebarStore = (): ChatComputerSidebarStore => {
  if (!isBrowser()) {
    return {
      entries: Object.create(null) as Record<
        string,
        PersistedChatComputerSidebarState
      >,
    };
  }
  try {
    const raw = window.localStorage.getItem(
      CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY,
    );
    if (chatComputerSidebarStoreMemory?.raw === raw) {
      return chatComputerSidebarStoreMemory.store;
    }
    const store = parseChatComputerSidebarStore(raw);
    chatComputerSidebarStoreMemory = { raw, store, dirty: false };
    return store;
  } catch {
    return (
      chatComputerSidebarStoreMemory?.store ?? {
        entries: Object.create(null) as Record<
          string,
          PersistedChatComputerSidebarState
        >,
      }
    );
  }
};

const writeChatComputerSidebarStore = (
  store: ChatComputerSidebarStore,
): void => {
  if (!isBrowser()) return;
  const entryPairs = Object.entries(store.entries);
  if (entryPairs.length > MAX_CHAT_COMPUTER_SIDEBAR_ENTRIES) {
    entryPairs.sort(([, a], [, b]) => b.updatedAt - a.updatedAt);
    const pruned: Record<string, PersistedChatComputerSidebarState> =
      Object.create(null);
    for (const [key, value] of entryPairs.slice(
      0,
      MAX_CHAT_COMPUTER_SIDEBAR_ENTRIES,
    )) {
      pruned[key] = value;
    }
    store = {
      ...(store.userId ? { userId: store.userId } : {}),
      entries: pruned,
    };
  }

  const previousRaw = chatComputerSidebarStoreMemory?.raw ?? null;
  try {
    if (Object.keys(store.entries).length === 0) {
      window.localStorage.removeItem(CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY);
      chatComputerSidebarStoreMemory = { raw: null, store, dirty: false };
      return;
    }
    const raw = JSON.stringify({
      ...(store.userId ? { userId: store.userId } : {}),
      entries: store.entries,
    });
    window.localStorage.setItem(CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY, raw);
    chatComputerSidebarStoreMemory = { raw, store, dirty: false };
  } catch {
    chatComputerSidebarStoreMemory = { raw: previousRaw, store, dirty: true };
  }
};

export const readChatComputerSidebarState = (
  chatId: string,
  userId?: string,
): PersistedChatComputerSidebarState | undefined => {
  if (!isBrowser() || !chatId) return undefined;
  const store = readChatComputerSidebarStore();
  if (userId && store.userId && store.userId !== userId) {
    clearAllChatComputerSidebarStates();
    return undefined;
  }
  return Object.hasOwn(store.entries, chatId)
    ? store.entries[chatId]
    : undefined;
};

export const hasOpenChatComputerSidebarState = (
  chatId: string,
  userId?: string,
): boolean => Boolean(readChatComputerSidebarState(chatId, userId)?.open);

function limitComputerTabs<T>(tabs: T[], isActive: (tab: T) => boolean): T[] {
  if (tabs.length <= MAX_PERSISTED_COMPUTER_TABS) return tabs;
  const recent = tabs.slice(-MAX_PERSISTED_COMPUTER_TABS);
  const active = tabs.find(isActive);
  if (active && !recent.includes(active)) recent[0] = active;
  return recent;
}

const arePersistedComputerSidebarStatesEqual = (
  left: PersistedChatComputerSidebarState,
  right: Omit<PersistedChatComputerSidebarState, "updatedAt">,
): boolean => {
  if (
    left.open !== right.open ||
    left.activeTab !== right.activeTab ||
    left.activityToolCallId !== right.activityToolCallId ||
    left.activityIndex !== right.activityIndex ||
    left.filesSource !== right.filesSource ||
    left.workspacePath !== right.workspacePath ||
    left.workspaceTree !== right.workspaceTree ||
    left.workspaceGrid !== right.workspaceGrid ||
    left.subagentListOwner !== right.subagentListOwner ||
    left.nestedView?.kind !== right.nestedView?.kind
  ) {
    return false;
  }

  if (
    left.subagentList?.parentMessageId !==
      right.subagentList?.parentMessageId ||
    left.subagentList?.toolCallId !== right.subagentList?.toolCallId
  ) {
    return false;
  }

  const leftCaptured = left.capturedTabs;
  const rightCaptured = right.capturedTabs;
  if ((leftCaptured?.length ?? 0) !== (rightCaptured?.length ?? 0)) {
    return false;
  }
  if (leftCaptured && rightCaptured) {
    for (let i = 0; i < leftCaptured.length; i++) {
      if (
        leftCaptured[i].capturedId !== rightCaptured[i].capturedId ||
        leftCaptured[i].name !== rightCaptured[i].name
      ) {
        return false;
      }
    }
  }

  const leftSubagents = left.subagentTabs;
  const rightSubagents = right.subagentTabs;
  if ((leftSubagents?.length ?? 0) !== (rightSubagents?.length ?? 0)) {
    return false;
  }
  if (leftSubagents && rightSubagents) {
    for (let i = 0; i < leftSubagents.length; i++) {
      if (
        leftSubagents[i].key !== rightSubagents[i].key ||
        leftSubagents[i].subagentId !== rightSubagents[i].subagentId ||
        leftSubagents[i].parentMessageId !==
          rightSubagents[i].parentMessageId ||
        leftSubagents[i].toolCallId !== rightSubagents[i].toolCallId ||
        leftSubagents[i].resolvedParentMessageId !==
          rightSubagents[i].resolvedParentMessageId
      ) {
        return false;
      }
    }
  }

  return true;
};

export const writeChatComputerSidebarState = (
  chatId: string,
  state: Omit<PersistedChatComputerSidebarState, "open" | "updatedAt">,
  userId?: string,
): void => {
  if (!isBrowser() || !chatId) return;
  const current = readChatComputerSidebarStore();
  const switchedUser = Boolean(
    userId && current.userId && current.userId !== userId,
  );
  const nextUserId = userId ?? current.userId;
  const nextStateWithoutTimestamp: Omit<
    PersistedChatComputerSidebarState,
    "updatedAt"
  > = {
    ...state,
    ...(state.capturedTabs && {
      capturedTabs: limitComputerTabs(
        state.capturedTabs,
        (tab) => state.activeTab === `captured:${tab.capturedId}`,
      ),
    }),
    ...(state.subagentTabs && {
      subagentTabs: limitComputerTabs(
        state.subagentTabs,
        (tab) => state.activeTab === `subagent:${tab.key}`,
      ),
    }),
    open: true,
  };

  if (
    !chatComputerSidebarStoreMemory?.dirty &&
    !switchedUser &&
    current.userId === nextUserId &&
    Object.hasOwn(current.entries, chatId) &&
    arePersistedComputerSidebarStatesEqual(
      current.entries[chatId],
      nextStateWithoutTimestamp,
    )
  ) {
    return;
  }

  const baseEntries: Record<string, PersistedChatComputerSidebarState> =
    switchedUser
      ? Object.create(null)
      : Object.assign(Object.create(null), current.entries);

  baseEntries[chatId] = {
    ...nextStateWithoutTimestamp,
    updatedAt: Date.now(),
  };

  writeChatComputerSidebarStore({
    ...(nextUserId ? { userId: nextUserId } : {}),
    entries: baseEntries,
  });
};

export const removeChatComputerSidebarState = (
  chatId: string,
  userId?: string,
): void => {
  if (!isBrowser() || !chatId) return;
  const current = readChatComputerSidebarStore();
  if (userId && current.userId && current.userId !== userId) {
    clearAllChatComputerSidebarStates();
    return;
  }
  if (!Object.hasOwn(current.entries, chatId)) return;
  const nextEntries: Record<string, PersistedChatComputerSidebarState> =
    Object.assign(Object.create(null), current.entries);
  delete nextEntries[chatId];
  writeChatComputerSidebarStore({
    ...(current.userId ? { userId: current.userId } : {}),
    entries: nextEntries,
  });
};

export const clearAllChatComputerSidebarStates = (): void => {
  if (!isBrowser()) return;
  chatComputerSidebarStoreMemory = {
    raw: null,
    store: {
      entries: Object.create(null) as Record<
        string,
        PersistedChatComputerSidebarState
      >,
    },
    dirty: false,
  };
  try {
    window.localStorage.removeItem(CHAT_COMPUTER_SIDEBAR_STATE_STORAGE_KEY);
  } catch {
    // ignore
  }
};
