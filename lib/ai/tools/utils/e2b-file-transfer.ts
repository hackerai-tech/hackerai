import type { AnySandbox } from "@/types";
import { isE2BSandbox } from "./sandbox-types";

/** Minimum UTF-8 payload size before enabling E2B gzip upload compression. */
export const E2B_GZIP_MIN_BYTES = 1024;

/** Default request timeout when streaming gzip-compressed E2B uploads. */
export const E2B_COMPRESSED_WRITE_TIMEOUT_MS = 60_000;

export type E2BTextWriteOptions = {
  user?: "root" | "user";
  timeoutMs?: number;
  signal?: AbortSignal;
};

const UNSUPPORTED_ENCODING_ERROR_PATTERN =
  /\b(gzip|content-encoding|octet-stream|unsupported media type|unsupported encoding)\b/i;

/**
 * True only when the error explicitly indicates the remote endpoint or SDK
 * rejected compressed octet-stream uploads (never timeouts, network drops, or
 * generic HTTP 400 validation errors).
 */
export function isUnsupportedGzipWriteError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    name?: unknown;
    statusCode?: unknown;
    message?: unknown;
  };
  if (record.statusCode === 415) {
    return true;
  }
  const message = typeof record.message === "string" ? record.message : "";
  if (record.name === "SandboxError" && /^415\b/.test(message)) {
    return true;
  }
  if (
    (record.name === "InvalidArgumentError" ||
      record.name === "TemplateError") &&
    UNSUPPORTED_ENCODING_ERROR_PATTERN.test(message)
  ) {
    return true;
  }
  return false;
}

/**
 * Writes UTF-8 text to a sandbox file, using E2B's native `gzip: true`
 * `Content-Encoding: gzip` upload for cloud payloads >= 1 KiB.
 *
 * E2B SDK v2.x bypasses its default `requestTimeoutMs` signal for streamed
 * (`gzip: true`) uploads unless an explicit `signal` is passed, so this helper
 * always bounds compressed writes with an `AbortController` timeout.
 */
export async function writeE2BTextFile(
  sandbox: AnySandbox,
  path: string,
  content: string,
  opts?: E2BTextWriteOptions,
): Promise<void> {
  const writeUncompressed = async () => {
    const signal = isE2BSandbox(sandbox) ? opts?.signal : undefined;
    signal?.throwIfAborted();
    if (opts?.user || signal) {
      await sandbox.files.write(path, content, {
        ...(opts?.user ? { user: opts.user } : {}),
        ...(signal ? { signal } : {}),
      });
    } else {
      await sandbox.files.write(path, content);
    }
  };

  if (
    !isE2BSandbox(sandbox) ||
    Buffer.byteLength(content, "utf8") < E2B_GZIP_MIN_BYTES
  ) {
    await writeUncompressed();
    return;
  }

  const timeoutMs = opts?.timeoutMs ?? E2B_COMPRESSED_WRITE_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(opts?.signal?.reason);
  };
  if (opts?.signal) {
    if (opts.signal.aborted) {
      controller.abort(opts.signal.reason);
    } else {
      opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutError = new Error(
      `E2B compressed file write timed out after ${timeoutMs}ms`,
    );
    timeoutError.name = "TimeoutError";
    controller.abort(timeoutError);
  }, timeoutMs);

  try {
    await sandbox.files.write(path, content, {
      ...(opts?.user ? { user: opts.user } : {}),
      gzip: true,
      signal: controller.signal,
    });
  } catch (error) {
    if (timedOut) {
      const reason = controller.signal.reason;
      throw reason instanceof Error ? reason : error;
    }
    if (!controller.signal.aborted && isUnsupportedGzipWriteError(error)) {
      await writeUncompressed();
      return;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", onParentAbort);
  }
}
