import "@testing-library/jest-dom";
import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import {
  ChatRoutePresentationProvider,
  useChatRoutePresentation,
} from "../ChatRoutePresentationContext";

const PresentationProbe = ({ chatId }: { chatId: string }) => {
  const { hasResolvedInitialPresentation, markInitialPresentationResolved } =
    useChatRoutePresentation();

  return (
    <div>
      <span data-testid="presentation-state">
        {hasResolvedInitialPresentation ? "resolved" : "loading"}
      </span>
      <span data-testid="presentation-chat-id">{chatId}</span>
      <button type="button" onClick={markInitialPresentationResolved}>
        Resolve presentation
      </button>
    </div>
  );
};

describe("ChatRoutePresentationProvider", () => {
  it("keeps the initial presentation resolved across keyed chat remounts", () => {
    const renderProbe = (chatId: string) => (
      <ChatRoutePresentationProvider>
        <PresentationProbe key={chatId} chatId={chatId} />
      </ChatRoutePresentationProvider>
    );
    const { rerender } = render(renderProbe("chat-a"));

    expect(screen.getByTestId("presentation-state")).toHaveTextContent(
      "loading",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Resolve presentation" }),
    );
    expect(screen.getByTestId("presentation-state")).toHaveTextContent(
      "resolved",
    );

    rerender(renderProbe("chat-b"));

    expect(screen.getByTestId("presentation-chat-id")).toHaveTextContent(
      "chat-b",
    );
    expect(screen.getByTestId("presentation-state")).toHaveTextContent(
      "resolved",
    );
  });

  it("merges sidebar previews with visited preferences, evicts deleted chats, and clears on user switch", () => {
    const { result } = renderHook(() => useChatRoutePresentation(), {
      wrapper: ChatRoutePresentationProvider,
    });

    result.current.resetForUser("user-1");
    result.current.setChatPreview({
      id: "chat-1",
      title: "Old title",
      chatMode: "agent",
      selectedModel: "auto",
      sandboxType: "e2b",
    });
    result.current.syncSidebarChatPreviews([
      {
        id: "chat-1",
        title: "Renamed in sidebar",
        shareId: "share-1",
      },
    ]);

    expect(result.current.getChatPreview("chat-1")).toEqual({
      id: "chat-1",
      title: "Renamed in sidebar",
      shareId: "share-1",
      chatMode: "agent",
      selectedModel: "auto",
      sandboxType: "e2b",
    });

    result.current.setChatMessagesSnapshot("chat-1", {
      messages: [
        {
          id: "m1",
          role: "user",
          parts: [{ type: "text", text: "Hello" }],
        } as any,
      ],
      hasOlderMessages: false,
    });
    result.current.setProjectThreadsSnapshot("proj-1", [{ id: "chat-1" }]);
    result.current.setProjectThreadsSnapshot("proj-2", [{ id: "chat-2" }]);
    result.current.setRegionalSubscriptionCache({
      userId: "user-1",
      assignment: null,
      fetchedAt: 1000,
    });

    result.current.evictChatCache("chat-1");
    expect(result.current.getChatPreview("chat-1")).toBeUndefined();
    expect(result.current.getChatMessagesSnapshot("chat-1")).toBeUndefined();
    expect(result.current.getProjectThreadsSnapshot("proj-1")).toBeUndefined();
    expect(result.current.getProjectThreadsSnapshot("proj-2")).toEqual([
      { id: "chat-2" },
    ]);

    result.current.resetForUser("user-2");
    expect(result.current.getProjectThreadsSnapshot("proj-2")).toBeUndefined();
    expect(
      result.current.getRegionalSubscriptionCache("user-1"),
    ).toBeUndefined();
  });
});
