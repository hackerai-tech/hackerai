"use client";

import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { File, Folder } from "lucide-react";
import { FileSourceDetails } from "./FileSourceDetails";
import { Button } from "@/components/ui/button";
import {
  collectChatFiles,
  type CapturedFile,
  type FileMessage,
} from "@/lib/workspace-preview/chat-files";
import WorkspaceFilePreview, {
  type WorkspacePreview,
} from "./WorkspaceFilePreview";
import {
  workspaceImageTypes,
  workspaceTextExtensions,
} from "@/lib/workspace-preview/format";
import { WORKSPACE_PREVIEW_LIMIT } from "@/lib/sandbox/workspace-limits";
import {
  downloadFile,
  type DownloadFileResult,
} from "@/lib/utils/file-download";
import {
  binarySaveLimit,
  DESKTOP_SAVE_LIMIT_MESSAGE,
  FileTooLargeError,
} from "@/lib/utils/file-save-limits";
import {
  fetchRangePreviewBytes,
  RangePreviewHttpError,
} from "@/lib/utils/s3-range-preview";
import { isTauriEnvironment } from "@/app/hooks/useTauri";
const DiffView = dynamic(() => import("./DiffView").then((m) => m.DiffView), {
  ssr: false,
});

// Cancelling the body aborts a rejected transfer. Cleanup failures must not
// replace the error the user sees.
function discard(stream: { cancel(): Promise<void> } | null | undefined) {
  void Promise.resolve()
    .then(() => stream?.cancel())
    .catch(() => {});
}

async function readBounded(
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

/** `compact` callers provide their own back navigation, so close actions hide. */
export function CapturedFilePreview({
  file,
  onClose,
  compact = false,
}: {
  file: CapturedFile;
  onClose: () => void;
  compact?: boolean;
}) {
  const getUrl = useAction(api.s3Actions.getFileUrlAction);
  const [preview, setPreview] = useState<WorkspacePreview | null>(null);
  const [previewTruncated, setPreviewTruncated] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [changes, setChanges] = useState(false);
  const filename = file.saved?.filename ?? file.name;
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    setPreview(null);
    setPreviewTruncated(false);
    setError("");
    setChanges(false);
    if (file.text !== undefined) {
      setPreview({ name: filename, path: file.path, text: file.text });
      return () => controller.abort();
    }
    async function load() {
      if (!file.saved?.fileId) {
        setError(
          "This older file has no saved-file reference. It cannot be recovered from the current workspace.",
        );
        return;
      }
      const imageType =
        workspaceImageTypes[filename.split(".").pop()?.toLowerCase() ?? ""];
      if (
        !imageType &&
        !workspaceTextExtensions.test(filename) &&
        filename.includes(".")
      ) {
        setError(
          "Preview is unavailable for this format. Download the saved file to inspect it.",
        );
        return;
      }
      try {
        const url = await getUrl({ fileId: file.saved.fileId });
        if (!url) throw new Error("Saved file is unavailable.");
        if (imageType) {
          const bytes = await readBounded(
            await fetch(url, { signal: controller.signal }),
            WORKSPACE_PREVIEW_LIMIT,
          );
          if (controller.signal.aborted) return;
          objectUrl = URL.createObjectURL(
            new Blob([bytes], { type: imageType }),
          );
          setPreview({ name: filename, path: file.path, url: objectUrl });
        } else {
          // Fetch only the first 256 KB via HTTP Range so large saved text/log
          // files preview without downloading or aborting the entire object.
          const declaredSize = file.saved.sizeBytes ?? file.saved.size;
          const rangePreview = await fetchRangePreviewBytes(
            url,
            WORKSPACE_PREVIEW_LIMIT,
            {
              signal: controller.signal,
              knownSizeBytes:
                typeof declaredSize === "number" ? declaredSize : undefined,
            },
          );
          if (controller.signal.aborted) return;
          // Same as WorkspaceFilesPanel: invalid UTF-8 or NUL means binary,
          // so explain the next step instead of showing decoder output.
          const binary = new Error(
            "This binary file has no preview. Download it to open it.",
          );
          let text: string;
          try {
            text = new TextDecoder("utf-8", { fatal: true }).decode(
              rangePreview.bytes,
            );
          } catch {
            throw binary;
          }
          if (text.includes("\0")) throw binary;
          setPreviewTruncated(rangePreview.truncated);
          setPreview({ name: filename, path: file.path, text });
        }
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(
            cause instanceof RangePreviewHttpError
              ? "Saved file is unavailable."
              : cause instanceof Error
                ? cause.message
                : "Preview unavailable.",
          );
      }
    }
    void load();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [
    file.saved?.fileId,
    file.saved?.size,
    file.saved?.sizeBytes,
    file.text,
    file.path,
    filename,
    getUrl,
  ]);
  const download = async () => {
    setBusy(true);
    setError("");
    let result: DownloadFileResult;
    let failure: string | undefined;
    try {
      if (file.text !== undefined)
        result = await downloadFile({
          filename: file.partial ? `${filename}.excerpt.txt` : filename,
          content: file.text,
        });
      else if (file.saved?.fileId) {
        const fileId = file.saved.fileId;
        const native = isTauriEnvironment();
        const limit = binarySaveLimit(native);
        const tooLarge = native ? DESKTOP_SAVE_LIMIT_MESSAGE : undefined;
        // Stored metadata rejects before any transfer; the bounded read still
        // enforces the limit when metadata is absent or stale.
        const declared = file.saved.sizeBytes ?? file.saved.size;
        if (native && typeof declared === "number" && declared > limit)
          throw new FileTooLargeError(tooLarge);
        result = await downloadFile({
          filename,
          // Loaded after the browser picker opens, which needs the click's activation.
          // Signed URLs expire; resolve a fresh one from the stored file on every attempt.
          content: async () => {
            const url = await getUrl({ fileId });
            if (!url) throw new Error("Saved file is unavailable.");
            return readBounded(await fetch(url), limit, tooLarge);
          },
          mimeType: file.saved.mediaType || "application/octet-stream",
        });
      } else throw new Error("This file has no saved download.");
    } catch (cause) {
      result = { outcome: "failed" };
      // Network failures surface as TypeError("Failed to fetch"); give a next step instead.
      failure =
        cause instanceof Error && !(cause instanceof TypeError) && cause.message
          ? cause.message
          : "The saved file could not be loaded. Check your connection and try again.";
    }
    setBusy(false);
    // Cancel is a no-op. Failures keep an inline reason beside the retry action.
    if (result.outcome === "failed")
      setError(
        failure ??
          (result.reason === "unsupported_native"
            ? "Update HackerAI Desktop to save this file, then try again."
            : "The file could not be saved. Try again."),
      );
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <FileSourceDetails
        label={`${file.source} · Captured`}
        name="Captured file details"
      >
        <p>
          {file.action} · {file.detail}
          {file.capturedAt
            ? ` · ${new Date(file.capturedAt).toLocaleString()}`
            : ""}
        </p>
        <p>
          Saved with this tool result. Changing environments does not change
          this view.
        </p>
      </FileSourceDetails>
      {file.partial ? (
        <p role="status" className="px-2 text-xs text-muted-foreground">
          Captured excerpt · This is not the complete file.
        </p>
      ) : (
        previewTruncated && (
          <p role="status" className="px-2 text-xs text-muted-foreground">
            Preview truncated to the first 256 KB. Download the saved file to
            view its full contents.
          </p>
        )
      )}
      {file.originalText !== undefined && (
        <Button
          variant="outline"
          size="sm"
          aria-pressed={changes}
          onClick={() => setChanges(!changes)}
        >
          {changes ? "Show captured file" : "Show changes"}
        </Button>
      )}
      {error && (
        <p role="status" className="p-2 text-sm">
          {error}
        </p>
      )}
      {changes && file.originalText !== undefined ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <DiffView
            originalContent={file.originalText}
            modifiedContent={file.text ?? ""}
            language="text"
            wrap
          />
        </div>
      ) : preview ? (
        <WorkspaceFilePreview
          file={preview}
          onClose={onClose}
          busy={busy}
          compact={compact}
          onDownload={() => void download()}
          partial={file.partial}
        />
      ) : (
        <div className="flex gap-2">
          <Button
            className={compact ? "h-11" : undefined}
            disabled={busy || !file.saved?.fileId}
            onClick={() => void download()}
          >
            Download saved file
          </Button>
          {!compact && (
            <Button variant="ghost" onClick={onClose}>
              Back to files
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

type TreeNode = { folders: Map<string, TreeNode>; files: CapturedFile[] };
function FileTree({
  node,
  onOpen,
}: {
  node: TreeNode;
  onOpen: (file: CapturedFile) => void;
}) {
  return (
    <ul className="space-y-1 pl-3">
      {[...node.folders].map(([name, child]) => (
        <li key={name}>
          <details open>
            <summary className="cursor-pointer py-1 text-sm">
              <Folder size={14} className="mr-2 inline" />
              {name}
            </summary>
            <FileTree node={child} onOpen={onOpen} />
          </details>
        </li>
      ))}
      {node.files.map((file) => (
        <li key={file.id}>
          <button
            onClick={() => onOpen(file)}
            className="flex w-full items-start gap-2 rounded p-2 max-sm:min-h-11 text-left hover:bg-muted focus-visible:ring-2"
            title={file.path}
          >
            <File size={15} className="mt-1 shrink-0" />
            <span className="min-w-0">
              <span className="block break-all text-sm">{file.name}</span>
              <span className="block text-xs text-muted-foreground">
                {file.action} · {file.detail}
                {file.capturedAt
                  ? ` · ${new Date(file.capturedAt).toLocaleTimeString()}`
                  : ""}
              </span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function ChatFilesPanel({
  messages,
  onOpenFile,
  loading = false,
}: {
  messages: FileMessage[];
  onOpenFile?: (file: CapturedFile) => void;
  loading?: boolean;
}) {
  const files = useMemo(() => collectChatFiles(messages), [messages]);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = files.find((file) => file.id === selectedId);
  const root = useMemo(() => {
    const root: TreeNode = { folders: new Map(), files: [] };
    for (const file of [...files].reverse()) {
      if (
        !`${file.path} ${file.source} ${file.action}`
          .toLowerCase()
          .includes(query.toLowerCase())
      )
        continue;
      let node = root;
      const directories = [
        file.source,
        ...file.path.split(/[\\/]/).filter(Boolean).slice(0, -1),
      ];
      for (const directory of directories) {
        if (!node.folders.has(directory))
          node.folders.set(directory, { folders: new Map(), files: [] });
        node = node.folders.get(directory)!;
      }
      node.files.push(file);
    }
    return root;
  }, [files, query]);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 py-3">
      {selected ? (
        <CapturedFilePreview
          key={selected.id}
          file={selected}
          onClose={() => setSelectedId(null)}
        />
      ) : (
        <>
          <FileSourceDetails label="Captured files" name="Chat files details">
            <p>
              File versions and saved outputs from this chat. Available
              independently of the current environment.
            </p>
          </FileSourceDetails>
          <input
            aria-label="Search chat files"
            placeholder="Search chat files"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="rounded border bg-background p-2 text-sm max-sm:min-h-11 max-sm:text-base"
          />
          <nav
            aria-label="Files in this chat"
            className="min-h-0 flex-1 overflow-auto"
          >
            <FileTree
              node={root}
              onOpen={(file) =>
                onOpenFile ? onOpenFile(file) : setSelectedId(file.id)
              }
            />
          </nav>
          {loading && (
            <p role="status" className="text-sm text-muted-foreground">
              Loading saved files…
            </p>
          )}
          {!files.length && !loading && (
            <p className="text-sm text-muted-foreground">
              No captured file contents yet. Files appear after the Agent reads,
              writes, edits, or delivers them. Use Workspace to browse other
              current files.
            </p>
          )}
          {!!files.length && !root.folders.size && (
            <p className="text-sm">No matching files.</p>
          )}
        </>
      )}
    </div>
  );
}
