"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import { useIsVisuallyActive } from "@/lib/utils/visual-activity";
import {
  CLOUD_HEALTH_EVENT_VERSION,
  CLOUD_HEALTH_PROCESS_STALE_MS,
  CLOUD_HEALTH_STALE_SAMPLE_MS,
  CLOUD_SANDBOX_HEALTH_FLAG,
  hasResourceRecovered,
  type CloudHealthApiResponse,
  type CloudHealthResource,
  type CloudHealthSnapshot,
  type CloudHealthWarning,
} from "@/lib/sandbox/cloud-health";

const POLL_READING_MS = 10_000;
const POLL_WATCHING_MS = 30_000;
const FRESHNESS_TICK_MS = 5_000;

export type CloudHealthSurface = "chat" | "settings";

export type CloudSandboxHealthController = {
  /** True once the server confirms the feature for this paid Cloud workspace. */
  available: boolean;
  snapshot: CloudHealthSnapshot | null;
  /** The last check failed, so any snapshot is an earlier one. */
  failed: boolean;
  loading: boolean;
  /** Every current problem, most severe first, including dismissed ones. */
  warnings: CloudHealthWarning[];
  /** The one problem to interrupt with, or null. */
  notice: CloudHealthWarning | null;
  dismiss: (warning: CloudHealthWarning) => void;
  detailsOpen: boolean;
  setDetailsOpen: (open: boolean) => void;
  refresh: () => void;
  /** Server-anchored time for ages, safe against a skewed browser clock. */
  nowMs: number;
  metricsStale: boolean;
  processesStale: boolean;
};

type WarningEpisode = {
  /** When the person first saw it; null until it is on screen. */
  shownAtMs: number | null;
  id: string;
  mounts: Set<"/tmp" | "/dev/shm">;
};

const isStale = (
  observedAtMs: number | null,
  nowMs: number,
  limitMs = CLOUD_HEALTH_STALE_SAMPLE_MS,
): boolean => observedAtMs === null || nowMs - observedAtMs > limitMs;

function isCurrent(
  warning: CloudHealthWarning,
  snapshot: CloudHealthSnapshot,
  nowMs: number,
): boolean {
  if (snapshot.state !== "running") return false;
  if (warning.resource === "temp_storage") {
    return (
      snapshot.tempStorage.status === "available" &&
      !isStale(snapshot.tempStorage.observedAtMs, nowMs)
    );
  }
  return (
    !snapshot.metrics.stale && !isStale(snapshot.metrics.sampledAtMs, nowMs)
  );
}

/**
 * Reads Cloud workspace health without waking the workspace. It checks only
 * while someone can use the answer: an Agent task is running, readings are on
 * screen, or a warning still has to clear.
 */
export function useCloudSandboxHealth({
  watching,
  surface,
}: {
  watching: boolean;
  surface: CloudHealthSurface;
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
  const [snapshot, setSnapshot] = useState<CloudHealthSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [receivedAtMs, setReceivedAtMs] = useState(0);
  const [tickMs, setTickMs] = useState(0);

  const requestRef = useRef<AbortController | null>(null);
  const workspaceKeyRef = useRef<string | null>(null);
  const episodesRef = useRef(new Map<CloudHealthResource, WarningEpisode>());
  const viewedRef = useRef(new Set<string>());

  // Anchor elapsed time to local receipt instead of comparing the browser clock
  // with server timestamps, so a skewed clock never ages a fresh reading.
  const nowMs = snapshot
    ? snapshot.observedAtMs + Math.max(0, tickMs - receivedAtMs)
    : 0;

  const warnings = useMemo(
    () =>
      snapshot
        ? snapshot.warnings
            .filter((warning) => isCurrent(warning, snapshot, nowMs))
            .sort(
              (a, b) =>
                Number(b.severity === "critical") -
                Number(a.severity === "critical"),
            )
        : [],
    [snapshot, nowMs],
  );
  const notice =
    warnings.find((warning) => !dismissedIds.has(warning.dedupeId)) ?? null;

  const active =
    isCloudWorkspace &&
    visuallyActive &&
    flagState !== "disabled" &&
    (watching || detailsOpen || warnings.length > 0);

  // Drop everything on leaving Cloud so readings never leak into Local/Desktop.
  useEffect(() => {
    if (isCloudWorkspace) return;
    requestRef.current?.abort();
    requestRef.current = null;
    workspaceKeyRef.current = null;
    episodesRef.current.clear();
    setFlagState("unknown");
    setSnapshot(null);
    setFailed(false);
    setLoading(false);
    setDetailsOpen(false);
    setDismissedIds(new Set());
  }, [isCloudWorkspace]);

  const receive = useCallback(
    (payload: CloudHealthSnapshot) => {
      const now = Date.now();
      // Recovering and starting workspaces report no key. Keep the last real one
      // so A -> recovering -> B still clears A's dismissals.
      const previousKey = workspaceKeyRef.current;
      if (payload.workspaceKey !== null) {
        if (previousKey !== null && previousKey !== payload.workspaceKey) {
          episodesRef.current.clear();
          setDismissedIds(new Set());
        }
        workspaceKeyRef.current = payload.workspaceKey;
      }

      const episodes = episodesRef.current;
      for (const warning of payload.warnings) {
        const episode = episodes.get(warning.resource) ?? {
          shownAtMs: null,
          id: `${payload.workspaceKey ?? "none"}:${warning.resource}:${Math.floor(now / 60_000)}`,
          mounts: new Set<"/tmp" | "/dev/shm">(),
        };
        if (warning.affectedMount) episode.mounts.add(warning.affectedMount);
        episodes.set(warning.resource, episode);
      }

      const current = new Set(payload.warnings.map(({ resource }) => resource));
      for (const [resource, episode] of episodes) {
        if (current.has(resource) || payload.state !== "running") continue;
        const mounts = episode.mounts.size > 0 ? [...episode.mounts] : [null];
        const recovered = mounts.every((mount) =>
          hasResourceRecovered(
            resource,
            payload.metrics,
            payload.tempStorage,
            mount ?? undefined,
          ),
        );
        if (!recovered) continue;
        episodes.delete(resource);
        setDismissedIds(
          (ids) =>
            new Set([...ids].filter((id) => !id.startsWith(`${resource}:`))),
        );
        if (episode.shownAtMs === null) continue;
        captureQueuedAuthenticatedEvent({
          event: "cloud_sandbox_health_warning_recovered",
          properties: {
            flag_key: CLOUD_SANDBOX_HEALTH_FLAG,
            surface,
            resource,
            time_to_recovery_ms: Math.max(0, now - episode.shownAtMs),
            ...(payload.workspaceKey && {
              workspace_fingerprint: payload.workspaceKey,
            }),
            event_version: CLOUD_HEALTH_EVENT_VERSION,
          },
          dedupeKey: `${CLOUD_SANDBOX_HEALTH_FLAG}:recovered:${episode.id}`,
        });
      }

      setReceivedAtMs(now);
      setTickMs(now);
      setSnapshot(payload);
    },
    [surface],
  );

  const load = useCallback(
    async (bypassCache = false) => {
      if (requestRef.current && !bypassCache) return;
      requestRef.current?.abort();
      const request = new AbortController();
      requestRef.current = request;
      setLoading(true);
      try {
        const response = await fetch(
          `/api/sandbox/health${bypassCache ? "?refresh=1" : ""}`,
          { cache: "no-store", signal: request.signal },
        );
        if (request.signal.aborted) return;
        if (response.status === 401 || response.status === 403) {
          setFlagState((state) => (state === "enabled" ? state : "disabled"));
        }
        if (!response.ok) {
          setFailed(true);
          return;
        }
        const payload = (await response.json()) as CloudHealthApiResponse;
        if (request.signal.aborted) return;
        if (!payload || payload.enabled === false) {
          setFlagState("disabled");
          setSnapshot(null);
          return;
        }
        setFlagState("enabled");
        setFailed("error" in payload);
        if (!("error" in payload)) receive(payload);
      } catch {
        if (!request.signal.aborted) setFailed(true);
      } finally {
        if (requestRef.current === request) {
          requestRef.current = null;
          setLoading(false);
        }
      }
    },
    [receive],
  );

  const reading = surface === "settings" || detailsOpen;
  const pollMs =
    reading && snapshot?.state === "running"
      ? POLL_READING_MS
      : POLL_WATCHING_MS;

  useEffect(() => {
    if (!active) return;
    void load();
    return () => {
      requestRef.current?.abort();
      requestRef.current = null;
      setLoading(false);
    };
  }, [active, load]);

  useEffect(() => {
    if (!active) return;
    const check = () => void load();
    const timer = setInterval(check, pollMs);
    window.addEventListener("online", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", check);
    };
  }, [active, load, pollMs]);

  // Age readings between checks so a warning cannot outlive its evidence when
  // checks fail.
  const hasSnapshot = snapshot !== null;
  useEffect(() => {
    if (!active || !hasSnapshot) return;
    setTickMs(Date.now());
    const timer = setInterval(() => setTickMs(Date.now()), FRESHNESS_TICK_MS);
    return () => clearInterval(timer);
  }, [active, hasSnapshot]);

  const workspaceKey = snapshot?.workspaceKey ?? null;
  const available = isCloudWorkspace && flagState === "enabled";

  // Count a view once per workspace and UTC day, when readings are on screen.
  const viewing = available && visuallyActive && reading && hasSnapshot;
  const snapshotState = snapshot?.state;
  const hasWarning = warnings.length > 0;
  useEffect(() => {
    if (!viewing) return;
    const day = new Date().toISOString().slice(0, 10);
    const key = `${workspaceKey ?? "none"}:${day}`;
    if (viewedRef.current.has(key)) return;
    viewedRef.current.add(key);
    captureQueuedAuthenticatedEvent({
      event: "cloud_sandbox_health_view_exposed",
      properties: {
        flag_key: CLOUD_SANDBOX_HEALTH_FLAG,
        surface,
        sandbox_state: snapshotState,
        has_warning: hasWarning,
        utc_day: day,
        ...(workspaceKey && { workspace_fingerprint: workspaceKey }),
        event_version: CLOUD_HEALTH_EVENT_VERSION,
      },
      dedupeKey: `${CLOUD_SANDBOX_HEALTH_FLAG}:view:${surface}:${key}`,
    });
  }, [viewing, workspaceKey, surface, snapshotState, hasWarning]);

  // Settings shows readings, not notices, so only the chat reports one shown.
  useEffect(() => {
    if (surface !== "chat" || !notice || !visuallyActive) return;
    const episode = episodesRef.current.get(notice.resource);
    if (!episode || episode.shownAtMs !== null) return;
    episode.shownAtMs = Date.now();
    captureQueuedAuthenticatedEvent({
      event: "cloud_sandbox_health_warning_shown",
      properties: {
        flag_key: CLOUD_SANDBOX_HEALTH_FLAG,
        surface,
        resource: notice.resource,
        severity: notice.severity,
        usage_bucket: notice.usageBucket,
        ...(workspaceKey && { workspace_fingerprint: workspaceKey }),
        event_version: CLOUD_HEALTH_EVENT_VERSION,
      },
      dedupeKey: `${CLOUD_SANDBOX_HEALTH_FLAG}:warn:${episode.id}`,
    });
  }, [notice, surface, visuallyActive, workspaceKey]);

  const dismiss = useCallback(
    (warning: CloudHealthWarning) =>
      setDismissedIds((ids) => new Set(ids).add(warning.dedupeId)),
    [],
  );
  const refresh = useCallback(() => void load(true), [load]);

  return {
    available,
    snapshot,
    failed,
    loading,
    warnings,
    notice,
    dismiss,
    detailsOpen,
    setDetailsOpen,
    refresh,
    nowMs,
    metricsStale: Boolean(
      snapshot &&
      (snapshot.metrics.stale || isStale(snapshot.metrics.sampledAtMs, nowMs)),
    ),
    processesStale: Boolean(
      snapshot &&
      (snapshot.processes.stale ||
        isStale(
          snapshot.processes.observedAtMs,
          nowMs,
          CLOUD_HEALTH_PROCESS_STALE_MS,
        )),
    ),
  };
}
