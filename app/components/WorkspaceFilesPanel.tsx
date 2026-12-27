"use client";

import type { CapturedFile } from "@/lib/workspace-preview/chat-files";
import { FileSourceDetails } from "./FileSourceDetails";
import { ChatFilesPanel } from "./ChatFilesPanel";
import { useGlobalState } from "../contexts/GlobalState";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  ArrowLeft,
  ChevronRight,
  Download,
  File,
  Folder,
  FolderTree,
  LayoutGrid,
  List,
  MoreHorizontal,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  binarySaveLimit,
  DESKTOP_SAVE_LIMIT_MESSAGE,
  FileTooLargeError,
} from "@/lib/utils/file-save-limits";
import { WorkspaceFileTree, workspaceSizeNote } from "./WorkspaceFileTree";
import WorkspaceFilePreview, {
  type WorkspacePreview,
} from "./WorkspaceFilePreview";
import {
  workspaceImageTypes as imageTypes,
  workspaceTextExtensions as textExtensions,
} from "@/lib/workspace-preview/format";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  WORKSPACE_DOWNLOAD_LIMIT,
  WORKSPACE_PREVIEW_LIMIT,
} from "@/lib/sandbox/workspace-limits";
import type {
  WorkspaceEntry,
  WorkspaceListing,
  WorkspaceStatus,
} from "@/lib/sandbox/workspace-files";
import { AllFilesDialog } from "./AllFilesDialog";
import type { FilePart } from "@/types/file";
import { downloadFile } from "@/lib/utils/file-download";
import { isTauriEnvironment } from "../hooks/useTauri";
import { useIsMobile } from "@/hooks/use-mobile";
import { contextMenuPoint } from "@/components/ui/task-context-menu";
import {
  recordDesktopAction,
  useDesktopWorkflow,
} from "@/app/contexts/DesktopWorkflow";
import {
  WorkspaceFileMenu,
  type WorkspaceFileMenuTarget,
} from "./WorkspaceFileMenu";

const errors: Record<string, string> = {
  rate_limited: "Too many file requests. Wait a minute, then refresh.",
  unauthorized: "Sign in again to access workspace files.",
  not_found:
    "This workspace or file is no longer available. Captured files are still available in This chat.",
  recovery_required:
    "This workspace needs recovery. Your existing workspace has been preserved.",
  workspace_changed:
    "The workspace changed. Close and reopen Files to reconnect.",
  subscription_required:
    "A paid plan is required to access the cloud workspace.",
  file_too_large:
    "This file exceeds the limit for this action. Preview supports 256 KB; download supports 50 MB.",
  directory_too_large:
    "This folder has more than 5,000 entries. Open a smaller folder using the Agent.",
  unreadable_path:
    "This path cannot be opened. Links and files outside the workspace are blocked.",
  unavailable: "Workspace Files is currently unavailable.",
  file_changed:
    "The file changed during download. Try again after it finishes writing.",
  local_reader_unavailable:
    "Local browsing requires Python 3 on this connected Mac or Linux environment.",
  desktop_stop_unconfirmed:
    "Desktop could not confirm an earlier command stopped. Quit and reopen HackerAI Desktop, then close and reopen Workspace Files.",
  select_environment:
    "Select a specific connected computer before browsing files.",
};
/** A rejected Files request. `sandboxId` is the server-resolved owner
 * connection, present only on `environment_disconnected`. */
class WorkspaceRequestError extends Error {
  constructor(
    readonly code: unknown,
    readonly sandboxId?: string,
  ) {
    super(
      (typeof code === "string" && errors[code]) ||
        "Workspace unavailable. Reconnect your environment and refresh.",
    );
  }
}
/** Relay presence rejected the request before dispatch: nothing ran. */
const isRelayDisconnected = (error: unknown): error is WorkspaceRequestError =>
  error instanceof WorkspaceRequestError &&
  error.code === "environment_disconnected";
/** Bounded listing rechecks after a relay disconnect (about 90 seconds in
 * total). Refresh stays available after they run out. */
const RELAY_RECHECK_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000, 30_000];
const sizeLabel = (size: number) =>
  size < 1024
    ? `${size} B`
    : size < 1048576
      ? `${(size / 1024).toFixed(1)} KB`
      : `${(size / 1048576).toFixed(1)} MB`;

/** Bounded in-memory preview cache for `knownRevision` unchanged short-circuiting. */
const PREVIEW_CACHE_MAX_ENTRIES = 32;
const PREVIEW_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const REVISION_PATTERN = /^[a-f0-9]{64}$/;

type CachedWorkspacePreview = {
  revision: string;
  bytes: Uint8Array<ArrayBuffer>;
  size: number;
};

async function readBinaryDownloadResponse(
  response: Response,
  expectedSize: number | null,
  saveLimit: number,
  native: boolean,
  tooLarge: string,
  fileChangedMessage: string,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (expectedSize !== null) {
    if (native && expectedSize > saveLimit) {
      void response.body?.cancel().catch(() => {});
      throw new FileTooLargeError(tooLarge);
    }
    if (expectedSize > WORKSPACE_DOWNLOAD_LIMIT) {
      void response.body?.cancel().catch(() => {});
      throw new Error(fileChangedMessage);
    }
  }

  const toStreamReadError = (cause: unknown): unknown => {
    if (
      signal.aborted ||
      (cause instanceof Error && cause.name === "AbortError") ||
      cause instanceof FileTooLargeError ||
      (cause instanceof Error && cause.message === fileChangedMessage)
    ) {
      return cause;
    }
    return new Error(fileChangedMessage);
  };

  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        total += value.length;
        if (native && total > saveLimit) throw new FileTooLargeError(tooLarge);
        if (
          total > WORKSPACE_DOWNLOAD_LIMIT ||
          (expectedSize !== null && total > expectedSize)
        ) {
          throw new Error(fileChangedMessage);
        }
        chunks.push(value);
      }
    } catch (cause) {
      throw toStreamReadError(cause);
    } finally {
      void reader.cancel().catch(() => {});
    }
    if (expectedSize !== null && total !== expectedSize) {
      throw new Error(fileChangedMessage);
    }
    const bytes = new Uint8Array(new ArrayBuffer(total));
    let position = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, position);
      position += chunk.length;
    }
    return bytes;
  }

  let raw: Uint8Array;
  try {
    raw = new Uint8Array(await response.arrayBuffer());
  } catch (cause) {
    throw toStreamReadError(cause);
  }
  if (native && raw.byteLength > saveLimit) {
    throw new FileTooLargeError(tooLarge);
  }
  if (
    raw.byteLength > WORKSPACE_DOWNLOAD_LIMIT ||
    (expectedSize !== null && raw.byteLength !== expectedSize)
  ) {
    throw new Error(fileChangedMessage);
  }
  const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
  bytes.set(raw);
  return bytes;
}

export type LoadedWorkspaceFile = {
  id: string;
  file: WorkspacePreview;
  bytes: Uint8Array<ArrayBuffer>;
  source: string;
  loadedAt: number;
};

export type WorkspaceFilesLocation = {
  filesSource: "chat" | "workspace";
  workspacePath: string;
  workspaceTree: boolean;
  workspaceGrid: boolean;
};

type SavedFileEntry = {
  part: FilePart;
  partIndex: number;
  messageId: string;
};

type SavedFilesState = {
  sources: Array<{ id: string; fileDetails: unknown }>;
  value: SavedFileEntry[];
};

function savedFilesSourcesMatch(
  prevSources: SavedFilesState["sources"],
  messages: any[],
): boolean {
  let sourceIdx = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const details = message?.fileDetails;
    if (!details || details.length === 0) continue;
    const prevSource = prevSources[sourceIdx];
    if (
      !prevSource ||
      prevSource.id !== message.id ||
      prevSource.fileDetails !== details
    ) {
      return false;
    }
    sourceIdx++;
  }
  return sourceIdx === prevSources.length;
}

function buildSavedFilesState(messages: any[]): SavedFilesState {
  const sources: SavedFilesState["sources"] = [];
  const value: SavedFileEntry[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const details = message?.fileDetails;
    if (!details || details.length === 0) continue;
    sources.push({ id: message.id, fileDetails: details });
    for (let index = 0; index < details.length; index++) {
      const file = details[index];
      value.push({
        part: {
          ...file,
          filename: file.name,
          size: file.sizeBytes,
        } as FilePart,
        partIndex: index,
        messageId: message.id,
      });
    }
  }
  return { sources, value };
}

/**
 * Keeps `savedFiles` referentially stable across streaming updates when no
 * message's `fileDetails` reference changed, avoiding AllFilesDialog refetches.
 */
function useStableSavedFiles(messages: any[]): SavedFileEntry[] {
  const [state, setState] = useState<SavedFilesState>(() =>
    buildSavedFilesState(messages),
  );

  if (!savedFilesSourcesMatch(state.sources, messages)) {
    const next = buildSavedFilesState(messages);
    setState(next);
    return next.value;
  }

  return state.value;
}

export const LiveWorkspaceFilesPanel = memo(function LiveWorkspaceFilesPanel({
  messages,
  chatId,
  environment,
  onOpenFile,
  initialPath = "",
  initialTree = true,
  initialGrid = false,
  onNavigationChange,
}: {
  messages: any[];
  chatId: string;
  environment?: string;
  onOpenFile?: (file: LoadedWorkspaceFile) => void;
  initialPath?: string;
  initialTree?: boolean;
  initialGrid?: boolean;
  onNavigationChange?: (location: {
    path: string;
    tree: boolean;
    grid: boolean;
  }) => void;
}) {
  const [path, setPath] = useState(initialPath);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [version, setVersion] = useState(0);
  const [grid, setGrid] = useState(initialGrid);
  const [tree, setTree] = useState(initialTree);
  const [treeSearch, setTreeSearch] = useState("");
  const [listing, setListing] = useState<WorkspaceListing | null>(null);
  const [status, setStatus] = useState<WorkspaceStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [fileBusy, setFileBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<WorkspacePreview | null>(null);
  const [savedOpen, setSavedOpen] = useState(false);
  // Index into RELAY_RECHECK_DELAYS_MS while waiting for the relay; else null.
  const [relayRecheck, setRelayRecheck] = useState<number | null>(null);
  const sandboxId = useRef<string | undefined>(undefined);
  const fileRequest = useRef<AbortController | null>(null);
  const resume = useRef(false);
  const previewCacheRef = useRef<Map<string, CachedWorkspacePreview>>(
    new Map(),
  );
  const previewCacheBytesRef = useRef(0);
  const [fileMenu, setFileMenu] = useState<WorkspaceFileMenuTarget | null>(
    null,
  );
  const fileMenuAnchor = useRef<HTMLElement | null>(null);
  const { localConnections, desktopEnvironmentId } = useGlobalState();
  const { enabled: desktopEnabled } = useDesktopWorkflow();
  const isMobile = useIsMobile();
  const fileMenuEnabled = desktopEnabled && !isMobile;
  const savedFiles = useStableSavedFiles(messages);

  useEffect(() => {
    onNavigationChange?.({ path, tree, grid });
  }, [grid, onNavigationChange, path, tree]);

  useEffect(() => {
    previewCacheRef.current.clear();
    previewCacheBytesRef.current = 0;
  }, [chatId, environment]);

  const setCachedPreview = useCallback(
    (key: string, entry: CachedWorkspacePreview) => {
      const cache = previewCacheRef.current;
      const previous = cache.get(key);
      if (previous) {
        previewCacheBytesRef.current -= previous.bytes.byteLength;
        cache.delete(key);
      }
      if (entry.bytes.byteLength > PREVIEW_CACHE_MAX_BYTES) return;
      while (
        cache.size >= PREVIEW_CACHE_MAX_ENTRIES ||
        previewCacheBytesRef.current + entry.bytes.byteLength >
          PREVIEW_CACHE_MAX_BYTES
      ) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = cache.get(oldestKey);
        if (oldest) previewCacheBytesRef.current -= oldest.bytes.byteLength;
        cache.delete(oldestKey);
      }
      cache.set(key, entry);
      previewCacheBytesRef.current += entry.bytes.byteLength;
    },
    [],
  );

  const request = useCallback(
    async (
      action: string,
      values: Record<string, unknown>,
      signal: AbortSignal,
    ) => {
      const response = await fetch("/api/workspace-files", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId,
          environment,
          action,
          sandboxId: sandboxId.current,
          ...values,
        }),
      });
      const data = await response.json();
      if (!response.ok)
        throw new WorkspaceRequestError(
          data.error,
          typeof data.sandboxId === "string" ? data.sandboxId : undefined,
        );
      return data;
    },
    [chatId, environment],
  );
  /** Show the existing disconnected state for a verified pre-dispatch relay
   * rejection, then recheck the listing on the same connection. A request
   * that had no connection yet pins the owner connection the server resolved;
   * the server rejects a different connection, so another machine is never
   * opened. Saves and previews are never replayed. */
  const showRelayDisconnected = useCallback((cause: WorkspaceRequestError) => {
    if (!sandboxId.current) sandboxId.current = cause.sandboxId;
    fileRequest.current?.abort();
    setFileBusy(false);
    setPreview(null);
    setListing(null);
    setStatus((previous) => ({ ...previous, state: "disconnected" }));
    setRelayRecheck(sandboxId.current ? 0 : null);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(search);
      setOffset(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError(null);
    setListing(null);
    fileRequest.current?.abort();
    setFileBusy(false);
    setPreview(null);
    setRelayRecheck(null);
    const action = resume.current ? "resume" : "list";
    resume.current = false;
    request(action, { path, search: query, offset }, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        sandboxId.current = data.sandboxId ?? sandboxId.current;
        setStatus(data);
        setListing(data.entries ? data : null);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        if (isRelayDisconnected(cause)) showRelayDisconnected(cause);
        else setError(cause.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [request, path, query, offset, version, showRelayDisconnected]);

  // Recheck only the current listing, pinned to the same connection, and keep
  // the disconnected state visible meanwhile. Navigation, refresh, scope
  // changes and unmount cancel a pending recheck and ignore its late result.
  useEffect(() => {
    const delay =
      relayRecheck === null ? undefined : RELAY_RECHECK_DELAYS_MS[relayRecheck];
    const pinned = sandboxId.current;
    if (relayRecheck === null || delay === undefined || !pinned) return;
    const controller = new AbortController();
    const next = () => setRelayRecheck(relayRecheck + 1);
    const timer = setTimeout(() => {
      request(
        "list",
        { path, search: query, offset, sandboxId: pinned },
        controller.signal,
      )
        .then((data) => {
          if (controller.signal.aborted) return;
          if (data.sandboxId && data.sandboxId !== pinned) {
            setRelayRecheck(null);
            setError(errors.workspace_changed);
            return;
          }
          if (!data.entries && data.state === "disconnected") return next();
          setRelayRecheck(null);
          setStatus(data);
          setListing(data.entries ? data : null);
        })
        .catch((cause) => {
          if (controller.signal.aborted) return;
          if (isRelayDisconnected(cause)) return next();
          setRelayRecheck(null);
          setError(cause.message);
        });
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [relayRecheck, request, path, query, offset]);

  useEffect(() => () => fileRequest.current?.abort(), []);
  useEffect(
    () => () => {
      if (preview?.url) URL.revokeObjectURL(preview.url);
    },
    [preview],
  );

  const navigate = (next: string) => {
    setPath(next);
    setSearch("");
    setQuery("");
    setOffset(0);
  };
  const readFile = async (
    entry: WorkspaceEntry,
    download: boolean,
    selectedPath?: string,
  ) => {
    const native = isTauriEnvironment();
    const saveLimit = binarySaveLimit(native);
    const tooLarge = native
      ? DESKTOP_SAVE_LIMIT_MESSAGE
      : errors.file_too_large;
    // A listed size over the limit is explained before any transfer starts.
    if (download && native && entry.size > saveLimit) {
      setError(tooLarge);
      return;
    }
    fileRequest.current?.abort();
    const controller = new AbortController();
    fileRequest.current = controller;
    setFileBusy(true);
    setError(null);
    try {
      const filePath =
        selectedPath ?? (path ? `${path}/${entry.name}` : entry.name);
      const cacheKey = `${sandboxId.current ?? ""}::${filePath}`;
      const cachedPreview = !download
        ? previewCacheRef.current.get(cacheKey)
        : undefined;

      let bytes: Uint8Array<ArrayBuffer>;
      let revision: string | undefined;

      if (download) {
        const initialResponse = await fetch("/api/workspace-files", {
          method: "POST",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            Accept: "application/octet-stream, application/json",
          },
          body: JSON.stringify({
            chatId,
            environment,
            action: "download",
            sandboxId: sandboxId.current,
            path: filePath,
          }),
        });
        if (controller.signal.aborted) return;

        const isBinaryStream =
          initialResponse.ok &&
          initialResponse.headers
            ?.get("content-type")
            ?.includes("application/octet-stream") === true;

        if (isBinaryStream) {
          const responseSandboxId = initialResponse.headers?.get(
            "x-workspace-sandbox-id",
          );
          if (responseSandboxId) sandboxId.current = responseSandboxId;
          const sizeHeader =
            initialResponse.headers?.get("x-workspace-size") ??
            initialResponse.headers?.get("content-length");
          const parsedSize =
            sizeHeader && /^\d+$/.test(sizeHeader.trim())
              ? Number(sizeHeader.trim())
              : null;
          bytes = await readBinaryDownloadResponse(
            initialResponse,
            parsedSize,
            saveLimit,
            native,
            tooLarge,
            errors.file_changed,
            controller.signal,
          );
          if (controller.signal.aborted) return;
        } else {
          let data = await initialResponse.json();
          if (!initialResponse.ok) {
            throw new WorkspaceRequestError(
              data.error,
              typeof data.sandboxId === "string" ? data.sandboxId : undefined,
            );
          }
          if (controller.signal.aborted) return;
          if (!data.data && data.data !== "") {
            setStatus(data);
            setListing(null);
            return;
          }
          const chunks: Uint8Array[] = [];
          let total = 0;
          const expectedSize = data.size;
          revision = data.revision;
          for (;;) {
            const chunk = Uint8Array.from(atob(data.data), (c) =>
              c.charCodeAt(0),
            );
            total += chunk.length;
            // An absent or stale listed size: stop at the reported size or at the
            // bytes counted so far, before fetching more chunks.
            if (native && (Number(data.size) > saveLimit || total > saveLimit))
              throw new FileTooLargeError(tooLarge);
            if (
              total > WORKSPACE_DOWNLOAD_LIMIT ||
              data.size !== expectedSize ||
              data.revision !== revision
            )
              throw new Error(errors.file_changed);
            chunks.push(chunk);
            if (data.nextByteOffset == null) break;
            if (!chunk.length || data.nextByteOffset !== total)
              throw new Error(errors.file_changed);
            data = await request(
              "download",
              { path: filePath, byteOffset: total, revision },
              controller.signal,
            );
            if (controller.signal.aborted) return;
          }
          if (total !== expectedSize) throw new Error(errors.file_changed);
          bytes = new Uint8Array(new ArrayBuffer(total));
          let position = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, position);
            position += chunk.length;
          }
        }
      } else {
        const data = await request(
          "preview",
          {
            path: filePath,
            ...(cachedPreview ? { knownRevision: cachedPreview.revision } : {}),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (
          data.unchanged === true &&
          cachedPreview &&
          data.revision === cachedPreview.revision
        ) {
          bytes = cachedPreview.bytes;
          revision = cachedPreview.revision;
        } else {
          if (!data.data && data.data !== "") {
            setStatus(data);
            setListing(null);
            return;
          }
          const chunk = Uint8Array.from(atob(data.data), (c) =>
            c.charCodeAt(0),
          );
          if (chunk.length > WORKSPACE_DOWNLOAD_LIMIT) {
            throw new Error(errors.file_changed);
          }
          bytes = new Uint8Array(new ArrayBuffer(chunk.length));
          bytes.set(chunk);
          revision = data.revision;
          if (typeof revision === "string" && REVISION_PATTERN.test(revision)) {
            setCachedPreview(cacheKey, {
              revision,
              bytes,
              size:
                typeof data.size === "number" ? data.size : bytes.byteLength,
            });
          }
        }
      }
      if (download) {
        if (native) {
          await downloadFile({
            filename: entry.name,
            content: bytes,
          });
        } else {
          const url = URL.createObjectURL(new Blob([bytes]));
          const link = document.createElement("a");
          link.href = url;
          link.download = entry.name;
          document.body.appendChild(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 30_000);
        }
      } else {
        const type =
          imageTypes[entry.name.split(".").pop()?.toLowerCase() ?? ""];
        let nextPreview: WorkspacePreview;
        if (type)
          nextPreview = {
            name: entry.name,
            path: filePath,
            url: URL.createObjectURL(new Blob([bytes], { type })),
          };
        else {
          let text: string;
          try {
            text = new TextDecoder("utf-8", {
              fatal: true,
              ignoreBOM: true,
            }).decode(bytes);
          } catch {
            throw new Error(
              "This binary file has no preview. Download it to open it.",
            );
          }
          if (text.includes("\0")) {
            throw new Error(
              "This binary file has no preview. Download it to open it.",
            );
          }
          nextPreview = { name: entry.name, path: filePath, text };
        }
        if (onOpenFile) {
          onOpenFile({
            id: JSON.stringify([
              environment,
              sandboxId.current,
              filePath,
              revision,
            ]),
            file: nextPreview,
            bytes,
            source:
              status?.environmentLabel ??
              (environment === "e2b" || environment === "cloud"
                ? "Cloud"
                : "Local / Desktop"),
            loadedAt: Date.now(),
          });
        } else setPreview(nextPreview);
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (isRelayDisconnected(cause)) {
        showRelayDisconnected(cause);
        return;
      }
      const tooLargeDownload =
        download &&
        (cause instanceof FileTooLargeError ||
          (cause instanceof WorkspaceRequestError &&
            cause.code === "file_too_large"));
      setError(
        tooLargeDownload
          ? tooLarge
          : cause instanceof Error
            ? cause.message
            : "Unable to read file.",
      );
    } finally {
      if (!controller.signal.aborted) setFileBusy(false);
    }
  };

  // Native reveal only for a running listing served by this Desktop's own
  // connection; cloud, other computers and unknown owners never qualify.
  const listedSandboxId =
    status?.state === "running" ? status.sandboxId : undefined;
  const revealOnThisDevice =
    isTauriEnvironment() &&
    environment !== "cloud" &&
    environment !== "e2b" &&
    Boolean(desktopEnvironmentId) &&
    Boolean(listedSandboxId) &&
    listedSandboxId === sandboxId.current &&
    (localConnections ?? []).some(
      (connection) =>
        connection.isDesktop &&
        connection.environmentId === desktopEnvironmentId &&
        connection.connectionId === listedSandboxId,
    );
  const openFileMenu = (
    event: ReactMouseEvent,
    entry: WorkspaceEntry,
    filePath: string,
  ) => {
    if (!fileMenuEnabled || entry.kind !== "file") return;
    event.preventDefault();
    // The row itself cannot take focus; return it to the control that was
    // right-clicked, or else the row's first enabled control.
    const row = event.currentTarget as HTMLElement;
    const clicked =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("button:not(:disabled)")
        : null;
    fileMenuAnchor.current =
      (clicked && row.contains(clicked) ? clicked : null) ??
      row.querySelector<HTMLElement>("button:not(:disabled)") ??
      row;
    setFileMenu({
      point: contextMenuPoint(event),
      entry,
      path: filePath,
      returnFocusRef: fileMenuAnchor,
    });
    recordDesktopAction("file_menu");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 pt-3">
      <FileSourceDetails
        label={`${status?.environmentLabel ?? (environment === "cloud" || environment === "e2b" ? "Cloud" : "Local / Desktop")}${status?.root ? ` · ${status.root}` : ""}`}
        name="Workspace details"
      >
        <p>
          Live files can change and may be shared across tasks. Download files
          you want to keep.
        </p>
      </FileSourceDetails>
      {!tree && (
        <div className="flex items-center gap-1 rounded-lg border p-1">
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8 shrink-0 max-sm:h-11 max-sm:w-11"
            aria-label="Parent folder"
            disabled={!path || busy}
            onClick={() => navigate(path.split("/").slice(0, -1).join("/"))}
          >
            <ArrowLeft size={16} />
          </Button>
          <nav
            aria-label="Workspace path"
            className="flex min-w-0 flex-1 items-center overflow-x-auto whitespace-nowrap text-xs"
          >
            <button
              className="rounded px-1 py-2 hover:bg-muted"
              onClick={() => navigate("")}
            >
              {status?.root ?? "Workspace"}
            </button>
            {path
              .split("/")
              .filter(Boolean)
              .map((part, index, parts) => (
                <span className="flex items-center" key={index}>
                  <ChevronRight size={12} />
                  <button
                    className="max-w-40 truncate rounded px-1 py-2 hover:bg-muted"
                    onClick={() =>
                      navigate(parts.slice(0, index + 1).join("/"))
                    }
                  >
                    {part}
                  </button>
                </span>
              ))}
          </nav>
          <Button
            size="icon"
            variant="ghost"
            className="hidden h-8 w-8 shrink-0 sm:inline-flex"
            aria-label="Refresh workspace files"
            disabled={busy}
            onClick={() => setVersion((value) => value + 1)}
          >
            <RefreshCw size={16} className={busy ? "animate-spin" : ""} />
          </Button>
        </div>
      )}
      <div className="flex gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border px-2">
          <Search size={14} className="shrink-0 text-muted-foreground" />
          <input
            aria-label={tree ? "Search expanded folders" : "Search this folder"}
            placeholder={
              tree ? "Search expanded folders" : "Search this folder"
            }
            className="h-11 min-w-0 w-full bg-transparent text-base outline-none sm:h-9 sm:text-sm"
            value={tree ? treeSearch : search}
            onChange={(event) =>
              tree
                ? setTreeSearch(event.target.value)
                : setSearch(event.target.value)
            }
          />
        </label>
        <div className="hidden gap-2 sm:flex">
          {tree && (
            <Button
              size="icon"
              variant="outline"
              aria-label="Refresh workspace files"
              disabled={busy}
              onClick={() => setVersion((value) => value + 1)}
            >
              <RefreshCw size={16} />
            </Button>
          )}
          <Button
            size="icon"
            variant="outline"
            aria-label="Tree view"
            aria-pressed={tree}
            onClick={() => {
              navigate("");
              setTree(true);
            }}
          >
            <FolderTree size={16} />
          </Button>
          <Button
            size="icon"
            variant="outline"
            aria-label="List view"
            aria-pressed={!tree && !grid}
            onClick={() => {
              setTree(false);
              setGrid(false);
            }}
          >
            <List size={16} />
          </Button>
          <Button
            size="icon"
            variant="outline"
            aria-label="Grid view"
            aria-pressed={!tree && grid}
            onClick={() => {
              setTree(false);
              setGrid(true);
            }}
          >
            <LayoutGrid size={16} />
          </Button>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="h-11 w-11 shrink-0 sm:hidden"
              aria-label="File options"
            >
              <MoreHorizontal size={20} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-52"
            onEscapeKeyDown={(event) => event.stopPropagation()}
          >
            <DropdownMenuItem
              className="min-h-11"
              disabled={busy}
              onSelect={() => setVersion((value) => value + 1)}
            >
              <RefreshCw size={16} /> Refresh files
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>View</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={tree ? "tree" : grid ? "grid" : "list"}
              onValueChange={(view) => {
                if (view === "tree") navigate("");
                setTree(view === "tree");
                setGrid(view === "grid");
              }}
            >
              <DropdownMenuRadioItem className="min-h-11" value="tree">
                Folder tree
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem className="min-h-11" value="list">
                List
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem className="min-h-11" value="grid">
                Grid
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            {savedFiles.length > 0 && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="min-h-11"
                  onSelect={() => setSavedOpen(true)}
                >
                  Saved chat files ({savedFiles.length})
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {error && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 p-3 text-xs"
        >
          {error}
        </div>
      )}
      <div
        className={`min-h-0 overflow-auto rounded-lg border bg-muted/10 p-2 ${preview ? "max-h-[40%] flex-1" : "flex-1"}`}
        aria-busy={busy || fileBusy}
      >
        {busy ? (
          <p
            role="status"
            className="p-4 text-center text-sm text-muted-foreground"
          >
            Loading workspace…
          </p>
        ) : status?.state === "paused" ? (
          <div className="p-5 text-center text-sm">
            <p>Your workspace is paused.</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Resume it to browse its live files.
            </p>
            <Button
              className="mt-3"
              onClick={() => {
                resume.current = true;
                setVersion((value) => value + 1);
              }}
            >
              Resume workspace
            </Button>
          </div>
        ) : status?.state === "missing" ? (
          <p className="p-5 text-sm text-muted-foreground">
            No live cloud workspace is available. It may have expired or been
            deleted. Start a cloud Agent task to create a workspace. Saved chat
            files remain available below.
          </p>
        ) : status?.state === "disconnected" ? (
          <p className="p-5 text-sm text-muted-foreground">
            This computer is disconnected. Reconnect it to browse live files.
            Captured files remain available in This chat.
          </p>
        ) : status?.state === "unsupported" ? (
          <p className="p-5 text-sm text-muted-foreground">
            Live browsing is currently supported on Cloud, macOS and Linux with
            Python 3. This connection needs a supported file reader. Captured
            chat files remain available in This chat.
          </p>
        ) : (
          listing &&
          (tree ? (
            <WorkspaceFileTree
              rootLabel={status?.root ?? "Workspace"}
              key={version}
              initial={listing}
              filter={treeSearch}
              busy={fileBusy}
              selected={preview?.path}
              load={async (folderPath, pageOffset, signal) => {
                let data;
                try {
                  data = await request(
                    "list",
                    { path: folderPath, offset: pageOffset },
                    signal,
                  );
                } catch (cause) {
                  if (signal.aborted || !isRelayDisconnected(cause))
                    throw cause;
                  showRelayDisconnected(cause);
                  return null;
                }
                if (signal.aborted) return null;
                if (!data.entries) {
                  setStatus(data);
                  setListing(null);
                  setPreview(null);
                  fileRequest.current?.abort();
                  setFileBusy(false);
                  return null;
                }
                return data;
              }}
              onFile={(entry, filePath, download) =>
                void readFile(entry, download, filePath)
              }
              onFileContextMenu={fileMenuEnabled ? openFileMenu : undefined}
            />
          ) : (
            <>
              <p className="px-2 py-1 text-xs text-muted-foreground">
                {listing.total} {query ? "matching " : ""}items
                {fileBusy ? " · Reading file…" : ""}
              </p>
              {!listing.entries.length && (
                <p className="p-5 text-center text-sm text-muted-foreground">
                  {query
                    ? "No matching files in this folder."
                    : "This folder is empty."}
                </p>
              )}
              <ul className={grid ? "grid grid-cols-2 gap-2" : "space-y-1"}>
                {listing.entries.map((entry) => {
                  const directory = entry.kind === "directory";
                  const previewable =
                    entry.kind === "file" &&
                    entry.size <= WORKSPACE_PREVIEW_LIMIT &&
                    (textExtensions.test(entry.name) ||
                      !!imageTypes[
                        entry.name.split(".").pop()?.toLowerCase() ?? ""
                      ] ||
                      !entry.name.includes("."));
                  return (
                    <li
                      key={entry.name}
                      className={`group flex min-w-0 gap-2 rounded-lg p-2 hover:bg-muted ${grid ? "flex-col border" : "items-center"}`}
                      onContextMenu={
                        fileMenuEnabled
                          ? (event) =>
                              openFileMenu(
                                event,
                                entry,
                                path ? `${path}/${entry.name}` : entry.name,
                              )
                          : undefined
                      }
                    >
                      <button
                        disabled={
                          busy || fileBusy || (!directory && !previewable)
                        }
                        onClick={() =>
                          directory
                            ? navigate(
                                path ? `${path}/${entry.name}` : entry.name,
                              )
                            : void readFile(entry, false)
                        }
                        className={`flex min-w-0 flex-1 gap-2 text-left max-sm:min-h-11 disabled:cursor-default ${grid ? "flex-col" : "items-center"}`}
                        aria-label={`${directory ? "Open folder" : previewable ? "Preview" : "File"} ${entry.name}`}
                      >
                        {directory ? (
                          <Folder
                            className="shrink-0 text-muted-foreground"
                            size={grid ? 28 : 18}
                          />
                        ) : (
                          <File
                            className="shrink-0 text-muted-foreground"
                            size={grid ? 28 : 18}
                          />
                        )}
                        <span className="min-w-0">
                          <span
                            className="block truncate text-sm"
                            title={entry.name}
                          >
                            {entry.name}
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {directory
                              ? "Folder"
                              : entry.kind === "symlink"
                                ? "Link · blocked"
                                : entry.kind === "file"
                                  ? sizeLabel(entry.size)
                                  : "Unsupported"}{" "}
                            · {new Date(entry.modified).toLocaleDateString()}
                          </span>
                          {entry.kind === "file" &&
                            entry.size > WORKSPACE_PREVIEW_LIMIT && (
                              <span className="block text-xs text-muted-foreground">
                                {workspaceSizeNote(entry.size)}
                              </span>
                            )}
                        </span>
                      </button>
                      {entry.kind === "file" && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0 self-end max-sm:h-11 max-sm:w-11"
                          aria-label={`Download ${entry.name}`}
                          title={
                            entry.size > WORKSPACE_DOWNLOAD_LIMIT
                              ? "Downloads support files up to 50 MB"
                              : "Download file"
                          }
                          disabled={
                            busy ||
                            fileBusy ||
                            entry.size > WORKSPACE_DOWNLOAD_LIMIT
                          }
                          onClick={() => void readFile(entry, true)}
                        >
                          <Download size={14} />
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
              {(offset > 0 || listing.nextOffset !== null) && (
                <div className="mt-2 flex items-center justify-between">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!offset}
                    onClick={() => setOffset(Math.max(0, offset - 100))}
                  >
                    Previous
                  </Button>
                  <span className="text-xs">Page {offset / 100 + 1}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={listing.nextOffset === null}
                    onClick={() => setOffset(listing.nextOffset!)}
                  >
                    Next
                  </Button>
                </div>
              )}
            </>
          ))
        )}
      </div>
      {preview && (
        <WorkspaceFilePreview
          key={preview.path}
          file={preview}
          busy={fileBusy}
          onClose={() => setPreview(null)}
          onDownload={() =>
            void readFile(
              { name: preview.name, kind: "file", size: 0, modified: 0 },
              true,
              preview.path,
            )
          }
        />
      )}
      {savedFiles.length > 0 && (
        <div className="hidden items-center justify-end gap-2 text-xs text-muted-foreground sm:flex">
          <Button variant="ghost" size="sm" onClick={() => setSavedOpen(true)}>
            Saved chat files ({savedFiles.length})
          </Button>
        </div>
      )}
      {savedOpen && (
        <AllFilesDialog
          open={savedOpen}
          onOpenChange={setSavedOpen}
          files={savedFiles}
        />
      )}
      <WorkspaceFileMenu
        target={fileMenu}
        onClose={() => setFileMenu(null)}
        root={status?.root}
        revealOnThisDevice={revealOnThisDevice}
        busy={busy || fileBusy}
        onDownload={(entry, filePath) => void readFile(entry, true, filePath)}
      />
    </div>
  );
});

export const WorkspaceFilesPanel = memo(function WorkspaceFilesPanel({
  messages,
  chatId,
  onOpenCapturedFile,
  onOpenWorkspaceFile,
  savedFilesLoading = false,
  openRequest = 0,
  initialLocation,
  onLocationChange,
}: {
  messages: any[];
  chatId: string;
  onOpenCapturedFile?: (file: CapturedFile) => void;
  onOpenWorkspaceFile?: (file: LoadedWorkspaceFile) => void;
  savedFilesLoading?: boolean;
  /** Changes on each explicit Files open, which returns the view to This chat. */
  openRequest?: number;
  initialLocation?: Partial<WorkspaceFilesLocation>;
  onLocationChange?: (location: WorkspaceFilesLocation) => void;
}) {
  const { sandboxPreference } = useGlobalState();
  const [tab, setTab] = useState<"chat" | "workspace">(
    initialLocation?.filesSource ?? "chat",
  );
  const [workspaceNav, setWorkspaceNav] = useState(() => ({
    path: initialLocation?.workspacePath ?? "",
    tree: initialLocation?.workspaceTree ?? true,
    grid: initialLocation?.workspaceGrid ?? false,
  }));
  const [seenRequest, setSeenRequest] = useState(openRequest);
  if (seenRequest !== openRequest) {
    setSeenRequest(openRequest);
    setTab("chat");
  }
  const handleWorkspaceNavChange = useCallback(
    (next: { path: string; tree: boolean; grid: boolean }) => {
      setWorkspaceNav((current) =>
        current.path === next.path &&
        current.tree === next.tree &&
        current.grid === next.grid
          ? current
          : next,
      );
    },
    [],
  );
  useEffect(() => {
    onLocationChange?.({
      filesSource: tab,
      workspacePath: workspaceNav.path,
      workspaceTree: workspaceNav.tree,
      workspaceGrid: workspaceNav.grid,
    });
  }, [
    onLocationChange,
    tab,
    workspaceNav.grid,
    workspaceNav.path,
    workspaceNav.tree,
  ]);
  return (
    <div className="flex min-h-0 flex-1 flex-col sm:pt-3">
      <div
        role="group"
        className="flex gap-2 max-sm:[&>button]:min-h-11 max-sm:[&>button]:flex-1"
        aria-label="File sources"
      >
        <Button
          variant={tab === "chat" ? "secondary" : "ghost"}
          aria-pressed={tab === "chat"}
          onClick={() => setTab("chat")}
        >
          This chat
        </Button>
        <Button
          variant={tab === "workspace" ? "secondary" : "ghost"}
          aria-pressed={tab === "workspace"}
          onClick={() => setTab("workspace")}
        >
          Workspace
        </Button>
      </div>
      {tab === "chat" ? (
        <ChatFilesPanel
          messages={messages}
          onOpenFile={onOpenCapturedFile}
          loading={savedFilesLoading}
        />
      ) : (
        <LiveWorkspaceFilesPanel
          key={`${chatId}:${sandboxPreference}`}
          chatId={chatId}
          messages={messages}
          environment={sandboxPreference}
          initialPath={workspaceNav.path}
          initialTree={workspaceNav.tree}
          initialGrid={workspaceNav.grid}
          onNavigationChange={handleWorkspaceNavChange}
          onOpenFile={onOpenWorkspaceFile}
        />
      )}
    </div>
  );
});
