"use client";

import { clearSharedToken } from "@/lib/auth/shared-token";
import {
  clearAllDrafts,
  clearSelectedModelFromStorage,
  clearSidebarTaskLastVisitedAt,
} from "@/lib/utils/client-storage";
import { shutdownIntercomSession } from "@/lib/intercom/client";
import { markSigningOut } from "@/lib/utils/sign-out-intent";

export const clientLogout = (redirectPath: string = "/logout"): void => {
  if (typeof window === "undefined") return;
  // The navigation below unloads the page; its Desktop run must end as a
  // sign-out, never as a reload that may continue.
  markSigningOut();
  try {
    shutdownIntercomSession();
    clearAllDrafts();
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
};
