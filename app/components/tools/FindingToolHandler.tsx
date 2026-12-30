"use client";

import { memo, useMemo, useState } from "react";
import Link from "next/link";
import { useQueries } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { CopyCheck, ShieldAlert } from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { ChatStatus, SidebarFinding } from "@/types/chat";
import type { FindingDetailRecord } from "@/types/finding";
import { isSidebarFinding } from "@/types/chat";
import ToolBlock from "@/components/ui/tool-block";
import { useToolSidebar } from "@/app/hooks/useToolSidebar";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import { FindingCard } from "@/app/components/findings/FindingCard";
import { FindingDecisionFooter } from "@/app/components/findings/FindingDecision";
import { FindingPdfButton } from "@/app/components/findings/FindingExportMenu";
import {
  ToolErrorHandler,
  ToolValidationErrorHandler,
} from "./ToolErrorHandler";
import {
  createFindingFailureContent,
  isToolInputValidationError,
} from "@/lib/chat/tool-error-display";
import { isInterruptedToolError } from "@/lib/chat/tool-abort-utils";

type FindingOutput = {
  success?: boolean;
  finding_id?: string;
  duplicate_of?: string;
  title?: string;
  target?: string;
  endpoint?: string;
  severity?: SidebarFinding["severity"];
  cvss_score?: number;
  error?: "validation" | "duplicate" | "chat_not_found" | "general";
  validation_kind?: "evidence";
  message?: string;
  warning?: string;
  occurrence_recorded?: boolean;
  seen_count?: number;
};

type FindingCardSummaryRecord = NonNullable<
  FunctionReturnType<typeof api.findings.getFindingCardSummary>
>;

export const SavedFindingCard = ({
  output,
  toolCallId,
}: {
  output: Required<
    Pick<
      FindingOutput,
      "finding_id" | "title" | "target" | "severity" | "cvss_score"
    >
  > &
    Pick<
      FindingOutput,
      "endpoint" | "warning" | "occurrence_recorded" | "seen_count"
    >;
  toolCallId: string;
}) => {
  // Deploy-skew guard: fall back to full `getFinding` if the web bundle
  // reaches an older Convex backend before `getFindingCardSummary` deploys.
  const [fallbackToFull, setFallbackToFull] = useState(false);
  const queries = useMemo(
    () => ({
      finding: {
        query: fallbackToFull
          ? api.findings.getFinding
          : api.findings.getFindingCardSummary,
        args: { findingId: output.finding_id },
      },
    }),
    [output.finding_id, fallbackToFull],
  );
  const { finding: result } = useQueries(queries) as {
    finding?: FindingCardSummaryRecord | FindingDetailRecord | null | Error;
  };
  // Deploy-skew / rollback guard: Convex Production redacts missing function
  // errors to `[Request ID: ...] Server Error`, so fall back once to full
  // `getFinding` on any summary query Error; if that also fails, surface the
  // existing error alert.
  const shouldFallbackToFull = !fallbackToFull && result instanceof Error;
  if (shouldFallbackToFull) {
    setFallbackToFull(true);
  }
  const queryFailed = result instanceof Error && !shouldFallbackToFull;
  const finding = result instanceof Error ? undefined : result;
  const hasEvidenceWarning = finding
    ? "has_evidence_warning" in finding
      ? finding.has_evidence_warning
      : Boolean(finding.evidence_verification?.warning)
    : Boolean(output.warning);

  const content = useMemo<SidebarFinding>(
    () => ({
      findingId: output.finding_id,
      title: finding?.title ?? output.title,
      target: finding?.target ?? output.target,
      endpoint: finding ? finding.endpoint : output.endpoint,
      severity: finding?.severity ?? output.severity,
      cvssScore: finding?.cvss_score ?? output.cvss_score,
      isExecuting: false,
      toolCallId,
    }),
    [finding, output, toolCallId],
  );
  const { handleOpenInSidebar } = useToolSidebar({
    toolCallId,
    content,
    typeGuard: isSidebarFinding,
  });

  if (finding === null) {
    return (
      <ToolBlock
        icon={<ShieldAlert aria-hidden="true" />}
        action="Finding deleted"
        target={output.title}
      />
    );
  }

  const handleOpen = () => {
    captureAuthenticatedEvent("finding_viewed", { surface: "inline_card" });
    handleOpenInSidebar();
  };

  // Decision and export come only from the live authorized record. While it
  // loads or is unavailable the card shows the transcript snapshot without
  // guessing a disposition or offering a download.
  return (
    <div className="space-y-2">
      <FindingCard
        title={content.title}
        target={content.endpoint || content.target}
        severity={content.severity}
        cvssScore={content.cvssScore}
        evidenceStatus={finding ? (finding.evidence_status ?? null) : undefined}
        status={finding?.status}
        disposition={finding?.disposition}
        footer={
          finding ? (
            <FindingDecisionFooter
              disposition={finding.disposition}
              action={<FindingPdfButton findingId={finding.finding_id} />}
            />
          ) : undefined
        }
        onClick={handleOpen}
      />
      {output.occurrence_recorded && (
        <p role="note" className="text-xs text-muted-foreground">
          Seen again in this scan
          {(finding?.seen_count ?? output.seen_count)
            ? ` (${finding?.seen_count ?? output.seen_count} occurrences in project).`
            : "."}{" "}
          Recorded on the existing finding without overwriting it.
        </p>
      )}
      {queryFailed && (
        <p role="alert" className="text-xs text-muted-foreground">
          Saved report temporarily unavailable. Open the report to retry.
        </p>
      )}
      {hasEvidenceWarning && (
        <p role="note" className="text-xs text-amber-600 dark:text-amber-400">
          Evidence verification incomplete. Open the report for details.
        </p>
      )}
    </div>
  );
};

export const FindingToolHandler = memo(function FindingToolHandler({
  part,
  status,
}: {
  part: any;
  status: ChatStatus;
}) {
  const { toolCallId = "", state, input, output, errorText } = part;
  const result = (output?.result ?? output ?? {}) as FindingOutput;
  const target = input?.title || input?.target;

  if (state === "input-streaming") {
    return status === "streaming" ? (
      <ToolBlock
        icon={<ShieldAlert aria-hidden="true" />}
        action="Preparing vulnerability report"
        isShimmer={true}
      />
    ) : null;
  }

  if (state === "input-available") {
    return status === "streaming" ? (
      <ToolBlock
        icon={<ShieldAlert aria-hidden="true" />}
        action="Saving finding"
        target={target}
        isShimmer={true}
      />
    ) : null;
  }

  if (state === "output-error") {
    return isToolInputValidationError(errorText) ? (
      <ToolValidationErrorHandler
        toolType="tool-create_vulnerability_report"
        toolCallId={toolCallId}
        errorText={errorText}
      />
    ) : (
      <ToolErrorHandler
        content={createFindingFailureContent({
          toolCallId,
          reason: isInterruptedToolError(errorText) ? "interrupted" : "general",
        })}
      />
    );
  }

  if (state === "output-available") {
    if (result.success === false) {
      if (result.error !== "duplicate") {
        return (
          <ToolErrorHandler
            content={createFindingFailureContent({
              toolCallId,
              reason:
                result.error === "validation" &&
                result.validation_kind === "evidence"
                  ? "evidence"
                  : result.error === "validation" ||
                      result.error === "chat_not_found"
                    ? result.error
                    : "general",
            })}
          />
        );
      }

      return (
        <div className="max-w-xl space-y-2 rounded-xl border border-border bg-muted/20 p-3">
          <div className="flex items-center gap-2 text-sm font-medium">
            <CopyCheck className="size-4 shrink-0" aria-hidden="true" />
            Already reported
          </div>
          <p className="text-sm text-muted-foreground">
            This issue matches an existing finding in this chat. No duplicate
            was saved.
          </p>
          {result.duplicate_of && (
            <Link
              href={`/findings?finding=${encodeURIComponent(result.duplicate_of)}`}
              className="inline-flex rounded-md text-sm font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Open existing finding
            </Link>
          )}
        </div>
      );
    }

    if (
      result.success === true &&
      result.finding_id &&
      result.title &&
      result.target &&
      result.severity &&
      typeof result.cvss_score === "number"
    ) {
      return (
        <SavedFindingCard
          output={{
            warning: result.warning,
            finding_id: result.finding_id,
            title: result.title,
            target: result.target,
            endpoint: result.endpoint,
            severity: result.severity,
            cvss_score: result.cvss_score,
            occurrence_recorded: result.occurrence_recorded,
            seen_count: result.seen_count,
          }}
          toolCallId={toolCallId}
        />
      );
    }

    return (
      <ToolErrorHandler
        content={createFindingFailureContent({
          toolCallId,
          reason: "invalid_result",
        })}
      />
    );
  }

  return null;
});
