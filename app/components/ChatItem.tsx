"use client";

import { useDeletionConfirmation } from "@/app/hooks/useDeletionConfirmation";
import React, { useCallback, useEffect, useId, useState, useRef } from "react";
import dynamic from "next/dynamic";
import { useRouter, usePathname } from "next/navigation";
import { ConvexError } from "convex/values";
import {
  useGlobalStateActions,
  useOptimisticChatId,
} from "../contexts/GlobalState";
import { useIsMobile } from "@/hooks/use-mobile";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { Id } from "@/convex/_generated/dataModel";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  Ellipsis,
  Trash2,
  Edit2,
  Split,
  Share,
  Pin,
  PinOff,
  LoaderCircle,
  MessageCircleQuestionMark,
  ShieldAlert,
  Hand,
  Folder,
  FolderInput,
  FolderMinus,
  FolderPlus,
  ListPlus,
  AppWindow,
  CircleDot,
  Link2,
} from "lucide-react";
import {
  PointMenu,
  contextMenuPoint,
  isContextMenuKey,
  isOwnDomEvent,
  type MenuPoint,
} from "@/components/ui/task-context-menu";
import {
  openTaskWindow,
  recordDesktopAction,
  useDesktopWorkflow,
} from "@/app/contexts/DesktopWorkflow";
import { TaskInlineRename } from "./TaskInlineRename";
import { useDraggable } from "@dnd-kit/core";
import { useMutation } from "convex/react";
import { api } from "@/convex/_generated/api";
import {
  hasOpenChatComputerSidebarState,
  markSidebarTaskUnread,
  markSidebarTaskVisited,
  removeChatComputerSidebarState,
  removeDraft,
} from "@/lib/utils/client-storage";
import { clearQuestionAnswers } from "@/lib/utils/question-answer-storage";
import { evictCachedComputerWorkspaceFileTabs } from "@/lib/utils/computer-sidebar-tab-cache";
import { openSettingsDialog } from "@/lib/utils/settings-dialog";
import { MoveChatToProjectDialog } from "./MoveChatToProjectDialog";
import { ProjectCreateDialog } from "./ProjectCreateDialog";
import { usePinChat, useUnpinChat } from "../hooks/useChats";
import { useMoveChatToProjectAction } from "../hooks/useMoveChatToProjectAction";
import type { SidebarChatDragData } from "./sidebar-chat-drag";
import { formatTaskTitle, formatTaskUiCopy } from "@/app/utils/task-ui-copy";
import { useSidebarProjectList } from "@/app/contexts/SidebarProjectList";
import { useOptionalChatRoutePresentation } from "@/app/contexts/ChatRoutePresentationContext";
import { useSidebarTaskUnreadCompletion } from "@/app/hooks/useSidebarTaskUnreadCompletion";
import {
  SidebarActiveTaskIcon,
  SidebarActiveTaskLines,
} from "./SidebarActiveTaskContent";
import { useHoldActiveTasks } from "./SidebarActiveTasksHold";
import { SidebarTaskAge } from "./SidebarTaskAge";
import type { SidebarInputReason } from "./sidebar-chat-status";
import {
  getRouteChatIdFromPathname,
  NEW_CHAT_OPTIMISTIC_ID,
} from "./chat-route";

const ShareDialog = dynamic(
  () => import("./ShareDialog").then((module) => module.ShareDialog),
  { ssr: false },
);

interface ChatItemProps {
  id: string;
  title: string;
  projectId?: Id<"projects">;
  indentContent?: boolean;
  isActive?: boolean;
  isBranched?: boolean;
  branchedFromTitle?: string;
  shareId?: string;
  isPinned?: boolean;
  isStreaming?: boolean;
  isAwaitingApproval?: boolean;
  needsInputReason?: SidebarInputReason;
  updatedAt?: number;
  lastRunFinishedAt?: number;
  findingCount?: number;
  /**
   * Makes this a row of the Active list, with what the task needs or is doing
   * on its second line. Empty when there is nothing to say.
   */
  activeDetail?: string;
  runStartedAt?: number;
}

const CHAT_OPTIONS_CONTENT_CLASS =
  "min-w-52 rounded-xl border-border/80 p-1.5 shadow-xl";
const CHAT_OPTION_ITEM_CLASS =
  "h-9 gap-2.5 rounded-md px-2.5 py-1.5 text-sm font-normal text-foreground focus:bg-accent focus:text-foreground data-[highlighted]:bg-accent data-[highlighted]:text-foreground";
const CHAT_OPTION_DESTRUCTIVE_ITEM_CLASS =
  "h-9 gap-2.5 rounded-md px-2.5 py-1.5 text-sm font-normal text-destructive focus:bg-destructive/10 focus:text-destructive data-[highlighted]:bg-destructive/10 data-[highlighted]:text-destructive";
const CHAT_OPTIONS_SEPARATOR_CLASS = "mx-1 my-1 bg-border/80";
const CHAT_OPTION_ICON_CLASS = "size-4 shrink-0 text-foreground/75";

interface ChatItemMenuItemsProps {
  id: string;
  projectId?: Id<"projects">;
  isPinned: boolean;
  desktopInteractions: boolean;
  showMarkUnread: boolean;
  showOpenInNewWindow: boolean;
  movingProjectId: ReturnType<
    typeof useMoveChatToProjectAction
  >["movingDestination"];
  closeMenus: () => void;
  handleShare: (e: React.MouseEvent) => void;
  handleCopyPrivateLink: () => Promise<void>;
  handleRename: (e: React.MouseEvent) => void;
  handleMarkUnread: () => void;
  handlePin: (e: React.MouseEvent) => Promise<void>;
  handleUnpin: (e: React.MouseEvent) => Promise<void>;
  handleCreateProject: () => void;
  handleProjectMove: (
    nextProjectId: Id<"projects"> | null,
    nextProjectName?: string,
  ) => Promise<boolean>;
  handleMoveToProject: (e: React.MouseEvent) => void;
  handleDeleteClick: (e: React.MouseEvent) => void;
}

const ChatItemMenuItems: React.FC<ChatItemMenuItemsProps> = ({
  id,
  projectId,
  isPinned,
  desktopInteractions,
  showMarkUnread,
  showOpenInNewWindow,
  movingProjectId,
  closeMenus,
  handleShare,
  handleCopyPrivateLink,
  handleRename,
  handleMarkUnread,
  handlePin,
  handleUnpin,
  handleCreateProject,
  handleProjectMove,
  handleMoveToProject,
  handleDeleteClick,
}) => {
  const {
    projects,
    paginationStatus: projectPaginationStatus,
    loadMoreProjects,
  } = useSidebarProjectList();
  const destinationProjects =
    projects?.filter((project) => project._id !== projectId) ?? [];

  return (
    <>
      <DropdownMenuItem
        className={CHAT_OPTION_ITEM_CLASS}
        onClick={handleShare}
      >
        <Share className={CHAT_OPTION_ICON_CLASS} aria-hidden="true" />
        Share
      </DropdownMenuItem>
      {desktopInteractions ? (
        <DropdownMenuItem
          className={CHAT_OPTION_ITEM_CLASS}
          onSelect={() => void handleCopyPrivateLink()}
        >
          <Link2 className={CHAT_OPTION_ICON_CLASS} aria-hidden="true" />
          Copy private link
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        className={CHAT_OPTION_ITEM_CLASS}
        onClick={handleRename}
      >
        <Edit2 className={CHAT_OPTION_ICON_CLASS} aria-hidden="true" />
        Rename
      </DropdownMenuItem>
      {showMarkUnread || showOpenInNewWindow ? (
        <>
          <DropdownMenuSeparator className={CHAT_OPTIONS_SEPARATOR_CLASS} />
          {showMarkUnread ? (
            <DropdownMenuItem
              className={CHAT_OPTION_ITEM_CLASS}
              onSelect={handleMarkUnread}
            >
              <CircleDot
                className={CHAT_OPTION_ICON_CLASS}
                aria-hidden="true"
              />
              Mark as unread
            </DropdownMenuItem>
          ) : null}
          {showOpenInNewWindow ? (
            <DropdownMenuItem
              className={CHAT_OPTION_ITEM_CLASS}
              onSelect={() => {
                closeMenus();
                void openTaskWindow(id);
              }}
            >
              <AppWindow
                className={CHAT_OPTION_ICON_CLASS}
                aria-hidden="true"
              />
              Open in new window
            </DropdownMenuItem>
          ) : null}
        </>
      ) : null}
      <DropdownMenuSeparator className={CHAT_OPTIONS_SEPARATOR_CLASS} />
      {isPinned ? (
        <DropdownMenuItem
          className={CHAT_OPTION_ITEM_CLASS}
          onClick={handleUnpin}
        >
          <PinOff className={CHAT_OPTION_ICON_CLASS} aria-hidden="true" />
          Unpin
        </DropdownMenuItem>
      ) : (
        <DropdownMenuItem
          className={CHAT_OPTION_ITEM_CLASS}
          onClick={handlePin}
        >
          <Pin className={CHAT_OPTION_ICON_CLASS} aria-hidden="true" />
          Pin
        </DropdownMenuItem>
      )}
      {projects && projects.length > 0 ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={CHAT_OPTION_ITEM_CLASS}>
            <FolderInput
              className={CHAT_OPTION_ICON_CLASS}
              aria-hidden="true"
            />
            Move to project
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent
            className={CHAT_OPTIONS_CONTENT_CLASS}
            onClick={(event) => event.stopPropagation()}
          >
            <DropdownMenuItem
              className={CHAT_OPTION_ITEM_CLASS}
              disabled={movingProjectId !== null}
              onSelect={handleCreateProject}
            >
              <FolderPlus
                className={CHAT_OPTION_ICON_CLASS}
                aria-hidden="true"
              />
              New project
            </DropdownMenuItem>
            <DropdownMenuSeparator className={CHAT_OPTIONS_SEPARATOR_CLASS} />
            {projectId ? (
              <>
                <DropdownMenuItem
                  className={CHAT_OPTION_ITEM_CLASS}
                  disabled={movingProjectId !== null}
                  onSelect={() => void handleProjectMove(null)}
                >
                  <FolderMinus
                    className={CHAT_OPTION_ICON_CLASS}
                    aria-hidden="true"
                  />
                  Remove from project
                </DropdownMenuItem>
                {destinationProjects.length > 0 ? (
                  <DropdownMenuSeparator
                    className={CHAT_OPTIONS_SEPARATOR_CLASS}
                  />
                ) : null}
              </>
            ) : null}
            {destinationProjects.map((project) => (
              <DropdownMenuItem
                key={project._id}
                className={CHAT_OPTION_ITEM_CLASS}
                disabled={movingProjectId !== null}
                onSelect={() =>
                  void handleProjectMove(project._id, project.name)
                }
              >
                <Folder className={CHAT_OPTION_ICON_CLASS} aria-hidden="true" />
                <span className="min-w-0 truncate" dir="auto">
                  {project.name}
                </span>
              </DropdownMenuItem>
            ))}
            {projectPaginationStatus === "LoadingMore" ? (
              <DropdownMenuItem className={CHAT_OPTION_ITEM_CLASS} disabled>
                <LoaderCircle
                  className={`${CHAT_OPTION_ICON_CLASS} animate-spin motion-reduce:animate-none`}
                  aria-hidden="true"
                />
                Loading more projects…
              </DropdownMenuItem>
            ) : null}
            {projectPaginationStatus === "CanLoadMore" && loadMoreProjects ? (
              <DropdownMenuItem
                className={CHAT_OPTION_ITEM_CLASS}
                onSelect={(event) => {
                  event.preventDefault();
                  loadMoreProjects(10);
                }}
              >
                <ListPlus
                  className={CHAT_OPTION_ICON_CLASS}
                  aria-hidden="true"
                />
                Show more projects
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : (
        <DropdownMenuItem
          className={CHAT_OPTION_ITEM_CLASS}
          onClick={handleMoveToProject}
        >
          <FolderInput className={CHAT_OPTION_ICON_CLASS} aria-hidden="true" />
          Move to project…
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator className={CHAT_OPTIONS_SEPARATOR_CLASS} />
      <DropdownMenuItem
        variant="destructive"
        onClick={handleDeleteClick}
        className={CHAT_OPTION_DESTRUCTIVE_ITEM_CLASS}
      >
        <Trash2
          className="size-4 shrink-0 text-destructive"
          aria-hidden="true"
        />
        Delete
      </DropdownMenuItem>
    </>
  );
};

interface ChatItemContentProps extends Omit<ChatItemProps, "isActive"> {
  isCurrentlyActive: boolean;
}

const ChatItemContent: React.FC<ChatItemContentProps> = ({
  id,
  title,
  projectId,
  indentContent = false,
  isCurrentlyActive,
  isBranched = false,
  branchedFromTitle,
  shareId,
  isPinned = false,
  isStreaming = false,
  isAwaitingApproval = false,
  needsInputReason,
  updatedAt = 0,
  lastRunFinishedAt,
  findingCount = 0,
  activeDetail,
  runStartedAt,
}) => {
  const isActiveListRow = activeDetail !== undefined;
  const taskTitle = formatTaskTitle(title);
  const findingCountLabel =
    findingCount > 0
      ? `${findingCount} ${findingCount === 1 ? "finding" : "findings"}`
      : undefined;
  const router = useRouter();
  const [isHovered, setIsHovered] = useState(false);
  const [isFocusedWithin, setIsFocusedWithin] = useState(false);
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [showRenameDialog, setShowRenameDialog] = useState(false);
  const [showShareDialog, setShowShareDialog] = useState(false);
  const [showMoveProjectDialog, setShowMoveProjectDialog] = useState(false);
  const [showCreateProjectDialog, setShowCreateProjectDialog] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [isDialogOpening, setIsDialogOpening] = useState(false);
  const [editTitle, setEditTitle] = useState(taskTitle);
  const [isRenaming, setIsRenaming] = useState(false);
  // Desktop: menu opened at the pointer, and the title edited in place.
  const [menuPoint, setMenuPoint] = useState<MenuPoint | null>(null);
  const [isInlineRenaming, setIsInlineRenaming] = useState(false);
  const isContextMenuOpen = menuPoint !== null;
  const rowRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Title shown when the rename dialog opened, so an untouched draft cannot
  // overwrite a newer title that arrived while the dialog was open.
  const renameBaselineRef = useRef(taskTitle);
  const renameInputId = useId();

  const {
    closeSidebar,
    setChatSidebarOpen,
    initializeNewChat,
    initializeChat,
    getChatNavigationRevision,
    setOptimisticChatId,
  } = useGlobalStateActions();
  const routePresentation = useOptionalChatRoutePresentation();
  const isMobile = useIsMobile();
  const { enabled: desktopEnabled, taskWindows } = useDesktopWorkflow();
  const desktopInteractions = desktopEnabled && !isMobile;
  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const renameChat = useMutation(api.chats.renameChat);
  const pinChat = usePinChat();
  const unpinChat = useUnpinChat();
  const {
    movingDestination: movingProjectId,
    moveToProject: handleProjectMove,
  } = useMoveChatToProjectAction({ chatId: id, currentProjectId: projectId });

  const hasUnreadCompletion = useSidebarTaskUnreadCompletion({
    taskId: id,
    lastRunFinishedAt,
    isActive: isCurrentlyActive,
  });
  const showActions = Boolean(
    isHovered || isFocusedWithin || isDropdownOpen || isMobile,
  );
  const inputReason =
    needsInputReason ?? (isAwaitingApproval ? "approval" : undefined);
  const showInputStatus = inputReason && (!showActions || isMobile);
  const inputIsApproval = inputReason === "approval";
  const showStreamingIndicator =
    isStreaming &&
    !isActiveListRow &&
    !needsInputReason &&
    !isAwaitingApproval &&
    (!isHovered || isMobile) &&
    (!isDropdownOpen || isMobile);
  const isIdle = !isStreaming && !needsInputReason && !isAwaitingApproval;
  const showUnreadCompletionIndicator =
    hasUnreadCompletion && isIdle && !isInlineRenaming;
  // A run can finish long after the send that last moved the task up the list.
  const lastActiveAt = Math.max(updatedAt, lastRunFinishedAt ?? 0);
  const showAge = lastActiveAt > 0 && isIdle && (!showActions || isMobile);
  const showRunStatusIndicator = showStreamingIndicator || showAge;
  const visibleActionSlotCount =
    Number(showRunStatusIndicator) + Number(showActions);
  const rightPaddingClass =
    visibleActionSlotCount === 2
      ? "pr-[4.5rem]"
      : visibleActionSlotCount === 1
        ? "pr-9"
        : "";
  const rowStartPaddingClass = indentContent ? "ps-6" : "ps-2";
  const dragData: SidebarChatDragData = {
    type: "sidebar-chat",
    chatId: id,
    isPinned,
    projectId,
    title: taskTitle,
  };
  const {
    attributes: dragAttributes,
    isDragging,
    listeners: dragListeners,
    setNodeRef: setDraggableNodeRef,
  } = useDraggable({
    // An open project lists the same task, and drag ids must be unique.
    id: isActiveListRow ? `sidebar-chat:active:${id}` : `sidebar-chat:${id}`,
    data: dragData,
    disabled: isMobile || isInlineRenaming,
    attributes: {
      role: "button",
      roleDescription: "draggable task",
      tabIndex: 0,
    },
  });
  // React bubbles events from portaled task dialogs through this row, so only
  // primary presses that start inside the row's own DOM may activate a drag.
  const forwardRowDragEvent =
    (listener: NonNullable<typeof dragListeners>[string] | undefined) =>
    (event: React.MouseEvent | React.TouchEvent) => {
      if ("button" in event && event.button !== 0) return;
      if (isOwnDomEvent(event)) {
        listener?.(event);
      }
    };
  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      rowRef.current = node;
      setDraggableNodeRef(node);
    },
    [setDraggableNodeRef],
  );
  const rowDragListeners = isMobile
    ? {}
    : {
        ...dragListeners,
        onMouseDown: forwardRowDragEvent(dragListeners?.onMouseDown),
        onTouchStart: forwardRowDragEvent(dragListeners?.onTouchStart),
      };

  useEffect(() => {
    return () => {
      if (prefetchTimerRef.current) {
        clearTimeout(prefetchTimerRef.current);
      }
    };
  }, []);

  const schedulePrefetch = () => {
    if (
      isCurrentlyActive ||
      isMobile ||
      typeof router.prefetch !== "function"
    ) {
      return;
    }
    if (prefetchTimerRef.current) {
      clearTimeout(prefetchTimerRef.current);
    }
    prefetchTimerRef.current = setTimeout(() => {
      prefetchTimerRef.current = null;
      router.prefetch(`/c/${id}`);
    }, 100);
  };

  const cancelPrefetch = () => {
    if (prefetchTimerRef.current) {
      clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
  };

  const scheduleAfterDropdownClose = (openDialog: () => void) => {
    // Keeps the row in use between the menu and its dialog. Otherwise a task
    // whose run just ended moves to another section and the dialog is lost.
    setIsDialogOpening(true);
    const open = () => {
      setIsDialogOpening(false);
      openDialog();
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(open));
      return;
    }
    setTimeout(open, 16);
  };

  const closeMenus = () => {
    setIsDropdownOpen(false);
    setMenuPoint(null);
  };

  const hasOpenTaskDialog =
    showRenameDialog ||
    showShareDialog ||
    showMoveProjectDialog ||
    showCreateProjectDialog ||
    showDeleteDialog;
  const isInUse =
    hasOpenTaskDialog ||
    isDialogOpening ||
    isDropdownOpen ||
    isContextMenuOpen ||
    isInlineRenaming ||
    isDragging;
  useHoldActiveTasks(isInUse);

  const handleClick = (event?: React.MouseEvent) => {
    // Don't navigate if dialog is open or dropdown is open
    if (
      hasOpenTaskDialog ||
      isDropdownOpen ||
      isContextMenuOpen ||
      isInlineRenaming
    ) {
      return;
    }
    if (event && !isOwnDomEvent(event)) return;
    // The second click of a double-click starts an inline rename instead.
    if (desktopInteractions && event && event.detail > 1) return;

    if (!hasOpenChatComputerSidebarState(id)) {
      closeSidebar({ preserveForChat: true });
    }

    if (isMobile) {
      setChatSidebarOpen(false);
    }

    markSidebarTaskVisited(id, Math.max(Date.now(), lastRunFinishedAt ?? 0));
    routePresentation?.setChatPreview({
      id,
      title,
      ...(branchedFromTitle ? { branchedFromTitle } : {}),
      ...(shareId ? { shareId } : {}),
    });

    // Clear input and transient state only when switching to a different chat
    if (!isCurrentlyActive) {
      setOptimisticChatId(id);
      initializeChat(id);
    }

    // Navigate to the chat route
    router.push(`/c/${id}`);
  };

  const confirmDeletion = useDeletionConfirmation();
  const [isDeleting, setIsDeleting] = useState(false);

  const handleDeleteClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    closeMenus();

    scheduleAfterDropdownClose(() => {
      setShowDeleteDialog(true);
    });
  };

  const handleDeleteConfirm = async () => {
    if (isDeleting) return;
    setIsDeleting(true);
    // Deletion can outlive this row and the route. A chat navigation started
    // meanwhile advances this revision before its route commits.
    const navigationRevision = getChatNavigationRevision();

    try {
      await confirmDeletion(
        async () => {
          const response = await fetch(`/api/chat/${encodeURIComponent(id)}`, {
            method: "DELETE",
          });
          if (!response.ok)
            throw new Error((await response.text()) || "Failed to delete task");
        },
        { chatId: id },
        "Deleting task…",
      );
      setShowDeleteDialog(false);

      removeDraft(id);
      removeChatComputerSidebarState(id);
      clearQuestionAnswers(id);
      evictCachedComputerWorkspaceFileTabs(id);
      routePresentation?.evictChatCache(id);

      // Return home only if the deleted chat still owns navigation: it was
      // active, the live route still shows it, and no newer navigation began.
      if (
        isCurrentlyActive &&
        getRouteChatIdFromPathname(window.location.pathname) === id &&
        getChatNavigationRevision() === navigationRevision
      ) {
        initializeNewChat();
        router.push("/");
      }
    } catch (error: any) {
      // Extract error message
      const errorMessage =
        error instanceof ConvexError
          ? (error.data as { message?: string })?.message ||
            error.message ||
            "Failed to delete task"
          : error instanceof Error
            ? error.message
            : String(error?.message || error);

      console.error("Failed to delete chat:", error);
      toast.error(formatTaskUiCopy(errorMessage));
    } finally {
      setIsDeleting(false);
    }
  };

  const handleRename = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Close dropdown first, then open dialog on the next paint to avoid focus conflicts
    closeMenus();
    setEditTitle(taskTitle); // Set the current title when opening dialog
    renameBaselineRef.current = taskTitle;

    scheduleAfterDropdownClose(() => {
      setShowRenameDialog(true);
    });
  };

  const handleShare = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    closeMenus();

    scheduleAfterDropdownClose(() => {
      setShowShareDialog(true);
    });
  };

  const handleMoveToProject = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    closeMenus();

    scheduleAfterDropdownClose(() => {
      setShowMoveProjectDialog(true);
    });
  };

  const handleCreateProject = () => {
    closeMenus();
    scheduleAfterDropdownClose(() => setShowCreateProjectDialog(true));
  };

  const handlePin = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    closeMenus();
    try {
      await pinChat({ chatId: id });
    } catch (error) {
      console.error("Failed to pin chat:", error);
      toast.error("Failed to pin task");
    }
  };

  const handleUnpin = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    closeMenus();
    try {
      await unpinChat({ chatId: id });
    } catch (error) {
      console.error("Failed to unpin chat:", error);
      toast.error("Failed to unpin task");
    }
  };

  const handleSaveRename = async () => {
    const trimmedTitle = editTitle.trim();

    // Don't save if title is empty, untouched since opening, or already current
    if (
      !trimmedTitle ||
      trimmedTitle === renameBaselineRef.current.trim() ||
      trimmedTitle === taskTitle.trim()
    ) {
      setShowRenameDialog(false);
      setEditTitle(taskTitle); // Reset to original title
      return;
    }

    if (await renameTask(trimmedTitle)) {
      setShowRenameDialog(false);
    } else {
      setEditTitle(taskTitle); // Reset to original title on error
      renameBaselineRef.current = taskTitle;
    }
  };

  /** Saves a changed title; reports failures and resolves false. */
  const renameTask = async (trimmedTitle: string): Promise<boolean> => {
    try {
      setIsRenaming(true);
      await renameChat({ chatId: id, newTitle: trimmedTitle });
      return true;
    } catch (error) {
      console.error("Failed to rename chat:", error);
      const errorMessage =
        error instanceof ConvexError
          ? (error.data as { message?: string })?.message ||
            error.message ||
            "Failed to rename task"
          : error instanceof Error
            ? error.message
            : "Failed to rename task";
      toast.error(formatTaskUiCopy(errorMessage));
      return false;
    } finally {
      setIsRenaming(false);
    }
  };

  const startInlineRename = () => {
    if (hasOpenTaskDialog || isDragging) return;
    closeMenus();
    renameBaselineRef.current = taskTitle;
    setIsInlineRenaming(true);
  };

  const finishInlineRename = (returnFocus: boolean) => {
    setIsInlineRenaming(false);
    if (returnFocus) rowRef.current?.focus({ preventScroll: true });
  };

  const handleInlineRenameSave = async (value: string) => {
    const shouldRestoreFocus = rowRef.current?.contains(document.activeElement);
    const trimmedTitle = value.trim();
    if (
      trimmedTitle &&
      trimmedTitle !== renameBaselineRef.current.trim() &&
      trimmedTitle !== taskTitle.trim() &&
      (await renameTask(trimmedTitle))
    ) {
      recordDesktopAction("rename");
    }
    finishInlineRename(Boolean(shouldRestoreFocus));
  };

  const handleCopyPrivateLink = async () => {
    closeMenus();
    // The task's own route, which only its owner can open; never a Share link.
    const url = `${window.location.origin}/c/${encodeURIComponent(id)}`;
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Link copied");
      recordDesktopAction("copy_link");
    } catch {
      toast.error("Couldn’t copy the link");
    }
  };

  const handleMarkUnread = () => {
    closeMenus();
    markSidebarTaskUnread(id);
    recordDesktopAction("mark_unread");
  };

  const handleContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    // Web, mobile and portaled menus or dialogs keep their native behavior.
    if (!desktopInteractions || !isOwnDomEvent(event)) return;
    event.preventDefault();
    if (hasOpenTaskDialog || isDragging || isInlineRenaming) return;
    setIsDropdownOpen(false);
    setMenuPoint(contextMenuPoint(event));
    recordDesktopAction("task_menu");
  };

  const handleCancelRename = () => {
    setShowRenameDialog(false);
    setEditTitle(taskTitle); // Reset to original title
  };

  const handleInputKeyDown = (e: React.KeyboardEvent) => {
    // Enter and Escape belong to an open IME suggestion, not to the rename.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      handleSaveRename();
    } else if (e.key === "Escape") {
      e.preventDefault();
      handleCancelRename();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;

    // Don't handle keyboard events if dialog or dropdown is open
    if (
      showRenameDialog ||
      showMoveProjectDialog ||
      showCreateProjectDialog ||
      isDropdownOpen ||
      isContextMenuOpen ||
      isInlineRenaming ||
      showDeleteDialog
    ) {
      return;
    }

    if (isDragging) return;

    if (desktopInteractions && isContextMenuKey(e)) {
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      setMenuPoint({ x: rect.left + 8, y: rect.bottom });
      recordDesktopAction("task_menu");
    } else if (desktopInteractions && e.key === "F2") {
      e.preventDefault();
      startInlineRename();
    } else if (e.key === "Enter") {
      e.preventDefault();
      handleClick();
    } else if (e.key === " ") {
      dragListeners?.onKeyDown?.(e);
    }
  };

  // The ellipsis and pointer menus render these same items, submenus and dialogs
  // lazily so closed rows do not subscribe to SidebarProjectList updates.
  const showMarkUnread =
    desktopInteractions && !isCurrentlyActive && !hasUnreadCompletion;
  const showOpenInNewWindow = desktopInteractions && taskWindows;
  const menuItemsProps: ChatItemMenuItemsProps = {
    id,
    projectId,
    isPinned,
    desktopInteractions,
    showMarkUnread,
    showOpenInNewWindow,
    movingProjectId,
    closeMenus,
    handleShare,
    handleCopyPrivateLink,
    handleRename,
    handleMarkUnread,
    handlePin,
    handleUnpin,
    handleCreateProject,
    handleProjectMove,
    handleMoveToProject,
    handleDeleteClick,
  };

  const titleContent = isInlineRenaming ? (
    <TaskInlineRename
      title={taskTitle}
      onSave={handleInlineRenameSave}
      onCancel={(reason) => finishInlineRename(reason === "escape")}
    />
  ) : (
    <span className="min-w-0 flex-1 truncate">{taskTitle}</span>
  );
  const findingCountBadge =
    findingCountLabel && !isInlineRenaming ? (
      <span
        className="inline-flex shrink-0 items-center gap-1 text-xs font-normal tabular-nums text-muted-foreground"
        data-testid="chat-item-finding-count"
        title={findingCountLabel}
        aria-hidden="true"
      >
        <ShieldAlert className="size-3.5" aria-hidden="true" />
        {findingCount > 99 ? "99+" : findingCount}
      </span>
    ) : null;

  return (
    <div
      ref={setRowRef}
      style={
        isInUse
          ? undefined
          : {
              contentVisibility: "auto",
              containIntrinsicSize: activeDetail ? "auto 48px" : "auto 36px",
            }
      }
      className={`group relative flex w-full cursor-pointer select-none items-center rounded-lg ${activeDetail ? "py-1.5" : "py-2"} pe-0.5 ${rowStartPaddingClass} transition-colors duration-150 motion-reduce:transition-none hover:bg-sidebar-accent/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring ${
        isCurrentlyActive
          ? "bg-sidebar-accent text-sidebar-accent-foreground"
          : ""
      } ${isContextMenuOpen ? "ring-1 ring-inset ring-sidebar-ring" : ""} ${isDragging ? "opacity-50" : ""}`}
      {...(!isMobile ? dragAttributes : {})}
      {...rowDragListeners}
      onContextMenu={handleContextMenu}
      onMouseEnter={() => {
        setIsHovered(true);
        schedulePrefetch();
      }}
      onMouseLeave={() => {
        setIsHovered(false);
        cancelPrefetch();
      }}
      onFocus={(event) => {
        // A click focuses the row too, but the menu should go with the pointer.
        if (event.target.matches(":focus-visible")) setIsFocusedWithin(true);
        schedulePrefetch();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setIsFocusedWithin(false);
          cancelPrefetch();
        }
      }}
      onClick={handleClick}
      onKeyDown={(event) => {
        // After a click, Tab must still reach the menu button.
        if (event.target === event.currentTarget) setIsFocusedWithin(true);
        handleKeyDown(event);
      }}
      title={activeDetail ? `${taskTitle}\n${activeDetail}` : taskTitle}
      role="button"
      tabIndex={0}
      aria-label={`Open task: ${taskTitle}${
        inputReason
          ? `, needs input: ${
              {
                approval: "approval requested",
                reply: "agent asked a question",
                goal: "goal needs your reply",
                browser: "browser needs your input",
              }[inputReason]
            }`
          : isActiveListRow
            ? ", working"
            : ""
      }${activeDetail ? `, ${activeDetail}` : ""}${findingCountLabel ? `, ${findingCountLabel}` : ""}${hasUnreadCompletion && !needsInputReason && !isAwaitingApproval ? " with unread result" : ""}`}
      data-testid={`chat-item-${id}`}
    >
      {isActiveListRow ? <SidebarActiveTaskIcon reason={inputReason} /> : null}
      <div
        className={`mr-2 min-w-0 flex-1 overflow-hidden text-sm font-medium ${rightPaddingClass}`}
        dir="auto"
        onDoubleClick={
          desktopInteractions
            ? (event) => {
                event.stopPropagation();
                startInlineRename();
              }
            : undefined
        }
      >
        {isActiveListRow ? (
          <SidebarActiveTaskLines
            title={titleContent}
            findingCount={findingCountBadge}
            detail={activeDetail}
            reason={inputReason}
            runStartedAt={runStartedAt}
            showStatus={!showActions || !!isMobile}
          />
        ) : (
          <span className="flex min-w-0 items-center gap-1.5">
            {isBranched && branchedFromTitle && !isStreaming && (
              <TooltipProvider delayDuration={300}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Split className="size-3 rotate-90 flex-shrink-0 text-muted-foreground" />
                  </TooltipTrigger>
                  <TooltipContent side="right">
                    <p className="text-xs">
                      Branched from:{" "}
                      <bdi>{formatTaskTitle(branchedFromTitle)}</bdi>
                    </p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            )}
            {titleContent}
            {showUnreadCompletionIndicator ? (
              <span
                className="size-2 shrink-0 rounded-full bg-blue-400"
                data-testid="chat-item-unread-completion-indicator"
                role="status"
                aria-label="Task finished"
                title="Task finished"
              />
            ) : null}
            {/* A waiting task's status is more urgent and needs the room. */}
            {showInputStatus ? null : findingCountBadge}
            {showInputStatus && (
              <span
                className={`ml-auto inline-flex shrink-0 items-center gap-1 text-xs font-medium ${inputIsApproval ? "text-amber-700 dark:text-amber-300" : "text-foreground"}`}
                data-testid="chat-item-needs-input"
                data-reason={inputReason}
                aria-hidden="true"
              >
                {inputIsApproval ? (
                  <Hand className="size-3.5" aria-hidden="true" />
                ) : (
                  <MessageCircleQuestionMark
                    className="size-3.5"
                    aria-hidden="true"
                  />
                )}
                {inputIsApproval ? "Approval" : "Input"}
              </span>
            )}
          </span>
        )}
      </div>

      <div
        className={`absolute right-0.5 flex items-center gap-1 transition-opacity ${
          showActions || showRunStatusIndicator
            ? "opacity-100"
            : "pointer-events-none opacity-0"
        }`}
        aria-hidden={!showActions && !showRunStatusIndicator}
        onMouseDown={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
      >
        {showStreamingIndicator ? (
          <div className="flex size-8 flex-shrink-0 items-center justify-center">
            <LoaderCircle
              className="size-4 animate-spin motion-reduce:animate-none text-muted-foreground"
              data-testid="chat-item-streaming-icon"
              aria-hidden="true"
            />
          </div>
        ) : null}
        {showAge ? (
          <div
            className="flex size-8 flex-shrink-0 items-center justify-end whitespace-nowrap pe-2 text-xs tabular-nums text-muted-foreground"
            data-testid="chat-item-age"
          >
            <SidebarTaskAge timestamp={lastActiveAt} />
          </div>
        ) : null}
        {showActions ? (
          <DropdownMenu open={isDropdownOpen} onOpenChange={setIsDropdownOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="size-8 p-0 hover:bg-sidebar-accent focus-visible:ring-2"
                tabIndex={showActions ? 0 : -1}
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                }}
                aria-label="Open task options"
              >
                <Ellipsis className="size-[18px]" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              side="bottom"
              sideOffset={5}
              className={CHAT_OPTIONS_CONTENT_CLASS}
              onClick={(e) => e.stopPropagation()}
            >
              {isDropdownOpen ? (
                <ChatItemMenuItems {...menuItemsProps} />
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>

      <PointMenu
        point={menuPoint}
        onClose={() => setMenuPoint(null)}
        returnFocusRef={rowRef}
        className={CHAT_OPTIONS_CONTENT_CLASS}
        label={`Task options for ${taskTitle}`}
      >
        {isContextMenuOpen ? <ChatItemMenuItems {...menuItemsProps} /> : null}
      </PointMenu>

      {/* Rename Dialog */}
      {showRenameDialog ? (
        <Dialog open={showRenameDialog} onOpenChange={setShowRenameDialog}>
          <DialogContent className="sm:max-w-[425px]">
            <DialogHeader>
              <DialogTitle>Rename Task</DialogTitle>
              <DialogDescription>
                Enter a new name for this task.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-4 py-4">
              <Label htmlFor={renameInputId}>Task name</Label>
              <Input
                ref={inputRef}
                id={renameInputId}
                name="taskTitle"
                autoComplete="off"
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                onKeyDown={handleInputKeyDown}
                disabled={isRenaming}
                placeholder="Task name…"
                maxLength={100}
                className="w-full"
                autoFocus={isMobile === false}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={handleCancelRename}
                disabled={isRenaming}
              >
                Cancel
              </Button>
              <Button
                type="button"
                onClick={handleSaveRename}
                disabled={isRenaming || !editTitle.trim()}
              >
                {isRenaming ? "Saving…" : "Save"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {/* Share Dialog */}
      {showShareDialog && (
        <ShareDialog
          open={showShareDialog}
          onOpenChange={setShowShareDialog}
          chatId={id}
          chatTitle={taskTitle}
          existingShareId={shareId}
        />
      )}

      {showMoveProjectDialog ? (
        <MoveChatToProjectDialog
          chatId={id}
          currentProjectId={projectId}
          open={showMoveProjectDialog}
          onOpenChange={setShowMoveProjectDialog}
        />
      ) : null}

      {showCreateProjectDialog ? (
        <ProjectCreateDialog
          open
          onOpenChange={setShowCreateProjectDialog}
          onCreated={(newProjectId, projectName) => {
            void handleProjectMove(newProjectId, projectName);
          }}
          showSuccessToast={false}
        />
      ) : null}

      {/* Delete Confirmation Dialog */}
      {showDeleteDialog ? (
        <AlertDialog
          pending={isDeleting}
          open={showDeleteDialog}
          onOpenChange={setShowDeleteDialog}
        >
          <AlertDialogContent onClick={(e) => e.stopPropagation()}>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete task?</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div>
                  <p>
                    This will delete <strong>{taskTitle}</strong>.
                  </p>
                  <p className="mt-2 text-sm text-muted-foreground">
                    Visit{" "}
                    <button
                      type="button"
                      className="underline hover:text-foreground"
                      disabled={isDeleting}
                      onClick={() => {
                        setShowDeleteDialog(false);
                        openSettingsDialog();
                      }}
                    >
                      settings
                    </button>{" "}
                    to delete any notes saved during this task.
                  </p>
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={isDeleting}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={(event) => {
                  event.preventDefault();
                  void handleDeleteConfirm();
                }}
                disabled={isDeleting}
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              >
                {isDeleting ? "Deleting…" : "Delete"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </div>
  );
};

const MemoChatItemContent = React.memo(ChatItemContent);

const ChatItemWithRouteActive: React.FC<Omit<ChatItemProps, "isActive">> = (
  props,
) => {
  const pathname = usePathname();
  const optimisticChatId = useOptimisticChatId();
  const { setOptimisticChatId } = useGlobalStateActions();
  const routeChatId = getRouteChatIdFromPathname(pathname);
  const selectedChatId = optimisticChatId ?? routeChatId;

  useEffect(() => {
    if (
      optimisticChatId &&
      (optimisticChatId === routeChatId ||
        (optimisticChatId === NEW_CHAT_OPTIMISTIC_ID && routeChatId === null))
    ) {
      setOptimisticChatId(null);
    }
  }, [optimisticChatId, routeChatId, setOptimisticChatId]);

  return (
    <MemoChatItemContent
      {...props}
      isCurrentlyActive={selectedChatId === props.id}
    />
  );
};

const ChatItem: React.FC<ChatItemProps> = ({ isActive, ...props }) => {
  if (isActive !== undefined) {
    return <MemoChatItemContent {...props} isCurrentlyActive={isActive} />;
  }
  return <ChatItemWithRouteActive {...props} />;
};

export default React.memo(ChatItem);
