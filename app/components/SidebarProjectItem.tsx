"use client";

import { useRef, useState, type MouseEvent } from "react";
import Link from "next/link";
import { useDroppable } from "@dnd-kit/core";
import {
  ChevronRight,
  Ellipsis,
  Folder,
  FolderOpen,
  Laptop,
  Pencil,
  Pin,
  PinOff,
  ShieldAlert,
  SquarePen,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import type { Doc } from "@/convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  PointMenu,
  contextMenuPoint,
  isContextMenuKey,
  isOwnDomEvent,
  type MenuPoint,
} from "@/components/ui/task-context-menu";
import {
  recordDesktopAction,
  useDesktopWorkflow,
} from "@/app/contexts/DesktopWorkflow";
import { useSidebarActionsCompat } from "@/app/contexts/sidebar-selectors";
import { useIsMobile } from "@/hooks/use-mobile";
import { usePinProject, useUnpinProject } from "@/app/hooks/useProjects";
import {
  useHasUnreadSidebarTask,
  type SidebarTaskRun,
} from "@/app/hooks/useSidebarTaskUnreadCompletion";
import { ProjectDeleteDialog } from "./ProjectDeleteDialog";
import { ProjectEditDialog } from "./ProjectEditDialog";
import { SidebarProjectThreads } from "./SidebarProjectThreads";
import { useOptionalSidebarSelectedChatId } from "./SidebarSelectedChatContext";
import {
  type SidebarChatDragData,
  type SidebarChatDropData,
} from "./sidebar-chat-drag";
import { SIDEBAR_STICKY_HEADER_CLASS } from "./sidebar-sticky-header";

interface SidebarProjectItemProps {
  project: Doc<"projects">;
  recentTasks?: readonly SidebarTaskRun[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNewThread: () => void;
  /** Set only while the sidebar is an overlay that covers the page. */
  onCloseOverlay?: () => void;
  onDropChat: (chatId: string, previousProjectId?: string) => Promise<void>;
}

export function SidebarProjectItem({
  project,
  recentTasks,
  open,
  onOpenChange,
  onNewThread,
  onCloseOverlay,
  onDropChat,
}: SidebarProjectItemProps) {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [isPinning, setIsPinning] = useState(false);
  const [menuPoint, setMenuPoint] = useState<MenuPoint | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const isMobile = useIsMobile();
  const { closeSidebar } = useSidebarActionsCompat();
  const { enabled: desktopEnabled } = useDesktopWorkflow();
  const desktopInteractions = desktopEnabled && !isMobile;
  const selectedChatId = useOptionalSidebarSelectedChatId();
  const hasUnreadTask = useHasUnreadSidebarTask(recentTasks, selectedChatId);
  // An open project shows the dot on the task itself.
  const showUnreadDot = !open && hasUnreadTask;
  const pinProject = usePinProject();
  const unpinProject = useUnpinProject();
  const dropData: SidebarChatDropData = {
    type: "sidebar-chat-drop",
    onDrop: (chat: SidebarChatDragData) =>
      onDropChat(chat.chatId, chat.projectId),
  };
  const { isOver, setNodeRef } = useDroppable({
    id: `sidebar-project-drop:${project._id}`,
    data: dropData,
  });

  const handleTogglePinned = async () => {
    if (isPinning) return;
    setIsPinning(true);
    try {
      if (project.pinned_at !== undefined) {
        await unpinProject({ projectId: project._id });
      } else {
        await pinProject({ projectId: project._id });
      }
    } catch (error) {
      console.error("Failed to update project pin:", error);
      toast.error(
        project.pinned_at !== undefined
          ? "Failed to unpin project"
          : "Failed to pin project",
      );
    } finally {
      setIsPinning(false);
    }
  };

  const handleViewFindings = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    closeSidebar({ preserveForChat: true });
    onCloseOverlay?.();
  };

  const projectIcon = (
    <span className="relative flex size-5 shrink-0 items-center justify-center">
      {open ? (
        <FolderOpen
          className="absolute size-4 transition-opacity group-hover/project:opacity-0 touch-device:!opacity-100"
          data-testid="project-folder-open"
          aria-hidden="true"
        />
      ) : (
        <Folder
          className="absolute size-4 transition-opacity group-hover/project:opacity-0 touch-device:!opacity-100"
          data-testid="project-folder-closed"
          aria-hidden="true"
        />
      )}
      {project.folder_path ? (
        <span
          className="absolute -right-0.5 -bottom-0.5 flex size-2.5 items-center justify-center rounded-[2px] bg-sidebar text-blue-500 transition-opacity group-hover/project:opacity-0 touch-device:!opacity-100"
          data-testid="project-local-folder-badge"
          aria-hidden="true"
        >
          <Laptop className="size-2 stroke-[2.5]" />
        </span>
      ) : null}
      <ChevronRight
        className={`absolute size-[18px] text-sidebar-foreground/45 opacity-0 transition-[transform,opacity] duration-200 group-hover/project:opacity-100 touch-device:!opacity-0 ${open ? "rotate-90" : ""}`}
        data-testid="project-chevron"
        aria-hidden="true"
      />
    </span>
  );

  // The ellipsis and pointer menus render these same items and dialogs.
  const menuItems = (
    <>
      {project.folder_path ? (
        <>
          <DropdownMenuLabel className="flex max-w-72 items-center gap-2 font-normal text-muted-foreground">
            <Laptop className="size-4 shrink-0" aria-hidden="true" />
            <span className="truncate" title={project.folder_path}>
              {project.folder_path}
            </span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
        </>
      ) : null}
      <DropdownMenuItem
        disabled={isPinning}
        onSelect={() => void handleTogglePinned()}
      >
        {project.pinned_at !== undefined ? (
          <PinOff className="mr-2 size-4" />
        ) : (
          <Pin className="mr-2 size-4" />
        )}
        {project.pinned_at !== undefined ? "Unpin" : "Pin"}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => setIsEditOpen(true)}>
        <Pencil className="mr-2 size-4" />
        Edit
      </DropdownMenuItem>
      <DropdownMenuItem asChild>
        <Link
          href={`/findings?project=${encodeURIComponent(project._id)}`}
          prefetch={false}
          onClick={handleViewFindings}
        >
          <ShieldAlert className="mr-2 size-4" aria-hidden="true" />
          View findings
        </Link>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        className="text-destructive focus:text-destructive"
        onSelect={() => setIsDeleteOpen(true)}
      >
        <Trash2 className="mr-2 size-4" />
        Delete
      </DropdownMenuItem>
    </>
  );

  const openMenuAt = (point: MenuPoint) => {
    setIsMenuOpen(false);
    setMenuPoint(point);
    recordDesktopAction("project_menu");
  };

  return (
    <Collapsible
      ref={setNodeRef}
      open={open}
      onOpenChange={onOpenChange}
      className={`rounded-[10px] ${isOver ? "bg-sidebar-accent/40 ring-1 ring-sidebar-ring" : ""}`}
      data-testid={`project-${project._id}-drop-target`}
      data-drop-active={isOver ? "true" : undefined}
    >
      <div
        className={`group/project ${SIDEBAR_STICKY_HEADER_CLASS} top-9 z-[1] flex h-9 items-center gap-3 ps-2 pe-0.5 ${isOver ? "before:bg-sidebar-accent before:ring-1 before:ring-sidebar-ring" : "hover:before:bg-sidebar-accent/50"} ${menuPoint ? "before:ring-1 before:ring-inset before:ring-sidebar-ring" : ""}`}
        onContextMenu={
          desktopInteractions
            ? (event) => {
                // Portaled menus and dialogs keep their native behavior.
                if (!isOwnDomEvent(event)) return;
                event.preventDefault();
                if (isEditOpen || isDeleteOpen) return;
                openMenuAt(contextMenuPoint(event));
              }
            : undefined
        }
      >
        <CollapsibleTrigger asChild>
          <button
            ref={toggleRef}
            onKeyDown={
              desktopInteractions
                ? (event) => {
                    if (!isContextMenuKey(event)) return;
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    openMenuAt({ x: rect.left + 8, y: rect.bottom });
                  }
                : undefined
            }
            type="button"
            className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg text-left text-sm text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
            aria-label={`${open ? "Collapse" : "Expand"} project ${project.name}${showUnreadDot ? ", with unread result" : ""}`}
          >
            {project.folder_path ? (
              <Tooltip>
                <TooltipTrigger asChild>{projectIcon}</TooltipTrigger>
                <TooltipContent side="right" className="max-w-80 break-all">
                  {project.folder_path}
                </TooltipContent>
              </Tooltip>
            ) : (
              projectIcon
            )}
            <span
              className="min-w-0 flex-1 truncate"
              dir="auto"
              title={project.name}
            >
              {project.name}
            </span>
          </button>
        </CollapsibleTrigger>

        {/* Shares the last action's place, which appears on hover or focus. */}
        {showUnreadDot ? (
          <span
            className="pointer-events-none absolute right-0.5 flex h-8 w-8 items-center justify-end pe-2 transition-opacity group-hover/project:opacity-0 group-has-[:focus-visible]/project:opacity-0 touch-device:static touch-device:w-auto touch-device:pe-0 touch-device:!opacity-100"
            data-testid="project-unread-indicator"
            aria-hidden="true"
          >
            <span className="size-2 rounded-full bg-blue-400" />
          </span>
        ) : null}

        <DropdownMenu open={isMenuOpen} onOpenChange={setIsMenuOpen}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 shrink-0 rounded-lg text-sidebar-foreground/45 opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-sidebar-foreground group-hover/project:opacity-100 group-has-[:focus-visible]/project:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 data-[state=open]:opacity-100 touch-device:!opacity-100"
              aria-label={`Project options for ${project.name}`}
            >
              <Ellipsis className="size-[18px]" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="bottom" sideOffset={5}>
            {menuItems}
          </DropdownMenuContent>
        </DropdownMenu>
        <PointMenu
          point={menuPoint}
          onClose={() => setMenuPoint(null)}
          returnFocusRef={toggleRef}
          label={`Project options for ${project.name}`}
        >
          {menuItems}
        </PointMenu>

        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 shrink-0 rounded-lg text-sidebar-foreground/45 opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-sidebar-foreground group-hover/project:opacity-100 group-has-[:focus-visible]/project:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 touch-device:!opacity-100"
          onClick={onNewThread}
          aria-label={`New task in ${project.name}`}
        >
          <SquarePen className="size-[18px]" />
        </Button>
      </div>

      <CollapsibleContent className="animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none">
        {open ? <SidebarProjectThreads project={project} /> : null}
      </CollapsibleContent>

      {isEditOpen ? (
        <ProjectEditDialog
          project={project}
          open
          onOpenChange={setIsEditOpen}
        />
      ) : null}
      {isDeleteOpen ? (
        <ProjectDeleteDialog
          project={project}
          open
          onOpenChange={setIsDeleteOpen}
        />
      ) : null}
    </Collapsible>
  );
}
