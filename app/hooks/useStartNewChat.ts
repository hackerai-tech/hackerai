"use client";

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { useIsMobile } from "@/hooks/use-mobile";
import { useGlobalStateActions } from "@/app/contexts/GlobalState";
import { NEW_CHAT_OPTIMISTIC_ID } from "@/app/components/chat-route";

export { NEW_CHAT_OPTIMISTIC_ID };

type StartNewChatOptions = {
  projectId?: string;
  useDesktop?: boolean;
};

export function useStartNewChat() {
  const router = useRouter();
  const isMobile = useIsMobile();
  const {
    closeSidebar,
    initializeNewChat,
    setActiveProjectId,
    setChatSidebarOpen,
    setOptimisticChatId,
    setSandboxPreference,
  } = useGlobalStateActions();

  return useCallback(
    ({ projectId, useDesktop = false }: StartNewChatOptions = {}) => {
      closeSidebar({ preserveForChat: true });
      if (isMobile) setChatSidebarOpen(false);

      setOptimisticChatId?.(NEW_CHAT_OPTIMISTIC_ID);
      initializeNewChat();
      setActiveProjectId(projectId ?? null);
      if (useDesktop) setSandboxPreference("desktop");

      router.push(
        projectId ? `/?project=${encodeURIComponent(projectId)}` : "/",
      );
    },
    [
      closeSidebar,
      initializeNewChat,
      isMobile,
      router,
      setActiveProjectId,
      setChatSidebarOpen,
      setOptimisticChatId,
      setSandboxPreference,
    ],
  );
}
