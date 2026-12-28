"use client";

import React, { useState } from "react";
import dynamic from "next/dynamic";
import { Button } from "@/components/ui/button";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { PanelLeft, Sparkle, SquarePen, Split, Share } from "lucide-react";
import {
  useGlobalStateCoreCompat,
  useSidebarActionsCompat,
} from "../contexts/sidebar-selectors";
import { useBillingEnabled } from "@/app/contexts/BillingAvailability";
import { redirectToPricing } from "../hooks/usePricingDialog";
import { useRouter } from "next/navigation";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { WorkspaceFilesShortcut } from "./ComputerPanelToggle";
import { navigateToAuth } from "@/app/hooks/useTauri";
import { NEW_CHAT_OPTIMISTIC_ID } from "./chat-route";
import { captureUpgradeCtaImpression } from "@/lib/analytics/client";
import { formatTaskTitle } from "@/app/utils/task-ui-copy";
import type { FileMessage } from "@/lib/workspace-preview/chat-files";

const ShareDialog = dynamic(
  () => import("./ShareDialog").then((module) => module.ShareDialog),
  { ssr: false },
);

interface ChatHeaderProps {
  hasMessages: boolean;
  hasActiveChat: boolean;
  chatTitle?: string | null;
  id?: string;
  chatData?:
    | {
        title?: string;
        branched_from_chat_id?: string;
        share_id?: string;
      }
    | null
    | undefined;
  chatSidebarOpen?: boolean;
  isExistingChat?: boolean;
  isNewlyCreatedChat?: boolean;
  isChatNotFound?: boolean;
  branchedFromChatTitle?: string;
  messages?: readonly FileMessage[];
  hasOlderMessages?: boolean;
}

const ChatHeader: React.FC<ChatHeaderProps> = ({
  hasMessages,
  hasActiveChat,
  chatTitle,
  id,
  chatData,
  chatSidebarOpen = false,
  isExistingChat = false,
  isNewlyCreatedChat = false,
  isChatNotFound = false,
  branchedFromChatTitle,
  messages,
  hasOlderMessages,
}) => {
  const { user, loading } = useAuth();
  const {
    toggleChatSidebar,
    subscription,
    isCheckingProPlan,
    initializeNewChat,
    setChatSidebarOpen,
    setOptimisticChatId,
  } = useGlobalStateCoreCompat();
  const { closeSidebar } = useSidebarActionsCompat();
  const router = useRouter();
  const isMobile = useIsMobile();
  const [shareDialogChatId, setShareDialogChatId] = useState<string | null>(
    null,
  );
  const [hasOpenedShareDialog, setHasOpenedShareDialog] = useState(false);
  const showShareDialog = Boolean(id && shareDialogChatId === id);
  const taskTitle = chatTitle ? formatTaskTitle(chatTitle) : chatTitle;

  // Show sidebar toggle for logged-in users
  const showSidebarToggle = user && !loading;

  // Check if we're currently in a chat (use isExistingChat prop for accurate state)
  const isInChat = isExistingChat;

  // Check if this is a branched chat
  const isBranchedChat = !!chatData?.branched_from_chat_id;
  const showEmptyStateHeader = !hasMessages && !hasActiveChat;
  const showActiveChatHeader = hasMessages || hasActiveChat;
  const billingEnabled = useBillingEnabled();
  const showUpgradeCta = Boolean(
    billingEnabled &&
    !loading &&
    user &&
    !isCheckingProPlan &&
    subscription === "free",
  );
  const showVisibleUpgradeCta =
    showUpgradeCta && (showEmptyStateHeader || showActiveChatHeader);
  const upgradeCtaSource = showEmptyStateHeader
    ? "empty_chat_header"
    : "active_chat_header";
  const upgradeCtaText = showEmptyStateHeader ? "Upgrade plan" : "Upgrade";

  React.useEffect(() => {
    if (!showVisibleUpgradeCta) return;

    captureUpgradeCtaImpression({
      surface: isMobile ? "chat_header_mobile" : "chat_header_desktop",
      source: upgradeCtaSource,
      from_tier: subscription,
      cta_text: upgradeCtaText,
    });
  }, [
    isMobile,
    showVisibleUpgradeCta,
    subscription,
    upgradeCtaSource,
    upgradeCtaText,
  ]);

  const handleUpgradeClick = () => {
    // Navigate to pricing page
    redirectToPricing({
      surface: isMobile ? "chat_header_mobile" : "chat_header_desktop",
      source: upgradeCtaSource,
      from_tier: subscription,
      cta_text: upgradeCtaText,
    });
  };

  const handleNewChat = () => {
    // Close computer sidebar when creating new chat without erasing the previous chat's memory
    closeSidebar({ preserveForChat: true });

    // Close chat sidebar when creating new chat on mobile screens
    if (isMobile) {
      setChatSidebarOpen(false);
    }

    setOptimisticChatId?.(NEW_CHAT_OPTIMISTIC_ID);
    // Reset chat state while current Chat is still mounted (so chatResetRef is set)
    initializeNewChat();
    router.push("/");
  };

  if (!showEmptyStateHeader && !showActiveChatHeader) {
    return null;
  }

  const canShare = Boolean(isExistingChat && id && taskTitle);
  const displayTitle = isChatNotFound
    ? ""
    : taskTitle ||
      (!isExistingChat || isNewlyCreatedChat ? "New Task" : "\u00A0");

  return (
    <>
      {hasOpenedShareDialog && id && (
        <ShareDialog
          key={id}
          open={showShareDialog}
          onOpenChange={(open) => setShareDialogChatId(open ? id : null)}
          chatId={id}
          chatTitle={taskTitle || ""}
          existingShareId={chatData?.share_id}
        />
      )}
      <header className="px-4 bg-background flex-shrink-0">
        <div className="flex flex-row items-center justify-between min-h-[50px] pt-3 pb-1 gap-1 max-md:min-h-[56px] max-md:gap-2 max-md:pt-2 sticky top-0 z-10 bg-background flex-shrink-0">
          <div className="flex items-center gap-2 max-md:gap-3 min-w-0">
            {/* Only show sidebar toggle on mobile - desktop uses collapsed sidebar logo */}
            {showSidebarToggle && !chatSidebarOpen && (
              <Button
                variant="ghost"
                size="icon"
                aria-label="Open sidebar"
                onClick={toggleChatSidebar}
                className="size-11 flex-shrink-0 rounded-full border border-border bg-muted/60 md:hidden"
              >
                <PanelLeft className="size-5" />
              </Button>
            )}
            {showActiveChatHeader && (
              <div
                className={`flex flex-row items-center gap-[6px] min-w-0 text-foreground text-lg font-medium max-md:text-[17px] max-md:font-semibold transition-opacity duration-150 motion-reduce:transition-none ${
                  displayTitle && displayTitle !== "\u00A0"
                    ? "opacity-100"
                    : "opacity-0"
                }`}
              >
                <span className="whitespace-nowrap text-ellipsis overflow-hidden flex items-center gap-2 min-w-0">
                  {!isChatNotFound && (
                    <>
                      {isBranchedChat && branchedFromChatTitle && (
                        <TooltipProvider delayDuration={300}>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Split className="size-4 rotate-90 flex-shrink-0 text-muted-foreground" />
                            </TooltipTrigger>
                            <TooltipContent>
                              <p className="text-xs">
                                Branched from:{" "}
                                <bdi>{branchedFromChatTitle}</bdi>
                              </p>
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      )}
                      {/* A flex container cannot ellipsize bare text; this span can. */}
                      <span className="min-w-0 truncate" dir="auto">
                        {displayTitle}
                      </span>
                    </>
                  )}
                </span>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            {showEmptyStateHeader && !loading && !user && (
              <>
                <Button
                  onClick={() => navigateToAuth("/login")}
                  variant="default"
                  size={isMobile ? "sm" : "default"}
                  className="min-w-[74px] rounded-[10px]"
                >
                  Sign in
                </Button>
                <Button
                  onClick={() => navigateToAuth("/signup")}
                  variant="outline"
                  size={isMobile ? "sm" : "default"}
                  className="min-w-16 rounded-[10px]"
                >
                  Sign up
                </Button>
              </>
            )}

            {showVisibleUpgradeCta && (
              <Button
                onClick={handleUpgradeClick}
                data-testid={
                  showActiveChatHeader
                    ? "active-chat-upgrade-button"
                    : "empty-chat-upgrade-button"
                }
                className="flex items-center gap-1.5 rounded-full h-[34px] px-3 text-xs sm:text-sm font-medium bg-premium-bg text-premium-text hover:bg-premium-hover border-0 transition-colors duration-200"
                size="sm"
              >
                <Sparkle className="h-3.5 w-3.5 fill-current" />
                {upgradeCtaText}
              </Button>
            )}

            {showActiveChatHeader && (
              <div className="flex items-center gap-2 flex-shrink-0 max-md:gap-0 max-md:rounded-full max-md:border max-md:border-border max-md:bg-muted/60 max-md:[&:not(:has(>:not([data-desktop-only])))]:hidden">
                {isMobile && isInChat && showSidebarToggle && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Start new task"
                    onClick={handleNewChat}
                    className="size-11 rounded-full"
                  >
                    <SquarePen className="size-5" />
                  </Button>
                )}
                {isExistingChat && id && user && (
                  <WorkspaceFilesShortcut
                    chatId={id}
                    messages={messages}
                    hasOlderMessages={hasOlderMessages}
                  />
                )}
                {/* Share button stays in the desktop layout so title loading does not shift it. */}
                <button
                  aria-label="Share"
                  aria-hidden={!canShare}
                  tabIndex={canShare ? 0 : -1}
                  data-testid="share-chat-button"
                  data-desktop-only
                  onClick={() => {
                    if (!id) return;
                    setHasOpenedShareDialog(true);
                    setShareDialogChatId(id);
                  }}
                  className={`relative flex-shrink-0 rounded-full h-[34px] px-3 py-0 text-sm font-medium transition-[opacity,background-color] duration-150 motion-reduce:transition-none hover:bg-[#ffffff1a] max-md:hidden ${
                    canShare ? "opacity-100" : "opacity-0 pointer-events-none"
                  }`}
                >
                  <div className="flex w-full items-center justify-center gap-1.5">
                    <Share className="h-4 w-4 -ms-0.5" />
                    Share
                  </div>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>
    </>
  );
};

export default ChatHeader;
