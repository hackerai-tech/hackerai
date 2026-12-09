import { WORKSPACE_DOWNLOAD_LIMIT } from "@/lib/sandbox/workspace-limits";

/**
 * Desktop `save_binary_file_with_dialog` rejects base64 longer than 24 MiB
 * (packages/desktop/src-tauri/src/lib.rs). Base64 of exactly 18 MiB is exactly
 * 24 MiB, so this is the largest binary Desktop Save accepts.
 */
export const DESKTOP_BINARY_SAVE_LIMIT = 18 * 1024 * 1024;

export const DESKTOP_SAVE_LIMIT_MESSAGE =
  "Desktop Save supports files up to 18 MB. Open this chat in a browser to download files up to 50 MB.";

/** Largest binary file the current client can save or hand to the browser. */
export const binarySaveLimit = (native: boolean) =>
  native ? DESKTOP_BINARY_SAVE_LIMIT : WORKSPACE_DOWNLOAD_LIMIT;

/** A file was larger than the save limit; nothing was written. */
export class FileTooLargeError extends Error {
  constructor(message = "File exceeds the size limit for this action.") {
    super(message);
    this.name = "FileTooLargeError";
  }
}
