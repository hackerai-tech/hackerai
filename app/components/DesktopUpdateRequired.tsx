"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  DESKTOP_UPDATE_URL,
  isTauriEnvironment,
  openInBrowser,
} from "@/app/hooks/useTauri";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import { isUnsupportedDesktopNativeVersion } from "@/lib/desktop/minimum-native-version";

const BROWSER_APP_URL = "https://hackerai.co";

type Phase =
  | { kind: "required" }
  | { kind: "downloading"; percent: number | null }
  | { kind: "installing" }
  | { kind: "failed" }
  | { kind: "restart_needed" };

type UpdateStage =
  | "shown"
  | "install_started"
  | "install_failed"
  | "no_update_found"
  | "restart_failed"
  | "manual_download"
  | "browser";

function track(stage: UpdateStage) {
  captureAuthenticatedEvent("desktop_update_required", { stage });
}

/**
 * Blocks native Desktop builds that can't recover a disconnected run until
 * they update. Those builds still grant hackerai.co the updater and process
 * plugins, so the update installs from here in one click; the installer
 * download stays available if it fails.
 */
export function DesktopUpdateRequired() {
  const [version, setVersion] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "required" });
  // Shown for copying when the system browser won't open. Navigating this
  // window instead would either reload this dialog or strand the app on an
  // external page with no way back.
  const [unopenedUrl, setUnopenedUrl] = useState<string | null>(null);
  const installing = useRef(false);
  const updateButton = useRef<HTMLButtonElement>(null);
  const downloadButton = useRef<HTMLButtonElement>(null);

  const openExternally = useCallback((url: string) => {
    setUnopenedUrl(null);
    void openInBrowser(url).then((opened) => {
      if (!opened) setUnopenedUrl(url);
    });
  }, []);

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let current = true;
    void (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const nativeVersion = await invoke<unknown>("plugin:app|version");
        if (!current || !isUnsupportedDesktopNativeVersion(nativeVersion)) {
          return;
        }
        setVersion(nativeVersion as string);
        track("shown");
      } catch {
        // Without a version there is nothing to compare; never block on it.
      }
    })();
    return () => {
      current = false;
    };
  }, []);

  const installUpdate = useCallback(async () => {
    if (installing.current) return;
    installing.current = true;
    track("install_started");
    setPhase({ kind: "downloading", percent: null });
    let installed = false;
    try {
      const { check } = await import("@tauri-apps/plugin-updater");
      const update = await check();
      if (!update) {
        track("no_update_found");
        setPhase({ kind: "failed" });
        return;
      }
      let total: number | null = null;
      let received = 0;
      let shownPercent: number | null = null;
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? null;
        } else if (event.event === "Progress") {
          received += event.data.chunkLength;
          if (!total) return;
          const percent = Math.min(99, Math.floor((received / total) * 100));
          if (percent !== shownPercent) {
            shownPercent = percent;
            setPhase({ kind: "downloading", percent });
          }
        } else if (event.event === "Finished") {
          setPhase({ kind: "installing" });
        }
      });
      // Windows exits into the installer before this point. macOS and
      // Linux replace the app in place and need a restart to run it.
      installed = true;
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch {
      track(installed ? "restart_failed" : "install_failed");
      setPhase({ kind: installed ? "restart_needed" : "failed" });
    } finally {
      installing.current = false;
    }
  }, []);

  // The update button leaves once the install is done; keep focus inside.
  useEffect(() => {
    if (phase.kind === "restart_needed") downloadButton.current?.focus();
  }, [phase.kind]);

  if (!version) return null;

  const busy = phase.kind === "downloading" || phase.kind === "installing";
  const primaryLabel =
    phase.kind === "downloading"
      ? phase.percent === null
        ? "Downloading…"
        : `Downloading… ${phase.percent}%`
      : phase.kind === "installing"
        ? "Installing…"
        : phase.kind === "failed"
          ? "Try again"
          : "Update and restart";

  return (
    <AlertDialog open>
      <AlertDialogContent
        onEscapeKeyDown={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          // There is no cancel button for Radix to focus by default.
          event.preventDefault();
          updateButton.current?.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Update HackerAI Desktop</AlertDialogTitle>
          <AlertDialogDescription>
            {phase.kind === "restart_needed"
              ? "The update is installed. Quit HackerAI and open it again to finish."
              : phase.kind === "failed"
                ? "The update didn't finish. Try again, or download the installer and run it. Your chats are saved."
                : `This version (${version}) stops your local tasks whenever the connection drops and can't pick them back up. Update to keep using HackerAI Desktop. The app restarts when it's done.`}
          </AlertDialogDescription>
          {unopenedUrl && (
            <p className="text-muted-foreground text-sm">
              Couldn&apos;t open your browser. Go to{" "}
              <span className="text-foreground break-all select-all">
                {unopenedUrl}
              </span>
            </p>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button
            ref={downloadButton}
            variant="outline"
            onClick={() => {
              track("manual_download");
              openExternally(DESKTOP_UPDATE_URL);
            }}
          >
            Download installer
          </Button>
          {phase.kind !== "restart_needed" && (
            <Button
              ref={updateButton}
              // aria-disabled rather than disabled: a disabled button drops
              // keyboard focus out of the dialog while the update runs.
              aria-disabled={busy}
              className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
              onClick={() => {
                if (!busy) void installUpdate();
              }}
            >
              {busy && <Loader2 className="size-4 animate-spin" />}
              {primaryLabel}
            </Button>
          )}
        </AlertDialogFooter>
        <Button
          variant="link"
          className="text-muted-foreground h-auto justify-self-center p-0 sm:justify-self-start"
          onClick={() => {
            track("browser");
            openExternally(BROWSER_APP_URL);
          }}
        >
          Use HackerAI in your browser instead
        </Button>
      </AlertDialogContent>
    </AlertDialog>
  );
}
