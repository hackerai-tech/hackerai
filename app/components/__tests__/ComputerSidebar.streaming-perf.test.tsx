import "@testing-library/jest-dom";
import React from "react";
import { render, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "@jest/globals";
import type { SidebarContent } from "@/types/chat";

const mockExtractAllSidebarContent = jest.fn();
const mockCollectChatFiles = jest.fn();
const mockBrowserPreview =
  jest.fn<(props: { onJumpToLive?: () => void }) => void>();

jest.mock("@/lib/utils/sidebar-utils", () => {
  const actual = jest.requireActual<typeof import("@/lib/utils/sidebar-utils")>(
    "@/lib/utils/sidebar-utils",
  );
  return {
    ...actual,
    extractAllSidebarContent: (...args: unknown[]) =>
      mockExtractAllSidebarContent(...args),
  };
});
jest.mock("@/lib/workspace-preview/chat-files", () => {
  const actual = jest.requireActual<
    typeof import("@/lib/workspace-preview/chat-files")
  >("@/lib/workspace-preview/chat-files");
  return {
    ...actual,
    collectChatFiles: (...args: unknown[]) => mockCollectChatFiles(...args),
  };
});
jest.mock("next/dynamic", () => ({
  __esModule: true,
  default: (loader?: () => Promise<unknown>) => {
    const source = loader?.toString() ?? "";
    if (source.includes("AgentBrowserPreview")) {
      return require("../AgentBrowserPreview").AgentBrowserPreview;
    }
    return function MockDynamic() {
      return <div data-testid="dynamic-component" />;
    };
  },
}));
jest.mock("next/image", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("convex/react", () => ({
  useAction: () => jest.fn(),
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
  useQuery: () => undefined,
}));
jest.mock("@/app/hooks/useSubagentRealtime", () => ({
  useSubagentRealtime: () => ({
    message: null,
    state: "idle",
    retry: jest.fn(),
  }),
}));
jest.mock("@/hooks/use-workspace-layout", () => ({
  useComputerSidebarOverlay: () => false,
}));
jest.mock("../ComputerPanelToggle", () => ({
  useWorkspaceFilesEnabled: () => true,
}));
jest.mock("../AgentBrowserPreview", () => ({
  AgentBrowserPreview: (props: { onJumpToLive?: () => void }) => {
    mockBrowserPreview(props);
    return null;
  },
}));
jest.mock("../AgentGoalEditor", () => ({
  AgentGoalEditor: () => null,
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    todos: [],
    isTodoPanelExpanded: false,
    setIsTodoPanelExpanded: jest.fn(),
    sidebarOpen: true,
    sidebarContent: null,
    openSidebar: jest.fn(),
    setSidebarContent: jest.fn(),
    closeSidebar: jest.fn(),
    consumeBrowserTakeoverRequest: jest.fn(),
  }),
}));
jest.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
jest.mock("@/components/ui/code-action-buttons", () => ({
  CodeActionButtons: () => null,
}));

import { useSidebarNavigation } from "@/app/hooks/useSidebarNavigation";
import { ComputerSidebarBase } from "../ComputerSidebar";

const actualSidebarUtils = jest.requireActual<
  typeof import("@/lib/utils/sidebar-utils")
>("@/lib/utils/sidebar-utils");
const actualChatFiles = jest.requireActual<
  typeof import("@/lib/workspace-preview/chat-files")
>("@/lib/workspace-preview/chat-files");

const sampleMessages = [
  {
    id: "m1",
    role: "assistant",
    parts: [
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "term-1",
        state: "output-available",
        input: { command: "id" },
        output: { result: { output: "uid=0(root)\n", exitCode: 0 } },
      },
      {
        type: "tool-file",
        toolCallId: "file-1",
        state: "output-available",
        input: { action: "edit", path: "/work/app.ts" },
        output: { originalContent: "a\n", modifiedContent: "b\n" },
      },
    ],
  },
];

const terminalSelection: SidebarContent = {
  command: "id",
  output: "uid=0(root)\n",
  isExecuting: false,
  toolCallId: "term-1",
};

const fileSelection: SidebarContent = {
  path: "/work/app.ts",
  content: "b\n",
  action: "editing",
  toolCallId: "file-1",
  originalContent: "a\n",
  modifiedContent: "b\n",
};

describe("ComputerSidebar streaming compute guards", () => {
  beforeEach(() => {
    mockExtractAllSidebarContent
      .mockReset()
      .mockImplementation((...args: unknown[]) =>
        actualSidebarUtils.extractAllSidebarContent(
          ...(args as Parameters<
            typeof actualSidebarUtils.extractAllSidebarContent
          >),
        ),
      );
    mockCollectChatFiles
      .mockReset()
      .mockImplementation((...args: unknown[]) =>
        actualChatFiles.collectChatFiles(
          ...(args as Parameters<typeof actualChatFiles.collectChatFiles>),
        ),
      );
  });

  it("skips extractAllSidebarContent in useSidebarNavigation when disabled", () => {
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useSidebarNavigation({
          enabled,
          messages: sampleMessages as any,
          sidebarContent: terminalSelection,
        }),
      { initialProps: { enabled: false } },
    );

    expect(result.current.toolExecutions).toEqual([]);
    expect(mockExtractAllSidebarContent).not.toHaveBeenCalled();

    rerender({ enabled: true });
    expect(mockExtractAllSidebarContent).toHaveBeenCalledTimes(1);
    expect(result.current.toolExecutions).toHaveLength(2);
  });

  it("skips both extractAllSidebarContent and collectChatFiles when ComputerSidebarBase is hidden", () => {
    const { rerender } = render(
      <ComputerSidebarBase
        messages={sampleMessages as any}
        sidebarOpen={false}
        sidebarContent={terminalSelection}
        capturedFilesEnabled={true}
        onClose={jest.fn()}
        status="streaming"
      />,
    );

    rerender(
      <ComputerSidebarBase
        messages={[...sampleMessages] as any}
        sidebarOpen={false}
        sidebarContent={terminalSelection}
        capturedFilesEnabled={true}
        onClose={jest.fn()}
        status="streaming"
      />,
    );

    expect(mockExtractAllSidebarContent).not.toHaveBeenCalled();
    expect(mockCollectChatFiles).not.toHaveBeenCalled();
  });

  it("skips collectChatFiles when viewing a terminal tool and runs it only for completed file previews", () => {
    const { rerender } = render(
      <ComputerSidebarBase
        messages={sampleMessages as any}
        sidebarOpen={true}
        sidebarContent={terminalSelection}
        capturedFilesEnabled={true}
        onClose={jest.fn()}
        status="streaming"
      />,
    );

    expect(mockExtractAllSidebarContent).toHaveBeenCalledTimes(1);
    expect(mockCollectChatFiles).not.toHaveBeenCalled();

    rerender(
      <ComputerSidebarBase
        messages={sampleMessages as any}
        sidebarOpen={true}
        sidebarContent={fileSelection}
        capturedFilesEnabled={true}
        onClose={jest.fn()}
        status="streaming"
      />,
    );

    expect(mockCollectChatFiles).toHaveBeenCalledTimes(1);
  });

  it("keeps one jump-to-live callback for the browser preview that opens the newest tool", () => {
    mockBrowserPreview.mockClear();
    const onNavigate = jest.fn();
    const sidebar = (messages: unknown[]) => (
      <ComputerSidebarBase
        messages={messages as any}
        sidebarOpen={true}
        sidebarContent={terminalSelection}
        browserChatId="chat-1"
        browserAgentId="main"
        closeSidebar={jest.fn()}
        onNavigate={onNavigate}
        status="streaming"
      />
    );
    const { rerender } = render(sidebar(sampleMessages));
    const first = mockBrowserPreview.mock.lastCall?.[0].onJumpToLive;

    const newestTool = {
      type: "tool-run_terminal_cmd",
      toolCallId: "term-2",
      state: "output-available",
      input: { command: "whoami" },
      output: { result: { output: "root\n", exitCode: 0 } },
    };
    rerender(
      sidebar([
        {
          ...sampleMessages[0],
          parts: [...sampleMessages[0].parts, newestTool],
        },
      ]),
    );

    const latest = mockBrowserPreview.mock.lastCall?.[0].onJumpToLive;
    expect(latest).toBe(first);
    latest?.();
    expect(onNavigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolCallId: "term-2" }),
    );
  });
});
