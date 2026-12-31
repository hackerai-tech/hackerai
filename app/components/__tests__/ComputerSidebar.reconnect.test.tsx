import "@testing-library/jest-dom";
import React from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import type { SidebarContent, SidebarFile } from "@/types/chat";
import { createToolInputErrorContent } from "@/lib/chat/tool-error-display";
import { extractAllSidebarContent } from "@/lib/utils/sidebar-utils";
import {
  readChatComputerSidebarState,
  writeChatComputerSidebarState,
} from "@/lib/utils/client-storage";
import { FileUrlCacheProvider } from "@/app/contexts/FileUrlCacheContext";

const mockUseQuery = jest.fn<any>();
const mockOpenSidebar = jest.fn();
const mockSetSidebarContent = jest.fn();
const mockCloseSidebar = jest.fn();
const mockRetrySubagentRealtime = jest.fn();
let mockSubagentRealtime: ReturnType<
  typeof import("@/app/hooks/useSubagentRealtime").useSubagentRealtime
> = {
  message: null,
  state: "idle",
  retry: mockRetrySubagentRealtime,
};
let mockSidebarContent: SidebarContent | null = null;
let mockComputerSidebarOverlay = false;

jest.mock("@/hooks/use-workspace-layout", () => ({
  useComputerSidebarOverlay: () => mockComputerSidebarOverlay,
}));

jest.mock("next/dynamic", () => ({
  __esModule: true,
  default: (loader?: () => Promise<unknown>) => {
    const source = loader?.toString() ?? "";
    if (source.includes("AgentBrowserPreview")) {
      return require("../AgentBrowserPreview").AgentBrowserPreview;
    }
    const DynamicComponent = () => <div data-testid="dynamic-component" />;
    return DynamicComponent;
  },
}));

jest.mock("next/image", () => ({
  __esModule: true,
  default: ({
    unoptimized: _unoptimized,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { unoptimized?: boolean }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img {...props} alt={props.alt || ""} />
  ),
}));

const mockGetFileUrlAction =
  jest.fn<(args: { fileId: string }) => Promise<string | null>>();
let mockConvexAuth = { isLoading: false, isAuthenticated: true };

jest.mock("convex/react", () => ({
  useAction: (ref: unknown) =>
    ref === "getFileUrlAction" ? mockGetFileUrlAction : jest.fn(),
  useConvexAuth: () => mockConvexAuth,
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
}));

jest.mock("@/convex/_generated/api", () => ({
  api: {
    s3Actions: { getFileUrlAction: "getFileUrlAction" },
    agentGoals: { get: "getGoal" },
    browserHandoffs: { getForUser: "getForUser" },
    subagents: {
      getOwned: "getOwned",
      getMessagesOwned: "getMessagesOwned",
    },
  },
}));

jest.mock("@/app/hooks/useSubagentRealtime", () => ({
  useSubagentRealtime: () => mockSubagentRealtime,
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    sidebarOpen: mockSidebarContent !== null,
    sidebarContent: mockSidebarContent,
    closeSidebar: mockCloseSidebar,
    openSidebar: mockOpenSidebar,
    setSidebarContent: mockSetSidebarContent,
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
  CodeActionButtons: () => <div data-testid="code-action-buttons" />,
}));

jest.mock("../ComputerCodeBlock", () => ({
  ComputerCodeBlock: ({ children }: { children: React.ReactNode }) => (
    <pre data-testid="computer-code-block">{children}</pre>
  ),
}));

jest.mock("../TerminalCodeBlock", () => ({
  TerminalCodeBlock: ({
    command,
    output,
  }: {
    command: string;
    output?: string;
  }) => (
    <pre data-testid="terminal-code-block">
      {command}
      {"\n"}
      {output}
    </pre>
  ),
}));

jest.mock("../TodoPanel", () => ({
  TodoPanel: () => <div data-testid="todo-panel" />,
}));

const { ComputerSidebar, ComputerSidebarBase } =
  require("../ComputerSidebar") as typeof import("../ComputerSidebar");

const activeSidebarContent: SidebarContent = {
  command: "npm test",
  output: "",
  isExecuting: true,
  toolCallId: "tool-active",
};

const otherToolMessage = {
  id: "assistant-1",
  role: "assistant",
  parts: [
    {
      type: "tool-run_terminal_cmd",
      toolCallId: "tool-other",
      state: "output-available",
      input: { command: "pwd" },
      output: { result: { output: "/tmp\n" } },
    },
  ],
};

describe("ComputerSidebar reconnect behavior", () => {
  it("keeps a goal editor open while unrelated tool messages change", async () => {
    mockSidebarContent = { kind: "goal", chatId: "chat" };
    mockUseQuery.mockReturnValue({
      _id: "goal",
      objective: "Keep working",
      criteria: ["Keep working"],
      generation: 1,
      state: "running",
    });
    const stop = jest.fn();
    const { rerender } = render(
      <ComputerSidebar
        chatId="chat"
        messages={[]}
        status="streaming"
        stopGoalRunBeforeControl={stop}
      />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Goal objective" }), {
      target: { value: "My unsaved edit" },
    });
    rerender(
      <ComputerSidebar
        chatId="chat"
        messages={[]}
        status="ready"
        stopGoalRunBeforeControl={stop}
      />,
    );
    await act(async () => {
      jest.advanceTimersByTime(6000);
    });
    expect(screen.getByRole("textbox", { name: "Goal objective" })).toHaveValue(
      "My unsaved edit",
    );
    expect(mockCloseSidebar).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
  it.each(["deleted", "achieved"] as const)(
    "closes the viewed goal editor (outcome=%s)",
    (outcome) => {
      const workspace = {
        activeTab: "files",
        filesSource: "workspace",
        workspacePath: "reports",
      } as const;
      writeChatComputerSidebarState("chat", workspace);
      mockSidebarContent = { kind: "goal", chatId: "chat" };
      const goal = {
        _id: "goal",
        chatId: "chat",
        startedAt: 100,
        objective: "Original",
        criteria: ["Original"],
        generation: 1,
        state: "running",
      };
      mockUseQuery.mockReturnValue(goal);
      const view = () =>
        mockSidebarContent && (
          <ComputerSidebar chatId="chat" messages={[]} status="ready" />
        );
      const { rerender } = render(view());
      expect(readChatComputerSidebarState("chat")).toMatchObject({
        ...workspace,
        nestedView: { kind: "goal" },
      });
      fireEvent.change(
        screen.getByRole("textbox", { name: "Goal objective" }),
        {
          target: { value: "Unsaved edit" },
        },
      );
      mockUseQuery.mockReturnValue(undefined);
      rerender(view());
      expect(mockCloseSidebar).not.toHaveBeenCalled();
      for (const state of ["paused", "blocked"]) {
        mockUseQuery.mockReturnValue({ ...goal, state });
        rerender(view());
        expect(mockCloseSidebar).not.toHaveBeenCalled();
      }
      mockUseQuery.mockReturnValue(
        outcome === "deleted" ? null : { ...goal, state: "achieved" },
      );
      rerender(view());
      expect(mockCloseSidebar).toHaveBeenCalledTimes(1);
      expect(mockCloseSidebar).toHaveBeenCalledWith({ preserveForChat: true });
      const restored = readChatComputerSidebarState("chat");
      expect(restored).toMatchObject(workspace);
      expect(restored?.nestedView).toBeUndefined();
      mockSidebarContent = null;
      rerender(view());
      mockSidebarContent = { kind: "goal", chatId: "chat" };
      mockUseQuery.mockReturnValue({
        ...goal,
        startedAt: 200,
        objective: "New goal",
      });
      rerender(view());
      expect(
        screen.getByRole("textbox", { name: "Goal objective" }),
      ).toHaveValue("New goal");
    },
  );
  it.each(["deleted", "achieved"])(
    "keeps an older draft open when a different replacement goal is %s",
    (outcome) => {
      mockSidebarContent = { kind: "goal", chatId: "chat" };
      const goal = {
        _id: "goal",
        startedAt: 100,
        objective: "Original",
        criteria: ["Original"],
        generation: 1,
        state: "running",
      };
      mockUseQuery.mockReturnValue(goal);
      const view = () => (
        <ComputerSidebar chatId="chat" messages={[]} status="ready" />
      );
      const { rerender } = render(view());
      fireEvent.change(
        screen.getByRole("textbox", { name: "Goal objective" }),
        {
          target: { value: "Older draft" },
        },
      );
      mockUseQuery.mockReturnValue({
        ...goal,
        startedAt: 200,
        objective: "Replacement",
      });
      rerender(view());
      mockUseQuery.mockReturnValue(
        outcome === "deleted"
          ? null
          : { ...goal, startedAt: 200, state: "achieved" },
      );
      rerender(view());
      expect(mockCloseSidebar).not.toHaveBeenCalled();
      expect(
        screen.getByRole("textbox", { name: "Goal objective" }),
      ).toHaveValue("Older draft");
    },
  );
  it("does not close a terminal panel when the goal is cleared", () => {
    mockSidebarContent = { kind: "goal", chatId: "chat" };
    mockUseQuery.mockReturnValue({
      _id: "goal",
      startedAt: 100,
      objective: "Original",
      criteria: ["Original"],
      generation: 1,
      state: "running",
    });
    const view = () => (
      <ComputerSidebar chatId="chat" messages={[]} status="ready" />
    );
    const { rerender } = render(view());
    mockSidebarContent = activeSidebarContent;
    mockUseQuery.mockReturnValue(null);
    rerender(view());
    expect(mockCloseSidebar).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("textbox", { name: "Goal objective" }),
    ).not.toBeInTheDocument();
  });

  it("restores an unsaved goal draft after inspecting a terminal tool", () => {
    const goalContent: SidebarContent = { kind: "goal", chatId: "chat" };
    mockSidebarContent = goalContent;
    mockUseQuery.mockReturnValue({
      _id: "goal",
      objective: "Original",
      criteria: ["Original"],
      generation: 1,
      state: "running",
    });
    const { rerender } = render(
      <ComputerSidebar chatId="chat" messages={[]} status="streaming" />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Goal objective" }), {
      target: { value: "Keep this edit" },
    });
    mockSidebarContent = activeSidebarContent;
    rerender(
      <ComputerSidebar chatId="chat" messages={[]} status="streaming" />,
    );
    expect(
      screen.queryByRole("textbox", { name: "Goal objective" }),
    ).not.toBeInTheDocument();
    mockSidebarContent = null;
    rerender(<ComputerSidebar chatId="chat" messages={[]} status="ready" />);
    mockSidebarContent = goalContent;
    rerender(
      <ComputerSidebar chatId="chat" messages={[]} status="streaming" />,
    );
    expect(screen.getByRole("textbox", { name: "Goal objective" })).toHaveValue(
      "Keep this edit",
    );
    fireEvent.click(screen.getByRole("button", { name: "Close goal editor" }));
    mockSidebarContent = null;
    rerender(<ComputerSidebar chatId="chat" messages={[]} status="ready" />);
    mockSidebarContent = goalContent;
    rerender(<ComputerSidebar chatId="chat" messages={[]} status="ready" />);
    expect(screen.getByRole("textbox", { name: "Goal objective" })).toHaveValue(
      "Original",
    );
  });
  beforeEach(() => {
    mockComputerSidebarOverlay = false;
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockUseQuery.mockReset();
    mockUseQuery.mockReturnValue(undefined);
    mockSubagentRealtime = {
      message: null,
      state: "idle",
      retry: mockRetrySubagentRealtime,
    };
    mockSidebarContent = null;
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it("carries an explicit waiting-session takeover through the real sidebar viewer", async () => {
    const originalFetch = global.fetch;
    const actions: string[] = [];
    const onNavigate = jest.fn();
    const frame = {
      image: "data:image/png;base64,test",
      width: 800,
      height: 600,
      capturedAt: Date.now(),
      browserSessionName: "default",
    };
    mockUseQuery.mockReturnValue({ sessionId: "session-a", state: "waiting" });
    global.fetch = jest.fn(async (_url, options) => {
      const action = options?.body
        ? JSON.parse(String(options.body)).action
        : undefined;
      if (action) actions.push(action);
      return {
        ok: true,
        json: async () =>
          action === "take" ? { grant: "grant-a", frame } : { frame },
      } as Response;
    });
    try {
      const view = render(
        <ComputerSidebarBase
          sidebarOpen
          closeSidebar={mockCloseSidebar}
          browserChatId="chat"
          messages={[otherToolMessage]}
          status="ready"
          onNavigate={onNavigate}
          sidebarContent={{
            ...activeSidebarContent,
            command: "agent-browser snapshot -i",
            browserTakeoverRequest: {
              requestId: "click-1",
              sessionId: "session-a",
            },
          }}
        />,
      );
      await act(async () => {});
      expect(
        screen.getByRole("button", { name: "Exit takeover" }),
      ).toBeEnabled();
      expect(actions).toEqual(["take"]);
      expect(onNavigate).not.toHaveBeenCalled();
      view.unmount();
      expect(actions).toEqual(["take", "release"]);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("closes the Computer panel when leaving a disconnected takeover", async () => {
    const originalFetch = global.fetch;
    const actions: string[] = [];
    let disconnected = false;
    const frame = {
      image: "data:image/png;base64,test",
      width: 800,
      height: 600,
      capturedAt: Date.now(),
      browserSessionName: "default",
    };
    mockUseQuery.mockReturnValue({ sessionId: "session-a", state: "waiting" });
    global.fetch = jest.fn(async (_url, options) => {
      const action = options?.body
        ? JSON.parse(String(options.body)).action
        : undefined;
      if (action) actions.push(action);
      return {
        ok: !disconnected,
        status: disconnected ? 503 : 200,
        json: async () =>
          disconnected
            ? { state: "disconnected" }
            : action === "take"
              ? { grant: "grant-a", frame }
              : { frame },
      } as Response;
    });
    try {
      const view = render(
        <ComputerSidebarBase
          sidebarOpen
          closeSidebar={mockCloseSidebar}
          browserChatId="chat"
          sidebarContent={{
            ...activeSidebarContent,
            command: "agent-browser snapshot -i",
          }}
        />,
      );
      await act(async () => {});
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Take control of Agent browser" }),
        );
      });
      await act(async () => {
        jest.advanceTimersByTime(250);
      });
      disconnected = true;
      await act(async () => {
        jest.advanceTimersByTime(1600);
      });
      fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
      expect(
        screen.getByRole("button", { name: "Send and continue" }),
      ).toBeDisabled();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Return to chat" }));
      });
      expect(mockCloseSidebar).toHaveBeenCalledTimes(1);
      expect(actions).not.toContain("resume");
      view.unmount();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("shows command expansion only alongside a browser section", () => {
    const props = {
      sidebarOpen: true,
      closeSidebar: mockCloseSidebar,
      browserChatId: "chat",
    };
    const view = render(
      <ComputerSidebarBase {...props} sidebarContent={activeSidebarContent} />,
    );
    expect(
      screen.queryByRole("button", { name: "Expand command and output" }),
    ).not.toBeInTheDocument();
    view.rerender(
      <ComputerSidebarBase
        {...props}
        sidebarContent={{
          ...activeSidebarContent,
          command: "agent-browser snapshot -i",
        }}
      />,
    );
    expect(
      screen.getByRole("region", { name: "Agent browser preview" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Expand command and output" }),
    ).toBeVisible();
    view.rerender(
      <ComputerSidebarBase {...props} sidebarContent={activeSidebarContent} />,
    );
    expect(
      screen.queryByRole("region", { name: "Agent browser preview" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Expand command and output" }),
    ).not.toBeInTheDocument();
    mockUseQuery.mockReturnValue({ state: "waiting" });
    view.rerender(
      <ComputerSidebarBase {...props} sidebarContent={activeSidebarContent} />,
    );
    expect(
      screen.getByRole("region", { name: "Agent browser preview" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Expand command and output" }),
    ).toBeVisible();
    view.rerender(
      <ComputerSidebarBase
        {...props}
        browserChatId={undefined}
        sidebarContent={activeSidebarContent}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Expand command and output" }),
    ).not.toBeInTheDocument();
  });

  it.each([
    ["echo agent-browser open", false],
    ["agent-browser-next open", false],
    ['printf "; agent-browser open"', false],
    ["AGENT-BROWSER open https://example.org", false],
    ["agent-browser open https://example.org", true],
    ["MODE=TEST npx agent-browser@latest snapshot -i", true],
    ['printf "READY!"; agent-browser snapshot -i', true],
    // A standalone version check never starts a browser.
    ["agent-browser --version", false],
    ["env MODE=TEST npx -y agent-browser@latest -V", false],
    ["agent-browser -V; npx agent-browser --version", false],
    ["agent-browser --version # check the installed version", false],
    ["agent-browser -V; # example; agent-browser open about:blank", false],
    // Anything beyond an exact version flag stays conservative.
    ["agent-browser --version && agent-browser open about:blank", true],
    ["agent-browser --version # check\nagent-browser open about:blank", true],
    ['agent-browser --version "# literal argument"', true],
    [String.raw`agent-browser --version \#literal`, true],
    ["agent-browser --version#literal", true],
    ["agent-browser --version PRIVATE_ARG", true],
    ["agent-browser --headed -V", true],
    ["agent-browser", true],
    // Exact help forms print usage without starting a browser.
    ["agent-browser --help", false],
    ["agent-browser -h", false],
    ["agent-browser open --help", false],
    ["npx agent-browser open -h # show open usage", false],
    // Help beside real work, or in any other shape, stays conservative.
    ["agent-browser --help && agent-browser open about:blank", true],
    ["agent-browser open -h about:blank", true],
    ["agent-browser open about:blank --help", true],
    ["agent-browser open -- --help", true],
    ['agent-browser open --help "# literal argument"', true],
    ["agent-browser -h open", true],
    ["agent-browser --help --version", true],
    ["agent-browser snapshot --help", true],
    ["agent-browser OPEN --help", true],
  ])(
    "matches browser invocation rather than mentions: %s",
    (command, expected) => {
      render(
        <ComputerSidebarBase
          sidebarOpen
          closeSidebar={mockCloseSidebar}
          browserChatId="chat"
          sidebarContent={{ ...activeSidebarContent, command }}
        />,
      );
      expect(
        screen.queryByRole("region", { name: "Agent browser preview" }) !==
          null,
      ).toBe(expected);
      expect(
        screen.queryByRole("button", { name: "Expand command and output" }) !==
          null,
      ).toBe(expected);
    },
  );

  it("waits for browser activity after a version check on a registered session", async () => {
    const originalFetch = global.fetch;
    const frame = {
      image: "data:image/png;base64,test",
      width: 800,
      height: 600,
      capturedAt: Date.now(),
      browserSessionName: "default",
    };
    let browserStarted = false;
    const fetchPreview = jest.fn(async () =>
      browserStarted
        ? ({
            ok: true,
            json: async () => ({ state: "agent", frame }),
          } as Response)
        : ({
            ok: false,
            status: 503,
            json: async () => ({ state: "disconnected" }),
          } as Response),
    );
    mockUseQuery.mockReturnValue({
      sessionId: "session-a",
      state: "agent",
      runActive: true,
    });
    global.fetch = fetchPreview;

    try {
      const props = {
        sidebarOpen: true,
        closeSidebar: mockCloseSidebar,
        browserChatId: "chat",
        status: "streaming" as const,
      };
      const view = render(
        <ComputerSidebarBase
          {...props}
          sidebarContent={{
            ...activeSidebarContent,
            command: "agent-browser --version",
          }}
        />,
      );
      await act(async () => {});
      expect(fetchPreview).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("region", { name: "Agent browser preview" }),
      ).not.toBeInTheDocument();

      browserStarted = true;
      view.rerender(
        <ComputerSidebarBase
          {...props}
          sidebarContent={{
            ...activeSidebarContent,
            command:
              "agent-browser --version && agent-browser open about:blank",
          }}
        />,
      );
      await act(async () => {});
      expect(fetchPreview).toHaveBeenCalledTimes(1);
      expect(
        screen.getByAltText("Current Agent browser viewport"),
      ).toBeVisible();
      view.unmount();
    } finally {
      global.fetch = originalFetch;
    }
  });

  describe("capture text-source diagnostic", () => {
    const BRIEF = "agent-browser open the sign-in page";
    const OPEN = "agent-browser open https://example.org";
    const shellPart = (toolCallId: string, input: Record<string, unknown>) => ({
      type: "tool-shell",
      toolCallId,
      state: "output-available",
      input,
      output: { output: "" },
    });
    const messagesWith = (...parts: ReturnType<typeof shellPart>[]) => [
      { id: "assistant-browser", role: "assistant", parts },
    ];
    /** The sidebar item the real live producer selects for this tool. */
    const produced = (messages: unknown[], toolCallId: string) =>
      extractAllSidebarContent(messages as never, true).find(
        (item) => "toolCallId" in item && item.toolCallId === toolCallId,
      ) as SidebarContent;

    let originalFetch: typeof global.fetch;
    let fetchPreview: jest.Mock<(url: unknown) => Promise<Response>>;
    beforeEach(() => {
      originalFetch = global.fetch;
      fetchPreview = jest.fn(
        async (_url: unknown) =>
          ({
            ok: false,
            status: 503,
            json: async () => ({ state: "disconnected" }),
          }) as Response,
      );
      global.fetch = fetchPreview as unknown as typeof global.fetch;
    });
    afterEach(() => {
      global.fetch = originalFetch;
    });
    const sentQuery = (call: number) =>
      new URL(String(fetchPreview.mock.calls[call][0]), "https://app.example")
        .searchParams;
    const renderSelected = (
      messages: unknown[],
      toolCallId: string,
      state = "agent",
    ) => {
      mockUseQuery.mockReturnValue({
        sessionId: "session-a",
        state,
        runActive: true,
      });
      const props = {
        sidebarOpen: true,
        closeSidebar: mockCloseSidebar,
        browserChatId: "chat",
        status: "streaming" as const,
        sidebarContent: produced(messages, toolCallId),
      };
      const view = render(
        <ComputerSidebarBase {...props} messages={messages} />,
      );
      return {
        view,
        rerender: (next: unknown[]) =>
          view.rerender(<ComputerSidebarBase {...props} messages={next} />),
      };
    };

    it.each([
      [
        "brief-only exec",
        { action: "exec", brief: BRIEF },
        "1.brief.1",
        null,
        null,
      ],
      [
        "real open",
        { action: "exec", command: OPEN, brief: "Open the site" },
        "1.command.1",
        "1.open_only",
        null,
      ],
      [
        "version-then-open",
        {
          action: "exec",
          command: "agent-browser --version && agent-browser open about:blank",
        },
        "1.command.1",
        "1.info_with_open",
        null,
      ],
      [
        "bare invocation",
        { action: "exec", command: "agent-browser" },
        "1.command.1",
        "1.other_only",
        "1.bare",
      ],
    ])(
      "sends the %s selection's producer tag beside the unchanged mask",
      async (_name, input, expected, intent, otherKind) => {
        const messages = messagesWith(shellPart("browser-tool", input));
        const { view } = renderSelected(messages, "browser-tool");
        await act(async () => {});
        expect(
          screen.getByRole("region", { name: "Agent browser preview" }),
        ).toBeVisible();
        expect(fetchPreview).toHaveBeenCalledTimes(1);
        expect(sentQuery(0).get("preview_activation")).toBe("1");
        expect(sentQuery(0).get("preview_text_source")).toBe(expected);
        expect(sentQuery(0).getAll("preview_terminal_intent")).toEqual(
          intent === null ? [] : [intent],
        );
        expect(sentQuery(0).get("preview_terminal_other_kind")).toBe(otherKind);
        // Only the closed tag travels: no text or tool identifiers.
        expect(
          decodeURIComponent(String(fetchPreview.mock.calls[0][0])),
        ).not.toMatch(/sign-in|example\.org|Open the site|browser-tool/);
        view.unmount();
      },
    );

    it("reads a historical selection at the next dispatch without restarting the poll", async () => {
      const brief = shellPart("browser-tool", { action: "exec", brief: BRIEF });
      const { view, rerender } = renderSelected(
        messagesWith(brief),
        "browser-tool",
      );
      await act(async () => {});
      expect(fetchPreview).toHaveBeenCalledTimes(1);
      expect(sentQuery(0).get("preview_text_source")).toBe("1.brief.1");

      // A later tool leaves this selection behind the live edge.
      rerender(
        messagesWith(
          brief,
          shellPart("later-tool", { action: "exec", command: "pwd" }),
        ),
      );
      await act(async () => {});
      expect(fetchPreview).toHaveBeenCalledTimes(1);
      await act(async () => {
        jest.advanceTimersByTime(999);
      });
      expect(fetchPreview).toHaveBeenCalledTimes(1);
      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      expect(fetchPreview).toHaveBeenCalledTimes(2);
      expect(sentQuery(1).get("preview_activation")).toBe("1");
      expect(sentQuery(1).get("preview_text_source")).toBe("1.brief.0");
      // A brief is not the command whose phase the selection displays.
      expect(sentQuery(1).has("preview_terminal_phase")).toBe(false);
      view.unmount();
    });

    it("drops the intent once a live command selection becomes history, without restarting the poll", async () => {
      const open = shellPart("browser-tool", {
        action: "exec",
        command: "agent-browser --headed open https://example.org",
      });
      const { view, rerender } = renderSelected(
        messagesWith(open),
        "browser-tool",
      );
      await act(async () => {});
      expect(fetchPreview).toHaveBeenCalledTimes(1);
      expect(sentQuery(0).get("preview_text_source")).toBe("1.command.1");
      expect(sentQuery(0).get("preview_terminal_intent")).toBe("1.option_only");

      rerender(
        messagesWith(
          open,
          shellPart("later-tool", { action: "exec", command: "pwd" }),
        ),
      );
      await act(async () => {});
      expect(fetchPreview).toHaveBeenCalledTimes(1);
      // The failure backoff timing is unchanged by the selection change.
      await act(async () => {
        jest.advanceTimersByTime(999);
      });
      expect(fetchPreview).toHaveBeenCalledTimes(1);
      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      expect(fetchPreview).toHaveBeenCalledTimes(2);
      expect(sentQuery(1).get("preview_activation")).toBe("1");
      expect(sentQuery(1).get("preview_text_source")).toBe("1.command.0");
      expect(sentQuery(1).has("preview_terminal_intent")).toBe(false);
      // The historical command keeps its own display phase.
      expect(sentQuery(1).getAll("preview_terminal_phase")).toEqual([
        "1.completed",
      ]);
      view.unmount();
    });

    it.each([
      ["approval-requested", "1.awaiting_approval"],
      ["input-available", "1.executing"],
    ])(
      "reports a %s selection's display phase, then its settled phase without restarting the poll",
      async (state, initialPhase) => {
        const command = { action: "exec", command: OPEN };
        const pending = { ...shellPart("browser-tool", command), state };
        const { view, rerender } = renderSelected(
          messagesWith(pending),
          "browser-tool",
        );
        await act(async () => {});
        expect(fetchPreview).toHaveBeenCalledTimes(1);
        expect(sentQuery(0).has("fresh")).toBe(false);
        expect(sentQuery(0).get("preview_text_source")).toBe("1.command.1");
        expect(sentQuery(0).getAll("preview_terminal_phase")).toEqual([
          initialPhase,
        ]);

        // The same selected tool settles; only the next dispatch reads it.
        rerender(messagesWith(shellPart("browser-tool", command)));
        await act(async () => {});
        expect(fetchPreview).toHaveBeenCalledTimes(1);
        await act(async () => {
          jest.advanceTimersByTime(999);
        });
        expect(fetchPreview).toHaveBeenCalledTimes(1);
        await act(async () => {
          jest.advanceTimersByTime(1);
        });
        expect(fetchPreview).toHaveBeenCalledTimes(2);
        expect(sentQuery(1).getAll("preview_terminal_phase")).toEqual([
          "1.completed",
        ]);
        // Every other parameter, including the mask and intent, is unchanged.
        const withoutPhase = (call: number) =>
          [...sentQuery(call).entries()].filter(
            ([name]) => name !== "preview_terminal_phase",
          );
        expect(withoutPhase(1)).toEqual(withoutPhase(0));
        expect(String(fetchPreview.mock.calls[1][0])).not.toMatch(
          /example\.org|browser-tool/,
        );
        view.unmount();
      },
    );

    it.each(["agent-browser --version", "agent-browser open --help"])(
      "keeps standalone informational %s hidden and untagged",
      async (command) => {
        const messages = messagesWith(
          shellPart("version-tool", { action: "exec", command }),
        );
        const { view } = renderSelected(messages, "version-tool");
        await act(async () => {});
        expect(fetchPreview).not.toHaveBeenCalled();
        expect(
          screen.queryByRole("region", { name: "Agent browser preview" }),
        ).not.toBeInTheDocument();
        view.unmount();

        // A handoff state still shows it, but without the browserRequested bit.
        const waiting = renderSelected(messages, "version-tool", "waiting");
        await act(async () => {});
        expect(fetchPreview).toHaveBeenCalledTimes(1);
        expect(sentQuery(0).get("preview_activation")).toBe("8");
        expect(sentQuery(0).has("preview_text_source")).toBe(false);
        expect(sentQuery(0).has("preview_terminal_intent")).toBe(false);
        waiting.view.unmount();
      },
    );

    it("reports unavailable for a selection its producer did not tag", async () => {
      mockUseQuery.mockReturnValue({
        sessionId: "session-a",
        state: "agent",
        runActive: true,
      });
      const view = render(
        <ComputerSidebarBase
          sidebarOpen
          closeSidebar={mockCloseSidebar}
          browserChatId="chat"
          status="ready"
          messages={[otherToolMessage]}
          sidebarContent={{
            ...activeSidebarContent,
            command: OPEN,
            toolCallId: "persisted-browser",
          }}
        />,
      );
      await act(async () => {});
      expect(fetchPreview).toHaveBeenCalledTimes(1);
      expect(sentQuery(0).get("preview_text_source")).toBe("1.unavailable.1");
      expect(sentQuery(0).has("preview_terminal_intent")).toBe(false);
      view.unmount();
    });
  });

  it("pins the expanded command while later tools arrive", () => {
    const onNavigate = jest.fn();
    const messages = [
      {
        id: "assistant-active",
        role: "assistant",
        parts: [
          {
            type: "tool-run_terminal_cmd",
            toolCallId: "tool-active",
            state: "output-available",
            input: { command: "agent-browser snapshot -i" },
            output: { result: { output: "initial output" } },
          },
        ],
      },
    ];
    const view = render(
      <ComputerSidebarBase
        sidebarOpen
        sidebarContent={{
          ...activeSidebarContent,
          command: "agent-browser snapshot -i",
        }}
        browserChatId="chat"
        closeSidebar={mockCloseSidebar}
        messages={messages}
        onNavigate={onNavigate}
        status="streaming"
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Expand command and output" }),
    );
    view.rerender(
      <ComputerSidebarBase
        sidebarOpen
        sidebarContent={{
          ...activeSidebarContent,
          command: "agent-browser snapshot -i",
        }}
        browserChatId="chat"
        closeSidebar={mockCloseSidebar}
        messages={[...messages, otherToolMessage]}
        onNavigate={onNavigate}
        status="streaming"
      />,
    );
    expect(onNavigate).not.toHaveBeenCalled();
    expect(
      within(screen.getByRole("dialog")).getByTestId("terminal-code-block"),
    ).toHaveTextContent("agent-browser snapshot -i");
    fireEvent.click(
      screen.getByRole("button", { name: "Close expanded command" }),
    );
    expect(mockCloseSidebar).not.toHaveBeenCalled();
  });

  it("expands and restores without closing or remounting the terminal", () => {
    render(
      <ComputerSidebarBase
        sidebarOpen
        sidebarContent={activeSidebarContent}
        closeSidebar={mockCloseSidebar}
        status="streaming"
      />,
    );
    const terminal = screen.getByTestId("terminal-code-block");

    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "true");
    expect(screen.getByTestId("terminal-code-block")).toBe(terminal);

    fireEvent.click(screen.getByRole("button", { name: "Exit full screen" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("terminal-code-block")).toBe(terminal);
    expect(mockCloseSidebar).not.toHaveBeenCalled();
  });

  it("moves focus inside on pointer expansion and restores it on exit", () => {
    render(
      <>
        <button type="button">Chat control</button>
        <ComputerSidebarBase
          sidebarOpen
          sidebarContent={activeSidebarContent}
          closeSidebar={mockCloseSidebar}
          status="streaming"
        />
      </>,
    );
    const previousFocus = screen.getByRole("button", { name: "Chat control" });
    previousFocus.focus();

    // fireEvent.click does not focus the clicked button, matching browsers
    // where pointer activation leaves focus outside the sidebar.
    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(
      screen.getByRole("button", { name: "Exit full screen" }),
    ).toHaveFocus();

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(previousFocus).toHaveFocus();
  });

  it("restores with Escape and closes with the separate minimize button", () => {
    render(
      <ComputerSidebarBase
        sidebarOpen
        sidebarContent={activeSidebarContent}
        closeSidebar={mockCloseSidebar}
        status="streaming"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockCloseSidebar).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    fireEvent.click(screen.getByRole("button", { name: "Minimize sidebar" }));
    expect(mockCloseSidebar).toHaveBeenCalledTimes(1);
  });

  it("keeps only the existing minimize control on small screens", () => {
    mockComputerSidebarOverlay = true;
    render(
      <ComputerSidebarBase
        sidebarOpen
        sidebarContent={activeSidebarContent}
        closeSidebar={mockCloseSidebar}
        status="streaming"
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Expand sidebar" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Minimize sidebar" }));
    expect(mockCloseSidebar).toHaveBeenCalledTimes(1);
  });

  it("does not close or jump while streaming replay temporarily misses active content", () => {
    const closeSidebar = jest.fn();
    const onNavigate = jest.fn();

    render(
      <ComputerSidebarBase
        sidebarOpen
        sidebarContent={activeSidebarContent}
        closeSidebar={closeSidebar}
        messages={[otherToolMessage]}
        onNavigate={onNavigate}
        status="streaming"
      />,
    );

    expect(screen.getByTestId("terminal-code-block")).toHaveTextContent(
      "npm test",
    );

    act(() => {
      jest.advanceTimersByTime(6_000);
    });

    expect(closeSidebar).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it.each([{ messages: [] }, { messages: [otherToolMessage] }])(
    "retains a persisted browser selection while live tools are missing (%#)",
    ({ messages }) => {
      const closeSidebar = jest.fn();
      const onNavigate = jest.fn();
      render(
        <ComputerSidebarBase
          sidebarOpen
          sidebarContent={{
            command: "agent-browser snapshot -i",
            output: "",
            isExecuting: false,
            toolCallId: "persisted-browser",
            browserTakeoverRequest: {
              requestId: "request",
              sessionId: "session",
            },
          }}
          closeSidebar={closeSidebar}
          messages={messages}
          onNavigate={onNavigate}
          status="ready"
        />,
      );
      act(() => jest.advanceTimersByTime(6_000));
      expect(closeSidebar).not.toHaveBeenCalled();
      expect(onNavigate).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("button", { name: "Jump to live" }),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("terminal-code-block")).toHaveTextContent(
        "agent-browser snapshot -i",
      );
    },
  );

  it("allows explicit navigation to the newest tool while a browser selection is missing", () => {
    const onNavigate = jest.fn();
    const props = {
      sidebarOpen: true,
      sidebarContent: {
        command: "agent-browser snapshot -i",
        output: "",
        isExecuting: false,
        toolCallId: "saved-browser",
      },
      closeSidebar: jest.fn(),
      onNavigate,
      status: "ready" as const,
    };
    const { rerender } = render(
      <ComputerSidebarBase {...props} messages={[otherToolMessage]} />,
    );
    const first = otherToolMessage.parts[0];
    rerender(
      <ComputerSidebarBase
        {...props}
        messages={[
          {
            ...otherToolMessage,
            parts: [
              first,
              {
                ...first,
                toolCallId: "newest-tool",
                input: { command: "date" },
              },
            ],
          },
        ]}
      />,
    );
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", {
        name: /Next tool execution|Latest available tool execution/,
      }),
    );
    expect(onNavigate).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "newest-tool" }),
    );
  });

  it("waits before navigating away from genuinely missing content", () => {
    const closeSidebar = jest.fn();
    const onNavigate = jest.fn();

    render(
      <ComputerSidebarBase
        sidebarOpen
        sidebarContent={activeSidebarContent}
        closeSidebar={closeSidebar}
        messages={[otherToolMessage]}
        onNavigate={onNavigate}
        status="ready"
      />,
    );

    act(() => {
      jest.advanceTimersByTime(4_999);
    });

    expect(closeSidebar).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(1);
    });

    expect(closeSidebar).not.toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "tool-other" }),
    );
  });

  it("does not mistake a removed file for an older read of the same path", () => {
    const onNavigate = jest.fn();
    render(
      <ComputerSidebarBase
        sidebarOpen
        sidebarContent={{
          path: "/tmp/result.txt",
          action: "reading",
          content: "discarded output",
          toolCallId: "removed-read",
        }}
        closeSidebar={jest.fn()}
        messages={[
          {
            role: "assistant",
            parts: [
              {
                type: "tool-file",
                toolCallId: "surviving-read",
                state: "output-available",
                input: { action: "read", path: "/tmp/result.txt" },
                output: { originalContent: "previous output" },
              },
            ],
          },
        ]}
        onNavigate={onNavigate}
        status="ready"
      />,
    );

    act(() => {
      jest.advanceTimersByTime(5_000);
    });

    expect(onNavigate).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "surviving-read" }),
    );
  });

  it("returns to the subagent and navigates the supplied child-tool timeline", () => {
    const closeSidebar = jest.fn();
    const onNavigate = jest.fn();
    const onBack = jest.fn();
    const childToolMessages = [
      {
        id: "subagent-assistant",
        role: "assistant",
        parts: [
          {
            type: "tool-run_terminal_cmd",
            toolCallId: "child-tool-1",
            state: "output-available",
            input: { command: "pwd" },
            output: { result: { output: "/tmp\n" } },
          },
          {
            type: "tool-run_terminal_cmd",
            toolCallId: "child-tool-2",
            state: "output-available",
            input: { command: "npm test" },
            output: { result: { output: "passed\n" } },
          },
        ],
      },
    ];

    render(
      <ComputerSidebarBase
        sidebarOpen
        sidebarContent={{
          command: "npm test",
          output: "passed\n",
          isExecuting: false,
          toolCallId: "child-tool-2",
        }}
        closeSidebar={closeSidebar}
        messages={childToolMessages}
        onNavigate={onNavigate}
        status="ready"
        backNavigation={{ label: "Back to subagent", onBack }}
      />,
    );

    expect(
      screen.getByRole("slider", { name: "Tool execution 2 of 2" }),
    ).toHaveAttribute("aria-valuenow", "1");

    fireEvent.click(
      screen.getByRole("button", { name: "Previous tool execution" }),
    );
    expect(onNavigate).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "child-tool-1" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Back to subagent" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("uses the owned subagent transcript for wrapper navigation", () => {
    const origin = {
      kind: "subagent" as const,
      subagentId: "sa_child",
      returnContent: {
        kind: "subagents" as const,
        parentMessageId: "parent-message",
        toolCallId: "delegate-tool",
        selectedSubagentId: "sa_child",
      },
    };
    mockSidebarContent = {
      command: "npm test",
      output: "passed\n",
      isExecuting: false,
      toolCallId: "child-tool-2",
      origin,
    };
    mockUseQuery.mockImplementation((query) => {
      if (query === "getOwned") {
        return {
          subagent_id: "sa_child",
          status: "completed",
          trigger_run_id: "run-child",
        };
      }
      return [
        {
          message_id: "child-message",
          sequence: 1,
          role: "assistant",
          parts: [
            {
              type: "tool-run_terminal_cmd",
              toolCallId: "child-tool-1",
              state: "output-available",
              input: { command: "pwd" },
              output: { result: { output: "/tmp\n" } },
            },
            {
              type: "tool-run_terminal_cmd",
              toolCallId: "child-tool-2",
              state: "output-available",
              input: { command: "npm test" },
              output: { result: { output: "passed\n" } },
            },
          ],
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      ];
    });

    render(<ComputerSidebar messages={[otherToolMessage]} status="ready" />);

    expect(
      screen.getByRole("slider", { name: "Tool execution 2 of 2" }),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Previous tool execution" }),
    );
    expect(mockOpenSidebar).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: "child-tool-1",
        origin,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Back to subagent" }));
    expect(mockOpenSidebar).toHaveBeenCalledWith(origin.returnContent);
  });

  it("offers reconnect when an active child stream fails before persistence", () => {
    const origin = {
      kind: "subagent" as const,
      subagentId: "sa_child",
      returnContent: {
        kind: "subagents" as const,
        parentMessageId: "parent-message",
        toolCallId: "delegate-tool",
        selectedSubagentId: "sa_child",
      },
    };
    mockSidebarContent = {
      command: "npm test",
      output: "",
      isExecuting: true,
      toolCallId: "child-tool-1",
      origin,
    };
    mockUseQuery.mockImplementation((query) =>
      query === "getOwned"
        ? {
            subagent_id: "sa_child",
            status: "running",
            trigger_run_id: "run-child",
          }
        : [],
    );
    mockSubagentRealtime = {
      message: null,
      state: "error",
      retry: mockRetrySubagentRealtime,
    };

    render(<ComputerSidebar messages={[]} status="streaming" />);

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Live updates disconnected.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(mockRetrySubagentRealtime).toHaveBeenCalledTimes(1);
  });

  it("pins a historical subagent command through replay until Jump to live", () => {
    const origin = {
      kind: "subagent" as const,
      subagentId: "sa_child",
      returnContent: {
        kind: "subagents" as const,
        parentMessageId: "parent-message",
        toolCallId: "delegate-tool",
        selectedSubagentId: "sa_child",
      },
    };
    mockSidebarContent = {
      command: "echo command-2",
      output: "selected output",
      isExecuting: false,
      toolCallId: "child-tool-2",
      origin,
    };
    mockUseQuery.mockImplementation((query) =>
      query === "getOwned"
        ? { status: "running", trigger_run_id: "run-child" }
        : [],
    );
    mockOpenSidebar.mockImplementation((content) => {
      mockSidebarContent = content as SidebarContent;
    });
    const { rerender } = render(<ComputerSidebar />);
    const replay = (count: number, selectedOutput = "updated output") => {
      mockSubagentRealtime = {
        ...mockSubagentRealtime,
        state: "live",
        message: {
          id: "child-message",
          role: "assistant",
          parts: Array.from({ length: count }, (_, index) => ({
            type: "tool-shell" as const,
            toolCallId: `child-tool-${index + 1}`,
            state: "output-available" as const,
            input: { action: "exec", command: `echo command-${index + 1}` },
            output: { output: index === 1 ? selectedOutput : "other output" },
          })),
        },
      };
      rerender(<ComputerSidebar />);
    };

    // A fresh subscription first replays commands older than the selected one.
    replay(1);
    expect(mockOpenSidebar).not.toHaveBeenCalled();
    expect(screen.getByTestId("terminal-code-block")).toHaveTextContent(
      "command-2",
    );
    replay(2);
    replay(3);
    replay(3, "new selected output");
    expect(mockOpenSidebar).not.toHaveBeenCalled();
    expect(screen.getByTestId("terminal-code-block")).toHaveTextContent(
      "command-2",
    );
    expect(screen.getByTestId("terminal-code-block")).toHaveTextContent(
      "new selected output",
    );

    fireEvent.click(screen.getByRole("button", { name: "Jump to live" }));
    rerender(<ComputerSidebar />);
    expect(screen.getByTestId("terminal-code-block")).toHaveTextContent(
      "command-3",
    );
    replay(4);
    rerender(<ComputerSidebar />);
    expect(screen.getByTestId("terminal-code-block")).toHaveTextContent(
      "command-4",
    );

    // Browsing back pins history, while returning to the latest command resumes
    // the same live-follow behavior as the normal Agent timeline.
    fireEvent.click(
      screen.getByRole("button", { name: "Previous tool execution" }),
    );
    rerender(<ComputerSidebar />);
    fireEvent.click(
      screen.getByRole("button", { name: "Next tool execution" }),
    );
    rerender(<ComputerSidebar />);
    mockOpenSidebar.mockClear();
    replay(5);
    expect(mockOpenSidebar).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "child-tool-5" }),
    );
    rerender(<ComputerSidebar />);
    expect(screen.getByTestId("terminal-code-block")).toHaveTextContent(
      "command-5",
    );
  });

  it("follows the next subagent command when the latest selected command is complete", () => {
    const origin = {
      kind: "subagent" as const,
      subagentId: "sa_child",
      liveToolCallId: "child-tool-2",
      returnContent: {
        kind: "subagents" as const,
        parentMessageId: "parent-message",
        toolCallId: "delegate-tool",
        selectedSubagentId: "sa_child",
      },
    };
    mockSidebarContent = {
      command: "echo command-2",
      output: "selected output",
      isExecuting: false,
      toolCallId: "child-tool-2",
      origin,
    };
    mockUseQuery.mockImplementation((query) =>
      query === "getOwned"
        ? { status: "running", trigger_run_id: "run-child" }
        : [],
    );
    mockOpenSidebar.mockImplementation((content) => {
      mockSidebarContent = content as SidebarContent;
    });
    const { rerender } = render(<ComputerSidebar />);
    const replay = (count: number) => {
      mockSubagentRealtime = {
        ...mockSubagentRealtime,
        state: "live",
        message: {
          id: "child-message",
          role: "assistant",
          parts: Array.from({ length: count }, (_, index) => ({
            type: "tool-shell" as const,
            toolCallId: `child-tool-${index + 1}`,
            state: "output-available" as const,
            input: { action: "exec", command: `echo command-${index + 1}` },
            output: { output: "output" },
          })),
        },
      };
      rerender(<ComputerSidebar />);
    };

    // Replaying the prefix must not select an older command. Once a command
    // arrives after the selected live edge, the sidebar follows it.
    replay(1);
    replay(2);
    expect(mockOpenSidebar).not.toHaveBeenCalled();
    replay(3);
    expect(mockOpenSidebar).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "child-tool-3" }),
    );
  });

  it("hands live following back to the parent after the subagent finishes", () => {
    const origin = {
      kind: "subagent" as const,
      subagentId: "sa_child",
      liveToolCallId: "child-tool-1",
      returnContent: {
        kind: "subagents" as const,
        parentMessageId: "parent-message",
        toolCallId: "delegate-tool",
        selectedSubagentId: "sa_child",
      },
    };
    mockSidebarContent = {
      command: "npm test",
      output: "passed",
      isExecuting: false,
      toolCallId: "child-tool-1",
      origin,
    };
    let childStatus = "running";
    mockUseQuery.mockImplementation((query) =>
      query === "getOwned"
        ? { status: childStatus, trigger_run_id: "run-child" }
        : [],
    );
    const delegatePart = {
      type: "tool-delegate_task",
      toolCallId: "delegate-tool",
      state: "output-available",
      input: { task: "test the change" },
      output: { agent_id: "sa_child" },
    };
    const parentMessage = {
      id: "parent-message",
      role: "assistant",
      parts: [delegatePart],
    };
    const { rerender } = render(
      <ComputerSidebar messages={[parentMessage]} status="streaming" />,
    );

    childStatus = "completed";
    rerender(<ComputerSidebar messages={[parentMessage]} status="streaming" />);
    expect(mockSetSidebarContent).not.toHaveBeenCalled();

    rerender(
      <ComputerSidebar
        messages={[
          {
            ...parentMessage,
            parts: [
              delegatePart,
              {
                type: "tool-run_terminal_cmd",
                toolCallId: "parent-tool-2",
                state: "input-available",
                input: { command: "git status" },
              },
            ],
          },
        ]}
        status="streaming"
      />,
    );

    expect(mockSetSidebarContent).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: "parent-tool-2",
        command: "git status",
      }),
    );
    expect(mockSetSidebarContent.mock.calls.at(-1)?.[0]).not.toHaveProperty(
      "origin",
    );
  });

  it("keeps a historical subagent command pinned after completion", () => {
    const origin = {
      kind: "subagent" as const,
      subagentId: "sa_child",
      returnContent: {
        kind: "subagents" as const,
        parentMessageId: "parent-message",
        toolCallId: "delegate-tool",
      },
    };
    mockSidebarContent = {
      command: "npm test",
      output: "passed",
      isExecuting: false,
      toolCallId: "child-tool-1",
      origin,
    };
    let childStatus = "running";
    mockUseQuery.mockImplementation((query) =>
      query === "getOwned"
        ? { status: childStatus, trigger_run_id: "run-child" }
        : [],
    );
    const parentMessage = {
      id: "parent-message",
      role: "assistant",
      parts: [
        {
          type: "tool-delegate_task",
          toolCallId: "delegate-tool",
          state: "output-available",
          input: { task: "test the change" },
        },
      ],
    };
    const { rerender } = render(
      <ComputerSidebar messages={[parentMessage]} status="streaming" />,
    );
    const setContentCalls = mockSetSidebarContent.mock.calls.length;
    const openCalls = mockOpenSidebar.mock.calls.length;

    childStatus = "completed";
    rerender(
      <ComputerSidebar
        messages={[
          {
            ...parentMessage,
            parts: [
              ...parentMessage.parts,
              {
                type: "tool-run_terminal_cmd",
                toolCallId: "parent-tool-2",
                state: "input-available",
                input: { command: "git status" },
              },
            ],
          },
        ]}
        status="streaming"
      />,
    );

    // Neither a background replacement nor an explicit open moves the pinned view.
    expect(mockSetSidebarContent).toHaveBeenCalledTimes(setContentCalls);
    expect(mockOpenSidebar).toHaveBeenCalledTimes(openCalls);
  });

  describe("viewed-file preview signing", () => {
    const signedUrl = "https://files.test/shot.png?X-Amz-Expires=3600";
    type PreviewFile = NonNullable<SidebarFile["previewFiles"]>[number];
    const storedPreview: PreviewFile = {
      fileId: "file-1" as PreviewFile["fileId"],
    };
    const viewing = (preview: PreviewFile): SidebarContent => ({
      path: "/work/shot.png",
      content: "",
      action: "viewing",
      kind: "image",
      filename: "shot.png",
      toolCallId: "view-1",
      previewFiles: [preview],
    });
    const sidebar = (preview: PreviewFile = storedPreview) => (
      <ComputerSidebarBase
        sidebarOpen
        closeSidebar={mockCloseSidebar}
        sidebarContent={viewing(preview)}
        messages={[]}
        status="ready"
      />
    );
    const setAuth = (isLoading: boolean, isAuthenticated = !isLoading) => {
      mockConvexAuth = { isLoading, isAuthenticated };
    };
    const deferred = () => {
      let resolve!: (url: string | null) => void;
      const promise = new Promise<string | null>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const shownImage = () => screen.queryByRole("img", { name: "shot.png" });

    beforeEach(() => {
      mockGetFileUrlAction.mockReset();
      setAuth(false);
    });

    afterEach(() => {
      setAuth(false);
    });

    it("signs a stored preview once authentication finishes loading and keeps it through a reload", async () => {
      // The backend rejects a signing request that arrives without identity.
      mockGetFileUrlAction.mockImplementation(async () => {
        if (mockConvexAuth.isLoading) throw new Error("Unauthenticated");
        return signedUrl;
      });
      setAuth(true);
      const view = render(sidebar());
      await act(async () => {});
      expect(screen.getByText("Loading preview...")).toBeVisible();
      expect(mockGetFileUrlAction).not.toHaveBeenCalled();

      setAuth(false);
      view.rerender(sidebar());
      await act(async () => {});
      expect(mockGetFileUrlAction).toHaveBeenCalledTimes(1);
      expect(mockGetFileUrlAction).toHaveBeenCalledWith({ fileId: "file-1" });
      expect(shownImage()).toHaveAttribute("src", signedUrl);

      // A later token recovery keeps the shown preview without signing again.
      setAuth(true);
      view.rerender(sidebar());
      await act(async () => {});
      setAuth(false);
      view.rerender(sidebar());
      await act(async () => {});
      expect(shownImage()).toHaveAttribute("src", signedUrl);
      expect(mockGetFileUrlAction).toHaveBeenCalledTimes(1);
    });

    it.each<[string, PreviewFile, string | null]>([
      ["a direct URL", { url: signedUrl }, null],
      ["a cached URL", storedPreview, signedUrl],
    ])(
      "shows %s while authentication loads without signing",
      async (_case, preview, cachedUrl) => {
        setAuth(true);
        render(
          <FileUrlCacheProvider
            getCachedUrl={() => cachedUrl}
            setCachedUrl={jest.fn()}
          >
            {sidebar(preview)}
          </FileUrlCacheProvider>,
        );
        await act(async () => {});
        expect(shownImage()).toHaveAttribute("src", signedUrl);
        expect(mockGetFileUrlAction).not.toHaveBeenCalled();
      },
    );

    it("signs the stored preview when its direct URL is removed", async () => {
      const directUrl = "https://files.test/direct.png";
      mockGetFileUrlAction.mockResolvedValue(signedUrl);
      setAuth(true);
      const view = render(sidebar({ ...storedPreview, url: directUrl }));
      await act(async () => {});
      expect(shownImage()).toHaveAttribute("src", directUrl);

      view.rerender(sidebar());
      await act(async () => {});
      expect(mockGetFileUrlAction).not.toHaveBeenCalled();

      setAuth(false);
      view.rerender(sidebar());
      await act(async () => {});
      expect(mockGetFileUrlAction).toHaveBeenCalledTimes(1);
      expect(mockGetFileUrlAction).toHaveBeenCalledWith({ fileId: "file-1" });
      expect(shownImage()).toHaveAttribute("src", signedUrl);
    });

    it("drops a signed response from before an auth reload and signs once more when ready", async () => {
      const first = deferred();
      const second = deferred();
      mockGetFileUrlAction
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      const cached = new Map<string, string>();
      const getCachedUrl = (fileId: string) => cached.get(fileId) ?? null;
      const setCachedUrl = (fileId: string, url: string) => {
        cached.set(fileId, url);
      };
      const view = () => (
        <FileUrlCacheProvider
          getCachedUrl={getCachedUrl}
          setCachedUrl={setCachedUrl}
        >
          {sidebar()}
        </FileUrlCacheProvider>
      );
      const { rerender } = render(view());
      expect(mockGetFileUrlAction).toHaveBeenCalledTimes(1);

      setAuth(true);
      rerender(view());
      await act(async () => first.resolve(`${signedUrl}&stale=1`));
      expect(screen.getByText("Loading preview...")).toBeVisible();
      expect(cached.size).toBe(0);
      expect(mockGetFileUrlAction).toHaveBeenCalledTimes(1);

      setAuth(false);
      rerender(view());
      expect(mockGetFileUrlAction).toHaveBeenCalledTimes(2);
      await act(async () => second.resolve(signedUrl));
      expect(shownImage()).toHaveAttribute("src", signedUrl);
      expect(cached.get("file-1")).toBe(signedUrl);
    });

    it("does not cache a signed response that arrives after the preview closes", async () => {
      const pending = deferred();
      mockGetFileUrlAction.mockReturnValueOnce(pending.promise);
      const setCachedUrl = jest.fn();
      const { unmount } = render(
        <FileUrlCacheProvider
          getCachedUrl={() => null}
          setCachedUrl={setCachedUrl}
        >
          {sidebar()}
        </FileUrlCacheProvider>,
      );
      unmount();
      await act(async () => pending.resolve(signedUrl));
      expect(setCachedUrl).not.toHaveBeenCalled();
    });

    it.each([
      [
        "a rejected request",
        () => Promise.reject(new Error("Unauthenticated")),
        "Unauthenticated",
      ],
      [
        "a missing file",
        () => Promise.resolve(null),
        "Preview URL unavailable",
      ],
    ])(
      "shows %s after auth settles without retrying it, until a direct URL arrives",
      async (_case, outcome, message) => {
        // Signed out with authentication complete is still a real answer.
        setAuth(false, false);
        mockGetFileUrlAction.mockImplementation(outcome);
        const view = render(sidebar());
        await act(async () => {});
        expect(screen.getByText(message)).toBeVisible();

        setAuth(true);
        view.rerender(sidebar());
        await act(async () => {});
        setAuth(false, false);
        view.rerender(sidebar());
        await act(async () => {});
        expect(screen.getByText(message)).toBeVisible();
        expect(mockGetFileUrlAction).toHaveBeenCalledTimes(1);

        view.rerender(sidebar({ ...storedPreview, url: signedUrl }));
        await act(async () => {});
        expect(shownImage()).toHaveAttribute("src", signedUrl);
        expect(screen.queryByText(message)).not.toBeInTheDocument();
      },
    );
  });

  describe("captured-file previews", () => {
    const editMessage = {
      id: "assistant-edit",
      role: "assistant",
      parts: [
        {
          type: "tool-file",
          toolCallId: "edit-1",
          state: "output-available",
          input: { action: "edit", path: "/work/app.ts" },
          output: { originalContent: "old\n", modifiedContent: "new\n" },
        },
      ],
    };
    const editContent: SidebarContent = {
      path: "/work/app.ts",
      content: "new\n",
      action: "editing",
      toolCallId: "edit-1",
      originalContent: "old\n",
      modifiedContent: "new\n",
    };

    it.each([
      [undefined, true],
      [false, true],
      [true, false],
    ])(
      "with capturedFilesEnabled=%s keeps the edit toolbar: %s",
      (capturedFilesEnabled, toolbar) => {
        render(
          <ComputerSidebarBase
            sidebarOpen
            closeSidebar={mockCloseSidebar}
            sidebarContent={editContent}
            messages={[editMessage]}
            status="ready"
            capturedFilesEnabled={capturedFilesEnabled}
          />,
        );
        // The diff (feature off) or capture preview (feature on) loads dynamically.
        expect(screen.getByTestId("dynamic-component")).toBeInTheDocument();
        expect(screen.queryByTestId("code-action-buttons") !== null).toBe(
          toolbar,
        );
      },
    );

    it("keeps the original diff and toolbar in the standalone sidebar", () => {
      mockSidebarContent = editContent;
      render(<ComputerSidebar messages={[editMessage]} status="ready" />);
      expect(screen.getByTestId("dynamic-component")).toBeInTheDocument();
      expect(screen.getByTestId("code-action-buttons")).toBeInTheDocument();
    });
  });

  it("still follows newly arriving tools in normal messages", () => {
    const onNavigate = jest.fn();
    const first = otherToolMessage.parts[0];
    const props = {
      sidebarOpen: true,
      sidebarContent: {
        command: "pwd",
        output: "/tmp\n",
        isExecuting: false,
        toolCallId: first.toolCallId,
      },
      closeSidebar: jest.fn(),
      onNavigate,
      status: "streaming" as const,
    };
    const { rerender } = render(
      <ComputerSidebarBase {...props} messages={[otherToolMessage]} />,
    );
    rerender(
      <ComputerSidebarBase
        {...props}
        messages={[
          {
            ...otherToolMessage,
            parts: [
              first,
              { ...first, toolCallId: "new-tool", input: { command: "date" } },
            ],
          },
        ]}
      />,
    );
    expect(onNavigate).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "new-tool" }),
    );
  });
  it("shows safe tool failure details and provides a clear close action", () => {
    const closeSidebar = jest.fn();
    const rawError =
      'Invalid input for tool create_vulnerability_report: Value: {"evidence":"private"}';
    const toolError = createToolInputErrorContent({
      toolType: "tool-create_vulnerability_report",
      toolCallId: "finding-error",
      errorText: rawError,
    });

    render(
      <ComputerSidebarBase
        sidebarOpen
        sidebarContent={toolError}
        closeSidebar={closeSidebar}
        messages={[
          {
            role: "assistant",
            parts: [
              {
                type: "tool-create_vulnerability_report",
                toolCallId: "finding-error",
                state: "output-error",
                errorText: rawError,
              },
            ],
          },
        ]}
        status="ready"
      />,
    );

    expect(
      screen.getByText("The vulnerability report wasn’t saved"),
    ).toBeVisible();
    expect(screen.getByText("What to do next")).toBeVisible();
    expect(screen.queryByText(rawError)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close details" }));
    expect(closeSidebar).toHaveBeenCalledTimes(1);
  });
});

it.each([
  ["https://internal.test/private?token=secret#details", null],
  [
    "https://owasp.org/private?token=secret#details",
    "https://www.google.com/s2/favicons?domain=owasp.org&sz=32",
  ],
])("filters search result icon requests for %s", (url, favicon) => {
  render(
    <ComputerSidebarBase
      sidebarOpen
      sidebarContent={{
        query: "test",
        results: [
          {
            title: "Private result",
            url,
            content: "Result excerpt",
            date: null,
            lastUpdated: null,
          },
        ],
        isSearching: false,
        toolCallId: "search",
      }}
      closeSidebar={mockCloseSidebar}
      status="ready"
    />,
  );
  const link = screen.getByRole("link", { name: "Private result" });
  expect(link).toHaveAttribute("href", url);
  if (favicon) {
    expect(link.querySelector("img")).toHaveAttribute("src", favicon);
  } else {
    expect(link.querySelector("img, image")).toBeNull();
  }
  expect(screen.getByText("Result excerpt")).toBeInTheDocument();
});

it.each([
  ["failed", "Search failed"],
  ["stopped", "Search stopped"],
  [undefined, "No results found"],
] as const)("explains an empty search panel (%s)", (failure, text) => {
  render(
    <ComputerSidebarBase
      sidebarOpen
      sidebarContent={{
        query: "test",
        results: [],
        isSearching: false,
        failure,
        toolCallId: "search",
      }}
      closeSidebar={mockCloseSidebar}
      status="ready"
    />,
  );
  expect(screen.getByText(text)).toBeVisible();
});
