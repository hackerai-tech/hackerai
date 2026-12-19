import { LOCAL_CONNECTION_LOST_FINISH_REASON } from "@/lib/chat/local-connection-stop";
import { BROWSER_HANDOFF_ABANDONED_FINISH_REASON } from "@/lib/ai/browser-handoff/constants";
import {
  OUTPUT_LIMIT_FINISH_REASON,
  STEP_LIMIT_FINISH_REASON,
  CLIENT_SAVED_FINISH_REASON,
  POST_SUMMARIZATION_INCOMPLETE_FINISH_REASON,
} from "@/lib/chat/stop-conditions";

export const getResumeSection = (
  finishReason?: string,
  resumeTrigger?: "manual" | "automatic",
): string => {
  if (finishReason === LOCAL_CONNECTION_LOST_FINISH_REASON) {
    const resumedBy =
      resumeTrigger === "automatic"
        ? "The same computer reconnected, so this run continued automatically from saved conversation progress. The user has not reviewed the stop."
        : "The user has now explicitly resumed from saved conversation progress.";
    return `<resume_context>
The previous Agent run stopped because its local computer connection was lost.
${resumedBy} Do not restart completed work.
A command that was running when the connection disappeared may have completed or may still be running. It also may have been terminated during a reload.
A missing process, lost tracking, partial output or an earlier completion claim cannot establish success. Only report success with a confirmed successful exit or a verified intended effect.
Follow the user's explicit instructions for interruption or reconnection, including any limits on further commands.
Inspect its saved output and current state before taking further action. Never replay an uncertain mutation automatically.
</resume_context>`;
  }
  if (finishReason === BROWSER_HANDOFF_ABANDONED_FINISH_REASON) {
    return `<resume_context>
The previous Agent run paused for browser takeover, and nobody returned control in time, so it stopped with its progress saved.
Follow the latest user request. If it resumes the task, continue from saved messages, tool results, todos and files without repeating completed work.
First inspect the current state: read any saved takeover notes, check workspace files, and take a fresh snapshot of any browser page you still need. The previous browser may have been closed.
Treat any action without a confirmed result as uncertain; verify its effect before deciding whether to repeat it.
If the next step needs the user in the browser again (for example sign-in, MFA or a CAPTCHA), request a new handoff and wait for the user instead of working around it.
</resume_context>`;
  }
  if (
    finishReason === STEP_LIMIT_FINISH_REASON ||
    finishReason === "tool-calls"
  ) {
    return `<resume_context>
Your previous response was interrupted during tool calls before completing the user's original request. \
The last user message in the conversation history contains the original task you were working on. \
If the user says "continue" or similar, resume executing that original task exactly where you left off. \
Follow through on the last user command autonomously without restarting or asking for direction.
</resume_context>`;
  } else if (finishReason === OUTPUT_LIMIT_FINISH_REASON) {
    return `<resume_context>
Your previous response was interrupted because it reached this turn's output token limit. \
The conversation was cut off mid-generation. If the user says "continue" or similar, seamlessly continue \
from where you left off. Pick up the thought, explanation, or task execution exactly where it stopped \
without repeating what was already said or restarting from the beginning. IMPORTANT: Divide your response \
into separate steps to avoid triggering the output limit again. Be more concise and focus on completing \
one step at a time rather than trying to output everything at once.
</resume_context>`;
  } else if (finishReason === "context-limit") {
    return `<resume_context>
Your previous response was stopped because the conversation's accumulated token usage exceeded \
the context limit, even after earlier messages were summarized. The context has been condensed \
but you may be missing details from the earlier conversation. If the user says "continue" or similar, \
resume the task where you left off. Do not restart the original task or repeat completed tool work. \
First inspect the latest assistant progress, todos, files, and current sandbox state when needed, then continue \
with only the remaining work. Consult the transcript file on the sandbox if you need to recover \
specific details from the earlier conversation.
</resume_context>`;
  } else if (finishReason === CLIENT_SAVED_FINISH_REASON) {
    return `<resume_context>
The previous Agent run ended unexpectedly. Continue the original task using the saved messages, tool results, files, and current todos. Do not repeat completed work. If a tool has no confirmed result, inspect the current state before repeating an action that may already have taken effect.
</resume_context>`;
  } else if (
    finishReason === "preemptive-timeout" ||
    finishReason === "timeout"
  ) {
    return `<resume_context>
Your previous response was stopped because the streaming duration exceeded the server time limit. \
This is a normal operational limit, not an error. Completed tool results are saved. \
A tool call cut off by the limit may have taken effect; check the current state before repeating it. \
Resume the task exactly where you left off without repeating what was already done.
</resume_context>`;
  } else if (finishReason === "agent-run-spend-cap") {
    return `<resume_context>
Your previous response was paused by a legacy Pro Agent per-run spend cap. \
This was a user cost-control pause, not a task failure. If the user says "continue" or similar, \
resume the task exactly where you left off without repeating what was already done.
</resume_context>`;
  } else if (finishReason === "budget-wrapup") {
    return `<resume_context>
The previous run wrapped up near its usage limit. If the user requests continuation, use the saved results and files. Verify any uncertain action before repeating it. Do not assume the allowance was exhausted.
</resume_context>`;
  } else if (finishReason === "budget-exhausted") {
    return `<resume_context>
Your previous response was paused because the monthly usage budget or extra usage spending limit was reached. \
This was a user cost-control pause, not a task failure. If the user says "continue" or similar, \
resume the task exactly where you left off without repeating completed work or starting the task over.
</resume_context>`;
  } else if (finishReason === POST_SUMMARIZATION_INCOMPLETE_FINISH_REASON) {
    return `<resume_context>
Your previous response stopped immediately after conversation compaction before completing the user's original request. \
The context has been condensed. If the user says "continue" or similar, resume from the latest saved progress \
without acknowledging the compaction, restarting completed work, or saying that you will continue. \
Use tools when action is still needed; otherwise provide the final result or deliverable.
</resume_context>`;
  }

  return "";
};
