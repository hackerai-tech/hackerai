"use client";

import { Check, ShieldAlert, ThumbsDown, ThumbsUp, X } from "lucide-react";
import type { CloudTaskNetworkController } from "@/app/hooks/useCloudTaskNetwork";

/**
 * Inline approval prompt for `Ask before connecting` network expansion
 * requests on an isolated Cloud task (HAC-361).
 *
 * Strictly separate from `AgentApprovalPrompt` (command/tool approvals).
 * Shows requested destination, Agent's stated reason, isolated scope reminder,
 * and explicit Allow / Deny controls. Also renders the optional 10% sampled
 * post-task helpfulness yes/no check.
 */
export function CloudTaskNetworkApprovalPrompt({
  controller,
}: {
  controller: CloudTaskNetworkController;
}) {
  const {
    pendingApproval,
    submittingDecision,
    decisionError,
    submitApprovalDecision,
    helpfulnessEligible,
    submitHelpfulness,
    dismissHelpfulness,
  } = controller;

  if (!pendingApproval && !helpfulnessEligible) {
    return null;
  }

  return (
    <div className="space-y-2 px-3 pb-2">
      {pendingApproval && pendingApproval.status === "pending" && (
        <div
          role="region"
          aria-label="Task network access request"
          data-testid="cloud-task-network-approval-prompt"
          className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs shadow-xs"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <ShieldAlert
                size={16}
                className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400"
                aria-hidden
              />
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-foreground">
                  Allow outbound connection for this isolated task?
                </p>
                <p className="mt-1 text-muted-foreground">
                  Destination:{" "}
                  <code
                    data-testid="cloud-task-network-approval-destination"
                    className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground"
                  >
                    {pendingApproval.destination}
                  </code>
                </p>
                <p
                  data-testid="cloud-task-network-approval-reason"
                  className="mt-1 text-foreground/90"
                >
                  <span className="font-medium text-muted-foreground">
                    Reason:{" "}
                  </span>
                  {pendingApproval.reason}
                </p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  Applies to this isolated Cloud task only. Your shared
                  workspace policy stays unchanged, and denying keeps this
                  destination blocked.
                </p>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 sm:justify-start">
              <button
                type="button"
                data-testid="cloud-task-network-deny-button"
                disabled={submittingDecision}
                onClick={() =>
                  void submitApprovalDecision(pendingApproval.requestId, "deny")
                }
                className="inline-flex min-h-9 flex-1 items-center justify-center gap-1 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex-initial max-sm:min-h-11"
              >
                <X size={13} aria-hidden />
                Deny
              </button>
              <button
                type="button"
                data-testid="cloud-task-network-approve-button"
                disabled={submittingDecision}
                onClick={() =>
                  void submitApprovalDecision(
                    pendingApproval.requestId,
                    "approve",
                  )
                }
                className="inline-flex min-h-9 flex-1 items-center justify-center gap-1 rounded-lg bg-foreground px-3 py-1.5 text-xs font-medium text-background hover:bg-foreground/90 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex-initial max-sm:min-h-11"
              >
                <Check size={13} aria-hidden />
                {submittingDecision ? "Updating..." : "Allow for this task"}
              </button>
            </div>
          </div>

          {decisionError && (
            <p
              role="alert"
              className="mt-2 rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
            >
              {decisionError}
            </p>
          )}
        </div>
      )}

      {!pendingApproval && helpfulnessEligible && (
        <div
          role="region"
          aria-label="Task network feedback"
          data-testid="cloud-task-network-helpfulness-prompt"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs"
        >
          <span className="text-muted-foreground">
            Did this per-task network setting help you complete this task?
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="cloud-task-network-helpful-yes"
              onClick={() => void submitHelpfulness("yes")}
              className="inline-flex items-center gap-1 rounded border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
            >
              <ThumbsUp size={12} aria-hidden />
              Yes
            </button>
            <button
              type="button"
              data-testid="cloud-task-network-helpful-no"
              onClick={() => void submitHelpfulness("no")}
              className="inline-flex items-center gap-1 rounded border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
            >
              <ThumbsDown size={12} aria-hidden />
              No
            </button>
            <button
              type="button"
              aria-label="Dismiss feedback question"
              onClick={dismissHelpfulness}
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X size={12} aria-hidden />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
