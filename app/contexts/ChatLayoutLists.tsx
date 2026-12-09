"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { ChatListData, ProjectListData } from "@/app/components/Sidebar";

const SharedChatListContext = createContext<ChatListData | undefined>(
  undefined,
);
const SharedProjectListContext = createContext<ProjectListData | undefined>(
  undefined,
);

/**
 * Shares the layout-owned paginated chat and project subscriptions with
 * descendant surfaces (search dialog, findings page, standalone sidebar)
 * through separate contexts so updates to one list do not rerender consumers
 * of the other.
 */
export function ChatLayoutListsProvider({
  chatListData,
  projectListData,
  children,
}: {
  chatListData?: ChatListData;
  projectListData?: ProjectListData;
  children: ReactNode;
}) {
  return (
    <SharedChatListContext.Provider value={chatListData}>
      <SharedProjectListContext.Provider value={projectListData}>
        {children}
      </SharedProjectListContext.Provider>
    </SharedChatListContext.Provider>
  );
}

export const useSharedChatList = () => useContext(SharedChatListContext);
export const useSharedProjectList = () => useContext(SharedProjectListContext);
