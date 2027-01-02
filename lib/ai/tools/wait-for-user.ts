import { wait } from "@trigger.dev/sdk";
import { tool } from "ai";
import { z } from "zod";

import { userInputQuestionsSchema } from "@/lib/chat/user-input-questions";

import type { ToolContext } from "@/types";
import { completeWaitOnStop } from "@/lib/ai/tools/utils/wait-for-user-stop";
import { setActiveAgentUserWait } from "@/lib/db/agent-user-wait";
import { phLogger } from "@/lib/posthog/server";

type UserReply = {
  chatId: string;
  userId: string;
  runId: string;
  toolCallId: string;
  replyId: string;
  text: string;
  submittedAt?: number;
};

/** Where an acquired wait failed. Closed values only: never error or reply data. */
type WaitFailureStage =
  | "setup"
  | "original_wait"
  | "resume"
  | "invalid_reply"
  | "revalidation"
  | "release";

/** The resume check that was running when revalidation threw. Closed values only. */
export type WaitRevalidationCheck =
  | "suspension"
  | "entitlement_read"
  | "entitlement_mismatch"
  | "chat_read"
  | "chat_mismatch"
  | "extra_usage"
  | "model_authorization"
  | "capacity"
  | "free_monthly_limit"
  | "free_run_lock";

export const createWaitForUserTool = (
  context: ToolContext,
  options: {
    /**
     * The run's first product stop. Not the model request signal: a provider
     * deadline must not cancel a wait for the user.
     */
    signal?: AbortSignal;
    beforeSuspend?: () => Promise<void>;
    /** Best-effort hook run right before Trigger suspends (e.g. shorten idle cloud lease). */
    onWaitSuspend?: () => Promise<void>;
    /** Paired cleanup hook run as soon as the wait settles or aborts. */
    onWaitResume?: () => void;
    pauseActiveTime?: () => void;
    resumeActiveTime?: () => void;
    abortRun?: (outcome: "timed_out" | "failed") => void;
    /** Calls `markCheck` as each check starts, so a failure names its gate. */
    revalidateAfterSuspend?: (
      toolCallId: string,
      markCheck: (check: WaitRevalidationCheck) => void,
    ) => Promise<void>;
    /** The user's accepted answer, in their own words, with its submission time. */
    onReply?: (text: string, submittedAt?: number) => void;
  } = {},
) =>
  tool({
    description:
      "Pause this interactive Agent run until the user replies in this chat. Provide questions to show an interactive question panel. Give each question a stable unique id, short header, question text, and options with unique values and concise labels/descriptions. Use multiSelect for multiple choices; custom answers are allowed unless allowCustomAnswer is false. Use an empty options array for free-text questions. For a simple prose-only question, write it as assistant text and omit questions. Use it only when you cannot make useful progress without the user's answer. The current run resumes with that reply in the tool result. Do not use it to narrate progress, wait for delegated agents, or end a finished task. The reply may arrive after some time; Do not repeat a structured question in ordinary assistant text.",
    inputSchema: z.object({ questions: userInputQuestionsSchema.optional() }),
    execute: async (input, execution) => {
      const runId = context.triggerRunId;
      if (!runId) {
        return {
          success: false,
          error: "wait_for_user requires a durable interactive Agent run.",
        };
      }
      const identity = {
        chatId: context.chatId,
        userId: context.userID,
        runId,
        toolCallId: execution.toolCallId,
      };
      // A failure that lands after the first stop must not replace its reason.
      const firstStopOr = (error: unknown): never => {
        options.signal?.throwIfAborted();
        throw error;
      };
      options.signal?.throwIfAborted();
      const token = await wait
        .createToken({
          idempotencyKey: `agent-user-wait:${runId}:${execution.toolCallId}`,
          // Leave time for the run's final answer and cleanup before Trigger's
          // four-hour maxDuration expires.
          timeout: "3h",
        })
        .catch(firstStopOr);
      options.signal?.throwIfAborted();
      const acquired = await setActiveAgentUserWait({
        ...identity,
        tokenId: token.id,
        ...(input.questions ? { questions: input.questions } : {}),
      }).catch(firstStopOr);
      if (acquired !== "acquired") {
        options.signal?.throwIfAborted();
        return {
          success: false,
          error:
            acquired === "busy"
              ? "Another user reply is already pending in this chat."
              : "This Agent run is no longer active in the chat.",
        };
      }

      let activeTimePaused = false;
      let waitLeaseSuspended = false;
      let waitFailed = false;
      // Timeout and mismatch results abort the run themselves; only a reply
      // can still be overtaken by a product stop during the release below.
      let replied = false;
      let stage: WaitFailureStage = "setup";
      let revalidationCheck: WaitRevalidationCheck | undefined;
      // Call before abortRun("failed"), which aborts the same signal. An earlier
      // stop already explains the run's end, so it is not a wait failure.
      const reportFailure = (failureStage: WaitFailureStage) => {
        if (options.signal?.aborted) return;
        try {
          phLogger.event("agent_wait_for_user_failed", {
            userId: context.userID,
            chat_id: context.chatId,
            trigger_run_id: runId,
            version: 1,
            failure_stage: failureStage,
            ...(failureStage === "revalidation" && revalidationCheck
              ? { revalidation_check: revalidationCheck }
              : {}),
          });
        } catch {
          // A diagnostic must not affect the failure, its abort or the release.
        }
      };
      try {
        // A stop while acquiring must not park; finally releases the slot.
        options.signal?.throwIfAborted();
        phLogger.event("agent_wait_for_user_started", {
          userId: context.userID,
          chat_id: context.chatId,
          trigger_run_id: runId,
        });
        await options.beforeSuspend?.();
        options.signal?.throwIfAborted();
        options.pauseActiveTime?.();
        activeTimePaused = true;
        options.signal?.throwIfAborted();
        if (options.onWaitSuspend) {
          waitLeaseSuspended = true;
          try {
            await options.onWaitSuspend();
          } catch {
            // Best-effort lease shortening must never block waiting for the user.
          }
          options.signal?.throwIfAborted();
        }
        // Always await this original waiter: the SDK releases its wait guard
        // and usage pause only when it settles. A stop completes this token so
        // the waiter can settle, then the first stop reason wins over any
        // reply, timeout or SDK error without reading the output.
        stage = "original_wait";
        const waiting = wait.forToken<UserReply>(token);
        let originalWaitSettled = false;
        // A stopped wait's completion receipt, recorded once the request
        // finishes, even while the original waiter is still pending. An
        // accepted completion is not proof that the waiter woke up.
        const stopCompletion = completeWaitOnStop(
          options.signal,
          token,
          (report) =>
            phLogger.event("agent_wait_for_user_stop_completion", {
              userId: context.userID,
              chat_id: context.chatId,
              trigger_run_id: runId,
              version: 1,
              completion_outcome: report.outcome,
              http_status: report.httpStatus,
              elapsed_ms: report.elapsedMs,
              abort_source: report.abortSource,
              original_wait_settled_at_receipt: originalWaitSettled,
            }),
        );
        let result: Awaited<typeof waiting>;
        try {
          result = await waiting;
        } finally {
          originalWaitSettled = true;
          await stopCompletion.settle();
        }
        stage = "resume";
        const receivedAt = Date.now();
        options.resumeActiveTime?.();
        activeTimePaused = false;
        if (waitLeaseSuspended) {
          waitLeaseSuspended = false;
          options.onWaitResume?.();
        }
        options.signal?.throwIfAborted();
        if (!result.ok) {
          options.abortRun?.("timed_out");
          return {
            success: false,
            wait_outcome: "timed_out",
            error: "The user did not reply before this wait expired.",
          };
        }
        stage = "invalid_reply";
        const reply = result.output;
        if (
          reply.chatId !== identity.chatId ||
          reply.userId !== identity.userId ||
          reply.runId !== identity.runId ||
          reply.toolCallId !== identity.toolCallId ||
          typeof reply.text !== "string" ||
          !reply.text.trim()
        ) {
          reportFailure(stage);
          options.abortRun?.("failed");
          return {
            success: false,
            error: "The reply did not match this Agent wait.",
          };
        }
        // Before the checks: an approval review running now must see it. A
        // failed check stops the run.
        const replySubmittedAt =
          typeof reply.submittedAt === "number" &&
          Number.isFinite(reply.submittedAt)
            ? reply.submittedAt
            : receivedAt;
        options.onReply?.(reply.text, replySubmittedAt);
        stage = "revalidation";
        await options.revalidateAfterSuspend?.(
          execution.toolCallId,
          (check) => {
            revalidationCheck = check;
          },
        );
        // Every check passed: a later failure belongs to none of them.
        revalidationCheck = undefined;
        options.signal?.throwIfAborted();
        phLogger.event("agent_wait_for_user_resumed", {
          userId: context.userID,
          chat_id: context.chatId,
          trigger_run_id: runId,
        });
        replied = true;
        return {
          success: true,
          wait_outcome: "message_arrived",
          reply: reply.text,
          note: "The user replied in this chat. Continue the same task using this answer.",
        };
      } catch (error) {
        waitFailed = true;
        // Read the first stop before abortRun, which aborts the same signal.
        const thrown = options.signal?.aborted ? options.signal.reason : error;
        reportFailure(stage);
        options.abortRun?.("failed");
        throw thrown;
      } finally {
        if (waitLeaseSuspended) {
          waitLeaseSuspended = false;
          options.onWaitResume?.();
        }
        if (activeTimePaused) options.resumeActiveTime?.();
        // A delivered reply must release its slot before another question can
        // acquire it. Every retry retains the run/tool fence; "stale" is safe
        // when cancellation or a newer wait already removed our ownership.
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await setActiveAgentUserWait(identity);
            break;
          } catch {
            if (attempt === 2) {
              if (!waitFailed) {
                // A timeout or mismatch already ended the run without a reply.
                if (replied) {
                  options.signal?.throwIfAborted();
                  reportFailure("release");
                }
                options.abortRun?.("failed");
                throw new Error("Could not release the Agent reply wait");
              }
              // Preserve the original failure. Terminal run cleanup will also
              // retry clearing this wait with the expected run identity.
              break;
            }
            await new Promise((resolve) =>
              setTimeout(resolve, 250 * (attempt + 1)),
            );
          }
        }
        if (replied) options.signal?.throwIfAborted();
      }
    },
  });
