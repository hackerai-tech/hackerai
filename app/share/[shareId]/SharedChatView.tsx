"use client";

import dynamic from "next/dynamic";
import { useConvex, useConvexAuth, useMutation } from "convex/react";
import { api } from "@/convex/_generated/api";
import { SharedMessages, type SharedMessage } from "./SharedMessages";
import { Loader2, AlertCircle } from "lucide-react";
import { SharedChatProvider, useSharedChatContext } from "./SharedChatContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import Header from "@/app/components/Header";
import ChatHeader from "@/app/components/ChatHeader";
import { SettingsDialogHost } from "@/app/components/SettingsDialogHost";
import { SidebarProvider } from "@/components/ui/sidebar";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useGlobalState } from "@/app/contexts/GlobalState";
import { useComposerInput } from "@/app/contexts/ComposerState";
import { useChatShareForkObserver } from "@/app/hooks/useChatPersistenceCheck";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { upsertDraft } from "@/lib/utils/client-storage";
import { formatTaskTitle } from "@/app/utils/task-ui-copy";

// Keep heavy authenticated/interactive panels out of the initial read-only share bundle.
const ComputerSidebarBase = dynamic(
  () =>
    import("@/app/components/ComputerSidebar").then(
      (module) => module.ComputerSidebarBase,
    ),
  { ssr: false },
);

const MainSidebar = dynamic(
  () =>
    import("@/app/components/Sidebar").then((module) => {
      const LoadedSidebar = module.default;
      return function DynamicMainSidebar({
        autoFocusOnMount,
        ...props
      }: React.ComponentProps<typeof LoadedSidebar> & {
        autoFocusOnMount?: boolean;
      }) {
        const containerRef = useRef<HTMLDivElement>(null);

        useEffect(() => {
          if (!autoFocusOnMount) return;
          const container = containerRef.current;
          if (!container || container.contains(document.activeElement)) return;
          const firstFocusable = container.querySelector<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          );
          firstFocusable?.focus();
        }, [autoFocusOnMount]);

        if (!autoFocusOnMount) {
          return <LoadedSidebar {...props} />;
        }

        return (
          <div ref={containerRef} className="contents">
            <LoadedSidebar {...props} />
          </div>
        );
      };
    }),
  { ssr: false },
);

const ChatInput = dynamic(
  () => import("@/app/components/ChatInput").then((module) => module.ChatInput),
  { ssr: false },
);

const KeyboardShortcuts = dynamic(
  () =>
    import("@/app/components/KeyboardShortcuts").then(
      (module) => module.KeyboardShortcuts,
    ),
  { ssr: false },
);

const RenewalSwitchDialog = dynamic(
  () =>
    import("@/app/components/RenewalSwitchDialog").then(
      (module) => module.RenewalSwitchDialog,
    ),
  { ssr: false },
);

// Desktop wrapper component that connects ComputerSidebarBase to SharedChatContext
function SharedComputerSidebarDesktop({
  messages,
}: {
  messages: SharedMessage[];
}) {
  const { sidebarOpen, sidebarContent, closeSidebar, openSidebar } =
    useSharedChatContext();

  return (
    <div
      className={`transition-all duration-300 min-w-0 ${
        sidebarOpen ? "w-1/2 flex-shrink-0" : "w-0 overflow-hidden"
      }`}
    >
      {sidebarOpen && (
        <ComputerSidebarBase
          sidebarOpen={sidebarOpen}
          sidebarContent={sidebarContent}
          closeSidebar={closeSidebar}
          messages={messages}
          onNavigate={openSidebar}
        />
      )}
    </div>
  );
}

// Mobile wrapper component for full-screen sidebar overlay
function SharedComputerSidebarMobile({
  messages,
}: {
  messages: SharedMessage[];
}) {
  const { sidebarOpen, sidebarContent, closeSidebar, openSidebar } =
    useSharedChatContext();

  if (!sidebarOpen) return null;

  return (
    <div className="flex fixed inset-0 z-50 bg-background items-center justify-center p-4">
      <div className="w-full max-w-4xl h-full">
        <ComputerSidebarBase
          sidebarOpen={sidebarOpen}
          sidebarContent={sidebarContent}
          closeSidebar={closeSidebar}
          messages={messages}
          onNavigate={openSidebar}
        />
      </div>
    </div>
  );
}

interface SharedChatViewProps {
  shareId: string;
}

// UUID format validation regex (matches v4 and other UUID versions)
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SharedChat = {
  id: string;
  title: string;
  share_id: string;
  share_date: number;
  update_time: number;
};

type SharedSnapshot = {
  shareId: string;
  chat: SharedChat | null | undefined;
  messages: SharedMessage[] | undefined;
};

export function SharedChatView({ shareId }: SharedChatViewProps) {
  const isMobile = useIsMobile();
  const { user, loading: authLoading } = useAuth();
  const { chatSidebarOpen, setChatSidebarOpen } = useGlobalState();
  const [hasOpenedMobileSidebar, setHasOpenedMobileSidebar] =
    useState(chatSidebarOpen);
  if (chatSidebarOpen && !hasOpenedMobileSidebar) {
    setHasOpenedMobileSidebar(true);
  }
  const input = useComposerInput();
  const router = useRouter();
  const convex = useConvex();
  const forkSharedChatMutation = useMutation(api.sharedChats.forkSharedChat);
  // Diagnostics only: the fork's result and rejection are unchanged.
  const observeFork = useChatShareForkObserver(useConvexAuth());
  const [isForking, setIsForking] = useState(false);
  const [snapshot, setSnapshot] = useState<SharedSnapshot>(() => ({
    shareId,
    chat: undefined,
    messages: undefined,
  }));
  const loadGenerationRef = useRef(0);
  const sidebarOpenerRef = useRef<HTMLElement | null>(null);

  // Validate shareId format before making database query
  const isValidUUID = UUID_REGEX.test(shareId);

  useEffect(() => {
    const generation = loadGenerationRef.current + 1;
    loadGenerationRef.current = generation;

    if (!isValidUUID) {
      return;
    }

    let cancelled = false;

    const loadSharedSnapshot = async () => {
      try {
        const nextSnapshot = await convex.query(
          api.sharedChats.getSharedSnapshot,
          { shareId },
        );
        if (cancelled || loadGenerationRef.current !== generation) return;

        if (!nextSnapshot) {
          setSnapshot({ shareId, chat: null, messages: [] });
          return;
        }

        setSnapshot({
          shareId,
          chat: nextSnapshot.chat,
          messages: nextSnapshot.messages,
        });
      } catch (error) {
        console.error("Failed to load shared chat:", error);
        if (cancelled || loadGenerationRef.current !== generation) return;
        setSnapshot({ shareId, chat: null, messages: [] });
      }
    };

    void loadSharedSnapshot();

    return () => {
      cancelled = true;
    };
  }, [convex, isValidUUID, shareId]);

  const isSnapshotCurrent = snapshot.shareId === shareId;
  const chat = isSnapshotCurrent ? snapshot.chat : undefined;
  const messages = isSnapshotCurrent ? snapshot.messages : undefined;
  const taskTitle = chat?.title ? formatTaskTitle(chat.title) : chat?.title;

  // Update page title when chat loads
  useEffect(() => {
    if (taskTitle) {
      document.title = `${taskTitle} | HackerAI`;
    }

    return () => {
      document.title = "Shared Task | HackerAI";
    };
  }, [taskTitle]);

  // Upgrade buttons set #pricing, but plans open only in the chat shell.
  useEffect(() => {
    if (!user) return;
    const openPlansInChatShell = () => {
      if (window.location.hash !== "#pricing") return;
      router.replace(`/${window.location.search}#pricing`);
    };
    window.addEventListener("hashchange", openPlansInChatShell);
    return () => window.removeEventListener("hashchange", openPlansInChatShell);
  }, [router, user]);

  const handleContinueChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isForking) return;
    setIsForking(true);
    try {
      const newChatId = await observeFork(() =>
        forkSharedChatMutation({ shareId }),
      );
      // Save the user's typed input as a draft for the new chat
      // so it appears in the textarea when they land on the new chat page
      if (input.trim()) {
        upsertDraft(newChatId, input);
        // Signal the chat page to auto-send the draft message
        sessionStorage.setItem("autoSendChatId", newChatId);
      }
      router.push(`/c/${newChatId}`);
    } catch (error) {
      console.error("Failed to fork shared chat:", error);
      setIsForking(false);
    }
  };

  // Invalid UUID format - show not found immediately
  if (!isValidUUID) {
    return (
      <main className="flex items-center justify-center min-h-screen">
        <div className="flex flex-col items-center gap-4 max-w-md text-center p-6">
          <AlertCircle className="h-12 w-12 text-muted-foreground" />
          <h1 className="text-2xl font-semibold">Invalid share link</h1>
          <p className="text-sm text-muted-foreground">
            This share link appears to be malformed. Please check the URL and
            try again.
          </p>
        </div>
      </main>
    );
  }

  // Loading state
  if (chat === undefined) {
    return (
      <main className="flex items-center justify-center min-h-screen">
        <div className="flex flex-col items-center gap-4">
          <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
          <p className="text-sm text-muted-foreground">
            Loading shared task...
          </p>
        </div>
      </main>
    );
  }

  // Chat not found or not shared
  if (chat === null) {
    return (
      <main className="flex items-center justify-center min-h-screen">
        <div className="flex flex-col items-center gap-4 max-w-md text-center p-6">
          <AlertCircle className="h-12 w-12 text-muted-foreground" />
          <h1 className="text-2xl font-semibold">Task not found</h1>
          <p className="text-sm text-muted-foreground">
            This shared task doesn&apos;t exist or is no longer available. It
            may have been unshared by the owner.
          </p>
        </div>
      </main>
    );
  }

  return (
    <SharedChatProvider>
      {!authLoading && user && (
        <>
          <KeyboardShortcuts
            onToggleMobileSidebar={() => setChatSidebarOpen(!chatSidebarOpen)}
          />
          <SettingsDialogHost />
          {/* Account settings opens this for an unpaid Ultra renewal. */}
          <RenewalSwitchDialog />
        </>
      )}
      <div className="h-screen bg-background flex flex-col overflow-hidden">
        {/* Header for unlogged users */}
        {!authLoading && !user && (
          <div className="flex-shrink-0">
            <Header chatTitle={formatTaskTitle(chat.title)} />
          </div>
        )}

        <div className="flex w-full h-full overflow-hidden">
          {/* Chat Sidebar - Desktop screens for logged users */}
          {!isMobile && !authLoading && user && (
            <div className="shrink-0">
              <SidebarProvider
                open={chatSidebarOpen}
                onOpenChange={setChatSidebarOpen}
                defaultOpen={false}
              >
                <MainSidebar />
              </SidebarProvider>
            </div>
          )}

          {/* Main Content Area - matches normal chat structure */}
          <div className="flex flex-1 min-w-0 relative overflow-hidden">
            {/* Left side - Chat content */}
            <main className="flex flex-col flex-1 min-w-0 h-full">
              {/* ChatHeader for logged users - always show title */}
              {(authLoading || user) && (
                <ChatHeader
                  hasMessages={true}
                  hasActiveChat={true}
                  chatTitle={formatTaskTitle(chat.title)}
                  isExistingChat={true}
                  isChatNotFound={false}
                  chatSidebarOpen={chatSidebarOpen}
                />
              )}

              {/* Messages area - scrollable */}
              <div className="bg-background flex flex-col flex-1 relative min-h-0 overflow-hidden">
                <div className="flex-1 overflow-y-auto px-4 pb-4">
                  {/* The top gap is in here so sticky code headers reach the edge. */}
                  <div className="mx-auto w-full max-w-full sm:max-w-[768px] sm:min-w-[390px] flex flex-col space-y-4 pt-4 pb-20">
                    {messages === undefined ? (
                      <div className="flex justify-center py-8">
                        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                      </div>
                    ) : (
                      <SharedMessages
                        messages={messages}
                        shareDate={chat.share_date}
                      />
                    )}
                  </div>
                </div>

                {/* Chat input for logged-in users to continue the conversation */}
                {!authLoading && user && messages && messages.length > 0 && (
                  <ChatInput
                    onSubmit={handleContinueChat}
                    onStop={() => {}}
                    onSendNow={() => {}}
                    status={isForking ? "submitted" : "ready"}
                    hasMessages={true}
                    isNewChat={false}
                    clearDraftOnSubmit={false}
                  />
                )}
              </div>
            </main>

            {/* Desktop Computer Sidebar - fixed, independent scrolling */}
            {!isMobile && (
              <SharedComputerSidebarDesktop messages={messages || []} />
            )}
          </div>
        </div>

        {/* Mobile Computer Sidebar */}
        {isMobile && <SharedComputerSidebarMobile messages={messages || []} />}

        {/* Overlay Chat Sidebar - Mobile screens for logged users */}
        {isMobile && !authLoading && user && (
          <Sheet open={chatSidebarOpen} onOpenChange={setChatSidebarOpen}>
            <SheetContent
              side="left"
              className="w-full max-w-md gap-0 max-[28rem]:border-r-0 sm:max-w-md [&>button]:hidden"
              data-shortcuts-scope="navigation"
              aria-describedby={undefined}
              onOpenAutoFocus={() => {
                sidebarOpenerRef.current =
                  document.activeElement as HTMLElement;
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                const opener = sidebarOpenerRef.current;
                if (opener?.isConnected && opener !== document.body)
                  opener.focus();
                else
                  document
                    .querySelector<HTMLElement>(
                      'button[aria-label="Open sidebar"]',
                    )
                    ?.focus();
              }}
            >
              <SheetTitle className="sr-only">Task sidebar</SheetTitle>
              {hasOpenedMobileSidebar && (
                <MainSidebar
                  isMobileOverlay
                  autoFocusOnMount
                  onClose={() => setChatSidebarOpen(false)}
                />
              )}
            </SheetContent>
          </Sheet>
        )}
      </div>
    </SharedChatProvider>
  );
}
