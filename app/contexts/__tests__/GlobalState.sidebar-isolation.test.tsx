import { useLayoutEffect } from "react";
import { act, render, screen } from "@testing-library/react";
import {
  GlobalStateProvider,
  useGlobalStateActions,
  useGlobalStateCore,
  useIsSidebarToolActive,
  useSidebarContent,
  useSidebarVisibility,
} from "../GlobalState";
import { useToolSidebar } from "@/app/hooks/useToolSidebar";
import { useSelectedComputerConnection } from "@/app/hooks/useSelectedComputerConnection";
import { isSidebarFile, isSidebarTerminal } from "@/types/chat";

describe("GlobalState sidebar streaming isolation", () => {
  it("isolates shell and mounted tool handlers from high-frequency updateSidebarContent chunks", () => {
    const onShellRender = jest.fn();
    const onSidebarContentRender = jest.fn();
    const toolRenderCounts = Array.from({ length: 10 }, () => jest.fn());
    let actions!: ReturnType<typeof useGlobalStateActions>;

    function ActionsCapture() {
      const currentActions = useGlobalStateActions();
      useLayoutEffect(() => {
        actions = currentActions;
      });
      return null;
    }

    function ShellSubscriber() {
      const core = useGlobalStateCore();
      const { sidebarOpen, sidebarExplicitCloseCount, isGoalSidebar } =
        useSidebarVisibility();
      const { selectedComputerUnavailable } = useSelectedComputerConnection();
      useLayoutEffect(() => {
        onShellRender();
      });
      return (
        <div data-testid="shell-state">
          {`${core.chatMode}:${sidebarOpen}:${sidebarExplicitCloseCount}:${isGoalSidebar}:${selectedComputerUnavailable}`}
        </div>
      );
    }

    function ToolCard({ index }: { index: number }) {
      const toolCallId = `term-${index}`;
      const { isSidebarActive } = useToolSidebar({
        toolCallId,
        content: {
          command: `cmd-${index}`,
          output: "",
          isExecuting: true,
          toolCallId,
        },
        typeGuard: isSidebarTerminal,
      });
      useLayoutEffect(() => {
        toolRenderCounts[index]();
      });
      return (
        <div data-testid={`tool-${index}`}>
          {isSidebarActive ? "active" : "idle"}
        </div>
      );
    }

    function SidebarContentViewer() {
      const { sidebarContent } = useSidebarContent();
      useLayoutEffect(() => {
        onSidebarContentRender();
      });
      const output =
        sidebarContent && isSidebarTerminal(sidebarContent)
          ? sidebarContent.output
          : "none";
      return <div data-testid="sidebar-output">{output}</div>;
    }

    render(
      <GlobalStateProvider>
        <ActionsCapture />
        <ShellSubscriber />
        {toolRenderCounts.map((_, index) => (
          <ToolCard key={index} index={index} />
        ))}
        <SidebarContentViewer />
      </GlobalStateProvider>,
    );

    const shellBeforeOpen = onShellRender.mock.calls.length;
    const toolCountsBeforeOpen = toolRenderCounts.map(
      (fn) => fn.mock.calls.length,
    );

    // Opening term-0 updates shell visibility (false -> true) and ONLY term-0.
    act(() => {
      actions.openSidebar({
        command: "cmd-0",
        output: "chunk-0",
        isExecuting: true,
        toolCallId: "term-0",
      });
    });

    expect(onShellRender).toHaveBeenCalledTimes(shellBeforeOpen + 1);
    expect(screen.getByTestId("shell-state")).toHaveTextContent(
      ":true:0:false:false",
    );
    expect(screen.getByTestId("tool-0")).toHaveTextContent("active");
    expect(toolRenderCounts[0]).toHaveBeenCalledTimes(
      toolCountsBeforeOpen[0] + 1,
    );
    for (let i = 1; i < toolRenderCounts.length; i++) {
      expect(screen.getByTestId(`tool-${i}`)).toHaveTextContent("idle");
      expect(toolRenderCounts[i]).toHaveBeenCalledTimes(
        toolCountsBeforeOpen[i],
      );
    }

    const shellAfterOpen = onShellRender.mock.calls.length;
    const sidebarAfterOpen = onSidebarContentRender.mock.calls.length;
    const toolCountsAfterOpen = toolRenderCounts.map(
      (fn) => fn.mock.calls.length,
    );

    // 20 streaming chunks must re-render ONLY SidebarContentViewer, never shell
    // or any mounted tool handler (active or inactive).
    for (let chunk = 1; chunk <= 20; chunk++) {
      act(() => {
        actions.updateSidebarContent({
          output: `chunk-${chunk}`,
          isExecuting: chunk < 20,
        });
      });
    }

    expect(onSidebarContentRender).toHaveBeenCalledTimes(sidebarAfterOpen + 20);
    expect(screen.getByTestId("sidebar-output")).toHaveTextContent("chunk-20");
    expect(actions.getSidebarSnapshot()).toEqual({
      sidebarOpen: true,
      sidebarContent: expect.objectContaining({
        toolCallId: "term-0",
        output: "chunk-20",
        isExecuting: false,
      }),
    });
    expect(onShellRender).toHaveBeenCalledTimes(shellAfterOpen);
    for (let i = 0; i < toolRenderCounts.length; i++) {
      expect(toolRenderCounts[i]).toHaveBeenCalledTimes(toolCountsAfterOpen[i]);
    }

    // Switching active tool from term-0 to term-3 must re-render ONLY term-0
    // and term-3, leaving shell and the remaining 8 tool handlers untouched.
    act(() => {
      actions.openSidebar({
        command: "cmd-3",
        output: "running",
        isExecuting: true,
        toolCallId: "term-3",
      });
    });

    expect(onShellRender).toHaveBeenCalledTimes(shellAfterOpen);
    expect(screen.getByTestId("tool-0")).toHaveTextContent("idle");
    expect(screen.getByTestId("tool-3")).toHaveTextContent("active");
    expect(toolRenderCounts[0]).toHaveBeenCalledTimes(
      toolCountsAfterOpen[0] + 1,
    );
    expect(toolRenderCounts[3]).toHaveBeenCalledTimes(
      toolCountsAfterOpen[3] + 1,
    );
    for (let i = 0; i < toolRenderCounts.length; i++) {
      if (i === 0 || i === 3) continue;
      expect(toolRenderCounts[i]).toHaveBeenCalledTimes(toolCountsAfterOpen[i]);
    }

    // Switching to a Goal sidebar updates shell isGoalSidebar and deactivates term-3.
    act(() => {
      actions.openSidebar({ kind: "goal", chatId: "chat-1" });
    });

    expect(onShellRender).toHaveBeenCalledTimes(shellAfterOpen + 1);
    expect(screen.getByTestId("shell-state")).toHaveTextContent(
      ":true:0:true:false",
    );
    expect(screen.getByTestId("tool-3")).toHaveTextContent("idle");
    expect(toolRenderCounts[3]).toHaveBeenCalledTimes(
      toolCountsAfterOpen[3] + 2,
    );

    // Explicit close updates visibility, resets isGoalSidebar, and increments close count.
    act(() => {
      actions.closeSidebar();
    });

    expect(onShellRender).toHaveBeenCalledTimes(shellAfterOpen + 2);
    expect(screen.getByTestId("shell-state")).toHaveTextContent(
      ":false:1:false:false",
    );
    expect(actions.getSidebarSnapshot()).toEqual({
      sidebarOpen: false,
      sidebarContent: null,
    });
  });

  it("skips redundant SidebarContentContext updates when updateSidebarContent values are unchanged", () => {
    const onSidebarContentRender = jest.fn();
    let actions!: ReturnType<typeof useGlobalStateActions>;

    function ActionsCapture() {
      const currentActions = useGlobalStateActions();
      useLayoutEffect(() => {
        actions = currentActions;
      });
      return null;
    }

    function SidebarContentViewer() {
      const { sidebarContent } = useSidebarContent();
      useLayoutEffect(() => {
        onSidebarContentRender();
      });
      return (
        <div data-testid="output">
          {sidebarContent && isSidebarTerminal(sidebarContent)
            ? sidebarContent.output
            : "empty"}
        </div>
      );
    }

    render(
      <GlobalStateProvider>
        <ActionsCapture />
        <SidebarContentViewer />
      </GlobalStateProvider>,
    );

    act(() => {
      actions.openSidebar({
        command: "ls",
        output: "file.txt",
        isExecuting: false,
        toolCallId: "term-noop",
      });
    });

    const rendersAfterOpen = onSidebarContentRender.mock.calls.length;

    // Identical shallow values must not trigger a re-render.
    act(() => {
      actions.updateSidebarContent({
        command: "ls",
        output: "file.txt",
        isExecuting: false,
      });
    });

    expect(onSidebarContentRender).toHaveBeenCalledTimes(rendersAfterOpen);

    // A genuinely modified value must still trigger an update.
    act(() => {
      actions.updateSidebarContent({
        output: "file.txt\nREADME.md",
      });
    });

    expect(onSidebarContentRender).toHaveBeenCalledTimes(rendersAfterOpen + 1);
    expect(screen.getByTestId("output")).toHaveTextContent(
      "file.txt README.md",
    );
  });

  it("respects typeGuard and disabled flags in useIsSidebarToolActive", () => {
    let actions!: ReturnType<typeof useGlobalStateActions>;

    function ActionsCapture() {
      const currentActions = useGlobalStateActions();
      useLayoutEffect(() => {
        actions = currentActions;
      });
      return null;
    }

    function Probe({ disabled }: { disabled: boolean }) {
      const isTerminal = useIsSidebarToolActive(
        "shared-id",
        isSidebarTerminal,
        disabled,
      );
      const isFile = useIsSidebarToolActive("shared-id", isSidebarFile, false);
      return <div data-testid="probe">{`${isTerminal}:${isFile}`}</div>;
    }

    const { rerender } = render(
      <GlobalStateProvider>
        <ActionsCapture />
        <Probe disabled={true} />
      </GlobalStateProvider>,
    );

    act(() => {
      actions.openSidebar({
        command: "echo hi",
        output: "hi",
        isExecuting: false,
        toolCallId: "shared-id",
      });
    });

    expect(screen.getByTestId("probe")).toHaveTextContent("false:false");

    rerender(
      <GlobalStateProvider>
        <ActionsCapture />
        <Probe disabled={false} />
      </GlobalStateProvider>,
    );

    expect(screen.getByTestId("probe")).toHaveTextContent("true:false");
  });
});
