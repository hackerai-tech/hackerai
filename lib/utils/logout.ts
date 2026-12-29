"use client";

import { clearSharedToken } from "@/lib/auth/shared-token";
import {
  clearAllChatComputerSidebarStates,
  clearAllDrafts,
  clearSelectedModelFromStorage,
  clearSidebarTaskLastVisitedAt,
} from "@/lib/utils/client-storage";
import { clearAllCachedComputerWorkspaceFileTabs } from "@/lib/utils/computer-sidebar-tab-cache";
import { clearQuestionAnswers } from "@/lib/utils/question-answer-storage";
import { shutdownIntercomSession } from "@/lib/intercom/client";
import {
  markSigningOut,
  runSignOutHandlers,
} from "@/lib/utils/sign-out-intent";

// One sign-out at a time: a repeated call waits for the first one's
// handlers instead of navigating while they still run.
let pendingSignOut: Promise<void> | null = null;

export const clientLogout = (redirectPath: string = "/logout"): void => {
  if (typeof window === "undefined") return;
  // The navigation below unloads the page; its Desktop run must end as a
  // sign-out, never as a reload that may continue. Handlers announce that
  // while the page can still send, before anything is cleared.
  markSigningOut();
  pendingSignOut ??= runSignOutHandlers();
  void pendingSignOut.finally(() => {
    try {
      shutdownIntercomSession();
      clearAllDrafts();
      clearAllChatComputerSidebarStates();
      clearQuestionAnswers();
      clearAllCachedComputerWorkspaceFileTabs();
      clearSelectedModelFromStorage();
      clearSidebarTaskLastVisitedAt();
      clearSharedToken();
    } catch {
      // ignore
    } finally {
      try {
        window.location.href = redirectPath;
      } catch {
        // ignore
      }
    }
  });
};
