"use client";

import { useEffect } from "react";
import useSWR from "swr";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import {
  captureQueuedAuthenticatedEvent,
  getPermittedAnalyticsUserId,
  subscribeAuthenticatedAnalytics,
} from "@/lib/analytics/client";
import {
  PRO_PLUS_ENTRY_EXPOSED_EVENT,
  isProPlusEntryVariant,
  proPlusEntryProperties,
  type ProPlusEntryVariant,
} from "@/lib/experiments/pro-plus-entry";

async function fetchEntryVariant() {
  const response = await fetch("/api/pricing/entry-plan", {
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Pricing is temporarily unavailable.");
  const { variant }: { variant?: unknown } = await response.json();
  if (variant === null || isProPlusEntryVariant(variant)) return variant;
  throw new Error("Invalid pricing offer.");
}

export function useProPlusEntry(enabled: boolean) {
  const { user, loading, organizationId } = useAuth();
  const key =
    enabled && user && !loading
      ? ["entry-plan", user.id, organizationId ?? null]
      : null;
  const { data, error, isValidating, mutate } = useSWR(key, fetchEntryVariant, {
    revalidateOnFocus: false,
    shouldRetryOnError: false,
  });
  return {
    variant: key ? data : undefined,
    pending:
      enabled &&
      (loading ||
        (key &&
          !error &&
          (data === undefined || (data === null && isValidating)))),
    failed: Boolean(key && error && !data),
    retry: () => void mutate(undefined, { revalidate: true }),
  };
}

export function useProPlusEntryExposure(
  variant: ProPlusEntryVariant | null | undefined,
  surface: "pricing_page" | "pricing_dialog" | "composer",
) {
  const { user } = useAuth();
  const userId = user?.id;
  useEffect(() => {
    if (!variant || !userId) return;
    let sent = false;
    const capture = () => {
      if (sent || getPermittedAnalyticsUserId() !== userId) return;
      sent = captureQueuedAuthenticatedEvent({
        event: PRO_PLUS_ENTRY_EXPOSED_EVENT,
        properties: {
          ...proPlusEntryProperties(variant),
          exposure_surface: surface,
        },
        dedupeKey: `${variant}:${surface}`,
      });
    };
    capture();
    return sent ? undefined : subscribeAuthenticatedAnalytics(capture);
  }, [variant, userId, surface]);
}
