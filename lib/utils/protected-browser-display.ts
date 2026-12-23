import { stripUrlQueryAndFragment } from "@/lib/saved-logins/shared/navigation-lock";
import { getTerminalExecutionPhase } from "@/app/components/tools/shell-tool-utils";
import type { SidebarTerminal } from "@/types/chat";

export interface BrowserToolPartLike {
  type: string;
  toolCallId?: string;
  state?: string;
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
  errorText?: string;
}

const safeDisplayUrl = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  return stripUrlQueryAndFragment(raw) ?? undefined;
};

const safeShortText = (raw: unknown, maxLength = 120): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed) return undefined;
  return trimmed.length > maxLength
    ? `${trimmed.slice(0, maxLength - 1)}…`
    : trimmed;
};

/**
 * Formats a protected_browser invocation as a safe `agent-browser ...` command
 * for sidebar display, BrowserHandoffEntry lookup, and AgentBrowserPreview
 * intent detection. Never includes raw form values (`fill`/`type`/`select`)
 * or URL query/fragment parameters.
 */
export function formatProtectedBrowserCommand(
  input: Record<string, unknown> | undefined,
): string {
  const action = typeof input?.action === "string" ? input.action : "";
  const url = safeDisplayUrl(input?.url);
  const target = safeShortText(input?.target, 80);

  switch (action) {
    case "start_sign_in":
    case "open":
      return url ? `agent-browser open ${url}` : "agent-browser open";
    case "snapshot":
      return target
        ? `agent-browser snapshot ${target}`
        : "agent-browser snapshot";
    case "click":
    case "dblclick":
    case "hover":
    case "focus":
    case "check":
    case "uncheck":
      return target
        ? `agent-browser ${action} ${target}`
        : `agent-browser ${action}`;
    case "fill":
    case "type":
    case "select":
      return target
        ? `agent-browser ${action} ${target}`
        : `agent-browser ${action}`;
    case "press": {
      const key = safeShortText(input?.key, 40);
      return key ? `agent-browser press ${key}` : "agent-browser press";
    }
    case "scroll": {
      const direction = safeShortText(input?.direction, 20);
      return direction
        ? `agent-browser scroll ${direction}`
        : "agent-browser scroll";
    }
    case "get_url":
      return "agent-browser get url";
    case "get_title":
      return "agent-browser get title";
    case "get_text":
      return target
        ? `agent-browser get text ${target}`
        : "agent-browser get text";
    case "get_value":
      return target
        ? `agent-browser get value ${target}`
        : "agent-browser get value";
    case "wait":
    case "back":
    case "forward":
    case "reload":
    case "screenshot":
    case "close":
    case "list":
      return `agent-browser ${action}`;
    default:
      return "agent-browser";
  }
}

function formatProtectedBrowserOutput(part: BrowserToolPartLike): string {
  const output = part.output;
  if (output && typeof output === "object") {
    if (typeof output.error === "string" && output.error.trim()) {
      return output.error;
    }
    if (output.blocked === true) {
      const origin =
        typeof output.blockedOrigin === "string" && output.blockedOrigin
          ? ` (${output.blockedOrigin})`
          : "";
      return `Navigation blocked${origin}.`;
    }
    if (typeof output.output === "string" && output.output.trim()) {
      return output.output;
    }
    if (typeof output.imageBase64 === "string" && output.imageBase64.length) {
      return "Screenshot captured.";
    }
    if (typeof output.message === "string" && output.message.trim()) {
      return output.message;
    }
    if (Array.isArray(output.sessions)) {
      return output.sessions.length
        ? `Protected browser sessions: ${output.sessions
            .map((session: { sessionName: string }) => session.sessionName)
            .join(", ")}`
        : "No active protected browser sessions.";
    }
    if (typeof output.url === "string" && output.url.trim()) {
      return output.url;
    }
  }
  if (typeof part.errorText === "string" && part.errorText.trim()) {
    return part.errorText;
  }
  return "";
}

function formatBrowserHandoffOutput(part: BrowserToolPartLike): string {
  const output = part.output;
  if (
    output &&
    typeof output === "object" &&
    typeof output.message === "string" &&
    output.message.trim()
  ) {
    return output.message;
  }
  const reason = safeShortText(part.input?.reason, 500);
  if (reason) return reason;
  if (typeof part.errorText === "string" && part.errorText.trim()) {
    return part.errorText;
  }
  return "";
}

export function buildProtectedBrowserSidebarContent(
  part: BrowserToolPartLike,
  isRunActive?: boolean,
): SidebarTerminal | null {
  if (part.type !== "tool-protected_browser" || !part.input) return null;
  const executionPhase = getTerminalExecutionPhase({
    toolState: part.state,
    errorText: part.errorText,
    isRunActive,
  });
  const isComplete = part.state === "output-available";
  const failed =
    part.state === "output-error" || (isComplete && part.output?.ok === false);

  return {
    command: formatProtectedBrowserCommand(part.input),
    commandSource: "command",
    output: formatProtectedBrowserOutput(part),
    isExecuting: executionPhase === "executing",
    executionPhase,
    exitCode:
      isComplete || part.state === "output-error"
        ? failed
          ? 1
          : 0
        : undefined,
    toolCallId: part.toolCallId || "",
  };
}

export function buildBrowserHandoffSidebarContent(
  part: BrowserToolPartLike,
  isRunActive?: boolean,
): SidebarTerminal | null {
  if (part.type !== "tool-browser_handoff") return null;
  const executionPhase = getTerminalExecutionPhase({
    toolState: part.state,
    errorText: part.errorText,
    isRunActive,
  });
  const isComplete = part.state === "output-available";
  const failed = part.state === "output-error";

  return {
    command: "agent-browser handoff",
    commandSource: "command",
    output: formatBrowserHandoffOutput(part),
    isExecuting: executionPhase === "executing",
    executionPhase,
    exitCode: isComplete || failed ? (failed ? 1 : 0) : undefined,
    toolCallId: part.toolCallId || "",
  };
}

export function getProtectedBrowserDisplay(
  part: BrowserToolPartLike,
  isExecuting: boolean,
): { action: string; target?: string } {
  const input = part.input;
  const actionType = typeof input?.action === "string" ? input.action : "";
  const url = safeDisplayUrl(input?.url) ?? safeDisplayUrl(part.output?.url);
  const targetRef = safeShortText(input?.target, 80);

  if (part.state === "output-available" && part.output?.blocked === true) {
    return {
      action: "Blocked navigation",
      target:
        (typeof part.output.blockedOrigin === "string" &&
          part.output.blockedOrigin) ||
        url,
    };
  }
  if (part.state === "output-available" && part.output?.ok === false) {
    return { action: "Browser action failed", target: url ?? targetRef };
  }

  switch (actionType) {
    case "start_sign_in":
      return {
        action: isExecuting ? "Opening sign-in page" : "Opened sign-in page",
        target: url,
      };
    case "open":
      return {
        action: isExecuting ? "Opening page" : "Opened page",
        target: url,
      };
    case "snapshot":
      return {
        action: isExecuting ? "Inspecting page" : "Inspected page",
        target: url ?? targetRef,
      };
    case "screenshot":
      return {
        action: isExecuting ? "Capturing screenshot" : "Captured screenshot",
        target: url,
      };
    case "click":
    case "dblclick":
    case "hover":
    case "focus":
    case "check":
    case "uncheck":
      return {
        action: isExecuting ? "Interacting with page" : "Interacted with page",
        target: targetRef ?? url,
      };
    case "fill":
    case "type":
    case "select":
      return {
        action: isExecuting ? "Updating form field" : "Updated form field",
        target: targetRef ?? url,
      };
    case "press":
      return {
        action: isExecuting ? "Pressing key" : "Pressed key",
        target: safeShortText(input?.key, 40),
      };
    case "scroll":
      return {
        action: isExecuting ? "Scrolling page" : "Scrolled page",
        target: safeShortText(input?.direction, 20),
      };
    case "wait":
      return {
        action: isExecuting ? "Waiting on page" : "Waited on page",
        target: url,
      };
    case "back":
    case "forward":
    case "reload":
      return {
        action: isExecuting ? "Navigating browser" : "Navigated browser",
        target: url ?? actionType,
      };
    case "get_url":
    case "get_title":
    case "get_text":
    case "get_value":
      return {
        action: isExecuting ? "Reading page" : "Read page",
        target: targetRef ?? url,
      };
    case "list":
      return {
        action: isExecuting
          ? "Checking browser sessions"
          : "Checked browser sessions",
      };
    case "close":
      return {
        action: isExecuting ? "Closing browser" : "Closed browser",
      };
    default:
      return {
        action: isExecuting ? "Using browser" : "Used browser",
        target: url ?? targetRef,
      };
  }
}

export function getBrowserHandoffDisplay(
  part: BrowserToolPartLike,
  isExecuting: boolean,
): { action: string; target?: string } {
  const reason = safeShortText(part.input?.reason, 120);
  if (part.state === "output-available") {
    return { action: "Browser control returned", target: reason };
  }
  return {
    action: isExecuting
      ? "Waiting for you in the browser"
      : "Browser handoff ended",
    target: reason,
  };
}
