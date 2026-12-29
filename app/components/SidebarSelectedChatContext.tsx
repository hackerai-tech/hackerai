"use client";

import React, { createContext, useContext, useEffect } from "react";
import { usePathname } from "next/navigation";
import {
  useGlobalStateActions,
  useOptimisticChatId,
} from "../contexts/GlobalState";
import {
  getRouteChatIdFromPathname,
  NEW_CHAT_OPTIMISTIC_ID,
} from "./chat-route";

const SidebarSelectedChatContext = createContext<string | null | undefined>(
  undefined,
);

const hasOptimisticChatHook = typeof useOptimisticChatId === "function";

function SidebarSelectedChatProviderInner({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const optimisticChatId = useOptimisticChatId();
  const { setOptimisticChatId } = useGlobalStateActions();
  const routeChatId = getRouteChatIdFromPathname(pathname);
  const selectedChatId = optimisticChatId ?? routeChatId;

  useEffect(() => {
    if (
      optimisticChatId &&
      (optimisticChatId === routeChatId ||
        (optimisticChatId === NEW_CHAT_OPTIMISTIC_ID && routeChatId === null))
    ) {
      setOptimisticChatId(null);
    }
  }, [optimisticChatId, routeChatId, setOptimisticChatId]);

  return (
    <SidebarSelectedChatContext.Provider value={selectedChatId}>
      {children}
    </SidebarSelectedChatContext.Provider>
  );
}

/**
 * Resolves the active sidebar chat ID once for the entire sidebar so individual
 * ChatItem rows do not subscribe to pathname/optimistic-chat changes.
 */
export function SidebarSelectedChatProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  if (!hasOptimisticChatHook) {
    return <>{children}</>;
  }
  return (
    <SidebarSelectedChatProviderInner>
      {children}
    </SidebarSelectedChatProviderInner>
  );
}

/**
 * Returns the active chat ID (`string | null`) when inside SidebarSelectedChatProvider,
 * or `undefined` when rendered standalone so ChatItem falls back to its own route hooks.
 */
export function useOptionalSidebarSelectedChatId(): string | null | undefined {
  return useContext(SidebarSelectedChatContext);
}
