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

// Cancelling the body aborts a rejected transfer. Cleanup failures must not
// replace the error the user sees.
function discard(stream: { cancel(): Promise<void> } | null | undefined) {
  void Promise.resolve()
    .then(() => stream?.cancel())
    .catch(() => {});
}

export async function readBounded(
  response: Response,
  limit: number,
  tooLargeMessage?: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.ok || !response.body) {
    discard(response.body);
    throw new Error("Saved file is unavailable.");
  }
  // A declared length can reject early; only counted bytes can accept.
  if (Number(response.headers.get("content-length")) > limit) {
    discard(response.body);
    throw new FileTooLargeError(tooLargeMessage);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new FileTooLargeError(tooLargeMessage);
      chunks.push(value);
    }
  } finally {
    discard(reader);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
