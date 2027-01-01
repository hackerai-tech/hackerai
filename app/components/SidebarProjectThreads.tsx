"use client";

import { useEffect } from "react";
import type { Doc } from "@/convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import Loading from "@/components/ui/loading";
import { useProjectThreads } from "@/app/hooks/useProjects";
import { useOptionalChatRoutePresentation } from "@/app/contexts/ChatRoutePresentationContext";
import ChatItem from "./ChatItem";
import { getSidebarChatStatus } from "./sidebar-chat-status";
import { useOptionalSidebarSelectedChatId } from "./SidebarSelectedChatContext";

interface SidebarProjectThreadsProps {
  project: Doc<"projects">;
}

export function SidebarProjectThreads({ project }: SidebarProjectThreadsProps) {
  const { results, status, loadMore } = useProjectThreads(project._id);
  const selectedChatId = useOptionalSidebarSelectedChatId();
  const routePresentation = useOptionalChatRoutePresentation();
  const cachedResults =
    status === "LoadingFirstPage"
      ? routePresentation?.getProjectThreadsSnapshot<(typeof results)[number]>(
          project._id,
        )
      : undefined;

  useEffect(() => {
    if (!routePresentation || status === "LoadingFirstPage") return;
    routePresentation.setProjectThreadsSnapshot(project._id, results);
  }, [project._id, results, routePresentation, status]);

  const displayResults =
    status === "LoadingFirstPage" && cachedResults ? cachedResults : results;

  if (status === "LoadingFirstPage" && !cachedResults) {
    return (
      <div
        className="flex h-9 items-center justify-center ps-9 pe-2"
        aria-label="Loading tasks"
      >
        <Loading size={5} />
      </div>
    );
  }

  if (displayResults.length === 0) {
    return (
      <p
        className="flex h-9 items-center ps-9 pe-2 text-sm text-sidebar-foreground/35"
        data-testid={`project-${project._id}-empty`}
      >
        No tasks yet
      </p>
    );
  }

  return (
    <div data-testid={`project-${project._id}-threads`}>
      <div className="flex w-full flex-col gap-px">
        {displayResults.map((chat) => {
          const chatStatus = getSidebarChatStatus(chat);
          return (
            <ChatItem
              key={chat._id}
              id={chat.id}
              title={chat.title}
              projectId={project._id}
              indentContent
              isActive={
                selectedChatId === undefined
                  ? undefined
                  : selectedChatId === chat.id
              }
              isBranched={!!chat.branched_from_chat_id}
              branchedFromTitle={chat.branched_from_title}
              shareId={chat.share_id}
              isPinned={chat.pinned_at != null}
              isStreaming={chatStatus.isStreaming}
              isAwaitingApproval={!!chat.active_agent_approval_pending}
              needsInputReason={chatStatus.needsInputReason}
              updatedAt={chat.update_time}
              lastRunFinishedAt={chat.last_run_finished_at}
              findingCount={chat.finding_count}
            />
          );
        })}
      </div>

      {status === "LoadingMore" ? (
        <div className="flex justify-center py-2">
          <Loading size={5} />
        </div>
      ) : null}

      {status === "CanLoadMore" ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="ms-7 h-9 px-2 text-sidebar-foreground/50 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground"
          onClick={() => loadMore(10)}
        >
          Show more
        </Button>
      ) : null}
    </div>
  );
}
