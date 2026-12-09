"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { isAbuseReportingPath } from "@/lib/abuse/privacy";
import { shutdownIntercomSession } from "@/lib/intercom/client";

/**
 * Lightweight cleanup observer that shuts down any previously opened Intercom
 * session if the user navigates to a privacy-suppressed path (e.g. `/abuse`),
 * signs out, or switches accounts. Never imports the Intercom SDK or fetches.
 */
export function IntercomSessionCleanup() {
  const pathname = usePathname();
  const { user, loading } = useAuth();
  const userId = user?.id ?? null;
  const previousUserIdRef = useRef<string | null>(userId);

  useEffect(() => {
    if (isAbuseReportingPath(pathname ?? "")) {
      shutdownIntercomSession();
    }
  }, [pathname]);

  useEffect(() => {
    if (loading) return;
    const previousUserId = previousUserIdRef.current;
    previousUserIdRef.current = userId;
    if (!userId || (previousUserId && previousUserId !== userId)) {
      shutdownIntercomSession();
    }
  }, [loading, userId]);

  return null;
}
