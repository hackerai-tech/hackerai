"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import { Folder } from "lucide-react";
import { useConvex, useConvexAuth } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "@/convex/_generated/api";
import { useGlobalState } from "../contexts/GlobalState";
import { SAVED_CHAT_FILES_PAGE_SIZE } from "../hooks/useSavedChatFiles";
import { trackWorkspaceFiles } from "@/lib/analytics/workspace-files";
import {
  collectChatFiles,
  type FileMessage,
} from "@/lib/workspace-preview/chat-files";
import { canBrowseSelectedLocalWorkspace } from "@/lib/sandbox/environment";

const NO_MESSAGES: FileMessage[] = [];

export function useWorkspaceFilesEnabled(chatId?: string): boolean {
  const { data } = useSWR(
    chatId ? `/api/workspace-files?chatId=${encodeURIComponent(chatId)}` : null,
    async (url: string) => {
      const response = await fetch(url);
      if (response.status >= 500 || response.status === 429) {
        throw new Error("Computer availability temporarily unavailable");
      }
      return response.ok ? response.json() : { enabled: false };
    },
    {
      revalidateOnFocus: false,
      errorRetryCount: 2,
      errorRetryInterval: 2_000,
    },
  );
  return data?.enabled === true;
}

/** Check older saved downloads without requiring the user to scroll back. */
function useHasSavedFiles(chatId: string | undefined): boolean {
  const convex = useConvex();
  const { isAuthenticated } = useConvexAuth();
  const [chatWithSavedFiles, setChatWithSavedFiles] = useState<string>();

  useEffect(() => {
    if (!chatId || !isAuthenticated) return;
    let canceled = false;
    async function check(id: string) {
      let cursor: string | null = null;
      while (!canceled) {
        const result: FunctionReturnType<
          typeof api.messages.getSavedFilesByChatId
        > = await convex.query(api.messages.getSavedFilesByChatId, {
          chatId: id,
          paginationOpts: { cursor, numItems: SAVED_CHAT_FILES_PAGE_SIZE },
        });
        if (canceled) return;
        if (result.page.some((entry) => entry.fileDetails.length > 0)) {
          setChatWithSavedFiles(id);
          return;
        }
        if (result.isDone) break;
        cursor = result.continueCursor;
      }
      if (!canceled) setChatWithSavedFiles(undefined);
    }
    // This optional shortcut must not interrupt the conversation.
    void check(chatId).catch(() => {
      if (!canceled) setChatWithSavedFiles(undefined);
    });
    return () => {
      canceled = true;
    };
  }, [chatId, convex, isAuthenticated]);

  return !!chatId && isAuthenticated && chatWithSavedFiles === chatId;
}

/**
 * Header entry to the Computer panel. Always opens Files / This chat rather
 * than toggling; Activity and opened file tabs stay inside the panel.
 */
export function WorkspaceFilesShortcut({
  chatId,
  messages = NO_MESSAGES,
  hasOlderMessages = false,
}: {
  chatId?: string;
  messages?: readonly FileMessage[];
  hasOlderMessages?: boolean;
}) {
  const {
    sidebarOpen,
    openSidebar,
    subscription,
    chatModeAccessResolved,
    sandboxPreference,
    localConnections,
  } = useGlobalState();
  const enabled = useWorkspaceFilesEnabled(chatId);
  const free = subscription === "free";
  const checkFree = enabled && free;
  const localReadable =
    checkFree &&
    canBrowseSelectedLocalWorkspace(localConnections, sandboxPreference);
  const loadedFiles = useMemo(
    () => checkFree && !localReadable && collectChatFiles(messages).length > 0,
    [checkFree, localReadable, messages],
  );
  const checkOlderFiles =
    checkFree &&
    chatModeAccessResolved &&
    hasOlderMessages &&
    !localReadable &&
    !loadedFiles;
  const savedFiles = useHasSavedFiles(checkOlderFiles ? chatId : undefined);
  const shown =
    enabled &&
    !!chatId &&
    (!free || localReadable || loadedFiles || savedFiles);

  // Refs survive effect replay, so each chat reports once per mounted header.
  const exposedChats = useRef(new Set<string>());
  useEffect(() => {
    if (
      shown &&
      !exposedChats.current.has(chatId) &&
      trackWorkspaceFiles("workspace_files_header_exposed", {})
    ) {
      exposedChats.current.add(chatId);
    }
  }, [shown, chatId]);

  if (!shown || !chatId) return null;
  return (
    <button
      type="button"
      aria-label="Open files"
      data-testid="files-shortcut-button"
      onClick={() => {
        trackWorkspaceFiles("workspace_files_header_clicked", {});
        openSidebar({
          kind: "workspace-files",
          chatId,
          toolCallId: `workspace-files:${chatId}`,
        });
      }}
      className={`inline-flex h-[34px] shrink-0 items-center justify-center gap-1.5 rounded-full px-3 text-sm font-medium transition-colors hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background max-md:-my-1.5 max-md:h-11 max-md:w-11 max-md:px-0 ${sidebarOpen ? "bg-muted" : ""}`}
    >
      <Folder
        className="h-4 w-4 -ms-0.5 max-md:ms-0 max-md:size-5"
        aria-hidden
      />
      <span className="max-md:hidden">Files</span>
    </button>
  );
}
