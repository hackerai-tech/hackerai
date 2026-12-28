"use client";

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useCallback,
} from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import Loading from "@/components/ui/loading";
import { useIsMobile } from "@/hooks/use-mobile";
import { useCompactTaskSidebar } from "@/hooks/use-workspace-layout";
import {
  useGlobalStateCoreCompat,
  useSidebarVisibilityCompat,
} from "../contexts/sidebar-selectors";
import { DesktopHistory } from "./DesktopHistory";
import {
  DesktopWorkflowProvider,
  useDesktopWorkflow,
} from "../contexts/DesktopWorkflow";
import { ChatLayoutListsProvider } from "../contexts/ChatLayoutLists";
import { FindingsListProvider } from "../contexts/FindingsList";
import { useOptionalChatRoutePresentation } from "../contexts/ChatRoutePresentationContext";
import { useChats } from "../hooks/useChats";
import { useProjects } from "../hooks/useProjects";
import { SidebarProvider } from "@/components/ui/sidebar";
import MainSidebar from "./Sidebar";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import { hasOpenShortcutOverlay } from "@/lib/keyboard-shortcuts";
import { ConvexErrorBoundary } from "./ConvexErrorBoundary";
import { AgentInputNotifications } from "./AgentInputNotifications";
import { RenewalSwitchDialog } from "./RenewalSwitchDialog";
import { getRouteChatIdFromPathname } from "./chat-route";
import {
  loadSettingsDialog,
  onOpenSettingsDialog,
} from "@/lib/utils/settings-dialog";

const PersistentChatHostContext = createContext(false);

export const useHasPersistentChatHost = () =>
  useContext(PersistentChatHostContext);

const PersistentChat = dynamic(
  () => import("./chat").then((module) => module.Chat),
  {
    loading: () => (
      <div className="h-full bg-background flex flex-col overflow-hidden">
        <div className="flex-1 flex items-center justify-center">
          <Loading />
        </div>
      </div>
    ),
  },
);

const isChatRoutePathname = (pathname: string | null | undefined) =>
  pathname === "/" || Boolean(getRouteChatIdFromPathname(pathname));

const SettingsDialog = dynamic(
  () => loadSettingsDialog().then((module) => module.SettingsDialog),
  {
    ssr: false,
    loading: () => null,
  },
);

/**
 * Shared layout for chat routes: Chat Sidebar (left) + main content slot.
 * Stays mounted across / and /c/[id] navigation so the sidebar does not re-render.
 * Does NOT include the Computer Sidebar (right); that remains in ChatContent.
 */
export function ChatLayout({
  children,
  persistChatRoute = false,
}: {
  children: React.ReactNode;
  /** Keep one Chat mounted across `/` and `/c/[id]` navigations to avoid chrome remounts. */
  persistChatRoute?: boolean;
}) {
  return (
    <ConvexErrorBoundary diagnosticScope="chat_layout">
      <DesktopWorkflowProvider>
        <ChatLayoutContent persistChatRoute={persistChatRoute}>
          {children}
        </ChatLayoutContent>
      </DesktopWorkflowProvider>
    </ConvexErrorBoundary>
  );
}

function ChatLayoutContent({
  children,
  persistChatRoute = false,
}: {
  children: React.ReactNode;
  persistChatRoute?: boolean;
}) {
  const { enabled: desktopWorkflow } = useDesktopWorkflow();
  const isMobile = useIsMobile();
  const pathname = usePathname();
  const compactTaskSidebar = useCompactTaskSidebar();
  const { chatSidebarOpen, setChatSidebarOpen } = useGlobalStateCoreCompat();
  const { sidebarOpen } = useSidebarVisibilityCompat();
  const panelRef = useRef<HTMLDivElement>(null);
  const [compactSidebarOverlayOpen, setCompactSidebarOverlayOpen] =
    useState(false);
  // Keep list subscriptions in the layout so mobile overlay remounts do not refetch.
  const chatListData = useChats();
  const projectListData = useProjects();
  const routePresentation = useOptionalChatRoutePresentation();
  const previousActiveElementRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const chats = chatListData.results;
    if (!routePresentation || !chats) return;
    routePresentation.syncSidebarChatPreviews(
      chats.map((chat) => ({
        id: chat.id,
        title: chat.title,
        branchedFromChatId: chat.branched_from_chat_id,
        branchedFromTitle: chat.branched_from_title,
        shareId: chat.share_id,
      })),
    );
  }, [chatListData.results, routePresentation]);

  // Settings dialog — local state, opened via custom event from anywhere
  const [settingsDialogOpen, setSettingsDialogOpen] = useState(false);
  const [hasOpenedSettingsDialog, setHasOpenedSettingsDialog] = useState(false);
  const [settingsDialogTab, setSettingsDialogTab] = useState<string | null>(
    null,
  );

  const handleOpenSettings = useCallback((tab?: string) => {
    setHasOpenedSettingsDialog(true);
    setSettingsDialogTab(null);
    // Force a fresh state change even if the same tab is requested again
    queueMicrotask(() => {
      setSettingsDialogTab(tab ?? null);
      setSettingsDialogOpen(true);
    });
  }, []);

  useEffect(
    () => onOpenSettingsDialog(handleOpenSettings),
    [handleOpenSettings],
  );

  // Billing emails link here; Account settings shows every way to fix payment.
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || window.location.hash !== "#billing") return;
      handleOpenSettings("Account");
    });
    return () => {
      cancelled = true;
    };
  }, [handleOpenSettings]);

  // Cleared on close: the router restores the hash if it goes during hydration,
  // and a reload would then open Settings again.
  const handleSettingsOpenChange = (open: boolean) => {
    setSettingsDialogOpen(open);
    if (open || window.location.hash !== "#billing") return;
    const { pathname, search } = window.location;
    window.history.replaceState(null, "", `${pathname}${search}`);
  };

  useEffect(() => {
    const handleHashChange = () => {
      if (
        window.location.hash === "#pricing" ||
        window.location.hash === "#team-pricing-seat-selection"
      ) {
        setSettingsDialogOpen(false);
      }
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  const forceTaskSidebarRail = Boolean(
    isMobile === false && sidebarOpen && compactTaskSidebar,
  );
  const taskSidebarOverlayOpen =
    isMobile === true
      ? chatSidebarOpen
      : forceTaskSidebarRail && compactSidebarOverlayOpen;
  const [prevOverlayOpen, setPrevOverlayOpen] = useState(
    taskSidebarOverlayOpen,
  );
  const [overlayClosing, setOverlayClosing] = useState(false);
  if (prevOverlayOpen !== taskSidebarOverlayOpen) {
    setPrevOverlayOpen(taskSidebarOverlayOpen);
    if (taskSidebarOverlayOpen) {
      setOverlayClosing(false);
    } else {
      const reducedMotion =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (!reducedMotion) {
        setOverlayClosing(true);
      }
    }
  }
  useEffect(() => {
    if (!overlayClosing || taskSidebarOverlayOpen) return;
    const timer = window.setTimeout(() => setOverlayClosing(false), 180);
    return () => window.clearTimeout(timer);
  }, [overlayClosing, taskSidebarOverlayOpen]);
  const renderTaskSidebarOverlay = taskSidebarOverlayOpen || overlayClosing;
  const closeTaskSidebarOverlay = useCallback(() => {
    if (isMobile) {
      setChatSidebarOpen(false);
      return;
    }
    setCompactSidebarOverlayOpen(false);
  }, [isMobile, setChatSidebarOpen]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) setCompactSidebarOverlayOpen(false);
    });
    return () => {
      cancelled = true;
    };
  }, [forceTaskSidebarRail, pathname]);

  // Escape key handler and focus trap for mobile and compact desktop overlays.
  useEffect(() => {
    if (!taskSidebarOverlayOpen) return;

    // Store the previously focused element
    previousActiveElementRef.current = document.activeElement as HTMLElement;

    // Focus trap: Get all focusable elements within the panel
    const getFocusableElements = (container: HTMLElement): HTMLElement[] => {
      const selector = [
        "a[href]",
        "button:not([disabled])",
        "input:not([disabled])",
        "select:not([disabled])",
        "textarea:not([disabled])",
        '[tabindex]:not([tabindex="-1"])',
      ].join(", ");
      return Array.from(container.querySelectorAll<HTMLElement>(selector));
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      // Portaled dialogs manage their own focus and Escape key.
      if (e.defaultPrevented || hasOpenShortcutOverlay()) return;
      if (e.key === "Escape") {
        // Escape that dismisses an IME candidate must not close the overlay.
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        closeTaskSidebarOverlay();
        return;
      }

      if (e.key !== "Tab" || !panelRef.current) return;

      const focusableElements = getFocusableElements(panelRef.current);
      if (focusableElements.length === 0) return;

      const firstElement = focusableElements[0];
      const lastElement = focusableElements[focusableElements.length - 1];

      if (e.shiftKey) {
        // Shift+Tab: if focus is on first element, move to last
        if (document.activeElement === firstElement) {
          e.preventDefault();
          lastElement.focus();
        }
      } else {
        // Tab: if focus is on last element, move to first
        if (document.activeElement === lastElement) {
          e.preventDefault();
          firstElement.focus();
        }
      }
    };

    // Focus the first focusable element when overlay opens
    const focusFirstElement = () => {
      if (panelRef.current) {
        const focusableElements = getFocusableElements(panelRef.current);
        if (focusableElements.length > 0) {
          focusableElements[0].focus();
        } else {
          // If no focusable elements, focus the panel itself
          panelRef.current.focus();
        }
      }
    };

    // Small delay to ensure panel is rendered
    const timeoutId = setTimeout(focusFirstElement, 0);

    document.addEventListener("keydown", handleKeyDown);

    return () => {
      clearTimeout(timeoutId);
      document.removeEventListener("keydown", handleKeyDown);
      // Restore focus to previously focused element
      if (previousActiveElementRef.current) {
        previousActiveElementRef.current.focus();
      }
    };
  }, [closeTaskSidebarOverlay, taskSidebarOverlayOpen]);

  const handleDesktopSidebarOpenChange = useCallback(
    (open: boolean) => {
      if (forceTaskSidebarRail) {
        setCompactSidebarOverlayOpen(open);
        return;
      }
      setChatSidebarOpen(open);
    },
    [forceTaskSidebarRail, setChatSidebarOpen],
  );

  const desktopSidebarExpanded = chatSidebarOpen && !forceTaskSidebarRail;
  const routeChatId = getRouteChatIdFromPathname(pathname);
  const showPersistentChat = persistChatRoute && isChatRoutePathname(pathname);

  return (
    <PersistentChatHostContext.Provider value={persistChatRoute}>
      <ChatLayoutListsProvider
        chatListData={chatListData}
        projectListData={projectListData}
      >
        <div className="flex min-h-0 flex-1 w-full overflow-hidden">
          {desktopWorkflow && <DesktopHistory />}
          <KeyboardShortcuts
            onToggleMobileSidebar={() => setChatSidebarOpen(!chatSidebarOpen)}
          />
          <AgentInputNotifications />
          {/* Chat Sidebar - Desktop: only mount once isMobile is resolved to avoid flash on mobile */}
          {isMobile === false && (
            <div
              data-testid="sidebar"
              data-layout={forceTaskSidebarRail ? "compact-rail" : "standard"}
              // Sidebar's gap owns the width so the chat tracks its panel throughout toggles.
              className="relative z-10 min-w-0 shrink-0 overflow-hidden bg-sidebar"
            >
              <SidebarProvider
                open={desktopSidebarExpanded}
                onOpenChange={handleDesktopSidebarOpenChange}
                persistOpenState={!forceTaskSidebarRail}
                defaultOpen={true}
              >
                <MainSidebar
                  chatListData={chatListData}
                  projectListData={projectListData}
                />
              </SidebarProvider>
            </div>
          )}

          {/* Main content slot - pages render here */}
          <div className="flex min-h-0 flex-1 min-w-0 flex-col relative">
            {/* Billing status is checked on demand in Account settings. Keep the
            global layout free of billing/Stripe status requests. */}
            {showPersistentChat && (
              <PersistentChat autoResume={Boolean(routeChatId)} />
            )}
            {pathname === "/findings" || pathname === "/schedules" ? (
              <FindingsListProvider>{children}</FindingsListProvider>
            ) : (
              children
            )}
          </div>

          {/* Overlay task sidebar for mobile and constrained desktop workspaces. */}
          {renderTaskSidebarOverlay && (
            <div
              className={`fixed inset-0 z-[55] flex bg-black/50 transition-opacity duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none ${
                taskSidebarOverlayOpen
                  ? "opacity-100 drawer-backdrop-enter"
                  : "opacity-0 pointer-events-none"
              }`}
              onClick={
                taskSidebarOverlayOpen ? closeTaskSidebarOverlay : undefined
              }
              aria-hidden={!taskSidebarOverlayOpen || undefined}
              data-testid={
                taskSidebarOverlayOpen ? "task-sidebar-overlay" : undefined
              }
            >
              <div
                ref={taskSidebarOverlayOpen ? panelRef : undefined}
                role={taskSidebarOverlayOpen ? "dialog" : undefined}
                aria-modal={taskSidebarOverlayOpen ? "true" : undefined}
                aria-label={taskSidebarOverlayOpen ? "Task sidebar" : undefined}
                data-shortcuts-scope={
                  taskSidebarOverlayOpen ? "navigation" : undefined
                }
                tabIndex={taskSidebarOverlayOpen ? -1 : undefined}
                className={`h-full bg-background shadow-lg transform transition-transform duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none ${
                  taskSidebarOverlayOpen
                    ? "translate-x-0 drawer-panel-enter"
                    : "-translate-x-full"
                } ${
                  isMobile
                    ? "w-full max-w-80"
                    : "w-[300px] max-w-[calc(100vw-2rem)]"
                }`}
                onClick={(e) => e.stopPropagation()}
              >
                <MainSidebar
                  isMobileOverlay={true}
                  onClose={closeTaskSidebarOverlay}
                  chatListData={chatListData}
                  projectListData={projectListData}
                />
              </div>
            </div>
          )}
          {/* Load settings on first use, then keep it mounted for close animations. */}
          {hasOpenedSettingsDialog && (
            <SettingsDialog
              open={settingsDialogOpen}
              onOpenChange={handleSettingsOpenChange}
              initialTab={settingsDialogTab}
            />
          )}
          <RenewalSwitchDialog />
        </div>
      </ChatLayoutListsProvider>
    </PersistentChatHostContext.Provider>
  );
}
