import { Download, FileText, Loader2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAction } from "convex/react";
import {
  readBounded,
  DESKTOP_BINARY_SAVE_LIMIT,
  DESKTOP_SAVE_LIMIT_MESSAGE,
  FileTooLargeError,
} from "@/lib/utils/file-save-limits";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { isMacPlatform, isShortcutLetter } from "@/lib/keyboard-shortcuts";
import { downloadFile, startBlobDownload } from "@/lib/utils/file-download";
import { isPdfFile, isTextViewableFile } from "@/lib/utils/file-utils";
import {
  decodePreviewText,
  fetchRangePreviewBytes,
  FILE_CONTENT_VIEWER_RANGE_BYTES,
} from "@/lib/utils/s3-range-preview";
import { LocalDesktopFile } from "@/types/file";
import { useFileUrlCacheContext } from "../contexts/FileUrlCacheContext";
import { isTauriEnvironment, readLocalPreviewFile } from "../hooks/useTauri";
import { useS3ActionDiagnostics } from "../hooks/useS3ActionDiagnostics";

const isBrowserFile = (file: File | LocalDesktopFile): file is File =>
  typeof globalThis.File !== "undefined" && file instanceof globalThis.File;

/** Guard against freezing the UI on very large text files */
const MAX_PREVIEW_CHARS = 500_000;
const PDF_MAGIC_BYTES = "%PDF-";

async function hasPdfMagicBytes(file: File): Promise<boolean> {
  const header = await file.slice(0, PDF_MAGIC_BYTES.length).text();
  return header === PDF_MAGIC_BYTES;
}

interface FileContentViewerProps {
  isOpen: boolean;
  onClose: () => void;
  file: File | LocalDesktopFile;
  fileName: string;
  /**
   * S3 file id for attachments restored from a draft after reload, where the
   * in-memory File (and its content) is no longer available.
   */
  fileId?: string;
  /** Transient native path. Never sent to storage or a preview service. */
  localPath?: string;
}

export const FileContentViewer = ({
  isOpen,
  onClose,
  file,
  fileName,
  fileId,
  localPath,
}: FileContentViewerProps) => {
  const getFileUrlAction = useS3ActionDiagnostics(
    "file_preview",
    useAction(api.s3Actions.getFileUrlAction),
  );
  const fileUrlCache = useFileUrlCacheContext();
  const [content, setContent] = useState<string>("");
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState<boolean>(false);
  // Bounded bytes read for this exact descriptor and path; the only local copy
  // Download may save, so a reselected or changed file never saves stale bytes.
  const [localRead, setLocalRead] = useState<{
    source: File | LocalDesktopFile;
    path: string;
    file: File;
  } | null>(null);
  const downloadingRef = useRef(false);
  const [isDownloading, setIsDownloading] = useState(false);

  const resolveFileUrl = useCallback(
    async (id: string): Promise<string | null> => {
      const cachedUrl = fileUrlCache?.getCachedUrl(id);
      if (cachedUrl) return cachedUrl;

      const url = await getFileUrlAction({ fileId: id as Id<"files"> });
      if (url) fileUrlCache?.setCachedUrl(id, url);
      return url;
    },
    [fileUrlCache, getFileUrlAction],
  );

  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    const controller = new AbortController();
    // Blob URL created for in-memory PDF previews; must be revoked on cleanup.
    let createdBlobUrl: string | null = null;

    const loadContent = async () => {
      setIsLoading(true);
      setError(null);
      setTruncated(false);
      setPdfUrl(null);
      setContent("");
      setLocalRead(null);

      const pdf = isPdfFile(file);
      const docx =
        !!localPath &&
        file.type ===
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

      // Previewability is based on name/media type, so it works for both real
      // browser Files and the metadata-only descriptor restored from a draft.
      // Native attachments use their transient path instead of cloud storage.
      if (
        (!pdf && !docx && !isTextViewableFile(file)) ||
        (!isBrowserFile(file) && !fileId && !localPath)
      ) {
        if (!cancelled) {
          setError("Preview isn't available for this file type.");
          setIsLoading(false);
        }
        return;
      }

      try {
        const readableFile = localPath
          ? await readLocalPreviewFile(localPath)
          : isBrowserFile(file)
            ? file
            : null;
        if (cancelled) return;
        if (localPath && readableFile) {
          setLocalRead({ source: file, path: localPath, file: readableFile });
        }
        if (pdf) {
          // Render via the browser's native PDF viewer. In-memory files use a
          // blob URL; restored-from-draft files use a short-lived signed URL.
          let url: string;
          if (readableFile) {
            if (!(await hasPdfMagicBytes(readableFile))) {
              throw new Error("Invalid PDF signature");
            }
            if (cancelled) return;
            createdBlobUrl = URL.createObjectURL(readableFile);
            url = createdBlobUrl;
          } else {
            const signedUrl = await resolveFileUrl(fileId!);
            if (!signedUrl) throw new Error("Could not resolve file URL");
            url = signedUrl;
          }

          if (cancelled) {
            if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
            return;
          }

          setPdfUrl(url);
          return;
        }

        let text: string;

        if (docx) {
          // DOCX is a ZIP container, never render it as HTML or raw ZIP bytes.
          if (!readableFile || readableFile.size > 10 * 1024 * 1024) {
            throw new Error("Document is too large or unavailable");
          }
          const { extractDocxPreview } =
            await import("@/lib/utils/docx-preview");
          text = await extractDocxPreview(await readableFile.arrayBuffer());
        } else if (readableFile) {
          const partial = readableFile.size > 1024 * 1024;
          const prefix = readableFile.slice(0, 1024 * 1024);
          text = decodePreviewText(
            new Uint8Array(await prefix.arrayBuffer()),
            partial,
          );
          if (!cancelled && partial) setTruncated(true);
        } else {
          // Restored-from-draft attachment: fetch only the bounded preview prefix
          // using an HTTP Range request so multi-megabyte drafts don't download in full.
          const url = await resolveFileUrl(fileId!);
          if (!url) throw new Error("Could not resolve file URL");

          const preview = await fetchRangePreviewBytes(
            url,
            FILE_CONTENT_VIEWER_RANGE_BYTES,
            {
              signal: controller.signal,
              knownSizeBytes:
                typeof file.size === "number" && file.size > 0
                  ? file.size
                  : undefined,
            },
          );
          if (cancelled) return;
          text = decodePreviewText(preview.bytes, preview.truncated);
          if (preview.truncated) setTruncated(true);
        }

        if (cancelled) return;

        if (text.length > MAX_PREVIEW_CHARS) {
          setContent(text.slice(0, MAX_PREVIEW_CHARS));
          setTruncated(true);
        } else {
          setContent(text);
        }
      } catch (cause) {
        if (!cancelled)
          setError(
            String(cause).includes("preview limit")
              ? "This file is too large to preview (10 MB maximum)."
              : /read_local_preview_file/i.test(String(cause)) &&
                  /not found|not allowed/i.test(String(cause))
                ? "Update HackerAI Desktop to preview local files."
                : localPath
                  ? "Couldn't preview this file. Check that it still exists and is a valid document, then reopen it."
                  : "Failed to read file content.",
          );
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    loadContent();

    return () => {
      cancelled = true;
      controller.abort();
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
    };
  }, [isOpen, file, fileId, localPath, resolveFileUrl]);

  const preRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !e.isComposing &&
        e.keyCode !== 229
      ) {
        // React may remove this dialog before later window listeners run, so
        // mark Escape handled to keep it from also stopping the response.
        e.preventDefault();
        onClose();
        return;
      }
      // The overlay does not take focus, so the browser's select all would
      // otherwise select the chat page behind it instead of the file text.
      const target = e.target;
      const isMac = isMacPlatform();
      if (
        preRef.current &&
        isShortcutLetter(e, "a") &&
        (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        !e.isComposing &&
        !e.defaultPrevented &&
        !(
          target instanceof HTMLElement &&
          (target.isContentEditable ||
            target.closest("input, textarea, select, [contenteditable]"))
        )
      ) {
        e.preventDefault();
        window.getSelection()?.selectAllChildren(preRef.current);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  // A native attachment saves only its preview read, never another copy.
  const savedBytes = localPath
    ? localRead?.source === file && localRead.path === localPath
      ? localRead.file
      : null
    : isBrowserFile(file)
      ? file
      : null;
  const remoteFileId = localPath ? undefined : fileId;

  const handleDownload = useCallback(async () => {
    if ((!savedBytes && !remoteFileId) || downloadingRef.current) return;
    const isDesktop = isTauriEnvironment();
    if (!isDesktop && savedBytes) {
      startBlobDownload(savedBytes, fileName);
      return;
    }
    if (isDesktop && (savedBytes ?? file).size > DESKTOP_BINARY_SAVE_LIMIT) {
      toast.error(DESKTOP_SAVE_LIMIT_MESSAGE);
      return;
    }
    downloadingRef.current = true;
    setIsDownloading(true);
    try {
      if (!isDesktop) {
        const url = await resolveFileUrl(remoteFileId!);
        if (!url) throw new Error("Could not resolve file URL");
        window.open(url, "_blank", "noopener,noreferrer");
        return;
      }

      // Desktop WebViews ignore anchor downloads; use the native save dialog.
      await downloadFile({
        filename: fileName,
        content: async () => {
          if (savedBytes) return new Uint8Array(await savedBytes.arrayBuffer());
          const url = await resolveFileUrl(remoteFileId!);
          if (!url) throw new Error("Could not resolve file URL");
          return readBounded(
            await fetch(url),
            DESKTOP_BINARY_SAVE_LIMIT,
            DESKTOP_SAVE_LIMIT_MESSAGE,
          );
        },
      });
    } catch (error) {
      console.error("Error downloading file:", error);
      toast.error(
        error instanceof FileTooLargeError
          ? error.message
          : "Failed to download file",
      );
    } finally {
      downloadingRef.current = false;
      setIsDownloading(false);
    }
  }, [savedBytes, file, remoteFileId, fileName, resolveFileUrl]);

  // A drag that starts inside the dialog (e.g. selecting preview text) and
  // ends past its edge fires `click` on the backdrop; only close when the
  // press also started on the backdrop.
  const pressStartedOnBackdropRef = useRef(false);

  const handleBackdropPointerDown = (e: React.PointerEvent) => {
    pressStartedOnBackdropRef.current = e.target === e.currentTarget;
  };

  const handleBackdropClick = (e: React.MouseEvent) => {
    const pressStartedOnBackdrop = pressStartedOnBackdropRef.current;
    pressStartedOnBackdropRef.current = false;
    if (pressStartedOnBackdrop && e.target === e.currentTarget) onClose();
  };

  if (!isOpen) return null;

  const canDownload = !!savedBytes || !!remoteFileId;
  const DownloadIcon = isDownloading ? Loader2 : Download;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4"
      onPointerDown={handleBackdropPointerDown}
      onClick={handleBackdropClick}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Preview of ${fileName}`}
        className="pointer-events-auto flex h-[calc(100dvh-32px)] w-[calc(100vw-32px)] max-w-[1200px] flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-[0px_0px_8px_0px_rgba(0,0,0,0.02)] md:h-[calc(100dvh-80px)] md:w-[calc(100vw-80px)]"
      >
        <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-border px-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-2 text-muted-foreground">
            <div className="flex size-9 shrink-0 items-center justify-center">
              <FileText className="size-5" aria-hidden="true" />
            </div>
            <span
              dir="auto"
              className="truncate text-sm font-medium leading-5 text-foreground"
              title={fileName}
            >
              {fileName}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {canDownload && (
              <button
                type="button"
                onClick={handleDownload}
                aria-label="Download file"
                aria-busy={isDownloading || undefined}
                aria-disabled={isDownloading || undefined}
                className="flex size-8 cursor-pointer items-center justify-center rounded-lg transition-colors hover:bg-accent aria-disabled:cursor-wait"
              >
                <DownloadIcon
                  className={`size-[18px] text-muted-foreground ${isDownloading ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close file preview"
              className="flex size-8 cursor-pointer items-center justify-center rounded-lg transition-colors hover:bg-accent"
            >
              <X
                className="size-[18px] text-muted-foreground"
                aria-hidden="true"
              />
            </button>
          </div>
        </header>

        <div className="relative flex min-h-0 w-full flex-1">
          {isLoading ? (
            <div className="flex h-full w-full items-center justify-center">
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            </div>
          ) : error ? (
            <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center">
              <FileText
                className="size-10 text-muted-foreground"
                aria-hidden="true"
              />
              <p className="text-sm text-muted-foreground">{error}</p>
              {canDownload && (
                <button
                  type="button"
                  onClick={handleDownload}
                  aria-busy={isDownloading || undefined}
                  aria-disabled={isDownloading || undefined}
                  className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent aria-disabled:cursor-wait"
                >
                  <DownloadIcon
                    className={`size-4 ${isDownloading ? "animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                  Download
                </button>
              )}
            </div>
          ) : pdfUrl ? (
            // Chromium's PDF viewer can fail inside sandboxed iframes. The PDF
            // path is gated above by MIME type and magic bytes before blob URL creation.
            <iframe
              src={pdfUrl}
              title={`Preview of ${fileName}`}
              className="h-full w-full border-0"
            />
          ) : (
            <div
              className="w-full overflow-auto px-4 py-[15px] font-mono text-xs leading-[18px] text-foreground"
              style={{
                overflowWrap: "break-word",
                wordBreak: "normal",
                whiteSpace: "pre-wrap",
              }}
            >
              <pre ref={preRef} className="max-w-full whitespace-pre-wrap">
                {content}
              </pre>
              {truncated && (
                <p className="mt-4 text-xs italic text-muted-foreground">
                  Preview truncated. Open the original file to view its full
                  contents.
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
