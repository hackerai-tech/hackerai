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
]);

const FINDING_WORKFLOW_PROMPT_PATTERN =
  /\b(?:re-?test(?:s|ed|ing)?|start_finding_retest|get_finding_retests|complete_finding_retest|variant\s+hunt(?:s|ing)?|sibling\s+surface(?:s)?|start_finding_hunt|get_finding_hunts|record_finding_hunt_candidate|complete_finding_hunt|hunt\s+for\s+(?:variants?|similar)|similar\s+issue(?:s)?|verify\s+(?:the\s+|this\s+)?(?:fix|patch|remediation|finding)|still\s+vulnerable|saved\s+finding(?:s)?|finding_id|get_report)\b/i;

const SCHEDULE_PROMPT_PATTERN =
  /\b(?:schedul(?:e[sdr]?|ing)|manage_schedules|recurring|cron|periodic(?:ally)?|every\s+(?:\d+\s*)?(?:hour|hours|hr|hrs|day|days|week|weeks|month|months|morning|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|daily|weekly|hourly|remind(?:er|ers)?|re-?run\s+(?:later|tomorrow|automatically)|automate\s+(?:this\s+)?(?:scan|check|report))\b/i;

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
 * finding activity or a user prompt asks for retesting/hunting/saved findings.
 */
export function shouldExposeFindingWorkflowTools(
  messages: readonly MessageLike[],
): boolean {
  if (
    hasToolInvocation(
      messages,
      FINDING_WORKFLOW_TOOL_PARTS,
      FINDING_WORKFLOW_TOOL_NAMES,
    )
  ) {
    return true;
  }
  return messages.some((message) =>
    extractUserText(message).some((text) =>
      FINDING_WORKFLOW_PROMPT_PATTERN.test(text),
    ),
  );
}

/**
 * Expose `manage_schedules` only when the chat already used schedules or a user
 * prompt mentions scheduling, recurring runs, or reminders.
 */
export function shouldExposeScheduleTools(
  messages: readonly MessageLike[],
): boolean {
  if (
    hasToolInvocation(
      messages,
      new Set(["tool-manage_schedules"]),
      new Set(["manage_schedules"]),
    )
  ) {
    return true;
  }
  return messages.some((message) =>
    extractUserText(message).some((text) => SCHEDULE_PROMPT_PATTERN.test(text)),
  );
}
