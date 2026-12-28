"use client";

import { useState } from "react";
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

/** Asks before a finding that an independent check refuted leaves the app. */
export function RefutedExportDialog({
  open,
  action,
  refuted = 1,
  total = 1,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  action: "Export" | "Copy" | "Download";
  /** How many of the findings were refuted, out of how many. */
  refuted?: number;
  total?: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {action} {refuted > 1 ? "refuted findings" : "a refuted finding"}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {total > 1
              ? `An independent check refuted ${refuted} of the ${total} selected findings.`
              : "An independent check refuted this finding."}{" "}
            Review the reason and the counterevidence before you share it.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={(event) => {
              // Confirming also closes the dialog; that is not a cancel.
              event.preventDefault();
              onConfirm();
            }}
          >
            {action} anyway
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * The warning as one step of an export: resolves true at once when nothing was
 * refuted, otherwise with the user's answer. Render `refutedDialog` once.
 */
export function useRefutedExportWarning() {
  const [pending, setPending] = useState<{
    refuted: number;
    total: number;
    answer: (confirmed: boolean) => void;
  } | null>(null);
  const answer = (confirmed: boolean) => {
    pending?.answer(confirmed);
    setPending(null);
  };
  return {
    confirmRefuted: async (refuted: number, total: number) =>
      refuted === 0 ||
      new Promise<boolean>((resolve) =>
        setPending({ refuted, total, answer: resolve }),
      ),
    refutedDialog: (
      <RefutedExportDialog
        open={pending !== null}
        action="Export"
        refuted={pending?.refuted}
        total={pending?.total}
        onCancel={() => answer(false)}
        onConfirm={() => answer(true)}
      />
    ),
  };
}
