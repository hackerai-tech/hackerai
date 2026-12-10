import { getSourceMessageHref } from "../findings/source-message";

/**
 * Report chats are created by the server, so this browser has never visited
 * them. The id prefix lets the sidebar show them as unread until opened,
 * without adding a field to every chat read model.
 */
const REPORT_CHAT_PREFIX = "report-";

export function newReportChatId(uuid: string): string {
  return `${REPORT_CHAT_PREFIX}${uuid}`;
}

export function isReportChatId(chatId: string): boolean {
  return chatId.startsWith(REPORT_CHAT_PREFIX);
}

/** Notification request ID prefixes for a posted report and a retest reminder. */
export const SCHEDULE_REPORT_POST = "schedule-report";
export const SCHEDULE_RETEST_POST = "schedule-retest";

/** Posting every run would bury real news; only new Findings, or a first report, reach the chat. */
export function shouldPostReport({
  hasChat,
  newCount,
}: {
  hasChat: boolean;
  newCount: number;
}): boolean {
  return !hasChat || newCount > 0;
}

export type ReportChatEntry = {
  title: string;
  findingId: string;
  chatId: string;
  messageId: string;
  repeated: boolean;
};

export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_[\]()<>#|~!&]/g, "\\$&").replace(/\s+/g, " ");
}

function line(entry: ReportChatEntry): string {
  const finding = `/findings?finding=${encodeURIComponent(entry.findingId)}`;
  const source = getSourceMessageHref(entry.chatId, entry.messageId);
  return `- [${escapeMarkdown(entry.title)}](${finding}) · [source](${source})`;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

export function formatReportMessage({
  name,
  entries,
  clipped,
}: {
  name: string;
  entries: readonly ReportChatEntry[];
  clipped: boolean;
}): string {
  const fresh = entries.filter((entry) => !entry.repeated);
  const repeated = entries.filter((entry) => entry.repeated);
  const sections = [`**${escapeMarkdown(name)}**`];
  if (!entries.length) {
    sections.push(
      "No saved Findings yet. Findings that Agent saves will appear in your next report.",
    );
  } else {
    sections.push(
      `${count(fresh.length, "new Finding")}, ${count(repeated.length, "Finding")} also in the previous report.`,
    );
    if (fresh.length)
      sections.push(`New to this report\n\n${fresh.map(line).join("\n")}`);
    if (repeated.length)
      sections.push(
        `Also in the previous report\n\n${repeated.map(line).join("\n")}`,
      );
  }
  if (clipped)
    sections.push(
      "Showing your most recent Findings. Open Findings for the full list.",
    );
  sections.push("[Manage schedules](/schedules)");
  return sections.join("\n\n");
}
