"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Bot,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileText,
  Files,
  FolderOpen,
  Maximize2,
  Minimize2,
  Monitor,
  PanelRight,
  X,
} from "lucide-react";
import {
  isSidebarFile,
  isSidebarSubagents,
  isSidebarWorkspaceFiles,
  type SidebarContent,
  type SidebarSubagents,
} from "@/types/chat";
import { toSubagentHandle } from "@/lib/ai/subagents/agent-handle";
import {
  collectChatFiles,
  type CapturedFile,
  type FileMessage,
} from "@/lib/workspace-preview/chat-files";
import {
  extractAllSidebarContent,
  isSameSidebarContent,
} from "@/lib/utils/sidebar-utils";
import type { PersistedChatComputerSidebarState } from "@/lib/utils/client-storage";
import type { CachedWorkspaceFileTab } from "@/lib/utils/computer-sidebar-tab-cache";
import { workspaceImageTypes } from "@/lib/workspace-preview/format";
import { useSavedChatFiles } from "../hooks/useSavedChatFiles";
import { FileSourceDetails } from "./FileSourceDetails";
import { CapturedFilePreview } from "./ChatFilesPanel";
import {
  WorkspaceFilesPanel,
  type LoadedWorkspaceFile,
  type WorkspaceFilesLocation,
} from "./WorkspaceFilesPanel";
import WorkspaceFilePreview from "./WorkspaceFilePreview";
import {
  type ResolvedSubagent,
  SubagentListPanel,
  SubagentTabIcon,
  SubagentTabPanel,
  useSubagentTabSummaries,
} from "./SubagentsSidebar";
import { downloadFile } from "@/lib/utils/file-download";
import { isTauriEnvironment } from "../hooks/useTauri";
import { useComputerSidebarOverlay } from "@/hooks/use-workspace-layout";
import { useMediaQuery } from "@/hooks/use-media-query";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  PointMenu,
  contextMenuPoint,
  isContextMenuKey,
  type MenuPoint,
} from "@/components/ui/task-context-menu";
import {
  recordDesktopAction,
  useDesktopWorkflow,
} from "@/app/contexts/DesktopWorkflow";
import {
  CloudSandboxHealthButton,
  CloudSandboxHealthNotice,
} from "./CloudSandboxHealth";

// Below Tailwind `sm`, previews replace the tab strip with back navigation.
const PHONE_QUERY = "(width < 40rem)";
const EMPTY_CAPTURED_FILES: CapturedFile[] = [];
const shortTime = (time: number) =>
  new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

type FileTab = { id: string; name: string } & (
  | { kind: "captured"; capturedId: string }
  | { kind: "workspace"; loaded: LoadedWorkspaceFile }
);
/** `key` stays stable when a short handle resolves to the full subagent id. */
type SubagentTab = {
  key: string;
  subagentId: string;
  content: SidebarSubagents;
  /** The child's persisted turn, once its panel has resolved it. */
  parentMessageId?: string;
};
const subagentTabId = (key: string) => `subagent:${key}`;
// Handles repeat across turns; only a full ID identifies one child everywhere.
const isSubagentHandle = (id: string) => toSubagentHandle(id) === id;

function hydrateWorkspaceFileTab(tab: CachedWorkspaceFileTab): FileTab {
  if (!tab.loaded.file.url && tab.loaded.file.text === undefined) {
    const ext = tab.loaded.file.name.split(".").pop()?.toLowerCase() ?? "";
    const mimeType = workspaceImageTypes[ext];
    if (
      mimeType &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    ) {
      const url = URL.createObjectURL(
        new Blob([tab.loaded.bytes], { type: mimeType }),
      );
      return {
        id: tab.id,
        name: tab.name,
        kind: "workspace",
        loaded: {
          ...tab.loaded,
          file: { ...tab.loaded.file, url },
        },
      };
    }
  }
  return {
    id: tab.id,
    name: tab.name,
    kind: "workspace",
    loaded: tab.loaded,
  };
}

function buildInitialTabs(
  initialWorkspaceState?: PersistedChatComputerSidebarState,
  initialWorkspaceFileTabs?: readonly CachedWorkspaceFileTab[],
): FileTab[] {
  const restoredCaptured: FileTab[] = (
    initialWorkspaceState?.capturedTabs ?? []
  ).map((tab) => ({
    id: `captured:${tab.capturedId}`,
    name: tab.name,
    kind: "captured",
    capturedId: tab.capturedId,
  }));
  const restoredWorkspace: FileTab[] = (initialWorkspaceFileTabs ?? []).map(
    hydrateWorkspaceFileTab,
  );
  return [...restoredCaptured, ...restoredWorkspace];
}

function buildInitialSubagentTabs(
  initialWorkspaceState?: PersistedChatComputerSidebarState,
): SubagentTab[] {
  return (initialWorkspaceState?.subagentTabs ?? []).map((tab) => ({
    key: tab.key,
    subagentId: tab.subagentId,
    content: {
      kind: "subagents",
      parentMessageId: tab.parentMessageId,
      toolCallId: tab.toolCallId,
    },
    ...(tab.resolvedParentMessageId
      ? { parentMessageId: tab.resolvedParentMessageId }
      : {}),
  }));
}

function resolveInitialActiveTab(
  initialWorkspaceState: PersistedChatComputerSidebarState | undefined,
  initialTabs: readonly FileTab[],
  initialSubagentList: SidebarSubagents | null,
  initialSubagentTabs: readonly SubagentTab[],
): string {
  const requested = initialWorkspaceState?.activeTab;
  if (!requested) return "activity";
  if (requested === "activity" || requested === "files") return requested;
  if (requested === "subagents") {
    return initialSubagentList ? "subagents" : "activity";
  }
  if (requested.startsWith("subagent:")) {
    return initialSubagentTabs.some(
      (tab) => subagentTabId(tab.key) === requested,
    )
      ? requested
      : initialSubagentList
        ? "subagents"
        : "activity";
  }
  if (initialTabs.some((tab) => tab.id === requested)) {
    return requested;
  }
  if (requested.startsWith("workspace:") || requested.startsWith("captured:")) {
    return "files";
  }
  return "activity";
}

/** Tabs belong to one chat. Captured contents always resolve from its current messages. */
export function ComputerWorkspace({
  chatId,
  messages,
  open,
  selection,
  openRequest,
  onClose,
  renderActivity,
  initialWorkspaceState,
  initialWorkspaceFileTabs,
  onWorkspaceStateChange,
  onWorkspaceFileTabsChange,
}: {
  chatId: string;
  messages: FileMessage[];
  open: boolean;
  selection: SidebarContent | null;
  openRequest: number;
  onClose: () => void;
  renderActivity: (
    content: SidebarContent | null,
    visible: boolean,
  ) => ReactNode;
  initialWorkspaceState?: PersistedChatComputerSidebarState;
  initialWorkspaceFileTabs?: readonly CachedWorkspaceFileTab[];
  onWorkspaceStateChange?: (
    state: Omit<PersistedChatComputerSidebarState, "open" | "updatedAt">,
  ) => void;
  onWorkspaceFileTabsChange?: (tabs: readonly CachedWorkspaceFileTab[]) => void;
}) {
  const prefix = useId();
  const [tabs, setTabs] = useState<FileTab[]>(() =>
    buildInitialTabs(initialWorkspaceState, initialWorkspaceFileTabs),
  );
  const [subagentList, setSubagentList] = useState<SidebarSubagents | null>(
    () =>
      initialWorkspaceState?.subagentList
        ? {
            kind: "subagents",
            parentMessageId: initialWorkspaceState.subagentList.parentMessageId,
            toolCallId: initialWorkspaceState.subagentList.toolCallId,
          }
        : null,
  );
  const [subagentTabs, setSubagentTabs] = useState<SubagentTab[]>(() =>
    buildInitialSubagentTabs(initialWorkspaceState),
  );
  // The child tab opened with the list; its persisted parent decides the list.
  const [subagentListOwner, setSubagentListOwner] = useState<string | null>(
    () => initialWorkspaceState?.subagentListOwner ?? null,
  );
  const [active, setActive] = useState(() =>
    resolveInitialActiveTab(
      initialWorkspaceState,
      tabs,
      subagentList,
      subagentTabs,
    ),
  );
  const [filesLocation, setFilesLocation] = useState<WorkspaceFilesLocation>(
    () => ({
      filesSource: initialWorkspaceState?.filesSource ?? "chat",
      workspacePath: initialWorkspaceState?.workspacePath ?? "",
      workspaceTree: initialWorkspaceState?.workspaceTree ?? true,
      workspaceGrid: initialWorkspaceState?.workspaceGrid ?? false,
    }),
  );
  const [filesVisited, setFilesVisited] = useState(() =>
    Boolean(
      active === "files" ||
      initialWorkspaceState?.filesSource === "workspace" ||
      initialWorkspaceState?.workspacePath,
    ),
  );
  const [activity, setActivity] = useState<SidebarContent | null>(null);
  const [restoredActivityTarget, setRestoredActivityTarget] = useState<{
    toolCallId?: string;
    index?: number;
  } | null>(() =>
    initialWorkspaceState &&
    (initialWorkspaceState.activityToolCallId ||
      initialWorkspaceState.activityIndex !== undefined)
      ? {
          toolCallId: initialWorkspaceState.activityToolCallId,
          index: initialWorkspaceState.activityIndex,
        }
      : null,
  );
  const [expanded, setExpanded] = useState(false);
  const overlay = useComputerSidebarOverlay();
  const phone = useMediaQuery(PHONE_QUERY);
  const fullscreen = expanded && !overlay;
  const frame = useRef<HTMLDivElement>(null);
  const tabStrip = useRef<HTMLDivElement>(null);
  const tabMenuAnchor = useRef<HTMLElement | null>(null);
  const [tabScroll, setTabScroll] = useState({ left: false, right: false });
  const expandButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const pickedPreviewId = useRef<string | null>(null);
  const skipInitialFocusRef = useRef(Boolean(initialWorkspaceState));
  const openerRef = useRef<HTMLElement | null>(null);
  const [lastRequest, setLastRequest] = useState<number | null>(() =>
    initialWorkspaceState ? openRequest : null,
  );
  // Counts explicit Files opens so the panel can return to This chat.
  const [filesRequest, setFilesRequest] = useState(0);
  const [previousSelection, setPreviousSelection] = useState(selection);
  const ownedUrls = useRef(new Map<string, string>());
  const activeFile = tabs.find((tab) => tab.id === active);
  const hasOpenCapturedTab = tabs.some((tab) => tab.kind === "captured");
  // Saved files from pages outside the loaded history; Activity keeps using `messages`.
  // Keep enabled while any captured tab stays open so switching to Activity does not
  // drop saved-file metadata and unmount mounted previews.
  const saved = useSavedChatFiles({
    chatId,
    messages,
    enabled: open && (active === "files" || hasOpenCapturedTab),
  });
  const fileMessages = saved.messages;
  const captures = useMemo(
    () => (open ? collectChatFiles(fileMessages) : EMPTY_CAPTURED_FILES),
    [open, fileMessages],
  );
  const activityExecutions = useMemo(
    () => (open ? extractAllSidebarContent(messages) : []),
    [open, messages],
  );
  const activityContent = useMemo(() => {
    if (!open) return null;
    if (activity) return activity;
    if (restoredActivityTarget) {
      if (activityExecutions.length === 0) return null;
      if (restoredActivityTarget.toolCallId) {
        const byToolCallId = activityExecutions.find(
          (item) => item.toolCallId === restoredActivityTarget.toolCallId,
        );
        if (byToolCallId) return byToolCallId;
      }
      if (
        restoredActivityTarget.index !== undefined &&
        restoredActivityTarget.index >= 0 &&
        restoredActivityTarget.index < activityExecutions.length
      ) {
        return activityExecutions[restoredActivityTarget.index];
      }
      return activityExecutions.at(-1) ?? null;
    }
    return activityExecutions.at(-1) ?? null;
  }, [open, activity, activityExecutions, restoredActivityTarget]);

  const { enabled: desktopEnabled } = useDesktopWorkflow();
  const [tabMenu, setTabMenu] = useState<{
    id: string;
    point: MenuPoint;
  } | null>(null);
  const openFiles = useCallback(() => {
    setFilesVisited(true);
    setActive("files");
  }, []);
  const openCaptured = useCallback((file: CapturedFile) => {
    const id = `captured:${file.id}`;
    setTabs((current) =>
      current.some((tab) => tab.id === id)
        ? current
        : [
            ...current,
            { id, name: file.name, kind: "captured", capturedId: file.id },
          ],
    );
    setActive(id);
  }, []);
  const openWorkspace = (loaded: LoadedWorkspaceFile) => {
    const id = `workspace:${loaded.id}`;
    // The panel transfers ownership of image URLs. Reopening the same revision reuses its tab.
    if (tabs.some((tab) => tab.id === id)) {
      if (loaded.file.url) URL.revokeObjectURL(loaded.file.url);
    } else {
      if (loaded.file.url) ownedUrls.current.set(id, loaded.file.url);
      setTabs((current) => [
        ...current,
        { id, name: loaded.file.name, kind: "workspace", loaded },
      ]);
    }
    setActive(id);
  };
  const openSubagentTab = (
    subagentId: string,
    content: SidebarSubagents,
  ): SubagentTab => {
    // Handles are unique only within one turn: a handle reuses a tab from its own turn,
    // and its tab key includes that turn. A full ID identifies the child in any turn.
    const isHandle = isSubagentHandle(subagentId);
    const existing = subagentTabs.find((tab) =>
      isHandle
        ? toSubagentHandle(tab.subagentId) === subagentId &&
          (tab.parentMessageId ?? tab.content.parentMessageId) ===
            content.parentMessageId
        : tab.subagentId === subagentId,
    );
    if (existing) {
      setActive(subagentTabId(existing.key));
      return existing;
    }
    const key = isHandle
      ? `${content.parentMessageId}:${subagentId}`
      : subagentId;
    const tab = { key, subagentId, content };
    setSubagentTabs((current) => [...current, tab]);
    setActive(subagentTabId(key));
    return tab;
  };
  const openSubagents = (content: SidebarSubagents) => {
    const list: SidebarSubagents = {
      kind: "subagents",
      parentMessageId: content.parentMessageId,
      toolCallId: content.toolCallId,
    };
    if (content.selectedSubagentId) {
      const tab = openSubagentTab(content.selectedSubagentId, list);
      setSubagentListOwner(tab.key);
      // A child opened from another turn lists the siblings from its own turn.
      setSubagentList(
        tab.parentMessageId
          ? { ...list, parentMessageId: tab.parentMessageId }
          : list,
      );
    } else {
      setSubagentList(list);
      setSubagentListOwner(null);
      setActive("subagents");
    }
  };
  const resolveSubagentTab = (key: string, child: ResolvedSubagent) => {
    const { subagentId, parentMessageId } = child;
    const tab = subagentTabs.find((candidate) => candidate.key === key);
    const duplicate = isSubagentHandle(subagentId)
      ? undefined
      : subagentTabs.find(
          (candidate) =>
            candidate.key !== key && candidate.subagentId === subagentId,
        );
    // One tab per child: keep the selected tab when a handle resolves to an open child.
    const dropped = duplicate
      ? active === subagentTabId(key)
        ? duplicate.key
        : key
      : null;
    const kept = dropped === key && duplicate ? duplicate.key : key;
    if (
      dropped ||
      tab?.subagentId !== subagentId ||
      tab?.parentMessageId !== parentMessageId
    )
      setSubagentTabs((current) =>
        current
          .filter((candidate) => candidate.key !== dropped)
          .map((candidate) =>
            candidate.key === kept
              ? { ...candidate, subagentId, parentMessageId }
              : candidate,
          ),
      );
    if (subagentListOwner !== key && subagentListOwner !== dropped) return;
    if (dropped) setSubagentListOwner(kept);
    // The list keeps the owner's turn even after the owner's tab closes.
    setSubagentList((current) =>
      current && current.parentMessageId !== parentMessageId
        ? { ...current, parentMessageId }
        : current,
    );
  };
  const subagentIds = useMemo(
    () => subagentTabs.map((tab) => tab.subagentId),
    [subagentTabs],
  );
  const subagentSummaries = useSubagentTabSummaries(
    subagentList?.parentMessageId,
    subagentIds,
    open,
  );
  useEffect(() => {
    for (const tab of tabs) {
      if (tab.kind === "workspace" && tab.loaded.file.url) {
        ownedUrls.current.set(tab.id, tab.loaded.file.url);
      }
    }
  }, [tabs]);

  useEffect(
    () => () => {
      for (const url of ownedUrls.current.values()) URL.revokeObjectURL(url);
      ownedUrls.current.clear();
    },
    [],
  );

  useEffect(() => {
    if (!onWorkspaceFileTabsChange) return;
    const workspaceTabs: CachedWorkspaceFileTab[] = tabs
      .filter(
        (tab): tab is Extract<FileTab, { kind: "workspace" }> =>
          tab.kind === "workspace",
      )
      .map((tab) => ({
        id: tab.id,
        name: tab.name,
        loaded: tab.loaded.file.url
          ? {
              ...tab.loaded,
              file: { ...tab.loaded.file, url: undefined },
            }
          : tab.loaded,
      }));
    onWorkspaceFileTabsChange(workspaceTabs);
  }, [onWorkspaceFileTabsChange, tabs]);

  const matchedActivityIndex = useMemo(
    () =>
      open && activityContent
        ? activityExecutions.findIndex((item) =>
            isSameSidebarContent(item, activityContent),
          )
        : -1,
    [activityContent, activityExecutions, open],
  );
  const persistedActivityToolCallId =
    activityContent?.toolCallId ??
    (activityContent ? undefined : restoredActivityTarget?.toolCallId);
  const persistedActivityIndex =
    matchedActivityIndex >= 0
      ? matchedActivityIndex
      : activityContent
        ? undefined
        : restoredActivityTarget?.index;

  useEffect(() => {
    if (!open || !onWorkspaceStateChange) return;
    const capturedTabs = tabs
      .filter(
        (tab): tab is Extract<FileTab, { kind: "captured" }> =>
          tab.kind === "captured",
      )
      .map((tab) => ({ capturedId: tab.capturedId, name: tab.name }));
    const persistedSubagentTabs = subagentTabs.map((tab) => ({
      key: tab.key,
      subagentId: tab.subagentId,
      parentMessageId: tab.content.parentMessageId,
      toolCallId: tab.content.toolCallId,
      ...(tab.parentMessageId
        ? { resolvedParentMessageId: tab.parentMessageId }
        : {}),
    }));

    onWorkspaceStateChange({
      activeTab: active,
      ...(persistedActivityToolCallId
        ? { activityToolCallId: persistedActivityToolCallId }
        : {}),
      ...(persistedActivityIndex !== undefined
        ? { activityIndex: persistedActivityIndex }
        : {}),
      filesSource: filesLocation.filesSource,
      ...(filesLocation.workspacePath
        ? { workspacePath: filesLocation.workspacePath }
        : {}),
      workspaceTree: filesLocation.workspaceTree,
      workspaceGrid: filesLocation.workspaceGrid,
      ...(capturedTabs.length > 0 ? { capturedTabs } : {}),
      ...(subagentList
        ? {
            subagentList: {
              parentMessageId: subagentList.parentMessageId,
              toolCallId: subagentList.toolCallId,
            },
          }
        : {}),
      ...(subagentListOwner !== null ? { subagentListOwner } : {}),
      ...(persistedSubagentTabs.length > 0
        ? { subagentTabs: persistedSubagentTabs }
        : {}),
    });
  }, [
    active,
    filesLocation.filesSource,
    filesLocation.workspaceGrid,
    filesLocation.workspacePath,
    filesLocation.workspaceTree,
    onWorkspaceStateChange,
    open,
    persistedActivityIndex,
    persistedActivityToolCallId,
    subagentList,
    subagentListOwner,
    subagentTabs,
    tabs,
  ]);

  // Reconcile explicit open requests before rendering the selected panel. Streaming
  // updates and Activity timeline navigation retain the user's selected tab.
  if (selection !== previousSelection) {
    setPreviousSelection(selection);
    if (
      selection &&
      !isSidebarWorkspaceFiles(selection) &&
      !isSidebarSubagents(selection)
    ) {
      setActivity(selection);
      setRestoredActivityTarget(null);
    } else if (!selection && open) {
      setActivity(null);
    }
  }
  if (open && selection && lastRequest !== openRequest) {
    setLastRequest(openRequest);
    if (isSidebarWorkspaceFiles(selection)) {
      setFilesRequest((count) => count + 1);
      openFiles();
    } else if (isSidebarSubagents(selection)) {
      openSubagents(selection);
    } else {
      setActivity(selection);
      setRestoredActivityTarget(null);
      const capture =
        isSidebarFile(selection) &&
        selection.action !== "viewing" &&
        !selection.isExecuting &&
        !selection.error &&
        captures.find((file) => file.toolCallId === selection.toolCallId);
      if (capture) openCaptured(capture);
      else setActive("activity");
    }
  }

  const activeSubagent = subagentTabs.find(
    (tab) => subagentTabId(tab.key) === active,
  );
  const activeSubagentTitle = activeSubagent
    ? (subagentSummaries.summaries.get(activeSubagent.subagentId)?.title ??
      "Subagent")
    : undefined;
  // Phone previews show one file or subagent with back navigation instead of the tab strip.
  const phonePreview = phone && (!!activeFile || !!activeSubagent);

  // Runs before the next effect moves focus into the panel.
  useEffect(() => {
    const focused = document.activeElement;
    if (!open || frame.current?.contains(focused)) return;
    openerRef.current =
      focused instanceof HTMLElement && focused !== document.body
        ? focused
        : null;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (skipInitialFocusRef.current) {
      skipInitialFocusRef.current = false;
      return;
    }
    if (phonePreview) {
      backButton.current?.focus({ preventScroll: true });
      return;
    }
    const tab = document.getElementById(`${prefix}-tab-${active}`);
    tab?.parentElement?.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
    });
    tab?.focus({ preventScroll: true });
  }, [active, open, prefix, overlay, phonePreview]);

  useEffect(() => {
    if (!open || !fullscreen) return;
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    expandButton.current?.focus();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, [open, fullscreen]);

  useEffect(() => {
    const strip = tabStrip.current;
    if (!open || phone || !strip) return;
    const update = () => {
      const left = strip.scrollLeft > 1;
      const right =
        strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
      setTabScroll((current) =>
        current.left === left && current.right === right
          ? current
          : { left, right },
      );
    };
    update();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            // Overflow controls change the viewport width after the tab opens.
            // Reveal the entire tab, including its close button, after resizing.
            document
              .getElementById(`${prefix}-tab-${active}`)
              ?.parentElement?.scrollIntoView?.({
                block: "nearest",
                inline: "nearest",
              });
            update();
          });
    observer?.observe(strip);
    strip.addEventListener("scroll", update, { passive: true });
    return () => {
      observer?.disconnect();
      strip.removeEventListener("scroll", update);
    };
  }, [open, tabs.length, subagentTabs.length, active, prefix, phone]);

  const scrollTabs = (direction: number) => {
    const strip = tabStrip.current;
    strip?.scrollBy({
      left: direction * Math.max(120, strip.clientWidth * 0.75),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
    });
  };

  const tabTitle = (tab: FileTab) => {
    if (tab.kind === "workspace")
      return `${tab.loaded.file.path} · ${tab.loaded.source}`;
    const capture = captures.find((file) => file.id === tab.capturedId);
    return capture
      ? `${capture.path} · Captured from ${capture.source}`
      : tab.name;
  };
  const tabDetail = (tab: FileTab) => {
    if (tab.kind === "workspace")
      return `${tab.loaded.source} · Snapshot ${shortTime(tab.loaded.loadedAt)}`;
    const capture = captures.find((file) => file.id === tab.capturedId);
    if (!capture) return "Captured";
    return `${capture.source} · Captured${capture.capturedAt ? ` ${shortTime(capture.capturedAt)}` : ""}`;
  };
  const { activeCount } = subagentSummaries;
  const visibleTabs: Array<{
    id: string;
    name: string;
    title: string;
    icon: ReactNode;
    closable: boolean;
    badge?: ReactNode;
  }> = [
    {
      id: "activity",
      name: "Activity",
      title: "Activity",
      icon: <Monitor size={15} />,
      closable: false,
    },
    {
      id: "files",
      name: "Files",
      title: "Files",
      icon: <FolderOpen size={15} />,
      closable: false,
    },
    ...(subagentList
      ? [
          {
            id: "subagents",
            name: "Subagents",
            title: "Subagents",
            icon: <Bot size={15} />,
            closable: false,
            badge:
              activeCount > 0 ? (
                <span className="flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 text-xs font-medium tabular-nums text-foreground">
                  <SubagentTabIcon />
                  <span aria-hidden>{activeCount}</span>
                  <span className="sr-only"> ({activeCount} working)</span>
                </span>
              ) : undefined,
          },
        ]
      : []),
    ...subagentTabs.map((tab) => {
      const summary = subagentSummaries.summaries.get(tab.subagentId);
      const name = summary?.title ?? "Subagent";
      return {
        id: subagentTabId(tab.key),
        name,
        title: name,
        icon: <SubagentTabIcon status={summary?.status} />,
        closable: true,
      };
    }),
    ...tabs.map((tab) => ({
      id: tab.id,
      name: tab.name,
      title: tabTitle(tab),
      icon: <FileText size={15} />,
      closable: true,
    })),
  ];
  // Phones keep open previews in a menu on Files rather than in the strip.
  const stripTabs = phone
    ? visibleTabs.filter((tab) => !tab.closable)
    : visibleTabs;
  const focusTab = (id: string) => {
    if (id === "files") setFilesVisited(true);
    setActive(id);
    requestAnimationFrame(() =>
      document.getElementById(`${prefix}-tab-${id}`)?.focus(),
    );
  };
  const closeTab = (id: string) => {
    const index = visibleTabs.findIndex((tab) => tab.id === id);
    if (!visibleTabs[index]?.closable) return;
    // Closing a subagent tab only hides it; the run continues until canceled.
    setSubagentTabs((current) =>
      current.filter((tab) => subagentTabId(tab.key) !== id),
    );
    const url = ownedUrls.current.get(id);
    if (url) URL.revokeObjectURL(url);
    ownedUrls.current.delete(id);
    setTabs((current) => current.filter((tab) => tab.id !== id));
    focusTab(active === id ? visibleTabs[Math.max(0, index - 1)].id : active);
  };
  // Desktop tab actions apply to file previews only; built-in panels and
  // subagent tabs keep their existing controls.
  const fileTabIds = new Set(tabs.map((tab) => tab.id));
  const fileTabActions = desktopEnabled && !phone;
  const closeFileTabs = (ids: string[], focusId: string) => {
    const closing = new Set(ids.filter((tabId) => fileTabIds.has(tabId)));
    if (!closing.size) return;
    for (const tabId of closing) {
      const url = ownedUrls.current.get(tabId);
      if (url) URL.revokeObjectURL(url);
      ownedUrls.current.delete(tabId);
    }
    setTabs((current) => current.filter((tab) => !closing.has(tab.id)));
    focusTab(closing.has(active) ? focusId : active);
  };

  const closePanel = () => {
    onClose();
    // The overlay returns focus itself. Do not scroll the chat to the opener.
    if (!overlay && openerRef.current?.isConnected)
      openerRef.current.focus({ preventScroll: true });
  };
  const revealChat = () => {
    if (overlay) closePanel();
    else setExpanded(false);
  };

  return (
    <div
      ref={frame}
      hidden={!open}
      className={
        fullscreen ? "fixed inset-0 z-50 bg-background p-4" : "h-full w-full"
      }
      role={fullscreen ? "dialog" : undefined}
      aria-modal={fullscreen ? true : undefined}
      aria-label={fullscreen ? "Computer workspace" : undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            event.keyCode === 229
          )
            return;
          if (fullscreen) setExpanded(false);
          else closePanel();
        }
        if (fullscreen && event.key === "Tab") {
          const elements = Array.from(
            frame.current?.querySelectorAll<HTMLElement>(
              'button:not([disabled]), a[href], input, select, textarea, [tabindex="0"]',
            ) ?? [],
          ).filter(
            (element) =>
              element.tabIndex >= 0 && element.getClientRects().length > 0,
          );
          const first = elements[0],
            last = elements.at(-1);
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }
      }}
    >
      <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-[22px] border border-border/40 bg-background max-sm:rounded-none max-sm:border-0">
        <div className="flex min-w-0 items-center gap-1 border-b bg-muted/20 px-2 pt-2">
          {phonePreview && (activeFile || activeSubagent) ? (
            <>
              <button
                ref={backButton}
                aria-label={
                  activeSubagent ? "Back to Subagents" : "Back to Files"
                }
                onClick={() => focusTab(activeSubagent ? "subagents" : "files")}
                className="mb-1 flex min-h-11 shrink-0 items-center gap-1 rounded-md pl-1 pr-2 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronLeft size={20} aria-hidden />
                {activeSubagent ? "Subagents" : "Files"}
              </button>
              <h2
                id={`${prefix}-title`}
                title={activeFile ? tabTitle(activeFile) : activeSubagentTitle}
                className="mb-1 min-w-0 flex-1 truncate px-1 text-sm font-medium"
              >
                {activeFile ? activeFile.name : activeSubagentTitle}
              </h2>
            </>
          ) : (
            <div
              ref={tabStrip}
              role="tablist"
              aria-label="Computer tabs"
              className="flex min-w-0 flex-1 gap-1 overflow-x-auto"
            >
              {stripTabs.map((tab, index) => (
                <div
                  key={tab.id}
                  className={`flex max-w-[min(12rem,100%)] shrink-0 items-center rounded-t-lg border border-b-0 ${active === tab.id ? "border-border bg-background" : "border-transparent text-muted-foreground hover:bg-muted/60"} ${tabMenu?.id === tab.id ? "ring-1 ring-inset ring-ring" : ""}`}
                  onContextMenu={
                    fileTabActions && fileTabIds.has(tab.id)
                      ? (event) => {
                          event.preventDefault();
                          tabMenuAnchor.current =
                            event.currentTarget.querySelector("button");
                          setTabMenu({
                            id: tab.id,
                            point: contextMenuPoint(event),
                          });
                          recordDesktopAction("tab_menu");
                        }
                      : undefined
                  }
                  onMouseDown={
                    fileTabActions && fileTabIds.has(tab.id)
                      ? (event) => {
                          // Stops middle-click autoscroll so auxclick closes.
                          if (event.button === 1) event.preventDefault();
                        }
                      : undefined
                  }
                  onAuxClick={
                    fileTabActions && fileTabIds.has(tab.id)
                      ? (event) => {
                          if (event.button !== 1) return;
                          event.preventDefault();
                          closeTab(tab.id);
                          recordDesktopAction("middle_close");
                        }
                      : undefined
                  }
                >
                  <button
                    role="tab"
                    id={`${prefix}-tab-${tab.id}`}
                    aria-controls={`${prefix}-panel-${tab.id}`}
                    aria-selected={active === tab.id}
                    tabIndex={active === tab.id ? 0 : -1}
                    title={tab.title}
                    onClick={() => focusTab(tab.id)}
                    className="flex min-w-0 items-center gap-2 px-3 py-2 text-sm max-sm:min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onKeyDown={(event) => {
                      let next: number | undefined;
                      if (event.key === "ArrowRight")
                        next = (index + 1) % stripTabs.length;
                      if (event.key === "ArrowLeft")
                        next =
                          (index - 1 + stripTabs.length) % stripTabs.length;
                      if (event.key === "Home") next = 0;
                      if (event.key === "End") next = stripTabs.length - 1;
                      if (next !== undefined) {
                        event.preventDefault();
                        focusTab(stripTabs[next].id);
                      }
                      if (event.key === "Delete" && tab.closable) {
                        event.preventDefault();
                        closeTab(tab.id);
                      }
                      if (
                        fileTabActions &&
                        fileTabIds.has(tab.id) &&
                        isContextMenuKey(event)
                      ) {
                        event.preventDefault();
                        tabMenuAnchor.current = event.currentTarget;
                        const rect =
                          event.currentTarget.getBoundingClientRect();
                        setTabMenu({
                          id: tab.id,
                          point: { x: rect.left + 8, y: rect.bottom },
                        });
                        recordDesktopAction("tab_menu");
                      }
                    }}
                  >
                    <span className="flex shrink-0 max-sm:hidden" aria-hidden>
                      {tab.icon}
                    </span>
                    <span className="truncate">{tab.name}</span>
                    {tab.badge}
                  </button>
                  {tab.closable && (
                    <button
                      aria-label={`Close ${tab.name} tab`}
                      onClick={() => closeTab(tab.id)}
                      className="mr-1 rounded p-1 max-sm:min-h-11 max-sm:min-w-11 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              ))}
              <PointMenu
                point={tabMenu?.point ?? null}
                onClose={() => setTabMenu(null)}
                returnFocusRef={tabMenuAnchor}
                className="min-w-48"
                label="Tab options"
              >
                {tabMenu ? (
                  <>
                    <DropdownMenuItem onSelect={() => closeTab(tabMenu.id)}>
                      Close tab
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={tabs.length < 2}
                      onSelect={() =>
                        closeFileTabs(
                          tabs
                            .map((tab) => tab.id)
                            .filter((tabId) => tabId !== tabMenu.id),
                          tabMenu.id,
                        )
                      }
                    >
                      Close other tabs
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() =>
                        closeFileTabs(
                          tabs.map((tab) => tab.id),
                          "files",
                        )
                      }
                    >
                      Close all tabs
                    </DropdownMenuItem>
                  </>
                ) : null}
              </PointMenu>
            </div>
          )}
          {!phone && (tabScroll.left || tabScroll.right) && (
            <div
              role="group"
              aria-label="Scroll computer tabs"
              className="mb-1 flex shrink-0"
            >
              <button
                aria-label="Scroll tabs left"
                title="Scroll tabs left"
                disabled={!tabScroll.left}
                onClick={() => scrollTabs(-1)}
                className="rounded p-1 hover:bg-muted disabled:opacity-30 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronLeft size={16} />
              </button>
              <button
                aria-label="Scroll tabs right"
                title="Scroll tabs right"
                disabled={!tabScroll.right}
                onClick={() => scrollTabs(1)}
                className="rounded p-1 hover:bg-muted disabled:opacity-30 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronRight size={16} />
              </button>
            </div>
          )}
          {phone && active === "files" && tabs.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  aria-label={`Open previews (${tabs.length})`}
                  className="mb-1 h-11 shrink-0 gap-1 px-2.5"
                >
                  <Files size={16} aria-hidden />
                  <span aria-hidden>{tabs.length}</span>
                  <ChevronDown size={14} aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-64 max-w-[calc(100vw-2rem)]"
                onEscapeKeyDown={(event) => event.stopPropagation()}
                onCloseAutoFocus={(event) => {
                  const id = pickedPreviewId.current;
                  if (!id) return;
                  pickedPreviewId.current = null;
                  // Let the menu release focus before mounting the preview header.
                  event.preventDefault();
                  setActive(id);
                }}
              >
                <DropdownMenuLabel>Open previews</DropdownMenuLabel>
                {tabs.map((tab) => (
                  <DropdownMenuItem
                    key={tab.id}
                    className="min-h-11"
                    title={tabTitle(tab)}
                    onSelect={() => {
                      pickedPreviewId.current = tab.id;
                    }}
                  >
                    <FileText size={16} aria-hidden />
                    <span className="min-w-0">
                      <span className="block truncate">{tab.name}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {tabDetail(tab)}
                      </span>
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <CloudSandboxHealthButton
            phone={phone}
            open={open}
            onRevealChat={revealChat}
          />
          {!overlay && (
            <button
              ref={expandButton}
              aria-label={fullscreen ? "Exit full screen" : "Expand sidebar"}
              onClick={() => setExpanded(!expanded)}
              className="mb-1 shrink-0 rounded-md p-2 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
              {fullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </button>
          )}
          <button
            aria-label={overlay ? "Close Computer" : "Minimize sidebar"}
            onClick={closePanel}
            className="mb-1 shrink-0 rounded-md p-2 max-sm:min-h-11 max-sm:min-w-11 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            {overlay ? <X size={20} /> : <PanelRight size={16} />}
          </button>
        </div>
        {/* The chat shows this warning unless Computer is covering it. */}
        {open && (overlay || fullscreen) && (
          <CloudSandboxHealthNotice
            placement="computer"
            onRevealChat={revealChat}
          />
        )}
        <div className="min-h-0 flex-1 p-2 sm:p-3">
          <div
            role="tabpanel"
            id={`${prefix}-panel-activity`}
            aria-labelledby={`${prefix}-tab-activity`}
            hidden={active !== "activity"}
            className="h-full"
          >
            {activityContent ? (
              renderActivity(activityContent, open && active === "activity")
            ) : restoredActivityTarget && messages.length === 0 ? null : (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                Agent activity appears here when tools run.
              </div>
            )}
          </div>
          {filesVisited && (
            <div
              role="tabpanel"
              id={`${prefix}-panel-files`}
              aria-labelledby={`${prefix}-tab-files`}
              hidden={active !== "files"}
              className="h-full flex-col data-[active=true]:flex"
              data-active={active === "files"}
            >
              <WorkspaceFilesPanel
                chatId={chatId}
                messages={fileMessages}
                savedFilesLoading={saved.loading}
                openRequest={filesRequest}
                initialLocation={filesLocation}
                onLocationChange={setFilesLocation}
                onOpenCapturedFile={openCaptured}
                onOpenWorkspaceFile={openWorkspace}
              />
            </div>
          )}
          {subagentList && (
            <div
              role="tabpanel"
              id={`${prefix}-panel-subagents`}
              aria-labelledby={`${prefix}-tab-subagents`}
              hidden={active !== "subagents"}
              className="h-full flex-col data-[active=true]:flex"
              data-active={active === "subagents"}
            >
              <SubagentListPanel
                content={subagentList}
                shown={open && active === "subagents"}
                onOpen={(subagentId) =>
                  openSubagentTab(subagentId, subagentList)
                }
              />
            </div>
          )}
          {subagentTabs.map((tab) => {
            const id = subagentTabId(tab.key);
            return (
              <div
                key={tab.key}
                role={phone ? "region" : "tabpanel"}
                id={`${prefix}-panel-${id}`}
                aria-labelledby={
                  phone ? `${prefix}-title` : `${prefix}-tab-${id}`
                }
                hidden={active !== id}
                className="h-full flex-col data-[active=true]:flex"
                data-active={active === id}
              >
                <SubagentTabPanel
                  subagentId={tab.subagentId}
                  content={tab.content}
                  computerOpen={open}
                  shown={open && active === id}
                  onResolve={(child) => resolveSubagentTab(tab.key, child)}
                  onClose={phone ? () => closeTab(id) : undefined}
                />
              </div>
            );
          })}
          {tabs.map((tab) => (
            <div
              key={tab.id}
              role={phone ? "region" : "tabpanel"}
              id={`${prefix}-panel-${tab.id}`}
              aria-labelledby={
                phone ? `${prefix}-title` : `${prefix}-tab-${tab.id}`
              }
              hidden={active !== tab.id}
              className="h-full flex-col data-[active=true]:flex"
              data-active={active === tab.id}
            >
              {tab.kind === "captured" ? (
                (() => {
                  const file = captures.find(
                    (file) => file.id === tab.capturedId,
                  );
                  return file ? (
                    <CapturedFilePreview
                      file={file}
                      compact={phone}
                      onClose={() => closeTab(tab.id)}
                    />
                  ) : saved.loading ? (
                    <p
                      role="status"
                      className="p-4 text-sm text-muted-foreground"
                    >
                      Loading saved files…
                    </p>
                  ) : (
                    <p
                      role="status"
                      className="p-4 text-sm text-muted-foreground"
                    >
                      This captured version is no longer in this chat.
                    </p>
                  );
                })()
              ) : (
                <LoadedFilePreview
                  loaded={tab.loaded}
                  compact={phone}
                  onClose={() => closeTab(tab.id)}
                />
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function LoadedFilePreview({
  loaded,
  compact,
  onClose,
}: {
  loaded: LoadedWorkspaceFile;
  compact: boolean;
  onClose: () => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    setError("");
    try {
      if (isTauriEnvironment()) {
        await downloadFile({
          filename: loaded.file.name,
          content: loaded.bytes,
        });
      } else {
        const url = URL.createObjectURL(new Blob([loaded.bytes]));
        const link = document.createElement("a");
        link.href = url;
        link.download = loaded.file.name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Download failed.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="mb-2">
        <FileSourceDetails
          label={`${loaded.source} · Snapshot`}
          name="Snapshot details"
        >
          <p>
            Loaded from {loaded.source} at{" "}
            {new Date(loaded.loadedAt).toLocaleString()}.
          </p>
          <p>
            This tab keeps the version you opened. Reopen the file from Files to
            check for changes.
          </p>
        </FileSourceDetails>
      </div>
      {error && (
        <p role="alert" className="mb-2 text-sm text-destructive">
          {error}
        </p>
      )}
      <WorkspaceFilePreview
        file={loaded.file}
        busy={busy}
        compact={compact}
        onClose={onClose}
        onDownload={() => void download()}
      />
    </>
  );
}
