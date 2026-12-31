"use client";

import { useCallback, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import {
  loadSettingsDialog,
  onOpenSettingsDialog,
} from "@/lib/utils/settings-dialog";

const SettingsDialog = dynamic(
  () => loadSettingsDialog().then((module) => module.SettingsDialog),
  {
    ssr: false,
    loading: () => null,
  },
);

/**
 * Opens Settings for `openSettingsDialog`, which any component can call. Mount
 * it once on each page that shows the signed-in sidebar.
 */
export function SettingsDialogHost() {
  const [settingsDialogOpen, setSettingsDialogOpen] = useState(false);
  const [hasOpenedSettingsDialog, setHasOpenedSettingsDialog] = useState(false);
  const [settingsDialogTab, setSettingsDialogTab] = useState<string | null>(
    null,
  );

  const handleOpenSettings = useCallback((tab?: string) => {
    setHasOpenedSettingsDialog(true);
    setSettingsDialogTab(null);
    // Force a fresh state change even if the same tab is requested again
    queueMicrotask(() => {
      setSettingsDialogTab(tab ?? null);
      setSettingsDialogOpen(true);
    });
  }, []);

  useEffect(
    () => onOpenSettingsDialog(handleOpenSettings),
    [handleOpenSettings],
  );

  // Billing emails link here; Account settings shows every way to fix payment.
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || window.location.hash !== "#billing") return;
      handleOpenSettings("Account");
    });
    return () => {
      cancelled = true;
    };
  }, [handleOpenSettings]);

  // Cleared on close: the router restores the hash if it goes during hydration,
  // and a reload would then open Settings again.
  const handleSettingsOpenChange = (open: boolean) => {
    setSettingsDialogOpen(open);
    if (open || window.location.hash !== "#billing") return;
    const { pathname, search } = window.location;
    window.history.replaceState(null, "", `${pathname}${search}`);
  };

  useEffect(() => {
    const handleHashChange = () => {
      if (
        window.location.hash === "#pricing" ||
        window.location.hash === "#team-pricing-seat-selection"
      ) {
        setSettingsDialogOpen(false);
      }
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  // Load settings on first use, then keep it mounted for close animations.
  if (!hasOpenedSettingsDialog) return null;
  return (
    <SettingsDialog
      open={settingsDialogOpen}
      onOpenChange={handleSettingsOpenChange}
      initialTab={settingsDialogTab}
    />
  );
}
