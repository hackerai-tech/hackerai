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

function openExternally(url: string) {
  void openInBrowser(url).then((opened) => {
    if (!opened) window.location.href = url;
  });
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
  const installing = useRef(false);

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
      <AlertDialogContent onEscapeKeyDown={(event) => event.preventDefault()}>
        <AlertDialogHeader>
          <AlertDialogTitle>Update HackerAI Desktop</AlertDialogTitle>
          <AlertDialogDescription>
            {phase.kind === "restart_needed"
              ? "The update is installed. Quit HackerAI and open it again to finish."
              : phase.kind === "failed"
                ? "The update didn't finish. Try again, or download the installer and run it. Your chats are saved."
                : `This version (${version}) stops your local tasks whenever the connection drops and can't pick them back up. Update to keep using HackerAI Desktop. The app restarts when it's done.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="sm:items-center">
          <Button
            variant="link"
            className="text-muted-foreground px-0 sm:mr-auto"
            onClick={() => {
              track("browser");
              openExternally(BROWSER_APP_URL);
            }}
          >
            Use HackerAI in your browser
          </Button>
          <Button
            variant="outline"
            onClick={() => {
              track("manual_download");
              openExternally(DESKTOP_UPDATE_URL);
            }}
          >
            Download installer
          </Button>
          {phase.kind !== "restart_needed" && (
            <Button disabled={busy} onClick={() => void installUpdate()}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {primaryLabel}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
