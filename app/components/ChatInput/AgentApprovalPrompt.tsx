"use client";

import { useCallback, useId, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  Hand,
  Info,
  LoaderCircle,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";

import { AGENT_PERMISSION_MODE_LABELS } from "@/app/components/AgentPermissionSelector";
import {
  type ActiveAgentToolApprovalRequest,
  useAgentApproval,
} from "@/app/contexts/AgentApprovalContext";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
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
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { deriveAgentApprovalTargetGrant } from "@/lib/chat/agent-approval-grants";
import type { AgentPermissionMode } from "@/types";

type AgentApprovalPromptProps = {
  request: ActiveAgentToolApprovalRequest;
  /** The composer selector's mode, which applies to the next message. */
  selectedPermissionMode?: AgentPermissionMode;
  /**
   * False while the request lacks its server record, which alone says
   * whether it is a host safety check that the worker approves only once.
   */
  canOfferReusableApproval?: boolean;
  hasConnectionError?: boolean;
  onRetryConnection?: () => void;
  onStop: () => void;
};

const getApprovalCategory = (request: ActiveAgentToolApprovalRequest) => {
  const action =
    request.operation === "terminal_execute"
      ? "Terminal command"
      : request.operation === "terminal_interact"
        ? "Terminal access"
        : request.kind === "file"
          ? "File change"
          : request.kind === "terminal"
            ? "Terminal command"
            : "Agent action";
  return request.sourceAgentName
    ? `${request.sourceAgentName} · ${action}`
    : action;
};

const HIDDEN_CHARACTER =
  /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Zl}\p{Zp}]|(?!\u0020)\p{Zs}/gu;

/**
 * Shows invisible, direction-changing and unusual space characters as their
 * code units so they cannot disguise what is being approved. Line breaks and
 * tabs stay literal to keep a multi-line action readable. Display only: the
 * submitted target and grants are unchanged.
 */
const revealHiddenCharacters = (value: string): string =>
  value.replace(HIDDEN_CHARACTER, (character) =>
    character === "\n" || character === "\t"
      ? character
      : character
          .split("")
          .map(
            (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
          )
          .join(""),
  );

const getReusableApprovalDescription = (
  grant: NonNullable<ReturnType<typeof deriveAgentApprovalTargetGrant>>,
): string => {
  if (grant.kind === "terminal_command") {
    // JSON leaves some invisible characters literal, so reveal them in the
    // selected scope too. Submitted argv stays unchanged.
    const displayedArgv = `[${grant.argv
      .map((argument) => {
        const escaped = revealHiddenCharacters(JSON.stringify(argument));
        // Isolate each argument so natural RTL text cannot reorder neighbors.
        return `\u2068${escaped}\u2069`;
      })
      .join(",")}]`;
    return `Commands starting with ${displayedArgv}, with any following arguments`;
  }
  if (grant.kind === "terminal_interaction") {
    return `${grant.action} actions in this terminal session`;
  }
  return `Changes to ${grant.path}`;
};

const formatRiskCategory = (value: string): string =>
  value.replaceAll("_", " ");

const normalizeApprovalText = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const isGenericActionEcho = (purpose: string, target: string): boolean => {
  const normalizedPurpose = normalizeApprovalText(purpose);
  const normalizedTarget = normalizeApprovalText(target);
  if (!normalizedPurpose || !normalizedTarget) return false;
  if (normalizedPurpose === normalizedTarget) return true;

  const targetPrefix = normalizedTarget.split(" ").slice(0, 2).join(" ");
  const removableTargets = [normalizedTarget, targetPrefix].filter(
    (value, index, values) =>
      value.length >= 3 && values.indexOf(value) === index,
  );
  const genericWrapper =
    /^(?:(?:the )?user (?:requested|asked for|asked to|wants to) )?(?:(?:the )?(?:execution|execution of|running|run|to run|to execute|execute) )?(?:the )?command$/;

  return removableTargets.some((candidate) =>
    genericWrapper.test(
      normalizedPurpose.replace(candidate, " ").replace(/\s+/g, " ").trim(),
    ),
  );
};

export const getApprovalPurpose = (
  request: Pick<
    ActiveAgentToolApprovalRequest,
    "detail" | "justification" | "target"
  >,
): string => {
  const target = request.target?.trim() ?? "";
  const purpose = request.justification?.trim() ?? "";

  if (purpose) {
    return target && isGenericActionEcho(purpose, target) ? "" : purpose;
  }

  // Generic fallback copy adds noise when the exact action is already visible.
  return target ? "" : (request.detail?.trim() ?? "");
};

export function AgentApprovalPrompt({
  request,
  selectedPermissionMode,
  canOfferReusableApproval = true,
  hasConnectionError = false,
  onRetryConnection,
  onStop,
}: AgentApprovalPromptProps) {
  const { session, sendToolApproval, toolApprovalSendStates } =
    useAgentApproval();
  const sendState = toolApprovalSendStates[request.approvalId] ?? "idle";
  const isSending = sendState === "sending";
  const isApproved = sendState === "approved";
  const isDenied = sendState === "denied";
  const isSettled = isApproved || isDenied;
  const hasSessionCredentials = Boolean(
    session?.sessionId.trim() && session.publicAccessToken.trim(),
  );
  const canSubmit = hasSessionCredentials && !isSending && !isSettled;
  // A host safety check is always approved once; the worker ignores reuse.
  const targetGrant =
    canOfferReusableApproval && !request.isHostSafetyCheck
      ? deriveAgentApprovalTargetGrant(request)
      : null;
  const reusableApprovalLabel =
    targetGrant?.kind === "terminal_interaction"
      ? "Allow for this run"
      : "Allow this conversation";
  const reusableApprovalDescription = targetGrant
    ? getReusableApprovalDescription(targetGrant)
    : "";
  const hasLongScope = reusableApprovalDescription.length > 320;
  const [openScopeKey, setOpenScopeKey] = useState<string | null>(null);
  const scopeReviewKey = JSON.stringify([
    request.approvalId,
    request.toolCallId,
    request.target,
    targetGrant?.targetPrefix,
  ]);
  const isScopeReviewOpen = openScopeKey === scopeReviewKey && canSubmit;
  const scopeRef = useRef<HTMLPreElement>(null);
  const optionsRef = useRef<HTMLButtonElement>(null);
  const approvalTarget = request.target?.trim() ?? "";
  const purpose = getApprovalPurpose(request);
  // A run keeps the mode it started with; the selector only affects the next
  // message. Older approvals without a recorded run mode show no notice.
  const runModeMismatch =
    request.runPermissionMode &&
    selectedPermissionMode &&
    !request.isHostSafetyCheck &&
    request.runPermissionMode !== selectedPermissionMode
      ? {
          runLabel: AGENT_PERMISSION_MODE_LABELS[request.runPermissionMode],
          selectedLabel: AGENT_PERMISSION_MODE_LABELS[selectedPermissionMode],
        }
      : null;
  const runModeNoticeTitleId = useId();

  const submitApproval = useCallback(
    async (reuseForConversation: boolean) => {
      if (!canSubmit) return;
      try {
        await sendToolApproval({
          approvalId: request.approvalId,
          toolCallId: request.toolCallId,
          decision: "approve",
          ...(reuseForConversation && targetGrant
            ? {
                grant: "target_prefix",
                targetPrefix: targetGrant.targetPrefix,
                targetKind: targetGrant.kind,
              }
            : {}),
        });
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : "Failed to send approval response.",
        );
      }
    },
    [
      canSubmit,
      request.approvalId,
      request.toolCallId,
      sendToolApproval,
      targetGrant,
    ],
  );

  const denyApproval = useCallback(async () => {
    if (!canSubmit) return;
    try {
      await sendToolApproval({
        approvalId: request.approvalId,
        toolCallId: request.toolCallId,
        decision: "deny",
      });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to send approval response.",
      );
    }
  }, [canSubmit, request.approvalId, request.toolCallId, sendToolApproval]);

  const allowLabel = isApproved
    ? "Approved"
    : isDenied
      ? "Denied"
      : isSending
        ? "Sending..."
        : "Allow once";

  return (
    <>
      <form
        aria-busy={isSending}
        className="order-2 flex min-h-0 min-w-0 flex-col gap-4 overflow-y-auto rounded-[22px] border border-black/8 bg-input-chat px-4 py-4 shadow-[0px_12px_32px_0px_rgba(0,0,0,0.02)] dark:border-border sm:order-1 sm:px-5 sm:py-5"
        onSubmit={(event) => {
          event.preventDefault();
          void submitApproval(false);
        }}
        data-testid="agent-approval-prompt"
      >
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
          <Hand className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">
            {getApprovalCategory(request)}
          </span>
        </div>

        <div className="-mt-1.5 min-w-0 space-y-1.5">
          <div className="text-base font-semibold leading-6 text-foreground sm:text-[17px]">
            {request.title}
          </div>
          {purpose ? (
            <p dir="auto" className="text-[15px] leading-6 text-foreground/80">
              {purpose}
            </p>
          ) : null}
        </div>

        {approvalTarget ? (
          <pre
            aria-label="Exact action"
            className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-2xl bg-black/5 px-4 py-3 font-mono text-sm leading-6 text-foreground/80 dark:bg-white/5"
            data-testid="agent-approval-target"
          >
            <code translate="no">
              {revealHiddenCharacters(request.target ?? "")}
            </code>
          </pre>
        ) : null}

        {request.autoReview?.rolloutPhase === "enforce" ? (
          <div
            className="rounded-2xl border border-black/8 bg-black/[0.025] px-4 py-3 dark:border-white/10 dark:bg-white/[0.03]"
            data-testid="agent-auto-review-summary"
          >
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
              <span>
                {request.autoReview.failureClass
                  ? "Couldn’t approve this automatically"
                  : "This action needs your approval"}
              </span>
            </div>
            <p
              dir="auto"
              className="mt-1 text-sm leading-5 text-muted-foreground"
            >
              {request.autoReview.rationale}
            </p>
            <div className="mt-1 text-xs capitalize text-muted-foreground/80">
              Risk: {formatRiskCategory(request.autoReview.riskCategory)}
            </div>
          </div>
        ) : null}

        {runModeMismatch ? (
          <div
            role="note"
            aria-labelledby={runModeNoticeTitleId}
            className="flex flex-col gap-2.5 rounded-2xl border border-black/8 bg-black/[0.025] px-4 py-3 dark:border-white/10 dark:bg-white/[0.03] sm:flex-row sm:items-center sm:gap-3 sm:pr-3"
            data-testid="agent-approval-run-mode-notice"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <p
                  id={runModeNoticeTitleId}
                  className="text-sm font-medium leading-5 text-foreground"
                >
                  This run is using {runModeMismatch.runLabel}
                </p>
                <p className="text-pretty text-sm leading-5 text-muted-foreground">
                  {runModeMismatch.selectedLabel} applies to new messages. Stop
                  the agent and resend to use it.
                </p>
              </div>
            </div>
            {/* The composer and its stop control are hidden while this card
                is shown. Without credentials the row below already has Stop. */}
            {hasSessionCredentials ? (
              <Button
                type="button"
                variant="outline"
                className="h-10 w-full rounded-full bg-transparent shadow-none sm:h-8 sm:w-auto"
                onClick={onStop}
              >
                Stop agent
              </Button>
            ) : null}
          </div>
        ) : null}

        {!hasSessionCredentials ? (
          <div
            className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
            data-testid="agent-approval-connection-state"
          >
            <div
              className="flex min-w-0 items-start gap-2 text-sm text-muted-foreground"
              role={hasConnectionError ? "alert" : "status"}
            >
              {hasConnectionError && onRetryConnection ? (
                <AlertTriangle
                  className="mt-0.5 size-4 shrink-0"
                  aria-hidden="true"
                />
              ) : (
                <LoaderCircle
                  className="mt-0.5 size-4 shrink-0 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              )}
              <span>
                {hasConnectionError
                  ? "Could not reconnect to the Agent approval session."
                  : "Reconnecting to the Agent approval session..."}
              </span>
            </div>

            <div className="grid w-full grid-cols-1 gap-2 sm:w-auto sm:grid-cols-2">
              {hasConnectionError ? (
                <Button
                  type="button"
                  variant="outline"
                  className="w-full rounded-full bg-transparent shadow-none sm:w-auto"
                  onClick={onRetryConnection}
                >
                  Retry connection
                </Button>
              ) : null}
              <Button
                type="button"
                variant={hasConnectionError ? "destructive" : "outline"}
                className="w-full rounded-full shadow-none sm:w-auto"
                onClick={onStop}
              >
                Stop agent
              </Button>
            </div>
          </div>
        ) : (
          <div
            className="grid grid-cols-2 items-center gap-2 sm:flex sm:justify-end"
            data-testid="agent-approval-actions"
          >
            <Button
              type="button"
              variant="outline"
              disabled={!canSubmit}
              className="h-11 rounded-full bg-transparent shadow-none sm:h-9"
              onClick={() => void denyApproval()}
            >
              Deny
            </Button>

            <div className="flex min-w-0 items-center">
              <Button
                type="submit"
                disabled={!canSubmit}
                className={`h-11 min-w-0 flex-1 px-4 sm:h-9 sm:flex-none ${
                  targetGrant ? "rounded-l-full rounded-r-none" : "rounded-full"
                }`}
              >
                {allowLabel}
              </Button>

              {targetGrant ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      ref={optionsRef}
                      type="button"
                      disabled={!canSubmit}
                      className="h-11 rounded-l-none rounded-r-full border-l border-primary/15 px-3 sm:h-9 sm:px-2"
                      aria-label="More approval options"
                    >
                      <ChevronDown aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    side="top"
                    align="end"
                    sideOffset={6}
                    onCloseAutoFocus={(event) => {
                      if (isScopeReviewOpen) event.preventDefault();
                    }}
                    className="min-w-[min(14rem,calc(100vw-2rem))] max-w-[min(28rem,calc(100vw-2rem))] rounded-xl p-1.5"
                  >
                    <DropdownMenuItem
                      className="min-h-10 rounded-lg px-3 text-sm"
                      onSelect={() => void submitApproval(false)}
                    >
                      Allow once
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      translate="no"
                      className="min-h-10 flex-col items-start gap-1 rounded-lg px-3 text-sm"
                      aria-label={
                        hasLongScope
                          ? "View full scope"
                          : `${reusableApprovalLabel}: ${reusableApprovalDescription}`
                      }
                      onSelect={() => {
                        if (hasLongScope) setOpenScopeKey(scopeReviewKey);
                        else void submitApproval(true);
                      }}
                    >
                      <span>{reusableApprovalLabel}</span>
                      <span className="min-w-0 max-w-full whitespace-pre-wrap text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {hasLongScope
                          ? targetGrant.kind === "terminal_command"
                            ? `Command prefix with ${targetGrant.argv.length} ${targetGrant.argv.length === 1 ? "argument" : "arguments"}. Additional arguments allowed.`
                            : "Review the complete scope before allowing reuse."
                          : reusableApprovalDescription}
                      </span>
                      {hasLongScope ? (
                        <span className="text-xs underline">
                          View full scope
                        </span>
                      ) : null}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          </div>
        )}

        <span className="sr-only" role="status" aria-live="polite">
          {isSending
            ? "Sending approval response."
            : isApproved
              ? "Agent action approved."
              : isDenied
                ? "Agent action denied."
                : ""}
        </span>
      </form>
      <Dialog
        open={isScopeReviewOpen}
        onOpenChange={(open) => {
          if (!open) setOpenScopeKey(null);
        }}
      >
        <DialogContent
          className="flex max-h-[90dvh] flex-col overflow-y-auto"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            scopeRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            optionsRef.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Review approval scope</DialogTitle>
            <DialogDescription>
              {targetGrant?.kind === "terminal_command"
                ? "Future commands may start with this prefix and include any following arguments. Review the full scope before allowing reuse."
                : "Review the full scope before allowing future matching actions."}
            </DialogDescription>
          </DialogHeader>
          <pre
            ref={scopeRef}
            tabIndex={0}
            aria-label="Full approval scope"
            translate="no"
            className="min-h-0 max-h-[50dvh] shrink overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-3 font-mono text-sm [overflow-wrap:anywhere] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {reusableApprovalDescription}
          </pre>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="button"
              disabled={!canSubmit}
              onClick={() => void submitApproval(true)}
            >
              {reusableApprovalLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
