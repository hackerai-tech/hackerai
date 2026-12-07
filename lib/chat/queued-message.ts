// Relative so Convex functions can import this module too.
import type { FileMessagePart } from "../../types/file";

/**
 * The Agent settings a user last chose while queuing, steering or changing
 * them. A server send of a queued message uses these, never the settings of
 * the run that just finished.
 */
export type QueuedMessageSettings = {
  agentPermissionMode: "full_access" | "auto_review" | "ask_approval";
  sandboxPreference?: string;
  selectedModel?: string;
};

/** Queued follow-ups per chat, matching the browser queue's limit. */
export const QUEUED_MESSAGE_MAX_COUNT = 10;
// Well inside Convex's 1 MiB document limit even for multi-byte text.
export const QUEUED_MESSAGE_MAX_TEXT_LENGTH = 200_000;

/**
 * How long a server send owns a queued message. A dispatcher that dies
 * mid-start releases it after this, so it never stays "Sending" forever.
 */
export const QUEUED_MESSAGE_DISPATCH_CLAIM_TTL_MS = 2 * 60 * 1000;

export const isValidQueuedMessageId = (id: string) =>
  /^[A-Za-z0-9_-]{1,64}$/.test(id);

const STORED_FILE_FIELDS = [
  "mediaType",
  "fileId",
  "name",
  "size",
  "storage",
  "generatedSource",
  "localAttachmentId",
] as const;

export function isUnavailableLocalAttachment(
  file: Pick<FileMessagePart, "storage" | "localAttachmentId" | "localPath"> & {
    unavailable?: boolean;
  },
): boolean {
  return (
    file.storage === "local-desktop" &&
    (file.unavailable === true || !file.localAttachmentId || !file.localPath)
  );
}

export const QUEUED_LOCAL_ATTACHMENT_UNAVAILABLE =
  "A queued local attachment is unavailable. Open the chat in the Desktop session that queued it, or remove the queued message and reattach the file.";

/**
 * File parts as stored with a queued message. URLs expire and local paths
 * must never be persisted, so only the identifying fields are kept.
 */
export function sanitizeQueuedFiles(files: unknown): FileMessagePart[] {
  if (!Array.isArray(files)) return [];
  return files.flatMap((file) => {
    if (!file || typeof file !== "object") return [];
    const source = file as Record<string, unknown>;
    if (source.type !== "file") return [];
    const stored: Record<string, unknown> = { type: "file" };
    for (const field of STORED_FILE_FIELDS)
      if (source[field] !== undefined) stored[field] = source[field];
    return [stored as unknown as FileMessagePart];
  });
}
