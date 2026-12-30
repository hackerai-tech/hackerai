import { useWorkspaceFilesEnabled } from "./ComputerPanelToggle";
import { AgentGoalEditor, type GoalEditorDraft } from "./AgentGoalEditor";
import { SourceIcon } from "./SourceIcon";
import React from "react";
import Image from "next/image";
import dynamic from "next/dynamic";
import { createPortal } from "react-dom";
import { useAction, useConvexAuth, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import {
  ArrowLeft,
  Eye,
  FileText,
  Maximize2,
  Minimize2,
  Terminal,
  Play,
  SkipBack,
  SkipForward,
  X,
  PanelRight,
} from "lucide-react";
import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import type { UIMessage } from "ai";
import { useGlobalState } from "../contexts/GlobalState";
import { ComputerCodeBlock } from "./ComputerCodeBlock";
import { TerminalCodeBlock } from "./TerminalCodeBlock";
import { ExpandedTerminalButton } from "./ExpandedTerminalButton";
import { CodeActionButtons } from "@/components/ui/code-action-buttons";
import { useCommittedRef } from "../hooks/useLatestRef";
import { useSidebarNavigation } from "../hooks/useSidebarNavigation";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@/components/ui/tooltip";
import {
  isSidebarFile,
  isSidebarWorkspaceFiles,
  isSidebarTerminal,
  isSidebarProxy,
  isSidebarWebSearch,
  isSidebarNotes,
  isSidebarFinding,
  isSidebarToolError,
  isSidebarSharedFiles,
  isSidebarSubagents,
  type SidebarContent,
  type SidebarSubagentOrigin,
  type ChatStatus,
  type NoteCategory,
} from "@/types/chat";
import { ToolErrorDetail } from "./tools/ToolErrorDetail";
import type { Id } from "@/convex/_generated/dataModel";
import type { FilePart } from "@/types/file";
import { FilePartRenderer } from "./FilePartRenderer";
import { ImageViewer } from "./ImageViewer";
import { TodoPanel } from "./TodoPanel";
import { useFileUrlCacheContext } from "../contexts/FileUrlCacheContext";
import {
  getCachedComputerWorkspaceFileTabs,
  setCachedComputerWorkspaceFileTabs,
  type CachedWorkspaceFileTab,
} from "@/lib/utils/computer-sidebar-tab-cache";
import {
  readChatComputerSidebarState,
  writeChatComputerSidebarState,
  type PersistedChatComputerSidebarState,
} from "@/lib/utils/client-storage";
import {
  getCategoryColor,
  getLanguageFromPath,
  getActionText,
  getToolName,
  getDisplayTarget,
} from "./computer-sidebar-utils";
import { useSubagentRealtime } from "@/app/hooks/useSubagentRealtime";
import { useS3ActionDiagnostics } from "@/app/hooks/useS3ActionDiagnostics";
import { SUBAGENT_ACTIVE_STATUSES } from "@/lib/ai/subagents/status-constants";
import { extractAllSidebarContent } from "@/lib/utils/sidebar-utils";
import { collectChatFiles } from "@/lib/workspace-preview/chat-files";
import { getNoteMetaSegments } from "./tools/notes-tool-utils";
import { useComputerSidebarOverlay } from "@/hooks/use-workspace-layout";
import {
  agentBrowserPreviewIntent,
  detectAgentBrowserUsage,
} from "@/lib/utils/agent-browser-command";

const FindingDetail = dynamic(
  () => import("./findings/FindingDetail").then((m) => m.FindingDetail),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground outline-none">
        Loading finding…
      </div>
    ),
  },
);

const AgentBrowserPreview = dynamic(
  () => import("./AgentBrowserPreview").then((m) => m.AgentBrowserPreview),
  { ssr: false },
);

const ComputerWorkspace = dynamic(
  () => import("./ComputerWorkspace").then((m) => m.ComputerWorkspace),
  { ssr: false },
);

const CapturedFilePreview = dynamic(
  () => import("./ChatFilesPanel").then((m) => m.CapturedFilePreview),
  { ssr: false },
);

const WorkspaceFilesPanel = dynamic(
  () => import("./WorkspaceFilesPanel").then((m) => m.WorkspaceFilesPanel),
  { ssr: false },
);

const SubagentsSidebar = dynamic(
  () => import("./SubagentsSidebar").then((module) => module.SubagentsSidebar),
  { ssr: false },
);

interface ComputerSidebarProps {
  embedded?: boolean;
  sidebarOpen: boolean;
  sidebarContent: SidebarContent | null;
  closeSidebar: () => void;
  messages?: any[];
  onNavigate?: (content: SidebarContent) => void;
  status?: ChatStatus;
  /** Whether a newly opened selection starts at the live edge. */
  followLiveOnOpen?: boolean;
  /** Historical child selections stay pinned until the user returns to the edge. */
  pinHistoricalNavigation?: boolean;
  onFollowingLiveChange?: (isFollowingLive: boolean) => void;
  backNavigation?: {
    label: string;
    onBack: () => void;
  };
  realtimeRecovery?: {
    onRetry: () => void;
  };
  browserChatId?: string;
  browserAgentId?: string;
  onBrowserContinue?: (message: { id: string; text: string }) => Promise<void>;
  onTakeoverRequestConsumed?: (requestId: string) => void;
  /** Captured-file previews belong to the workspace-files feature. */
  capturedFilesEnabled?: boolean;
}

const DiffView = dynamic(() => import("./DiffView").then((m) => m.DiffView), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
      Loading diff...
    </div>
  ),
});

const formatFileSize = (sizeBytes?: number): string | null => {
  if (typeof sizeBytes !== "number") return null;
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
};

const MISSING_CONTENT_RECONNECT_GRACE_MS = 5_000;

const SidebarPreviewImage = ({
  file,
  label,
}: {
  file: FilePart & { page?: number };
  label: string;
}) => {
  const { fileId, url: directUrl } = file;
  const getFileUrlAction = useS3ActionDiagnostics(
    "computer_sidebar",
    useAction(api.s3Actions.getFileUrlAction),
  );
  const { isLoading: isAuthLoading } = useConvexAuth();
  const fileUrlCache = useFileUrlCacheContext();
  const [fileUrl, setFileUrl] = useState<string | null>(() => {
    if (fileId && fileUrlCache) {
      return fileUrlCache.getCachedUrl(fileId) || null;
    }
    return directUrl || null;
  });
  const [error, setError] = useState<string | null>(null);
  const [viewerOpen, setViewerOpen] = useState(false);
  const settledFileId = useRef<FilePart["fileId"]>(undefined);

  useEffect(() => {
    let cancelled = false;

    async function fetchUrl() {
      if (directUrl) {
        settledFileId.current = undefined;
        setError(null);
        setFileUrl(directUrl);
        return;
      }

      if (fileId && fileUrlCache) {
        const cachedUrl = fileUrlCache.getCachedUrl(fileId);
        if (cachedUrl) {
          setError(null);
          setFileUrl(cachedUrl);
          return;
        }
      }

      if (!fileId) {
        setError("Preview URL unavailable");
        return;
      }
      // Wait for the identity before signing. Auth reloads do not retry
      // a request that has already supplied a result for this preview.
      if (isAuthLoading || settledFileId.current === fileId) return;

      try {
        setError(null);
        const url = await getFileUrlAction({ fileId });
        if (cancelled) return;
        settledFileId.current = fileId;
        if (url) {
          fileUrlCache?.setCachedUrl(fileId, url);
          setFileUrl(url);
        } else {
          setError("Preview URL unavailable");
        }
      } catch (fetchError) {
        if (!cancelled) {
          settledFileId.current = fileId;
          setError(
            fetchError instanceof Error
              ? fetchError.message
              : "Failed to load preview",
          );
        }
      }
    }

    fetchUrl();

    return () => {
      cancelled = true;
    };
  }, [directUrl, fileId, fileUrlCache, getFileUrlAction, isAuthLoading]);

  if (error) {
    return (
      <div className="flex min-h-[180px] w-full items-center justify-center px-4 text-center text-xs text-muted-foreground">
        {error}
      </div>
    );
  }

  if (!fileUrl) {
    return (
      <div className="flex min-h-[180px] w-full items-center justify-center px-4 text-center text-xs text-muted-foreground">
        Loading preview...
      </div>
    );
  }

  return (
    <>
      <div className="flex w-full justify-center">
        <button
          type="button"
          className="group relative block cursor-zoom-in focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          onClick={() => setViewerOpen(true)}
          aria-label={`View ${label} in full size`}
        >
          <Image
            src={fileUrl}
            alt={label}
            width={1600}
            height={2200}
            className="block h-auto max-h-none w-auto max-w-full object-contain"
            unoptimized
          />
          <span className="pointer-events-none absolute right-3 top-3 flex h-9 w-9 items-center justify-center rounded-full border border-white/20 bg-black/65 text-white opacity-0 shadow-lg transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
            <Maximize2 className="h-4 w-4" aria-hidden="true" />
          </span>
        </button>
      </div>
      {viewerOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <ImageViewer
            isOpen={viewerOpen}
            onClose={() => setViewerOpen(false)}
            imageSrc={fileUrl}
            imageAlt={label}
            fileName={file.name || file.filename || label}
          />,
          document.body,
        )}
    </>
  );
};

const ViewFileSummary = ({ file }: { file: NonNullable<SidebarContent> }) => {
  if (!isSidebarFile(file)) return null;

  const filename = file.filename || file.path.split("/").pop() || file.path;
  const kindLabel = file.kind === "pdf" ? "PDF" : "Image";
  const sizeLabel = formatFileSize(file.sizeBytes);
  const metadata = [file.mediaType, sizeLabel].filter(Boolean).join(" | ");

  const pageSummary =
    file.renderedPages && file.renderedPages.length > 0
      ? `Page${file.renderedPages.length === 1 ? "" : "s"} ${file.renderedPages.join(", ")}${file.pageCount ? ` of ${file.pageCount}` : ""}${file.truncatedPages && file.renderedPageLimit ? ` | first ${file.renderedPageLimit} shown` : ""}`
      : null;

  if (file.previewFiles && file.previewFiles.length > 0) {
    return (
      <div className="h-full overflow-auto bg-background font-sans">
        <div className="flex min-h-full w-full flex-col items-center gap-6 px-4 py-0">
          {file.previewFiles.map((previewFile, index) => (
            <SidebarPreviewImage
              key={
                previewFile.fileId ||
                `${file.toolCallId || file.path}-preview-${index}`
              }
              file={previewFile}
              label={
                previewFile.page
                  ? `${filename} page ${previewFile.page}`
                  : filename
              }
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto font-sans">
      <div className="flex min-h-full items-center justify-center p-6">
        <div className="w-full max-w-[420px] rounded-lg border border-border bg-muted/20 px-5 py-6 text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-lg border border-border bg-background text-foreground">
            {file.kind === "pdf" ? (
              <FileText className="h-6 w-6" aria-hidden="true" />
            ) : (
              <Eye className="h-6 w-6" aria-hidden="true" />
            )}
          </div>
          <div className="text-sm font-medium text-foreground">
            Viewed {kindLabel.toLowerCase()} file
          </div>
          <div className="mt-1 break-words font-mono text-xs text-muted-foreground">
            {filename}
          </div>
          {metadata && (
            <div className="mt-3 text-xs text-muted-foreground">{metadata}</div>
          )}
          {pageSummary && (
            <div className="mt-2 text-xs text-muted-foreground">
              {pageSummary}
            </div>
          )}
          <div className="mt-4 rounded-md bg-background/70 px-3 py-2 text-left font-mono text-[11px] leading-4 text-muted-foreground break-all">
            {file.path}
          </div>
          {file.error && (
            <div className="mt-4 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-left text-xs text-destructive">
              {file.error}
            </div>
          )}
          {!file.error && file.previewError && (
            <div className="mt-4 rounded-md border border-border bg-background/70 px-3 py-2 text-left text-xs text-muted-foreground">
              Preview unavailable: {file.previewError}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export const ComputerSidebarBase: React.FC<ComputerSidebarProps> = ({
  embedded = false,
  sidebarOpen,
  sidebarContent,
  closeSidebar,
  messages = [],
  onNavigate,
  status,
  followLiveOnOpen = true,
  pinHistoricalNavigation = false,
  onFollowingLiveChange,
  backNavigation,
  realtimeRecovery,
  browserChatId,
  browserAgentId = "parent",
  onBrowserContinue,
  onTakeoverRequestConsumed,
  capturedFilesEnabled = false,
}) => {
  const computerSidebarOverlay = useComputerSidebarOverlay();
  const [isExpanded, setIsExpanded] = useState(false);
  const isFullscreen = isExpanded && !computerSidebarOverlay;
  const sidebarRef = useRef<HTMLDivElement>(null);
  const fullscreenButtonRef = useRef<HTMLButtonElement>(null);
  const [isWrapped, setIsWrapped] = useState(true);
  const [browserPreviewVisible, setBrowserPreviewVisible] = useState(false);
  const [isFollowingLive, setIsFollowingLive] = useState(followLiveOnOpen);
  const previousToolCountRef = useRef<number>(0);

  useEffect(() => {
    if (!isFullscreen || !sidebarOpen || !sidebarRef.current) return;

    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    fullscreenButtonRef.current?.focus();

    return () => {
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [isFullscreen, sidebarOpen]);

  const navigateManually = useCallback(
    (content: SidebarContent, context: { isLatest: boolean }) => {
      if (pinHistoricalNavigation) {
        setIsFollowingLive(context.isLatest);
      }
      onNavigate?.(content);
    },
    [onNavigate, pinHistoricalNavigation],
  );

  useEffect(() => {
    onFollowingLiveChange?.(isFollowingLive);
  }, [isFollowingLive, onFollowingLiveChange]);

  const {
    toolExecutions,
    currentIndex,
    maxIndex,
    handlePrev,
    handleNext,
    handleSliderClick,
    getProgressPercentage,
    isAtLive,
    canGoPrev,
    canGoNext,
  } = useSidebarNavigation({
    enabled: sidebarOpen,
    // Shared views have no status, so their run state stays unknown.
    isRunActive:
      status === undefined
        ? undefined
        : status === "streaming" || status === "submitted",
    messages,
    sidebarContent,
    onNavigate: onNavigate ? navigateManually : undefined,
  });

  const missingBrowserSelection =
    currentIndex === -1 &&
    !!sidebarContent &&
    isSidebarTerminal(sidebarContent) &&
    !!detectAgentBrowserUsage(sidebarContent.command);
  const showingLiveContent = isAtLive || missingBrowserSelection;

  // Stable while output streams, so the memoized browser preview can skip
  // updates that only change the tool list.
  const latestToolRef = useCommittedRef(toolExecutions.at(-1));
  const handleJumpToLive = useCallback(() => {
    const latestTool = latestToolRef.current;
    if (!latestTool || !onNavigate) return;
    setIsFollowingLive(true);
    onNavigate(latestTool);
  }, [latestToolRef, onNavigate]);

  // When showing a terminal, use live data from toolExecutions so streaming output updates in real time
  const resolvedTerminal = useMemo(() => {
    if (!sidebarContent || !isSidebarTerminal(sidebarContent)) return null;
    const live = toolExecutions.find(
      (item) =>
        isSidebarTerminal(item) &&
        item.toolCallId === sidebarContent.toolCallId,
    );
    return (live ?? sidebarContent) as typeof sidebarContent;
  }, [sidebarContent, toolExecutions]);

  // When showing a proxy tool, use live data from toolExecutions so streaming output updates in real time
  const resolvedProxy = useMemo(() => {
    if (!sidebarContent || !isSidebarProxy(sidebarContent)) return null;
    const live = toolExecutions.find(
      (item) =>
        isSidebarProxy(item) && item.toolCallId === sidebarContent.toolCallId,
    );
    return (live ?? sidebarContent) as typeof sidebarContent;
  }, [sidebarContent, toolExecutions]);

  // When showing a file, use live data from toolExecutions so streaming content updates in real time
  const resolvedFile = useMemo(() => {
    if (!sidebarContent || !isSidebarFile(sidebarContent)) return null;
    if (!sidebarContent.toolCallId) return sidebarContent;
    const live = toolExecutions.find(
      (item) =>
        isSidebarFile(item) && item.toolCallId === sidebarContent.toolCallId,
    );
    return (live ?? sidebarContent) as typeof sidebarContent;
  }, [sidebarContent, toolExecutions]);

  const needsCapturedFile =
    sidebarOpen &&
    capturedFilesEnabled &&
    !!resolvedFile &&
    resolvedFile.action !== "viewing" &&
    !resolvedFile.isExecuting &&
    !resolvedFile.error;
  const capturedFiles = useMemo(
    () => (needsCapturedFile ? collectChatFiles(messages) : []),
    [needsCapturedFile, messages],
  );
  const capturedFile = needsCapturedFile
    ? capturedFiles.find((file) => file.toolCallId === resolvedFile.toolCallId)
    : undefined;

  // Initialize tool count ref on mount
  useEffect(() => {
    if (sidebarOpen && toolExecutions.length > 0) {
      previousToolCountRef.current = toolExecutions.length;
    } else {
      previousToolCountRef.current = 0;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Intentionally only sync on sidebar open/close, not on every tool execution
  }, [sidebarOpen]);

  // Auto-follow new tools when at live position during streaming
  useEffect(() => {
    if (!sidebarOpen || !onNavigate || toolExecutions.length === 0) {
      return;
    }

    const currentToolCount = toolExecutions.length;
    const previousToolCount = previousToolCountRef.current;

    // Check if new tools arrived (count increased)
    if (
      isFollowingLive &&
      previousToolCount > 0 &&
      currentIndex >= 0 &&
      currentToolCount > previousToolCount
    ) {
      // Check if we were at the last position before new tools arrived
      const wasAtLive = currentIndex === previousToolCount - 1;

      // An absent selection has index -1, just like an empty replay's last
      // position. Neither means the user chose to follow replayed tools.
      if (wasAtLive) {
        // Navigate to the latest tool execution
        // Since we only extract file operations when output is available,
        // content should always be ready
        const latestTool = toolExecutions[toolExecutions.length - 1];
        if (latestTool) {
          onNavigate(latestTool);
        }
      }
    }

    // Update the ref for next comparison
    previousToolCountRef.current = currentToolCount;
  }, [
    toolExecutions.length,
    isFollowingLive,
    currentIndex,
    sidebarOpen,
    onNavigate,
    toolExecutions,
  ]);

  // Handle deleted messages: close sidebar or navigate to latest when content no longer exists.
  // Reconnect/replay can briefly make the active tool absent from `messages`, so avoid
  // treating the first missing render as a real deletion.
  useEffect(() => {
    if (
      !sidebarOpen ||
      !sidebarContent ||
      isSidebarWorkspaceFiles(sidebarContent)
    ) {
      return;
    }

    if (currentIndex !== -1) {
      return;
    }

    if (status === "submitted" || status === "streaming") {
      return;
    }

    // Browser control has its own authenticated session lifecycle. A command
    // opened from persisted history can be absent from the live stream; do not
    // close or replace its preview while the user is taking control.
    if (missingBrowserSelection) {
      return;
    }

    // currentIndex === -1 means the current sidebarContent is not found in toolExecutions
    // This happens when the message containing this tool was deleted
    const timeoutId = window.setTimeout(() => {
      if (toolExecutions.length > 0 && onNavigate) {
        // Navigate to the latest available tool execution
        onNavigate(toolExecutions[toolExecutions.length - 1]);
      } else {
        // No tool executions left, close the sidebar
        closeSidebar();
      }
    }, MISSING_CONTENT_RECONNECT_GRACE_MS);

    return () => window.clearTimeout(timeoutId);
  }, [
    currentIndex,
    missingBrowserSelection,
    sidebarOpen,
    sidebarContent,
    status,
    toolExecutions,
    onNavigate,
    closeSidebar,
  ]);

  if (!sidebarOpen || !sidebarContent) {
    return null;
  }

  const isWorkspaceFiles = isSidebarWorkspaceFiles(sidebarContent);
  const isFile = isSidebarFile(sidebarContent);
  const isTerminal = isSidebarTerminal(sidebarContent);
  const isProxy = isSidebarProxy(sidebarContent);
  const isWebSearch = isSidebarWebSearch(sidebarContent);
  const isNotes = isSidebarNotes(sidebarContent);
  const isFinding = isSidebarFinding(sidebarContent);
  const isToolError = isSidebarToolError(sidebarContent);
  const isSharedFiles = isSidebarSharedFiles(sidebarContent);

  // Use resolved versions for display metadata so streaming updates are reflected
  const displayContent =
    (isFile && resolvedFile) ||
    (isTerminal && resolvedTerminal) ||
    (isProxy && resolvedProxy) ||
    sidebarContent;

  const actionText = getActionText(displayContent);
  const toolName = getToolName(displayContent);
  const displayTarget = getDisplayTarget(displayContent);
  const headerTitle = isWorkspaceFiles
    ? "Files"
    : isFinding
      ? "Finding"
      : isToolError
        ? "Tool details"
        : isProxy
          ? "HackerAI\u2019s Proxy"
          : "HackerAI\u2019s Computer";

  const handleClose = () => {
    setIsExpanded(false);
    closeSidebar();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!isFullscreen) return;

    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setIsExpanded(false);
    }

    if (e.key === "Tab") {
      const focusableElements = Array.from(
        e.currentTarget.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        // Roving tabs keep unselected tabs at tabIndex -1; they are not stops.
        (element) =>
          element.tabIndex >= 0 && element.getClientRects().length > 0,
      );
      const firstElement = focusableElements[0];
      const lastElement = focusableElements.at(-1);
      if (e.shiftKey && document.activeElement === firstElement) {
        e.preventDefault();
        lastElement?.focus();
      } else if (!e.shiftKey && document.activeElement === lastElement) {
        e.preventDefault();
        firstElement?.focus();
      }
    }
  };

  const handleToggleWrap = () => {
    setIsWrapped(!isWrapped);
  };

  const usesCloseAction = isFinding || isToolError;
  // One parse decides browserRequested (null means not requested) and its
  // diagnostic-only shape, from the same live-resolved terminal text. Parsed
  // only under the same guard that mounts the preview.
  const browserRequestIntent =
    !isWorkspaceFiles && sidebarOpen && browserChatId
      ? agentBrowserPreviewIntent(resolvedTerminal?.command ?? "")
      : null;

  return (
    <div
      ref={sidebarRef}
      className={
        embedded
          ? "h-full min-h-0 w-full"
          : isFullscreen
            ? "fixed inset-0 z-50 h-full w-full bg-background p-4"
            : "h-full w-full top-0 left-0 desktop:top-auto desktop:left-auto desktop:right-auto z-50 fixed desktop:relative desktop:h-full desktop:mr-4 flex-shrink-0"
      }
      role={isFullscreen ? "dialog" : undefined}
      aria-modal={isFullscreen ? true : undefined}
      aria-label={isFullscreen ? headerTitle : undefined}
      onKeyDown={handleKeyDown}
    >
      <div className="h-full w-full">
        <div
          className={
            embedded
              ? "flex h-full w-full"
              : "shadow-[0px_0px_8px_0px_rgba(0,0,0,0.02)] border border-border/20 dark:border-border flex h-full w-full bg-background rounded-[22px]"
          }
        >
          <div
            className={
              embedded
                ? "flex-1 min-w-0 flex flex-col h-full"
                : "flex-1 min-w-0 p-4 flex flex-col h-full"
            }
          >
            {/* Header */}
            {!embedded && (
              <div className="flex items-center gap-2 w-full">
                {backNavigation && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        onClick={backNavigation.onBack}
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        aria-label={backNavigation.label}
                      >
                        <ArrowLeft className="h-5 w-5" aria-hidden />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>{backNavigation.label}</TooltipContent>
                  </Tooltip>
                )}
                <div className="text-foreground text-lg font-semibold flex-1">
                  {headerTitle}
                </div>
                {!computerSidebarOverlay && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        ref={fullscreenButtonRef}
                        onClick={() => setIsExpanded((expanded) => !expanded)}
                        className="hidden desktop:inline-flex w-7 h-7 relative rounded-md items-center justify-center cursor-pointer hover:bg-muted/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        aria-label={
                          isFullscreen ? "Exit full screen" : "Expand sidebar"
                        }
                        aria-pressed={isFullscreen}
                      >
                        {isFullscreen ? (
                          <Minimize2
                            className="w-5 h-5 text-muted-foreground"
                            aria-hidden
                          />
                        ) : (
                          <Maximize2
                            className="w-5 h-5 text-muted-foreground"
                            aria-hidden
                          />
                        )}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {isFullscreen ? "Exit full screen" : "Full screen"}
                    </TooltipContent>
                  </Tooltip>
                )}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={handleClose}
                      className="w-7 h-7 relative rounded-md inline-flex items-center justify-center gap-2.5 cursor-pointer hover:bg-muted/50 transition-colors"
                      aria-label={
                        usesCloseAction ? "Close details" : "Minimize sidebar"
                      }
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Escape" && !isFullscreen) handleClose();
                      }}
                    >
                      {usesCloseAction ? (
                        <X
                          className="w-5 h-5 text-muted-foreground"
                          aria-hidden="true"
                        />
                      ) : (
                        <>
                          <Minimize2 className="w-5 h-5 text-muted-foreground desktop:hidden" />
                          <PanelRight
                            className="hidden desktop:block w-5 h-5 text-muted-foreground"
                            aria-hidden
                          />
                        </>
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {usesCloseAction ? "Close" : "Minimize"}
                  </TooltipContent>
                </Tooltip>
              </div>
            )}
            {isWorkspaceFiles ? (
              <WorkspaceFilesPanel
                chatId={sidebarContent.chatId}
                key={sidebarContent.toolCallId}
                messages={messages}
              />
            ) : (
              <>
                {/* Action Status */}
                <div className="mt-2 flex min-w-0 flex-col gap-1 text-xs text-muted-foreground desktop:flex-row desktop:items-center desktop:gap-2">
                  <div
                    className="shrink-0 whitespace-nowrap"
                    title={
                      isToolError
                        ? `${toolName} needs attention`
                        : `HackerAI is using ${toolName}`
                    }
                  >
                    {isToolError ? (
                      <>
                        <span className="text-foreground">{toolName}</span>{" "}
                        needs attention
                      </>
                    ) : (
                      <>
                        HackerAI is using{" "}
                        <span className="text-foreground">{toolName}</span>
                      </>
                    )}
                  </div>
                  <div
                    aria-hidden="true"
                    className="hidden h-3 w-px shrink-0 bg-border desktop:block"
                  />
                  <div
                    title={`${actionText} ${displayTarget}`}
                    className="min-w-0 truncate desktop:flex-1"
                  >
                    {actionText}
                    {displayTarget && (
                      <code className="ml-1 font-mono">{displayTarget}</code>
                    )}
                  </div>
                </div>

                {sidebarOpen && browserChatId && (
                  <AgentBrowserPreview
                    onReturnToChat={closeSidebar}
                    onVisibilityChange={setBrowserPreviewVisible}
                    onTakeoverRequestConsumed={onTakeoverRequestConsumed}
                    takeoverRequest={
                      isSidebarTerminal(sidebarContent)
                        ? sidebarContent.browserTakeoverRequest
                        : undefined
                    }
                    onContinue={onBrowserContinue}
                    chatId={browserChatId}
                    agentId={browserAgentId}
                    liveSelection={showingLiveContent && isFollowingLive}
                    browserRequested={browserRequestIntent !== null}
                    browserRequestSource={resolvedTerminal?.commandSource}
                    browserRequestIntent={browserRequestIntent}
                    browserRequestPhase={resolvedTerminal?.executionPhase}
                    runActive={status === "streaming" || status === "submitted"}
                    onJumpToLive={handleJumpToLive}
                  />
                )}

                {realtimeRecovery && (
                  <div
                    role="alert"
                    className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                  >
                    <span>Live updates disconnected.</span>
                    <button
                      type="button"
                      onClick={realtimeRecovery.onRetry}
                      className="shrink-0 font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      Reconnect
                    </button>
                  </div>
                )}

                {/* Content Container */}
                <div className="flex flex-col rounded-lg overflow-hidden bg-muted/20 border border-border/30 dark:border-black/30 shadow-[0px_4px_32px_0px_rgba(0,0,0,0.04)] flex-1 min-h-0 mt-[16px]">
                  {/* Unified Header */}
                  <div
                    className={`h-[36px] shrink-0 flex items-center justify-between px-3 w-full bg-muted/30 border-b border-border rounded-t-lg shadow-[inset_0px_1px_0px_0px_rgba(255,255,255,0.1)] ${isTerminal && browserPreviewVisible ? "max-sm:h-auto max-sm:min-h-12 max-sm:flex-wrap max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11" : ""}`}
                  >
                    {/* Title - far left */}
                    <div className="flex items-center gap-2">
                      {isProxy ? (
                        <div className="max-w-[250px] truncate text-muted-foreground text-sm font-medium">
                          Proxy
                        </div>
                      ) : isTerminal ? (
                        <Terminal
                          size={14}
                          className="text-muted-foreground flex-shrink-0"
                        />
                      ) : isWebSearch ? (
                        <div className="max-w-[250px] truncate text-muted-foreground text-sm font-medium text-center">
                          Search
                        </div>
                      ) : isNotes ? (
                        <div className="max-w-[250px] truncate text-muted-foreground text-sm font-medium">
                          Notes
                        </div>
                      ) : isFinding ? (
                        <div className="max-w-[250px] truncate text-muted-foreground text-sm font-medium">
                          Vulnerability report
                        </div>
                      ) : isToolError ? (
                        <div className="max-w-[250px] truncate text-muted-foreground text-sm font-medium">
                          Error details
                        </div>
                      ) : isSharedFiles ? (
                        <div className="max-w-[250px] truncate text-muted-foreground text-sm font-medium">
                          Shared Files
                        </div>
                      ) : isFile && resolvedFile?.action === "searching" ? (
                        <div className="max-w-[250px] truncate text-muted-foreground text-sm font-medium">
                          Search Results
                        </div>
                      ) : isFile && resolvedFile ? (
                        <div className="max-w-[250px] truncate text-muted-foreground text-sm font-medium">
                          {resolvedFile.path.split("/").pop() ||
                            resolvedFile.path}
                        </div>
                      ) : null}
                    </div>

                    {/* Action buttons - far right */}
                    <div
                      className={`flex items-center ${isTerminal && browserPreviewVisible ? "max-sm:min-w-0 max-sm:flex-wrap max-sm:justify-end max-sm:[&>div]:flex-wrap" : ""}`}
                    >
                      {isTerminal &&
                        resolvedTerminal &&
                        browserPreviewVisible && (
                          <ExpandedTerminalButton
                            key={resolvedTerminal.toolCallId}
                            terminal={resolvedTerminal}
                            onExpand={() => setIsFollowingLive(false)}
                          />
                        )}
                      {!isWebSearch &&
                        !isNotes &&
                        !isFinding &&
                        !isToolError &&
                        !isSharedFiles &&
                        !capturedFile && (
                          <CodeActionButtons
                            content={
                              isFile && resolvedFile
                                ? resolvedFile.content
                                : isTerminal && resolvedTerminal
                                  ? resolvedTerminal.output
                                    ? `$ ${resolvedTerminal.command}\n${resolvedTerminal.output}`
                                    : `$ ${resolvedTerminal.command}`
                                  : isProxy && resolvedProxy
                                    ? resolvedProxy.output
                                      ? `$ ${resolvedProxy.command}\n${resolvedProxy.output}`
                                      : `$ ${resolvedProxy.command}`
                                    : ""
                            }
                            filename={
                              isFile
                                ? sidebarContent.action === "searching"
                                  ? "search-results.txt"
                                  : sidebarContent.path.split("/").pop() ||
                                    "code.txt"
                                : "terminal-output.txt"
                            }
                            language={
                              isFile
                                ? sidebarContent.action === "searching"
                                  ? "text"
                                  : sidebarContent.language ||
                                    getLanguageFromPath(sidebarContent.path)
                                : "ansi"
                            }
                            isWrapped={isWrapped}
                            onToggleWrap={handleToggleWrap}
                            variant="sidebar"
                            // xterm manages its own wrapping; the toggle is a no-op
                            // for interactive PTY output.
                            showWrap={
                              !(
                                (isTerminal && resolvedTerminal?.rawBytes) ||
                                (isFile && resolvedFile?.action === "viewing")
                              )
                            }
                          />
                        )}
                    </div>
                  </div>

                  {/* Content */}
                  <div className="flex-1 min-h-0 w-full overflow-hidden bg-background">
                    <div className="flex flex-col min-h-0 h-full relative">
                      <div className="focus-visible:outline-none flex-1 min-h-0 h-full text-sm flex flex-col py-0 outline-none">
                        <div
                          className="font-mono w-full text-xs leading-[18px] flex-1 min-h-0 h-full min-w-0"
                          style={{
                            overflowWrap: "break-word",
                            wordBreak: "break-word",
                            whiteSpace: "pre-wrap",
                          }}
                        >
                          {isFile && resolvedFile && (
                            <>
                              {capturedFile ? (
                                <CapturedFilePreview
                                  key={capturedFile.id}
                                  file={capturedFile}
                                  onClose={closeSidebar}
                                />
                              ) : resolvedFile.action === "viewing" ? (
                                <ViewFileSummary file={resolvedFile} />
                              ) : (
                                <>
                                  {/* Show DiffView for editing/appending actions with diff data */}
                                  {(resolvedFile.action === "editing" ||
                                    resolvedFile.action === "appending") &&
                                  resolvedFile.originalContent !== undefined &&
                                  resolvedFile.modifiedContent !== undefined ? (
                                    <DiffView
                                      originalContent={
                                        resolvedFile.originalContent
                                      }
                                      modifiedContent={
                                        resolvedFile.modifiedContent
                                      }
                                      language={
                                        resolvedFile.language ||
                                        getLanguageFromPath(resolvedFile.path)
                                      }
                                      wrap={isWrapped}
                                    />
                                  ) : (
                                    <ComputerCodeBlock
                                      language={
                                        resolvedFile.action === "searching"
                                          ? "text"
                                          : resolvedFile.language ||
                                            getLanguageFromPath(
                                              resolvedFile.path,
                                            )
                                      }
                                      wrap={isWrapped}
                                      showButtons={false}
                                    >
                                      {resolvedFile.content}
                                    </ComputerCodeBlock>
                                  )}
                                </>
                              )}
                            </>
                          )}
                          {isTerminal && resolvedTerminal && (
                            <TerminalCodeBlock
                              command={resolvedTerminal.command}
                              output={resolvedTerminal.output}
                              isExecuting={resolvedTerminal.isExecuting}
                              isBackground={resolvedTerminal.isBackground}
                              status={
                                resolvedTerminal.isExecuting
                                  ? "streaming"
                                  : "ready"
                              }
                              variant="sidebar"
                              wrap={isWrapped}
                              shellAction={resolvedTerminal.shellAction}
                              rawBytes={resolvedTerminal.rawBytes}
                              executionPhase={resolvedTerminal.executionPhase}
                            />
                          )}
                          {isProxy && resolvedProxy && (
                            <TerminalCodeBlock
                              command={resolvedProxy.command}
                              output={resolvedProxy.output}
                              isExecuting={resolvedProxy.isExecuting}
                              isBackground={false}
                              status={
                                resolvedProxy.isExecuting
                                  ? "streaming"
                                  : "ready"
                              }
                              variant="sidebar"
                              wrap={isWrapped}
                            />
                          )}
                          {isWebSearch && (
                            <div className="flex-1 min-h-0 h-full overflow-y-auto">
                              <div className="flex flex-col px-4 py-3">
                                {sidebarContent.isSearching ? (
                                  <div className="flex items-center justify-center py-8">
                                    <div className="text-muted-foreground text-sm">
                                      Searching...
                                    </div>
                                  </div>
                                ) : sidebarContent.results.length === 0 ? (
                                  <div className="flex items-center justify-center py-8">
                                    <div className="text-muted-foreground text-sm">
                                      {sidebarContent.failure
                                        ? `Search ${sidebarContent.failure}`
                                        : "No results found"}
                                    </div>
                                  </div>
                                ) : (
                                  sidebarContent.results.map(
                                    (result, index) => (
                                      <div
                                        key={`${result.url}-${index}`}
                                        className={`py-3 ${index === 0 ? "pt-0" : ""} ${index < sidebarContent.results.length - 1 ? "border-b border-border/30" : ""}`}
                                      >
                                        <a
                                          href={result.url}
                                          target="_blank"
                                          rel="noreferrer"
                                          className="block text-foreground text-sm font-medium hover:underline line-clamp-2 cursor-pointer"
                                        >
                                          <SourceIcon
                                            url={result.url}
                                            size={16}
                                            className="float-left mr-2 mt-0.5 text-muted-foreground"
                                          />
                                          {result.title}
                                        </a>
                                        {result.content && (
                                          <div className="text-muted-foreground text-xs mt-0.5 line-clamp-3">
                                            {result.content}
                                          </div>
                                        )}
                                      </div>
                                    ),
                                  )
                                )}
                              </div>
                            </div>
                          )}
                          {isSharedFiles && (
                            <div className="flex-1 min-h-0 h-full overflow-y-auto">
                              <div className="flex flex-col gap-2 px-4 py-3">
                                {sidebarContent.isExecuting &&
                                sidebarContent.files.length === 0 ? (
                                  <div className="flex items-center justify-center py-8">
                                    <div className="text-muted-foreground text-sm">
                                      Preparing files...
                                    </div>
                                  </div>
                                ) : sidebarContent.files.length === 0 ? (
                                  <div className="flex items-center justify-center py-8">
                                    <div className="text-muted-foreground text-sm">
                                      No files shared
                                    </div>
                                  </div>
                                ) : (
                                  sidebarContent.files.map((file, index) => (
                                    <FilePartRenderer
                                      key={file.fileId || `file-${index}`}
                                      part={{
                                        fileId: file.fileId as
                                          Id<"files"> | undefined,
                                        s3Key: file.s3Key,
                                        name: file.name,
                                        filename: file.name,
                                        mediaType: file.mediaType,
                                      }}
                                      partIndex={index}
                                      messageId={sidebarContent.toolCallId}
                                      totalFileParts={
                                        sidebarContent.files.length
                                      }
                                    />
                                  ))
                                )}
                              </div>
                            </div>
                          )}
                          {isFinding && (
                            <FindingDetail
                              findingId={sidebarContent.findingId}
                              surface="computer_sidebar"
                              className="font-sans"
                            />
                          )}
                          {isToolError && (
                            <ToolErrorDetail content={sidebarContent} />
                          )}
                          {isNotes && (
                            <div className="flex-1 min-h-0 h-full overflow-y-auto">
                              <div className="flex flex-col px-4 py-3">
                                {sidebarContent.isExecuting ? (
                                  <div className="flex items-center justify-center py-8">
                                    <div className="text-muted-foreground text-sm">
                                      Processing...
                                    </div>
                                  </div>
                                ) : sidebarContent.error ? (
                                  <div
                                    role="alert"
                                    className="py-8 text-center text-sm text-muted-foreground break-words"
                                  >
                                    {sidebarContent.error}
                                  </div>
                                ) : sidebarContent.action === "update" &&
                                  sidebarContent.modified ? (
                                  // Update action: show before/after comparison
                                  <div className="space-y-4">
                                    {sidebarContent.original && (
                                      <div>
                                        <div className="text-xs text-muted-foreground font-medium mb-2">
                                          Before
                                        </div>
                                        <div className="bg-muted/30 rounded-md p-3">
                                          <div className="flex items-center gap-2 mb-1">
                                            <span className="text-foreground text-sm font-medium">
                                              {sidebarContent.original.title}
                                            </span>
                                            <span
                                              className={`text-xs flex-shrink-0 ${getCategoryColor(sidebarContent.original.category as NoteCategory)}`}
                                            >
                                              {sidebarContent.original.category}
                                            </span>
                                          </div>
                                          <div className="text-muted-foreground text-sm whitespace-pre-wrap">
                                            {sidebarContent.original.content}
                                          </div>
                                          {sidebarContent.original.tags.length >
                                            0 && (
                                            <div className="flex gap-1 mt-2 flex-wrap">
                                              {sidebarContent.original.tags.map(
                                                (tag) => (
                                                  <span
                                                    key={tag}
                                                    className="text-xs bg-muted px-1.5 py-0.5 rounded"
                                                  >
                                                    {tag}
                                                  </span>
                                                ),
                                              )}
                                            </div>
                                          )}
                                        </div>
                                      </div>
                                    )}
                                    <div>
                                      <div className="text-xs text-muted-foreground font-medium mb-2">
                                        After
                                      </div>
                                      <div className="bg-muted/30 rounded-md p-3">
                                        <div className="flex items-center gap-2 mb-1">
                                          <span className="text-foreground text-sm font-medium">
                                            {sidebarContent.modified.title}
                                          </span>
                                          <span
                                            className={`text-xs flex-shrink-0 ${getCategoryColor(sidebarContent.modified.category as NoteCategory)}`}
                                          >
                                            {sidebarContent.modified.category}
                                          </span>
                                        </div>
                                        <div className="text-muted-foreground text-sm whitespace-pre-wrap">
                                          {sidebarContent.modified.content}
                                        </div>
                                        {sidebarContent.modified.tags.length >
                                          0 && (
                                          <div className="flex gap-1 mt-2 flex-wrap">
                                            {sidebarContent.modified.tags.map(
                                              (tag) => (
                                                <span
                                                  key={tag}
                                                  className="text-xs bg-muted px-1.5 py-0.5 rounded"
                                                >
                                                  {tag}
                                                </span>
                                              ),
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                ) : sidebarContent.action === "delete" ? (
                                  // Delete action: show confirmation
                                  <div className="flex items-center justify-center py-8">
                                    <div className="text-muted-foreground text-sm">
                                      Note &quot;{sidebarContent.affectedTitle}
                                      &quot; deleted
                                    </div>
                                  </div>
                                ) : sidebarContent.notes.length === 0 ? (
                                  <div className="flex items-center justify-center py-8">
                                    <div className="text-muted-foreground text-sm">
                                      No notes found
                                    </div>
                                  </div>
                                ) : (
                                  sidebarContent.notes.map((note, index) => {
                                    const meta = getNoteMetaSegments(note);
                                    return (
                                      <div
                                        key={note.note_id}
                                        className={`py-3 ${index === 0 ? "pt-0" : ""} ${index < sidebarContent.notes.length - 1 ? "border-b border-border/30" : ""}`}
                                      >
                                        <div className="flex items-center gap-2 mb-1">
                                          <span className="text-foreground text-sm font-medium min-w-0 break-words">
                                            {note.title}
                                          </span>
                                          <span
                                            className={`text-xs flex-shrink-0 ${getCategoryColor(note.category)}`}
                                          >
                                            {note.category}
                                          </span>
                                        </div>
                                        {meta.length > 0 && (
                                          <div className="-mt-0.5 mb-1 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                                            {meta.map(
                                              (segment, segmentIndex) => (
                                                <span
                                                  key={segment}
                                                  className={`min-w-0 max-w-full whitespace-nowrap ${segmentIndex === 0 && note.target ? "truncate font-mono" : ""}`}
                                                >
                                                  {segmentIndex > 0 && (
                                                    <span
                                                      aria-hidden="true"
                                                      className="mr-1.5"
                                                    >
                                                      ·
                                                    </span>
                                                  )}
                                                  {segment}
                                                </span>
                                              ),
                                            )}
                                          </div>
                                        )}
                                        <div
                                          className={`text-muted-foreground text-sm whitespace-pre-wrap break-words ${sidebarContent.action === "list" && note.preview_truncated ? "line-clamp-2" : ""}`}
                                        >
                                          {note.content}
                                        </div>
                                        {sidebarContent.action === "get" &&
                                          note.partial_content && (
                                            <div className="mt-2 text-xs text-muted-foreground">
                                              Showing part of a long note.
                                            </div>
                                          )}
                                        {note.tags.length > 0 && (
                                          <div className="flex gap-1 mt-2 flex-wrap">
                                            {note.tags.map((tag) => (
                                              <span
                                                key={tag}
                                                className="text-xs bg-muted px-1.5 py-0.5 rounded"
                                              >
                                                {tag}
                                              </span>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })
                                )}
                                {!sidebarContent.isExecuting &&
                                  !sidebarContent.error &&
                                  sidebarContent.action === "list" &&
                                  sidebarContent.hasMore && (
                                    <div className="mt-1 border-t border-border/30 pt-3 text-xs text-muted-foreground">
                                      Partial list: showing one page. More notes
                                      may match.
                                    </div>
                                  )}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Navigation Footer */}
                  <div className="mt-auto flex w-full items-center gap-2 px-4 h-[44px] relative bg-background border-t border-border">
                    <div className="flex items-center" dir="ltr">
                      <button
                        type="button"
                        onClick={handlePrev}
                        disabled={!canGoPrev}
                        className={`flex items-center justify-center w-[24px] h-[24px] transition-colors cursor-pointer ${
                          !canGoPrev
                            ? "text-muted-foreground/30 cursor-not-allowed"
                            : "text-muted-foreground hover:text-blue-500"
                        }`}
                        aria-label="Previous tool execution"
                      >
                        <SkipBack size={16} />
                      </button>
                      <button
                        type="button"
                        onClick={
                          missingBrowserSelection
                            ? handleJumpToLive
                            : handleNext
                        }
                        disabled={!canGoNext}
                        className={`flex items-center justify-center w-[24px] h-[24px] transition-colors cursor-pointer ${
                          !canGoNext
                            ? "text-muted-foreground/30 cursor-not-allowed"
                            : "text-muted-foreground hover:text-blue-500"
                        }`}
                        aria-label={
                          missingBrowserSelection
                            ? "Latest available tool execution"
                            : "Next tool execution"
                        }
                      >
                        <SkipForward size={16} />
                      </button>
                    </div>
                    <div
                      className="group touch-none group relative hover:z-10 flex h-1 flex-1 min-w-0 cursor-pointer select-none items-center"
                      onClick={handleSliderClick}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          // Focus the slider handle for keyboard navigation
                          const handle = e.currentTarget.querySelector(
                            '[role="slider"]',
                          ) as HTMLElement;
                          handle?.focus();
                        }
                      }}
                    >
                      <span className="relative h-full w-full rounded-full bg-muted">
                        <span
                          className="absolute h-full rounded-full bg-blue-500"
                          style={{
                            left: "0%",
                            width: `${getProgressPercentage}%`,
                          }}
                        ></span>
                      </span>
                      {currentIndex >= 0 && (
                        <span
                          className="absolute -translate-x-1/2 p-[3px]"
                          style={{
                            left: `${getProgressPercentage}%`,
                          }}
                        >
                          <span
                            role="slider"
                            tabIndex={0}
                            aria-valuemin={0}
                            aria-valuemax={maxIndex}
                            aria-valuenow={currentIndex}
                            aria-label={`Tool execution ${currentIndex + 1} of ${toolExecutions.length}`}
                            className="relative block h-[14px] w-[14px] rounded-full bg-blue-500 transition-all focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 border-2 border-background drop-shadow-[0px_1px_4px_rgba(0,0,0,0.06)]"
                          ></span>
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1 text-sm ms-[2px] cursor-default">
                      <div
                        className={`h-[8px] w-[8px] rounded-full ${
                          status === "streaming"
                            ? "bg-green-500"
                            : "bg-muted-foreground"
                        }`}
                      ></div>
                      <span
                        className={
                          status === "streaming"
                            ? "text-foreground"
                            : "text-muted-foreground"
                        }
                      >
                        live
                      </span>
                    </div>
                    {toolExecutions.length > 0 &&
                      (!showingLiveContent || !isFollowingLive) && (
                        <button
                          onClick={handleJumpToLive}
                          className="h-10 px-4 border border-border flex items-center gap-2 bg-background hover:bg-muted shadow-[0px_5px_16px_0px_rgba(0,0,0,0.1),0px_0px_1.25px_0px_rgba(0,0,0,0.1)] rounded-full cursor-pointer absolute left-[50%] translate-x-[-50%]"
                          style={{ bottom: "calc(100% + 10px)" }}
                          aria-label="Jump to live"
                        >
                          <Play size={16} className="text-foreground" />
                          <span className="text-foreground text-sm font-medium">
                            Jump to live
                          </span>
                        </button>
                      )}
                    <div></div>
                  </div>
                </div>
                <TodoPanel status={status} placement="sidebar" />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

const SubagentComputerSidebar = ({
  chatId,
  closeSidebar,
  parentMessages,
  openSidebar,
  replaceSidebarContent,
  origin,
  sidebarContent,
  onBrowserContinue,
  capturedFilesEnabled,
}: {
  onBrowserContinue?: (message: { id: string; text: string }) => Promise<void>;
  capturedFilesEnabled: boolean;
  chatId: string;
  closeSidebar: () => void;
  parentMessages: any[];
  openSidebar: (content: SidebarContent) => void;
  /** Background replacement that is not an explicit open request. */
  replaceSidebarContent: (content: SidebarContent) => void;
  origin: SidebarSubagentOrigin;
  sidebarContent: SidebarContent;
}) => {
  const run = useQuery(api.subagents.getOwned, {
    subagentId: origin.subagentId,
  });
  const persisted = useQuery(api.subagents.getMessagesOwned, {
    subagentId: origin.subagentId,
  });
  const active = !!run && SUBAGENT_ACTIVE_STATUSES.has(run.status);
  const followLiveOnOpen =
    origin.liveToolCallId !== undefined &&
    origin.liveToolCallId === sidebarContent.toolCallId;
  const isFollowingLiveRef = useRef(followLiveOnOpen);
  const sawActiveRunRef = useRef(false);
  const parentBoundaryToolCallIdRef = useRef(origin.returnContent.toolCallId);
  const handedOffToParentRef = useRef(false);
  const hasPersistedAssistant = persisted?.some(
    (message) => message.role === "assistant",
  );
  const {
    message: liveMessage,
    state: realtimeState,
    retry: retryRealtime,
  } = useSubagentRealtime({
    subagentId: origin.subagentId,
    enabled:
      !!run?.trigger_run_id &&
      (active || (persisted !== undefined && !hasPersistedAssistant)),
  });

  const messages = useMemo(() => {
    const saved = (persisted ?? []).map((message): UIMessage => ({
      id: `${origin.subagentId}-${message.sequence}`,
      role: message.role,
      parts: message.parts as UIMessage["parts"],
    }));
    return liveMessage && !hasPersistedAssistant
      ? [...saved, liveMessage]
      : saved;
  }, [hasPersistedAssistant, liveMessage, origin.subagentId, persisted]);
  const parentToolExecutions = useMemo(
    () => extractAllSidebarContent(parentMessages),
    [parentMessages],
  );

  const navigateWithinSubagent = useCallback(
    (content: SidebarContent) => openSidebar({ ...content, origin }),
    [openSidebar, origin],
  );
  const returnToSubagent = useCallback(
    () => openSidebar(origin.returnContent),
    [openSidebar, origin.returnContent],
  );
  const handleFollowingLiveChange = useCallback((isFollowingLive: boolean) => {
    isFollowingLiveRef.current = isFollowingLive;
  }, []);
  const timelineStatus: ChatStatus =
    run === undefined || persisted === undefined || active
      ? "streaming"
      : "ready";

  useEffect(() => {
    if (!active) return;
    sawActiveRunRef.current = true;
    const latestParentTool = parentToolExecutions.at(-1);
    if (latestParentTool?.toolCallId) {
      parentBoundaryToolCallIdRef.current = latestParentTool.toolCallId;
    }
  }, [active, parentToolExecutions]);

  useEffect(() => {
    if (
      run === undefined ||
      active ||
      !sawActiveRunRef.current ||
      !isFollowingLiveRef.current ||
      handedOffToParentRef.current
    ) {
      return;
    }

    const boundaryIndex = parentToolExecutions.findIndex(
      (content) => content.toolCallId === parentBoundaryToolCallIdRef.current,
    );
    if (boundaryIndex < 0) return;

    const nextParentTool = parentToolExecutions.at(-1);
    if (!nextParentTool || boundaryIndex === parentToolExecutions.length - 1) {
      return;
    }

    handedOffToParentRef.current = true;
    // Automatic handoff keeps whichever Computer tab the user last selected.
    replaceSidebarContent(nextParentTool);
  }, [active, replaceSidebarContent, parentToolExecutions, run]);

  return (
    <ComputerSidebarBase
      onBrowserContinue={onBrowserContinue}
      sidebarOpen
      browserChatId={chatId}
      browserAgentId={origin.subagentId}
      capturedFilesEnabled={capturedFilesEnabled}
      sidebarContent={sidebarContent}
      closeSidebar={closeSidebar}
      messages={messages}
      onNavigate={navigateWithinSubagent}
      status={timelineStatus}
      followLiveOnOpen={followLiveOnOpen}
      pinHistoricalNavigation
      onFollowingLiveChange={handleFollowingLiveChange}
      backNavigation={{
        label: "Back to subagent",
        onBack: returnToSubagent,
      }}
      realtimeRecovery={
        realtimeState === "error" && active && !hasPersistedAssistant
          ? { onRetry: retryRealtime }
          : undefined
      }
    />
  );
};

// Wrapper for normal chats using GlobalState
export const ComputerSidebar: React.FC<{
  stopGoalRunBeforeControl?: (runId: string) => Promise<boolean>;
  continueGoal?: React.ComponentProps<typeof AgentGoalEditor>["continueGoal"];
  chatId?: string;
  userId?: string;
  initialWorkspaceState?: PersistedChatComputerSidebarState;
  messages?: any[];
  status?: ChatStatus;
  onBrowserContinue?: (message: { id: string; text: string }) => Promise<void>;
}> = ({
  chatId,
  userId,
  initialWorkspaceState,
  messages,
  status,
  onBrowserContinue,
  stopGoalRunBeforeControl,
  continueGoal,
}) => {
  const {
    sidebarOpen,
    sidebarContent,
    sidebarOpenRequest,
    setSidebarContent,
    closeSidebar,
    openSidebar,
    consumeBrowserTakeoverRequest,
  } = useGlobalState();
  const [initialWorkspaceFileTabs] = useState<
    readonly CachedWorkspaceFileTab[] | undefined
  >(() =>
    chatId ? getCachedComputerWorkspaceFileTabs(chatId, userId) : undefined,
  );
  const handleWorkspaceStateChange = useCallback(
    (state: Omit<PersistedChatComputerSidebarState, "open" | "updatedAt">) => {
      if (!chatId) return;
      writeChatComputerSidebarState(chatId, state, userId);
    },
    [chatId, userId],
  );
  const handleWorkspaceFileTabsChange = useCallback(
    (tabs: readonly CachedWorkspaceFileTab[]) => {
      if (!chatId) return;
      setCachedComputerWorkspaceFileTabs(chatId, tabs, userId);
    },
    [chatId, userId],
  );

  const tabsEnabled = useWorkspaceFilesEnabled(chatId);
  // The same decision that renders ComputerWorkspace gates captured-file views.
  const workspaceFilesAvailable = tabsEnabled && !!chatId;

  const [goalDraft, setGoalDraft] = useState<GoalEditorDraft>();
  const keepGoalDraft = useCallback((draft: GoalEditorDraft | undefined) => {
    setGoalDraft(draft);
  }, []);
  const closeGoalEditor = useCallback(() => {
    setGoalDraft(undefined);
    closeSidebar();
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLButtonElement>(
          '[aria-label="Edit goal"], [aria-label="Show goal controls"], [aria-label="Show goal details"]',
        )
        ?.focus(),
    );
  }, [closeSidebar]);

  const editorChatId =
    sidebarOpen &&
    sidebarContent &&
    "kind" in sidebarContent &&
    sidebarContent.kind === "goal"
      ? sidebarContent.chatId
      : undefined;
  const editorGoal = useQuery(
    api.agentGoals.get,
    editorChatId ? { chatId: editorChatId } : "skip",
  );
  const dismissFinishedGoal = useCallback(() => {
    if (chatId && editorChatId === chatId) {
      const saved = readChatComputerSidebarState(chatId, userId);
      if (saved?.nestedView?.kind === "goal") {
        writeChatComputerSidebarState(
          chatId,
          { ...saved, nestedView: undefined },
          userId,
        );
      }
    }
    closeSidebar({ preserveForChat: true });
  }, [chatId, editorChatId, userId, closeSidebar]);
  const lastEditorGoal = useRef<
    | {
        chatId: string;
        id: string;
        startedAt?: number;
        state: string;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    if (!editorChatId) {
      lastEditorGoal.current = undefined;
      return;
    }
    if (editorGoal === undefined) return;
    const previous = lastEditorGoal.current;
    if (editorGoal === null) {
      // Only close the goal being viewed. A preserved draft may belong to an
      // older objective while another goal is being replaced or cleared.
      lastEditorGoal.current = undefined;
      if (
        previous?.chatId === editorChatId &&
        (!goalDraft ||
          (goalDraft.chatId === editorChatId &&
            goalDraft.original._id === previous.id &&
            goalDraft.original.startedAt === previous.startedAt))
      )
        dismissFinishedGoal();
      return;
    }
    lastEditorGoal.current = {
      chatId: editorChatId,
      id: editorGoal._id,
      startedAt: editorGoal.startedAt,
      state: editorGoal.state,
    };
    if (
      editorGoal.state === "achieved" &&
      previous?.state !== "achieved" &&
      previous?.chatId === editorChatId &&
      previous.id === editorGoal._id &&
      previous.startedAt === editorGoal.startedAt &&
      (!goalDraft ||
        (goalDraft.chatId === editorChatId &&
          goalDraft.original._id === editorGoal._id &&
          goalDraft.original.startedAt === editorGoal.startedAt))
    )
      dismissFinishedGoal();
  }, [editorChatId, editorGoal, goalDraft, dismissFinishedGoal]);

  useEffect(() => {
    if (!chatId || editorChatId !== chatId) return;
    writeChatComputerSidebarState(
      chatId,
      {
        activeTab: "activity",
        ...readChatComputerSidebarState(chatId, userId),
        nestedView: { kind: "goal" },
      },
      userId,
    );
  }, [chatId, editorChatId, userId]);

  const subagents =
    sidebarOpen && sidebarContent && isSidebarSubagents(sidebarContent)
      ? sidebarContent
      : null;
  const origin =
    sidebarOpen && sidebarContent?.origin?.kind === "subagent"
      ? sidebarContent.origin
      : null;
  // Computer shows subagents as tabs; without Computer tabs they keep their own panel.
  const standaloneSubagents = workspaceFilesAvailable ? null : subagents;
  // The Goal editor and nested views hide Computer without unmounting its tabs.
  const hasNestedView = !!editorChatId || !!standaloneSubagents || !!origin;
  // Opens aimed at a nested view are not Computer open requests; otherwise a later
  // background return to Computer would replay them and leave the selected tab.
  const [openRequests, setOpenRequests] = useState({
    seen: sidebarOpenRequest,
    workspace: sidebarOpenRequest,
  });
  if (openRequests.seen !== sidebarOpenRequest) {
    setOpenRequests({
      seen: sidebarOpenRequest,
      workspace:
        sidebarOpen && !hasNestedView
          ? sidebarOpenRequest
          : openRequests.workspace,
    });
  }

  // Keep only the draft controller alive while closed, not browser viewers or polls.
  if (!sidebarOpen && !tabsEnabled) return null;

  return (
    <>
      {workspaceFilesAvailable && (
        <ComputerWorkspace
          chatId={chatId}
          messages={messages ?? []}
          open={sidebarOpen && !hasNestedView}
          selection={hasNestedView ? null : sidebarContent}
          openRequest={openRequests.workspace}
          initialWorkspaceState={initialWorkspaceState}
          initialWorkspaceFileTabs={initialWorkspaceFileTabs}
          onWorkspaceStateChange={handleWorkspaceStateChange}
          onWorkspaceFileTabsChange={handleWorkspaceFileTabsChange}
          onClose={closeSidebar}
          renderActivity={(content, visible) => (
            <ComputerSidebarBase
              embedded
              sidebarOpen={visible}
              sidebarContent={content}
              closeSidebar={closeSidebar}
              messages={messages}
              status={status}
              onNavigate={setSidebarContent}
              browserChatId={chatId}
              onBrowserContinue={onBrowserContinue}
              onTakeoverRequestConsumed={consumeBrowserTakeoverRequest}
              capturedFilesEnabled
            />
          )}
        />
      )}
      {editorChatId ? (
        <AgentGoalEditor
          key={editorChatId}
          chatId={editorChatId}
          onClose={closeGoalEditor}
          continueGoal={editorChatId === chatId ? continueGoal : undefined}
          draft={goalDraft?.chatId === editorChatId ? goalDraft : undefined}
          onDraftChange={keepGoalDraft}
          stopRunBeforeControl={
            editorChatId === chatId ? stopGoalRunBeforeControl : undefined
          }
        />
      ) : standaloneSubagents ? (
        <SubagentsSidebar
          key={standaloneSubagents.toolCallId}
          content={standaloneSubagents}
          closeSidebar={closeSidebar}
        />
      ) : origin && sidebarContent ? (
        <SubagentComputerSidebar
          onBrowserContinue={onBrowserContinue}
          key={origin.subagentId}
          capturedFilesEnabled={workspaceFilesAvailable}
          chatId={chatId ?? ""}
          closeSidebar={closeSidebar}
          parentMessages={messages ?? []}
          openSidebar={openSidebar}
          replaceSidebarContent={setSidebarContent}
          origin={origin}
          sidebarContent={sidebarContent}
        />
      ) : (
        !workspaceFilesAvailable &&
        sidebarOpen && (
          <ComputerSidebarBase
            onBrowserContinue={onBrowserContinue}
            onTakeoverRequestConsumed={consumeBrowserTakeoverRequest}
            sidebarOpen={sidebarOpen}
            browserChatId={chatId}
            sidebarContent={sidebarContent}
            closeSidebar={closeSidebar}
            messages={messages}
            onNavigate={openSidebar}
            status={status}
          />
        )
      )}
    </>
  );
};
