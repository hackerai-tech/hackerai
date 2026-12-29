/**
 * Shared logic for the shell / terminal tool UI.
 *
 * Used by both TerminalToolHandler (live chat) and
 * SharedMessagePartHandler (shared/read-only view).
 */

import {
  getSafeToolErrorText,
  isToolInputValidationError as isToolInputValidationErrorValue,
} from "@/lib/chat/tool-error-display";
import type {
  AgentAutoReviewLifecycleStatus,
  SidebarTerminal,
  SidebarTerminalCommandSource,
} from "@/types";
import {
  isApprovalExpiredToolError,
  isUserStoppedToolError,
  LOCAL_CONNECTION_LOST_TOOL_ERROR_TEXT,
} from "@/lib/chat/tool-abort-utils";
import { formatTerminalInteraction } from "@/lib/chat/agent-approval-grants";
import { CLOUD_UNAVAILABLE_AGENT_GUIDANCE } from "@/lib/ai/tools/utils/cloud-unavailability-message";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ShellAction = "exec" | "view" | "wait" | "send" | "kill";

export type TerminalExecutionPhase = NonNullable<
  SidebarTerminal["executionPhase"]
>;

export function getTerminalExecutionPhase({
  toolState,
  autoReviewStatus,
  errorText,
  isRunActive,
}: {
  toolState?: string;
  autoReviewStatus?: AgentAutoReviewLifecycleStatus;
  errorText?: string;
  isRunActive?: boolean;
}): TerminalExecutionPhase | undefined {
  if (toolState === "output-error") {
    if (errorText === LOCAL_CONNECTION_LOST_TOOL_ERROR_TEXT)
      return "interrupted";
    if (isApprovalExpiredToolError(errorText)) return "approval_expired";
    return isUserStoppedToolError(errorText) ? "stopped" : "failed";
  }
  if (toolState === "output-available") return "completed";
  if (toolState === "input-available" && isRunActive === false)
    return "interrupted";
  if (
    toolState === "approval-requested" ||
    autoReviewStatus === "needs_approval"
  ) {
    return "awaiting_approval";
  }
  if (autoReviewStatus === "reviewing") return "reviewing";
  if (toolState === "input-available" || toolState === "running") {
    return "executing";
  }
  return undefined;
}

export interface ShellToolInput {
  command?: string;
  action?: string;
  brief?: string;
  input?: string | string[];
  pid?: number;
  session?: string;
}

export interface ShellToolOutput {
  result?: {
    output?: string;
    stdout?: string;
    stderr?: string;
    error?: string;
    exitCode?: number | null;
    exited?: { exitCode: number | null };
    sessionSnapshot?: string;
    rawSnapshot?: string;
  };
  output?: string;
  exitCode?: number | null;
  pid?: number;
  session?: string;
  error?: boolean | string;
}

export function getShellExitCode(
  output: ShellToolOutput | undefined,
): number | undefined {
  const exitCode =
    output?.result?.exitCode ??
    output?.result?.exited?.exitCode ??
    output?.exitCode;
  return typeof exitCode === "number" && Number.isInteger(exitCode)
    ? exitCode
    : undefined;
}

// ---------------------------------------------------------------------------
// Interactive action check
// ---------------------------------------------------------------------------

export function isInteractiveShellAction(action?: string): boolean {
  return (
    action === "send" ||
    action === "wait" ||
    action === "view" ||
    action === "kill"
  );
}

// ---------------------------------------------------------------------------
// Action label
// ---------------------------------------------------------------------------

const LABELS: Record<ShellAction, [active: string, done: string]> = {
  exec: ["Executing", "Executed"],
  view: ["Viewing", "Viewed"],
  wait: ["Waiting for command output…", "Checked command output"],
  send: ["Sending input", "Sent input"],
  kill: ["Killing", "Killed"],
};

export function getShellActionLabel(opts: {
  isShellTool: boolean;
  action?: string;
  isActive?: boolean;
  /** Legacy run_terminal_cmd: input.interactive — true opens a PTY session. */
  interactive?: boolean;
  /** Legacy run_terminal_cmd: input.is_background — true runs detached. */
  isBackground?: boolean;
  exitCode?: number | null;
}): string {
  const {
    isShellTool,
    action,
    isActive = false,
    interactive,
    isBackground,
    exitCode,
  } = opts;

  if (
    !isActive &&
    action !== "kill" &&
    typeof exitCode === "number" &&
    Number.isInteger(exitCode) &&
    exitCode !== 0
  ) {
    return `Exited with code ${exitCode}`;
  }

  if (!isShellTool) {
    // For interactive / background, the verb is the action label and the
    // command flows in as the target — e.g. "Started interactive" + `bash`
    // reads as "Started interactive bash".
    if (interactive) {
      return isActive ? "Starting interactive" : "Started interactive";
    }
    if (isBackground) {
      return isActive ? "Starting background" : "Started background";
    }
    return isActive ? "Executing" : "Executed";
  }

  const entry = LABELS[action as ShellAction];
  if (!entry) return isActive ? "Executing" : "Executed";

  const [active, done] = entry;
  return isActive ? active : done;
}

// ---------------------------------------------------------------------------
// Display command — the one-liner shown in the ToolBlock target
// ---------------------------------------------------------------------------

export function getShellDisplayCommand(
  input: ShellToolInput | undefined,
): string {
  return input?.command || input?.brief || "";
}

export function isToolInputValidationError(errorText?: string): boolean {
  return isToolInputValidationErrorValue(errorText);
}

export function getTerminalFailureAction(
  errorText?: string,
  action?: string,
): string {
  if (errorText === LOCAL_CONNECTION_LOST_TOOL_ERROR_TEXT)
    return "Command interrupted";
  if (isApprovalExpiredToolError(errorText)) return "Approval expired";
  if (action === "wait") return "Couldn’t check command output";
  return isToolInputValidationError(errorText)
    ? "Invalid command"
    : "Command failed";
}

// ---------------------------------------------------------------------------
// Display input — format raw send input for display
// ---------------------------------------------------------------------------

import { RAW_TO_KEY_NAME } from "@/lib/ai/tools/utils/pty-keys";

/**
 * Format raw `send` input for UI display.
 * - Literal escape sequences (\\n, \\t, \\xNN) → readable names
 * - ANSI escape sequences → tmux key name (e.g. "Up", "F1")
 * - Raw control characters → tmux key name (e.g. "C-d", "C-c")
 * - Plain text ending with newline → text without the trailing newline
 */
export function formatSendInput(raw: string): string {
  // Bare literal or actual newline → display as "Enter"
  if (
    raw === "\\n" ||
    raw === "\\r" ||
    raw === "\\r\\n" ||
    raw === "\n" ||
    raw === "\r\n" ||
    raw === "\r"
  ) {
    return "Enter";
  }

  // Strip trailing literal or actual newlines for display
  let display = raw
    .replace(/\\r\\n$/, "")
    .replace(/\\n$/, "")
    .replace(/\\r$/, "")
    .replace(/\r\n$/, "")
    .replace(/\n$/, "")
    .replace(/\r$/, "");

  // If nothing left after stripping, it was just Enter
  if (!display) return "Enter";

  // Map literal escape sequences to readable names for display
  // Order matters: process hex escapes first, then arrow sequences
  display = display
    // Control characters first (before arrow patterns match [C/[D inside them)
    .replace(/\\x03/g, "⌃C")
    .replace(/\\x04/g, "⌃D")
    .replace(/\\t/g, "⇥")
    // Arrow keys: \x1b[X or actual escape+[X or standalone [X
    .replace(/\\x1b\[A|\x1b\[A/g, "↑")
    .replace(/\\x1b\[B|\x1b\[B/g, "↓")
    .replace(/\\x1b\[C|\x1b\[C/g, "→")
    .replace(/\\x1b\[D|\x1b\[D/g, "←")
    // Escape character
    .replace(/\\e|\x1b/g, "⎋");

  // Clean up extra spaces
  display = display.replace(/\s+/g, " ").trim();

  // Exact match on known key / escape sequence (actual bytes)
  if (RAW_TO_KEY_NAME[display]) {
    return RAW_TO_KEY_NAME[display];
  }

  // Multiple non-printable characters → map each
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional — detecting raw control chars
  if (display.length > 0 && /^[\x00-\x1f\x7f]+$/.test(display)) {
    const names = [...display]
      .map(
        (ch) =>
          RAW_TO_KEY_NAME[ch] ??
          `0x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`,
      )
      .join(" ");
    return names;
  }

  return display;
}

// ---------------------------------------------------------------------------
// Display target — always shows the full command/brief
// ---------------------------------------------------------------------------

export function getShellDisplayTarget(
  input: ShellToolInput | undefined,
): string {
  // Interactive actions may carry a model-authored `brief`; show that as the
  // target rather than the raw send keys or the kill session id. The action
  // label (e.g. "Sent input [PID: 1234]") already conveys what happened.
  if (input?.action && isInteractiveShellAction(input.action)) {
    return input.brief || "";
  }
  return getShellDisplayCommand(input);
}

/**
 * What approving a session action would do, or undefined for anything else.
 * Unlike the display target, this never uses the model-authored `brief`: the
 * person approving must see the action itself.
 */
export function getSessionApprovalTarget(
  input: ShellToolInput | undefined,
): string | undefined {
  if (!input?.session) return undefined;
  const sessionId = input.session;
  if (input.action === "kill") {
    return formatTerminalInteraction({ action: "kill", sessionId });
  }
  if (input.action === "send" && typeof input.input === "string") {
    return formatTerminalInteraction({
      action: "send",
      sessionId,
      input: input.input,
    });
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Streaming terminal output — concat `data-terminal` parts for a toolCallId
// ---------------------------------------------------------------------------

interface DataTerminalPart {
  type: "data-terminal";
  data?: { toolCallId?: string; terminal?: string };
}

function isDataTerminalPart(part: unknown): part is DataTerminalPart {
  return (
    typeof part === "object" &&
    part !== null &&
    (part as { type?: unknown }).type === "data-terminal"
  );
}

export function getStreamingTerminalOutput(
  parts: readonly unknown[] | undefined,
  toolCallId: string,
): string {
  if (!parts) return "";
  let out = "";
  for (const part of parts) {
    if (!isDataTerminalPart(part)) continue;
    if (part.data?.toolCallId !== toolCallId) continue;
    out += part.data.terminal ?? "";
  }
  return out;
}

// ---------------------------------------------------------------------------
// Output extraction — unified fallback chain for shell + legacy formats
// ---------------------------------------------------------------------------

export function getShellOutput(
  output: ShellToolOutput | undefined,
  extra?: { streamingOutput?: string; errorText?: string },
): string {
  const shellOutput = typeof output?.output === "string" ? output.output : "";
  const result = output?.result;
  const newFormatOutput = result?.output ?? "";
  const legacyOutput = (result?.stdout ?? "") + (result?.stderr ?? "");

  return (
    shellOutput ||
    newFormatOutput ||
    legacyOutput ||
    extra?.streamingOutput ||
    (result?.error ?? "") ||
    (typeof output?.error === "string" ? output.error : "") ||
    getSafeToolErrorText(extra?.errorText, "") ||
    ""
  );
}

// Terminal tool results sometimes append recovery instructions for the model.
// Keep those instructions in the persisted/model-facing result, but remove them
// from the user-facing Computer sidebar. These patterns intentionally match only
// platform-authored suffixes so command output containing similar prose is left
// untouched.
const AGENT_ONLY_TERMINAL_GUIDANCE_LITERAL_SUFFIXES = [
  "Use interact_terminal_session with this exact session ID to wait, view, or kill it.",
  "Do not derive a session ID from the PID or call interact_terminal_session for this command.",
  "Only use the exact session ID returned by run_terminal_cmd; a PID is not a session ID and must never be converted into one.",
  "Use action=view to read final output, or start a new session via run_terminal_cmd.",
  "Use action=wait, view, or kill.",
  "Use non-interactive terminal commands instead.",
  "The session was retained so cleanup can be retried.",
  "The bounded cleanup limit was reached, so local session tracking was removed.",
  "Another attempt may be made but the sandbox will be marked unavailable after repeated failures.",
] as const;

const PID_GUIDANCE_SUFFIX =
  "; do not pass this PID to interact_terminal_session.";

const AGENT_ONLY_TERMINAL_MESSAGE_REPLACEMENTS = new Map([
  [
    'action=send requires `input`. To submit just Enter (e.g. to terminate a Python multi-line block or accept a default prompt), pass input="Enter" or input="\\n".',
    "Terminal input was missing.",
  ],
  [
    "Sandbox is unavailable after repeated health check failures. Do NOT retry any terminal or sandbox commands. Inform the user that the sandbox could not be reached and suggest they wait a moment and try again, or delete the sandbox in Settings > Data Controls. If the issue persists, contact HackerAI support.",
    "Sandbox is unavailable after repeated health check failures. Try again in a moment, or delete the sandbox in Settings > Data Controls. If the issue persists, contact HackerAI support.",
  ],
]);

// The notice for output that could not be saved, exactly as written by
// terminal-output-saver.ts, and what the sidebar shows instead.
const OUTPUT_NOT_SAVED_NOTICE =
  "\n[Full terminal output could not be saved. The output below is truncated. Do not rerun the original command unchanged. If the omitted content is necessary, use a safe, read-only follow-up with narrower output, filters, or line ranges. Otherwise, explain the limitation and continue.]";
const OUTPUT_NOT_SAVED_SHOWN =
  "\n[Full terminal output could not be saved. The output below is truncated.]";
// One of these lines can follow, also word for word.
const OUTPUT_NOT_SAVED_REASONS = [
  [
    "\n[Cloud workspace permissions blocked creation of the output folder. Tell the user. Do not change permissions or ownership to work around this.]",
    "\n[Cloud workspace permissions blocked creation of the output folder.]",
  ],
  [
    "\n[The Cloud workspace is out of storage space. Tell the user before attempting more writes. Do not delete files without their permission.]",
    "\n[The Cloud workspace is out of storage space.]",
  ],
  [
    "\n[Private artifact storage preparation failed. Check the local client's startup storage diagnostics, resolve the reported ownership or filesystem problem, then restart and reconnect the client. Do not use sudo or remove another user's files to bypass the checks.]",
    "\n[Private artifact storage preparation failed. Check the local client's startup storage diagnostics, resolve the reported ownership or filesystem problem, then restart and reconnect the client.]",
  ],
  [
    "\n[Desktop file access is unavailable. Ask the user to restart or update the Desktop app and reconnect this computer. Do not work around the private-storage guard.]",
    "\n[Desktop file access is unavailable. Restart or update the Desktop app and reconnect this computer.]",
  ],
  [
    "\n[The local client has not enabled private artifact storage. Ask the user to reconnect an up-to-date local client; if it persists, check the local client's private-storage startup error. Do not bypass the ownership checks.]",
    "\n[The local client has not enabled private artifact storage. Reconnect an up-to-date local client; if it persists, check the local client's private-storage startup error.]",
  ],
] as const;
// Longer than the notice with any reason, so long output is never searched.
const OUTPUT_NOT_SAVED_MAX_LEN = 1_000;

function showOutputNotSavedNotice(output: string): string {
  // A saved result starts with the notice. Live output ends with it.
  const start = output.startsWith(OUTPUT_NOT_SAVED_NOTICE)
    ? 0
    : output.indexOf(
        OUTPUT_NOT_SAVED_NOTICE,
        Math.max(0, output.length - OUTPUT_NOT_SAVED_MAX_LEN),
      );
  if (start < 0) return output;
  const end = start + OUTPUT_NOT_SAVED_NOTICE.length;
  const [reason, shownReason] = OUTPUT_NOT_SAVED_REASONS.find(([line]) =>
    output.startsWith(line, end),
  ) ?? ["", ""];
  const rest = output.slice(end + reason.length);
  // Anywhere else, the same text is the command's own output.
  if (start > 0 && rest.trim()) return output;
  return output.slice(0, start) + OUTPUT_NOT_SAVED_SHOWN + shownReason + rest;
}

const MAX_EXACT_REPLACEMENT_LEN = Math.max(
  ...Array.from(
    AGENT_ONLY_TERMINAL_MESSAGE_REPLACEMENTS.keys(),
    (k) => k.length,
  ),
);

const ACTION_SESSION_REQUIRED_RE =
  /^action=(?:send|wait|view|kill) requires `session`\.$/;
const INPUT_EXCEEDS_MAX_BYTES_RE =
  /^Input exceeds MAX_INPUT_BYTES_PER_SEND=\d+ \(got \d+\)\.$/;

const ALL_GUIDANCE_ENDS_WITH_DOT = CLOUD_UNAVAILABLE_AGENT_GUIDANCE.every((s) =>
  s.endsWith("."),
);

const isJsWhitespace = (code: number): boolean =>
  code === 32 ||
  (code >= 9 && code <= 13) ||
  (code >= 160 && /\s/.test(String.fromCharCode(code)));

const findTrimmedEnd = (value: string): number => {
  let end = value.length;
  while (end > 0 && isJsWhitespace(value.charCodeAt(end - 1))) {
    end--;
  }
  return end;
};

const endsWithAt = (value: string, end: number, suffix: string): boolean => {
  const start = end - suffix.length;
  return start >= 0 && value.startsWith(suffix, start);
};

/**
 * Removes platform-authored recovery guidance before terminal output is shown
 * in the Computer sidebar. The persisted/model-facing tool result is unchanged.
 */
export function stripAgentOnlyTerminalGuidance(rawOutput: string): string {
  const output = showOutputNotSavedNotice(rawOutput);
  const origEnd = findTrimmedEnd(output);
  if (origEnd === 0) return output;
  if (ALL_GUIDANCE_ENDS_WITH_DOT && output.charCodeAt(origEnd - 1) !== 46) {
    return output;
  }

  let body = output;
  let end = origEnd;
  let modified = false;

  if (end <= MAX_EXACT_REPLACEMENT_LEN) {
    const trimmed = output.slice(0, end);
    const replacement = AGENT_ONLY_TERMINAL_MESSAGE_REPLACEMENTS.get(trimmed);
    if (replacement !== undefined) {
      body = replacement;
      end = replacement.length;
      modified = true;
    } else if (
      trimmed.startsWith("action=") &&
      ACTION_SESSION_REQUIRED_RE.test(trimmed)
    ) {
      body = "Terminal session was not specified.";
      end = body.length;
      modified = true;
    } else if (
      trimmed.startsWith("Input exceeds ") &&
      INPUT_EXCEEDS_MAX_BYTES_RE.test(trimmed)
    ) {
      body = "Terminal input is too large.";
      end = body.length;
      modified = true;
    }
  } else if (
    output.startsWith("Input exceeds ") &&
    INPUT_EXCEEDS_MAX_BYTES_RE.test(output.slice(0, end))
  ) {
    body = "Terminal input is too large.";
    end = body.length;
    modified = true;
  }

  if (endsWithAt(body, end, PID_GUIDANCE_SUFFIX)) {
    body = body.slice(0, end - PID_GUIDANCE_SUFFIX.length) + ".";
    end = body.length;
    modified = true;
  }

  for (
    let i = 0;
    i < AGENT_ONLY_TERMINAL_GUIDANCE_LITERAL_SUFFIXES.length;
    i++
  ) {
    const suffix = AGENT_ONLY_TERMINAL_GUIDANCE_LITERAL_SUFFIXES[i];
    if (endsWithAt(body, end, suffix)) {
      const before = end - suffix.length;
      if (before > 0 && isJsWhitespace(body.charCodeAt(before - 1))) {
        let nextEnd = before - 1;
        while (nextEnd > 0 && isJsWhitespace(body.charCodeAt(nextEnd - 1))) {
          nextEnd--;
        }
        end = nextEnd;
        modified = true;
      }
    }
  }

  for (let i = 0; i < CLOUD_UNAVAILABLE_AGENT_GUIDANCE.length; i++) {
    const suffix = CLOUD_UNAVAILABLE_AGENT_GUIDANCE[i];
    if (endsWithAt(body, end, suffix)) {
      end -= suffix.length;
      modified = true;
      break;
    }
  }

  if (!modified) return output;
  return body.slice(0, end) + output.slice(origEnd);
}

// ---------------------------------------------------------------------------
// Unified ToolBlock + sidebar computation
//
// Both the live (TerminalToolHandler) and read-only (SharedMessagePartHandler)
// views need the same display logic: brief-only label for interactive actions,
// rawBytes routing for xterm vs shiki, and a full SidebarTerminal payload so
// the sidebar can render the interactive PTY view. This helper produces all
// of it from raw inputs so both renderers stay in lockstep.
// ---------------------------------------------------------------------------

export interface ComputeShellBlockArgs {
  isShellTool: boolean;
  shellInput: ShellToolInput | undefined;
  shellOutput: ShellToolOutput | undefined;
  errorText?: string;
  /** Live streaming output accumulated from data-terminal parts. Empty for shared view. */
  streamingOutput?: string;
  isExecuting: boolean;
  hasResult: boolean;
  toolCallId: string;
  /** Legacy run_terminal_cmd: input.interactive — true if PTY-backed. */
  legacyInteractive?: boolean;
  /** Legacy run_terminal_cmd: input.is_background — true if detached. */
  legacyIsBackground?: boolean;
  /** Legacy run_terminal_cmd: input.command. */
  legacyCommand?: string;
  executionPhase?: TerminalExecutionPhase;
}

export interface ShellBlockComputed {
  shellAction: string | undefined;
  isInteractiveAction: boolean;
  blockAction: (isActive: boolean) => string;
  blockTarget: string | undefined;
  finalOutput: string;
  sidebarContent: SidebarTerminal | null;
}

export function computeShellTerminalBlock(
  args: ComputeShellBlockArgs,
): ShellBlockComputed {
  const {
    isShellTool,
    shellInput,
    shellOutput,
    errorText,
    streamingOutput = "",
    isExecuting,
    hasResult,
    toolCallId,
    legacyInteractive,
    legacyIsBackground,
    legacyCommand,
    executionPhase,
  } = args;

  const shellAction = isShellTool ? shellInput?.action : undefined;
  const isInteractiveAction = isInteractiveShellAction(shellAction);
  const errorDisplayCommand = errorText
    ? getTerminalFailureAction(errorText)
    : "";

  const displayCommand = isShellTool
    ? getShellDisplayCommand(shellInput) ||
      (isInteractiveAction
        ? shellAction === "wait"
          ? ""
          : shellAction || ""
        : errorDisplayCommand)
    : legacyCommand || errorDisplayCommand;
  const displayTarget = isShellTool
    ? getShellDisplayTarget(shellInput) || displayCommand
    : displayCommand;

  // A tool can return successfully even when the command exits nonzero.
  // Use structured process results, never text printed by the command.
  const exitCode = getShellExitCode(shellOutput);
  const hasFailedExit =
    hasResult &&
    shellAction !== "kill" &&
    exitCode !== undefined &&
    exitCode !== 0;

  // Brief-only label: drop the verb prefix ("Sent input", "Viewed", "Killed",
  // "Executed") and let the model's brief stand alone. Applied to:
  //   - interactive PTY actions (always — the verb is too generic without it)
  //   - exec / legacy run_terminal_cmd, but only AFTER the command has fully
  //     run, so the user still sees the live command while it's executing.
  const briefText = shellInput?.brief || "";
  const useBriefOnly =
    !hasFailedExit &&
    !!briefText &&
    ((isShellTool && isInteractiveAction) ||
      (!isInteractiveAction && hasResult));
  const blockAction = (isActive: boolean) =>
    executionPhase === "interrupted"
      ? "Command interrupted"
      : !isActive && errorText
        ? getTerminalFailureAction(errorText, shellAction)
        : useBriefOnly
          ? briefText
          : getShellActionLabel({
              isShellTool,
              action: shellAction,
              isActive,
              interactive: !isShellTool ? legacyInteractive : undefined,
              isBackground: !isShellTool ? legacyIsBackground : undefined,
              exitCode: hasResult ? exitCode : undefined,
            });
  const blockTarget = useBriefOnly ? undefined : displayTarget;

  // sessionSnapshot is xterm-headless-cleaned — prefer it when present; fall
  // back to streaming for live interactive output, then to plain getShellOutput.
  const sessionSnapshot = shellOutput?.result?.sessionSnapshot;
  const finalOutput =
    sessionSnapshot && hasResult
      ? sessionSnapshot
      : isInteractiveAction && streamingOutput
        ? streamingOutput
        : sessionSnapshot
          ? sessionSnapshot
          : getShellOutput(shellOutput, { streamingOutput, errorText });

  // Only feed rawBytes (→ xterm renderer) for interactive PTY contexts.
  // Plain non-interactive exec output is line-oriented; the shiki ANSI
  // renderer handles it without dragging in xterm.js.
  const isInteractiveContext =
    isInteractiveAction || (!isShellTool && !!legacyInteractive);
  const rawSnapshot = shellOutput?.result?.rawSnapshot;
  const effectiveRawBytes = isInteractiveContext
    ? hasResult
      ? rawSnapshot ||
        (sessionSnapshot ? undefined : streamingOutput || undefined)
      : streamingOutput || rawSnapshot || undefined
    : undefined;

  const shellPid = shellInput?.pid ?? shellOutput?.pid;
  const shellSession = shellInput?.session ?? shellOutput?.session;

  // The sidebar text and the input field it came from are chosen together:
  // an interactive brief wins over its command, then command, then brief.
  // Labels (action names, failure text) carry no source.
  let commandSource: SidebarTerminalCommandSource | undefined;
  if (isInteractiveAction && shellInput?.brief) {
    commandSource = "interactive_brief";
  } else if (isShellTool ? shellInput?.command : legacyCommand) {
    commandSource = "command";
  } else if (isShellTool && shellInput?.brief) {
    commandSource = "brief";
  }

  const sidebarContent: SidebarTerminal | null =
    !displayCommand && !isInteractiveAction
      ? null
      : {
          command: isInteractiveAction ? displayTarget : displayCommand,
          ...(commandSource && { commandSource }),
          output: stripAgentOnlyTerminalGuidance(finalOutput),
          isExecuting,
          executionPhase,
          exitCode: hasResult ? exitCode : undefined,
          isBackground: !isShellTool ? legacyIsBackground : undefined,
          isInteractive: !isShellTool ? legacyInteractive : undefined,
          toolCallId,
          shellAction,
          pid: shellPid,
          session: shellSession,
          input: shellInput?.input,
          rawBytes: effectiveRawBytes,
        };

  return {
    shellAction,
    isInteractiveAction,
    blockAction,
    blockTarget,
    finalOutput,
    sidebarContent,
  };
}
