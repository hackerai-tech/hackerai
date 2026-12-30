"use client";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { ExternalLink, LifeBuoy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { anyAbortSignal } from "@/lib/utils/any-abort-signal";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import { openIntercomSupportMessage } from "@/lib/intercom/client";
import type { RecoveryView } from "@/lib/cloud-recovery/service";
import { CloudRecoveryAdmissionContext } from "@/app/hooks/useCloudRecoveryAdmission";
const steps: Record<string, string> = {
  queued: "Preparing recovery…",
  reboot_connected: "Checking terminal and file access…",
  inventory_observed: "Creating a backup…",
  backup_created: "Saving the recovered environment…",
  recovered_state_paused: "Checking persistence after restart…",
  normal_resume_verified: "Finishing verification…",
  final_state_paused: "Restoring access…",
  reconnecting: "Reconnecting your workspace…",
};
const formatCheckedAt = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
export function CloudWorkspaceRecovery({
  surface = "cloud_connection_error",
  chatId,
  onSettled,
}: {
  surface?: "cloud_connection_error" | "workspace_status" | "workspace_dialog";
  chatId?: string;
  onSettled?: () => void;
}) {
  const admission = useContext(CloudRecoveryAdmissionContext);
  const beginRead = admission?.beginRead;
  const finishRead = admission?.finishRead;
  const channel = useRef<BroadcastChannel | null>(null);
  const wasRecovering = useRef<boolean | null>(null);
  const notifyChange = useCallback(() => {
    try {
      channel.current?.postMessage("changed");
    } catch {
      // Cross-tab hints must never change consent or recovery outcomes.
    }
  }, []);
  const [view, setView] = useState<RecoveryView>({ status: "hidden" });
  const [observedRecovery, setObservedRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [contactingSupport, setContactingSupport] = useState(false);
  const [supportFallbackVisible, setSupportFallbackVisible] = useState(false);
  const [error, setError] = useState(false);
  const [checked, setChecked] = useState(false);
  const [checksStopped, setChecksStopped] = useState(false);
  // Server state receipt, so a status read that changes nothing is still visible.
  const [lastCheckedAt, setLastCheckedAt] = useState<number | null>(null);
  const [manualChecking, setManualChecking] = useState(false);
  const [manualCheckAnnounced, setManualCheckAnnounced] = useState(false);
  const checks = useRef(0);
  const exposed = useRef<string | null>(null);
  const statusReadGeneration = useRef(0);
  // A manual check is answered by whichever read is current when it settles,
  // so a newer poll or cross-tab read cannot swallow its announcement.
  const manualCheckPending = useRef(false);
  const settleManualCheck = useCallback((announce: boolean) => {
    if (!manualCheckPending.current) return;
    manualCheckPending.current = false;
    setManualChecking(false);
    setManualCheckAnnounced(announce);
  }, []);
  const lastChatIdRef = useRef(chatId);
  useEffect(() => {
    if (lastChatIdRef.current === chatId) return;
    lastChatIdRef.current = chatId;
    if (view.status === "recovered") {
      setObservedRecovery(false);
    }
  }, [chatId, view.status]);
  const updateView = useCallback(
    (next: RecoveryView) => {
      if (
        next.status === "offered" ||
        next.status === "declined" ||
        next.status === "waiting" ||
        next.status === "recovering"
      )
        setObservedRecovery(true);
      if (next.status !== "support") setManualCheckAnnounced(false);
      setView(next);
      const recovering = next.status === "recovering";
      if (wasRecovering.current !== recovering) {
        if (wasRecovering.current !== null || recovering) notifyChange();
        wasRecovering.current = recovering;
      }
      if (next.status === "hidden" || next.status === "recovered")
        onSettled?.();
    },
    [onSettled, notifyChange],
  );
  // Durable recovery receipts belong to the workspace, not the current chat.
  // Announce completion only if this mount actually displayed the incident.
  const hidden =
    view.status === "hidden" ||
    (view.status === "recovered" && !observedRecovery);
  const refresh = useCallback(
    async (signal?: AbortSignal, reportError = true, invalidate = false) => {
      const generation = ++statusReadGeneration.current;
      const read = beginRead?.(invalidate);
      const isCurrent = () =>
        !signal?.aborted && generation === statusReadGeneration.current;
      try {
        const response = await fetch("/api/sandbox/recovery", {
          cache: "no-store",
          signal: signal
            ? anyAbortSignal([signal, AbortSignal.timeout(20000)])
            : AbortSignal.timeout(20000),
        });
        if (!response.ok) throw new Error("Recovery status unavailable");
        const next = await response.json();
        if (isCurrent()) {
          if (read !== undefined) finishRead?.(read, next.status);
          setChecked(true);
          setLastCheckedAt(Date.now());
          updateView(next);
          setError(false);
          settleManualCheck(next.status === "support");
          return;
        }
      } catch {
        if (isCurrent() && read !== undefined) finishRead?.(read);
        // A failed read must not leave an earlier "Status checked" announcement.
        if (isCurrent()) setManualCheckAnnounced(false);
        if (isCurrent() && reportError) {
          setChecked(true);
          setError(true);
        }
      }
      // The latest read failed or was aborted: end any pending manual check.
      if (generation === statusReadGeneration.current) settleManualCheck(false);
    },
    [updateView, beginRead, finishRead, settleManualCheck],
  );
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    let current: BroadcastChannel;
    try {
      current = new BroadcastChannel("cloud-workspace-recovery");
    } catch {
      return;
    }
    channel.current = current;
    current.onmessage = (event) => {
      if (event.data === "changed") void refresh(undefined, true, true);
    };
    return () => {
      channel.current = null;
      current.close();
    };
  }, [refresh]);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal, surface !== "workspace_status");
    return () => controller.abort();
  }, [refresh, surface]);
  useEffect(() => {
    // Another tab can confirm an offered or deferred recovery. Keep reading
    // server state until it settles, without submitting consent from this tab.
    // Abort older reads while a local decision is being submitted.
    if (busy || checksStopped) return;
    // The acquisition deadline can close its stream before failure persistence
    // finishes. Reconcile that event independently, with six reads and backoff.
    const checkingRecordedFailure = hidden && surface !== "workspace_status";
    if (
      view.status !== "recovering" &&
      view.status !== "waiting" &&
      view.status !== "offered" &&
      view.status !== "declined" &&
      view.status !== "support" &&
      !checkingRecordedFailure
    )
      return;
    const controller = new AbortController();
    let hiddenChecks = 0;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (document.visibilityState === "hidden") {
        timer = setTimeout(() => void poll(), 30000);
        return;
      }
      if (checks.current >= 42) {
        setChecksStopped(true);
        return;
      }
      checks.current += 1;
      await refresh(controller.signal);
      if (
        !controller.signal.aborted &&
        checks.current < 42 &&
        (!checkingRecordedFailure || ++hiddenChecks < 6)
      )
        timer = setTimeout(
          () => void poll(),
          checkingRecordedFailure
            ? Math.min(5000 * 2 ** hiddenChecks, 30000)
            : checks.current < 12
              ? 5000
              : 30000,
        );
      else if (!controller.signal.aborted) setChecksStopped(true);
    };
    timer = setTimeout(() => void poll(), 5000);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [view.status, hidden, busy, refresh, surface, checksStopped]);
  useEffect(() => {
    if (
      view.status === "offered" &&
      view.token &&
      exposed.current !== view.token
    ) {
      exposed.current = view.token;
      captureAuthenticatedEvent("cloud_workspace_customer_recovery_exposed", {
        surface,
        ...(view.failureReason && { failure_reason: view.failureReason }),
      });
    }
  }, [view, surface]);
  async function decide(decision: boolean | "reopen") {
    if (!view.token || busy) return;
    const finishConfirmation =
      decision === true ? admission?.beginConfirmation() : undefined;
    if (decision === true && admission && !finishConfirmation) return;
    checks.current = 0;
    setChecksStopped(false);
    statusReadGeneration.current += 1;
    settleManualCheck(false);
    setBusy(true);
    setError(false);
    try {
      const response = await fetch("/api/sandbox/recovery", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          decision === "reopen"
            ? { token: view.token, reopen: true }
            : { token: view.token, confirmed: decision },
        ),
      });
      if (!response.ok) throw new Error("Recovery confirmation unavailable");
      const next = await response.json();
      if (finishConfirmation) finishConfirmation(next.status);
      else admission?.recordDecision(next.status);
      setLastCheckedAt(Date.now());
      updateView(next);
    } catch {
      finishConfirmation?.("recovering");
      // The server may have accepted consent. Read status; never repeat POST.
      if (decision === true)
        updateView({ status: "recovering", step: "queued" });
      setError(true);
      void refresh();
    } finally {
      if (decision === true) notifyChange();
      setBusy(false);
    }
  }
  async function contactSupport() {
    if (contactingSupport) return;
    const message = `My cloud workspace needs help recovering. Reference: ${view.reference ?? "unavailable"}. Status: ${view.status}.`;
    setContactingSupport(true);
    setSupportFallbackVisible(false);
    try {
      // Boots Messenger on demand and opens a draft. Only the customer can send it.
      const result = await openIntercomSupportMessage(message);
      if (result === "opened" || result === "cancelled") return;
      throw new Error("Messenger unavailable");
    } catch {
      const popup = window.open(
        "https://help.hackerai.co/",
        "_blank",
        "noopener,noreferrer",
      );
      // If transient user activation expired during async boot, surface a fresh clickable link.
      if (!popup) {
        setSupportFallbackVisible(true);
      }
    } finally {
      setContactingSupport(false);
    }
  }
  function checkStatus() {
    checks.current = 0;
    setChecksStopped(false);
    manualCheckPending.current = true;
    setManualChecking(true);
    setManualCheckAnnounced(false);
    // A GET only. It never submits consent or asks for another recovery.
    void refresh();
  }
  const support = view.status === "support";
  if (hidden && !error && surface !== "workspace_dialog") return null;
  return (
    <div
      className={cn(
        "mt-3 rounded-lg border p-4 text-sm",
        support && "border-amber-500/30 bg-amber-500/5",
      )}
      role="group"
      aria-label="Cloud workspace recovery"
    >
      {!support && <p className="font-medium mb-2">Cloud workspace</p>}
      {hidden ? (
        surface === "workspace_dialog" && !error ? (
          <p role="status">
            {checked
              ? "No recovery action is available yet. Checking status does not restart or change your workspace."
              : "Checking recovery status…"}
          </p>
        ) : null
      ) : view.status === "declined" ? (
        <>
          <p>Recovery is available whenever you’re ready.</p>
          <Button
            className="mt-3"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void decide("reopen")}
          >
            Review recovery
          </Button>
        </>
      ) : view.status === "offered" ? (
        <>
          <p>
            Your cloud workspace couldn’t resume. Recovery may restart this same
            workspace in its current region from saved disk. A restart stops
            running processes and discards writes not yet flushed to disk. Other
            saved workspaces are kept.
          </p>
          <p className="mt-2 text-muted-foreground">
            Recovery will not continue your previous task. After recovery, start
            a new request.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              className="min-h-11"
              size="sm"
              disabled={busy}
              onClick={() => void decide(true)}
            >
              {busy ? "Submitting…" : "Recover workspace"}
            </Button>
            <Button
              className="min-h-11"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void decide(false)}
            >
              Not now
            </Button>
          </div>
        </>
      ) : view.status === "recovered" ? (
        <p role="status">
          Workspace ready. You can start a new request now. Previous tasks will
          not restart automatically.
        </p>
      ) : support ? (
        <>
          <div className="flex items-start gap-2.5">
            <LifeBuoy
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
            />
            <div className="min-w-0 flex-1" role="alert">
              <p className="font-medium">Your cloud workspace needs support</p>
              <p className="mt-1 text-muted-foreground">
                It couldn’t resume and can’t be recovered from here. Contact
                support{view.reference && " with this reference"} so we can
                review it safely.
              </p>
            </div>
          </div>
          {/* Indented to the title, past the 16px icon and its 10px gap. */}
          <div className="pl-[26px]">
            {view.reference && (
              <p className="mt-3 text-muted-foreground">
                Reference{" "}
                <span className="ml-1 select-all rounded bg-muted px-1.5 py-0.5 font-mono text-[13px] text-foreground">
                  {view.reference}
                </span>
              </p>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                className="min-h-11"
                disabled={contactingSupport}
                onClick={() => void contactSupport()}
              >
                Contact support
              </Button>
              <Button asChild variant="ghost" className="min-h-11">
                <a
                  href="https://help.hackerai.co/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Help center
                  <ExternalLink
                    aria-hidden="true"
                    className="text-muted-foreground"
                  />
                </a>
              </Button>
            </div>
            {supportFallbackVisible && (
              <p className="mt-2 text-muted-foreground" role="status">
                Couldn&apos;t open support chat.{" "}
                <a
                  className="underline text-foreground"
                  href="https://help.hackerai.co/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open help center
                </a>{" "}
                if it didn&apos;t open in a new tab.
              </p>
            )}
            <div className="mt-3.5 flex flex-wrap items-center justify-between gap-x-3 border-t border-amber-500/20 pt-1.5">
              {/* Keyed so a failed read mounts a fresh alert that is announced. */}
              {error && !manualChecking ? (
                <p
                  key="read-error"
                  className="py-3 text-[13px] text-amber-700 dark:text-amber-300"
                  role="alert"
                >
                  Couldn’t check status. Try again.
                </p>
              ) : (
                <p
                  key="receipt"
                  className="py-3 text-[13px] text-muted-foreground"
                >
                  {manualChecking
                    ? "Checking status…"
                    : lastCheckedAt
                      ? `Still needs support · checked ${formatCheckedAt(lastCheckedAt)}`
                      : "Still needs support"}
                </p>
              )}
              {/* Announce only manual checks; background polls stay silent. */}
              <span className="sr-only" role="status">
                {manualCheckAnnounced && !error
                  ? "Status checked. Your workspace still needs support."
                  : ""}
              </span>
              {/* The one Check status for support, kept stable through failures. */}
              <Button
                className="-mr-2.5 ml-auto min-h-11 text-muted-foreground"
                size="sm"
                variant="ghost"
                disabled={manualChecking}
                onClick={() => void checkStatus()}
              >
                Check status
              </Button>
            </div>
          </div>
        </>
      ) : (
        <p role="status">
          {view.status === "waiting"
            ? "We’re checking whether recovery is safe. Active tasks, recent connections, or a busy provider can delay recovery. We’ll check automatically. The safety wait can last 15 minutes after the last activity."
            : (steps[view.step ?? "queued"] ??
              "Verifying your cloud workspace…")}{" "}
          You can leave this page and return to check progress.
        </p>
      )}
      {/* The support footer carries its own receipt and Check status. */}
      {checksStopped && !support && (
        <p className="mt-2 text-muted-foreground" role="status">
          Automatic checks have stopped. Check status for the latest update.
        </p>
      )}
      {!error &&
        !support &&
        (surface === "workspace_dialog" || checksStopped) && (
          <Button
            className="mt-3 min-h-11"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void checkStatus()}
          >
            Check status
          </Button>
        )}
      {/* Support reports read errors in its footer, with no consent claim. */}
      {error && !support && (
        <p className="mt-2" role="alert">
          {hidden
            ? "Workspace status couldn’t be checked. Try again when your connection returns."
            : "We couldn’t check recovery status. Your confirmation won’t be sent again."}
          <Button
            className="ml-2"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void checkStatus()}
          >
            Check status
          </Button>
        </p>
      )}
    </div>
  );
}
