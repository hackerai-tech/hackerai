"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Archive,
  CheckCircle2,
  Clock,
  Copy,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import { CloudWorkspaceRegionChoice } from "./CloudWorkspaceRegionChoice";
import {
  CLOUD_BACKUP_EVENT_VERSION,
  CLOUD_WORKSPACE_BACKUPS_FLAG,
  RESTORE_CLAIM_STALE_MS,
  toBackupAgeBucket,
  type CloudBackupViewResponse,
  type PublicRestoredCopy,
  type PublicWorkspaceBackup,
} from "@/lib/cloud-backups/types";

type LoadedBackupView = Extract<CloudBackupViewResponse, { enabled: true }>;

function regionLabel(region: string): string {
  return region === "eu-central-1" ? "Europe" : "US";
}

function formatDateTime(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ms));
}

function formatShortDate(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
  }).format(new Date(ms));
}

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Automatic Cloud workspace backups and separate-copy restore UI (HAC-363).
 *
 * - Explains what is captured and retention before enabling automatic backups.
 * - Shows last successful backup and lets the owner choose a timestamp to
 *   restore as a separate new workspace with explicit confirmation.
 * - Leaves the original workspace untouched and selectable, including on
 *   restore failure, and provides an explicit switcher between workspaces.
 */
export function CloudWorkspaceBackupsSection({
  surface = "agents_settings",
}: {
  surface?: "agents_settings" | "recovery_panel";
}) {
  const titleId = useId();
  const disclosureId = useId();
  const [view, setView] = useState<LoadedBackupView | null>(null);
  const [hidden, setHidden] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [savingPreference, setSavingPreference] = useState(false);
  const [showEnableDialog, setShowEnableDialog] = useState(false);
  const [restoreTarget, setRestoreTarget] =
    useState<PublicWorkspaceBackup | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<
    PublicWorkspaceBackup | PublicRestoredCopy | "all" | null
  >(null);
  const [deleting, setDeleting] = useState(false);
  const [showWorkspaceSwitcher, setShowWorkspaceSwitcher] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Restored copies the current notice asks the user to choose from.
  const [deletableCopies, setDeletableCopies] = useState<PublicRestoredCopy[]>(
    [],
  );
  const showNotice = (
    message: string | null,
    copies: PublicRestoredCopy[] = [],
  ) => {
    setNotice(message);
    setDeletableCopies(copies);
  };

  const exposedKeyRef = useRef<string | null>(null);

  const loadView = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const response = await fetch("/api/sandbox/backups", {
          method: "GET",
          cache: "no-store",
          signal,
        });
        if (signal?.aborted) return;
        if (response.status === 401 || response.status === 403) {
          setHidden(true);
          return;
        }
        if (!response.ok) {
          throw new Error("Could not load backup status.");
        }
        const payload = (await response.json()) as CloudBackupViewResponse;
        if (signal?.aborted) return;
        if (!payload || payload.enabled === false) {
          setHidden(true);
          setView(null);
          return;
        }
        setHidden(false);
        setView(payload);
        setError(null);
      } catch (cause) {
        if (
          signal?.aborted ||
          (cause instanceof DOMException && cause.name === "AbortError")
        ) {
          return;
        }
        // On recovery panel surface, fail silently if backups are unavailable so
        // HAC-204 recovery remains completely unaffected.
        if (surface === "recovery_panel") {
          setHidden(true);
        } else {
          setError("Could not load Cloud workspace backups. Try refreshing.");
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [surface],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadView(controller.signal);
    return () => controller.abort();
  }, [loadView]);

  // Track actual visibility of the restore option once per day per surface.
  useEffect(() => {
    if (!view || view.backups.length === 0) return;
    const day = utcDayKey(Date.now());
    const key = `${surface}:${day}:${view.backups.length}`;
    if (exposedKeyRef.current === key) return;
    exposedKeyRef.current = key;
    captureQueuedAuthenticatedEvent({
      event: "cloud_workspace_backup_restore_exposed",
      properties: {
        flag_key: CLOUD_WORKSPACE_BACKUPS_FLAG,
        surface,
        verified_backup_count: view.backups.length,
        latest_backup_age_bucket: toBackupAgeBucket(
          view.lastSuccessfulBackupAtMs,
        ),
        current_workspace_unavailable: view.currentWorkspaceUnavailable,
        event_version: CLOUD_BACKUP_EVENT_VERSION,
      },
      dedupeKey: `${CLOUD_WORKSPACE_BACKUPS_FLAG}:restore_exposed:${surface}:${day}`,
    });
  }, [view, surface]);

  const updatePreference = async (
    nextEnabled: boolean,
    disclosureAccepted = false,
  ) => {
    if (savingPreference) return;
    setSavingPreference(true);
    showNotice(null);
    try {
      const response = await fetch("/api/sandbox/backups", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: nextEnabled,
          ...(nextEnabled ? { disclosureAccepted } : {}),
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!response.ok) {
        throw new Error(payload.error || "Could not update backup settings.");
      }
      setShowEnableDialog(false);
      toast.success(
        nextEnabled
          ? "Automatic Cloud workspace backups enabled."
          : "Automatic backups paused. Existing backups stay available until they expire.",
      );
      await loadView();
    } catch (cause) {
      toast.error(
        cause instanceof Error
          ? cause.message
          : "Could not update backup settings.",
      );
    } finally {
      setSavingPreference(false);
    }
  };

  const confirmRestore = async () => {
    if (!restoreTarget || restoring) return;
    setRestoring(true);
    showNotice(null);
    let copies: PublicRestoredCopy[] | undefined;
    try {
      const token = globalThis.crypto?.randomUUID?.();
      const response = await fetch("/api/sandbox/backups/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          backupId: restoreTarget.backupId,
          confirmed: true,
          ...(token ? { token } : {}),
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        copies?: PublicRestoredCopy[];
      };
      if (!response.ok) {
        copies = payload.copies;
        throw new Error(
          payload.error ||
            "Could not restore this backup. Your current workspace is untouched.",
        );
      }
      setRestoreTarget(null);
      showNotice(
        "Restored copy created and verified. Your original workspace is untouched until you choose to switch.",
      );
      toast.success("Restored copy ready.");
      await loadView();
    } catch (cause) {
      const message =
        cause instanceof Error
          ? cause.message
          : "Could not restore this backup. Your current workspace is untouched.";
      setRestoreTarget(null);
      showNotice(message, copies);
      toast.error(message);
      await loadView();
    } finally {
      setRestoring(false);
    }
  };

  const handleSwitchToRestored = async (token: string) => {
    if (switching) return;
    setSwitching(true);
    showNotice(null);
    try {
      const response = await fetch("/api/sandbox/backups/switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!response.ok) {
        throw new Error(
          payload.error ||
            "Could not switch workspaces right now. Your current workspace is unchanged.",
        );
      }
      window.dispatchEvent(
        new CustomEvent("hackerai:cloud-workspace-selected"),
      );
      showNotice(
        "Switched to the restored workspace. Your previous workspace remains untouched and selectable.",
      );
      toast.success("Switched to restored workspace.");
      await loadView();
    } catch (cause) {
      const message =
        cause instanceof Error
          ? cause.message
          : "Could not switch workspaces right now.";
      showNotice(message);
      toast.error(message);
    } finally {
      setSwitching(false);
    }
  };

  const copyToDelete =
    deleteTarget && deleteTarget !== "all" && "shortId" in deleteTarget
      ? deleteTarget
      : null;

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    // A copy that could not be deleted keeps its choices on screen.
    let copies: PublicRestoredCopy[] | undefined = copyToDelete
      ? deletableCopies
      : undefined;
    showNotice(null);
    try {
      const query =
        deleteTarget === "all"
          ? "all=1"
          : "backupId" in deleteTarget
            ? `backupId=${encodeURIComponent(deleteTarget.backupId)}`
            : `copyId=${encodeURIComponent(deleteTarget.id)}`;
      const response = await fetch(`/api/sandbox/backups?${query}`, {
        method: "DELETE",
      });
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        copies?: PublicRestoredCopy[];
      };
      if (!response.ok) {
        copies = payload.copies ?? copies;
        throw new Error(payload.error || "Could not delete backup.");
      }
      setDeleteTarget(null);
      toast.success(
        deleteTarget === "all"
          ? "All automatic workspace backups deleted."
          : copyToDelete
            ? "Restored copy deleted."
            : "Workspace backup deleted.",
      );
      await loadView();
    } catch (cause) {
      const message =
        cause instanceof Error ? cause.message : "Could not delete backup.";
      setDeleteTarget(null);
      showNotice(message, copies);
      toast.error(message);
      await loadView();
    } finally {
      setDeleting(false);
    }
  };

  if (hidden) return null;

  // On the recovery panel, only show when at least one verified backup exists
  // or a restore copy is already ready.
  if (
    surface === "recovery_panel" &&
    (!view || (view.backups.length === 0 && !view.restore))
  ) {
    return null;
  }

  if (loading && !view) {
    if (surface === "recovery_panel") return null;
    return null;
  }

  if (error && !view) {
    return (
      <div className="border-b py-3 text-sm" role="status">
        <div className="font-medium">Automatic workspace backups</div>
        <p className="mt-1 text-muted-foreground">{error}</p>
        <Button
          size="sm"
          variant="outline"
          className="mt-2"
          onClick={() => {
            setLoading(true);
            setError(null);
            void loadView();
          }}
        >
          <RefreshCw className="mr-1.5 size-3.5" aria-hidden />
          Retry
        </Button>
      </div>
    );
  }

  if (!view) return null;

  const isRecoverySurface = surface === "recovery_panel";
  const isFreshRestoreInProgress =
    view.restore?.status === "restoring" &&
    Date.now() - Math.max(view.restore.updatedAtMs, view.restore.startedAtMs) <
      RESTORE_CLAIM_STALE_MS;

  return (
    <div
      data-testid={
        isRecoverySurface
          ? "cloud-workspace-backups-recovery"
          : "cloud-workspace-backups-section"
      }
      className={
        isRecoverySurface
          ? "mt-3 rounded-lg border bg-background/80 p-3 text-sm"
          : "space-y-4 border-b py-3"
      }
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <div
            id={titleId}
            className="flex flex-wrap items-center gap-2 font-medium"
          >
            <Archive
              className="size-4 shrink-0 text-muted-foreground"
              aria-hidden
            />
            <span>
              {isRecoverySurface
                ? "Restore from a recent backup"
                : "Automatic workspace backups"}
            </span>
            {!isRecoverySurface && (
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                  view.config.enabled && !view.writesPaused
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "bg-muted text-muted-foreground"
                }`}
              >
                {view.config.enabled
                  ? view.writesPaused
                    ? "New backups paused"
                    : "Enabled"
                  : "Off"}
              </span>
            )}
          </div>
          <p id={disclosureId} className="mt-1 text-sm text-muted-foreground">
            {isRecoverySurface
              ? "Create a separate restored copy from a verified filesystem backup. Your original workspace stays untouched and selectable."
              : `Saves workspace files and disk configuration at most once per UTC day when your workspace is idle (never wakes paused workspaces). RAM and running processes are not captured. Keeps up to ${view.limits.maxPerWorkspace} verified backups per workspace for ${view.limits.retentionDays} days; backups used by a restored workspace copy are kept until that copy is deleted.`}
          </p>
        </div>

        {!isRecoverySurface && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {view.config.enabled ? (
              <Button
                size="sm"
                variant="outline"
                disabled={savingPreference}
                onClick={() => void updatePreference(false)}
              >
                {savingPreference ? "Saving…" : "Turn off"}
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={savingPreference || view.writesPaused}
                onClick={() => setShowEnableDialog(true)}
              >
                Enable backups
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Last successful backup receipt */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <Clock className="size-3.5 shrink-0" aria-hidden />
          {view.lastSuccessfulBackupAtMs !== null
            ? `Last verified backup: ${formatDateTime(view.lastSuccessfulBackupAtMs)}`
            : view.config.enabled
              ? "No verified backup yet. One runs automatically after Cloud work finishes and goes idle."
              : "Backups are off."}
        </span>
        {!isRecoverySurface && (
          <div className="flex items-center gap-2">
            {view.backups.length > 0 && (
              <button
                type="button"
                className="text-xs text-destructive hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setDeleteTarget("all")}
              >
                Delete all backups
              </button>
            )}
            <button
              type="button"
              className="text-xs text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setShowWorkspaceSwitcher((prev) => !prev)}
            >
              {showWorkspaceSwitcher
                ? "Hide workspace switcher"
                : "Switch workspaces"}
            </button>
          </div>
        )}
      </div>

      {view.writesPaused && view.backups.length > 0 && (
        <p
          role="status"
          className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
        >
          New automatic backups are temporarily paused. Your existing verified
          backups remain available to restore or delete until they expire.
        </p>
      )}

      {notice && (
        <div
          data-testid="cloud-backups-notice"
          className="mt-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-foreground"
        >
          <p role="status">{notice}</p>
          {deletableCopies.length > 0 && (
            <ul className="mt-2 space-y-1.5">
              {deletableCopies.map((copy) => (
                <li
                  key={copy.id}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    {copy.shortId} · {regionLabel(copy.region)}
                    {copy.lastStartedAtMs
                      ? ` · last started ${formatDateTime(copy.lastStartedAtMs)}`
                      : ""}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    className="min-h-11 sm:min-h-8"
                    aria-label={`Delete restored copy ${copy.shortId}`}
                    disabled={deleting}
                    onClick={() => setDeleteTarget(copy)}
                  >
                    Delete copy
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Active or completed restore banner */}
      {view.restore && (
        <div
          data-testid="cloud-backups-restore-status"
          className={`mt-2 rounded-lg border p-3 text-xs ${
            view.restore.status === "verified"
              ? "border-emerald-500/30 bg-emerald-500/10"
              : view.restore.status === "failed"
                ? "border-amber-500/30 bg-amber-500/10"
                : "bg-muted/30"
          }`}
        >
          {view.restore.status === "verified" ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-2">
                <CheckCircle2
                  className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                  aria-hidden
                />
                <div>
                  <p className="font-medium text-foreground">
                    {view.restore.switchedAtMs
                      ? `Switched to restored copy (${view.restore.restoredWorkspaceShortId})`
                      : `Restored copy ready (${view.restore.restoredWorkspaceShortId})`}
                  </p>
                  <p className="mt-0.5 text-muted-foreground">
                    {view.restore.switchedAtMs
                      ? "Your previous workspace remains untouched and can be selected anytime."
                      : "Verified and paused in " +
                        regionLabel(view.restore.region) +
                        ". Your original workspace is still active and untouched until you switch."}
                  </p>
                </div>
              </div>
              {!view.restore.switchedAtMs && (
                <Button
                  size="sm"
                  className="min-h-11 shrink-0 sm:min-h-8"
                  disabled={switching}
                  onClick={() =>
                    void handleSwitchToRestored(view.restore!.token)
                  }
                >
                  {switching ? "Switching…" : "Switch to restored workspace"}
                </Button>
              )}
            </div>
          ) : view.restore.status === "restoring" ? (
            <p role="status" className="text-foreground">
              {isFreshRestoreInProgress
                ? "Creating and verifying a separate restored copy… Your original workspace stays untouched."
                : "The previous restore did not finish. Your original workspace is untouched, and you can start a new restore below."}
            </p>
          ) : (
            <div className="flex items-start gap-2">
              <ShieldAlert
                className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                aria-hidden
              />
              <p role="status" className="text-foreground">
                The last restore attempt could not be verified and was
                discarded. Your original workspace is untouched and selectable.
              </p>
            </div>
          )}
        </div>
      )}

      {/* List of verified backups */}
      {view.backups.length > 0 && (
        <ul
          data-testid="cloud-backups-list"
          className="mt-2 divide-y rounded-lg border bg-background/60"
        >
          {view.backups.map((backup) => (
            <li
              key={backup.backupId}
              className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-foreground">
                  <span>{formatDateTime(backup.createdAtMs)}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
                    {regionLabel(backup.region)} ·{" "}
                    {backup.sourceWorkspaceShortId}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {backup.expired
                    ? backup.holdingWorkspaceShortIds?.length
                      ? `Expired · kept while restored copy ${backup.holdingWorkspaceShortIds.join(", ")} exists`
                      : "Expired · kept while a restored workspace copy exists"
                    : backup.holdingWorkspaceShortIds?.length
                      ? `Filesystem backup · used by restored copy ${backup.holdingWorkspaceShortIds.join(", ")} · expires ${formatShortDate(backup.expiresAtMs)}`
                      : `Filesystem backup · expires ${formatShortDate(backup.expiresAtMs)}`}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  className="min-h-11 sm:min-h-8"
                  disabled={
                    Boolean(backup.expired) ||
                    restoring ||
                    isFreshRestoreInProgress
                  }
                  onClick={() => setRestoreTarget(backup)}
                >
                  <Copy className="mr-1.5 size-3.5" aria-hidden />
                  Restore as a new workspace
                </Button>
                {!isRecoverySurface && (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Delete backup from ${formatDateTime(backup.createdAtMs)}`}
                    className="min-h-11 text-muted-foreground hover:text-destructive sm:min-h-8"
                    disabled={deleting}
                    onClick={() => setDeleteTarget(backup)}
                  >
                    <Trash2 className="size-3.5" aria-hidden />
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* Always-accessible workspace switcher for moving between original & restored copies */}
      {showWorkspaceSwitcher && !isRecoverySurface && (
        <div className="mt-3">
          <CloudWorkspaceRegionChoice manage />
        </div>
      )}

      {/* Enable backups disclosure confirmation dialog */}
      <AlertDialog
        pending={savingPreference}
        open={showEnableDialog}
        onOpenChange={setShowEnableDialog}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Enable automatic Cloud workspace backups?
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                <p>
                  HackerAI will capture at most one automatic filesystem backup
                  per UTC day at a healthy idle point after Cloud work finishes.
                  Paused workspaces are never woken for backup.
                </p>
                <p>
                  <strong className="text-foreground">What is captured:</strong>{" "}
                  files and disk configuration saved in your workspace. RAM,
                  running processes, and open terminal sessions are not
                  captured.
                </p>
                <p>
                  <strong className="text-foreground">Retention:</strong> up to{" "}
                  {view.limits.maxPerWorkspace} verified backups are kept per
                  workspace and expire automatically after{" "}
                  {view.limits.retentionDays} days. A backup cannot be deleted
                  (manually or automatically) while a workspace copy restored
                  from it still exists; once that copy is deleted, the backup
                  can be removed or cleaned up automatically. Restoring always
                  creates a separate new workspace without overwriting your
                  original.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={savingPreference}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={savingPreference}
              onClick={(event) => {
                event.preventDefault();
                void updatePreference(true, true);
              }}
            >
              {savingPreference ? "Enabling…" : "Enable automatic backups"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Restore as a new workspace confirmation dialog */}
      <AlertDialog
        pending={restoring}
        open={restoreTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !restoring) setRestoreTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restore as a new workspace?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                {restoreTarget && (
                  <p>
                    This creates a separate new workspace in{" "}
                    <strong className="text-foreground">
                      {regionLabel(restoreTarget.region)}
                    </strong>{" "}
                    from the backup taken on{" "}
                    <strong className="text-foreground">
                      {formatDateTime(restoreTarget.createdAtMs)}
                    </strong>
                    .
                  </p>
                )}
                <p>
                  Files and disk configuration return to that backup point. RAM
                  and running processes are not restored. Your current network
                  settings will be applied to the restored copy.
                </p>
                <p>
                  Your original workspace stays untouched and selectable,
                  including if restoration fails. You can choose whether to
                  switch after the copy is verified.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={restoring}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={restoring}
              onClick={(event) => {
                event.preventDefault();
                void confirmRestore();
              }}
            >
              {restoring ? "Restoring…" : "Restore as a new workspace"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete backup(s) or restored copy confirmation dialog */}
      <AlertDialog
        pending={deleting}
        open={deleteTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !deleting) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteTarget === "all"
                ? "Delete all automatic workspace backups?"
                : copyToDelete
                  ? `Delete restored copy ${copyToDelete.shortId}?`
                  : "Delete this workspace backup?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget === "all"
                ? "This permanently removes all automatic backups for your Cloud workspace. Backups still used by a restored workspace copy will be kept until that copy is deleted. Your active workspace files are not affected."
                : copyToDelete
                  ? "This permanently deletes every file in this restored copy, including changes you made there. Your current workspace, other copies and backups are not affected."
                  : "This permanently removes this backup snapshot. Backups still used by a restored workspace copy cannot be deleted until that copy is deleted. Your active workspace files are not affected."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(event) => {
                event.preventDefault();
                void confirmDelete();
              }}
            >
              {deleting ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
