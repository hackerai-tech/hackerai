"use client";

import { Globe } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { CloudTaskNetworkController } from "@/app/hooks/useCloudTaskNetwork";
import { cn } from "@/lib/utils";

const BUTTON_CLASS =
  "h-11 flex-1 rounded-[10px] @min-[480px]:h-8 @min-[480px]:flex-none @min-[480px]:rounded-lg";

/**
 * Asks before a task set to "Ask first" connects to a new site (HAC-361).
 * Separate from command and tool approvals.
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
  } = controller;

  if (pendingApproval?.status !== "pending") return null;

  const decide = (decision: "approve" | "deny") =>
    void submitApprovalDecision(pendingApproval.requestId, decision);

  return (
    <div
      role="region"
      aria-label="Internet access request"
      data-testid="cloud-task-network-approval-prompt"
      // Solid: the card floats over chat text while the Agent works.
      className="@container mb-2 rounded-[22px] border border-black/8 bg-input-chat px-4 py-3 dark:border-border"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-3">
        <Globe
          aria-hidden
          className="mt-0.5 size-4 shrink-0 self-start text-amber-600 dark:text-amber-400"
        />
        <div className="min-w-0 flex-1 text-sm leading-5 [overflow-wrap:anywhere]">
          <p className="font-medium">
            Let Agent connect to {pendingApproval.destination}?
          </p>
          <p className="text-muted-foreground">{pendingApproval.reason}</p>
          {decisionError && (
            <p role="alert" className="mt-1 text-destructive">
              {decisionError}
            </p>
          )}
        </div>
        <div className="flex w-full gap-2 @min-[480px]:w-auto">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={BUTTON_CLASS}
            disabled={submittingDecision}
            onClick={() => decide("deny")}
          >
            Don’t allow
          </Button>
          <Button
            type="button"
            size="sm"
            className={cn(
              BUTTON_CLASS,
              "bg-foreground text-background hover:bg-foreground/90",
            )}
            disabled={submittingDecision}
            onClick={() => decide("approve")}
          >
            Allow
          </Button>
        </div>
      </div>
    </div>
  );
}
