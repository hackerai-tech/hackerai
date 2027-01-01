"use client";

import {
  isShortcutTargetBlocked,
  matchesShortcut,
} from "@/lib/keyboard-shortcuts";

import React, { useCallback, useState, useEffect, useRef } from "react";
import { useConvex } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Search, MessageSquare, X, Loader2, MessageCircle } from "lucide-react";
import {
  format,
  isToday,
  isYesterday,
  isThisWeek,
  isThisMonth,
} from "date-fns";
import { useGlobalStateActions } from "../contexts/GlobalState";
import { isTauriEnvironment } from "../hooks/useTauri";
import {
  recordDesktopAction,
  useDesktopWorkflow,
} from "../contexts/DesktopWorkflow";
import { getSourceMessageHref } from "@/lib/findings/source-message";
import { useSharedChatList } from "../contexts/ChatLayoutLists";
import { useOptionalChatRoutePresentation } from "../contexts/ChatRoutePresentationContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useChats } from "../hooks/useChats";
import { SlowLoadingNotice } from "./SlowLoadingNotice";
import {
  MAX_MESSAGE_SEARCH_QUERY_LENGTH,
  MIN_MESSAGE_SEARCH_QUERY_LENGTH,
  splitTextBySearchTerm,
} from "@/lib/utils/message-search";
import { formatTaskTitle } from "@/app/utils/task-ui-copy";
import { hasOpenChatComputerSidebarState } from "@/lib/utils/client-storage";

interface MessageSearchResult {
  id: string;
  chat_id: string;
  content: string;
  created_at: number;
  updated_at?: number;
  chat_title?: string;
  match_type: "message" | "title" | "both";
}

interface MessageSearchDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

type DateCategory =
  "Today" | "Yesterday" | "Previous 7 Days" | "Previous 30 Days" | "Older";

const categories: DateCategory[] = [
  "Today",
  "Yesterday",
  "Previous 7 Days",
  "Previous 30 Days",
  "Older",
];

const resolveNextCursor = (result: {
  isDone: boolean;
  continueCursor?: string | null;
}) => (result.isDone || !result.continueCursor ? null : result.continueCursor);

export const MessageSearchDialog: React.FC<MessageSearchDialogProps> = ({
  isOpen,
  onClose,
}) => {
  const { user } = useAuth();
  const { enabled } = useDesktopWorkflow();
  // The web app always has keyboard results. Desktop gets them with its workflow.
  const keyboard = enabled || !isTauriEnvironment();
  const resultsId = React.useId();
  const [activeIndex, setActiveIndex] = useState(0);
  const router = useRouter();
  const convex = useConvex();
  const {
    setChatSidebarOpen,
    closeSidebar,
    markChatNavigationStarted,
    initializeChat,
    setOptimisticChatId,
  } = useGlobalStateActions();
  const routePresentation = useOptionalChatRoutePresentation();
  const isMobile = useIsMobile();
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  // Reuse the layout's paginated chat subscription when available; only open a
  // fallback subscription when rendered standalone without ChatLayout.
  const sharedChatList = useSharedChatList();
  const shouldFetchChats = isOpen && !searchQuery.trim();
  const fallbackChatsQuery = useChats(shouldFetchChats && !sharedChatList);
  const chatsQuery = sharedChatList ?? fallbackChatsQuery;
  const chats = chatsQuery.results ?? [];
  const trimmedDebouncedQuery = debouncedQuery.trim();
  const isSearchReady =
    trimmedDebouncedQuery.length >= MIN_MESSAGE_SEARCH_QUERY_LENGTH &&
    trimmedDebouncedQuery.length <= MAX_MESSAGE_SEARCH_QUERY_LENGTH;
  const [allResults, setAllResults] = useState<MessageSearchResult[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState<
    "initial" | "pagination" | null
  >(null);
  const [continueCursor, setContinueCursor] = useState<string | null>(null);
  const loaderRef = useRef<HTMLDivElement>(null);
  const [chatsLoaderEl, setChatsLoaderEl] = useState<HTMLDivElement | null>(
    null,
  );
  const observerRef = useRef<IntersectionObserver | null>(null);
  const chatsObserverRef = useRef<IntersectionObserver | null>(null);
  const searchGenerationRef = useRef(0);
  const canSearch = isOpen && isSearchReady && Boolean(user);

  // Date categorization functions
  const getChatDateCategory = (chat: { update_time: number }): DateCategory => {
    const chatDate = new Date(chat.update_time);

    if (isToday(chatDate)) return "Today";
    if (isYesterday(chatDate)) return "Yesterday";
    if (isThisWeek(chatDate)) return "Previous 7 Days";
    if (isThisMonth(chatDate)) return "Previous 30 Days";
    return "Older";
  };

  const groups =
    !isOpen || trimmedDebouncedQuery
      ? []
      : categories.map((category) => ({
          category,
          chats: chats.filter((chat) => getChatDateCategory(chat) === category),
        }));
  // Match the visual order, including the date groups in the empty-query state.
  const recent =
    keyboard && !trimmedDebouncedQuery
      ? groups.flatMap((group) => group.chats)
      : [];
  const count =
    !keyboard || searchQuery.trim() !== trimmedDebouncedQuery || isSearching
      ? 0
      : trimmedDebouncedQuery
        ? allResults.length
        : recent.length;
  const selected = count ? Math.min(activeIndex, count - 1) : -1;
  const optionId = (index: number) => resultsId + "-option-" + index;
  const optionProps = (index: number) =>
    keyboard
      ? {
          id: optionId(index),
          role: "option",
          "aria-selected": index === selected,
          onMouseMove: () => setActiveIndex(index),
        }
      : {};

  // Debounce search query
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchQuery);
    }, 300);

    return () => clearTimeout(timer);
  }, [searchQuery]);

  // Clear the query when the dialog closes so a previous search cannot restart
  // when the always-mounted sidebar header renders again.
  useEffect(() => {
    if (isOpen) return;
    setActiveIndex(0);
    setSearchQuery("");
    setDebouncedQuery("");
  }, [isOpen]);

  // Message history search does not need realtime updates. A one-shot query
  // prevents Convex from keeping a costly full-text subscription alive while
  // messages are written in the background.
  useEffect(() => {
    const generation = searchGenerationRef.current + 1;
    searchGenerationRef.current = generation;
    let cancelled = false;

    if (!canSearch) {
      setAllResults([]);
      setIsSearching(false);
      setIsLoadingMore(false);
      setSearchError(null);
      setContinueCursor(null);
      return;
    }

    setAllResults([]);
    setIsSearching(true);
    setIsLoadingMore(false);
    setSearchError(null);
    setContinueCursor(null);

    const loadFirstPage = async () => {
      try {
        const result = await convex.query(api.messages.searchMessages, {
          searchQuery: trimmedDebouncedQuery,
          paginationOpts: { numItems: 20, cursor: null },
        });
        if (cancelled || searchGenerationRef.current !== generation) return;

        setAllResults(result.page);
        setContinueCursor(resolveNextCursor(result));
      } catch (error) {
        if (cancelled || searchGenerationRef.current !== generation) return;
        console.error("Failed to search messages:", error);
        setAllResults([]);
        setSearchError("initial");
        setContinueCursor(null);
      } finally {
        if (!cancelled && searchGenerationRef.current === generation) {
          setIsSearching(false);
        }
      }
    };

    void loadFirstPage();

    return () => {
      cancelled = true;
    };
  }, [canSearch, convex, trimmedDebouncedQuery]);

  const loadMoreSearchResults = useCallback(async () => {
    if (!canSearch || !continueCursor || isLoadingMore) return;

    const generation = searchGenerationRef.current;
    setIsLoadingMore(true);
    setSearchError(null);

    try {
      const result = await convex.query(api.messages.searchMessages, {
        searchQuery: trimmedDebouncedQuery,
        paginationOpts: { numItems: 50, cursor: continueCursor },
      });
      if (searchGenerationRef.current !== generation) return;

      setAllResults((current) => [...current, ...result.page]);
      setContinueCursor(resolveNextCursor(result));
    } catch (error) {
      if (searchGenerationRef.current !== generation) return;
      console.error("Failed to load more message search results:", error);
      setSearchError("pagination");
      setContinueCursor(null);
    } finally {
      if (searchGenerationRef.current === generation) {
        setIsLoadingMore(false);
      }
    }
  }, [canSearch, continueCursor, convex, isLoadingMore, trimmedDebouncedQuery]);

  // Set up Intersection Observer for infinite scrolling of search results
  useEffect(() => {
    // Clean up existing observer
    if (observerRef.current) {
      observerRef.current.disconnect();
    }

    // Only set up observer if we have results and can load more
    if (continueCursor && canSearch && allResults.length > 0) {
      const options = {
        root: null,
        rootMargin: "50px",
        threshold: 0.1,
      };

      observerRef.current = new IntersectionObserver((entries) => {
        const [entry] = entries;
        if (
          entry.isIntersecting &&
          continueCursor &&
          canSearch &&
          !isLoadingMore
        ) {
          void loadMoreSearchResults();
        }
      }, options);

      const currentLoader = loaderRef.current;
      if (currentLoader) {
        observerRef.current.observe(currentLoader);
      }
    }

    return () => {
      if (observerRef.current) {
        observerRef.current.disconnect();
      }
    };
  }, [
    continueCursor,
    canSearch,
    loadMoreSearchResults,
    isLoadingMore,
    allResults.length,
  ]);

  // Set up Intersection Observer for infinite scrolling of chats
  useEffect(() => {
    // Clean up existing observer
    if (chatsObserverRef.current) {
      chatsObserverRef.current.disconnect();
    }

    // Only set up observer if we have chats and can load more, and no search query
    if (
      chatsLoaderEl &&
      chatsQuery.status === "CanLoadMore" &&
      !debouncedQuery.trim() &&
      chats.length > 0
    ) {
      const options = {
        root: null,
        rootMargin: "50px",
        threshold: 0.1,
      };

      chatsObserverRef.current = new IntersectionObserver((entries) => {
        const [entry] = entries;
        if (
          entry.isIntersecting &&
          chatsQuery.status === "CanLoadMore" &&
          !debouncedQuery.trim() &&
          !chatsQuery.isLoading
        ) {
          chatsQuery.loadMore(8);
        }
      }, options);

      chatsObserverRef.current.observe(chatsLoaderEl);
    }

    return () => {
      if (chatsObserverRef.current) {
        chatsObserverRef.current.disconnect();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    chatsQuery.status,
    debouncedQuery,
    chatsQuery.loadMore,
    chatsQuery.isLoading,
    chats.length,
    chatsLoaderEl,
  ]);

  const handleChatClick = (
    chatId: string,
    chatTitle?: string,
    messageId?: string,
  ) => {
    // App Router hash-only pushes do not fire hashchange. Keep this task's
    // live state and explicitly notify the existing source-message navigator.
    if (
      enabled &&
      messageId &&
      window.location.pathname === "/c/" + encodeURIComponent(chatId)
    ) {
      window.history.pushState(
        null,
        "",
        getSourceMessageHref(chatId, messageId),
      );
      window.dispatchEvent(new Event("hashchange"));
      recordDesktopAction("search_result");
      onClose();
      return;
    }
    // Keep the split panel open when the destination chat also remembers it open.
    if (!hasOpenChatComputerSidebarState(chatId, user?.id)) {
      closeSidebar({ preserveForChat: true });
    }

    // Close chat sidebar only on mobile for better UX
    if (isMobile) {
      setChatSidebarOpen(false);
    }

    if (chatTitle) {
      routePresentation?.setChatPreview({ id: chatId, title: chatTitle });
    }
    setOptimisticChatId?.(chatId);
    if (initializeChat) {
      initializeChat(chatId);
    } else {
      markChatNavigationStarted();
    }
    const href =
      enabled && messageId
        ? getSourceMessageHref(chatId, messageId)
        : "/c/" + encodeURIComponent(chatId);
    if (enabled) recordDesktopAction("search_result");
    router.push(href);
    onClose();
  };

  const openResult = (result: MessageSearchResult) =>
    handleChatClick(
      result.chat_id,
      result.chat_title,
      result.match_type === "title" ? undefined : result.id,
    );

  const onSearchKey = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (
      selected < 0 ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    if (event.key === "Enter") {
      event.preventDefault();
      // The press that opened search must not also open the first task.
      if (event.repeat) return;
      if (trimmedDebouncedQuery) openResult(allResults[selected]);
      else handleChatClick(recent[selected].id, recent[selected].title);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next =
        (selected + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
      setActiveIndex(next);
      document
        .getElementById(optionId(next))
        ?.scrollIntoView?.({ block: "nearest" });
    }
  };

  // During text composition, Escape belongs to the input method.
  const handleEscapeKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) {
      e.preventDefault();
    }
  };

  // Handle Cmd/Ctrl + K to close dialog when open
  useEffect(() => {
    if (!isOpen) return;

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (!isShortcutTargetBlocked(e) && matchesShortcut(e, "search")) {
        e.preventDefault();
        onClose();
      }
    };

    document.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      document.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, [isOpen, onClose]);

  const highlightSearchTerm = (text: string, searchTerm: string) => {
    if (!searchTerm.trim()) return text;

    return splitTextBySearchTerm(text, searchTerm).map((segment, index) =>
      segment.isMatch ? (
        <mark
          key={index}
          className="bg-yellow-200 dark:bg-yellow-800 px-1 rounded"
        >
          {segment.text}
        </mark>
      ) : (
        segment.text
      ),
    );
  };

  const formatSearchResultDate = (timestamp: number) => {
    const date = new Date(timestamp);
    if (isToday(date)) return "Today";
    if (isYesterday(date)) return "Yesterday";
    return format(date, "MMM d");
  };

  const truncateContent = (content: string, maxLength: number = 200) => {
    if (content.length <= maxLength) return content;
    // Drop a surrogate pair that would straddle the cut instead of rendering half of it.
    const end =
      (content.codePointAt(maxLength - 1) ?? 0) > 0xffff
        ? maxLength - 1
        : maxLength;
    return content.slice(0, end) + "...";
  };

  const getMatchIcon = () => {
    // Use consistent MessageSquare icon for all match types
    return (
      <MessageSquare size={16} className="text-muted-foreground shrink-0" />
    );
  };

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent
        className="flex flex-col max-w-[680px] w-full h-[440px] p-0 gap-0"
        onEscapeKeyDown={handleEscapeKeyDown}
        showCloseButton={false}
      >
        <DialogHeader className="border-b flex-shrink-0 p-0">
          <DialogTitle className="sr-only">Search Messages</DialogTitle>
          <div className="ms-6 me-4 flex h-16 items-center justify-between">
            <div className="flex items-center gap-3 flex-1 min-w-0">
              <Search size={20} className="text-muted-foreground shrink-0" />
              <Input
                placeholder="Search messages..."
                aria-label="Search messages"
                role={keyboard ? "combobox" : undefined}
                aria-controls={keyboard ? resultsId : undefined}
                aria-expanded={keyboard ? true : undefined}
                aria-activedescendant={
                  selected >= 0 ? optionId(selected) : undefined
                }
                onKeyDown={keyboard ? onSearchKey : undefined}
                value={searchQuery}
                maxLength={MAX_MESSAGE_SEARCH_QUERY_LENGTH}
                onChange={(e) => {
                  setActiveIndex(0);
                  setSearchQuery(
                    e.target.value.slice(0, MAX_MESSAGE_SEARCH_QUERY_LENGTH),
                  );
                }}
                className="border-0 bg-transparent focus-visible:ring-0 focus-visible:ring-offset-0 text-base placeholder:text-muted-foreground"
                autoFocus
              />
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={onClose}
              aria-label="Close"
              className="h-8 w-8 p-0 hover:bg-muted/50 shrink-0"
            >
              <X size={18} />
            </Button>
          </div>
        </DialogHeader>

        <div className="flex-1 overflow-hidden">
          <div
            id={resultsId}
            role={keyboard ? "listbox" : undefined}
            aria-label={keyboard ? "Tasks" : undefined}
            className="h-full overflow-y-auto"
          >
            {!trimmedDebouncedQuery ? (
              chatsQuery.status === "LoadingFirstPage" ? (
                <div className="flex justify-center py-8">
                  <SlowLoadingNotice label="Loading tasks…" />
                </div>
              ) : chats.length === 0 ? (
                <div className="flex items-center justify-center py-12 text-muted-foreground">
                  <div className="text-center">
                    <MessageCircle
                      size={48}
                      className="mx-auto mb-4 opacity-50"
                    />
                    <p className="text-sm">No tasks yet</p>
                    <p className="text-xs mt-2">
                      Start a task to see your tasks here
                    </p>
                  </div>
                </div>
              ) : (
                <div className="py-2">
                  {groups.map(({ category, chats: categoryChats }) => {
                    if (categoryChats.length === 0) return null;

                    return (
                      <div key={category}>
                        <div className="px-6 py-2 text-xs font-semibold text-muted-foreground bg-background sticky top-0 z-10">
                          {category}
                        </div>
                        {categoryChats.map((chat) => (
                          <div
                            key={chat.id}
                            {...optionProps(recent.indexOf(chat))}
                            className="px-6 py-3 hover:bg-muted/50 aria-selected:bg-accent cursor-pointer transition-colors border-b border-border/50 last:border-b-0"
                            onClick={() => handleChatClick(chat.id, chat.title)}
                          >
                            <div className="flex items-center gap-3">
                              <MessageSquare
                                size={16}
                                className="text-muted-foreground shrink-0"
                              />
                              <span
                                dir="auto"
                                className="text-sm font-medium truncate"
                              >
                                {formatTaskTitle(chat.title)}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    );
                  })}

                  {/* Loader element for chats pagination - only show if we have chats and can load more */}
                  {chatsQuery.status === "CanLoadMore" &&
                    !debouncedQuery.trim() &&
                    chats.length > 0 &&
                    !chatsQuery.isLoading && (
                      <div
                        ref={setChatsLoaderEl}
                        className="flex justify-center py-4 text-muted-foreground"
                      >
                        <div className="text-sm">Scroll for more tasks...</div>
                      </div>
                    )}

                  {/* Show loading state when actively loading more chats */}
                  {chatsQuery.isLoading && chats.length > 0 && (
                    <div className="flex justify-center py-4">
                      <Loader2 className="animate-spin mr-2" size={16} />
                      <span className="text-sm">Loading more tasks...</span>
                    </div>
                  )}
                </div>
              )
            ) : !isSearchReady ? (
              <div className="flex items-center justify-center py-12 text-muted-foreground">
                <div className="text-center">
                  <Search size={48} className="mx-auto mb-4 opacity-50" />
                  <p className="text-sm">Keep typing</p>
                  <p className="text-xs mt-2">
                    Search starts at {MIN_MESSAGE_SEARCH_QUERY_LENGTH}{" "}
                    characters
                  </p>
                </div>
              </div>
            ) : isSearching ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="animate-spin mr-2" size={20} />
                <span className="text-sm">Searching...</span>
              </div>
            ) : searchError === "initial" ? (
              <div className="flex items-center justify-center py-12 text-muted-foreground">
                <div className="text-center">
                  <Search size={48} className="mx-auto mb-4 opacity-50" />
                  <p className="text-sm">Search failed</p>
                  <p className="text-xs mt-2">
                    Try again or use different keywords
                  </p>
                </div>
              </div>
            ) : allResults.length === 0 ? (
              <div className="flex items-center justify-center py-12 text-muted-foreground">
                <div className="text-center">
                  <Search size={48} className="mx-auto mb-4 opacity-50" />
                  <p className="text-sm">No messages found</p>
                  <p className="text-xs mt-2">
                    Try different keywords or phrases
                  </p>
                </div>
              </div>
            ) : (
              <div className="py-2">
                {allResults.map((message, index) => (
                  <div
                    key={`${message.id}-${index}`}
                    {...optionProps(index)}
                    className="px-6 py-3 hover:bg-muted/50 aria-selected:bg-accent cursor-pointer transition-colors border-b border-border/50 last:border-b-0"
                    onClick={() => openResult(message)}
                  >
                    <div className="flex items-start justify-between gap-3 mb-2">
                      <div className="flex items-center gap-3 min-w-0">
                        {getMatchIcon()}
                        <span
                          dir="auto"
                          className="text-sm font-medium truncate"
                        >
                          {highlightSearchTerm(
                            message.chat_title
                              ? formatTaskTitle(message.chat_title)
                              : "Untitled Task",
                            message.match_type === "title" ||
                              message.match_type === "both"
                              ? trimmedDebouncedQuery
                              : "",
                          )}
                        </span>
                      </div>
                      <span className="text-xs text-muted-foreground shrink-0">
                        {formatSearchResultDate(
                          message.updated_at || message.created_at,
                        )}
                      </span>
                    </div>

                    {/* Only show message content for message and both matches, not for title-only matches */}
                    {message.content &&
                      (message.match_type === "message" ||
                        message.match_type === "both") && (
                        <div className="text-sm line-clamp-3 text-foreground/80 leading-relaxed ml-7">
                          {highlightSearchTerm(
                            truncateContent(message.content),
                            trimmedDebouncedQuery,
                          )}
                        </div>
                      )}
                  </div>
                ))}

                {/* Loader element for intersection observer - only show if we have results and can load more */}
                {continueCursor &&
                  canSearch &&
                  allResults.length > 0 &&
                  !isLoadingMore && (
                    <div
                      ref={loaderRef}
                      className="flex justify-center py-4 text-muted-foreground"
                    >
                      <div className="text-sm">Scroll for more results...</div>
                    </div>
                  )}

                {/* Show loading state when actively loading more */}
                {isLoadingMore && allResults.length > 0 && (
                  <div className="flex justify-center py-4">
                    <Loader2 className="animate-spin mr-2" size={16} />
                    <span className="text-sm">Loading more...</span>
                  </div>
                )}

                {searchError === "pagination" && (
                  <div className="flex justify-center py-4 text-muted-foreground">
                    <span className="text-sm">
                      Couldn&apos;t load more results. Try searching again.
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
