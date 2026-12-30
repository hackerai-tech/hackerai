"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Cpu,
  HardDrive,
  MemoryStick,
  PauseCircle,
  RefreshCw,
  Settings,
  X,
} from "lucide-react";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import {
  useIsVisuallyActive,
  useVisibleSecondTick,
} from "@/lib/utils/visual-activity";
import { openSettingsDialog } from "@/lib/utils/settings-dialog";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import {
  CLOUD_HEALTH_EVENT_VERSION,
  CLOUD_HEALTH_PROCESS_STALE_MS,
  CLOUD_HEALTH_STALE_SAMPLE_MS,
  CLOUD_SANDBOX_HEALTH_FLAG,
  formatBytesBinary,
  formatDurationShort,
  formatRelativeAge,
  hasResourceRecovered,
  type CloudHealthApiResponse,
  type CloudHealthNextStepAction,
  type CloudHealthResource,
  type CloudHealthSnapshot,
  type CloudHealthWarning,
} from "@/lib/sandbox/cloud-health";

const POLL_EXPANDED_RUNNING_MS = 10_000;
const POLL_COLLAPSED_RUNNING_MS = 30_000;
const POLL_IDLE_MS = 60_000;
const RECOVERY_NOTICE_TTL_MS = 20_000;

export type CloudHealthFetchErrorKind =
  "unavailable" | "timeout" | "rate_limited" | "denied";

export type CloudSandboxHealthController = {
  /** True only when user is on a paid Cloud workspace and server flag is enabled. */
  available: boolean;
  expanded: boolean;
  setExpanded: (next: boolean | ((prev: boolean) => boolean)) => void;
  loading: boolean;
  refreshing: boolean;
  snapshot: CloudHealthSnapshot | null;
  error: CloudHealthFetchErrorKind | null;
  retryAfterSeconds: number | null;
  activeWarnings: CloudHealthWarning[];
  dismissedWarningIds: ReadonlySet<string>;
  dismissWarning: (dedupeId: string) => void;
  recoveredNotice: { resource: CloudHealthResource; label: string } | null;
  clearRecoveredNotice: () => void;
  refresh: (bypassCache?: boolean) => void;
  freshnessNowMs: number;
  isMetricsStale: boolean;
  isTempStorageStale: boolean;
};

type TrackedWarningEpisode = {
  resource: CloudHealthResource;
  shownAtMs: number;
  episodeId: string;
  affectedMounts: Set<"/tmp" | "/dev/shm">;
};

function isWarningReadingFresh(
  warning: CloudHealthWarning,
  snapshot: CloudHealthSnapshot,
  nowMs: number,
): boolean {
  if (snapshot.state !== "running") return false;
  const limitMs =
    snapshot.thresholds?.staleSampleMs ?? CLOUD_HEALTH_STALE_SAMPLE_MS;
  if (warning.resource === "temp_storage") {
    if (
      snapshot.tempStorage.status !== "available" ||
      snapshot.tempStorage.observedAtMs === null
    ) {
      return false;
    }
    return nowMs - snapshot.tempStorage.observedAtMs <= limitMs;
  }
  if (snapshot.metrics.stale || snapshot.metrics.sampledAtMs === null) {
    return false;
  }
  return nowMs - snapshot.metrics.sampledAtMs <= limitMs;
}

function resourceDisplayLabel(resource: CloudHealthResource): string {
  switch (resource) {
    case "cpu":
      return "CPU";
    case "memory":
      return "Memory";
    case "disk":
      return "Disk space";
    case "temp_storage":
      return "Temporary storage";
  }
}

function nextStepActionLabel(action: CloudHealthNextStepAction): string {
  return action === "workspace_size" ? "Workspace size" : "Data controls";
}

function triggerNextStepAction(action: CloudHealthNextStepAction): void {
  if (action === "workspace_size") {
    openSettingsDialog("Agents");
  } else {
    openSettingsDialog("Data controls");
  }
}

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Coordinates zero-wake, visibility-gated polling, workspace-switch resets,
 * warning deduplication, recovery detection, and consent-respecting analytics.
 */
export function useCloudSandboxHealth({
  open,
  chatId,
}: {
  open: boolean;
  chatId: string;
}): CloudSandboxHealthController {
  const { sandboxPreference, subscription } = useGlobalStateCoreCompat();
  const isCloudWorkspace =
    (sandboxPreference === "e2b" || sandboxPreference === "cloud") &&
    Boolean(subscription) &&
    subscription !== "free";
  const visuallyActive = useIsVisuallyActive();

  const [flagState, setFlagState] = useState<
    "unknown" | "enabled" | "disabled"
  >("unknown");
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [snapshot, setSnapshot] = useState<CloudHealthSnapshot | null>(null);
  const [error, setError] = useState<CloudHealthFetchErrorKind | null>(null);
  const [retryAfterSeconds, setRetryAfterSeconds] = useState<number | null>(
    null,
  );
  const [dismissedWarningIds, setDismissedWarningIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [recoveredNotice, setRecoveredNotice] = useState<{
    resource: CloudHealthResource;
    label: string;
  } | null>(null);
  const [freshnessNowMs, setFreshnessNowMs] = useState<number>(0);
  const [snapshotReceivedAtMs, setSnapshotReceivedAtMs] = useState<number>(0);

  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const activeWorkspaceKeyRef = useRef<string | null>(null);
  const shownEpisodesRef = useRef<
    Map<CloudHealthResource, TrackedWarningEpisode>
  >(new Map());
  const exposedDaysRef = useRef<Set<string>>(new Set());
  const sessionViewNonceRef = useRef<number>(0);

  // Reset every piece of state when switching away from Cloud workspaces so
  // old readings never leak across environments or affect Local/Desktop views.
  useEffect(() => {
    if (isCloudWorkspace) return;
    abortRef.current?.abort();
    abortRef.current = null;
    inFlightRef.current = false;
    activeWorkspaceKeyRef.current = null;
    shownEpisodesRef.current.clear();
    setFlagState("unknown");
    setExpanded(false);
    setLoading(false);
    setRefreshing(false);
    setSnapshot(null);
    setError(null);
    setRetryAfterSeconds(null);
    setDismissedWarningIds(new Set());
    setRecoveredNotice(null);
  }, [isCloudWorkspace]);

  // Clear ephemeral recovery notice after a calm display window.
  useEffect(() => {
    if (!recoveredNotice) return;
    const timer = setTimeout(
      () => setRecoveredNotice(null),
      RECOVERY_NOTICE_TTL_MS,
    );
    return () => clearTimeout(timer);
  }, [recoveredNotice]);

  // Track unique daily health-view exposure when user explicitly opens the view.
  useEffect(() => {
    if (!expanded || !open || !visuallyActive || flagState !== "enabled") {
      return;
    }
    const workspaceKey = snapshot?.workspaceKey ?? "none";
    const day = utcDayKey(Date.now());
    const key = `${workspaceKey}:${day}:${sessionViewNonceRef.current}`;
    if (exposedDaysRef.current.has(key)) return;
    exposedDaysRef.current.add(key);

    captureQueuedAuthenticatedEvent({
      event: "cloud_sandbox_health_view_exposed",
      properties: {
        flag_key: CLOUD_SANDBOX_HEALTH_FLAG,
        surface: "computer_panel",
        sandbox_state: snapshot?.state ?? "loading",
        has_warning: (snapshot?.warnings.length ?? 0) > 0,
        utc_day: day,
        ...(snapshot?.workspaceKey
          ? { workspace_fingerprint: snapshot.workspaceKey }
          : {}),
        event_version: CLOUD_HEALTH_EVENT_VERSION,
      },
      dedupeKey: `${CLOUD_SANDBOX_HEALTH_FLAG}:view:${workspaceKey}:${day}:${sessionViewNonceRef.current}`,
    });
  }, [
    expanded,
    open,
    visuallyActive,
    flagState,
    snapshot?.workspaceKey,
    snapshot?.state,
    snapshot?.warnings.length,
  ]);

  const fetchHealth = useCallback(
    async (bypassCache = false) => {
      if (!isCloudWorkspace || !open || !visuallyActive) return;
      if (typeof fetch !== "function") return;
      if (inFlightRef.current && !bypassCache) return;

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      inFlightRef.current = true;

      if (snapshot === null) {
        setLoading(true);
      } else {
        setRefreshing(true);
      }

      try {
        const url = bypassCache
          ? "/api/sandbox/health?refresh=1"
          : "/api/sandbox/health";
        const response = await fetch(url, {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });

        if (controller.signal.aborted) return;

        if (response.status === 401 || response.status === 403) {
          setFlagState((prev) => (prev === "enabled" ? "enabled" : "disabled"));
          setError("denied");
          setRetryAfterSeconds(null);
          return;
        }

        if (response.status === 429) {
          const retryHeader = response.headers?.get?.("Retry-After");
          let retrySeconds =
            retryHeader && /^\d+$/.test(retryHeader)
              ? Number(retryHeader)
              : null;
          try {
            const payload = (await response.json()) as {
              retryAfterSeconds?: number;
            };
            if (typeof payload?.retryAfterSeconds === "number") {
              retrySeconds = payload.retryAfterSeconds;
            }
          } catch {
            // Keep header value when JSON body is unavailable.
          }
          setError("rate_limited");
          setRetryAfterSeconds(retrySeconds);
          return;
        }

        if (response.status === 504) {
          setError("timeout");
          setRetryAfterSeconds(null);
          return;
        }

        if (!response.ok) {
          setError("unavailable");
          setRetryAfterSeconds(null);
          return;
        }

        const payload = (await response.json()) as CloudHealthApiResponse;
        if (controller.signal.aborted) return;

        if (!payload || payload.enabled === false) {
          setFlagState("disabled");
          setSnapshot(null);
          setError(null);
          return;
        }

        if ("error" in payload) {
          setFlagState("enabled");
          setError(payload.error);
          setRetryAfterSeconds(payload.retryAfterSeconds ?? null);
          return;
        }

        setFlagState("enabled");
        setError(null);
        setRetryAfterSeconds(null);

        // Workspace switch detection: preserve the last non-null workspace key
        // across null-key intermediate states (`recovering`, `provisioning`) so
        // `A -> recovering(null) -> B` still clears A's dismissals and episodes.
        const previousKey = activeWorkspaceKeyRef.current;
        const nextKey = payload.workspaceKey;
        if (
          previousKey !== null &&
          nextKey !== null &&
          previousKey !== nextKey
        ) {
          shownEpisodesRef.current.clear();
          setDismissedWarningIds(new Set());
          setRecoveredNotice(null);
          sessionViewNonceRef.current += 1;
        }
        if (nextKey !== null) {
          activeWorkspaceKeyRef.current = nextKey;
        }

        // Track warning shown & recovery transitions deduplicated per episode.
        const activeResources = new Set(
          payload.warnings.map((warning) => warning.resource),
        );
        const nowMs = Date.now();
        setSnapshotReceivedAtMs(nowMs);
        setFreshnessNowMs(nowMs);

        for (const warning of payload.warnings) {
          const existing = shownEpisodesRef.current.get(warning.resource);
          if (!existing) {
            const episodeId = `${nextKey ?? "none"}:${warning.resource}:${Math.floor(nowMs / 60_000)}`;
            const affectedMounts = new Set<"/tmp" | "/dev/shm">();
            if (warning.affectedMount) {
              affectedMounts.add(warning.affectedMount);
            }
            shownEpisodesRef.current.set(warning.resource, {
              resource: warning.resource,
              shownAtMs: nowMs,
              episodeId,
              affectedMounts,
            });
            captureQueuedAuthenticatedEvent({
              event: "cloud_sandbox_health_warning_shown",
              properties: {
                flag_key: CLOUD_SANDBOX_HEALTH_FLAG,
                surface: "computer_panel",
                resource: warning.resource,
                severity: warning.severity,
                usage_bucket: warning.usageBucket,
                ...(nextKey ? { workspace_fingerprint: nextKey } : {}),
                event_version: CLOUD_HEALTH_EVENT_VERSION,
              },
              dedupeKey: `${CLOUD_SANDBOX_HEALTH_FLAG}:warn:${episodeId}`,
            });
          } else if (warning.affectedMount) {
            existing.affectedMounts.add(warning.affectedMount);
          }
        }

        for (const [resource, episode] of shownEpisodesRef.current.entries()) {
          if (activeResources.has(resource)) continue;
          const recovered =
            resource === "temp_storage" && episode.affectedMounts.size > 0
              ? Array.from(episode.affectedMounts).every((mount) =>
                  hasResourceRecovered(
                    resource,
                    payload.metrics,
                    payload.tempStorage,
                    mount,
                  ),
                )
              : hasResourceRecovered(
                  resource,
                  payload.metrics,
                  payload.tempStorage,
                );
          if (payload.state === "running" && recovered) {
            const timeToRecoveryMs = Math.max(0, nowMs - episode.shownAtMs);
            shownEpisodesRef.current.delete(resource);
            setRecoveredNotice({
              resource,
              label: `${resourceDisplayLabel(resource)} returned to normal.`,
            });
            setDismissedWarningIds((prev) => {
              const next = new Set(prev);
              for (const id of next) {
                if (id.startsWith(`${resource}:`)) next.delete(id);
              }
              return next;
            });
            captureQueuedAuthenticatedEvent({
              event: "cloud_sandbox_health_warning_recovered",
              properties: {
                flag_key: CLOUD_SANDBOX_HEALTH_FLAG,
                surface: "computer_panel",
                resource,
                time_to_recovery_ms: timeToRecoveryMs,
                ...(nextKey ? { workspace_fingerprint: nextKey } : {}),
                event_version: CLOUD_HEALTH_EVENT_VERSION,
              },
              dedupeKey: `${CLOUD_SANDBOX_HEALTH_FLAG}:recovered:${episode.episodeId}`,
            });
          }
        }

        setSnapshot(payload);
      } catch (cause) {
        if (
          controller.signal.aborted ||
          (cause instanceof DOMException && cause.name === "AbortError")
        ) {
          return;
        }
        // On initial probe failure before the flag was ever enabled, fail
        // quietly so existing Computer panel behavior is undisturbed.
        if (flagState === "enabled") {
          setError("unavailable");
        }
      } finally {
        if (abortRef.current === controller) {
          inFlightRef.current = false;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [isCloudWorkspace, open, visuallyActive, snapshot, flagState],
  );

  const fetchHealthRef = useRef(fetchHealth);
  useEffect(() => {
    fetchHealthRef.current = fetchHealth;
  }, [fetchHealth]);

  // Initial fetch whenever the panel opens, becomes visible, or switches chat.
  // Track `isFlagDisabled` (boolean) rather than `flagState` so resolving the
  // initial snapshot (`unknown -> enabled`) does not trigger a duplicate fetch.
  const isFlagDisabled = flagState === "disabled";
  useEffect(() => {
    if (!isCloudWorkspace || !open || !visuallyActive || isFlagDisabled) {
      abortRef.current?.abort();
      inFlightRef.current = false;
      return;
    }

    void fetchHealthRef.current(false);

    return () => {
      abortRef.current?.abort();
      inFlightRef.current = false;
    };
  }, [isCloudWorkspace, open, visuallyActive, isFlagDisabled, chatId]);

  // Bounded visibility-gated polling interval and reconnect refresh. Stops
  // completely when hidden, closed, disabled, or non-Cloud.
  useEffect(() => {
    if (
      !isCloudWorkspace ||
      !open ||
      !visuallyActive ||
      flagState === "disabled"
    ) {
      return;
    }

    const intervalMs =
      snapshot?.state === "running"
        ? expanded
          ? POLL_EXPANDED_RUNNING_MS
          : POLL_COLLAPSED_RUNNING_MS
        : POLL_IDLE_MS;

    const timer = setInterval(() => {
      void fetchHealthRef.current(false);
    }, intervalMs);

    const handleOnline = () => {
      void fetchHealthRef.current(false);
    };
    window.addEventListener("online", handleOnline);

    return () => {
      clearInterval(timer);
      window.removeEventListener("online", handleOnline);
    };
    // Re-evaluate cadence when state/open/visibility/chat changes.
  }, [
    isCloudWorkspace,
    open,
    visuallyActive,
    flagState,
    expanded,
    snapshot?.state,
    chatId,
  ]);

  const dismissWarning = useCallback((dedupeId: string) => {
    setDismissedWarningIds((prev) => {
      const next = new Set(prev);
      next.add(dedupeId);
      return next;
    });
  }, []);

  const clearRecoveredNotice = useCallback(() => {
    setRecoveredNotice(null);
  }, []);

  // Keep freshness timestamps advancing while visible so retained warnings
  // expire cleanly after 90s even if polling fails or pauses.
  useEffect(() => {
    if (!isCloudWorkspace || !open || !visuallyActive || !snapshot) return;
    setFreshnessNowMs(Date.now());
    const id = setInterval(() => {
      setFreshnessNowMs(Date.now());
    }, 5_000);
    return () => clearInterval(id);
  }, [isCloudWorkspace, open, visuallyActive, snapshot]);

  // Anchor elapsed freshness to local receipt time rather than comparing
  // browser Date.now() directly against server/E2B timestamps, so skewed
  // client clocks never misclassify fresh readings as stale.
  const effectiveFreshnessNowMs = useMemo(() => {
    if (!snapshot) return 0;
    const elapsedSinceReceiptMs =
      snapshotReceivedAtMs > 0 && freshnessNowMs >= snapshotReceivedAtMs
        ? freshnessNowMs - snapshotReceivedAtMs
        : 0;
    return snapshot.observedAtMs + elapsedSinceReceiptMs;
  }, [snapshot, snapshotReceivedAtMs, freshnessNowMs]);

  const activeWarnings = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.warnings.filter(
      (warning) =>
        !dismissedWarningIds.has(warning.dedupeId) &&
        isWarningReadingFresh(warning, snapshot, effectiveFreshnessNowMs),
    );
  }, [snapshot, dismissedWarningIds, effectiveFreshnessNowMs]);

  const staleLimitMs =
    snapshot?.thresholds?.staleSampleMs ?? CLOUD_HEALTH_STALE_SAMPLE_MS;
  const isMetricsStale = Boolean(
    snapshot &&
    (snapshot.metrics.stale ||
      (snapshot.metrics.sampledAtMs !== null &&
        effectiveFreshnessNowMs - snapshot.metrics.sampledAtMs > staleLimitMs)),
  );
  const isTempStorageStale = Boolean(
    snapshot &&
    (snapshot.tempStorage.status === "stale" ||
      (snapshot.tempStorage.status === "available" &&
        snapshot.tempStorage.observedAtMs !== null &&
        effectiveFreshnessNowMs - snapshot.tempStorage.observedAtMs >
          staleLimitMs)),
  );

  const available = isCloudWorkspace && flagState === "enabled";

  return {
    available,
    expanded,
    setExpanded,
    loading,
    refreshing,
    snapshot,
    error,
    retryAfterSeconds,
    activeWarnings,
    dismissedWarningIds,
    dismissWarning,
    recoveredNotice,
    clearRecoveredNotice,
    refresh: (bypassCache = true) => {
      void fetchHealth(bypassCache);
    },
    freshnessNowMs: effectiveFreshnessNowMs,
    isMetricsStale,
    isTempStorageStale,
  };
}

function pillTone(
  snapshot: CloudHealthSnapshot | null,
  error: CloudHealthFetchErrorKind | null,
  activeWarnings: CloudHealthWarning[],
  isMetricsStale: boolean,
): {
  dotClass: string;
  textClass: string;
  label: string;
  ariaStatus: string;
} {
  if (error) {
    return {
      dotClass: "bg-amber-500",
      textClass: "text-amber-600 dark:text-amber-400",
      label: "Health",
      ariaStatus: "Cloud sandbox health unavailable",
    };
  }
  if (!snapshot) {
    return {
      dotClass: "bg-muted-foreground/50",
      textClass: "text-muted-foreground",
      label: "Health",
      ariaStatus: "Loading Cloud sandbox health",
    };
  }
  const topWarning = activeWarnings[0];
  if (topWarning) {
    if (topWarning.severity === "critical") {
      return {
        dotClass: "bg-destructive",
        textClass: "text-destructive",
        label: resourceDisplayLabel(topWarning.resource),
        ariaStatus: `Critical Cloud sandbox warning: ${topWarning.title}`,
      };
    }
    return {
      dotClass: "bg-amber-500",
      textClass: "text-amber-600 dark:text-amber-400",
      label: resourceDisplayLabel(topWarning.resource),
      ariaStatus: `Cloud sandbox warning: ${topWarning.title}`,
    };
  }
  if (snapshot.state === "paused") {
    return {
      dotClass: "bg-muted-foreground/60",
      textClass: "text-muted-foreground",
      label: "Paused",
      ariaStatus: "Cloud sandbox paused",
    };
  }
  if (snapshot.state === "running") {
    if (isMetricsStale) {
      return {
        dotClass: "bg-amber-500/80",
        textClass: "text-muted-foreground",
        label: "Stale",
        ariaStatus: "Cloud sandbox health reading is stale",
      };
    }
    return {
      dotClass: "bg-emerald-500",
      textClass: "text-foreground",
      label: "Health",
      ariaStatus: "Cloud sandbox healthy",
    };
  }
  if (snapshot.state === "recovering" || snapshot.state === "provisioning") {
    return {
      dotClass: "bg-amber-500",
      textClass: "text-muted-foreground",
      label: snapshot.state === "recovering" ? "Recovering" : "Starting",
      ariaStatus: `Cloud sandbox ${snapshot.state}`,
    };
  }
  return {
    dotClass: "bg-muted-foreground/50",
    textClass: "text-muted-foreground",
    label: "Health",
    ariaStatus: "Cloud sandbox health",
  };
}

/**
 * Compact header button in ComputerWorkspace top bar.
 */
export function CloudSandboxHealthTrigger({
  controller,
  panelId,
  compact = false,
}: {
  controller: CloudSandboxHealthController;
  panelId: string;
  compact?: boolean;
}) {
  if (!controller.available) return null;

  const tone = pillTone(
    controller.snapshot,
    controller.error,
    controller.activeWarnings,
    controller.isMetricsStale,
  );

  return (
    <button
      type="button"
      data-testid="cloud-sandbox-health-trigger"
      aria-expanded={controller.expanded}
      aria-controls={panelId}
      aria-label={tone.ariaStatus}
      title={tone.ariaStatus}
      onClick={() => controller.setExpanded((prev) => !prev)}
      className={`mb-1 inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 max-sm:min-w-11 max-sm:justify-center ${controller.expanded ? "bg-muted" : ""} ${tone.textClass}`}
    >
      <span
        className={`h-2 w-2 shrink-0 rounded-full ${tone.dotClass}`}
        aria-hidden
      />
      <Activity size={14} className="shrink-0" aria-hidden />
      {!compact && <span className="max-sm:hidden">{tone.label}</span>}
      {controller.expanded ? (
        <ChevronUp size={12} className="max-sm:hidden" aria-hidden />
      ) : (
        <ChevronDown size={12} className="max-sm:hidden" aria-hidden />
      )}
    </button>
  );
}

function MeterBar({
  pct,
  severity,
}: {
  pct: number | null;
  severity?: "warning" | "critical";
}) {
  const width =
    pct !== null && Number.isFinite(pct)
      ? Math.max(0, Math.min(100, Math.round(pct)))
      : 0;
  const fillClass =
    severity === "critical"
      ? "bg-destructive"
      : severity === "warning"
        ? "bg-amber-500"
        : "bg-emerald-500";
  return (
    <div
      className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted"
      aria-hidden
    >
      <div
        className={`h-full rounded-full transition-[width] duration-200 ${pct === null ? "bg-muted-foreground/20" : fillClass}`}
        style={{ width: `${width}%` }}
      />
    </div>
  );
}

function errorCopy(
  error: CloudHealthFetchErrorKind,
  retryAfterSeconds: number | null,
): string {
  switch (error) {
    case "timeout":
      return "Cloud workspace health timed out. Try refreshing in a moment.";
    case "rate_limited":
      return retryAfterSeconds
        ? `Too many health checks. Try again in ${retryAfterSeconds}s.`
        : "Too many health checks. Try again shortly.";
    case "denied":
      return "Cloud workspace health requires an active paid session.";
    case "unavailable":
      return "Cloud workspace health is currently unavailable.";
  }
}

function workspaceStateLabel(state: CloudHealthSnapshot["state"]): string {
  switch (state) {
    case "running":
      return "Running";
    case "paused":
      return "Paused";
    case "provisioning":
      return "Starting";
    case "recovering":
      return "Recovering";
    case "unprovisioned":
      return "Not started";
    case "unavailable":
      return "Unavailable";
  }
}

/**
 * Compact inline early-warning strip and collapsible read-only health details
 * rendered inside ComputerWorkspace directly below the tab header.
 */
export function CloudSandboxHealthPanel({
  controller,
  panelId,
  open,
}: {
  controller: CloudSandboxHealthController;
  panelId: string;
  open: boolean;
}) {
  const visuallyActive = useIsVisuallyActive();
  const shouldTick =
    controller.available &&
    controller.expanded &&
    open &&
    visuallyActive &&
    controller.snapshot?.state === "running";
  const tickNow = useVisibleSecondTick(shouldTick);

  if (!controller.available) return null;

  const {
    snapshot,
    error,
    retryAfterSeconds,
    activeWarnings,
    recoveredNotice,
  } = controller;
  // Use clock-skew-safe server-anchored elapsed time from the controller.
  const nowMs =
    controller.freshnessNowMs > 0
      ? controller.freshnessNowMs
      : tickNow > 0
        ? tickNow
        : (snapshot?.observedAtMs ?? 0);

  const warningByResource = new Map<CloudHealthResource, CloudHealthWarning>();
  for (const warning of activeWarnings) {
    warningByResource.set(warning.resource, warning);
  }

  const activeSessionMs =
    snapshot?.state === "running" &&
    snapshot.uptime.activeSessionStartedAtMs !== null
      ? Math.max(0, nowMs - snapshot.uptime.activeSessionStartedAtMs)
      : null;

  const workspaceAgeMs =
    snapshot?.uptime.workspaceCreatedAtMs !== null &&
    snapshot?.uptime.workspaceCreatedAtMs !== undefined
      ? Math.max(0, nowMs - snapshot.uptime.workspaceCreatedAtMs)
      : null;

  const sampleAgeMs =
    snapshot?.metrics.sampledAtMs !== null &&
    snapshot?.metrics.sampledAtMs !== undefined
      ? Math.max(0, nowMs - snapshot.metrics.sampledAtMs)
      : (snapshot?.metrics.sampleAgeMs ?? null);

  const staleLimitMs =
    snapshot?.thresholds?.staleSampleMs ?? CLOUD_HEALTH_STALE_SAMPLE_MS;
  const isMetricsStale = Boolean(
    controller.isMetricsStale ||
    snapshot?.metrics.stale ||
    (sampleAgeMs !== null && sampleAgeMs > staleLimitMs),
  );
  const isTempStorageStale = Boolean(
    controller.isTempStorageStale ||
    snapshot?.tempStorage.status === "stale" ||
    (snapshot?.tempStorage.status === "available" &&
      snapshot.tempStorage.observedAtMs !== null &&
      nowMs - snapshot.tempStorage.observedAtMs > staleLimitMs),
  );
  const processAgeMs =
    snapshot?.processes.observedAtMs !== null &&
    snapshot?.processes.observedAtMs !== undefined
      ? Math.max(0, nowMs - snapshot.processes.observedAtMs)
      : null;
  const isProcessesStale = Boolean(
    snapshot?.processes.stale ||
    (snapshot?.state === "running" &&
      processAgeMs !== null &&
      processAgeMs > CLOUD_HEALTH_PROCESS_STALE_MS),
  );
  const hideExpiredRunningMetrics =
    snapshot?.state === "running" && isMetricsStale;

  return (
    <>
      {/* Early resource warning banner (visible even when details are collapsed) */}
      {activeWarnings.length > 0 && (
        <div
          role="alert"
          data-testid="cloud-sandbox-health-warning-banner"
          className="border-b bg-amber-500/10 px-3 py-2 text-xs"
        >
          {activeWarnings.slice(0, 2).map((warning) => (
            <div
              key={warning.dedupeId}
              className="flex flex-wrap items-start justify-between gap-2 py-0.5"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <AlertTriangle
                  size={14}
                  className={`mt-0.5 shrink-0 ${warning.severity === "critical" ? "text-destructive" : "text-amber-600 dark:text-amber-400"}`}
                  aria-hidden
                />
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-foreground">
                    {warning.title}
                    <span className="ml-1.5 font-normal text-muted-foreground">
                      {warning.detail}
                    </span>
                  </p>
                  <p className="mt-0.5 text-muted-foreground">
                    {warning.nextStep}
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {warning.action && (
                  <button
                    type="button"
                    onClick={() => triggerNextStepAction(warning.action!)}
                    className="inline-flex items-center gap-1 rounded border border-border/70 bg-background px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11"
                  >
                    <Settings size={11} aria-hidden />
                    {nextStepActionLabel(warning.action)}
                  </button>
                )}
                {!controller.expanded && (
                  <button
                    type="button"
                    onClick={() => controller.setExpanded(true)}
                    className="rounded px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11"
                  >
                    Details
                  </button>
                )}
                <button
                  type="button"
                  aria-label={`Dismiss ${warning.title} warning`}
                  onClick={() => controller.dismissWarning(warning.dedupeId)}
                  className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 max-sm:min-w-11"
                >
                  <X size={13} aria-hidden />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Calm recovery confirmation once a warned resource drops below threshold */}
      {recoveredNotice && activeWarnings.length === 0 && (
        <div
          role="status"
          data-testid="cloud-sandbox-health-recovered-notice"
          className="flex items-center justify-between gap-2 border-b bg-emerald-500/10 px-3 py-1.5 text-xs text-foreground"
        >
          <span className="flex items-center gap-1.5">
            <CheckCircle2
              size={14}
              className="shrink-0 text-emerald-600 dark:text-emerald-400"
              aria-hidden
            />
            {recoveredNotice.label}
          </span>
          <button
            type="button"
            aria-label="Dismiss recovery notice"
            onClick={controller.clearRecoveredNotice}
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      )}

      {/* Collapsible compact read-only health view */}
      {controller.expanded && (
        <section
          id={panelId}
          aria-label="Cloud sandbox health"
          data-testid="cloud-sandbox-health-panel"
          className="max-h-[45%] overflow-y-auto border-b bg-muted/15 px-3 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">
                Cloud workspace
              </span>
              {snapshot && (
                <span
                  data-testid="cloud-sandbox-health-state"
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    snapshot.state === "running"
                      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                      : snapshot.state === "paused"
                        ? "bg-muted text-muted-foreground"
                        : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                  }`}
                >
                  {snapshot.state === "paused" && (
                    <PauseCircle size={11} aria-hidden />
                  )}
                  {workspaceStateLabel(snapshot.state)}
                </span>
              )}
              {snapshot && (
                <span
                  data-testid="cloud-sandbox-health-freshness"
                  className="text-[11px] text-muted-foreground"
                >
                  {snapshot.state === "paused"
                    ? sampleAgeMs !== null
                      ? `Last reading ${formatRelativeAge(sampleAgeMs)} (paused)`
                      : "Paused; opening health does not wake workspace"
                    : isMetricsStale
                      ? sampleAgeMs !== null
                        ? `Stale reading (${formatRelativeAge(sampleAgeMs)})`
                        : "Reading unavailable"
                      : sampleAgeMs !== null
                        ? `Updated ${formatRelativeAge(sampleAgeMs)}`
                        : "Waiting for samples"}
                </span>
              )}
            </div>
            <button
              type="button"
              aria-label="Refresh sandbox health"
              disabled={controller.refreshing || controller.loading}
              onClick={() => controller.refresh(true)}
              className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11"
            >
              <RefreshCw
                size={12}
                className={controller.refreshing ? "animate-spin" : ""}
                aria-hidden
              />
              Refresh
            </button>
          </div>

          {controller.loading && !snapshot && (
            <p
              role="status"
              data-testid="cloud-sandbox-health-loading"
              className="mt-2 text-muted-foreground"
            >
              Loading Cloud workspace health…
            </p>
          )}

          {error && (
            <p
              role="status"
              data-testid="cloud-sandbox-health-error"
              className="mt-2 rounded border border-border/60 bg-background/70 px-2.5 py-2 text-muted-foreground"
            >
              {errorCopy(error, retryAfterSeconds)}
            </p>
          )}

          {snapshot && (
            <div className="mt-2.5 space-y-2.5">
              {snapshot.state === "paused" && (
                <p className="rounded border border-border/60 bg-background/60 px-2.5 py-1.5 text-muted-foreground">
                  Workspace is paused. Viewing health does not wake it or extend
                  its lease.
                </p>
              )}

              {snapshot.state === "unprovisioned" && (
                <p className="rounded border border-border/60 bg-background/60 px-2.5 py-1.5 text-muted-foreground">
                  No Cloud workspace is active yet. One will start automatically
                  when an Agent task runs.
                </p>
              )}

              {snapshot.state === "recovering" && (
                <p className="rounded border border-border/60 bg-background/60 px-2.5 py-1.5 text-muted-foreground">
                  Workspace recovery is in progress. Resource readings will
                  resume once recovery finishes.
                </p>
              )}

              {/* Resource meters */}
              {(snapshot.state === "running" ||
                snapshot.state === "paused") && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {/* CPU */}
                  <div className="rounded-lg border border-border/60 bg-background/80 p-2">
                    <div className="flex items-center justify-between gap-1 text-muted-foreground">
                      <span className="inline-flex items-center gap-1 font-medium text-foreground">
                        <Cpu size={12} aria-hidden />
                        CPU
                      </span>
                      {snapshot.metrics.cpuCount !== null && (
                        <span className="text-[11px]">
                          {snapshot.metrics.cpuCount} vCPU
                        </span>
                      )}
                    </div>
                    <p
                      data-testid="cloud-health-cpu-value"
                      className="mt-1 font-mono text-sm font-medium text-foreground"
                    >
                      {!hideExpiredRunningMetrics &&
                      typeof snapshot.metrics.cpuUsedPct === "number" &&
                      Number.isFinite(snapshot.metrics.cpuUsedPct)
                        ? `${Math.round(snapshot.metrics.cpuUsedPct)}%`
                        : "Unavailable"}
                    </p>
                    <MeterBar
                      pct={
                        hideExpiredRunningMetrics
                          ? null
                          : snapshot.metrics.cpuUsedPct
                      }
                      severity={warningByResource.get("cpu")?.severity}
                    />
                  </div>

                  {/* Memory */}
                  <div className="rounded-lg border border-border/60 bg-background/80 p-2">
                    <div className="flex items-center justify-between gap-1 text-muted-foreground">
                      <span className="inline-flex items-center gap-1 font-medium text-foreground">
                        <MemoryStick size={12} aria-hidden />
                        Memory
                      </span>
                      {!hideExpiredRunningMetrics &&
                        typeof snapshot.metrics.memoryUsedPct === "number" &&
                        Number.isFinite(snapshot.metrics.memoryUsedPct) && (
                          <span className="text-[11px]">
                            {Math.round(snapshot.metrics.memoryUsedPct)}%
                          </span>
                        )}
                    </div>
                    <p
                      data-testid="cloud-health-memory-value"
                      className="mt-1 font-mono text-sm font-medium text-foreground"
                    >
                      {!hideExpiredRunningMetrics &&
                      typeof snapshot.metrics.memoryUsedBytes === "number" &&
                      Number.isFinite(snapshot.metrics.memoryUsedBytes) &&
                      typeof snapshot.metrics.memoryTotalBytes === "number" &&
                      Number.isFinite(snapshot.metrics.memoryTotalBytes)
                        ? `${formatBytesBinary(snapshot.metrics.memoryUsedBytes)} / ${formatBytesBinary(snapshot.metrics.memoryTotalBytes)}`
                        : "Unavailable"}
                    </p>
                    <MeterBar
                      pct={
                        hideExpiredRunningMetrics
                          ? null
                          : snapshot.metrics.memoryUsedPct
                      }
                      severity={warningByResource.get("memory")?.severity}
                    />
                    {typeof snapshot.metrics.oomKills === "number" &&
                      snapshot.metrics.oomKills > 0 && (
                        <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">
                          {snapshot.metrics.oomKills} OOM{" "}
                          {snapshot.metrics.oomKills === 1 ? "kill" : "kills"}{" "}
                          recorded
                        </p>
                      )}
                  </div>

                  {/* Disk */}
                  <div className="rounded-lg border border-border/60 bg-background/80 p-2">
                    <div className="flex items-center justify-between gap-1 text-muted-foreground">
                      <span className="inline-flex items-center gap-1 font-medium text-foreground">
                        <HardDrive size={12} aria-hidden />
                        Disk
                      </span>
                      {!hideExpiredRunningMetrics &&
                        typeof snapshot.metrics.diskUsedPct === "number" &&
                        Number.isFinite(snapshot.metrics.diskUsedPct) && (
                          <span className="text-[11px]">
                            {Math.round(snapshot.metrics.diskUsedPct)}% used
                          </span>
                        )}
                    </div>
                    <p
                      data-testid="cloud-health-disk-value"
                      className="mt-1 font-mono text-sm font-medium text-foreground"
                    >
                      {!hideExpiredRunningMetrics &&
                      typeof snapshot.metrics.diskAvailableBytes === "number" &&
                      Number.isFinite(snapshot.metrics.diskAvailableBytes)
                        ? `${formatBytesBinary(snapshot.metrics.diskAvailableBytes)} free`
                        : "Unavailable"}
                    </p>
                    <MeterBar
                      pct={
                        hideExpiredRunningMetrics
                          ? null
                          : snapshot.metrics.diskUsedPct
                      }
                      severity={warningByResource.get("disk")?.severity}
                    />
                    {!hideExpiredRunningMetrics &&
                      snapshot.metrics.diskTotalBytes !== null && (
                        <p className="mt-1 text-[11px] text-muted-foreground">
                          of{" "}
                          {formatBytesBinary(snapshot.metrics.diskTotalBytes)}
                        </p>
                      )}
                  </div>
                </div>
              )}

              {/* Temp storage (/tmp, /dev/shm) and Uptime row */}
              {(snapshot.state === "running" ||
                snapshot.state === "paused") && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div
                    data-testid="cloud-health-temp-storage"
                    className="rounded-lg border border-border/60 bg-background/80 p-2"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-medium text-foreground">
                        Temp storage (/tmp, /dev/shm)
                      </span>
                      {isTempStorageStale && (
                        <span className="text-[11px] text-amber-600 dark:text-amber-400">
                          Stale
                        </span>
                      )}
                    </div>
                    {snapshot.tempStorage.status === "unavailable" ||
                    (snapshot.state === "running" && isTempStorageStale) ? (
                      <p className="mt-1 text-muted-foreground">
                        {isTempStorageStale
                          ? "Unavailable (stale reading)"
                          : "Unavailable (not inferred from root disk)"}
                      </p>
                    ) : (
                      <div className="mt-1 space-y-0.5 text-muted-foreground">
                        <p className="flex items-baseline justify-between gap-2">
                          <span className="shrink-0 font-mono text-foreground">
                            /tmp
                          </span>
                          <span className="min-w-0 text-right">
                            {snapshot.tempStorage.tmp.fstype === "disk"
                              ? "on root disk"
                              : snapshot.tempStorage.tmp.fstype === "tmpfs" &&
                                  snapshot.tempStorage.tmp.usedPct !== null
                                ? `${Math.round(snapshot.tempStorage.tmp.usedPct)}% used (${formatBytesBinary(snapshot.tempStorage.tmp.availableBytes)} free)`
                                : "Unavailable"}
                          </span>
                        </p>
                        <p className="flex items-baseline justify-between gap-2">
                          <span className="shrink-0 font-mono text-foreground">
                            /dev/shm
                          </span>
                          <span className="min-w-0 text-right">
                            {snapshot.tempStorage.shm.fstype === "tmpfs" &&
                            snapshot.tempStorage.shm.usedPct !== null
                              ? `${Math.round(snapshot.tempStorage.shm.usedPct)}% used (${formatBytesBinary(snapshot.tempStorage.shm.availableBytes)} free)`
                              : snapshot.tempStorage.shm.fstype === "disk"
                                ? "on root disk"
                                : "Unavailable"}
                          </span>
                        </p>
                      </div>
                    )}
                  </div>

                  <div
                    data-testid="cloud-health-uptime"
                    className="rounded-lg border border-border/60 bg-background/80 p-2"
                  >
                    <div className="flex items-center gap-1 font-medium text-foreground">
                      <Clock size={12} aria-hidden />
                      Uptime
                    </div>
                    <div className="mt-1 space-y-0.5 text-muted-foreground">
                      <p>
                        {snapshot.state === "running"
                          ? activeSessionMs !== null
                            ? `Active session: ${formatDurationShort(activeSessionMs)}`
                            : "Active session: Unavailable"
                          : snapshot.uptime.activeSessionStartedAtMs !== null
                            ? `Paused (last started ${formatRelativeAge(Math.max(0, nowMs - snapshot.uptime.activeSessionStartedAtMs))})`
                            : "Paused"}
                      </p>
                      <p>
                        Workspace age:{" "}
                        {workspaceAgeMs !== null
                          ? formatDurationShort(workspaceAgeMs)
                          : "Unavailable"}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {/* Running processes / Background tasks */}
              <div
                data-testid="cloud-health-processes"
                className="rounded-lg border border-border/60 bg-background/80 p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">
                    {snapshot.processes.label}
                  </span>
                  {isProcessesStale ? (
                    <span className="text-[11px] text-amber-600 dark:text-amber-400">
                      {processAgeMs !== null
                        ? `Stale (${formatRelativeAge(processAgeMs)})`
                        : "Stale"}
                    </span>
                  ) : (
                    snapshot.state === "running" &&
                    processAgeMs !== null && (
                      <span className="text-[11px] text-muted-foreground">
                        Captured {formatRelativeAge(processAgeMs)}
                      </span>
                    )
                  )}
                </div>
                {snapshot.state === "running" && isProcessesStale ? (
                  <p className="mt-1 text-muted-foreground">
                    Process snapshot is outdated. It refreshes while Agent
                    commands run.
                  </p>
                ) : snapshot.processes.items.length === 0 ? (
                  <p className="mt-1 text-muted-foreground">
                    {snapshot.state === "paused"
                      ? "Processes are paused while the workspace is asleep."
                      : snapshot.processes.scope === "unavailable"
                        ? "Process list updates when Agent commands run."
                        : "No active processes."}
                  </p>
                ) : (
                  <ul className="mt-1.5 divide-y divide-border/50">
                    {snapshot.processes.items.map((proc) => (
                      <li
                        key={proc.id}
                        className="flex flex-wrap items-center justify-between gap-2 py-1"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-mono text-foreground">
                            {proc.displayName}
                          </span>
                          {proc.pid !== undefined && (
                            <span className="text-[11px] text-muted-foreground">
                              PID {proc.pid}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
                          {proc.cpuPct !== undefined && (
                            <span className="font-mono">
                              {proc.cpuPct.toFixed(0)}% CPU
                            </span>
                          )}
                          {proc.rssBytes !== undefined && (
                            <span className="font-mono">
                              {formatBytesBinary(proc.rssBytes)}
                            </span>
                          )}
                          <span className="rounded bg-muted px-1.5 py-0.5 capitalize text-foreground">
                            {proc.status}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {!(snapshot.state === "running" && isProcessesStale) &&
                  snapshot.processes.totalCount >
                    snapshot.processes.items.length && (
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      +
                      {snapshot.processes.totalCount -
                        snapshot.processes.items.length}{" "}
                      more
                    </p>
                  )}
              </div>
            </div>
          )}
        </section>
      )}
    </>
  );
}
