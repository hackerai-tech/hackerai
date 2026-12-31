import { listReports } from "@/lib/db/actions";

type MessageLike = {
  role?: string;
  content?: unknown;
  parts?: ReadonlyArray<{
    type?: string;
    text?: unknown;
    toolName?: unknown;
  }>;
};

const FINDING_WORKFLOW_TOOL_PARTS = new Set([
  "tool-create_vulnerability_report",
  "tool-list_reports",
  "tool-get_report",
  "tool-update_vulnerability_report",
  "tool-get_finding_retests",
  "tool-start_finding_retest",
  "tool-complete_finding_retest",
  "tool-get_finding_hunts",
  "tool-start_finding_hunt",
  "tool-record_finding_hunt_candidate",
  "tool-complete_finding_hunt",
  "tool-compose_bounty_report",
  "tool-check_finding_independently",
]);

const FINDING_WORKFLOW_TOOL_NAMES = new Set([
  "create_vulnerability_report",
  "list_reports",
  "get_report",
  "update_vulnerability_report",
  "get_finding_retests",
  "start_finding_retest",
  "complete_finding_retest",
  "get_finding_hunts",
  "start_finding_hunt",
  "record_finding_hunt_candidate",
  "complete_finding_hunt",
  "compose_bounty_report",
  "check_finding_independently",
]);

const FINDING_WORKFLOW_PROMPT_PATTERN =
  /\b(?:re-?test(?:s|ed|ing)?|start_finding_retest|get_finding_retests|complete_finding_retest|variant\s+hunt(?:s|ing)?|sibling\s+surface(?:s)?|start_finding_hunt|get_finding_hunts|record_finding_hunt_candidate|complete_finding_hunt|hunt\s+for\s+(?:variants?|similar)|similar\s+issue(?:s)?|check_finding_independently|independent\s+check|verify\s+(?:the\s+|this\s+)?(?:fix|patch|remediation|finding)|still\s+vulnerable|saved\s+finding(?:s)?|finding_id|get_report)\b/i;

function extractUserText(message: MessageLike): string[] {
  if (message.role !== "user") return [];
  const texts: string[] = [];
  if (typeof message.content === "string") {
    texts.push(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        texts.push((part as { text: string }).text);
      }
    }
  }
  if (Array.isArray(message.parts)) {
    for (const part of message.parts) {
      if (part?.type === "text" && typeof part.text === "string") {
        texts.push(part.text);
      }
    }
  }
  return texts;
}

function hasToolInvocation(
  messages: readonly MessageLike[],
  partTypes: ReadonlySet<string>,
  toolNames: ReadonlySet<string>,
): boolean {
  for (const message of messages) {
    if (Array.isArray(message.parts)) {
      for (const part of message.parts) {
        if (typeof part?.type === "string" && partTypes.has(part.type)) {
          return true;
        }
        if (
          typeof part?.toolName === "string" &&
          toolNames.has(part.toolName)
        ) {
          return true;
        }
      }
    }
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (!part || typeof part !== "object") continue;
        const toolName = (part as { toolName?: unknown }).toolName;
        if (typeof toolName === "string" && toolNames.has(toolName)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Expose finding retest and variant-hunt tools only when the chat already has
 * finding activity or a saved finding, or a user prompt asks for
 * retesting/hunting/saved findings.
 *
 * The saved finding is looked up because a summary or a shortened history
 * leaves out the tool calls, and a user can ask about a fix in words or a
 * language that no pattern matches.
 */
export async function shouldExposeFindingWorkflowTools({
  messages,
  userId,
  chatId,
  isNewChat,
}: {
  messages: readonly MessageLike[];
  userId: string;
  chatId: string;
  isNewChat: boolean;
}): Promise<boolean> {
  if (
    hasToolInvocation(
      messages,
      FINDING_WORKFLOW_TOOL_PARTS,
      FINDING_WORKFLOW_TOOL_NAMES,
    )
  ) {
    return true;
  }
  if (
    messages.some((message) =>
      extractUserText(message).some((text) =>
        FINDING_WORKFLOW_PROMPT_PATTERN.test(text),
      ),
    )
  ) {
    return true;
  }
  if (isNewChat) return false;
  try {
    const saved = await listReports({ userId, chatId, limit: 1, cursor: null });
    return saved.success && saved.reports.length > 0;
  } catch {
    // Like an unavailable flag: the run goes on without these tools.
    return false;
  }
}
