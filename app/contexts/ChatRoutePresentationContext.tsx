"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ChatMessage, ChatMode, SelectedModel } from "@/types";
import type { RegionalSubscriptionAssignment } from "@/lib/experiments/regional-subscription-first";

export interface ChatHeaderPreview {
  id: string;
  title?: string;
  branchedFromChatId?: string;
  branchedFromTitle?: string;
  shareId?: string;
  chatMode?: ChatMode;
  selectedModel?: SelectedModel;
  sandboxType?: string;
}

export interface ChatMessageSnapshot {
  messages: ChatMessage[];
  hasOlderMessages: boolean;
}

export interface RegionalSubscriptionCacheEntry {
  userId: string;
  assignment: RegionalSubscriptionAssignment | null;
  fetchedAt: number;
}

const MAX_CACHED_PREVIEWS = 32;
const MAX_CACHED_MESSAGE_SNAPSHOTS = 8;
const MAX_CACHED_PROJECT_THREAD_LISTS = 24;

interface ChatRoutePresentationContextValue {
  hasResolvedInitialPresentation: boolean;
  markInitialPresentationResolved: () => void;
  getChatPreview: (chatId: string) => ChatHeaderPreview | undefined;
  setChatPreview: (preview: ChatHeaderPreview) => void;
  syncSidebarChatPreviews: (previews: readonly ChatHeaderPreview[]) => void;
  getChatMessagesSnapshot: (chatId: string) => ChatMessageSnapshot | undefined;
  setChatMessagesSnapshot: (
    chatId: string,
    snapshot: ChatMessageSnapshot,
  ) => void;
  getProjectThreadsSnapshot: <T>(projectId: string) => readonly T[] | undefined;
  setProjectThreadsSnapshot: (
    projectId: string,
    threads: readonly unknown[],
  ) => void;
  evictChatCache: (chatId: string) => void;
  resetForUser: (userId: string | null | undefined) => void;
  getRegionalSubscriptionCache: (
    userId: string,
  ) => RegionalSubscriptionCacheEntry | undefined;
  setRegionalSubscriptionCache: (entry: RegionalSubscriptionCacheEntry) => void;
}

const ChatRoutePresentationContext =
  createContext<ChatRoutePresentationContextValue | null>(null);

function setBoundedEntry<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  max: number,
) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > max) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function ChatRoutePresentationProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [hasResolvedInitialPresentation, setHasResolvedInitialPresentation] =
    useState(false);
  const ownerUserIdRef = useRef<string | null | undefined>(undefined);
  const chatPreviewsRef = useRef<Map<string, ChatHeaderPreview>>(new Map());
  const sidebarChatPreviewsRef = useRef<Map<string, ChatHeaderPreview>>(
    new Map(),
  );
  const messageSnapshotsRef = useRef<Map<string, ChatMessageSnapshot>>(
    new Map(),
  );
  const projectThreadsSnapshotsRef = useRef<Map<string, readonly unknown[]>>(
    new Map(),
  );
  const regionalSubscriptionCacheRef =
    useRef<RegionalSubscriptionCacheEntry | null>(null);

  const markInitialPresentationResolved = useCallback(() => {
    setHasResolvedInitialPresentation(true);
  }, []);

  const resetForUser = useCallback((userId: string | null | undefined) => {
    const normalized = userId ?? null;
    if (ownerUserIdRef.current === undefined) {
      ownerUserIdRef.current = normalized;
      return;
    }
    if (ownerUserIdRef.current === normalized) return;
    ownerUserIdRef.current = normalized;
    chatPreviewsRef.current.clear();
    sidebarChatPreviewsRef.current.clear();
    messageSnapshotsRef.current.clear();
    projectThreadsSnapshotsRef.current.clear();
    regionalSubscriptionCacheRef.current = null;
  }, []);

  const getChatPreview = useCallback((chatId: string) => {
    const visited = chatPreviewsRef.current.get(chatId);
    const fromSidebar = sidebarChatPreviewsRef.current.get(chatId);
    if (!visited) return fromSidebar;
    if (!fromSidebar) return visited;
    return {
      ...visited,
      ...(fromSidebar.title !== undefined ? { title: fromSidebar.title } : {}),
      ...(fromSidebar.branchedFromChatId !== undefined
        ? { branchedFromChatId: fromSidebar.branchedFromChatId }
        : {}),
      ...(fromSidebar.branchedFromTitle !== undefined
        ? { branchedFromTitle: fromSidebar.branchedFromTitle }
        : {}),
      ...(fromSidebar.shareId !== undefined
        ? { shareId: fromSidebar.shareId }
        : {}),
    };
  }, []);

  const syncSidebarChatPreviews = useCallback(
    (previews: readonly ChatHeaderPreview[]) => {
      const next = new Map<string, ChatHeaderPreview>();
      for (const preview of previews) {
        next.set(preview.id, preview);
      }
      sidebarChatPreviewsRef.current = next;
    },
    [],
  );

  const setChatPreview = useCallback((preview: ChatHeaderPreview) => {
    const existing = chatPreviewsRef.current.get(preview.id);
    const merged: ChatHeaderPreview = {
      ...existing,
      id: preview.id,
      ...(preview.title !== undefined ? { title: preview.title } : {}),
      ...(preview.branchedFromChatId !== undefined
        ? { branchedFromChatId: preview.branchedFromChatId }
        : {}),
      ...(preview.branchedFromTitle !== undefined
        ? { branchedFromTitle: preview.branchedFromTitle }
        : {}),
      ...(preview.shareId !== undefined ? { shareId: preview.shareId } : {}),
      ...(preview.chatMode !== undefined ? { chatMode: preview.chatMode } : {}),
      ...(preview.selectedModel !== undefined
        ? { selectedModel: preview.selectedModel }
        : {}),
      ...(preview.sandboxType !== undefined
        ? { sandboxType: preview.sandboxType }
        : {}),
    };
    setBoundedEntry(
      chatPreviewsRef.current,
      preview.id,
      merged,
      MAX_CACHED_PREVIEWS,
    );
  }, []);

  const getChatMessagesSnapshot = useCallback((chatId: string) => {
    return messageSnapshotsRef.current.get(chatId);
  }, []);

  const setChatMessagesSnapshot = useCallback(
    (chatId: string, snapshot: ChatMessageSnapshot) => {
      setBoundedEntry(
        messageSnapshotsRef.current,
        chatId,
        snapshot,
        MAX_CACHED_MESSAGE_SNAPSHOTS,
      );
    },
    [],
  );

  const getProjectThreadsSnapshot = useCallback(
    <T,>(projectId: string): readonly T[] | undefined => {
      return projectThreadsSnapshotsRef.current.get(projectId) as
        readonly T[] | undefined;
    },
    [],
  );

  const setProjectThreadsSnapshot = useCallback(
    (projectId: string, threads: readonly unknown[]) => {
      setBoundedEntry(
        projectThreadsSnapshotsRef.current,
        projectId,
        threads,
        MAX_CACHED_PROJECT_THREAD_LISTS,
      );
    },
    [],
  );

  const evictChatCache = useCallback((chatId: string) => {
    chatPreviewsRef.current.delete(chatId);
    sidebarChatPreviewsRef.current.delete(chatId);
    messageSnapshotsRef.current.delete(chatId);
    for (const [
      projectId,
      threads,
    ] of projectThreadsSnapshotsRef.current.entries()) {
      const shouldInvalidate = threads.some(
        (thread) =>
          typeof thread !== "object" ||
          thread === null ||
          typeof (thread as { id?: unknown }).id !== "string" ||
          (thread as { id: string }).id === chatId,
      );
      if (shouldInvalidate) {
        projectThreadsSnapshotsRef.current.delete(projectId);
      }
    }
  }, []);

  const getRegionalSubscriptionCache = useCallback((userId: string) => {
    const entry = regionalSubscriptionCacheRef.current;
    return entry && entry.userId === userId ? entry : undefined;
  }, []);

  const setRegionalSubscriptionCache = useCallback(
    (entry: RegionalSubscriptionCacheEntry) => {
      regionalSubscriptionCacheRef.current = entry;
    },
    [],
  );

  const value = useMemo(
    () => ({
      hasResolvedInitialPresentation,
      markInitialPresentationResolved,
      getChatPreview,
      setChatPreview,
      syncSidebarChatPreviews,
      getChatMessagesSnapshot,
      setChatMessagesSnapshot,
      getProjectThreadsSnapshot,
      setProjectThreadsSnapshot,
      evictChatCache,
      resetForUser,
      getRegionalSubscriptionCache,
      setRegionalSubscriptionCache,
    }),
    [
      hasResolvedInitialPresentation,
      markInitialPresentationResolved,
      getChatPreview,
      setChatPreview,
      syncSidebarChatPreviews,
      getChatMessagesSnapshot,
      setChatMessagesSnapshot,
      getProjectThreadsSnapshot,
      setProjectThreadsSnapshot,
      evictChatCache,
      resetForUser,
      getRegionalSubscriptionCache,
      setRegionalSubscriptionCache,
    ],
  );

  return (
    <ChatRoutePresentationContext.Provider value={value}>
      {children}
    </ChatRoutePresentationContext.Provider>
  );
}

export function useOptionalChatRoutePresentation() {
  return useContext(ChatRoutePresentationContext);
}

export function useChatRoutePresentation() {
  const context = useContext(ChatRoutePresentationContext);
  if (!context) {
    throw new Error(
      "useChatRoutePresentation must be used within a ChatRoutePresentationProvider",
    );
  }
  return context;
}
