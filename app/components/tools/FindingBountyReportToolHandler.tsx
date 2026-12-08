"use client";

import Link from "next/link";
import { memo } from "react";
import { ArrowUpRight, FileText } from "lucide-react";
import type { ChatStatus, SidebarToolError } from "@/types/chat";
import ToolBlock from "@/components/ui/tool-block";
import { ToolErrorHandler } from "./ToolErrorHandler";

/** Fixed copy per error code; the tool's message and input are never shown. */
const FAILURES: Record<string, string> = {
  unavailable: "Bug bounty reports aren't available for this account.",
  not_found: "The finding isn't available in this chat.",
  conflict: "The finding changed after the Agent read it. No report was saved.",
  invalid:
    "The report didn't meet the requirements, such as an exploit step. Nothing was saved.",
  too_large: "The report was too large to save.",
};

function failureContent(toolCallId: string, error: unknown): SidebarToolError {
  const reason = typeof error === "string" ? error : "";
  return {
    kind: "tool-error",
    errorKind:
      reason === "not_found"
        ? "not_found"
        : reason in FAILURES
          ? "validation"
          : "execution",
    isExecuting: false,
    toolName: "Bug bounty report",
    toolCallId,
    action: "Bug bounty report wasn't saved",
    title: "The bug bounty report wasn't saved",
    summary:
      FAILURES[reason] ??
      "The report couldn't be saved because of a temporary error.",
    nextStep: "Ask the Agent to write the report again.",
  };
}

type Check = { status?: unknown };

export const FindingBountyReportToolHandler = memo(
  function FindingBountyReportToolHandler({
    part,
    status,
  }: {
    part: any;
    status: ChatStatus;
  }) {
    const { toolCallId = "", state, input, output } = part;
    const result = output?.result ?? output;
    const icon = <FileText aria-hidden="true" />;

    if (state === "input-streaming" || state === "input-available")
      return status === "streaming" ? (
        <ToolBlock icon={icon} action="Writing bug bounty report" isShimmer />
      ) : null;
    if (
      state === "output-error" ||
      (state === "output-available" && result?.success !== true)
    )
      return (
        <ToolErrorHandler
          content={failureContent(
            toolCallId,
            state === "output-error" ? undefined : result?.error,
          )}
        />
      );
    if (state !== "output-available") return null;

    const version = Number.isInteger(result.version) ? result.version : null;
    const checks: Check[] = Array.isArray(result.checks) ? result.checks : [];
    const passing = checks.filter((check) => check.status === "pass").length;
    const blocked = result.can_export !== true;
    const findingId =
      typeof input?.finding_id === "string" ? input.finding_id : null;
    const href = findingId
      ? `/findings/bounty-report?finding=${encodeURIComponent(findingId)}${
          version ? `&version=${version}` : ""
        }`
      : null;

    return (
      <div className="space-y-2">
        <ToolBlock
          icon={icon}
          action="Bug bounty report saved"
          target={version ? `Version ${version}` : undefined}
        />
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-border px-3 py-2.5 text-sm">
          <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
            <span
              className={`size-2 shrink-0 rounded-full ${blocked ? "bg-amber-500" : "bg-emerald-500"}`}
              aria-hidden="true"
            />
            <span className="min-w-0">
              {checks.length > 0 ? (
                <span className="font-medium text-foreground">
                  {passing} of {checks.length} checks pass
                </span>
              ) : null}
              {checks.length > 0 ? " · " : null}
              {blocked
                ? "Review the report before you copy or download it."
                : "Ready to copy or download."}
            </span>
          </span>
          {href ? (
            <Link
              href={href}
              className="inline-flex shrink-0 items-center gap-1 rounded text-sm font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Open report
              <ArrowUpRight
                className="size-3.5 text-muted-foreground"
                aria-hidden="true"
              />
            </Link>
          ) : null}
        </div>
      </div>
    );
  },
);
