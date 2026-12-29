import type { LimitRescueRequest } from "@/types/chat";
import { memo, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { LOCAL_CONNECTION_LOST_FINISH_REASON } from "@/lib/chat/local-connection-stop";
import {
  BROWSER_HANDOFF_ABANDONED_FINISH_REASON,
  requiresManualAgentResume,
  type ManualAgentResumeFinishReason,
} from "@/lib/chat/manual-agent-resume";
import type { ChatStatus } from "@/types";
import { ChatMode } from "@/types/chat";
import { useDataStreamStatus } from "@/app/components/DataStreamProvider";
import { Button } from "@/components/ui/button";
import { AGENT_RUN_SPEND_CAP_FINISH_REASON } from "@/lib/chat/agent-run-spend-cap";
import {
  BUDGET_EXHAUSTION_FINISH_REASON,
  DOOM_LOOP_FINISH_REASON,
  STEP_LIMIT_FINISH_REASON,
  CLIENT_SAVED_FINISH_REASON,
  OUTPUT_LIMIT_FINISH_REASON,
  POST_SUMMARIZATION_INCOMPLETE_FINISH_REASON,
} from "@/lib/chat/stop-conditions";
import type { SelectedModel } from "@/types/chat";
import { BudgetExhaustedNotice } from "./BudgetExhaustedNotice";

// Each stop needs a person to resume it; the detail names what may not have
// survived. Streamed output can appear before its server save completes.
const MANUAL_RESUME_NOTICE_COPY: Record<
  ManualAgentResumeFinishReason,
  { reason: string; detail: string }
> = {
  [LOCAL_CONNECTION_LOST_FINISH_REASON]: {
    reason: "Run stopped: lost connection to the selected computer.",
    detail: "A command that was running may not have finished.",
  },
  [BROWSER_HANDOFF_ABANDONED_FINISH_REASON]: {
    reason: "Browser handoff ended before the Agent continued.",
    detail: "Browser actions, like signing in, may need to be repeated.",
  },
};

type LastSavedStep = "request" | "agent-progress" | "conversation";

const LAST_SAVED_STEP_COPY: Record<LastSavedStep, string> = {
  request:
    "Last visible: your request above. No Agent result is shown for this turn.",
  "agent-progress": "Last visible: Agent progress shown above.",
  conversation: "Last visible: the conversation shown above.",
};

interface FinishReasonNoticeProps {
  finishReason?: string;
  continueDisabledReason?: string;
  /**
   * The computer this run stopped on is selected and connected again. Here
   * Resume is the user's action; the server's one automatic continuation
   * (HAC-275, test arm) shows its own notice and disables this button.
   */
  stoppedComputerReconnected?: boolean;
  /**
   * The server will continue this stop by itself if its computer comes back
   * without restarting the app, unless the user acts first.
   */
  stoppedRunAutoContinues?: boolean;
  status?: ChatStatus;
  mode?: ChatMode;
  lastSavedStep?: LastSavedStep;
  agentRunSpendCapPremiumContinuationAllowed?: boolean;
  onContinue?: (
    selectedModelOverride?: SelectedModel,
    limitRescue?: LimitRescueRequest,
  ) => void | Promise<void>;
}

export const FinishReasonNotice = memo(function FinishReasonNotice({
  finishReason,
  mode,
  onContinue,
  continueDisabledReason,
  stoppedComputerReconnected,
  stoppedRunAutoContinues,
  status,
  lastSavedStep = "conversation",
}: FinishReasonNoticeProps) {
  const { isAutoResuming, isAutoContinuing } = useDataStreamStatus();
  const pendingRef = useRef(false);
  const disabledReasonId = useId();
  const [pending, setPending] = useState(false);
  const resume = async (
    selectedModelOverride?: SelectedModel,
    limitRescue?: LimitRescueRequest,
  ) => {
    if (!onContinue || pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    try {
      if (limitRescue) await onContinue(selectedModelOverride, limitRescue);
      else await onContinue(selectedModelOverride);
    } catch {
      toast.error("Could not resume. Your saved progress is still available.");
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  if (!finishReason) return null;

  if (requiresManualAgentResume(finishReason)) {
    if (status === "streaming") return null;
    const copy = MANUAL_RESUME_NOTICE_COPY[finishReason];
    const disabledReason =
      continueDisabledReason ||
      (mode === "ask" ? "Switch to Agent to resume." : undefined);
    const resuming = pending || status === "submitted";
    const lostConnection = finishReason === LOCAL_CONNECTION_LOST_FINISH_REASON;
    const computerBack =
      lostConnection && stoppedComputerReconnected === true && !disabledReason;
    // Until its computer returns, this stop continues without the user.
    const continuesWhenBack =
      lostConnection && !computerBack && stoppedRunAutoContinues === true;
    return (
      <div className="mt-2 w-full" role="status" aria-live="polite">
        <div className="bg-muted text-muted-foreground rounded-lg px-3 py-2 border border-border flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0 flex-1 basis-60">
            <p className="font-medium text-foreground">
              {computerBack
                ? "Your computer is back. Resume to continue this run."
                : continuesWhenBack
                  ? "Lost connection to the selected computer. If it reconnects without restarting the app, this run continues automatically."
                  : copy.reason}
            </p>
            <p className="mt-0.5 text-sm">
              {LAST_SAVED_STEP_COPY[lastSavedStep]} Only work still visible
              after reload is confirmed saved. {copy.detail}
            </p>
            {disabledReason && (
              <p id={disabledReasonId} className="mt-1 text-sm text-foreground">
                {disabledReason}
              </p>
            )}
          </div>
          {onContinue && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-w-26 text-foreground"
              disabled={!!disabledReason || resuming}
              aria-busy={resuming}
              aria-describedby={disabledReason ? disabledReasonId : undefined}
              onClick={() => void resume()}
            >
              {resuming ? "Resuming…" : "Resume"}
            </Button>
          )}
        </div>
      </div>
    );
  }

  if (isAutoContinuing) {
    return (
      <div className="mt-2 w-full" role="status" aria-live="polite">
        <div className="bg-muted text-muted-foreground rounded-lg px-3 py-2 border border-border">
          Continuing automatically…
        </div>
      </div>
    );
  }

  if (isAutoResuming) return null;

  if (finishReason === BUDGET_EXHAUSTION_FINISH_REASON) {
    // A manual attempt goes through normal server admission and resumes the
    // existing task. It does not regenerate completed work or bypass billing.
    return (
      <BudgetExhaustedNotice
        onContinue={onContinue ? resume : undefined}
        pending={pending}
        mode={mode}
      />
    );
  }

  const getNoticeContent = () => {
    if (finishReason === DOOM_LOOP_FINISH_REASON) {
      return (
        <>
          Agent stopped after repeating work without progress. Send a new
          instruction to change the approach.
        </>
      );
    }

    if (
      finishReason === STEP_LIMIT_FINISH_REASON ||
      finishReason === "tool-calls"
    ) {
      return (
        <>Reached the step limit for this turn. Completed work was saved.</>
      );
    }

    if (finishReason === CLIENT_SAVED_FINISH_REASON) {
      return <>Agent stopped unexpectedly. Saved progress is available.</>;
    }

    if (finishReason === "timeout" || finishReason === "preemptive-timeout") {
      return (
        <>Reached the time limit for this turn. Completed work was saved.</>
      );
    }

    if (finishReason === OUTPUT_LIMIT_FINISH_REASON) {
      return (
        <>
          The response reached its output limit before finishing. Continue to
          resume where it stopped; completed work was saved.
        </>
      );
    }

    if (finishReason === "context-limit") {
      return (
        <>
          Reached the context limit for this conversation. Completed work was
          saved.
        </>
      );
    }

    if (finishReason === POST_SUMMARIZATION_INCOMPLETE_FINISH_REASON) {
      return (
        <>Paused after compacting the conversation. Completed work was saved.</>
      );
    }

    if (finishReason === AGENT_RUN_SPEND_CAP_FINISH_REASON) {
      return <>Paused at a per-run spending cap.</>;
    }

    return null;
  };

  const content = getNoticeContent();

  if (!content) return null;

  // Replaying an unchanged request can restart the cycle that was just halted.
  const showContinue = !!onContinue && finishReason !== DOOM_LOOP_FINISH_REASON;
  const continueButtonLabel =
    finishReason === CLIENT_SAVED_FINISH_REASON ? "Resume task" : "Continue";

  return (
    <div className="mt-2 w-full" role="status">
      <div className="bg-muted text-muted-foreground rounded-lg px-3 py-2 border border-border flex items-center justify-between gap-3 flex-wrap">
        <span>{content}</span>
        {showContinue && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={
              pending || !!continueDisabledReason || status === "submitted"
            }
            onClick={() => void resume()}
          >
            {pending ? "Resuming…" : continueButtonLabel}
          </Button>
        )}
      </div>
    </div>
  );
});
