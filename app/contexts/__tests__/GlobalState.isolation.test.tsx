import { useLayoutEffect } from "react";
import { act, render, screen } from "@testing-library/react";
import {
  GlobalStateProvider,
  useGlobalState,
  useGlobalStateActions,
  useOptimisticChatId,
  useSidebarContent,
} from "../GlobalState";

describe("GlobalState split context isolation", () => {
  it("isolates ChatItem-style action + optimisticChatId subscribers from sidebar/todo/file/queue churn", () => {
    const onChatItemRender = jest.fn();
    const onSidebarRender = jest.fn();
    let controls!: ReturnType<typeof useGlobalState>;

    function ControlsCapture({
      onControls,
    }: {
      onControls: (value: ReturnType<typeof useGlobalState>) => void;
    }) {
      const value = useGlobalState();
      useLayoutEffect(() => {
        onControls(value);
      });
      return null;
    }

    function ChatItemStyleSubscriber() {
      useGlobalStateActions();
      const optimisticChatId = useOptimisticChatId();
      useLayoutEffect(() => {
        onChatItemRender();
      });
      return (
        <div data-testid="optimistic-chat-id">{optimisticChatId ?? "none"}</div>
      );
    }

    function SidebarSubscriber() {
      const { sidebarOpen, sidebarContent } = useSidebarContent();
      useLayoutEffect(() => {
        onSidebarRender();
      });
      return (
        <div data-testid="sidebar-state">
          {`${sidebarOpen}:${sidebarContent && "toolCallId" in sidebarContent ? sidebarContent.toolCallId : "none"}`}
        </div>
      );
    }

    render(
      <GlobalStateProvider>
        <ControlsCapture
          onControls={(value) => {
            controls = value;
          }}
        />
        <ChatItemStyleSubscriber />
        <SidebarSubscriber />
      </GlobalStateProvider>,
    );

    const initialChatItemRenders = onChatItemRender.mock.calls.length;
    const initialSidebarRenders = onSidebarRender.mock.calls.length;

    // High-frequency streaming mutations must NOT re-render ChatItem-style subscribers.
    act(() => {
      controls.openSidebar({
        command: "nmap localhost",
        output: "chunk 1",
        isExecuting: true,
        toolCallId: "term-1",
      });
      controls.updateSidebarContent({
        command: "nmap localhost",
        output: "chunk 1\nchunk 2",
        isExecuting: true,
        toolCallId: "term-1",
      });
      controls.setTodos([
        { id: "todo-1", content: "Scan ports", status: "in_progress" },
      ]);
      controls.setUploadedFiles([
        {
          file: new File(["x"], "note.txt", { type: "text/plain" }),
          uploading: false,
          uploaded: true,
        },
      ]);
      controls.queueMessage("Follow-up");
    });

    expect(onChatItemRender).toHaveBeenCalledTimes(initialChatItemRenders);
    expect(onSidebarRender.mock.calls.length).toBeGreaterThan(
      initialSidebarRenders,
    );
    expect(screen.getByTestId("sidebar-state")).toHaveTextContent(
      "true:term-1",
    );
    // Backward-compatible useGlobalState still reflects split contexts.
    expect(controls.sidebarOpen).toBe(true);
    expect(controls.sidebarContent).toMatchObject({ toolCallId: "term-1" });

    // Updating optimisticChatId DOES update optimisticChatId subscribers.
    act(() => {
      controls.setOptimisticChatId("chat-42");
    });

    expect(onChatItemRender).toHaveBeenCalledTimes(initialChatItemRenders + 1);
    expect(screen.getByTestId("optimistic-chat-id")).toHaveTextContent(
      "chat-42",
    );
    expect(controls.optimisticChatId).toBe("chat-42");
  });
});
