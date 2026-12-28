"use client";

import { useCallback, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Download,
  LoaderCircle,
  LockKeyhole,
  MessageSquareText,
  MoreHorizontal,
  RotateCcw,
  ScanSearch,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useGlobalState } from "@/app/contexts/GlobalState";
import { useComposerActions } from "@/app/contexts/ComposerState";
import { getDraftContentById, upsertDraft } from "@/lib/utils/client-storage";
import {
  findingFollowupPrompt,
  type FindingFollowupIntent,
} from "@/lib/findings/followup";
import {
  findingCheckAction,
  isCheckableSeverity,
  type FindingCheckView,
} from "@/lib/findings/independent-check";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import { v4 as uuidv4 } from "uuid";
import { captureFindingEvent } from "@/lib/findings/client-telemetry";
import type { FindingEvent } from "@/lib/findings/telemetry";
import { getSourceMessageHref } from "@/lib/findings/source-message";
import type {
  FindingDetailRecord,
  FindingHuntState,
  FindingRetestState,
} from "@/types/finding";
import {
  FindingExportDialog,
  FindingExportMenu,
  FindingExportStatus,
  useFindingExport,
} from "./FindingExportMenu";
import {
  bountyReportHref,
  type BountyReportEntry,
} from "./FindingBountyReportItem";
import type { BountyReportState } from "@/app/hooks/useFindingBountyReport";

type PrepareOptions = { recordRetest?: boolean };

const REQUEST_NAMES: Record<FindingFollowupIntent, string> = {
  verify: "verification request",
  retest: "retest request",
  hunt: "hunt request",
  check: "independent check request",
};

/**
 * Prepare an editable Agent request in the finding's source chat and open it.
 * An existing unsent draft is never replaced; nothing is sent automatically.
 */
export function useFindingFollowupDraft(finding: FindingDetailRecord) {
  const router = useRouter();
  const pathname = usePathname();
  const { closeSidebar, setChatMode } = useGlobalState();
  const { getInput, setInput } = useComposerActions();
  const [pending, setPending] = useState<{
    intent: FindingFollowupIntent;
    options: PrepareOptions;
  } | null>(null);
  const sourcePath = `/c/${encodeURIComponent(finding.chat_id)}`;
  const existingDraft = () =>
    pathname === sourcePath
      ? getInput()
      : (getDraftContentById(finding.chat_id) ?? "");

  const prepare = (
    intent: FindingFollowupIntent,
    options: PrepareOptions = {},
    append = false,
  ) => {
    const existing = existingDraft();
    if (existing.trim() && !append) {
      setPending({ intent, options });
      return;
    }
    const prompt = findingFollowupPrompt(finding, intent, options);
    const content = existing.trim() ? `${existing}\n\n${prompt}` : prompt;
    try {
      upsertDraft(finding.chat_id, content);
      if (getDraftContentById(finding.chat_id) !== content)
        throw new Error("Draft not saved");
      if (pathname === sourcePath) setInput(content);
      setChatMode("agent");
      closeSidebar({ preserveForChat: true });
      setPending(null);
      router.push(sourcePath);
      toast.info("Draft prepared. Review it and send when ready.");
    } catch {
      toast.error(
        "Could not prepare the draft. Your existing draft is unchanged.",
      );
    }
  };

  const dialog = (
    <Dialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) setPending(null);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Keep your existing draft</DialogTitle>
          <DialogDescription>
            This task already has an unsent draft. Add the{" "}
            {pending ? REQUEST_NAMES[pending.intent] : "request"} below it, then
            review before sending. Nothing runs automatically.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            className="h-11 sm:h-9"
            onClick={() => setPending(null)}
          >
            Cancel
          </Button>
          <Button
            className="h-11 sm:h-9"
            onClick={() => {
              if (pending) prepare(pending.intent, pending.options, true);
            }}
          >
            Add below draft
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  return { prepare, dialog };
}

// Mobile keeps 44px touch targets; wider panels use the compact toolbar.
const ACTION_CLASS = "h-11 flex-1 @min-[520px]:h-8 @min-[520px]:flex-none";

/**
 * The finding's only follow-up actions. Retest and Hunt similar prepare an
 * editable draft in the source task. Neither starts anything, and neither is
 * offered before its rollout state is known.
 */
export function FindingFollowupActions({
  finding,
  surface,
  retestState,
  huntState,
  bountyState,
  check,
  checksEnabled,
  showSource,
  onCloseFinding,
}: {
  finding: FindingDetailRecord;
  /** Where the finding is shown; attributed on source navigation. */
  surface: NonNullable<FindingEvent["surface"]>;
  retestState: FindingRetestState | undefined;
  huntState: FindingHuntState | undefined;
  /** Offers the bug bounty report in Export only when the rollout is on. */
  bountyState?: BountyReportState;
  /** The finding's independent check; absent unless the rollout is on. */
  check?: FindingCheckView;
  /** Whether independent checks are already known to be enabled for this user. */
  checksEnabled?: boolean;
  showSource: boolean;
  onCloseFinding?: () => void;
}) {
  const { prepare, dialog } = useFindingFollowupDraft(finding);
  const knownChecksEnabled = checksEnabled ?? check !== undefined;
  // One exporter for the toolbar menu and the export dialog: shared busy guard
  // and status, kept here so it survives the More menu closing.
  const exporter = useFindingExport(async () => [finding], {
    knownChecksEnabled,
  });
  const toolbarExport = useRef<HTMLDivElement>(null);
  const moreTrigger = useRef<HTMLButtonElement>(null);
  // The More menu is portaled outside the container query, so it offers
  // Export only when the toolbar export is actually hidden when it opens.
  const [exportInMore, setExportInMore] = useState(false);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  // Set synchronously on select: the closing menu reads it before re-render.
  const openingExportDialog = useRef(false);
  const retestRunning =
    retestState?.enabled === true &&
    retestState.retests[0]?.status === "running";
  const huntRunning =
    huntState?.enabled === true && huntState.hunts[0]?.status === "running";
  // Exposure: once per finding (this component is keyed by it), when the
  // report item is actually rendered in an open export menu or dialog.
  const bountyExposed = useRef(false);
  const hasBountyReport = bountyState?.enabled === true && !!bountyState.report;
  const onBountyShown = useCallback(() => {
    if (bountyExposed.current) return;
    bountyExposed.current = true;
    try {
      // Queued until analytics is ready, so an early open is still counted.
      captureQueuedAuthenticatedEvent({
        event: "finding_bounty_report_item_viewed",
        properties: { surface, has_report: hasBountyReport },
        dedupeKey: uuidv4(),
      });
    } catch {
      // Analytics cannot block the export menu.
    }
  }, [surface, hasBountyReport]);
  const bountyReport: BountyReportEntry | undefined = bountyState?.enabled
    ? { href: bountyReportHref(finding.finding_id), onShown: onBountyShown }
    : undefined;

  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          className={ACTION_CLASS}
          disabled={retestState === undefined || retestRunning}
          onClick={() =>
            retestState?.enabled
              ? prepare("retest", { recordRetest: true })
              : prepare("retest")
          }
        >
          {retestRunning ? (
            <LoaderCircle
              className="size-4 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            <RotateCcw className="size-4" aria-hidden="true" />
          )}
          {retestRunning ? "Retesting…" : "Retest"}
        </Button>
        {huntState?.enabled ? (
          <Button
            variant="outline"
            size="sm"
            className={ACTION_CLASS}
            disabled={huntRunning}
            onClick={() => prepare("hunt")}
          >
            {huntRunning ? (
              <LoaderCircle
                className="size-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <ScanSearch className="size-4" aria-hidden="true" />
            )}
            {huntRunning ? "Hunting…" : "Hunt similar"}
          </Button>
        ) : null}
        <div ref={toolbarExport} className="hidden @min-[520px]:block">
          <FindingExportMenu
            label="Export"
            getFindings={async () => [finding]}
            exporter={exporter}
            bountyReport={bountyReport}
          />
        </div>
        <DropdownMenu
          onOpenChange={(open) => {
            if (open)
              setExportInMore(toolbarExport.current?.offsetParent === null);
          }}
        >
          <DropdownMenuTrigger asChild>
            <Button
              ref={moreTrigger}
              variant="outline"
              size="icon"
              className="size-11 shrink-0 @min-[520px]:size-8"
              aria-label="More actions"
            >
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-52"
            // Opening the export dialog: let it take focus, not the trigger.
            onCloseAutoFocus={(event) => {
              if (!openingExportDialog.current) return;
              openingExportDialog.current = false;
              event.preventDefault();
            }}
          >
            {check && isCheckableSeverity(finding.severity) ? (
              <DropdownMenuItem
                disabled={check.status === "checking"}
                onSelect={() => prepare("check")}
              >
                <ShieldCheck className="size-4" aria-hidden="true" />
                {check.status === "checking"
                  ? "Checking…"
                  : findingCheckAction(check)}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem onSelect={() => prepare("verify")}>
                <ShieldCheck className="size-4" aria-hidden="true" />
                Verify with Agent
              </DropdownMenuItem>
            )}
            {exportInMore ? (
              <DropdownMenuItem
                disabled={exporter.isBusy}
                onSelect={() => {
                  openingExportDialog.current = true;
                  setExportDialogOpen(true);
                }}
              >
                <Download className="size-4" aria-hidden="true" />
                {exporter.isBusy ? "Exporting…" : "Export…"}
              </DropdownMenuItem>
            ) : null}
            {showSource ? (
              <DropdownMenuItem asChild>
                <Link
                  href={getSourceMessageHref(
                    finding.chat_id,
                    finding.message_id,
                  )}
                  onClick={() =>
                    captureFindingEvent({
                      operation: "source",
                      outcome: "initiated",
                      finding_id: finding.finding_id,
                      surface,
                    })
                  }
                >
                  <MessageSquareText className="size-4" aria-hidden="true" />
                  Open source message
                </Link>
              </DropdownMenuItem>
            ) : null}
            {onCloseFinding ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onCloseFinding}>
                  <LockKeyhole className="size-4" aria-hidden="true" />
                  Close finding…
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <FindingExportStatus exporter={exporter} />
      <FindingExportDialog
        exporter={exporter}
        open={exportDialogOpen}
        onOpenChange={setExportDialogOpen}
        returnFocusTo={moreTrigger}
        bountyReport={bountyReport}
      />
      {dialog}
    </>
  );
}
